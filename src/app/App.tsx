import { Pilots } from "./Pilots";
import { useState } from "react";
import { useApp } from "./context";
import { GenerateStoryScreen } from "./GenerateStoryScreen";
import { NewProjectScreen } from "./NewProjectScreen";
import { ProjectScreen } from "./ProjectScreen";
import { ProjectsScreen } from "./ProjectsScreen";
import { SettingsScreen } from "./SettingsScreen";

type View =
  | { name: "pilots" }
  | { name: "projects" }
  | { name: "new" }
  | { name: "generate" }
  | { name: "settings" }
  | { name: "project"; dir: string; initialTab?: "video"; initialVideoMode?: "trailer" };

export function App() {
  const { t } = useApp();
  const [view, setView] = useState<View>({ name: "projects" });
  const [listKey, setListKey] = useState(0);
  const go = (v: View) => {
    setListKey((k) => k + 1);
    setView(v);
  };
  const inProjects = view.name === "projects" || view.name === "new" || view.name === "generate" || view.name === "project";

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">{t("appName")}</div>
        <button className={inProjects ? "nav active" : "nav"} onClick={() => go({ name: "projects" })}>
          {t("navProjects")}
        </button>
        <button className={view.name === "pilots" ? "nav active" : "nav"} onClick={() => go({ name: "pilots" })}>
          {t("navPilots")}
        </button>
        <button className={view.name === "settings" ? "nav active" : "nav"} onClick={() => go({ name: "settings" })}>
          {t("navSettings")}
        </button>
      </aside>
      <main className="content">
        {view.name === "pilots" && <Pilots />}
        {view.name === "projects" && (
          <ProjectsScreen
            key={listKey}
            onNew={() => go({ name: "new" })}
            onGenerate={() => go({ name: "generate" })}
            onOpen={(dir) => go({ name: "project", dir })}
          />
        )}
        {view.name === "new" && <NewProjectScreen onCancel={() => go({ name: "projects" })} onCreated={(dir) => go({ name: "project", dir })} />}
        {view.name === "generate" && (
          <GenerateStoryScreen
            onCancel={() => go({ name: "projects" })}
            onOpenSettings={() => go({ name: "settings" })}
            onCreated={(dir) => go({ name: "project", dir })}
            onOpenShortsTrailer={(dir) =>
              go({ name: "project", dir, initialTab: "video", initialVideoMode: "trailer" })
            }
          />
        )}
        {view.name === "project" && (
          <ProjectScreen
            key={`${view.dir}:${view.initialTab ?? ""}:${view.initialVideoMode ?? ""}`}
            dir={view.dir}
            initialTab={view.initialTab}
            initialVideoMode={view.initialVideoMode}
            onBack={() => go({ name: "projects" })}
            onOpenSettings={() => go({ name: "settings" })}
          />
        )}
        {view.name === "settings" && <SettingsScreen />}
      </main>
    </div>
  );
}
