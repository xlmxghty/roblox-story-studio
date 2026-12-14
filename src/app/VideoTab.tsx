import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Analysis } from "../core/analysis/types";
import { inspectLineAudioStatus, type LineAudioStatus } from "../core/audio/cache";
import { createDefaultAudioManifest } from "../core/audio/engine";
import type { AudioManifest } from "../core/audio/types";
import { createDefaultBackgroundManifest } from "../core/backgrounds/engine";
import type { BackgroundManifest } from "../core/backgrounds/types";
import { join } from "../core/fs";
import { slugify } from "../core/repository";
import type { ImageMime, ProjectData } from "../core/types";
import { detectImageHasAlpha, renderVideoFrame, type LoadedImageAsset } from "../core/video/compositor";
import { computeFrameLayout, type LayoutCharacterInput } from "../core/video/layout";
import { generateSrt } from "../core/video/srt";
import { buildVideoTimeline, formatDurationMs } from "../core/video/timeline";
import type { ReadinessIssue, ReadinessTargetTab, SubtitlePosition } from "../core/video/types";
import type { Key } from "../i18n";
import { useApp } from "./context";
import { Segmented } from "./Segmented";

const TAB_BUTTON_KEY: Record<ReadinessTargetTab, Key> = {
  script: "videoGoScript",
  analysis: "videoGoAnalysis",
  backgrounds: "videoGoBackgrounds",
  audio: "videoGoAudio",
  characters: "videoGoCharacters",
};

function loadHtmlImageFromBytes(bytes: Uint8Array, mime: ImageMime): Promise<LoadedImageAsset> {
  return new Promise((resolve, reject) => {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const url = URL.createObjectURL(new Blob([copy], { type: mime }));
    const img = new Image();
    img.onload = () => {
      const width = img.naturalWidth || img.width || 0;
      const height = img.naturalHeight || img.height || 0;
      const hasAlpha = detectImageHasAlpha(img, mime);
      URL.revokeObjectURL(url);
      resolve({ element: img, width, height, hasAlpha });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Failed to decode image"));
    };
    img.src = url;
  });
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
  onNavigateTab?: (tab: ReadinessTargetTab) => void;
}) {
  const { repo, platform, t, err } = useApp();
  const { dir, data, onNavigateTab } = props;

  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [audioManifest, setAudioManifest] = useState<AudioManifest | null>(null);
  const [backgroundManifest, setBackgroundManifest] = useState<BackgroundManifest | null>(null);
  const [audioFileExists, setAudioFileExists] = useState<Record<string, boolean>>({});
  const [lineAudioStatuses, setLineAudioStatuses] = useState<Record<string, LineAudioStatus>>({});
  const [backgroundFileExists, setBackgroundFileExists] = useState<Record<string, boolean>>({});
  const [bgAssets, setBgAssets] = useState<Record<string, LoadedImageAsset>>({});
  const [charAssets, setCharAssets] = useState<Record<string, LoadedImageAsset>>({});
  const [charHasAlpha, setCharHasAlpha] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [subtitlePosition, setSubtitlePosition] = useState<SubtitlePosition>("above_speaker");
  const [selectedLineIndex, setSelectedLineIndex] = useState(0);
  const [savedSrtRelPath, setSavedSrtRelPath] = useState<string | null>(null);
  const [savingSrt, setSavingSrt] = useState(false);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const charSignature = useMemo(
    () => data.characters.map((c) => `${c.id}:${c.image.sha256}`).join("|"),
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
    ])
      .then(async ([an, audioMf, bgMf]) => {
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
          if (ch.image.mime === "image/jpeg") {
            initialCharAlpha[ch.id] = false;
          }
        }

        if (!alive) return;
        setAnalysis(an);
        setAudioManifest(resolvedAudio);
        setBackgroundManifest(resolvedBg);
        setAudioFileExists(nextAudioExists);
        setLineAudioStatuses(nextAudioStatuses);
        setBackgroundFileExists(nextBgExists);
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

    for (const [locId, entry] of Object.entries(backgroundManifest.locations)) {
      if (!entry.active || !backgroundFileExists[locId]) continue;
      const active = entry.active;
      void repo
        .readBytes(dir, active.file)
        .then((bytes) => loadHtmlImageFromBytes(bytes, active.mime))
        .then((loaded) => {
          if (alive) setBgAssets((prev) => ({ ...prev, [locId]: loaded }));
        })
        .catch(() => {
          /* ignore unreadable or headless-undecodable image */
        });
    }

    for (const ch of charactersRef.current) {
      void repo
        .readBytes(dir, ch.image.file)
        .then((bytes) => loadHtmlImageFromBytes(bytes, ch.image.mime))
        .then((loaded) => {
          if (!alive) return;
          setCharAssets((prev) => ({ ...prev, [ch.id]: loaded }));
          setCharHasAlpha((prev) => ({ ...prev, [ch.id]: loaded.hasAlpha }));
        })
        .catch(() => {
          /* keep mime-based fallback */
        });
    }

    return () => {
      alive = false;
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

    const analysisCharById = new Map(analysis.characters.map((c) => [c.id, c]));
    const projectCharById = new Map(data.characters.map((c) => [c.id, c]));

    const layoutChars: LayoutCharacterInput[] = [];
    const mappedAssets: Record<string, LoadedImageAsset | undefined> = {};

    for (const charId of currentScene.characterIds) {
      const ac = analysisCharById.get(charId);
      if (!ac) continue;
      const pc = ac.imageCharacterId ? projectCharById.get(ac.imageCharacterId) : undefined;
      const loaded = pc ? charAssets[pc.id] : undefined;
      mappedAssets[charId] = loaded;

      const aspect = loaded && loaded.width > 0 && loaded.height > 0 ? loaded.width / loaded.height : undefined;
      const hasAlpha = pc
        ? (charHasAlpha[pc.id] ?? pc.image.mime !== "image/jpeg")
        : true;

      layoutChars.push({
        id: charId,
        name: ac.name,
        hasImage: Boolean(pc),
        hasAlpha,
        imageAspect: aspect,
      });
    }

    const layout = computeFrameLayout({
      format: data.format,
      characters: layoutChars,
      activeSpeakerId: currentLine.speakerId,
      activeSpeakerName: currentLine.speakerName,
      subtitleText: currentLine.text,
      subtitlePosition,
    });
    return { frameLayout: layout, frameCharAssets: mappedAssets };
  }, [analysis, currentScene, currentLine, data.format, data.characters, charAssets, charHasAlpha, subtitlePosition]);

  // Draw live preview frame on HTML5 <canvas>.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const bgAsset = currentScene ? (bgAssets[currentScene.locationId] ?? null) : null;
    renderVideoFrame(canvas, frameLayout, {
      background: bgAsset,
      characters: frameCharAssets,
      missingBackgroundLabel: t("videoMissingBgCanvas"),
    });
  }, [frameLayout, frameCharAssets, currentScene, bgAssets, t]);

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

  if (loading) return null;

  return (
    <div data-testid="video-tab">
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

        <p className="muted small" style={{ marginTop: 6, marginBottom: 0 }}>
          {t("videoExportNextStageNote")}
        </p>

        {savedSrtRelPath && (
          <div className="row wrap" style={{ marginTop: 8 }} role="status">
            <span className="small">{t("videoSrtSaved", { path: savedSrtRelPath })}</span>
            <button className="btn" onClick={() => void platform.revealInFinder(join(dir, savedSrtRelPath))}>
              {t("showInFinder")}
            </button>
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
              <audio controls src={lineAudioUrl} style={{ height: 32, width: "100%" }} />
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
    </div>
  );
}
