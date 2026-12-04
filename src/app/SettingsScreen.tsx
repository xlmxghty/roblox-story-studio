import { useApp } from "./context";
import { Segmented } from "./Segmented";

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
    </section>
  );
}
