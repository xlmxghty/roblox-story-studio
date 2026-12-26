import { textClient } from "../platform/text";
import { matchImages } from "../core/analysis/builder";
import { LanternTemplate, type LanternAvatar, lanternBrief, qualityDefault } from "./LanternTemplate";
import { useEffect, useRef, useState } from "react";
import { AnalysisCancelled } from "../core/analysis/gemini";
import { buildScenes } from "../core/analysis/scenes";
import type { Analysis } from "../core/analysis/types";
import {
  CHAPTER_ROLE_DESCRIPTION,
  createInitialChapterManifest,
  generateLongStoryPlan,
  runChapterProduction,
} from "../core/chapters/manager";
import type { ChapterManifest } from "../core/chapters/types";
import {
  applyConceptSectionsToForm,
  type ConceptSectionKey,
  type StoryConceptDraft,
} from "../core/generator/conceptAssistant";
import { generateStoryPlan, generateStoryScript } from "../core/generator/engine";
import { computeLongStoryBudget, computePacingBudget } from "../core/generator/pacing";
import type {
  BibleCharacter,
  BibleLocation,
  ChapterPlanItem,
  ScenePlanItem,
  StoryBible,
  StoryBibleState,
  StoryGenerationParams,
  StoryGenre,
} from "../core/generator/types";
import type { ContentMode, Lang, ProjectSummary, VideoFormat } from "../core/types";
import { ConceptAssistantPanel } from "./ConceptAssistantPanel";
import { useApp } from "./context";
import { Segmented } from "./Segmented";

type Step = "setup" | "review" | "generating";

const DURATION_PRESETS_MIN = [1, 3, 6, 10] as const;

const CONTENT_MODES: {
  mode: ContentMode;
  labelKey: "modeStandard" | "modeShortsTrailer" | "modeLong20" | "modeLong40";
  hintKey: "modeStandardHint" | "modeShortsTrailerHint" | "modeLong20Hint" | "modeLong40Hint";
}[] = [
  { mode: "standard", labelKey: "modeStandard", hintKey: "modeStandardHint" },
  { mode: "shorts_trailer", labelKey: "modeShortsTrailer", hintKey: "modeShortsTrailerHint" },
  { mode: "long_20m", labelKey: "modeLong20", hintKey: "modeLong20Hint" },
  { mode: "long_40m", labelKey: "modeLong40", hintKey: "modeLong40Hint" },
];

const GENRES: {
  value: StoryGenre;
  labelKey:
    | "genGenreDrama"
    | "genGenreHorror"
    | "genGenreComedy"
    | "genGenreRomance"
    | "genGenreMystery"
    | "genGenreAdventure"
    | "genGenreFantasy"
    | "genGenreCustom";
}[] = [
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
  onOpenShortsTrailer?: (dir: string) => void;
}) {
  const { repo, platform, t, err, uiLang } = useApp();
  const client = textClient(platform, () => !!abortRef.current?.signal.aborted);
  const [step, setStep] = useState<Step>("setup");
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  const [contentMode, setContentMode] = useState<ContentMode>("standard");
  const [existingProjects, setExistingProjects] = useState<ProjectSummary[]>([]);

  // Step 1: parameters
  const [idea, setIdea] = useState("");
  const [genre, setGenre] = useState<StoryGenre>("drama");
  const [customGenre, setCustomGenre] = useState("");
  const [lantern, enableLantern] = useState(false);
  const [avatar, selectAvatar] = useState<LanternAvatar>();
  const [language, setLanguage] = useState<Lang>(uiLang);
  const [durationMin, setDurationMin] = useState(3);
  const [characterCount, setCharacterCount] = useState(3);
  const [format, setFormat] = useState<VideoFormat>("16:9");
  const [includeNarrator, setIncludeNarrator] = useState(false);
  const [quality, setQuality] = useState("");
  const [notes, setNotes] = useState("");

  // Step 2: editable Story Bible
  const [bible, setBible] = useState<StoryBible | null>(null);
  const [planning, setPlanning] = useState(false);

  // Step 3: script / chapter generation state
  const mayaId = useRef<string | undefined>(undefined);
  const [projectDir, setProjectDir] = useState<string | null>(null);
  const [latestAnalysis, setLatestAnalysis] = useState<Analysis | null>(null);
  const [latestState, setLatestState] = useState<StoryBibleState | null>(null);
  const [latestChapters, setLatestChapters] = useState<ChapterManifest | null>(null);
  const [running, setRunning] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    let alive = true;
    client.ready()
      .then((v) => alive && setHasKey(v))
      .catch(() => alive && setHasKey(false));
    repo
      .list()
      .then((items) => alive && setExistingProjects(items.filter((p) => p.status === "analyzed")))
      .catch(() => undefined);
    return () => {
      alive = false;
      abortRef.current?.abort();
    };
  }, [platform, repo]);

  const isLongMode = contentMode === "long_20m" || contentMode === "long_40m";
  const model = client.model;
  const targetDurationSec =
    contentMode === "long_40m"
      ? 2400
      : contentMode === "long_20m"
        ? 1200
        : Math.max(30, Math.round(durationMin * 60));
  const budget = computePacingBudget(targetDurationSec, language);
  const longBudget = isLongMode ? computeLongStoryBudget(contentMode, language) : null;

  function selectContentMode(next: ContentMode) {
    setContentMode(next);
    setErrorMsg(null);
    if (next === "long_20m" || next === "long_40m") {
      // Long stories default to 16:9 as primary YouTube format while keeping 9:16 selectable
      setFormat("16:9");
      if (characterCount < 3) setCharacterCount(4);
    }
  }

  function applyConceptSections(concept: StoryConceptDraft, sections: ConceptSectionKey[]) {
    const next = applyConceptSectionsToForm(
      { idea, genre, customGenre, characterCount, notes },
      concept,
      sections,
      language,
    );
    setIdea(next.idea);
    setGenre(next.genre);
    setCustomGenre(next.customGenre);
    setCharacterCount(next.characterCount);
    setNotes(next.notes);
    if (contentMode === "shorts_trailer") {
      setContentMode("standard");
    }
  }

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
      ...(quality.trim() ? { qualityBrief: quality.trim() } : {}),
      notes: notes.trim() || undefined,
      ...(isLongMode ? { contentMode } : {}),
    };
  }

  async function createPlan() {
    setErrorMsg(null);
    if (!idea.trim()) {
      setErrorMsg(t("genIdeaRequired"));
      return;
    }
    const keyOk = await client.ready().catch(() => false);
    setHasKey(keyOk);
    if (!keyOk) {
      setErrorMsg((client.chat ? t("chatSetup") : t("genNoKeyNotice")));
      return;
    }

    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setPlanning(true);
    try {
      const params = buildParams();
      const plan = isLongMode
        ? await generateLongStoryPlan({
            params,
            mode: contentMode,
            transport: client.transport,
            model,
            signal: ctrl.signal,
          })
        : await generateStoryPlan({
            params,
            transport: client.transport,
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
    if (resume && client.mismatch(latestState)) return setErrorMsg(t("providerMismatch"));
    if (!bible) return;
    setErrorMsg(null);

    const keyOk = await client.ready().catch(() => false);
    setHasKey(keyOk);
    if (!keyOk) {
      setErrorMsg((client.chat ? t("chatSetup") : t("genNoKeyNotice")));
      return;
    }

    setStep("generating");
    setRunning(true);
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    try {
      if (bible.contentMode === "long_20m" || bible.contentMode === "long_40m") {
        let dir = projectDir;
        let chapMf = latestChapters;
        if (!dir || !chapMf) {
          const created = await repo.create({
            name: bible.title.trim() || t("genTitle"),
            language: bible.params.language,
            format: bible.params.format,
            contentMode: bible.contentMode,
            scriptText: "",
            scriptSource: "generated",
            characters: avatar ? [avatar] : [],
          });
          dir = created.dir;
          setProjectDir(dir);
          chapMf = createInitialChapterManifest(bible);
          const initialState: StoryBibleState = {
            version: 1,
            bible,
            model,
            provider: client.provider,
            status: "in_progress",
            completedScenes: [],
            rollingSummary: [],
            updatedAt: new Date().toISOString(),
          };
          await repo.saveStoryBible(dir, initialState);
          await repo.saveChapterManifest(dir, chapMf);
          setLatestState(initialState);
          setLatestChapters(chapMf);
        }

        const targetDir = dir;
        const result = await runChapterProduction({
          bible,
          chapterManifest: chapMf,
          existingAnalysis: resume ? latestAnalysis : null,
          existingBibleState: resume ? latestState : null,
          transport: client.transport,
          model,
          signal: ctrl.signal,
          onChapterComplete: async (snap) => {
            await repo.saveLongStorySnapshot(
              targetDir,
              snap.scriptText,
              snap.analysis,
              snap.bibleState,
              snap.chapterManifest,
            );
            setLatestAnalysis(snap.analysis);
            setLatestState(snap.bibleState);
            setLatestChapters(snap.chapterManifest);
          },
          onInterrupted: async (snap) => {
            await repo.saveLongStorySnapshot(
              targetDir,
              snap.scriptText,
              snap.analysis,
              snap.bibleState,
              snap.chapterManifest,
            );
            setLatestAnalysis(snap.analysis);
            setLatestState(snap.bibleState);
            setLatestChapters(snap.chapterManifest);
          },
        });

        setLatestAnalysis(result.analysis);
        setLatestState(result.bibleState);
        setLatestChapters(result.chapterManifest);
        props.onCreated(targetDir);
        return;
      }

      let dir = projectDir;
      if (!dir) {
        const created = await repo.create({
          name: bible.title.trim() || t("genTitle"),
          language: bible.params.language,
          format: bible.params.format,
          scriptText: "",
          scriptSource: "generated",
          characters: avatar ? [avatar] : [],
        });
        mayaId.current = created.data.characters[0]?.id;
        dir = created.dir;
        setProjectDir(dir);
        const initialState: StoryBibleState = {
          version: 1,
          bible,
          model,
          provider: client.provider,
          status: "in_progress",
          completedScenes: [],
          rollingSummary: [],
          updatedAt: new Date().toISOString(),
        };
        await repo.saveStoryBible(dir, initialState);
        setLatestState(initialState);
      }

      const targetDir = dir;
      function linkConfirmedAvatar(analysis: Analysis) {
        const id = mayaId.current;
        if (id && analysis.characters.filter(c => c.kind === "character" && c.name.trim().toLowerCase() === "maya").length === 1)
          matchImages(analysis, [{ id, name: "Maya" }]);
      }
      const result = await generateStoryScript({
        bible,
        transport: client.transport,
        model,
        signal: ctrl.signal,
        resumeFrom: resume && latestAnalysis && latestState ? { analysis: latestAnalysis, state: latestState } : undefined,
        onBatchComplete: async (snap) => {
          linkConfirmedAvatar(snap.analysis);
          await repo.saveGeneratedSnapshot(targetDir, snap.scriptText, snap.analysis, snap.state);
          setLatestAnalysis(snap.analysis);
          setLatestState(snap.state);
        },
        onInterrupted: async (snap) => {
          linkConfirmedAvatar(snap.analysis);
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

  function updateChapter(idx: number, patch: Partial<ChapterPlanItem>) {
    setBible((b) =>
      b && b.chapters
        ? { ...b, chapters: b.chapters.map((ch, i) => (i === idx ? { ...ch, ...patch } : ch)) }
        : b,
    );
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

  const isLongBible = bible?.contentMode === "long_20m" || bible?.contentMode === "long_40m";
  const totalChapters = latestChapters?.chapters.length ?? bible?.chapters?.length ?? 0;
  const doneChapters = latestChapters?.chapters.filter((c) => c.status === "completed").length ?? 0;

  const totalScenes = bible?.scenes.length ?? 0;
  const doneScenes = latestState?.completedScenes.length ?? 0;
  const pct = isLongBible
    ? totalChapters > 0
      ? Math.min(100, Math.round((doneChapters / totalChapters) * 100))
      : 0
    : totalScenes > 0
      ? Math.min(100, Math.round((doneScenes / totalScenes) * 100))
      : 0;
  const createdScenes = latestAnalysis ? buildScenes(latestAnalysis) : [];

  return (
    <section className="form">
      <header className="screen-head">
        <h1>{t("genTitle")}</h1>
        <button
          className="btn"
          onClick={() => {
            abortRef.current?.abort();
            props.onCancel();
          }}
        >
          {t("cancel")}
        </button>
      </header>

      {hasKey === false && contentMode !== "shorts_trailer" && (
        <div className="notice resume-banner" role="alert">
          <span>{(client.chat ? t("chatSetup") : t("genNoKeyNotice"))}</span>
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
          <LanternTemplate active={lantern} avatar={avatar} select={selectAvatar} disabled={planning} apply={() => {
            enableLantern(true);
            setQuality(qualityDefault);
            setLanguage("en");
            setFormat("16:9");
            selectContentMode("standard");
            setDurationMin(6);
            setGenre("mystery");
            setNotes(old => [old, lanternBrief].filter(Boolean).join("\n"));
          }} />
          {/* V4 Content Format Selector */}
          <div className="field" data-testid="content-mode-selector">
            <span>{t("contentModeLabel")}</span>
            <div className="two-col" style={{ gap: 8 }}>
              {CONTENT_MODES.map((m) => {
                const active = contentMode === m.mode;
                return (
                  <button
                    key={m.mode}
                    type="button"
                    data-testid={`mode-${m.mode}`}
                    aria-pressed={active}
                    className={active ? "card panel btn primary" : "card panel btn"}
                    style={{ textAlign: "left", padding: "10px 12px" }}
                    onClick={() => selectContentMode(m.mode)}
                  >
                    <div>
                      <strong>{t(m.labelKey)}</strong>
                    </div>
                    <small style={{ opacity: 0.85, display: "block", marginTop: 2 }}>{t(m.hintKey)}</small>
                  </button>
                );
              })}
            </div>
          </div>

          {/* V5 Optional Gemini Story Concept Assistant */}
          {lantern && <label className="field">
            <span>{uiLang === "ru" ? "Требования к истории · очистите, чтобы отключить" : "Quality brief · clear to disable"}</span>
            <textarea rows={4} value={quality} onChange={e => setQuality(e.target.value)} />
          </label>}
          <ConceptAssistantPanel
            qualityBrief={quality.trim()}
            form={{
              idea,
              genre,
              customGenre,
              characterCount,
              includeNarrator,
              notes,
              contentMode,
              durationMin,
              language,
              format,
            }}
            hasKey={hasKey}
            onOpenSettings={props.onOpenSettings}
            onApplySections={applyConceptSections}
          />

          {contentMode === "shorts_trailer" ? (
            <div className="card panel" data-testid="shorts-setup-panel" style={{ marginTop: 12 }}>
              <h2 style={{ marginTop: 0 }}>{t("shortsSetupTitle")}</h2>
              <p className="muted small">{t("shortsSetupDesc")}</p>
              {existingProjects.length === 0 ? (
                <div>
                  <p className="muted">{t("shortsSetupNoProjects")}</p>
                  <button type="button" className="btn primary" onClick={() => selectContentMode("standard")}>
                    {t("shortsSetupCreateStoryBtn")}
                  </button>
                </div>
              ) : (
                <div>
                  {existingProjects.map((proj) => (
                    <div className="row between wrap bible-card" key={proj.dir} style={{ marginBottom: 8 }}>
                      <div className="row wrap">
                        <strong>{proj.name}</strong>
                        <span className="badge">{proj.language.toUpperCase()}</span>
                        <span className="badge muted">{proj.format}</span>
                      </div>
                      <button
                        type="button"
                        className="btn primary"
                        onClick={() =>
                          props.onOpenShortsTrailer
                            ? props.onOpenShortsTrailer(proj.dir)
                            : props.onCreated(proj.dir)
                        }
                      >
                        {t("shortsSetupOpenBtn")}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <>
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
                {!isLongMode ? (
                  <div className="field">
                    <span>{t("genDurationLabel")}</span>
                    <div className="row wrap">
                      {(lantern ? [1, 3, 5, 6, 7, 8, 10] : DURATION_PRESETS_MIN).map((m) => (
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
                ) : (
                  <div className="field">
                    <span>{t("genDurationLabel")}</span>
                    <div className="row wrap">
                      <span className="badge">
                        {contentMode === "long_40m" ? t("badgeModeLong40") : t("badgeModeLong20")}
                      </span>
                      {longBudget && (
                        <small className="muted">
                          ~{longBudget.targetWordRange[0]}–{longBudget.targetWordRange[1]} words · {longBudget.totalScenes} scenes
                        </small>
                      )}
                    </div>
                  </div>
                )}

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
            </>
          )}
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

          {isLongBible && (
            <div className="bible-card" style={{ marginBottom: 12 }} data-testid="long-plan-overview">
              <div className="two-col">
                <label className="field">
                  <span>{t("longWorldLabel")}</span>
                  <textarea
                    rows={2}
                    value={bible.worldDescription ?? ""}
                    onChange={(e) => setBible({ ...bible, worldDescription: e.target.value })}
                  />
                </label>
                <label className="field">
                  <span>{t("longConflictLabel")}</span>
                  <textarea
                    rows={2}
                    value={bible.centralConflict ?? ""}
                    onChange={(e) => setBible({ ...bible, centralConflict: e.target.value })}
                  />
                </label>
              </div>
              <div className="two-col">
                <label className="field">
                  <span>{t("longClimaxLabel")}</span>
                  <textarea
                    rows={2}
                    value={bible.climaxSummary ?? ""}
                    onChange={(e) => setBible({ ...bible, climaxSummary: e.target.value })}
                  />
                </label>
                <label className="field">
                  <span>{t("longResolutionLabel")}</span>
                  <textarea
                    rows={2}
                    value={bible.resolutionSummary ?? ""}
                    onChange={(e) => setBible({ ...bible, resolutionSummary: e.target.value })}
                  />
                </label>
              </div>
            </div>
          )}

          <h3 className="h2">
            {t("genCharactersSection")} ({bible.characters.length})
          </h3>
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
              {isLongBible && (
                <div className="two-col" style={{ marginTop: 6 }}>
                  <input
                    value={c.motivation ?? ""}
                    placeholder={t("longCharMotivation")}
                    onChange={(e) => updateCharacter(i, { motivation: e.target.value })}
                  />
                  <input
                    value={c.secrets ?? ""}
                    placeholder={t("longCharSecrets")}
                    onChange={(e) => updateCharacter(i, { secrets: e.target.value })}
                  />
                </div>
              )}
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

          <h3 className="h2">
            {t("genLocationsSection")} ({bible.locations.length})
          </h3>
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

          {isLongBible && bible.chapters && bible.chapters.length > 0 ? (
            <>
              <h3 className="h2">{t("longChaptersOutline", { n: bible.chapters.length })}</h3>
              {bible.chapters.map((ch, idx) => (
                <div className="bible-card" key={ch.index} data-testid={`plan-chapter-${ch.index}`}>
                  <div className="row between wrap">
                    <strong>#{ch.index}</strong>
                    <span className="badge muted">
                      {CHAPTER_ROLE_DESCRIPTION[ch.role][bible.params.language]}
                    </span>
                  </div>
                  <input
                    style={{ marginTop: 6 }}
                    value={ch.title}
                    onChange={(e) => updateChapter(idx, { title: e.target.value })}
                  />
                  <textarea
                    rows={2}
                    value={ch.summary}
                    onChange={(e) => updateChapter(idx, { summary: e.target.value })}
                  />
                  <input
                    value={ch.newPlotProgress}
                    placeholder={t("longChapterNewProgress")}
                    onChange={(e) => updateChapter(idx, { newPlotProgress: e.target.value })}
                  />
                </div>
              ))}
            </>
          ) : (
            <>
              <h3 className="h2">
                {t("genScenesSection")} ({bible.scenes.length})
              </h3>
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
                        onChange={(e) =>
                          updateScene(i, { targetDurationSec: Math.max(10, Number(e.target.value) || 30) })
                        }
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
            </>
          )}

          <div className="row between" style={{ marginTop: 20 }}>
            <button className="btn" onClick={() => setStep("setup")}>
              ← {t("genBackToParams")}
            </button>
            <button className="btn primary" onClick={() => void runScriptGeneration(false)}>
              {isLongBible ? t("longApproveAndStartBtn") : t("genStartScript")}
            </button>
          </div>
        </div>
      )}

      {step === "generating" && bible && (
        <div className="card panel">
          <h2>{t("genProgressTitle")}</h2>
          <p role="status">
            <strong>
              {isLongBible
                ? t("longProgressChapters", { done: doneChapters, total: totalChapters })
                : t("genProgressCount", { done: doneScenes, total: totalScenes })}
            </strong>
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
            {!running && (isLongBible ? doneChapters < totalChapters : doneScenes < totalScenes) && (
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
