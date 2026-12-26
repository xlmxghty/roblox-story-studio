import { movieInputs, recordMovie } from "../core/video/movieStamp";
import { defaultMoviePath } from "../core/projectCheck";
import { openingMotion, pushInsByLine } from "../core/video/motion";
import { reactionsByLine } from "../core/video/reactions";
import { loadCharacterImage, loadCharacterPosePackAssets, loadHtmlImageFromBytes } from "./characterImage";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Analysis } from "../core/analysis/types";
import { inspectLineAudioStatus, type LineAudioStatus } from "../core/audio/cache";
import { createDefaultAudioManifest } from "../core/audio/engine";
import type { AudioManifest } from "../core/audio/types";
import { createDefaultBackgroundManifest } from "../core/backgrounds/engine";
import type { BackgroundManifest } from "../core/backgrounds/types";
import type { ChapterManifest } from "../core/chapters/types";
import { join } from "../core/fs";
import type { StoryBible } from "../core/generator/types";
import { slugify } from "../core/repository";
import type { ProjectData } from "../core/types";
import { previewFrame, type LoadedImageAsset } from "../core/video/compositor";
import { resolveSceneBeatCharacters, type CharacterPoseAssetMap } from "../core/video/characterPoses";
import { exportProjectVideo } from "../core/video/exporter";
import { computeFrameLayout } from "../core/video/layout";
import { posePackInputSnapshot } from "../core/poses";
import { generateSrt } from "../core/video/srt";
import { buildVideoTimeline, formatDurationMs } from "../core/video/timeline";
import {
  VideoExportError,
  type FfmpegStatus,
  type ReadinessIssue,
  type ReadinessTargetTab,
  type SubtitlePosition,
  type VideoExportProgress,
  type VideoExportQuality,
  type VideoExportResult,
} from "../core/video/types";
import type { Key } from "../i18n";
import { useApp } from "./context";
import { Segmented } from "./Segmented";
import { ShortsPanel } from "./ShortsPanel";

const TAB_BUTTON_KEY: Record<ReadinessTargetTab, Key> = {
  script: "videoGoScript",
  analysis: "videoGoAnalysis",
  backgrounds: "videoGoBackgrounds",
  audio: "videoGoAudio",
  characters: "videoGoCharacters",
};

function hasRealCanvas2d(): boolean {
  if (typeof document === "undefined") return false;
  try {
    return document.createElement("canvas").getContext("2d") !== null;
  } catch {
    return false;
  }
}

function useLinePreviewAudio(dir: string, relPath: string | null): string | null {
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

export function VideoTab(props: {
  dir: string;
  data: ProjectData;
  onData: (data: ProjectData) => void;
  initialMode?: "full" | "trailer" | "factory";
  onModeChange?: (mode: "full" | "trailer" | "factory") => void;
  onNavigateTab?: (tab: ReadinessTargetTab) => void;
}) {
  const { repo, platform, t, err, confirm } = useApp();
  const { dir, data, onNavigateTab } = props;

  const [localMode, setLocalMode] = useState<"full" | "trailer" | "factory">(props.initialMode ?? "full");
  const videoSubMode = props.onModeChange ? props.initialMode ?? "full" : localMode;
  const setVideoSubMode = props.onModeChange ?? setLocalMode;
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [bible, setBible] = useState<StoryBible | null>(null);
  const [chapterManifest, setChapterManifest] = useState<ChapterManifest | null>(null);
  const [audioManifest, setAudioManifest] = useState<AudioManifest | null>(null);
  const [backgroundManifest, setBackgroundManifest] = useState<BackgroundManifest | null>(null);
  const [audioFileExists, setAudioFileExists] = useState<Record<string, boolean>>({});
  const [lineAudioStatuses, setLineAudioStatuses] = useState<Record<string, LineAudioStatus>>({});
  const [backgroundFileExists, setBackgroundFileExists] = useState<Record<string, boolean>>({});
  const [bgAssets, setBgAssets] = useState<Record<string, LoadedImageAsset>>({});
  const [charAssets, setCharAssets] = useState<Record<string, LoadedImageAsset>>({});
  const [charPoseAssets, setCharPoseAssets] = useState<Record<string, CharacterPoseAssetMap>>({});
  const [charHasAlpha, setCharHasAlpha] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [subtitlePosition, setSubtitlePosition] = useState<SubtitlePosition>("above_speaker");
  const [selectedLineIndex, setSelectedLineIndex] = useState(0);
  const [savedSrtRelPath, setSavedSrtRelPath] = useState<string | null>(null);
  const [savingSrt, setSavingSrt] = useState(false);

  // Stage V3 MP4 export state
  const defaultExportPath = useMemo(
    () => defaultMoviePath(dir, data),
    [dir, data.name, data.format],
  );
  const [customOutputPath, setCustomOutputPath] = useState<string | null>(null);
  const [quality, setQuality] = useState<VideoExportQuality>("standard");
  const [ffmpegStatus, setFfmpegStatus] = useState<FfmpegStatus | null>(null);
  const [savingFrame, setSavingFrame] = useState(false);
  const [savingReaction, setSavingReaction] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<VideoExportProgress | null>(null);
  const [exportResult, setExportResult] = useState<VideoExportResult | null>(null);
  const [exportMsg, setExportMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);

  const outputPath = customOutputPath ?? defaultExportPath;

  const checkFfmpeg = useCallback(async () => {
    if (!platform.videoExport) {
      setFfmpegStatus({ available: false, reason: "Video export transport is unavailable" });
      return;
    }
    const st = await platform.videoExport.checkFfmpeg();
    setFfmpegStatus(st);
  }, [platform.videoExport]);

  useEffect(() => {
    void checkFfmpeg();
    return () => {
      exportAbortRef.current?.abort();
    };
  }, [checkFfmpeg]);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const charSignature = useMemo(
    () =>
      data.characters
        .map(
          (c) =>
            `${c.id}:${c.image.sha256}:${c.cutout?.sha256 ?? ""}:${JSON.stringify(posePackInputSnapshot(c.posePack) ?? "")}`,
        )
        .join("|"),
    [data.characters],
  );
  const charactersRef = useRef(data.characters);
  charactersRef.current = data.characters;

  useEffect(() => {
    let alive = true;
    setErrorMsg(null);

    Promise.all([
      repo.loadAnalysis(dir),
      repo.loadAudioManifest(dir),
      repo.loadBackgroundManifest(dir),
      repo.loadStoryBible(dir).catch(() => null),
      repo.loadChapterManifest(dir).catch(() => null),
    ])
      .then(async ([an, audioMf, bgMf, bibleSt, chapMf]) => {
        if (!alive) return;
        const resolvedAudio = audioMf ?? createDefaultAudioManifest();
        const resolvedBg = bgMf ?? createDefaultBackgroundManifest();

        const nextAudioExists: Record<string, boolean> = {};
        const nextAudioStatuses: Record<string, LineAudioStatus> = {};
        if (an) {
          for (const line of an.lines) {
            if (!line.included) continue;
            const entry = resolvedAudio.lines[line.id];
            if (entry) {
              const exists = await platform.fs.exists(join(dir, entry.file)).catch(() => false);
              nextAudioExists[entry.file] = exists;
              nextAudioExists[line.id] = exists;
            }
            const inspected = await inspectLineAudioStatus({
              line,
              language: an.language,
              manifest: resolvedAudio,
              fileExists: (rel) =>
                rel in nextAudioExists
                  ? Promise.resolve(Boolean(nextAudioExists[rel]))
                  : platform.fs.exists(join(dir, rel)).catch(() => false),
            });
            nextAudioStatuses[line.id] = inspected.status;
          }
        }

        const nextBgExists: Record<string, boolean> = {};
        for (const [locId, entry] of Object.entries(resolvedBg.locations)) {
          if (!entry.active) {
            nextBgExists[locId] = false;
            continue;
          }
          nextBgExists[locId] = await platform.fs.exists(join(dir, entry.active.file)).catch(() => false);
        }

        const initialCharAlpha: Record<string, boolean> = {};
        for (const ch of charactersRef.current) {
          const pack = ch.posePack;
          // Only mark opaque base JPEG as pre-solved by posePack when `neutral` (or `fixedPose`) is present,
          // because listener/pause beats fall back to the base JPEG whenever `neutral` is absent!
          const packCoversEveryBeat = Boolean(
            pack &&
              ((pack.fixedPose && pack.poses[pack.fixedPose]) ||
                pack.poses.neutral),
          );
          if (!packCoversEveryBeat && !ch.cutout && ch.image.mime === "image/jpeg") {
            initialCharAlpha[ch.id] = false;
          }
        }

        if (!alive) return;
        setAnalysis(an);
        setBible(bibleSt?.bible ?? null);
        setChapterManifest(chapMf);
        setAudioManifest(resolvedAudio);
        setBackgroundManifest(resolvedBg);
        setAudioFileExists(nextAudioExists);
        setLineAudioStatuses(nextAudioStatuses);
        setBackgroundFileExists(nextBgExists);
        setCharAssets({});
        setCharPoseAssets({});
        setCharHasAlpha(initialCharAlpha);
      })
      .catch((e) => {
        if (alive) setErrorMsg(err(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });

    return () => {
      alive = false;
    };
  }, [repo, platform.fs, dir, charSignature, err]);

  // Decode scene backgrounds & character images asynchronously without blocking initial tab render.
  useEffect(() => {
    if (!backgroundManifest) return;
    let alive = true;
    const revokers: (() => void)[] = [];

    for (const [locId, entry] of Object.entries(backgroundManifest.locations)) {
      if (!entry.active || !backgroundFileExists[locId]) continue;
      const active = entry.active;
      void repo
        .readBytes(dir, active.file)
        .then((bytes) => loadHtmlImageFromBytes(bytes, active.mime))
        .then((handle) => {
          if (!alive) {
            handle.revoke();
            return;
          }
          revokers.push(handle.revoke);
          setBgAssets((prev) => ({ ...prev, [locId]: handle.asset }));
        })
        .catch(() => {
          /* ignore unreadable or headless-undecodable image */
        });
    }

    for (const ch of charactersRef.current) {
      void loadCharacterImage(repo, dir, ch)
        .then((handle) => {
          if (!alive) {
            handle.revoke();
            return;
          }
          revokers.push(handle.revoke);
          setCharAssets((prev) => ({ ...prev, [ch.id]: handle.asset }));
          setCharHasAlpha((prev) => ({
            ...prev,
            [ch.id]: prev[ch.id] === true ? true : handle.asset.hasAlpha,
          }));
        })
        .catch(() => {
          /* keep mime-based fallback */
        });

      if (ch.posePack && Object.keys(ch.posePack.poses).length > 0) {
        void loadCharacterPosePackAssets(repo, dir, ch)
          .then((packHandle) => {
            if (!alive) {
              packHandle.revokeAll();
              return;
            }
            revokers.push(packHandle.revokeAll);
            setCharPoseAssets((prev) => ({ ...prev, [ch.id]: packHandle.poses }));
            const coversEveryBeat = Boolean(
              (ch.posePack?.fixedPose && packHandle.poses[ch.posePack.fixedPose]) ||
                packHandle.poses.neutral,
            );
            if (coversEveryBeat) {
              setCharHasAlpha((prev) => ({ ...prev, [ch.id]: true }));
            }
          })
          .catch(() => {
            /* fallback to base image */
          });
      }
    }

    return () => {
      alive = false;
      for (const revoke of revokers) revoke();
    };
  }, [repo, dir, backgroundManifest, backgroundFileExists, charSignature]);

  const timeline = useMemo(
    () =>
      buildVideoTimeline({
        project: data,
        analysis,
        audioManifest,
        backgroundManifest,
        audioFileExists,
        lineAudioStatuses,
        backgroundFileExists,
        characterImageHasAlpha: charHasAlpha,
      }),
    [
      data,
      analysis,
      audioManifest,
      backgroundManifest,
      audioFileExists,
      lineAudioStatuses,
      backgroundFileExists,
      charHasAlpha,
    ],
  );

  // Clamp selectedLineIndex safely whenever timeline shrinks or reloads.
  const clampedLineIdx =
    timeline.lines.length === 0 ? 0 : Math.max(0, Math.min(timeline.lines.length - 1, selectedLineIndex));
  const audioRef = useRef<HTMLAudioElement>(null);
  const motions = useMemo(() => pushInsByLine(data, analysis), [data.scenePushIns, analysis]);
  const reactions = useMemo(() => reactionsByLine(data, analysis), [data, analysis]);
  const currentLine = timeline.lines[clampedLineIdx] ?? null;
  const currentScene = currentLine ? (timeline.scenes[currentLine.sceneIndex] ?? null) : null;

  const lineAudioUrl = useLinePreviewAudio(dir, currentLine?.audioFile ?? null);

  // Build layout and character asset lookup for the current frame.
  const { frameLayout, frameCharAssets } = useMemo(() => {
    const empty = {
      frameLayout: computeFrameLayout({
        format: data.format,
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
      format: data.format,
      characters: layoutChars,
      activeSpeakerId: currentLine.speakerId,
      activeSpeakerName: currentLine.speakerName,
      subtitleText: currentLine.text,
      subtitlePosition,
    });
    return { frameLayout: layout, frameCharAssets: mappedAssets };
  }, [analysis, currentScene, currentLine, data.closeFraming, data.format, data.characters, charAssets, charPoseAssets, charHasAlpha, subtitlePosition]);

  // Draw live preview frame on HTML5 <canvas>.
  useEffect(() => {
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
  }, [motions, lineAudioUrl, frameLayout, frameCharAssets, currentScene, currentLine, reactions, bgAssets, t]);

  const issueText = useCallback(
    (issue: ReadinessIssue): string => {
      const list = (issue.names ?? []).join(", ");
      switch (issue.code) {
        case "no_analysis":
          return t("videoIssueNoAnalysis");
        case "no_included_lines":
          return t("videoIssueNoIncludedLines");
        case "missing_audio":
          return t("videoIssueMissingAudio", { n: issue.count ?? 0 });
        case "stale_audio":
          return t("videoIssueStaleAudio", { n: issue.count ?? 0 });
        case "missing_background":
          return t("videoIssueMissingBg", { n: issue.count ?? 0, names: list });
        case "background_format_mismatch":
          return t("videoIssueBgMismatch", { n: issue.count ?? 0, names: list, format: data.format });
        case "character_no_image":
          return t("videoIssueCharNoImage", { n: issue.count ?? 0, names: list });
        case "character_opaque_background":
          return t("videoIssueCharOpaque", { n: issue.count ?? 0, names: list });
      }
    },
    [t, data.format],
  );

  async function onSaveSrt() {
    if (timeline.lines.length === 0) return;
    setSavingSrt(true);
    setErrorMsg(null);
    try {
      const srt = generateSrt(timeline);
      const fileName = `${slugify(data.name)}_${data.format.replace(":", "x")}.srt`;
      const rel = await repo.saveSubtitles(dir, fileName, srt);
      setSavedSrtRelPath(rel);
    } catch (e) {
      setErrorMsg(err(e));
    } finally {
      setSavingSrt(false);
    }
  }

  async function onChooseSaveLocation() {
    if (!platform.pickSaveVideoPath) return;
    setErrorMsg(null);
    try {
      const chosen = await platform.pickSaveVideoPath(outputPath);
      if (chosen) {
        setCustomOutputPath(chosen);
      }
    } catch (e) {
      setErrorMsg(err(e));
    }
  }

  function formatExportStage(p: VideoExportProgress): string {
    switch (p.stage) {
      case "checking":
        return t("videoStageChecking");
      case "rendering_frames":
        return t("videoStageRenderingFrames", { current: p.current ?? 0, total: p.total ?? 0 });
      case "mixing_audio":
        return t("videoStageMixingAudio");
      case "encoding":
        return t("videoStageEncoding", { pct: p.percent });
      case "finalizing":
        return t("videoStageFinalizing");
    }
  }

  const ensureExportAssets = useCallback(async () => {
    const tempRevokers: (() => void)[] = [];
    const resolvedBgAssets: Record<string, LoadedImageAsset> = { ...bgAssets };
    const resolvedCharAssets: Record<string, LoadedImageAsset> = { ...charAssets };
    const resolvedCharPoseAssets: Record<string, CharacterPoseAssetMap> = { ...charPoseAssets };
    const resolvedCharHasAlpha: Record<string, boolean> = { ...charHasAlpha };

    if (analysis && hasRealCanvas2d()) {
      const loadJobs: Promise<void>[] = [];
      for (const loc of analysis.locations) {
        const existing = resolvedBgAssets[loc.id];
        if (existing && existing.width > 0 && existing.height > 0) continue;
        const active = backgroundManifest?.locations[loc.id]?.active;
        if (!active) continue;
        loadJobs.push(
          repo
            .readBytes(dir, active.file)
            .then((bytes) => loadHtmlImageFromBytes(bytes, active.mime))
            .then((handle) => {
              tempRevokers.push(handle.revoke);
              resolvedBgAssets[loc.id] = handle.asset;
            })
            .catch(() => undefined),
        );
      }

      const neededProjCharIds = new Set<string>();
      for (const ac of analysis.characters) {
        if (ac.imageCharacterId) neededProjCharIds.add(ac.imageCharacterId);
      }
      for (const ch of data.characters) {
        if (!neededProjCharIds.has(ch.id)) continue;
        const existing = resolvedCharAssets[ch.id];
        if (!existing || existing.width <= 0 || existing.height <= 0) {
          loadJobs.push(
            loadCharacterImage(repo, dir, ch)
              .then((handle) => {
                tempRevokers.push(handle.revoke);
                resolvedCharAssets[ch.id] = handle.asset;
                if (resolvedCharHasAlpha[ch.id] !== true) {
                  resolvedCharHasAlpha[ch.id] = handle.asset.hasAlpha;
                }
              })
              .catch(() => undefined),
          );
        }
        if (ch.posePack && Object.keys(ch.posePack.poses).length > 0 && !resolvedCharPoseAssets[ch.id]) {
          loadJobs.push(
            loadCharacterPosePackAssets(repo, dir, ch)
              .then((packHandle) => {
                tempRevokers.push(packHandle.revokeAll);
                resolvedCharPoseAssets[ch.id] = packHandle.poses;
                const coversEveryBeat = Boolean(
                  (ch.posePack?.fixedPose && packHandle.poses[ch.posePack.fixedPose]) ||
                    packHandle.poses.neutral,
                );
                if (coversEveryBeat) {
                  resolvedCharHasAlpha[ch.id] = true;
                }
              })
              .catch(() => undefined),
          );
        }
      }
      if (loadJobs.length > 0) {
        await Promise.all(loadJobs);
      }
    }

    return {
      bgAssets: resolvedBgAssets,
      charAssets: resolvedCharAssets,
      charPoseAssets: resolvedCharPoseAssets,
      charHasAlpha: resolvedCharHasAlpha,
      revokeAll: () => {
        for (const revoke of tempRevokers) revoke();
      },
    };
  }, [analysis, bgAssets, charAssets, charPoseAssets, charHasAlpha, backgroundManifest, repo, dir, data.characters]);

  async function onExportMp4() {
    if (!analysis || !platform.videoExport) return;
    setErrorMsg(null);
    setExportMsg(null);
    setExportResult(null);

    const exists = await platform.videoExport.pathExists(outputPath).catch(() => false);
    if (exists) {
      const ok = await confirm(t("videoOverwriteConfirm", { path: outputPath }));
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
        project: data,
        analysis,
        timeline,
        outputPath,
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
      // A tracking failure must never invalidate a successful render.
      try {
        await recordMovie(platform.fs, dir, res.outputPath, await movieInputs(data, analysis, audioManifest, backgroundManifest));
      } catch {
        setErrorMsg(t("movieStampFailed"));
      }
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

  function onCancelExport() {
    exportAbortRef.current?.abort();
  }

  if (loading) return null;

  return (
    <div data-testid="video-tab">
      {/* V4 Content Video Mode Switcher: Full Video | Shorts Trailer (45s) | Shorts Factory */}
      <div className="row between wrap" style={{ marginBottom: 12 }} data-testid="video-mode-bar">
        <Segmented
          label={t("tabVideo")}
          value={videoSubMode}
          onChange={setVideoSubMode}
          options={[
            { value: "full", label: t("videoModeFull") },
            { value: "trailer", label: t("videoModeTrailer") },
            { value: "factory", label: t("videoModeFactory") },
          ]}
        />
      </div>

      <label className="inline">
        <input type="checkbox" checked={!!data.closeFraming} disabled={savingFrame || exporting}
          onChange={async e => {
            const closeFraming = e.target.checked;
            setSavingFrame(true);
            try { props.onData(await repo.updateSettings(dir, { closeFraming })); }
            catch (error) { setErrorMsg(err(error)); }
            finally { setSavingFrame(false); }
          }} />
        {t("closeFraming")}
      </label>
      {videoSubMode !== "full" ? (
        <ShortsPanel
          mode={videoSubMode}
          onSwitchToTrailer={() => setVideoSubMode("trailer")}
          dir={dir}
          data={data}
          analysis={analysis}
          bible={bible}
          chapterManifest={chapterManifest}
          audioManifest={audioManifest}
          backgroundManifest={backgroundManifest}
          audioFileExists={audioFileExists}
          lineAudioStatuses={lineAudioStatuses}
          backgroundFileExists={backgroundFileExists}
          bgAssets={bgAssets}
          charAssets={charAssets}
          charPoseAssets={charPoseAssets}
          charHasAlpha={charHasAlpha}
          ffmpegStatus={ffmpegStatus}
          onRecheckFfmpeg={checkFfmpeg}
          ensureExportAssets={ensureExportAssets}
          onNavigateTab={onNavigateTab}
        />
      ) : (
        <>
          {/* Top project video summary */}
      <div className="card panel">
        <div className="row between wrap" style={{ marginBottom: 8 }}>
          <div>
            <h2 style={{ marginBottom: 4 }}>{t("videoTitle")}</h2>
            <p className="muted small" style={{ margin: 0 }}>
              {t("videoSummary", {
                format: `${timeline.format} (${timeline.width}×${timeline.height})`,
                scenes: timeline.scenes.length,
                lines: timeline.lines.length,
                duration: formatDurationMs(timeline.totalDurationMs, true),
              })}
            </p>
          </div>
          <div className="row wrap">
            <span className="badge muted">
              {timeline.format} · {timeline.width}×{timeline.height}
            </span>
            {timeline.sampleRates.length > 1 && (
              <span className="badge muted" title={t("videoMixedRatesHint")}>
                {t("videoMixedRates", {
                  rates: timeline.sampleRates.map((r) => `${(r / 1000).toFixed(1)} kHz`).join(" + "),
                })}
              </span>
            )}
            <button
              className="btn primary"
              disabled={savingSrt || timeline.lines.length === 0}
              onClick={() => void onSaveSrt()}
            >
              {savingSrt ? t("videoSavingSrt") : t("videoSaveSrtBtn")}
            </button>
          </div>
        </div>

        {savedSrtRelPath && (
          <div className="row wrap" style={{ marginTop: 8 }} role="status">
            <span className="small">{t("videoSrtSaved", { path: savedSrtRelPath })}</span>
            <button className="btn" onClick={() => void platform.revealInFinder(join(dir, savedSrtRelPath))}>
              {t("showInFinder")}
            </button>
          </div>
        )}
      </div>

      {/* Stage V3: Local FFmpeg MP4 Export Panel */}
      <div className="card panel" data-testid="video-export-panel">
        <div className="row between wrap" style={{ marginBottom: 8 }}>
          <h3 style={{ margin: 0 }}>{t("videoExportTitle")}</h3>
          <div className="row wrap">
            {ffmpegStatus?.available ? (
              <span className="badge" title={ffmpegStatus.version ?? ffmpegStatus.path}>
                {t("videoFfmpegReady", { source: ffmpegStatus.source ?? "system" })}
              </span>
            ) : (
              <>
                <span className="badge warn">{t("videoFfmpegMissing")}</span>
                <button className="btn" disabled={exporting} onClick={() => void checkFfmpeg()}>
                  {t("videoFfmpegRecheckBtn")}
                </button>
              </>
            )}
          </div>
        </div>

        <div className="row between wrap" style={{ marginBottom: 10 }}>
          <div className="row wrap" style={{ flex: 1, minWidth: 240 }}>
            <span className="small muted">{t("videoSavePathLabel")}:</span>
            <code className="path small" data-testid="video-output-path">
              {outputPath}
            </code>
            <button className="btn" disabled={exporting} onClick={() => void onChooseSaveLocation()}>
              {t("videoChooseSavePathBtn")}
            </button>
          </div>
        </div>

        <div className="row between wrap" style={{ marginBottom: 8 }}>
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
            {!exporting ? (
              <button
                className="btn primary"
                disabled={savingReaction || !timeline.readyForExport || !ffmpegStatus?.available || !platform.videoExport}
                onClick={() => void onExportMp4()}
              >
                {t("videoExportBtn")}
              </button>
            ) : (
              <button className="btn" onClick={onCancelExport}>
                {t("videoCancelExportBtn")}
              </button>
            )}
          </div>
        </div>

        {!timeline.readyForExport && !exporting && (
          <p className="muted small" style={{ marginTop: 4, marginBottom: 0 }}>
            {t("videoExportBlockedHint")}
          </p>
        )}

        {exporting && exportProgress && (
          <div style={{ marginTop: 10 }} role="status" data-testid="video-export-progress">
            <div className="row between">
              <span className="small">{formatExportStage(exportProgress)}</span>
              <span className="small muted">{exportProgress.percent}%</span>
            </div>
            <div className="progress-bar">
              <div className="progress-fill" style={{ width: `${exportProgress.percent}%` }} />
            </div>
          </div>
        )}

        {exportMsg && (
          <div className="row between wrap" style={{ marginTop: 10 }} role="status" data-testid="video-export-status">
            <span className={exportMsg.ok ? "small" : "error"}>{exportMsg.text}</span>
            {exportResult && (
              <button className="btn" onClick={() => void platform.revealInFinder(exportResult.outputPath)}>
                {t("showInFinder")}
              </button>
            )}
          </div>
        )}
      </div>

      {errorMsg && (
        <p className="error" role="alert">
          {errorMsg}
        </p>
      )}

      {/* Visual Canvas Preview */}
      {timeline.lines.length > 0 && currentScene && currentLine && (
        <div className="card panel">
          <div className="row between wrap" style={{ marginBottom: 10 }}>
            <div className="row wrap">
              <strong>
                {t("videoSceneHeading", {
                  n: currentScene.sceneIndex + 1,
                  total: timeline.scenes.length,
                  loc: currentScene.locationName,
                })}
              </strong>
              <span className="badge muted">
                {currentScene.transition === "fade" ? t("videoTransitionFade") : t("videoTransitionCut")}
              </span>
              <span className="muted small">
                {formatDurationMs(currentLine.startMs, true)} – {formatDurationMs(currentLine.speechEndMs, true)}
              </span>
              {currentLine.audioSource === "missing" && (
                <span className="badge warn">{t("videoLineNoWavBadge")}</span>
              )}
              {currentLine.audioSource === "stale_wav" && (
                <span className="badge warn">{t("audioStatusStale")}</span>
              )}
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

          {frameLayout.characters.length > 0 && (
            <fieldset className="row wrap" disabled={exporting || savingReaction} style={{ marginBottom: 12 }}>
              <legend>{t("sceneReactions")}</legend>
              {frameLayout.characters.map(({ characterId, name }) => (
                <div key={characterId} className="row wrap">
                  <label>
                    {name}{" "}
                    <select
                      aria-label={t("sceneReactionFor", { name })}
                      value={reactions.get(currentLine.lineId)?.get(characterId) ?? ""}
                      onChange={async (event) => {
                        const mark = event.target.value;
                        if (mark !== "" && mark !== "!" && mark !== "?") return;
                        setSavingReaction(true);
                        setErrorMsg(null);
                        try {
                          props.onData(await repo.setSceneReaction(
                            dir, currentScene.lines[0]!.lineId, characterId, mark || null,
                          ));
                        } catch (e) {
                          setErrorMsg(err(e));
                        } finally {
                          setSavingReaction(false);
                        }
                      }}
                    >
                      <option value="">{t("sceneReactionDefault")}</option>
                      <option value="!">{t("sceneReactionSurprise")}</option>
                      <option value="?">{t("sceneReactionQuestion")}</option>
                    </select>
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      aria-label={t("pushInFor", { name })}
                      checked={motions.get(currentLine.lineId)?.has(characterId) ?? false}
                      onChange={async (event) => {
                        const enabled = event.target.checked;
                        setSavingReaction(true);
                        setErrorMsg(null);
                        try {
                          props.onData(await repo.setScenePushIn(dir, currentScene.lines[0]!.lineId, characterId, enabled));
                        } catch (e) {
                          setErrorMsg(err(e));
                        } finally {
                          setSavingReaction(false);
                        }
                      }}
                    /> {t("pushIn")}
                  </label>
                </div>
              ))}
            </fieldset>
          )}

          <div className={`video-stage ${data.format === "9:16" ? "vertical" : "horizontal"}`}>
            <canvas
              ref={canvasRef}
              width={timeline.width}
              height={timeline.height}
              className="video-canvas"
              data-testid="video-preview-canvas"
              aria-label={t("videoPreviewAria")}
            />
          </div>

          {/* Navigation bar */}
          <div className="row between wrap" style={{ marginTop: 12 }}>
            <div className="row wrap">
              <button
                className="btn"
                disabled={clampedLineIdx <= 0}
                onClick={() => setSelectedLineIndex((i) => Math.max(0, i - 1))}
              >
                ← {t("videoPrevLineBtn")}
              </button>
              <span className="small" data-testid="video-line-counter">
                {t("videoLineCounter", { current: clampedLineIdx + 1, total: timeline.lines.length })}
              </span>
              <button
                className="btn"
                disabled={clampedLineIdx >= timeline.lines.length - 1}
                onClick={() => setSelectedLineIndex((i) => Math.min(timeline.lines.length - 1, i + 1))}
              >
                {t("videoNextLineBtn")} →
              </button>
            </div>

            <div className="row wrap">
              <label className="inline">
                <span className="small">{t("videoSceneSelectLabel")}</span>
                <select
                  aria-label={t("videoSceneSelectLabel")}
                  value={currentScene.sceneIndex}
                  onChange={(e) => {
                    const targetScene = timeline.scenes[Number(e.target.value)];
                    if (targetScene?.lines[0]) {
                      setSelectedLineIndex(targetScene.lines[0].lineIndex);
                    }
                  }}
                >
                  {timeline.scenes.map((sc) => (
                    <option key={sc.sceneIndex} value={sc.sceneIndex}>
                      {t("videoSceneOption", {
                        n: sc.sceneIndex + 1,
                        loc: sc.locationName,
                        lines: sc.lines.length,
                        start: formatDurationMs(sc.startMs),
                        end: formatDurationMs(sc.endMs),
                      })}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </div>

          {lineAudioUrl && (
            <div className="row" style={{ marginTop: 10 }}>
              <audio ref={audioRef} controls src={lineAudioUrl} style={{ height: 32, width: "100%" }} />
            </div>
          )}

          {/* Scene line quick selector */}
          <div className="video-line-strip" style={{ marginTop: 12 }}>
            {currentScene.lines.map((ln) => {
              const active = ln.lineIndex === clampedLineIdx;
              return (
                <button
                  key={ln.lineId}
                  type="button"
                  className={active ? "video-line-chip active" : "video-line-chip"}
                  onClick={() => setSelectedLineIndex(ln.lineIndex)}
                >
                  <span className="small">
                    <strong>{ln.speakerName ?? t("audioStatusNoSpeaker")}</strong> ·{" "}
                    {formatDurationMs(ln.startMs, true)}
                  </span>
                  <span className="muted small video-chip-text">{ln.text}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Pre-flight Readiness Checklist */}
      <div className="card panel" data-testid="video-readiness">
        <div className="row between wrap" style={{ marginBottom: 8 }}>
          <h3 style={{ margin: 0 }}>{t("videoReadinessTitle")}</h3>
          <span className={timeline.readyForExport ? "badge" : "badge warn"}>
            {timeline.readyForExport ? t("videoReadinessOkBadge") : t("videoReadinessNeedsFixBadge")}
          </span>
        </div>

        {timeline.issues.length === 0 ? (
          <p className="muted small" style={{ margin: 0 }}>
            {t("videoReadinessAllClear")}
          </p>
        ) : (
          <div className="video-issues-list">
            {timeline.issues.map((issue) => (
              <div
                key={issue.code}
                className="row between wrap video-issue-row"
                data-testid={`video-issue-${issue.code}`}
              >
                <div className="row wrap">
                  <span className={issue.severity === "blocker" ? "badge warn" : "badge muted"}>
                    {issue.severity === "blocker" ? t("videoSeverityBlocker") : t("videoSeverityWarning")}
                  </span>
                  <span className="small">{issueText(issue)}</span>
                </div>
                {onNavigateTab && (
                  <button className="btn" onClick={() => onNavigateTab(issue.targetTab)}>
                    {t(TAB_BUTTON_KEY[issue.targetTab])}
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
        </>
      )}
    </div>
  );
}
