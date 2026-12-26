import { textClient } from "../platform/text";
import { loadProfiles } from "./VoiceProfiles";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { analyzeWithGemini } from "../core/analysis/gemini";
import { analyzeLocal, type ScriptFormat } from "../core/analysis/local";
import { buildScenes, reviewCount, totalDuration } from "../core/analysis/scenes";
import { EMOTIONS, newId, type Analysis, type AnalysisLine, type Emotion, type ReviewReason } from "../core/analysis/types";
import type { ProjectData } from "../core/types";
import type { Key } from "../i18n";
import { useApp } from "./context";
import { SceneAiControls, type PendingLineRewrite } from "./SceneAiControls";

const EMOTION_KEY: Record<Emotion, Key> = {
  neutral: "emoNeutral", happy: "emoHappy", sad: "emoSad", angry: "emoAngry",
  surprised: "emoSurprised", scared: "emoScared", excited: "emoExcited", thoughtful: "emoThoughtful",
};
const REASON_KEY: Record<ReviewReason, Key> = {
  unknown_speaker: "reasonUnknown", pronoun: "reasonPronoun", not_in_source: "reasonNotInSource",
  low_confidence: "reasonLowConfidence", rare_name: "reasonRare",
};

type SaveState = "saved" | "saving" | "unsaved" | "error";
type Filter = "all" | "review" | "spoken";

export function AnalysisTab(props: {
  brief?: string;
  dir: string;
  data: ProjectData;
  flushScript: () => Promise<void>;
  onData: (d: ProjectData) => void;
  onScriptText?: (text: string) => void;
}) {
  const { repo, platform, t, err, confirm } = useApp();
  const client = textClient(platform, () => !!cancel.current);
  const { dir, data } = props;
  const [profiles] = useState(() => loadProfiles(platform.settings) ?? []);
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [format, setFormat] = useState<"auto" | ScriptFormat>("auto");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [save, setSave] = useState<SaveState>("saved");
  const [filter, setFilter] = useState<Filter>("all");
  const [hasKey, setHasKey] = useState(false);
  const [pendingLineAi, setPendingLineAi] = useState<PendingLineRewrite | null>(null);

  const ref = useRef<Analysis | null>(null);
  const dirty = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const cancel = useRef(false);

  useEffect(() => {
    let alive = true;
    void client.ready().then((v) => alive && setHasKey(v)).catch(() => alive && setHasKey(false));
    repo
      .loadAnalysis(dir)
      .then((a) => {
        if (!alive) return;
        ref.current = a;
        setAnalysis(a);
        setLoaded(true);
      })
      .catch((e) => alive && (setError(err(e)), setLoaded(true)));
    return () => {
      alive = false;
    };
  }, [repo, platform, dir, err]);

  const flush = useCallback(async () => {
    window.clearTimeout(timer.current);
    if (!dirty.current || !ref.current) return;
    dirty.current = false;
    setSave("saving");
    try {
      props.onData(await repo.saveAnalysis(dir, structuredClone(ref.current)));
      setSave(dirty.current ? "unsaved" : "saved");
    } catch (e) {
      dirty.current = true;
      setSave("error");
      setError(t("analysisSaveFailed", { msg: err(e) }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo, dir, t, err]);

  useEffect(() => {
    const onHide = () => void flush();
    window.addEventListener("blur", onHide);
    return () => {
      window.removeEventListener("blur", onHide);
      void flush();
    };
  }, [flush]);

  /** Every manual edit goes through here: change a copy, remember it, save soon. */
  const edit = (fn: (a: Analysis) => void) => {
    if (!ref.current) return;
    const next = structuredClone(ref.current);
    fn(next);
    ref.current = next;
    setAnalysis(next);
    dirty.current = true;
    setSave("unsaved");
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void flush(), platform.autosaveMs);
  };

  async function run(kind: "local" | "gemini") {
    if (analysis && !(await confirm(t("overwriteConfirm")))) return;
    setBusy(true);
    setError(null);
    cancel.current = false;
    window.clearTimeout(timer.current);
    try {
      await props.flushScript();
      const project = await repo.load(dir);
      if (project.scriptText.trim() === "") throw new Error(t("scriptRequired"));
      const common = {
        text: project.scriptText,
        language: project.data.language,
        scriptSha256: project.data.script.textSha256,
        projectCharacters: project.data.characters.map((c) => ({ id: c.id, name: c.name })),
      };
      const result =
        kind === "local"
          ? analyzeLocal({ ...common, format: format === "auto" ? undefined : format })
          : await analyzeWithGemini({
              ...common,
              model: client.model,
              transport: props.brief ? { generate: req => client.transport.generate({
                ...req, prompt: req.prompt + "\nContext for emotion and intonation only. Preserve every source line exactly.\n" + props.brief,
              }) } : client.transport,
              onProgress: (done, total) => setProgress({ done, total }),
              isCancelled: () => cancel.current,
            });
      if (kind === "gemini") result.provider = client.provider;
      dirty.current = false;
      const saved = await repo.saveAnalysis(dir, structuredClone(result));
      props.onData(saved);
      ref.current = result;
      setAnalysis(result);
      setSave("saved");
      setFilter("all");
    } catch (e) {
      setError(`${err(e)} ${t("analysisKept")}`);
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }

  const scenes = useMemo(() => (analysis ? buildScenes(analysis) : []), [analysis]);
  const stale = analysis !== null && analysis.basedOnScriptSha256 !== data.script.textSha256;

  if (!loaded) return null;

  const methodLabel = analysis
    ? analysis.method === "rules-a"
      ? t("methodRulesA")
      : analysis.method === "rules-b"
        ? t("methodRulesB")
        : analysis.provider === "chatgpt" ? "ChatGPT · " + analysis.model : t("methodGemini", { model: analysis.model ?? "" })
    : "";

  const shown = (analysis?.lines ?? []).filter((l) => (filter === "review" ? l.needsReview : filter === "spoken" ? l.included : true));
  const nReview = analysis ? reviewCount(analysis.lines) : 0;
  const saveLabel = save === "saved" ? t("saved") : save === "saving" ? t("saving") : save === "unsaved" ? t("unsaved") : "";

  return (
    <div className="analysis">
      <p className="muted">{t("analysisIntro")}</p>

      <div className="card panel">
        <div className="row wrap">
          <label className="inline">
            <span>{t("analyzeFormat")}</span>
            <select value={format} onChange={(e) => setFormat(e.target.value as "auto" | ScriptFormat)} disabled={busy}>
              <option value="auto">{t("formatAuto")}</option>
              <option value="A">{t("formatA")}</option>
              <option value="B">{t("formatB")}</option>
            </select>
          </label>
          <button className="btn" onClick={() => void run("local")} disabled={busy}>
            {t("analyzeLocal")}
          </button>
          <button className="btn primary" onClick={() => void run("gemini")} disabled={busy || !hasKey} title={hasKey ? "" : (client.chat ? t("chatSetup") : t("geminiNeedsKey"))}>
            {(client.chat ? t("analyzeGemini").replaceAll("Gemini","ChatGPT") : t("analyzeGemini"))}
          </button>
          {busy && (
            <>
              <span role="status" className="muted">
                {t("analyzing")} {progress ? t("analyzeProgress", { done: Math.min(progress.done + 1, progress.total), total: progress.total }) : ""}
              </span>
              <button className="btn" onClick={() => (cancel.current = true)}>
                {t("cancel2")}
              </button>
            </>
          )}
        </div>
        <p className="muted small">{t("localHintB")}</p>
        <p className="muted small">{hasKey ? (client.chat ? t("geminiPrivacy").replaceAll("Gemini","ChatGPT") : t("geminiPrivacy")) : (client.chat ? t("chatSetup") : t("geminiNeedsKey"))}</p>
      </div>

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {stale && <p className="notice">{t("staleBanner")}</p>}

      {!analysis && <p className="muted">{t("noAnalysis")}</p>}

      {analysis && (
        <>
          <div className="row wrap stats">
            <span className="badge muted">{methodLabel}</span>
            <span className="badge">{t("statLines", { n: analysis.lines.filter((l) => l.included).length })}</span>
            <span className="badge">{t("statScenes", { n: scenes.length })}</span>
            <span className="badge">{t("statLocations", { n: analysis.locations.length })}</span>
            <span className="badge">{t("statDuration", { n: totalDuration(scenes) })}</span>
            {nReview > 0 && <span className="badge warn">{t("statReview", { n: nReview })}</span>}
            <span className={`save-state ${save}`} role="status">
              {saveLabel}
            </span>
          </div>

          <h2 className="h2">{t("sectionCharacters")}</h2>
          <div className="table">
            {analysis.characters.map((c) => {
              const used = analysis.lines.filter((l) => l.speakerId === c.id).length;
              return (
                <div className="trow" key={c.id}>
                  <input
                    defaultValue={c.name}
                    aria-label={`${t("sectionCharacters")}: ${c.name}`}
                    onBlur={(e) => e.target.value.trim() !== c.name && e.target.value.trim() !== "" && edit((a) => void (a.characters.find((x) => x.id === c.id)!.name = e.target.value.trim()))}
                  />
                  {c.kind === "narrator" ? (
                    <span className="badge muted">{t("narratorBadge")}</span>
                  ) : (
                    <select
                      aria-label={`${t("fieldCharacters")}: ${c.name}`}
                      value={c.imageCharacterId ?? ""}
                      onChange={(e) => edit((a) => void (a.characters.find((x) => x.id === c.id)!.imageCharacterId = e.target.value || null))}
                    >
                      <option value="">{t("noImage")}</option>
                      {data.characters.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}{profiles.filter(profile => profile.image && profile.image === p.image.sha256).map(profile => " · ★ " + profile.name).join("")}
                        </option>
                      ))}
                    </select>
                  )}
                  <span className="muted small">{t("usedIn", { n: used })}</span>
                  <button className="btn" disabled={used > 0} onClick={() => edit((a) => void (a.characters = a.characters.filter((x) => x.id !== c.id)))}>
                    {t("deleteItem")}
                  </button>
                </div>
              );
            })}
            <button className="btn" onClick={() => edit((a) => void a.characters.push({ id: newId("ch"), name: t("newCharacterName"), aliases: [], kind: "character", imageCharacterId: null }))}>
              + {t("addCharacter")}
            </button>
          </div>

          <h2 className="h2">{t("sectionLocations")}</h2>
          <div className="table">
            {analysis.locations.map((loc) => {
              const used = analysis.lines.filter((l) => l.locationId === loc.id).length;
              return (
                <div className="trow loc" key={loc.id}>
                  <input
                    defaultValue={loc.name}
                    aria-label={`${t("sectionLocations")}: ${loc.name}`}
                    onBlur={(e) => e.target.value.trim() !== loc.name && e.target.value.trim() !== "" && edit((a) => void (a.locations.find((x) => x.id === loc.id)!.name = e.target.value.trim()))}
                  />
                  <textarea
                    rows={2}
                    defaultValue={loc.description}
                    placeholder={t("locDescriptionPlaceholder")}
                    aria-label={`${t("locDescriptionPlaceholder")} (${loc.name})`}
                    onBlur={(e) => e.target.value !== loc.description && edit((a) => void (a.locations.find((x) => x.id === loc.id)!.description = e.target.value))}
                  />
                  <span className="muted small">{t("usedIn", { n: used })}</span>
                  <button className="btn" disabled={used > 0} onClick={() => edit((a) => void (a.locations = a.locations.filter((x) => x.id !== loc.id)))}>
                    {t("deleteItem")}
                  </button>
                </div>
              );
            })}
            <button className="btn" onClick={() => edit((a) => void a.locations.push({ id: newId("loc"), name: t("newLocationName"), description: "" }))}>
              + {t("addLocation")}
            </button>
          </div>

          <h2 className="h2">{t("sectionScenes")}</h2>
          <ul className="scene-list">
            {scenes.map((s) => (
              <li key={s.index}>
                {t("sceneRow", { n: s.index + 1, loc: analysis.locations.find((l) => l.id === s.locationId)?.name ?? "?", lines: s.lineIds.length, sec: s.durationSec })}{" "}
                <span className={s.firstUse ? "badge" : "badge muted"}>{s.firstUse ? t("sceneNew") : t("sceneReused")}</span>
              </li>
            ))}
          </ul>

          <SceneAiControls
            dir={dir}
            data={data}
            analysis={analysis}
            scenes={scenes}
            pendingLineRequest={pendingLineAi}
            onClearLineRequest={() => setPendingLineAi(null)}
            onApplied={(res, updatedProject) => {
              window.clearTimeout(timer.current);
              dirty.current = false;
              ref.current = res.analysis;
              setAnalysis(res.analysis);
              setSave("saved");
              props.onData(updatedProject);
              props.onScriptText?.(res.scriptText);
            }}
          />

          <div className="row between">
            <h2 className="h2">{t("sectionLines")}</h2>
            <div className="seg" role="radiogroup" aria-label={t("sectionLines")}>
              {(["all", "review", "spoken"] as Filter[]).map((f) => (
                <button key={f} role="radio" aria-checked={filter === f} className={filter === f ? "seg-item active" : "seg-item"} onClick={() => setFilter(f)}>
                  {f === "all" ? t("filterAll") : f === "review" ? t("filterReview", { n: nReview }) : t("filterSpoken")}
                </button>
              ))}
            </div>
          </div>
          <div className="lines">
            {shown.map((l) => (
              <LineRow key={l.id} l={l} a={analysis} edit={edit} onRewriteAi={(lineId, instr) => setPendingLineAi({ lineId, instruction: instr })} />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function LineRow(props: {
  l: AnalysisLine;
  a: Analysis;
  edit: (fn: (a: Analysis) => void) => void;
  onRewriteAi: (lineId: string, instruction: string) => void;
}) {
  const { t } = useApp();
  const { l, a, edit, onRewriteAi } = props;
  const [aiOpen, setAiOpen] = useState(false);
  const [aiInstr, setAiInstr] = useState("");
  const upd = (fn: (x: AnalysisLine) => void) => edit((an) => void fn(an.lines.find((x) => x.id === l.id)!));
  const checked = (x: AnalysisLine) => {
    x.needsReview = false;
    x.reviewReason = null;
    x.origin = "manual";
  };
  const index = a.lines.findIndex((x) => x.id === l.id);
  const move = (d: -1 | 1) =>
    edit((an) => {
      const i = an.lines.findIndex((x) => x.id === l.id);
      const j = i + d;
      if (j < 0 || j >= an.lines.length) return;
      [an.lines[i], an.lines[j]] = [an.lines[j]!, an.lines[i]!];
    });
  return (
    <div className={l.needsReview ? "line review" : l.included ? "line" : "line muted-line"} data-testid="line">
      <div className="row wrap">
        <select aria-label={t("noSpeaker")} value={l.speakerId ?? ""} onChange={(e) => upd((x) => { x.speakerId = e.target.value || null; checked(x); })}>
          <option value="">{t("noSpeaker")}</option>
          {a.characters.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        <select aria-label={t("lineEmotion")} value={l.emotion} onChange={(e) => upd((x) => void (x.emotion = e.target.value as Emotion))}>
          {EMOTIONS.map((em) => (
            <option key={em} value={em}>
              {t(EMOTION_KEY[em])}
            </option>
          ))}
        </select>
        <select aria-label={t("lineLocation")} value={l.locationId} onChange={(e) => upd((x) => void (x.locationId = e.target.value))}>
          {a.locations.map((loc) => (
            <option key={loc.id} value={loc.id}>
              {loc.name}
            </option>
          ))}
        </select>
        <label className="inline">
          <input type="checkbox" checked={l.included} onChange={(e) => upd((x) => void (x.included = e.target.checked))} />
          <span>{t("includeLine")}</span>
        </label>
      </div>
      <textarea rows={2} value={l.text} aria-label={t("sectionLines")} onChange={(e) => upd((x) => { x.text = e.target.value; if (x.reviewReason === "not_in_source") checked(x); })} />
      {l.needsReview && (
        <div className="row review-note">
          <span>⚠ {t(REASON_KEY[l.reviewReason ?? "unknown_speaker"])}</span>
          <button className="btn" onClick={() => upd(checked)}>
            {t("markChecked")}
          </button>
        </div>
      )}
      <details>
        <summary>{t("lineDetails")}</summary>
        <div className="row wrap">
          <label className="inline">
            <span>{t("lineIntonation")}</span>
            <input defaultValue={l.intonation} onBlur={(e) => e.target.value !== l.intonation && upd((x) => void (x.intonation = e.target.value))} />
          </label>
          <label className="inline">
            <span>{t("lineAction")}</span>
            <input defaultValue={l.action} onBlur={(e) => e.target.value !== l.action && upd((x) => void (x.action = e.target.value))} />
          </label>
          <label className="inline">
            <span>{t("lineTransition")}</span>
            <select value={l.transition} onChange={(e) => upd((x) => void (x.transition = e.target.value as "cut" | "fade"))}>
              <option value="cut">{t("transCut")}</option>
              <option value="fade">{t("transFade")}</option>
            </select>
          </label>
        </div>
      </details>
      <div className="row">
        <button className="btn" disabled={index === 0} onClick={() => move(-1)}>↑ {t("moveUp")}</button>
        <button className="btn" disabled={index === a.lines.length - 1} onClick={() => move(1)}>↓ {t("moveDown")}</button>
        <button
          className="btn"
          onClick={() =>
            edit((an) => {
              const i = an.lines.findIndex((x) => x.id === l.id);
              an.lines.splice(i + 1, 0, { id: newId("ln"), kind: "dialogue", speakerId: null, text: "", emotion: "neutral", intonation: "", action: "", locationId: l.locationId, transition: "cut", included: true, needsReview: false, reviewReason: null, origin: "manual" });
            })
          }
        >
          + {t("addLineAfter")}
        </button>
        <button className="btn" onClick={() => setAiOpen((v) => !v)}>
          {t("aiEditLine")}
        </button>
        <button className="btn" onClick={() => edit((an) => void (an.lines = an.lines.filter((x) => x.id !== l.id)))}>
          {t("deleteItem")}
        </button>
      </div>
      {aiOpen && (
        <div className="row wrap">
          <input
            style={{ flex: 1 }}
            value={aiInstr}
            placeholder={t("aiInstructionPlaceholder")}
            aria-label={t("aiInstructionLabel")}
            onChange={(e) => setAiInstr(e.target.value)}
          />
          <button
            className="btn primary"
            onClick={() => {
              onRewriteAi(l.id, aiInstr);
              setAiOpen(false);
              setAiInstr("");
            }}
          >
            {t("aiRewriteLineBtn")}
          </button>
        </div>
      )}
    </div>
  );
}
