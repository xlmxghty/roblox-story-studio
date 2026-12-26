import { textClient } from "../platform/text";
import { useEffect, useRef, useState } from "react";
import { AnalysisCancelled, GeminiError } from "../core/analysis/gemini";
import {
  CONCEPT_SECTION_KEYS,
  expandUserIdea,
  generateConceptFromScratch,
  improveConceptSection,
  improveStorySettings,
  VALID_STORY_GENRES,
  type ConceptAssistantMode,
  type ConceptAssistantResult,
  type ConceptCharacterItem,
  type ConceptSectionKey,
  type StoryConceptDraft,
  type StorySetupFormState,
} from "../core/generator/conceptAssistant";
import type { StoryGenre } from "../core/generator/types";
import type { Key } from "../i18n";
import { useApp } from "./context";

const GENRE_LABEL_KEYS: Record<StoryGenre, Key> = {
  drama: "genGenreDrama",
  horror: "genGenreHorror",
  comedy: "genGenreComedy",
  romance: "genGenreRomance",
  mystery: "genGenreMystery",
  adventure: "genGenreAdventure",
  fantasy: "genGenreFantasy",
  custom: "genGenreCustom",
};

const SECTION_LABEL_KEYS: Record<ConceptSectionKey, Key> = {
  idea_premise: "conceptSecIdea",
  genre_subgenres: "conceptSecGenre",
  world_setting: "conceptSecWorld",
  conflict_mystery: "conceptSecConflict",
  characters: "conceptSecCharacters",
  plot_threads: "conceptSecPlotThreads",
  style_notes: "conceptSecStyle",
};

export function ConceptAssistantPanel(props: {
  qualityBrief?: string;
  form: StorySetupFormState;
  hasKey: boolean | null;
  onOpenSettings: () => void;
  onApplySections: (concept: StoryConceptDraft, sections: ConceptSectionKey[]) => void;
}) {
  const { platform, t, err } = useApp();
  const client = textClient(platform, () => !!abortRef.current?.signal.aborted);
  const { form, hasKey, onOpenSettings, onApplySections } = props;

  const [extraWishes, setExtraWishes] = useState("");
  const [busyMode, setBusyMode] = useState<ConceptAssistantMode | null>(null);
  const [busySection, setBusySection] = useState<ConceptSectionKey | null>(null);
  const [lastMode, setLastMode] = useState<ConceptAssistantMode | null>(null);

  const [result, setResult] = useState<ConceptAssistantResult | null>(null);
  const [selectedConceptIdx, setSelectedConceptIdx] = useState(0);
  const [selectedSections, setSelectedSections] = useState<Set<ConceptSectionKey>>(
    () => new Set(CONCEPT_SECTION_KEYS),
  );

  const [errorState, setErrorState] = useState<{ message: string; isQuota?: boolean; isNoKey?: boolean } | null>(null);
  const [appliedNotice, setAppliedNotice] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const model = client.model;
  const activeConcept = result?.concepts[selectedConceptIdx] ?? result?.concepts[0] ?? null;

  async function runMode(mode: ConceptAssistantMode) {
    setErrorState(null);
    setAppliedNotice(null);
    setLastMode(mode);

    if (mode === "expand_idea" && !form.idea.trim()) {
      setErrorState({ message: t("conceptNeedIdeaForExpand") });
      return;
    }
    if (mode === "improve_settings" && !form.idea.trim() && !form.notes.trim()) {
      setErrorState({ message: t("conceptNeedSettingsForImprove") });
      return;
    }

    const keyOk = await client.ready().catch(() => false);
    if (!keyOk) {
      setErrorState({ message: (client.chat ? t("chatSetup") : t("conceptNoKeyHint")), isNoKey: true });
      return;
    }

    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setBusyMode(mode);

    try {
      let res: ConceptAssistantResult;
      if (mode === "from_scratch") {
        res = await generateConceptFromScratch({
          language: form.language,
          contentMode: form.contentMode,
          durationMin: form.durationMin,
          format: form.format,
          extraWishes: [extraWishes.trim(), props.qualityBrief].filter(Boolean).join("\n") || undefined,
          transport: client.transport,
          model,
          signal: ctrl.signal,
        });
      } else if (mode === "expand_idea") {
        res = await expandUserIdea({
          idea: form.idea,
          extraWishes: [extraWishes.trim(), props.qualityBrief].filter(Boolean).join("\n") || undefined,
          currentGenre: form.genre,
          language: form.language,
          contentMode: form.contentMode,
          durationMin: form.durationMin,
          format: form.format,
          transport: client.transport,
          model,
          signal: ctrl.signal,
        });
      } else {
        res = await improveStorySettings({
          form,
          extraWishes: [extraWishes.trim(), props.qualityBrief].filter(Boolean).join("\n") || undefined,
          transport: client.transport,
          model,
          signal: ctrl.signal,
        });
      }
      setResult(res);
      setSelectedConceptIdx(0);
      setSelectedSections(new Set(CONCEPT_SECTION_KEYS));
    } catch (e) {
      if (e instanceof AnalysisCancelled) {
        return;
      }
      if (e instanceof GeminiError && e.code === "quota") {
        setErrorState({ message: t("conceptQuotaNotice"), isQuota: true });
      } else if (e instanceof GeminiError && e.code === "no_key") {
        setErrorState({ message: (client.chat ? t("chatSetup") : t("conceptNoKeyHint")), isNoKey: true });
      } else {
        setErrorState({ message: err(e) });
      }
    } finally {
      setBusyMode(null);
      abortRef.current = null;
    }
  }

  async function handleImproveSingleSection(section: ConceptSectionKey) {
    if (!result || !activeConcept) return;
    setErrorState(null);
    setAppliedNotice(null);

    const keyOk = await client.ready().catch(() => false);
    if (!keyOk) {
      setErrorState({ message: (client.chat ? t("chatSetup") : t("conceptNoKeyHint")), isNoKey: true });
      return;
    }

    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setBusySection(section);

    try {
      const upgraded = await improveConceptSection({
        concept: activeConcept,
        section,
        language: form.language,
        contentMode: form.contentMode,
        durationMin: form.durationMin,
        format: form.format,
        instruction: [extraWishes.trim(), props.qualityBrief].filter(Boolean).join("\n") || undefined,
        transport: client.transport,
        model,
        signal: ctrl.signal,
      });
      setResult((prev) =>
        prev
          ? {
              ...prev,
              concepts: prev.concepts.map((c, idx) => (idx === selectedConceptIdx ? upgraded : c)),
            }
          : prev,
      );
    } catch (e) {
      if (e instanceof AnalysisCancelled) return;
      if (e instanceof GeminiError && e.code === "quota") {
        setErrorState({ message: t("conceptQuotaNotice"), isQuota: true });
      } else {
        setErrorState({ message: err(e) });
      }
    } finally {
      setBusySection(null);
      abortRef.current = null;
    }
  }

  function updateActiveConcept(mutator: (c: StoryConceptDraft) => StoryConceptDraft) {
    setResult((prev) =>
      prev
        ? {
            ...prev,
            concepts: prev.concepts.map((c, idx) => (idx === selectedConceptIdx ? mutator(c) : c)),
          }
        : prev,
    );
  }

  function updateCharacter(charIdx: number, patch: Partial<ConceptCharacterItem>) {
    updateActiveConcept((c) => ({
      ...c,
      characters: c.characters.map((ch, i) => (i === charIdx ? { ...ch, ...patch } : ch)),
    }));
  }

  function toggleSection(sec: ConceptSectionKey) {
    setSelectedSections((prev) => {
      const next = new Set(prev);
      if (next.has(sec)) next.delete(sec);
      else next.add(sec);
      return next;
    });
  }

  function handleApply(sections: ConceptSectionKey[]) {
    if (!activeConcept || sections.length === 0) return;
    onApplySections(activeConcept, sections);
    setAppliedNotice(
      form.contentMode === "shorts_trailer" ? t("conceptAppliedSwitchHint") : t("conceptAppliedNotice"),
    );
  }

  const busy = busyMode !== null || busySection !== null;

  return (
    <div
      className="card panel"
      data-testid="concept-assistant-panel"
      style={{ marginTop: 12, marginBottom: 14 }}
    >
      <div className="row between wrap" style={{ marginBottom: 6 }}>
        <div>
          <h2 style={{ margin: "0 0 2px", fontSize: 16 }}>{(client.chat ? t("conceptTitle").replaceAll("Gemini","ChatGPT") : t("conceptTitle"))}</h2>
          <p className="muted small" style={{ margin: 0 }}>
            {t("conceptOptionalHint")}
          </p>
        </div>
        {busy && (
          <button type="button" className="btn" onClick={() => abortRef.current?.abort()}>
            {t("conceptCancelBtn")}
          </button>
        )}
      </div>

      {form.contentMode === "shorts_trailer" && (
        <p className="muted small" style={{ margin: "6px 0" }}>
          {t("conceptShortsNote")}
        </p>
      )}

      <div className="row wrap" style={{ marginTop: 8, gap: 8 }}>
        <button
          type="button"
          className="btn"
          data-testid="concept-mode-from_scratch"
          disabled={busy || hasKey === false}
          onClick={() => void runMode("from_scratch")}
        >
          {t("conceptModeScratch")}
        </button>
        <button
          type="button"
          className="btn"
          data-testid="concept-mode-expand_idea"
          disabled={busy || hasKey === false}
          onClick={() => void runMode("expand_idea")}
        >
          {t("conceptModeExpand")}
        </button>
        <button
          type="button"
          className="btn"
          data-testid="concept-mode-improve_settings"
          disabled={busy || hasKey === false}
          onClick={() => void runMode("improve_settings")}
        >
          {t("conceptModeImprove")}
        </button>
      </div>

      <label className="field" style={{ marginTop: 8, marginBottom: 0 }}>
        <span className="small muted">{t("conceptExtraWishesLabel")}</span>
        <input
          value={extraWishes}
          disabled={busy}
          aria-label={t("conceptExtraWishesLabel")}
          placeholder={t("conceptExtraWishesPlaceholder")}
          onChange={(e) => setExtraWishes(e.target.value)}
        />
      </label>

      {busy && (
        <p className="small" role="status" style={{ marginTop: 8, marginBottom: 0 }}>
          {busySection ? (client.chat ? t("conceptStatusImprovingSection").replaceAll("Gemini","ChatGPT") : t("conceptStatusImprovingSection")) : (client.chat ? t("conceptStatusGenerating").replaceAll("Gemini","ChatGPT") : t("conceptStatusGenerating"))}
        </p>
      )}

      {errorState && (
        <div
          className="row between wrap"
          role="alert"
          data-testid="concept-assistant-error"
          style={{ marginTop: 8 }}
        >
          <span className="error">{errorState.message}</span>
          <div className="row wrap">
            {errorState.isNoKey && (
              <button type="button" className="btn primary" onClick={onOpenSettings}>
                {t("genOpenSettings")}
              </button>
            )}
            {lastMode && !errorState.isNoKey && (
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void runMode(lastMode)}
              >
                {t("conceptRetryBtn")}
              </button>
            )}
          </div>
        </div>
      )}

      {appliedNotice && (
        <p className="small" role="status" data-testid="concept-applied-notice" style={{ marginTop: 8, marginBottom: 0 }}>
          {appliedNotice}
        </p>
      )}

      {result && activeConcept && (
        <div
          className="bible-card"
          data-testid="concept-preview-panel"
          style={{ marginTop: 12, padding: 12 }}
        >
          <div className="row between wrap" style={{ marginBottom: 8 }}>
            <strong>{t("conceptPreviewTitle")}</strong>
            {result.concepts.length > 1 && (
              <div className="row wrap" role="tablist" aria-label={t("conceptPreviewTitle")}>
                {result.concepts.map((c, idx) => (
                  <button
                    key={idx}
                    type="button"
                    role="tab"
                    aria-selected={idx === selectedConceptIdx}
                    data-testid={`concept-option-${idx}`}
                    className={idx === selectedConceptIdx ? "btn primary" : "btn"}
                    onClick={() => setSelectedConceptIdx(idx)}
                  >
                    {t("conceptOptionTab", { n: idx + 1 })}: {c.selectedTitle.slice(0, 24)}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Mode 3 Diagnostic Critique */}
          {result.critique && (
            <div className="card panel" data-testid="concept-critique-panel" style={{ marginBottom: 12 }}>
              <strong className="small">{t("conceptCritiqueTitle")}</strong>
              {result.critique.summary && (
                <p className="small" style={{ margin: "6px 0" }}>
                  {result.critique.summary}
                </p>
              )}
              {result.critique.weaknesses.length > 0 && (
                <div className="small" style={{ marginBottom: 6 }}>
                  <strong>{t("conceptCritiqueWeaknesses")}:</strong>
                  <ul style={{ margin: "2px 0 0 18px" }}>
                    {result.critique.weaknesses.map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                </div>
              )}
              {result.critique.contradictions.length > 0 && (
                <div className="small" style={{ marginBottom: 6 }}>
                  <strong>{t("conceptCritiqueContradictions")}:</strong>
                  <ul style={{ margin: "2px 0 0 18px" }}>
                    {result.critique.contradictions.map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                </div>
              )}
              {result.critique.genreAlignmentNote && (
                <p className="small muted" style={{ margin: "4px 0" }}>
                  <strong>{t("conceptCritiqueGenreFit")}:</strong> {result.critique.genreAlignmentNote}
                </p>
              )}
              {result.critique.characterConflictLogicNote && (
                <p className="small muted" style={{ margin: "4px 0" }}>
                  <strong>{t("conceptCritiqueLogic")}:</strong> {result.critique.characterConflictLogicNote}
                </p>
              )}
              {result.critique.intrigueBoostSuggestions.length > 0 && (
                <div className="small" style={{ marginTop: 4 }}>
                  <strong>{t("conceptCritiqueIntrigue")}:</strong>
                  <ul style={{ margin: "2px 0 0 18px" }}>
                    {result.critique.intrigueBoostSuggestions.map((s, i) => (
                      <li key={i}>{s}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {/* Section 1: Idea, Titles & Premise */}
          <div className="card panel" style={{ marginBottom: 10 }} data-testid="concept-section-idea_premise">
            <div className="row between wrap" style={{ marginBottom: 6 }}>
              <label className="inline">
                <input
                  type="checkbox"
                  checked={selectedSections.has("idea_premise")}
                  onChange={() => toggleSection("idea_premise")}
                />
                <strong>{t(SECTION_LABEL_KEYS.idea_premise)}</strong>
              </label>
              <div className="row wrap">
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => void handleImproveSingleSection("idea_premise")}
                >
                  {t("conceptImproveSectionBtn")}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => handleApply(["idea_premise"])}
                >
                  {t("conceptApplySectionBtn")}
                </button>
              </div>
            </div>

            <div className="row wrap" style={{ marginBottom: 6 }}>
              <span className="small muted">{t("conceptTitleOptionsLabel")}:</span>
              {activeConcept.titleOptions.map((titleOpt, i) => (
                <button
                  key={i}
                  type="button"
                  className={activeConcept.selectedTitle === titleOpt ? "btn primary" : "btn"}
                  onClick={() => updateActiveConcept((c) => ({ ...c, selectedTitle: titleOpt }))}
                >
                  {titleOpt}
                </button>
              ))}
            </div>

            <label className="field">
              <span className="small">{t("conceptSelectedTitleLabel")}</span>
              <input
                value={activeConcept.selectedTitle}
                aria-label={t("conceptSelectedTitleLabel")}
                onChange={(e) => updateActiveConcept((c) => ({ ...c, selectedTitle: e.target.value }))}
              />
            </label>
            <label className="field">
              <span className="small">{t("conceptCoreIdeaLabel")}</span>
              <textarea
                rows={2}
                value={activeConcept.coreIdea}
                aria-label={t("conceptCoreIdeaLabel")}
                onChange={(e) => updateActiveConcept((c) => ({ ...c, coreIdea: e.target.value }))}
              />
            </label>
            <label className="field" style={{ marginBottom: 0 }}>
              <span className="small">{t("conceptPremiseLabel")}</span>
              <textarea
                rows={3}
                value={activeConcept.premise}
                aria-label={t("conceptPremiseLabel")}
                onChange={(e) => updateActiveConcept((c) => ({ ...c, premise: e.target.value }))}
              />
            </label>
          </div>

          {/* Section 2: Genre, Subgenres & Audience */}
          <div className="card panel" style={{ marginBottom: 10 }} data-testid="concept-section-genre_subgenres">
            <div className="row between wrap" style={{ marginBottom: 6 }}>
              <label className="inline">
                <input
                  type="checkbox"
                  checked={selectedSections.has("genre_subgenres")}
                  onChange={() => toggleSection("genre_subgenres")}
                />
                <strong>{t(SECTION_LABEL_KEYS.genre_subgenres)}</strong>
              </label>
              <div className="row wrap">
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => void handleImproveSingleSection("genre_subgenres")}
                >
                  {t("conceptImproveSectionBtn")}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => handleApply(["genre_subgenres"])}
                >
                  {t("conceptApplySectionBtn")}
                </button>
              </div>
            </div>
            <div className="two-col">
              <div className="field">
                <span className="small">{t("genGenreLabel")}</span>
                <select
                  value={activeConcept.genre}
                  aria-label={`${t("conceptPreviewTitle")}: ${t("genGenreLabel")}`}
                  onChange={(e) => updateActiveConcept((c) => ({ ...c, genre: e.target.value as StoryGenre }))}
                >
                  {VALID_STORY_GENRES.map((g) => (
                    <option key={g} value={g}>
                      {t(GENRE_LABEL_KEYS[g])}
                    </option>
                  ))}
                </select>
              </div>
              <label className="field">
                <span className="small">{t("conceptSubgenresLabel")}</span>
                <input
                  value={activeConcept.subgenres.join(", ")}
                  aria-label={t("conceptSubgenresLabel")}
                  onChange={(e) =>
                    updateActiveConcept((c) => ({
                      ...c,
                      subgenres: e.target.value
                        .split(",")
                        .map((s) => s.trim())
                        .filter(Boolean),
                    }))
                  }
                />
              </label>
            </div>
            <label className="field" style={{ marginBottom: 0 }}>
              <span className="small">{t("conceptAudienceLabel")}</span>
              <input
                value={activeConcept.targetAudience}
                aria-label={t("conceptAudienceLabel")}
                onChange={(e) => updateActiveConcept((c) => ({ ...c, targetAudience: e.target.value }))}
              />
            </label>
          </div>

          {/* Section 3: World, Place & Time */}
          <div className="card panel" style={{ marginBottom: 10 }} data-testid="concept-section-world_setting">
            <div className="row between wrap" style={{ marginBottom: 6 }}>
              <label className="inline">
                <input
                  type="checkbox"
                  checked={selectedSections.has("world_setting")}
                  onChange={() => toggleSection("world_setting")}
                />
                <strong>{t(SECTION_LABEL_KEYS.world_setting)}</strong>
              </label>
              <div className="row wrap">
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => void handleImproveSingleSection("world_setting")}
                >
                  {t("conceptImproveSectionBtn")}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => handleApply(["world_setting"])}
                >
                  {t("conceptApplySectionBtn")}
                </button>
              </div>
            </div>
            <label className="field">
              <span className="small">{t("conceptPlaceTimeLabel")}</span>
              <input
                value={activeConcept.settingPlaceTime}
                aria-label={t("conceptPlaceTimeLabel")}
                onChange={(e) => updateActiveConcept((c) => ({ ...c, settingPlaceTime: e.target.value }))}
              />
            </label>
            <label className="field" style={{ marginBottom: 0 }}>
              <span className="small">{t("conceptWorldDescLabel")}</span>
              <textarea
                rows={2}
                value={activeConcept.worldDescription}
                aria-label={t("conceptWorldDescLabel")}
                onChange={(e) => updateActiveConcept((c) => ({ ...c, worldDescription: e.target.value }))}
              />
            </label>
          </div>

          {/* Section 4: Central Conflict & Mystery */}
          <div className="card panel" style={{ marginBottom: 10 }} data-testid="concept-section-conflict_mystery">
            <div className="row between wrap" style={{ marginBottom: 6 }}>
              <label className="inline">
                <input
                  type="checkbox"
                  checked={selectedSections.has("conflict_mystery")}
                  onChange={() => toggleSection("conflict_mystery")}
                />
                <strong>{t(SECTION_LABEL_KEYS.conflict_mystery)}</strong>
              </label>
              <div className="row wrap">
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => void handleImproveSingleSection("conflict_mystery")}
                >
                  {t("conceptImproveSectionBtn")}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => handleApply(["conflict_mystery"])}
                >
                  {t("conceptApplySectionBtn")}
                </button>
              </div>
            </div>
            <label className="field">
              <span className="small">{t("conceptConflictLabel")}</span>
              <textarea
                rows={2}
                value={activeConcept.centralConflict}
                aria-label={t("conceptConflictLabel")}
                onChange={(e) => updateActiveConcept((c) => ({ ...c, centralConflict: e.target.value }))}
              />
            </label>
            <label className="field" style={{ marginBottom: 0 }}>
              <span className="small">{t("conceptMysteryLabel")}</span>
              <textarea
                rows={2}
                value={activeConcept.centralMystery}
                aria-label={t("conceptMysteryLabel")}
                onChange={(e) => updateActiveConcept((c) => ({ ...c, centralMystery: e.target.value }))}
              />
            </label>
          </div>

          {/* Section 5: Characters */}
          <div className="card panel" style={{ marginBottom: 10 }} data-testid="concept-section-characters">
            <div className="row between wrap" style={{ marginBottom: 6 }}>
              <label className="inline">
                <input
                  type="checkbox"
                  checked={selectedSections.has("characters")}
                  onChange={() => toggleSection("characters")}
                />
                <strong>{t(SECTION_LABEL_KEYS.characters)}</strong>
              </label>
              <div className="row wrap">
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => void handleImproveSingleSection("characters")}
                >
                  {t("conceptImproveSectionBtn")}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => handleApply(["characters"])}
                >
                  {t("conceptApplySectionBtn")}
                </button>
              </div>
            </div>
            <div className="two-col" style={{ marginBottom: 8 }}>
              <label className="field">
                <span className="small">{t("conceptMainCharCountLabel")}</span>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={activeConcept.mainCharacterCount}
                  onChange={(e) =>
                    updateActiveConcept((c) => ({
                      ...c,
                      mainCharacterCount: Math.max(1, Math.min(10, Number(e.target.value) || 1)),
                    }))
                  }
                />
              </label>
              <label className="field">
                <span className="small">{t("conceptSupportCharCountLabel")}</span>
                <input
                  type="number"
                  min={0}
                  max={10}
                  value={activeConcept.supportingCharacterCount}
                  onChange={(e) =>
                    updateActiveConcept((c) => ({
                      ...c,
                      supportingCharacterCount: Math.max(0, Math.min(10, Number(e.target.value) || 0)),
                    }))
                  }
                />
              </label>
            </div>
            {activeConcept.characters.map((ch, idx) => (
              <div className="bible-card" key={idx} style={{ marginBottom: 6 }}>
                <div className="row wrap">
                  <input
                    style={{ flex: 1 }}
                    value={ch.name}
                    placeholder={t("genCharName")}
                    onChange={(e) => updateCharacter(idx, { name: e.target.value })}
                  />
                  <select
                    value={ch.role}
                    onChange={(e) => updateCharacter(idx, { role: e.target.value as "main" | "supporting" })}
                  >
                    <option value="main">{t("conceptRoleMain")}</option>
                    <option value="supporting">{t("conceptRoleSupporting")}</option>
                  </select>
                  <button
                    type="button"
                    className="btn"
                    disabled={activeConcept.characters.length <= 1}
                    onClick={() =>
                      updateActiveConcept((c) => ({
                        ...c,
                        characters: c.characters.filter((_, i) => i !== idx),
                      }))
                    }
                  >
                    {t("remove")}
                  </button>
                </div>
                <input
                  style={{ marginTop: 4 }}
                  value={ch.description}
                  placeholder={t("conceptCharDescPlaceholder")}
                  onChange={(e) => updateCharacter(idx, { description: e.target.value })}
                />
                <div className="two-col" style={{ marginTop: 4 }}>
                  <input
                    value={ch.motivation}
                    placeholder={t("longCharMotivation")}
                    onChange={(e) => updateCharacter(idx, { motivation: e.target.value })}
                  />
                  <input
                    value={ch.relationships}
                    placeholder={t("genCharRelations")}
                    onChange={(e) => updateCharacter(idx, { relationships: e.target.value })}
                  />
                </div>
              </div>
            ))}
          </div>

          {/* Section 6: Plot Threads */}
          <div className="card panel" style={{ marginBottom: 10 }} data-testid="concept-section-plot_threads">
            <div className="row between wrap" style={{ marginBottom: 6 }}>
              <label className="inline">
                <input
                  type="checkbox"
                  checked={selectedSections.has("plot_threads")}
                  onChange={() => toggleSection("plot_threads")}
                />
                <strong>{t(SECTION_LABEL_KEYS.plot_threads)}</strong>
              </label>
              <div className="row wrap">
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => void handleImproveSingleSection("plot_threads")}
                >
                  {t("conceptImproveSectionBtn")}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => handleApply(["plot_threads"])}
                >
                  {t("conceptApplySectionBtn")}
                </button>
              </div>
            </div>
            <label className="field" style={{ marginBottom: 0 }}>
              <span className="small">{t("conceptPlotThreadsLabel")}</span>
              <textarea
                rows={3}
                value={activeConcept.plotThreads.join("\n")}
                aria-label={t("conceptPlotThreadsLabel")}
                onChange={(e) =>
                  updateActiveConcept((c) => ({
                    ...c,
                    plotThreads: e.target.value
                      .split("\n")
                      .map((s) => s.trim())
                      .filter(Boolean),
                  }))
                }
              />
            </label>
          </div>

          {/* Section 7: Style & Guidelines */}
          <div className="card panel" style={{ marginBottom: 10 }} data-testid="concept-section-style_notes">
            <div className="row between wrap" style={{ marginBottom: 6 }}>
              <label className="inline">
                <input
                  type="checkbox"
                  checked={selectedSections.has("style_notes")}
                  onChange={() => toggleSection("style_notes")}
                />
                <strong>{t(SECTION_LABEL_KEYS.style_notes)}</strong>
              </label>
              <div className="row wrap">
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => void handleImproveSingleSection("style_notes")}
                >
                  {t("conceptImproveSectionBtn")}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => handleApply(["style_notes"])}
                >
                  {t("conceptApplySectionBtn")}
                </button>
              </div>
            </div>
            <label className="field" style={{ marginBottom: 0 }}>
              <span className="small">{t("conceptStyleNotesLabel")}</span>
              <textarea
                rows={2}
                value={activeConcept.styleNotes}
                aria-label={t("conceptStyleNotesLabel")}
                onChange={(e) => updateActiveConcept((c) => ({ ...c, styleNotes: e.target.value }))}
              />
            </label>
          </div>

          {/* Preview Footer Controls */}
          <div className="row between wrap" style={{ marginTop: 10, gap: 8 }}>
            <div className="row wrap" style={{ gap: 8 }}>
              <button
                type="button"
                className="btn primary"
                disabled={busy}
                onClick={() => handleApply([...CONCEPT_SECTION_KEYS])}
              >
                {t("conceptApplyAllBtn")}
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy || selectedSections.size === 0}
                onClick={() => handleApply([...selectedSections])}
              >
                {t("conceptApplySelectedBtn", { n: selectedSections.size })}
              </button>
            </div>
            <div className="row wrap" style={{ gap: 8 }}>
              {lastMode && (
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => void runMode(lastMode)}
                >
                  {t("conceptRegenerateBtn")}
                </button>
              )}
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => {
                  setResult(null);
                  setAppliedNotice(null);
                }}
              >
                {t("conceptDiscardBtn")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
