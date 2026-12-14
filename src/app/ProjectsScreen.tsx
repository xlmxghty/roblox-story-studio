import { useEffect, useState } from "react";
import type { ProjectSummary } from "../core/types";
import { useApp } from "./context";
import { formatDate, useProjectImage } from "./hooks";

function Card({ p, onOpen }: { p: ProjectSummary; onOpen: () => void }) {
  const { t, uiLang } = useApp();
  const thumb = useProjectImage(p.dir, p.thumbnail);
  return (
    <button className="card project-card" onClick={onOpen} aria-label={p.name}>
      <div className={p.format === "9:16" ? "thumb vertical" : "thumb"}>
        {thumb ? <img src={thumb} alt="" /> : <span className="thumb-empty">{p.format}</span>}
      </div>
      <div className="card-body">
        <h3>{p.name}</h3>
        <div className="meta">
          <span className="badge">{p.language.toUpperCase()}</span>
          <span className="badge">{p.format}</span>
          {p.contentMode === "long_20m" && <span className="badge">{t("badgeModeLong20")}</span>}
          {p.contentMode === "long_40m" && <span className="badge">{t("badgeModeLong40")}</span>}
          {p.contentMode === "shorts_trailer" && <span className="badge">{t("badgeModeShorts")}</span>}
          <span className="badge muted">{p.status === "analyzed" ? t("statusAnalyzed") : t("statusDraft")}</span>
          {p.recovered && <span className="badge warn">{t("recoveredBadge")}</span>}
        </div>
        <p className="muted small">
          {p.characterCount === 1 ? t("characterCountOne", { n: 1 }) : t("characterCountMany", { n: p.characterCount })}
        </p>
        <p className="muted small">
          {t("updated")}: {formatDate(p.updatedAt, uiLang)}
        </p>
      </div>
    </button>
  );
}

export function ProjectsScreen(props: { onNew: () => void; onGenerate: () => void; onOpen: (dir: string) => void }) {
  const { repo, t, err } = useApp();
  const [items, setItems] = useState<ProjectSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    repo
      .list()
      .then((r) => alive && setItems(r))
      .catch((e) => alive && setError(t("loadError", { msg: err(e) })));
    return () => {
      alive = false;
    };
  }, [repo, t, err]);

  return (
    <section>
      <header className="screen-head">
        <h1>{t("projectsTitle")}</h1>
        <div className="row">
          <button className="btn" onClick={props.onGenerate}>
            {t("createWithAi")}
          </button>
          <button className="btn primary" onClick={props.onNew}>
            + {t("newProject")}
          </button>
        </div>
      </header>
      {error && <p className="error">{error}</p>}
      {!items && !error && <p className="muted">{t("loadingProjects")}</p>}
      {items && items.length === 0 && (
        <div className="empty">
          <h2>{t("projectsEmptyTitle")}</h2>
          <p className="muted">{t("projectsEmptyText")}</p>
          <div className="row" style={{ justifyContent: "center" }}>
            <button className="btn" onClick={props.onGenerate}>
              {t("createWithAi")}
            </button>
            <button className="btn primary" onClick={props.onNew}>
              + {t("newProject")}
            </button>
          </div>
        </div>
      )}
      {items && items.length > 0 && (
        <div className="grid">
          {items.map((p) => (
            <Card key={p.dir} p={p} onOpen={() => props.onOpen(p.dir)} />
          ))}
        </div>
      )}
    </section>
  );
}
