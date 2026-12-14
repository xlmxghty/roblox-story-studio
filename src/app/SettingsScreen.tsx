import { useCallback, useEffect, useState } from "react";
import { DEFAULT_GEMINI_MODEL, testGemini } from "../core/analysis/gemini";
import {
  addGeminiProject,
  checkGeminiProject,
  isProjectInCooldown,
  loadRateLimitConfig,
  migrateLegacyGeminiKey,
  removeGeminiProject,
  saveRateLimitConfig,
  selectAvailableProject,
  updateGeminiProject,
  type GeminiApiProject,
  type GeminiRateLimitConfig,
} from "../core/audio/geminiProjects";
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

function formatCooldownTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString([], { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function GeminiTtsProjectsSettings() {
  const { t, err, platform, confirm } = useApp();
  const [projects, setProjects] = useState<GeminiApiProject[]>([]);
  const [rateCfg, setRateCfg] = useState<GeminiRateLimitConfig>(() => loadRateLimitConfig(platform.settings));
  const [name, setName] = useState("");
  const [googleProjectId, setGoogleProjectId] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const reload = useCallback(async () => {
    const list = await migrateLegacyGeminiKey(platform.secrets, platform.settings);
    setProjects(list);
  }, [platform.secrets, platform.settings]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const nowMs = Date.now();
  const activeProject = selectAvailableProject(projects, nowMs);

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

  async function onCheck(id: string) {
    setCheckingId(id);
    setFeedback(null);
    try {
      const res = await checkGeminiProject(platform.tts, platform.settings, id);
      await reload();
      if (res.ok) {
        setFeedback({ ok: true, text: t("geminiProjectCheckOk") });
      } else if (res.error) {
        setFeedback({ ok: false, text: err(res.error) });
      }
    } catch (e) {
      setFeedback({ ok: false, text: err(e) });
    } finally {
      setCheckingId(null);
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
    if (isProjectInCooldown(p, nowMs) || p.status === "quota_exhausted" || p.status === "rate_limited") {
      return { label: t("geminiProjectStatusCooldown"), cls: "badge warn" };
    }
    if (p.status === "auth_error" || p.status === "unavailable") {
      return { label: t("geminiProjectStatusError"), cls: "badge warn" };
    }
    if (activeProject?.id === p.id) {
      return { label: t("geminiProjectStatusActive"), cls: "badge" };
    }
    return { label: t("geminiProjectStatusWaiting"), cls: "badge muted" };
  }

  return (
    <div className="field" data-testid="gemini-projects-section">
      <h2>{t("geminiProjectsTitle")}</h2>
      <p className="muted small">{t("geminiProjectsIntro")}</p>

      {projects.length === 0 ? (
        <p className="muted small">{t("geminiProjectEmpty")}</p>
      ) : (
        <div className="card panel" style={{ marginBottom: 10 }}>
          {projects.map((p) => {
            const st = statusBadge(p);
            const cooling = isProjectInCooldown(p, nowMs);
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
                  </div>
                  <small className="muted">
                    {t("geminiProjectUsage", {
                      used: p.successfulRequestsInCycle,
                      cap: rateCfg.maxRequestsPerProjectCycle,
                    })}
                    {cooling && p.cooldownUntil ? ` · ${t("geminiProjectCooldownUntil", { time: formatCooldownTime(p.cooldownUntil) })}` : ""}
                  </small>
                </div>
                <div className="row wrap">
                  <button className="btn" disabled={checkingId === p.id || !p.enabled} onClick={() => void onCheck(p.id)}>
                    {checkingId === p.id ? t("geminiProjectChecking") : t("geminiProjectCheckBtn")}
                  </button>
                  <button className="btn" onClick={() => onToggle(p)}>
                    {p.enabled ? t("geminiProjectDisableBtn") : t("geminiProjectEnableBtn")}
                  </button>
                  <button className="btn" onClick={() => void onRemove(p)}>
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
          <label className="inline">
            <span>{t("geminiRateProjectCap")}</span>
            <input
              type="number"
              min={1}
              max={1000}
              style={{ width: 72 }}
              aria-label={t("geminiRateProjectCap")}
              value={rateCfg.maxRequestsPerProjectCycle}
              onChange={(e) => updateRate({ maxRequestsPerProjectCycle: Number(e.target.value) })}
            />
          </label>
          <label className="inline">
            <span>{t("geminiRateCooldownHours")}</span>
            <input
              type="number"
              min={1}
              max={168}
              style={{ width: 72 }}
              aria-label={t("geminiRateCooldownHours")}
              value={rateCfg.projectCooldownHours}
              onChange={(e) => updateRate({ projectCooldownHours: Number(e.target.value) })}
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
