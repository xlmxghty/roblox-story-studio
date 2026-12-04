import { useEffect, useState } from "react";
import { DEFAULT_GEMINI_MODEL, testGemini } from "../core/analysis/gemini";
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
    </section>
  );
}
