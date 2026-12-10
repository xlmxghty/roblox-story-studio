import { useEffect, useRef, useState } from "react";
import { AnalysisCancelled, DEFAULT_GEMINI_MODEL } from "../core/analysis/gemini";
import { buildScenes } from "../core/analysis/scenes";
import type { Analysis } from "../core/analysis/types";
import { generateStoryPlan, generateStoryScript } from "../core/generator/engine";
import { computePacingBudget } from "../core/generator/pacing";
import type {
  BibleCharacter,
  BibleLocation,
  ScenePlanItem,
  StoryBible,
  StoryBibleState,
  StoryGenerationParams,
  StoryGenre,
} from "../core/generator/types";
import type { Lang, VideoFormat } from "../core/types";
import { useApp } from "./context";
import { Segmented } from "./Segmented";

type Step = "setup" | "review" | "generating";

const DURATION_PRESETS_MIN = [1, 3, 6, 10] as const;

const GENRES: { value: StoryGenre; labelKey: "genGenreDrama" | "genGenreHorror" | "genGenreComedy" | "genGenreRomance" | "genGenreMystery" | "genGenreAdventure" | "genGenreFantasy" | "genGenreCustom" }[] = [
  { value: "drama", labelKey: "genGenreDrama" },
  { value: "horror", labelKey: "genGenreHorror" },
  { value: "comedy", labelKey: "genGenreComedy" },
  { value: "romance", labelKey: "genGenreRomance" },
  { value: "mystery", labelKey: "genGenreMystery" },
  { value: "adventure", labelKey: "genGenreAdventure" },
  { value: "fantasy", labelKey: "genGenreFantasy" },
  { value: "custom", labelKey: "genGenreCustom" },
];

export function GenerateStoryScreen(props: {
  onCancel: () => void;
  onOpenSettings: () => void;
  onCreated: (dir: string) => void;
}) {
  const { repo, platform, t, err, uiLang } = useApp();
  const [step, setStep] = useState<Step>("setup");
  const [hasKey, setHasKey] = useState<boolean | null>(null);

  // Step 1: parameters
  const [idea, setIdea] = useState("");
  const [genre, setGenre] = useState<StoryGenre>("drama");
  const [customGenre, setCustomGenre] = useState("");
  const [language, setLanguage] = useState<Lang>(uiLang);
  const [durationMin, setDurationMin] = useState(3);
  const [characterCount, setCharacterCount] = useState(3);
  const [format, setFormat] = useState<VideoFormat>("16:9");
  const [includeNarrator, setIncludeNarrator] = useState(false);
  const [notes, setNotes] = useState("");

  // Step 2: editable Story Bible
  const [bible, setBible] = useState<StoryBible | null>(null);
  const [planning, setPlanning] = useState(false);

  // Step 3: script generation state
  const [projectDir, setProjectDir] = useState<string | null>(null);
  const [latestAnalysis, setLatestAnalysis] = useState<Analysis | null>(null);
  const [latestState, setLatestState] = useState<StoryBibleState | null>(null);
  const [running, setRunning] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    let alive = true;
    platform.secrets
      .has("gemini_api_key")
      .then((v) => alive && setHasKey(v))
      .catch(() => alive && setHasKey(false));
    return () => {
      alive = false;
      abortRef.current?.abort();
    };
  }, [platform]);

  const model = platform.settings.get("geminiModel")?.trim() || DEFAULT_GEMINI_MODEL;
  const targetDurationSec = Math.max(30, Math.round(durationMin * 60));
  const budget = computePacingBudget(targetDurationSec, language);

  function buildParams(): StoryGenerationParams {
    return {
      idea: idea.trim(),
      genre,
      customGenre: customGenre.trim() || undefined,
      language,
      format,
      targetDurationSec,
      characterCount: Math.max(1, Math.min(12, Math.round(characterCount))),
      includeNarrator,
      notes: notes.trim() || undefined,
    };
  }

  async function createPlan() {
    setErrorMsg(null);
    if (!idea.trim()) {
      setErrorMsg(t("genIdeaRequired"));
      return;
    }
    const keyOk = await platform.secrets.has("gemini_api_key").catch(() => false);
    setHasKey(keyOk);
    if (!keyOk) {
      setErrorMsg(t("genNoKeyNotice"));
      return;
    }

    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setPlanning(true);
    try {
      const plan = await generateStoryPlan({
        params: buildParams(),
        transport: platform.gemini,
        model,
        signal: ctrl.signal,
      });
      setBible(plan);
      setStep("review");
    } catch (e) {
      if (!(e instanceof AnalysisCancelled)) setErrorMsg(err(e));
    } finally {
      setPlanning(false);
      abortRef.current = null;
    }
  }

  async function runScriptGeneration(resume: boolean) {
    if (!bible) return;
    setErrorMsg(null);

    const keyOk = await platform.secrets.has("gemini_api_key").catch(() => false);
    setHasKey(keyOk);
    if (!keyOk) {
      setErrorMsg(t("genNoKeyNotice"));
      return;
    }

    setStep("generating");
    setRunning(true);
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    try {
      let dir = projectDir;
      if (!dir) {
        const created = await repo.create({
          name: bible.title.trim() || t("genTitle"),
          language: bible.params.language,
          format: bible.params.format,
          scriptText: "",
          scriptSource: "generated",
          characters: [],
        });
        dir = created.dir;
        setProjectDir(dir);
        const initialState: StoryBibleState = {
          version: 1,
          bible,
          model,
          status: "in_progress",
          completedScenes: [],
          rollingSummary: [],
          updatedAt: new Date().toISOString(),
        };
        await repo.saveStoryBible(dir, initialState);
        setLatestState(initialState);
      }

      const targetDir = dir;
      const result = await generateStoryScript({
        bible,
        transport: platform.gemini,
        model,
        signal: ctrl.signal,
        resumeFrom: resume && latestAnalysis && latestState ? { analysis: latestAnalysis, state: latestState } : undefined,
        onBatchComplete: async (snap) => {
          await repo.saveGeneratedSnapshot(targetDir, snap.scriptText, snap.analysis, snap.state);
          setLatestAnalysis(snap.analysis);
          setLatestState(snap.state);
        },
        onInterrupted: async (snap) => {
          await repo.saveGeneratedSnapshot(targetDir, snap.scriptText, snap.analysis, snap.state);
          setLatestAnalysis(snap.analysis);
          setLatestState(snap.state);
        },
      });

      setLatestAnalysis(result.analysis);
      setLatestState(result.state);
      props.onCreated(targetDir);
    } catch (e) {
      if (!(e instanceof AnalysisCancelled)) setErrorMsg(err(e));
    } finally {
      setRunning(false);
      abortRef.current = null;
    }
  }

  function updateCharacter(idx: number, patch: Partial<BibleCharacter>) {
    setBible((b) =>
      b ? { ...b, characters: b.characters.map((c, i) => (i === idx ? { ...c, ...patch } : c)) } : b,
    );
  }

  function updateLocation(idx: number, patch: Partial<BibleLocation>) {
    setBible((b) => {
      if (!b) return b;
      const prevName = b.locations[idx]?.name;
      const locations = b.locations.map((l, i) => (i === idx ? { ...l, ...patch } : l));
      const scenes =
        patch.name !== undefined && prevName !== undefined
          ? b.scenes.map((s) => (s.location === prevName ? { ...s, location: patch.name! } : s))
          : b.scenes;
      return { ...b, locations, scenes };
    });
  }

  function updateScene(idx: number, patch: Partial<ScenePlanItem>) {
    setBible((b) =>
      b ? { ...b, scenes: b.scenes.map((s, i) => (i === idx ? { ...s, ...patch } : s)) } : b,
    );
  }

  function removeScene(idx: number) {
    setBible((b) => {
      if (!b || b.scenes.length <= 1) return b;
      const scenes = b.scenes.filter((_, i) => i !== idx).map((s, i) => ({ ...s, index: i + 1 }));
      return { ...b, scenes };
    });
  }

  function addScene() {
    setBible((b) => {
      if (!b) return b;
      const loc = b.locations[0]?.name ?? "";
      const next: ScenePlanItem = {
        index: b.scenes.length + 1,
        title: `${t("genSceneTitle")} ${b.scenes.length + 1}`,
        location: loc,
        participants: b.characters.slice(0, 2).map((c) => c.name),
        summary: "",
        transition: "cut",
        targetDurationSec: 35,
      };
      return { ...b, scenes: [...b.scenes, next] };
    });
  }

  const totalScenes = bible?.scenes.length ?? 0;
  const doneScenes = latestState?.completedScenes.length ?? 0;
  const pct = totalScenes > 0 ? Math.min(100, Math.round((doneScenes / totalScenes) * 100)) : 0;
  const createdScenes = latestAnalysis ? buildScenes(latestAnalysis) : [];

  return (
    <section className="form">
      <header className="screen-head">
        <h1>{t("genTitle")}</h1>
        <button className="btn" onClick={() => { abortRef.current?.abort(); props.onCancel(); }}>
          {t("cancel")}
        </button>
      </header>

      {hasKey === false && (
        <div className="notice resume-banner" role="alert">
          <span>{t("genNoKeyNotice")}</span>
          <button className="btn primary" onClick={props.onOpenSettings}>
            {t("genOpenSettings")}
          </button>
        </div>
      )}

      {errorMsg && (
        <p className="error" role="alert">
          {errorMsg}
        </p>
      )}

      {step === "setup" && (
        <div>
          <label className="field">
            <span>{t("genIdeaLabel")} *</span>
            <textarea
              rows={4}
              value={idea}
              onChange={(e) => setIdea(e.target.value)}
              placeholder={t("genIdeaPlaceholder")}
              aria-label={t("genIdeaLabel")}
            />
          </label>

          <div className="two-col">
            <label className="field">
              <span>{t("genGenreLabel")}</span>
              <select
                value={genre}
                aria-label={t("genGenreLabel")}
                onChange={(e) => setGenre(e.target.value as StoryGenre)}
              >
                {GENRES.map((g) => (
                  <option key={g.value} value={g.value}>
                    {t(g.labelKey)}
                  </option>
                ))}
              </select>
              <input
                value={customGenre}
                onChange={(e) => setCustomGenre(e.target.value)}
                placeholder={t("genCustomGenrePlaceholder")}
              />
            </label>

            <div className="field">
              <span>{t("fieldLanguage")}</span>
              <Segmented
                label={t("fieldLanguage")}
                value={language}
                onChange={setLanguage}
                options={[
                  { value: "ru", label: t("langRu") },
                  { value: "en", label: t("langEn") },
                ]}
              />
            </div>
          </div>

          <div className="two-col">
            <div className="field">
              <span>{t("genDurationLabel")}</span>
              <div className="row wrap">
                {DURATION_PRESETS_MIN.map((m) => (
                  <button
                    key={m}
                    type="button"
                    className={durationMin === m ? "btn primary" : "btn"}
                    onClick={() => setDurationMin(m)}
                  >
                    {t("genDurationMin", { n: m })}
                  </button>
                ))}
              </div>
              <small className="muted">
                {t("genDurationEstimate", { scenes: budget.recommendedScenes, lines: budget.targetLines })}
              </small>
            </div>

            <div className="field">
              <span>{t("fieldFormat")}</span>
              <Segmented
                label={t("fieldFormat")}
                value={format}
                onChange={setFormat}
                options={[
                  { value: "16:9", label: "16:9" },
                  { value: "9:16", label: "9:16" },
                ]}
              />
            </div>
          </div>

          <div className="two-col">
            <label className="field">
              <span>{t("genCharCountLabel")}</span>
              <input
                type="number"
                min={1}
                max={12}
                value={characterCount}
                aria-label={t("genCharCountLabel")}
                onChange={(e) => setCharacterCount(Math.max(1, Math.min(12, Number(e.target.value) || 1)))}
              />
            </label>

            <div className="field">
              <span>&nbsp;</span>
              <label className="inline">
                <input
                  type="checkbox"
                  checked={includeNarrator}
                  onChange={(e) => setIncludeNarrator(e.target.checked)}
                />
                {t("genNarratorLabel")}
              </label>
            </div>
          </div>

          <label className="field">
            <span>{t("genNotesLabel")}</span>
            <textarea
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder={t("genNotesPlaceholder")}
              aria-label={t("genNotesLabel")}
            />
          </label>

          <div className="row end">
            {planning && (
              <button className="btn" onClick={() => abortRef.current?.abort()}>
                {t("genStop")}
              </button>
            )}
            <button
              className="btn primary"
              disabled={planning || hasKey === false}
              onClick={() => void createPlan()}
            >
              {planning ? t("genCreatingPlan") : t("genCreatePlan")}
            </button>
          </div>
        </div>
      )}

      {step === "review" && bible && (
        <div>
          <h2>{t("genPlanTitle")}</h2>
          <p className="muted small">{t("genPlanHint")}</p>

          <label className="field">
            <span>{t("genStoryTitle")}</span>
            <input
              value={bible.title}
              aria-label={t("genStoryTitle")}
              onChange={(e) => setBible({ ...bible, title: e.target.value })}
            />
          </label>

          <label className="field">
            <span>{t("genSynopsis")}</span>
            <textarea
              rows={3}
              value={bible.synopsis}
              aria-label={t("genSynopsis")}
              onChange={(e) => setBible({ ...bible, synopsis: e.target.value })}
            />
          </label>

          <h3 className="h2">{t("genCharactersSection")} ({bible.characters.length})</h3>
          {bible.characters.map((c, i) => (
            <div className="bible-card" key={i}>
              <div className="two-col">
                <input
                  value={c.name}
                  aria-label={`${t("genCharName")} ${i + 1}`}
                  placeholder={t("genCharName")}
                  onChange={(e) => updateCharacter(i, { name: e.target.value })}
                />
                <input
                  value={c.role}
                  placeholder={t("genCharRole")}
                  onChange={(e) => updateCharacter(i, { role: e.target.value })}
                />
              </div>
              <input
                value={c.traits}
                placeholder={t("genCharTraits")}
                onChange={(e) => updateCharacter(i, { traits: e.target.value })}
              />
              <div className="two-col">
                <input
                  value={c.relationships}
                  placeholder={t("genCharRelations")}
                  onChange={(e) => updateCharacter(i, { relationships: e.target.value })}
                />
                <input
                  value={c.speechStyle}
                  placeholder={t("genCharSpeech")}
                  onChange={(e) => updateCharacter(i, { speechStyle: e.target.value })}
                />
              </div>
            </div>
          ))}
          <button
            className="btn"
            onClick={() =>
              setBible({
                ...bible,
                characters: [
                  ...bible.characters,
                  { name: t("newCharacterName"), aliases: [], role: "", traits: "", relationships: "", speechStyle: "" },
                ],
              })
            }
          >
            + {t("addCharacter")}
          </button>

          <h3 className="h2">{t("genLocationsSection")} ({bible.locations.length})</h3>
          {bible.locations.map((l, i) => (
            <div className="trow loc" key={i} style={{ marginBottom: 8 }}>
              <input
                value={l.name}
                aria-label={`${t("genLocationsSection")} ${i + 1}`}
                onChange={(e) => updateLocation(i, { name: e.target.value })}
              />
              <input
                value={l.description}
                onChange={(e) => updateLocation(i, { description: e.target.value })}
              />
              <button
                className="btn"
                disabled={bible.locations.length <= 1}
                onClick={() =>
                  setBible({ ...bible, locations: bible.locations.filter((_, idx) => idx !== i) })
                }
              >
                {t("remove")}
              </button>
            </div>
          ))}
          <button
            className="btn"
            onClick={() =>
              setBible({ ...bible, locations: [...bible.locations, { name: t("newLocationName"), description: "" }] })
            }
          >
            + {t("addLocation")}
          </button>

          <h3 className="h2">{t("genScenesSection")} ({bible.scenes.length})</h3>
          {bible.scenes.map((s, i) => {
            const approxLines = Math.max(3, Math.round(s.targetDurationSec / 4.2));
            return (
              <div className="bible-card" key={i}>
                <div className="row wrap">
                  <strong>#{s.index}</strong>
                  <input
                    style={{ flex: 1 }}
                    value={s.title}
                    aria-label={`${t("genSceneTitle")} ${s.index}`}
                    placeholder={t("genSceneTitle")}
                    onChange={(e) => updateScene(i, { title: e.target.value })}
                  />
                  <select
                    value={s.location}
                    onChange={(e) => updateScene(i, { location: e.target.value })}
                  >
                    {bible.locations.map((l) => (
                      <option key={l.name} value={l.name}>
                        {l.name}
                      </option>
                    ))}
                  </select>
                  <select
                    value={s.transition}
                    onChange={(e) => updateScene(i, { transition: e.target.value as "cut" | "fade" })}
                  >
                    <option value="cut">{t("transCut")}</option>
                    <option value="fade">{t("transFade")}</option>
                  </select>
                  <input
                    type="number"
                    min={10}
                    max={240}
                    style={{ width: 76 }}
                    value={s.targetDurationSec}
                    aria-label={t("genSceneDurationSec")}
                    onChange={(e) => updateScene(i, { targetDurationSec: Math.max(10, Number(e.target.value) || 30) })}
                  />
                  <small className="muted">{t("genSceneApproxLines", { n: approxLines })}</small>
                  <button className="btn" disabled={bible.scenes.length <= 1} onClick={() => removeScene(i)}>
                    {t("remove")}
                  </button>
                </div>
                <textarea
                  rows={2}
                  value={s.summary}
                  placeholder={t("genSceneGoal")}
                  onChange={(e) => updateScene(i, { summary: e.target.value })}
                />
                <small className="muted">
                  {t("genSceneParticipants")}: {s.participants.join(", ")}
                </small>
              </div>
            );
          })}
          <button className="btn" onClick={addScene}>
            + {t("genAddScene")}
          </button>

          <div className="row between" style={{ marginTop: 20 }}>
            <button className="btn" onClick={() => setStep("setup")}>
              ← {t("genBackToParams")}
            </button>
            <button className="btn primary" onClick={() => void runScriptGeneration(false)}>
              {t("genStartScript")}
            </button>
          </div>
        </div>
      )}

      {step === "generating" && bible && (
        <div className="card panel">
          <h2>{t("genProgressTitle")}</h2>
          <p role="status">
            <strong>{t("genProgressCount", { done: doneScenes, total: totalScenes })}</strong>
            {" · "}
            {running
              ? t("genStatusRunning")
              : latestState?.status === "completed"
                ? t("genStatusCompleted")
                : latestState?.status === "cancelled"
                  ? t("genStatusCancelled")
                  : t("genStatusFailed")}
          </p>
          <div className="progress-bar" aria-label={t("genProgressTitle")}>
            <div className="progress-fill" style={{ width: `${pct}%` }} />
          </div>

          <div className="row" style={{ marginTop: 12 }}>
            {running && (
              <button className="btn" onClick={() => abortRef.current?.abort()}>
                {t("genStop")}
              </button>
            )}
            {!running && doneScenes < totalScenes && (
              <button className="btn primary" onClick={() => void runScriptGeneration(true)}>
                {t("genContinue")}
              </button>
            )}
            {!running && projectDir && (
              <button className="btn" onClick={() => props.onCreated(projectDir)}>
                {t("genOpenProject")}
              </button>
            )}
          </div>

          {createdScenes.length > 0 && (
            <div style={{ marginTop: 16 }}>
              <h3>{t("genCreatedScenes")}</h3>
              <ol className="scene-list">
                {createdScenes.map((s) => {
                  const locName =
                    latestAnalysis?.locations.find((l) => l.id === s.locationId)?.name ?? s.locationId;
                  return (
                    <li key={s.index}>
                      {t("sceneRow", { n: s.index + 1, loc: locName, lines: s.lineIds.length, sec: s.durationSec })}
                    </li>
                  );
                })}
              </ol>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
