import { TextSettings } from "./TextSettings";
import { useCallback, useEffect, useRef, useState } from "react";
import { DEFAULT_GEMINI_MODEL, testGemini } from "../core/analysis/gemini";
import {
  addGeminiProject,
  checkAllGeminiProjects,
  checkGeminiProject,
  loadGeminiProjects,
  loadRateLimitConfig,
  migrateLegacyGeminiKey,
  removeGeminiProject,
  saveRateLimitConfig,
  selectAvailableProject,
  TtsBusyError,
  updateGeminiProject,
  type GeminiApiProject,
  type GeminiProjectCheckCategory,
  type GeminiProjectsBatchCheckSummary,
  type GeminiProjectsCheckProgress,
  type GeminiRateLimitConfig,
} from "../core/audio/geminiProjects";
import { isAnyTtsActivityRunning, isTtsGenerationRunning } from "../core/audio/queue";
import { TtsCancelled } from "../core/audio/types";
import type { Key } from "../i18n";
import { useApp } from "./context";
import { Segmented } from "./Segmented";

function GeminiSettings() {
  const { t, err, platform } = useApp();
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  const [key, setKey] = useState("");
  const [model, setModel] = useState(platform.settings.get("geminiModel") ?? DEFAULT_GEMINI_MODEL);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    platform.secrets.has("gemini_api_key").then((v) => alive && setHasKey(v)).catch(() => alive && setHasKey(false));
    return () => {
      alive = false;
    };
  }, [platform]);

  const commitModel = () => platform.settings.set("geminiModel", model.trim() || DEFAULT_GEMINI_MODEL);

  async function saveKey() {
    if (key.trim() === "") return;
    try {
      await platform.secrets.set("gemini_api_key", key.trim());
      setKey("");
      setHasKey(true);
      setMsg({ ok: true, text: t("keyStored") });
    } catch (e) {
      setMsg({ ok: false, text: t("keychainError", { msg: e instanceof Error ? e.message : String(e) }) });
    }
  }

  async function removeKey() {
    try {
      await platform.secrets.remove("gemini_api_key");
      setHasKey(false);
      setMsg({ ok: true, text: t("keyRemoved") });
    } catch (e) {
      setMsg({ ok: false, text: t("keychainError", { msg: e instanceof Error ? e.message : String(e) }) });
    }
  }

  async function test() {
    commitModel();
    setBusy(true);
    setMsg(null);
    try {
      await testGemini(platform.gemini, model.trim() || DEFAULT_GEMINI_MODEL);
      setMsg({ ok: true, text: t("testOk") });
    } catch (e) {
      setMsg({ ok: false, text: t("testFail", { msg: err(e) }) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="field">
      <h2>{t("settingsGemini")}</h2>
      <p className="muted small">{t("settingsGeminiIntro")}</p>
      <span>{t("settingsKey")}</span>
      <p className="small" role="status">
        {hasKey === null ? "" : hasKey ? t("keySaved") : t("keyMissing")}
      </p>
      <div className="row">
        <input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder={t("keyPlaceholder")} aria-label={t("settingsKey")} />
        <button className="btn primary" onClick={() => void saveKey()} disabled={key.trim() === ""}>
          {t("saveKey")}
        </button>
        <button className="btn" onClick={() => void removeKey()} disabled={!hasKey}>
          {t("removeKey")}
        </button>
      </div>
      <small className="muted">{t("keyHelp")}</small>
      <span>{t("settingsModel")}</span>
      <input value={model} onChange={(e) => setModel(e.target.value)} onBlur={commitModel} aria-label={t("settingsModel")} />
      <small className="muted">{t("modelHelp", { model: DEFAULT_GEMINI_MODEL })}</small>
      <div className="row">
        <button className="btn" onClick={() => void test()} disabled={busy || !hasKey}>
          {busy ? t("testing") : t("testConnection")}
        </button>
        {msg && (
          <span className={msg.ok ? "small" : "error"} role="status">
            {msg.text}
          </span>
        )}
      </div>
    </div>
  );
}

function formatCheckTimestamp(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString([], { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

const CHECK_CATEGORY_KEY: Record<GeminiProjectCheckCategory, Key> = {
  available: "geminiCheckCatAvailable",
  quota_exhausted: "geminiCheckCatQuota",
  rate_limited: "geminiCheckCatRateLimit",
  auth_error: "geminiCheckCatAuth",
  connection_error: "geminiCheckCatConnection",
  unknown_error: "geminiCheckCatUnknown",
};

function GeminiTtsProjectsSettings() {
  const { t, err, platform, confirm } = useApp();
  const [projects, setProjects] = useState<GeminiApiProject[]>([]);
  const [rateCfg, setRateCfg] = useState<GeminiRateLimitConfig>(() => loadRateLimitConfig(platform.settings));
  const [name, setName] = useState("");
  const [googleProjectId, setGoogleProjectId] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [checkingAll, setCheckingAll] = useState(false);
  const [checkProgress, setCheckProgress] = useState<GeminiProjectsCheckProgress | null>(null);
  const [checkSummary, setCheckSummary] = useState<GeminiProjectsBatchCheckSummary | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const mountedRef = useRef(true);
  const checkAbortRef = useRef<AbortController | null>(null);

  const reload = useCallback(async () => {
    await migrateLegacyGeminiKey(platform.secrets, platform.settings);
    const list = loadGeminiProjects(platform.settings);
    if (mountedRef.current) setProjects(list);
  }, [platform.secrets, platform.settings]);

  useEffect(() => {
    mountedRef.current = true;
    void reload();
    return () => {
      mountedRef.current = false;
      checkAbortRef.current?.abort();
      checkAbortRef.current = null;
    };
  }, [reload]);

  const activeProject = selectAvailableProject(projects);
  const hasEnabledProjects = projects.some((p) => p.enabled && p.status !== "disabled");

  async function onAdd() {
    if (!apiKey.trim()) return;
    setFeedback(null);
    try {
      await addGeminiProject(platform.secrets, platform.settings, {
        name,
        apiKey,
        googleProjectId: googleProjectId.trim() || undefined,
      });
      setName("");
      setGoogleProjectId("");
      setApiKey("");
      await reload();
    } catch (e) {
      setFeedback({ ok: false, text: err(e) });
    }
  }

  function onCancelCheck() {
    checkAbortRef.current?.abort();
  }

  async function onCheck(id: string) {
    if (isAnyTtsActivityRunning()) {
      setFeedback({ ok: false, text: t("geminiProjectsCheckBusyNotice") });
      return;
    }
    const ctrl = new AbortController();
    checkAbortRef.current = ctrl;
    setCheckingId(id);
    setFeedback(null);
    try {
      const res = await checkGeminiProject(platform.tts, platform.settings, id, undefined, {
        isTtsBusy: isTtsGenerationRunning,
        signal: ctrl.signal,
        sleep: platform.sleep,
      });
      if (!mountedRef.current) return;
      await reload();
      if (!mountedRef.current) return;
      if (res.ok) {
        setFeedback({ ok: true, text: t("geminiProjectCheckOk") });
      } else {
        const catText = t(CHECK_CATEGORY_KEY[res.category]);
        const detail = res.error?.message ? ` (${res.error.message})` : "";
        setFeedback({ ok: false, text: `${catText}${detail}` });
      }
    } catch (e) {
      if (!mountedRef.current) return;
      if (e instanceof TtsCancelled) {
        setProjects(loadGeminiProjects(platform.settings));
        setFeedback({ ok: true, text: t("geminiProjectsCheckCancelled") });
      } else if (e instanceof TtsBusyError) {
        setFeedback({ ok: false, text: t("geminiProjectsCheckBusyNotice") });
      } else {
        setFeedback({ ok: false, text: err(e) });
      }
    } finally {
      if (checkAbortRef.current === ctrl) {
        checkAbortRef.current = null;
      }
      if (mountedRef.current) {
        setCheckingId(null);
      }
    }
  }

  async function onCheckAllProjects() {
    if (isAnyTtsActivityRunning()) {
      setFeedback({ ok: false, text: t("geminiProjectsCheckBusyNotice") });
      return;
    }
    const ctrl = new AbortController();
    checkAbortRef.current = ctrl;
    setCheckingAll(true);
    setFeedback(null);
    setCheckSummary(null);
    setCheckProgress(null);
    try {
      const summary = await checkAllGeminiProjects({
        transport: platform.tts,
        settings: platform.settings,
        secrets: platform.secrets,
        isTtsBusy: isTtsGenerationRunning,
        signal: ctrl.signal,
        sleep: platform.sleep,
        onProgress: (prog) => {
          if (mountedRef.current) setCheckProgress(prog);
        },
      });
      if (!mountedRef.current) return;
      setProjects(summary.projects);
      setCheckSummary(summary);
    } catch (e) {
      if (!mountedRef.current) return;
      if (e instanceof TtsCancelled) {
        setProjects(loadGeminiProjects(platform.settings));
        setCheckSummary(null);
        setFeedback({ ok: true, text: t("geminiProjectsCheckCancelled") });
      } else if (e instanceof TtsBusyError) {
        setFeedback({ ok: false, text: t("geminiProjectsCheckBusyNotice") });
      } else {
        setFeedback({ ok: false, text: err(e) });
      }
    } finally {
      if (checkAbortRef.current === ctrl) {
        checkAbortRef.current = null;
      }
      if (mountedRef.current) {
        setCheckingAll(false);
        setCheckProgress(null);
      }
    }
  }

  async function onRemove(p: GeminiApiProject) {
    const prompt =
      p.secretName === "gemini_api_key"
        ? t("geminiProjectDeleteLegacyConfirm", { name: p.name })
        : t("geminiProjectDeleteConfirm", { name: p.name });
    const ok = await confirm(prompt);
    if (!ok) return;
    setFeedback(null);
    try {
      const next = await removeGeminiProject(platform.secrets, platform.settings, p.id);
      setProjects(next);
    } catch (e) {
      setFeedback({ ok: false, text: err(e) });
    }
  }

  function onToggle(p: GeminiApiProject) {
    const next = updateGeminiProject(platform.settings, p.id, { enabled: !p.enabled });
    setProjects(next);
  }

  function updateRate(patch: Partial<GeminiRateLimitConfig>) {
    const next = saveRateLimitConfig(platform.settings, { ...rateCfg, ...patch });
    setRateCfg(next);
  }

  function statusBadge(p: GeminiApiProject): { label: string; cls: string } {
    if (!p.enabled || p.status === "disabled") {
      return { label: t("geminiProjectStatusDisabled"), cls: "badge muted" };
    }
    if (p.lastCheckCategory) {
      const cls = p.lastCheckCategory === "available" ? "badge" : "badge warn";
      return { label: t(CHECK_CATEGORY_KEY[p.lastCheckCategory]), cls };
    }
    if (p.status === "available") {
      return {
        label: activeProject?.id === p.id ? t("geminiProjectStatusActive") : t("geminiCheckCatAvailable"),
        cls: "badge",
      };
    }
    if (p.status === "quota_exhausted") {
      return { label: t("geminiCheckCatQuota"), cls: "badge warn" };
    }
    if (p.status === "rate_limited") {
      return { label: t("geminiCheckCatRateLimit"), cls: "badge warn" };
    }
    if (p.status === "auth_error") {
      return { label: t("geminiCheckCatAuth"), cls: "badge warn" };
    }
    if (p.status === "unavailable") {
      return { label: t("geminiCheckCatUnknown"), cls: "badge warn" };
    }
    if (activeProject?.id === p.id) {
      return { label: t("geminiProjectStatusActive"), cls: "badge" };
    }
    return { label: t("geminiProjectStatusUnchecked"), cls: "badge muted" };
  }

  const checkPct =
    checkProgress && checkProgress.total > 0
      ? Math.min(100, Math.round((checkProgress.current / checkProgress.total) * 100))
      : 0;
  const ttsBusyNow = isTtsGenerationRunning();

  return (
    <div className="field" data-testid="gemini-projects-section">
      <div className="row between wrap">
        <h2 style={{ margin: 0 }}>{t("geminiProjectsTitle")}</h2>
        <div className="row wrap">
          <button
            className="btn"
            data-testid="check-all-gemini-projects-btn"
            disabled={!hasEnabledProjects || checkingAll || checkingId !== null || ttsBusyNow}
            onClick={() => void onCheckAllProjects()}
          >
            {checkingAll ? t("geminiProjectsCheckingAll") : t("geminiProjectsCheckAllBtn")}
          </button>
          {(checkingAll || checkingId !== null) && (
            <button
              className="btn"
              data-testid="cancel-check-gemini-projects-btn"
              onClick={onCancelCheck}
            >
              {t("cancel")}
            </button>
          )}
        </div>
      </div>
      <p className="muted small">{t("geminiProjectsIntro")}</p>
      <small className="muted">{t("geminiProjectsCheckHint")}</small>

      {ttsBusyNow && (
        <p className="error small" role="alert" style={{ marginTop: 6 }}>
          {t("geminiProjectsCheckBusyNotice")}
        </p>
      )}

      {checkingAll && checkProgress && (
        <div style={{ marginTop: 8 }} data-testid="gemini-projects-check-progress">
          <p className="small" role="status" style={{ margin: "0 0 4px" }}>
            {t("geminiProjectsCheckProgress", {
              done: checkProgress.current,
              total: checkProgress.total,
              name: checkProgress.currentProjectName,
            })}
          </p>
          <div className="progress-bar">
            <div className="progress-fill" style={{ width: `${checkPct}%` }} />
          </div>
        </div>
      )}

      {checkSummary && !checkingAll && (
        <div className="card panel" style={{ marginTop: 8, marginBottom: 10 }} data-testid="gemini-projects-check-summary">
          <div className="row between wrap">
            <strong className="small">
              {t("geminiProjectsCheckSummary", {
                total: checkSummary.totalGroupsChecked,
                available: checkSummary.availableGroups,
              })}
            </strong>
            <span className="muted small">
              {t("geminiProjectLastChecked", { time: formatCheckTimestamp(checkSummary.checkedAt) })}
            </span>
          </div>
          {checkSummary.results.map((r) => (
            <div
              key={r.groupKey}
              className="row between wrap"
              style={{ marginTop: 6, paddingTop: 6, borderTop: "1px solid var(--line)" }}
              data-testid={`gemini-check-result-${r.projectId}`}
            >
              <div className="row wrap">
                <strong className="small">{r.projectName}</strong>
                {r.googleProjectId && (
                  <span className="badge muted">{t("geminiProjectGroupTag", { gid: r.googleProjectId })}</span>
                )}
                {r.memberProjectIds.length > 1 && (
                  <span className="muted small">({t("geminiProjectGroupMembers", { n: r.memberProjectIds.length })})</span>
                )}
              </div>
              <div className="row wrap">
                <span className={r.ok ? "badge" : "badge warn"}>{t(CHECK_CATEGORY_KEY[r.category])}</span>
                {r.errorMessage && <small className="muted">{r.errorMessage}</small>}
              </div>
            </div>
          ))}
        </div>
      )}

      {projects.length === 0 ? (
        <p className="muted small">{t("geminiProjectEmpty")}</p>
      ) : (
        <div className="card panel" style={{ marginBottom: 10 }}>
          {projects.map((p) => {
            const st = statusBadge(p);
            return (
              <div
                key={p.id}
                className="row between wrap"
                style={{ padding: "8px 0", borderTop: "1px solid var(--line)" }}
                data-testid={`gemini-project-${p.id}`}
              >
                <div>
                  <div className="row wrap">
                    <strong>{p.name}</strong>
                    <span className={st.cls}>{st.label}</span>
                    <code className="small">{p.maskedKey}</code>
                    {p.googleProjectId && (
                      <span className="badge muted">{t("geminiProjectGroupTag", { gid: p.googleProjectId })}</span>
                    )}
                  </div>
                  <small className="muted">
                    {t("geminiProjectUsage", {
                      used: p.successfulRequestsInCycle,
                    })}
                    {p.lastCheckedAt
                      ? ` · ${t("geminiProjectLastChecked", { time: formatCheckTimestamp(p.lastCheckedAt) })}`
                      : ""}
                    {p.lastError ? ` · ${p.lastError}` : ""}
                  </small>
                </div>
                <div className="row wrap">
                  <button
                    className="btn"
                    disabled={checkingAll || checkingId === p.id || !p.enabled || ttsBusyNow}
                    onClick={() => void onCheck(p.id)}
                  >
                    {checkingId === p.id ? t("geminiProjectChecking") : t("geminiProjectCheckBtn")}
                  </button>
                  <button className="btn" disabled={checkingAll} onClick={() => onToggle(p)}>
                    {p.enabled ? t("geminiProjectDisableBtn") : t("geminiProjectEnableBtn")}
                  </button>
                  <button className="btn" disabled={checkingAll} onClick={() => void onRemove(p)}>
                    {t("geminiProjectDeleteBtn")}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="row wrap">
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t("geminiProjectNamePlaceholder")}
          aria-label={t("geminiProjectNameLabel")}
        />
        <input
          value={googleProjectId}
          onChange={(e) => setGoogleProjectId(e.target.value)}
          placeholder={t("geminiProjectIdPlaceholder")}
          aria-label={t("geminiProjectIdLabel")}
        />
        <input
          type="password"
          autoComplete="off"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder={t("keyPlaceholder")}
          aria-label={t("geminiProjectKeyLabel")}
        />
        <button className="btn primary" disabled={apiKey.trim() === ""} onClick={() => void onAdd()}>
          {t("geminiProjectAddBtn")}
        </button>
      </div>

      {feedback && (
        <p className={feedback.ok ? "small" : "error"} role="status" style={{ marginTop: 6 }}>
          {feedback.text}
        </p>
      )}

      <div className="card panel" style={{ marginTop: 12 }}>
        <p className="small" style={{ fontWeight: 600, marginTop: 0 }}>
          {t("geminiRateLimitTitle")}
        </p>
        <div className="row wrap">
          <label className="inline">
            <span>{t("geminiRateMaxRpm")}</span>
            <input
              type="number"
              min={1}
              max={60}
              style={{ width: 72 }}
              aria-label={t("geminiRateMaxRpm")}
              value={rateCfg.maxRequestsPerMinute}
              onChange={(e) => updateRate({ maxRequestsPerMinute: Number(e.target.value) })}
            />
          </label>
          <label className="inline">
            <span>{t("geminiRateMinInterval")}</span>
            <input
              type="number"
              min={0}
              max={300}
              style={{ width: 72 }}
              aria-label={t("geminiRateMinInterval")}
              value={rateCfg.minIntervalSec}
              onChange={(e) => updateRate({ minIntervalSec: Number(e.target.value) })}
            />
          </label>
        </div>
        <small className="muted">{t("geminiRateLimitNote")}</small>
      </div>
    </div>
  );
}

export function SettingsScreen() {
  const { t, uiLang, setUiLang, platform } = useApp();
  return (
    <section className="form">
      <header className="screen-head">
        <h1>{t("settingsTitle")}</h1>
      </header>
      <TextSettings />
      <div className="field">
        <span>{t("settingsUiLanguage")}</span>
        <Segmented
          label={t("settingsUiLanguage")}
          value={uiLang}
          onChange={setUiLang}
          options={[
            { value: "ru", label: "Русский" },
            { value: "en", label: "English" },
          ]}
        />
      </div>
      <div className="field">
        <span>{t("settingsProjectsFolder")}</span>
        <div className="row">
          <code className="path">{platform.projectsRoot}</code>
          <button className="btn" onClick={() => void platform.revealInFinder(platform.projectsRoot)}>
            {t("showInFinder")}
          </button>
        </div>
      </div>
      <GeminiSettings />
      <GeminiTtsProjectsSettings />
    </section>
  );
}
