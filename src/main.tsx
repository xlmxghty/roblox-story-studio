import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App";
import { AppProvider } from "./app/context";
import { detectUiLanguage } from "./i18n";
import type { Lang } from "./core/types";
import { createTauriPlatform } from "./platform/tauri";
import "./styles.css";

const LANG_KEY = "rss.uiLanguage";

function initialLang(): Lang {
  try {
    const saved = localStorage.getItem(LANG_KEY);
    if (saved === "ru" || saved === "en") return saved;
  } catch {
    /* storage unavailable */
  }
  return detectUiLanguage(navigator.language);
}

async function boot() {
  const root = createRoot(document.getElementById("root")!);
  try {
    const platform = await createTauriPlatform();
    root.render(
      <React.StrictMode>
        <AppProvider
          platform={platform}
          initialLang={initialLang()}
          onLangChange={(l) => {
            try {
              localStorage.setItem(LANG_KEY, l);
            } catch {
              /* ignore */
            }
          }}
        >
          <App />
        </AppProvider>
      </React.StrictMode>,
    );
  } catch (e) {
    root.render(<pre style={{ padding: 24 }}>Failed to start: {String(e)}</pre>);
  }
}

void boot();
