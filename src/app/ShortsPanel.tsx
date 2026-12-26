import { inspectShort, movieInputs, recordShort, shortInputs } from "../core/video/movieStamp";
import { openingMotion, pushInsByLine } from "../core/video/motion";
import { reactionsByLine } from "../core/video/reactions";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Analysis } from "../core/analysis/types";
import type { LineAudioStatus } from "../core/audio/cache";
import type { AudioManifest } from "../core/audio/types";
import type { BackgroundManifest } from "../core/backgrounds/types";
import type { ChapterManifest } from "../core/chapters/types";
import { join } from "../core/fs";
import type { StoryBible } from "../core/generator/types";
import { slugify } from "../core/repository";
import { resolveDisplayedSpoiler } from "../core/shorts/spoilers";
import { analyzeTrailerCandidates } from "../core/shorts/analyzer";
import {
  appendTrailerCandidate,
  assembleShortsTrailer,
  buildTrailerVideoTimeline,
  excludeTrailerClip,
  reorderTrailerClips,
  replaceTrailerClip,
  SpoilerConfirmationRequiredError,
} from "../core/shorts/assembler";
import { createDefaultShortsManifest, generateShortsFactoryConcepts } from "../core/shorts/factory";
import type {
  ShortsConceptAngle,
  ShortsManifest,
  ShortsTrailerPlan,
  SpoilerCategory,
  TrailerPhase,
} from "../core/shorts/types";
import type { ProjectData } from "../core/types";
import { previewFrame, type LoadedImageAsset } from "../core/video/compositor";
import { resolveSceneBeatCharacters, type CharacterPoseAssetMap } from "../core/video/characterPoses";
import { exportProjectVideo } from "../core/video/exporter";
import { computeFrameLayout } from "../core/video/layout";
import { generateSrt } from "../core/video/srt";
import { formatDurationMs } from "../core/video/timeline";
import {
  VideoExportError,
  type FfmpegStatus,
  type ReadinessTargetTab,
  type SubtitlePosition,
  type VideoExportProgress,
  type VideoExportQuality,
  type VideoExportResult,
} from "../core/video/types";
import type { Key } from "../i18n";
import { useApp } from "./context";
import { Segmented } from "./Segmented";

const PHASE_KEY: Record<TrailerPhase, Key> = {
  hook: "shortsPhase_hook",
  setup: "shortsPhase_setup",
  intrigue: "shortsPhase_intrigue",
  peak: "shortsPhase_peak",
  cliffhanger: "shortsPhase_cliffhanger",
};

const ANGLE_KEY: Record<ShortsConceptAngle, Key> = {
  main_trailer: "shortsAngle_main_trailer",
  central_mystery: "shortsAngle_central_mystery",
  character_conflict: "shortsAngle_character_conflict",
  emotional_moment: "shortsAngle_emotional_moment",
  plot_twist_safe: "shortsAngle_plot_twist_safe",
  high_stakes_danger: "shortsAngle_high_stakes_danger",
};

const SPOILER_CAT_KEY: Record<SpoilerCategory, Key> = {
  ending_zone: "shortsSpoilerCat_ending_zone",
  mystery_reveal: "shortsSpoilerCat_mystery_reveal",
  hidden_culprit: "shortsSpoilerCat_hidden_culprit",
  conflict_outcome: "shortsSpoilerCat_conflict_outcome",
  final_confession: "shortsSpoilerCat_final_confession",
  resolution_explanation: "shortsSpoilerCat_resolution_explanation",
};

const REASON_KEY: Record<string, Key> = {
  strong_hook: "shortsReason_strong_hook",
  deep_mystery: "shortsReason_deep_mystery",
  high_tension: "shortsReason_high_tension",
  character_clash: "shortsReason_character_clash",
  emotional_peak: "shortsReason_emotional_peak",
  unexpected_turn: "shortsReason_unexpected_turn",
  cliffhanger_pull: "shortsReason_cliffhanger_pull",
  rich_visual_scene: "shortsReason_rich_visual_scene",
  story_context: "shortsReason_story_context",
};

function useClipAudioUrl(dir: string, relPath: string | null): string | null {
  const { repo } = useApp();
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!relPath) {
      setUrl(null);
      return;
    }
    let alive = true;
    let objectUrl: string | null = null;
    repo
      .readBytes(dir, relPath)
      .then((bytes) => {
        if (!alive) return;
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        objectUrl = URL.createObjectURL(new Blob([copy], { type: "audio/wav" }));
        setUrl(objectUrl);
      })
      .catch(() => {
        if (alive) setUrl(null);
      });
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [repo, dir, relPath]);

  return url;
}

export function ShortsPanel(props: {
  mode: "trailer" | "factory";
  onSwitchToTrailer: () => void;
  dir: string;
  data: ProjectData;
  analysis: Analysis | null;
  bible: StoryBible | null;
  chapterManifest: ChapterManifest | null;
  audioManifest: AudioManifest | null;
  backgroundManifest: BackgroundManifest | null;
  audioFileExists: Record<string, boolean>;
  lineAudioStatuses: Record<string, LineAudioStatus>;
  backgroundFileExists: Record<string, boolean>;
  bgAssets: Record<string, LoadedImageAsset>;
  charAssets: Record<string, LoadedImageAsset>;
  charPoseAssets: Record<string, CharacterPoseAssetMap>;
  charHasAlpha: Record<string, boolean>;
  ffmpegStatus: FfmpegStatus | null;
  onRecheckFfmpeg: () => Promise<void>;
  ensureExportAssets: () => Promise<{
    bgAssets: Record<string, LoadedImageAsset>;
    charAssets: Record<string, LoadedImageAsset>;
    charPoseAssets: Record<string, CharacterPoseAssetMap>;
    charHasAlpha: Record<string, boolean>;
    revokeAll: () => void;
  }>;
  onNavigateTab?: (tab: ReadinessTargetTab) => void;
}) {
  const { repo, platform, t, err, confirm } = useApp();
  const {
    mode,
    onSwitchToTrailer,
    dir,
    data,
    analysis,
    bible,
    chapterManifest,
    audioManifest,
    backgroundManifest,
    audioFileExists,
    lineAudioStatuses,
    backgroundFileExists,
    bgAssets,
    charAssets,
    charPoseAssets,
    charHasAlpha,
    ffmpegStatus,
    onRecheckFfmpeg,
    ensureExportAssets,
  } = props;

  const [shortsManifest, setShortsManifest] = useState<ShortsManifest | null>(null);
  const [factoryProposals, setFactoryProposals] = useState<ShortsTrailerPlan[]>([]);
  const [selectedLineIdx, setSelectedLineIdx] = useState(0);
  const [subtitlePosition, setSubtitlePosition] = useState<SubtitlePosition>("above_speaker");
  const [addCandidateId, setAddCandidateId] = useState("");
  const [quality, setQuality] = useState<VideoExportQuality>("standard");
  const [savedSrtRel, setSavedSrtRel] = useState<string | null>(null);

  const [exporting, setExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<VideoExportProgress | null>(null);
  const [exportResult, setExportResult] = useState<VideoExportResult | null>(null);
  const [exportMsg, setExportMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  // All ranked candidate beats for this story
  const candidates = useMemo(
    () =>
      analysis
        ? analyzeTrailerCandidates({
            analysis,
            audioManifest,
            backgroundManifest,
            audioFileExists,
            bible,
            chapterManifest,
          })
        : [],
    [analysis, audioManifest, backgroundManifest, audioFileExists, bible, chapterManifest],
  );

  const liveById = useMemo(() => new Map(candidates.map(c => [c.candidateId, c])), [candidates]);
  const displayedRisk = (clip: ShortsTrailerPlan["clips"][number]) =>
    resolveDisplayedSpoiler(clip, liveById.get(clip.candidateId));

  // Load saved ShortsManifest or auto-assemble initial 45s trailer cleanly
  useEffect(() => {
    let alive = true;
    repo
      .loadShortsManifest(dir)
      .then(async (saved) => {
        if (!alive) return;
        if (saved && saved.plans.length > 0) {
          if (!analysis) {
            setShortsManifest(saved);
            return;
          }
          // Prune any orphaned line IDs / empty clips if the underlying script/chapters were regenerated
          const validIds = new Set(analysis.lines.map((l) => l.id));
          let changed = false;
          const sanitizedPlans = saved.plans
            .map((plan) => {
              const nextClips = plan.clips
                .map((clip) => {
                  const kept = clip.lineIds.filter((id) => validIds.has(id));
                  if (kept.length !== clip.lineIds.length) changed = true;
                  return { ...clip, lineIds: kept };
                })
                .filter((clip) => clip.lineIds.length > 0);
              if (nextClips.length !== plan.clips.length) changed = true;
              return { ...plan, clips: nextClips };
            })
            .filter((p) => p.clips.length > 0);

          if (sanitizedPlans.length > 0) {
            const nextMf: ShortsManifest = changed
              ? {
                  ...saved,
                  activePlanId: sanitizedPlans.some((p) => p.id === saved.activePlanId)
                    ? saved.activePlanId
                    : sanitizedPlans[0]!.id,
                  plans: sanitizedPlans,
                  updatedAt: new Date().toISOString(),
                }
              : saved;
            if (changed) await repo.saveShortsManifest(dir, nextMf);
            if (alive) setShortsManifest(nextMf);
            return;
          }
        }
        if (!analysis) {
          setShortsManifest(createDefaultShortsManifest());
          return;
        }
        const initialPlan = assembleShortsTrailer({
          targetDurationMs: bible?.params.qualityBrief ? 30000 : undefined,
          analysis,
          audioManifest,
          backgroundManifest,
          audioFileExists,
          bible,
          chapterManifest,
          candidates,
        });
        const nextMf: ShortsManifest = {
          version: 1,
          activePlanId: initialPlan.id,
          plans: [initialPlan],
          updatedAt: new Date().toISOString(),
        };
        await repo.saveShortsManifest(dir, nextMf);
        if (alive) setShortsManifest(nextMf);
      })
      .catch(() => {
        if (alive) setShortsManifest(createDefaultShortsManifest());
      });
    return () => {
      alive = false;
      exportAbortRef.current?.abort();
    };
  }, [repo, dir, analysis]); // eslint-disable-line react-hooks/exhaustive-deps

  const activePlan: ShortsTrailerPlan | null = useMemo(() => {
    if (!shortsManifest || shortsManifest.plans.length === 0) return null;
    return (
      shortsManifest.plans.find((p) => p.id === shortsManifest.activePlanId) ??
      shortsManifest.plans[0] ??
      null
    );
  }, [shortsManifest]);

  async function persistPlanUpdate(updated: ShortsTrailerPlan) {
    if (!shortsManifest) return;
    const exists = shortsManifest.plans.some((p) => p.id === updated.id);
    const plans = exists
      ? shortsManifest.plans.map((p) => (p.id === updated.id ? updated : p))
      : [...shortsManifest.plans, updated];
    const next: ShortsManifest = {
      ...shortsManifest,
      activePlanId: updated.id,
      plans,
      updatedAt: new Date().toISOString(),
    };
    setShortsManifest(next);
    await repo.saveShortsManifest(dir, next);
  }

  const trailerTimeline = useMemo(
    () =>
      activePlan
        ? buildTrailerVideoTimeline({
            project: data,
            analysis,
            plan: activePlan,
            audioManifest,
            backgroundManifest,
            audioFileExists,
            lineAudioStatuses,
            backgroundFileExists,
            characterImageHasAlpha: charHasAlpha,
          })
        : null,
    [
      data,
      analysis,
      activePlan,
      audioManifest,
      backgroundManifest,
      audioFileExists,
      lineAudioStatuses,
      backgroundFileExists,
      charHasAlpha,
    ],
  );

  const outPath = activePlan ? join(dir, "renders", `shorts_${slugify(data.name)}_${slugify(activePlan.angle)}_9x16.mp4`) : "";
  const [freshness, setFreshness] = useState<Awaited<ReturnType<typeof inspectShort>>>("missing");
  const [stampFailed, setStampFailed] = useState(false);
  const digest = useMemo(() => {
    if (!trailerTimeline || !outPath || mode === "factory") return null;
    return movieInputs(data, analysis, audioManifest, backgroundManifest)
      .then(source => shortInputs(source, trailerTimeline, subtitlePosition, quality)).catch(() => null);
  }, [outPath, mode, data, analysis, audioManifest, backgroundManifest, trailerTimeline, subtitlePosition, quality]);
  useEffect(() => {
    let live = true;
    setFreshness("missing");
    if (digest && !exporting) {
      digest.then(value => value ? inspectShort(platform.fs, outPath, value) : "unknown" as const)
        .then(result => { if (live) setFreshness(result); })
        .catch(() => { if (live) setFreshness("unknown"); });
    }
    return () => { live = false; };
  }, [digest, outPath, exporting, platform]);
  useEffect(() => {
    setExportMsg(null);
    setExportResult(null);
    setStampFailed(false);
  }, [activePlan, subtitlePosition, quality]);

  const clampedIdx =
    !trailerTimeline || trailerTimeline.lines.length === 0
      ? 0
      : Math.max(0, Math.min(trailerTimeline.lines.length - 1, selectedLineIdx));
  const audioRef = useRef<HTMLAudioElement>(null);
  const motions = useMemo(() => pushInsByLine(data, analysis), [data.scenePushIns, analysis]);
  const reactions = useMemo(() => reactionsByLine(data, analysis), [data, analysis]);
  const currentLine = trailerTimeline?.lines[clampedIdx] ?? null;
  const currentScene =
    trailerTimeline && currentLine ? (trailerTimeline.scenes[currentLine.sceneIndex] ?? null) : null;
  const previewAudioUrl = useClipAudioUrl(dir, currentLine?.audioFile ?? null);

  // Build 9:16 frame layout & render live onto Canvas using existing compositor
  const { frameLayout, frameCharAssets } = useMemo(() => {
    const empty = {
      frameLayout: computeFrameLayout({
        format: "9:16",
        characters: [],
        activeSpeakerId: null,
        subtitleText: "",
        subtitlePosition,
      }),
      frameCharAssets: {} as Record<string, LoadedImageAsset | undefined>,
    };
    if (!analysis || !currentScene || !currentLine) return empty;
    const { layoutChars, mappedAssets } = resolveSceneBeatCharacters({
      sceneCharacterIds: currentScene.characterIds,
      analysisCharacters: analysis.characters,
      projectCharacters: data.characters,
      charAssets,
      charPoseAssets,
      charHasAlpha,
      activeSpeakerId: currentLine.speakerId,
      emotion: currentLine.emotion,
      isSpeech: true,
    });

    const layout = computeFrameLayout({
      closeFraming: data.closeFraming,
      focus: currentLine,
      format: "9:16",
      characters: layoutChars,
      activeSpeakerId: currentLine.speakerId,
      activeSpeakerName: currentLine.speakerName,
      subtitleText: currentLine.text,
      subtitlePosition,
    });
    return { frameLayout: layout, frameCharAssets: mappedAssets };
  }, [analysis, currentScene, currentLine, data.closeFraming, data.characters, charAssets, charPoseAssets, charHasAlpha, subtitlePosition]);

  useEffect(() => {
    if (mode !== "trailer") return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const bgAsset = currentScene ? (bgAssets[currentScene.locationId] ?? null) : null;
    return previewFrame(canvas, frameLayout, {
      pushIn: currentLine && currentLine.lineId === currentScene?.lines[0]?.lineId
        ? openingMotion(motions.get(currentLine.lineId), currentLine) : undefined,
      background: bgAsset,
      characters: frameCharAssets,
      reactions: currentLine ? reactions.get(currentLine.lineId) : undefined,
      missingBackgroundLabel: t("videoMissingBgCanvas"),
    }, audioRef.current);
  }, [motions, mode, previewAudioUrl, frameLayout, frameCharAssets, currentScene, currentLine, reactions, bgAssets, t]);

  function formatSpoilerReasons(cats: SpoilerCategory[]): string {
    return cats.map((c) => t(SPOILER_CAT_KEY[c])).join(", ");
  }

  async function handleRebuild(resetExclusions: boolean) {
    if (!analysis || !activePlan) return;
    const exclusions = resetExclusions ? [] : activePlan.excludedCandidateIds;
    const rebuilt = assembleShortsTrailer({
      targetDurationMs: activePlan.targetDurationMs,
      analysis,
      audioManifest,
      backgroundManifest,
      audioFileExists,
      bible,
      chapterManifest,
      title: activePlan.title,
      angle: activePlan.angle,
      excludedCandidateIds: exclusions,
      candidates,
    });
    await persistPlanUpdate({ ...rebuilt, id: activePlan.id });
    setSelectedLineIdx(0);
  }

  async function handleReplaceClip(clipId: string, candidateId: string) {
    if (!activePlan) return;
    const target = candidates.find((c) => c.candidateId === candidateId);
    if (!target) return;
    try {
      const updated = replaceTrailerClip(activePlan, clipId, target);
      await persistPlanUpdate(updated);
    } catch (e) {
      if (e instanceof SpoilerConfirmationRequiredError) {
        const ok = await confirm(
          t("shortsSpoilerConfirm", { reasons: formatSpoilerReasons(e.candidate.spoilerReasons) }),
        );
        if (ok) {
          const confirmed = replaceTrailerClip(activePlan, clipId, target, { confirmSpoilerOverride: true });
          await persistPlanUpdate(confirmed);
        }
      }
    }
  }

  async function handleAddCandidate() {
    if (!activePlan || !addCandidateId) return;
    const target = candidates.find((c) => c.candidateId === addCandidateId);
    if (!target) return;
    try {
      const updated = appendTrailerCandidate(activePlan, target, target.recommendedPhase);
      await persistPlanUpdate(updated);
      setAddCandidateId("");
    } catch (e) {
      if (e instanceof SpoilerConfirmationRequiredError) {
        const ok = await confirm(
          t("shortsSpoilerConfirm", { reasons: formatSpoilerReasons(e.candidate.spoilerReasons) }),
        );
        if (ok) {
          const confirmed = appendTrailerCandidate(activePlan, target, target.recommendedPhase, {
            confirmSpoilerOverride: true,
          });
          await persistPlanUpdate(confirmed);
          setAddCandidateId("");
        }
      }
    }
  }

  async function handleSaveTrailerSrt() {
    if (!trailerTimeline || !activePlan || trailerTimeline.lines.length === 0) return;
    const srt = generateSrt(trailerTimeline);
    const fileName = `shorts_${slugify(activePlan.title)}_9x16.srt`;
    const rel = await repo.saveSubtitles(dir, fileName, srt);
    setSavedSrtRel(rel);
  }

  async function handleExportTrailerMp4() {
    if (!analysis || !activePlan || !trailerTimeline || !platform.videoExport) return;
    setExportMsg(null);
    setExportResult(null);

    setStampFailed(false);
    const exists = await platform.videoExport.pathExists(outPath).catch(() => false);
    if (exists) {
      const ok = await confirm(t("videoOverwriteConfirm", { path: outPath }));
      if (!ok) return;
    }

    const ctrl = new AbortController();
    exportAbortRef.current = ctrl;
    setExporting(true);
    setExportProgress({ jobId: "", stage: "checking", percent: 0 });

    const resolved = await ensureExportAssets();
    try {
      const res = await exportProjectVideo({
        dir,
        project: { ...data, format: "9:16" },
        analysis,
        timeline: trailerTimeline,
        outputPath: outPath,
        quality,
        subtitlePosition,
        fs: platform.fs,
        transport: platform.videoExport,
        bgAssets: resolved.bgAssets,
        charAssets: resolved.charAssets,
        charPoseAssets: resolved.charPoseAssets,
        charHasAlpha: resolved.charHasAlpha,
        missingBackgroundLabel: t("videoMissingBgCanvas"),
        signal: ctrl.signal,
        onProgress: (p) => setExportProgress(p),
      });
      try {
        const snapshot = await digest;
        if (snapshot && res.outputPath === outPath) await recordShort(platform.fs, outPath, snapshot);
        else setStampFailed(true);
      } catch { setStampFailed(true); }
      setExportResult(res);
      const mb = Math.max(0.01, res.bytes / (1024 * 1024)).toFixed(2);
      setExportMsg({
        ok: true,
        text: t("videoExportDone", {
          path: res.outputPath,
          mb,
          res: `${res.width}×${res.height}`,
          sec: res.durationSec.toFixed(1),
        }),
      });
    } catch (e) {
      if (e instanceof VideoExportError && e.code === "cancelled") {
        setExportMsg({ ok: false, text: t("videoExportCancelled") });
      } else {
        setExportMsg({ ok: false, text: err(e) });
      }
    } finally {
      resolved.revokeAll();
      setExporting(false);
      exportAbortRef.current = null;
    }
  }

  function handleRunFactory() {
    if (!analysis) return;
    const generated = generateShortsFactoryConcepts({
      targetDurationMs: bible?.params.qualityBrief ? 30000 : undefined,
      analysis,
      audioManifest,
      backgroundManifest,
      audioFileExists,
      bible,
      chapterManifest,
    });
    setFactoryProposals(generated);
  }

  useEffect(() => {
    if (mode === "factory" && analysis && factoryProposals.length === 0) {
      handleRunFactory();
    }
  }, [mode, analysis]); // eslint-disable-line react-hooks/exhaustive-deps

  async function handleAdoptFactoryPlan(plan: ShortsTrailerPlan) {
    // Reuse existing plan ID if this narrative angle was already adopted, avoiding duplicate angle tabs
    const existingForAngle = shortsManifest?.plans.find((p) => p.angle === plan.angle);
    const merged = existingForAngle ? { ...plan, id: existingForAngle.id } : plan;
    await persistPlanUpdate(merged);
    setSelectedLineIdx(0);
    onSwitchToTrailer();
  }

  if (!analysis) {
    return (
      <div className="card panel" data-testid="shorts-panel-empty">
        <p className="muted">{t("videoIssueNoAnalysis")}</p>
      </div>
    );
  }

  // ---------- V4.5 SHORTS FACTORY VIEW ----------
  if (mode === "factory") {
    return (
      <div data-testid="shorts-factory-panel">
        <div className="card panel">
          <div className="row between wrap">
            <div>
              <h3 style={{ margin: "0 0 4px" }}>{t("shortsFactoryTitle")}</h3>
              <p className="muted small" style={{ margin: 0 }}>
                {t("shortsFactoryHint")}
              </p>
            </div>
            <button className="btn primary" onClick={handleRunFactory}>
              {t("shortsFactoryGenerateBtn")}
            </button>
          </div>
        </div>

        <div style={{ marginTop: 12 }}>
          {factoryProposals.map((plan) => {
            const tl = buildTrailerVideoTimeline({
              project: data,
              analysis,
              plan,
              audioManifest,
              backgroundManifest,
              audioFileExists,
            });
            const uniquenessPct = Math.max(0, Math.round((1 - (plan.overlapRatio ?? 0)) * 100));
            const risks = plan.clips.map(clip => displayedRisk(clip).spoilerRisk);
            const risk = risks.includes("blocked") ? "blocked" : risks.includes("warning") ? "warning" : "safe";
            const firstText = tl.lines[0]?.text ?? "";
            const lastText = tl.lines[tl.lines.length - 1]?.text ?? "";

            return (
              <div
                className="card panel"
                key={plan.id}
                style={{ marginBottom: 10 }}
                data-testid={`factory-concept-${plan.angle}`}
              >
                <div className="row between wrap">
                  <div className="row wrap">
                    <strong>{t(ANGLE_KEY[plan.angle])}</strong>
                    {risk !== "safe" && (
                      <span className="badge warn">{t(risk === "blocked" ? "shortsSpoilerBlocked" : "shortsSpoilerWarn")}</span>
                    )}
                    <span className="badge">9:16 · {formatDurationMs(tl.totalDurationMs, true)}</span>
                    <span className="badge muted">
                      {t("shortsFactoryDiversityBadge", { pct: uniquenessPct })}
                    </span>
                  </div>
                  <button className="btn primary" onClick={() => void handleAdoptFactoryPlan(plan)}>
                    {t("shortsFactoryOpenInEditorBtn")}
                  </button>
                </div>
                {firstText && (
                  <p className="small" style={{ margin: "6px 0 2px" }}>
                    <strong>{t("shortsPhase_hook")}:</strong> «{firstText}»
                  </p>
                )}
                {lastText && lastText !== firstText && (
                  <p className="small muted" style={{ margin: 0 }}>
                    <strong>{t("shortsPhase_cliffhanger")}:</strong> «{lastText}»
                  </p>
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  // ---------- V4.1 SHORTS TRAILER MAKER (45s) VIEW ----------
  const lineById = new Map(analysis.lines.map((l) => [l.id, l]));
  const charById = new Map(analysis.characters.map((c) => [c.id, c.name]));

  return (
    <div data-testid="shorts-trailer-panel">
      <p className="muted">{t("shortRecommendation")}</p>
      {shortsManifest && shortsManifest.plans.length > 1 && activePlan && (
        <div className="card panel" style={{ marginBottom: 10 }}>
          <div className="row wrap">
            {shortsManifest.plans.map((p) => (
              <button
                key={p.id}
                className={p.id === activePlan.id ? "btn primary" : "btn"}
                onClick={() => {
                  const next = { ...shortsManifest, activePlanId: p.id };
                  setShortsManifest(next);
                  void repo.saveShortsManifest(dir, next);
                  setSelectedLineIdx(0);
                }}
              >
                {t(ANGLE_KEY[p.angle])}
              </button>
            ))}
          </div>
        </div>
      )}

      {activePlan && trailerTimeline && (
        <>
          <div className="card panel">
            <div className="row between wrap">
              <div>
                <h3 style={{ margin: "0 0 4px" }}>{t("shortsTrailerTitle")}</h3>
                <p className="muted small" style={{ margin: 0 }}>
                  {t("shortsTrailerSummary", {
                    clips: activePlan.clips.length,
                    lines: trailerTimeline.lines.length,
                    duration: formatDurationMs(trailerTimeline.totalDurationMs, true),
                  })}
                </p>
              </div>
              <div className="row wrap">
                <button className="btn" onClick={() => void handleRebuild(false)}>
                  {t("shortsRebuildBtn")}
                </button>
                {activePlan.excludedCandidateIds.length > 0 && (
                  <button className="btn" onClick={() => void handleRebuild(true)}>
                    {t("shortsResetExclusionsBtn")}
                  </button>
                )}
                <button
                  className="btn"
                  disabled={trailerTimeline.lines.length === 0}
                  onClick={() => void handleSaveTrailerSrt()}
                >
                  {t("shortsSaveSrtBtn")}
                </button>
              </div>
            </div>

            {savedSrtRel && (
              <div className="row wrap" style={{ marginTop: 8 }} role="status">
                <span className="small">{t("videoSrtSaved", { path: savedSrtRel })}</span>
                <button className="btn" onClick={() => void platform.revealInFinder(join(dir, savedSrtRel))}>
                  {t("showInFinder")}
                </button>
              </div>
            )}
          </div>

          {/* 9:16 MP4 Export Card reusing Stage V3 FFmpeg Exporter */}
          <div className="card panel" data-testid="shorts-export-panel">
            <div className="row between wrap">
              <Segmented
                label={t("videoQualityLabel")}
                value={quality}
                onChange={(q) => !exporting && setQuality(q)}
                options={[
                  { value: "draft", label: t("videoQualityDraft") },
                  { value: "standard", label: t("videoQualityStandard") },
                  { value: "high", label: t("videoQualityHigh") },
                ]}
              />

              <div className="row wrap">
                {!ffmpegStatus?.available && (
                  <button className="btn" disabled={exporting} onClick={() => void onRecheckFfmpeg()}>
                    {t("videoFfmpegRecheckBtn")}
                  </button>
                )}
                {!exporting ? (
                  <button
                    className="btn primary"
                    disabled={!trailerTimeline.readyForExport || !ffmpegStatus?.available || !platform.videoExport}
                    onClick={() => void handleExportTrailerMp4()}
                  >
                    {t("shortsExportMp4Btn")}
                  </button>
                ) : (
                  <button className="btn" onClick={() => exportAbortRef.current?.abort()}>
                    {t("videoCancelExportBtn")}
                  </button>
                )}
              </div>
            </div>

            {!exporting && (stampFailed || freshness !== "missing") && (
              <p className="small" data-testid="shorts-freshness">
                {stampFailed || freshness === "unknown" ? t("shortUnknown") :
                  freshness === "changed" ? t("shortChanged") : t("shortUnchanged")}
              </p>
            )}
            {!trailerTimeline.readyForExport && !exporting && (
              <p className="muted small" style={{ marginTop: 6, marginBottom: 0 }}>
                {t("videoExportBlockedHint")}
              </p>
            )}

            {exporting && exportProgress && (
              <div style={{ marginTop: 8 }} role="status">
                <div className="progress-bar">
                  <div className="progress-fill" style={{ width: `${exportProgress.percent}%` }} />
                </div>
              </div>
            )}

            {exportMsg && (
              <div className="row between wrap" style={{ marginTop: 8 }} role="status" data-testid="shorts-export-status">
                <span className={exportMsg.ok ? "small" : "error"}>{exportMsg.text}</span>
                {exportResult && (
                  <button className="btn" onClick={() => void platform.revealInFinder(exportResult.outputPath)}>
                    {t("showInFinder")}
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Live 9:16 Vertical Canvas Preview */}
          {trailerTimeline.lines.length > 0 && currentScene && currentLine && (
            <div className="card panel">
              <div className="row between wrap" style={{ marginBottom: 8 }}>
                <div className="row wrap">
                  <strong>{currentScene.locationName}</strong>
                  <span className="badge">9:16 · 1080×1920</span>
                  <span className="muted small">
                    {formatDurationMs(currentLine.startMs, true)} – {formatDurationMs(currentLine.speechEndMs, true)}
                  </span>
                </div>
                <Segmented
                  label={t("videoSubtitlePosLabel")}
                  value={subtitlePosition}
                  onChange={setSubtitlePosition}
                  options={[
                    { value: "above_speaker", label: t("videoSubPosAbove") },
                    { value: "bottom_center", label: t("videoSubPosBottom") },
                  ]}
                />
              </div>

              <div className="video-stage vertical">
                <canvas
                  ref={canvasRef}
                  width={1080}
                  height={1920}
                  className="video-canvas"
                  data-testid="shorts-preview-canvas"
                  aria-label={t("shortsTrailerTitle")}
                />
              </div>

              <div className="row between wrap" style={{ marginTop: 10 }}>
                <div className="row wrap">
                  <button
                    className="btn"
                    disabled={clampedIdx <= 0}
                    onClick={() => setSelectedLineIdx((i) => Math.max(0, i - 1))}
                  >
                    ← {t("videoPrevLineBtn")}
                  </button>
                  <span className="small">
                    {clampedIdx + 1} / {trailerTimeline.lines.length}
                  </span>
                  <button
                    className="btn"
                    disabled={clampedIdx >= trailerTimeline.lines.length - 1}
                    onClick={() => setSelectedLineIdx((i) => Math.min(trailerTimeline.lines.length - 1, i + 1))}
                  >
                    {t("videoNextLineBtn")} →
                  </button>
                </div>
                {previewAudioUrl && <audio ref={audioRef} controls src={previewAudioUrl} style={{ height: 34 }} />}
              </div>
            </div>
          )}

          {/* Trailer Clips Editor & Spoiler Inspection */}
          <div className="card panel" data-testid="shorts-clips-editor">
            {activePlan.clips.map((clip, idx) => {
              const clipText = clip.lineIds
                .map((id) => {
                  const l = lineById.get(id);
                  if (!l) return "";
                  const sp = l.speakerId ? charById.get(l.speakerId) : null;
                  return sp ? `${sp}: ${l.text}` : l.text;
                })
                .filter(Boolean)
                .join(" — ");

              const risk = displayedRisk(clip);
              const spoilerBadge =
                risk.spoilerRisk === "safe"
                  ? t("shortsSpoilerSafe")
                  : risk.spoilerRisk === "warning"
                    ? `${t("shortsSpoilerWarn")} (${formatSpoilerReasons(risk.spoilerReasons)})`
                    : `${t("shortsSpoilerBlocked")} (${formatSpoilerReasons(risk.spoilerReasons)})`;

              return (
                <div
                  className="bible-card"
                  key={clip.clipId}
                  style={{ marginBottom: 10 }}
                  data-testid={`trailer-clip-${idx}`}
                >
                  <div className="row between wrap">
                    <div className="row wrap">
                      <strong>#{idx + 1}</strong>
                      <span className="badge">{t(PHASE_KEY[clip.phase])}</span>
                      <span className={risk.spoilerRisk === "safe" ? "badge muted" : "badge warn"}>
                        {spoilerBadge}
                      </span>
                      {clip.selectionReasons.map((r) => (
                        <span className="badge muted" key={r}>
                          {t(REASON_KEY[r] ?? "shortsReason_story_context")}
                        </span>
                      ))}
                    </div>

                    <div className="row wrap">
                      <button
                        className="btn"
                        disabled={idx === 0}
                        onClick={() => void persistPlanUpdate(reorderTrailerClips(activePlan, idx, idx - 1))}
                      >
                        ↑ {t("shortsMoveUpBtn")}
                      </button>
                      <button
                        className="btn"
                        disabled={idx === activePlan.clips.length - 1}
                        onClick={() => void persistPlanUpdate(reorderTrailerClips(activePlan, idx, idx + 1))}
                      >
                        ↓ {t("shortsMoveDownBtn")}
                      </button>
                      <button
                        className="btn"
                        onClick={() => void persistPlanUpdate(excludeTrailerClip(activePlan, clip.clipId))}
                      >
                        {t("shortsExcludeClipBtn")}
                      </button>
                    </div>
                  </div>

                  <p style={{ margin: "6px 0" }} data-testid="trailer-clip-text">
                    {clipText}
                  </p>

                  <div className="row between wrap">
                    <small className="muted">
                      {t("shortsScoresLine", {
                        tension: clip.scores.tension,
                        mystery: clip.scores.mystery,
                        emotion: clip.scores.emotion,
                        conflict: clip.scores.conflict,
                      })}
                    </small>

                    <select
                      aria-label={`${t("shortsReplaceSelectLabel")} ${idx + 1}`}
                      value=""
                      onChange={(e) => {
                        if (e.target.value) void handleReplaceClip(clip.clipId, e.target.value);
                      }}
                    >
                      <option value="">{t("shortsReplaceSelectLabel")}…</option>
                      {candidates.slice(0, 30).map((cand) => {
                        const tag =
                          cand.spoilerRisk === "safe"
                            ? ""
                            : ` [${t(cand.spoilerRisk === "blocked" ? "shortsSpoilerBlocked" : "shortsSpoilerWarn")}]`;
                        return (
                          <option key={cand.candidateId} value={cand.candidateId}>
                            {cand.previewText.slice(0, 64)}
                            {tag}
                          </option>
                        );
                      })}
                    </select>
                  </div>
                </div>
              );
            })}

            {/* Add another moment manually from story candidates */}
            {candidates.length > 0 && (
              <div className="row wrap" style={{ marginTop: 8 }}>
                <select
                  style={{ flex: 1, minWidth: 220 }}
                  aria-label={t("shortsAddCandidateLabel")}
                  value={addCandidateId}
                  onChange={(e) => setAddCandidateId(e.target.value)}
                >
                  <option value="">{t("shortsAddCandidateLabel")}…</option>
                  {candidates.slice(0, 40).map((cand) => {
                    const tag =
                      cand.spoilerRisk === "safe"
                        ? ""
                        : ` [${t(cand.spoilerRisk === "blocked" ? "shortsSpoilerBlocked" : "shortsSpoilerWarn")}]`;
                    return (
                      <option key={cand.candidateId} value={cand.candidateId}>
                        {cand.previewText.slice(0, 72)}
                        {tag}
                      </option>
                    );
                  })}
                </select>
                <button className="btn" disabled={!addCandidateId} onClick={() => void handleAddCandidate()}>
                  + {t("shortsAddCandidateBtn")}
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
