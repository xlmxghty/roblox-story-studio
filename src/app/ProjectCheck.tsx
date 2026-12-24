import { useEffect, useState } from "react";
import { checkProject } from "../core/projectCheck";
import type { ProjectData } from "../core/types";
import { useApp } from "./context";

type Destination = "script" | "analysis" | "characters" | "backgrounds" | "audio" | "video" | "youtube";
type Step = { to: Destination; label: string; done: boolean };

export function ProjectCheck({ dir, data, hasText, navigate, running }: {
  dir: string; data: ProjectData; hasText: boolean; navigate: (to: Destination) => void; running: boolean;
}) {
  const { repo, platform, uiLang, t } = useApp();
  const l = (en: string, ru: string) => uiLang === "ru" ? ru : en;
  const [open, expand] = useState(false);
  const [tick, refresh] = useState(0);
  const [result, show] = useState<Awaited<ReturnType<typeof checkProject>>>();
  const [error, fail] = useState(false);
  useEffect(() => {
    if (!open) return;
    let live = true;
    show(undefined);
    fail(false);
    checkProject(repo, platform.fs, dir, data).then(r => { if (live) show(r); }, () => { if (live) fail(true); });
    return () => { live = false; };
  }, [open, tick, repo, platform, dir, data, running]);

  const steps: Step[] = [];
  const add = (to: Destination, label: string, done = false) => steps.push({ to, label, done });
  const r = result;
  if (r) {
    if (!hasText) add("script", l("Add the script", "Добавьте сценарий"));
    else if (r.outdated) add("analysis", l("Script changed · review analysis", "Сценарий изменён · проверьте разбор"));
    else if (!r.scenes) add("analysis", l("Analyse the script or include lines", "Разберите сценарий или включите реплики"));
    else {
      add("analysis", l(`Scenes: ${r.scenes} · locations: ${r.locations}`, `Сцен: ${r.scenes} · локаций: ${r.locations}`), true);
      if (r.unknown) add("analysis", l("Assign speakers", "Назначьте говорящих") + " · " + r.unknown);
      if (r.broken.length) add("characters", l("Restore images", "Восстановите изображения") + " · " + r.broken.join(", "));
      if (r.unlinked.length) {
        const upload = !data.characters.length;
        add(upload ? "characters" : "analysis", (upload ? l("Add avatars", "Добавьте аватары") :
          l("Link avatars in Analysis", "Свяжите аватары в разборе")) + " · " + r.unlinked.join(", "));
      } else if (!r.broken.length && r.actors) add("analysis", l("Linked avatars", "Аватары привязаны") + " · " + r.actors, true);
      if (r.missing.length) add("backgrounds", l("Import backgrounds", "Импортируйте фоны") + " · " + r.missing.join(", "));
      else add("backgrounds", t("tabBackgrounds") + " · " + r.locations, true);
      if (r.mismatch.length) add("backgrounds", l("Review crop", "Проверьте кадрирование") + " · " + r.mismatch.join(", "));
      if (r.voices.length) add("audio", l("Choose voices", "Выберите голоса") + " · " + r.voices.join(", "));
      const action = running ? l("Queue running", "Идёт озвучка") : r.ready === r.total ? t("tabAudio") :
        r.interrupted ? l("Review paused queue", "Проверьте приостановленную очередь") :
        l("Voice missing or changed lines", "Доозвучьте отсутствующие и изменённые");
      add("audio", action + " · " + r.ready + "/" + r.total +
        (r.stale ? l(" · outdated: ", " · устарело: ") + r.stale : ""), r.ready === r.total && !running);
      add("youtube", "YouTube " + data.format + " · " + (r.metadata < 0 ? l("Check draft file", "Проверьте файл черновика") :
        r.metadata + "/4"), r.metadata === 4);
    }
  }
  if (r && (r.movie || (hasText && !r.outdated && r.scenes))) {
    const labels = {
      missing: l("Preview and export · no tracked MP4 in renders", "Предпросмотр и экспорт · MP4 в renders не найден по сохранённому пути"),
      changed: l("Project changed since export · review MP4", "После экспорта проект изменён · проверьте MP4"),
      unknown: l("MP4 freshness unknown", "Актуальность MP4 неизвестна"),
      unchanged: l("Saved inputs match export", "Сохранённые параметры совпадают с экспортом"),
    };
    const { state, file } = r.exportInfo;
    const movie = { to: "video" as const, label: [labels[state], file].filter(Boolean).join(" · "), done: state === "unchanged" };
    steps.splice(steps.at(-1)?.to === "youtube" ? steps.length - 1 : steps.length, 0, movie);
  }
  const next = steps.find(s => !s.done);
  return <div className="project-check">
    <button className="btn" aria-expanded={open} onClick={() => expand(!open)}>
      {l("Project check", "Проверка проекта")} {open ? "▴" : "▾"}
    </button>
    {open && <div className="card panel" data-testid="project-check">
      <div className="row between wrap">
        <small>{error ? l("Cannot read project files", "Ошибка чтения файлов проекта") : !r ? "…" :
          l("Saved files · refresh after edits", "Сохранённые файлы · обновите после правок")}</small>
        <button className="btn" onClick={() => refresh(tick + 1)}>{l("Refresh check", "Проверить снова")}</button>
      </div>
      {steps.map(s => <button key={s.label} className={s === next ? "btn primary" : "btn"}
        onClick={() => { expand(false); navigate(s.to); }}>
        {s.done ? "✓ " : s === next ? "→ " : "○ "}{s.label}
      </button>)}
      {r && r.movie && data.format === "16:9" && <p className="muted">
        {l("For a vertical cut, open Video → Shorts Trailer or Shorts Factory.",
          "Для вертикальной версии откройте Видео → Shorts Trailer или Shorts Factory.")}
      </p>}
    </div>}
  </div>;
}
