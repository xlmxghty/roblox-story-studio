import { textClient } from "../platform/text";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnalysisCancelled } from "../core/analysis/gemini";
import type { Analysis } from "../core/analysis/types";
import type { AudioManifest } from "../core/audio/types";
import {
  CHAPTER_ROLE_DESCRIPTION,
  ChapterOverwriteConfirmationError,
  computeChapterAudioStats,
  normalizeRecoveredChapters,
  regenerateSingleChapter,
  runChapterProduction,
  verifyChapterProjectIntegrity,
} from "../core/chapters/manager";
import type { ChapterGenerationStatus, ChapterManifest } from "../core/chapters/types";
import type { StoryBibleState } from "../core/generator/types";
import { join } from "../core/fs";
import type { ProjectData } from "../core/types";
import { formatDurationMs } from "../core/video/timeline";
import type { Key } from "../i18n";
import { useApp } from "./context";

const STATUS_LABEL: Record<ChapterGenerationStatus, Key> = {
  pending: "chapStatusPending",
  generating: "chapStatusGenerating",
  completed: "chapStatusCompleted",
  failed: "chapStatusFailed",
};

export function ChaptersTab(props: {
  dir: string;
  data: ProjectData;
  onProjectUpdated: (
    data: ProjectData,
    scriptText: string,
    bibleState: StoryBibleState,
    chapterManifest: ChapterManifest,
  ) => void;
  onVoiceChapter: (chapterIndex: number) => void;
  onOpenSettings?: () => void;
}) {
  const { repo, platform, t, err, confirm } = useApp();
  const client = textClient(platform, () => !!abortRef.current?.signal.aborted);
  const { dir, data, onProjectUpdated, onVoiceChapter } = props;

  const [manifest, setManifest] = useState<ChapterManifest | null>(null);
  const [bibleState, setBibleState] = useState<StoryBibleState | null>(null);
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [audioManifest, setAudioManifest] = useState<AudioManifest | null>(null);
  const [audioExists, setAudioExists] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(true);

  const [runningAll, setRunningAll] = useState(false);
  const [busyChapterIdx, setBusyChapterIdx] = useState<number | null>(null);
  const [showBibleMemory, setShowBibleMemory] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [needsKey, setNeedsKey] = useState(false);

  const abortRef = useRef<AbortController | null>(null);

  const loadAll = useCallback(async () => {
    const [chapMf, bState, an, audMf] = await Promise.all([
      repo.loadChapterManifest(dir),
      repo.loadStoryBible(dir),
      repo.loadAnalysis(dir),
      repo.loadAudioManifest(dir),
    ]);
    const normalized = chapMf ? normalizeRecoveredChapters(chapMf) : null;
    if (normalized && chapMf && normalized.updatedAt !== chapMf.updatedAt) {
      await repo.saveChapterManifest(dir, normalized);
    }

    const existsMap: Record<string, boolean> = {};
    if (audMf) {
      for (const [lineId, entry] of Object.entries(audMf.lines)) {
        const ok = await platform.fs.exists(join(dir, entry.file)).catch(() => false);
        existsMap[entry.file] = ok;
        existsMap[lineId] = ok;
      }
    }

    setManifest(normalized);
    setBibleState(bState);
    setAnalysis(an);
    setAudioManifest(audMf);
    setAudioExists(existsMap);
  }, [repo, platform.fs, dir]);

  useEffect(() => {
    let alive = true;
    loadAll()
      .catch((e) => {
        if (alive) setErrorMsg(err(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
      abortRef.current?.abort();
    };
  }, [loadAll, err]);

  const audioStats = useMemo(
    () => (manifest ? computeChapterAudioStats(manifest, analysis, audioManifest, audioExists) : []),
    [manifest, analysis, audioManifest, audioExists],
  );

  const integrity = useMemo(
    () =>
      manifest
        ? verifyChapterProjectIntegrity({
            project: data,
            analysis,
            chapterManifest: manifest,
            audioManifest,
            audioFileExists: audioExists,
          })
        : null,
    [data, analysis, manifest, audioManifest, audioExists],
  );

  const model = client.model;

  async function ensureApiKey(): Promise<boolean> {
    if (client.mismatch(bibleState)) { setErrorMsg(t("providerMismatch")); return false; }
    setNeedsKey(false);
    const hasKey = await client.ready().catch(() => false);
    if (!hasKey) {
      setNeedsKey(true);
      setErrorMsg((client.chat ? t("chatSetup") : t("genNoKeyNotice")));
      return false;
    }
    return true;
  }

  async function handleContinueChapters() {
    if (!manifest || !bibleState) return;
    setErrorMsg(null);
    if (!(await ensureApiKey())) return;

    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setRunningAll(true);

    try {
      const res = await runChapterProduction({
        bible: bibleState.bible,
        chapterManifest: manifest,
        existingAnalysis: analysis,
        existingBibleState: bibleState,
        audioManifest,
        transport: client.transport,
        model,
        signal: ctrl.signal,
        onChapterComplete: async (snap) => {
          const updatedProject = await repo.saveLongStorySnapshot(
            dir,
            snap.scriptText,
            snap.analysis,
            snap.bibleState,
            snap.chapterManifest,
          );
          setManifest(snap.chapterManifest);
          setAnalysis(snap.analysis);
          setBibleState(snap.bibleState);
          onProjectUpdated(updatedProject, snap.scriptText, snap.bibleState, snap.chapterManifest);
        },
        onInterrupted: async (snap) => {
          const updatedProject = await repo.saveLongStorySnapshot(
            dir,
            snap.scriptText,
            snap.analysis,
            snap.bibleState,
            snap.chapterManifest,
          );
          setManifest(snap.chapterManifest);
          setAnalysis(snap.analysis);
          setBibleState(snap.bibleState);
          onProjectUpdated(updatedProject, snap.scriptText, snap.bibleState, snap.chapterManifest);
        },
      });
      setManifest(res.chapterManifest);
      setAnalysis(res.analysis);
      setBibleState(res.bibleState);
    } catch (e) {
      if (!(e instanceof AnalysisCancelled)) setErrorMsg(err(e));
    } finally {
      setRunningAll(false);
      abortRef.current = null;
    }
  }

  async function handleRegenerateChapter(chapterIndex: number, confirmOverwrite = false) {
    if (!manifest || !bibleState || !analysis) return;
    setErrorMsg(null);
    if (!(await ensureApiKey())) return;

    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setBusyChapterIdx(chapterIndex);

    try {
      const snap = await regenerateSingleChapter({
        chapterIndex,
        bible: bibleState.bible,
        chapterManifest: manifest,
        analysis,
        bibleState,
        audioManifest,
        transport: client.transport,
        model,
        confirmOverwrite,
        signal: ctrl.signal,
      });

      const updatedProject = await repo.saveLongStorySnapshot(
        dir,
        snap.scriptText,
        snap.analysis,
        snap.bibleState,
        snap.chapterManifest,
      );
      setManifest(snap.chapterManifest);
      setAnalysis(snap.analysis);
      setBibleState(snap.bibleState);
      onProjectUpdated(updatedProject, snap.scriptText, snap.bibleState, snap.chapterManifest);
    } catch (e) {
      if (e instanceof ChapterOverwriteConfirmationError) {
        setBusyChapterIdx(null);
        abortRef.current = null;
        const ok = await confirm(
          t("chapConfirmOverwrite", {
            n: e.details.chapterIndex,
            manual: e.details.manualLineIds.length,
            wav: e.details.voicedLineIds.length,
          }),
        );
        if (ok) {
          await handleRegenerateChapter(chapterIndex, true);
        }
        return;
      }
      if (!(e instanceof AnalysisCancelled)) setErrorMsg(err(e));
    } finally {
      setBusyChapterIdx(null);
      abortRef.current = null;
    }
  }

  if (loading || !manifest || !integrity) return null;

  const doneCount = integrity.completedChapters;
  const totalCount = integrity.totalChapters;
  const pct = totalCount > 0 ? Math.min(100, Math.round((doneCount / totalCount) * 100)) : 0;
  const hasIncomplete = manifest.chapters.some((c) => c.status !== "completed");
  const busy = runningAll || busyChapterIdx !== null;

  return (
    <div data-testid="chapters-tab">
      <div className="card panel">
        <div className="row between wrap" style={{ marginBottom: 8 }}>
          <div>
            <h2 style={{ marginBottom: 4 }}>{t("chapTitle")}</h2>
            <p className="muted small" style={{ margin: 0 }}>
              {t("chapSummaryStats", {
                done: doneCount,
                total: totalCount,
                words: integrity.totalWords,
                actual: formatDurationMs(integrity.totalEffectiveDurationSec * 1000),
                target: formatDurationMs(integrity.targetDurationSec * 1000),
              })}
            </p>
          </div>

          <div className="row wrap">
            <span className={integrity.healthy && integrity.issues.length === 0 ? "badge" : "badge warn"}>
              {integrity.issues.length === 0
                ? t("chapIntegrityOk")
                : t("chapIntegrityWarn", { n: integrity.issues.length })}
            </span>
            <button className="btn" onClick={() => setShowBibleMemory((v) => !v)}>
              {showBibleMemory ? t("chapBibleToggleHide") : t("chapBibleToggleShow")}
            </button>
            {runningAll ? (
              <button className="btn" onClick={() => abortRef.current?.abort()}>
                {t("chapStopBtn")}
              </button>
            ) : (
              hasIncomplete && (
                <button className="btn primary" disabled={busy} onClick={() => void handleContinueChapters()}>
                  {t("chapContinueBtn")}
                </button>
              )
            )}
          </div>
        </div>

        <div className="progress-bar" aria-label={t("chapTitle")}>
          <div className="progress-fill" style={{ width: `${pct}%` }} />
        </div>

        {errorMsg && (
          <div className="row between wrap" style={{ marginTop: 8 }}>
            <p className="error" role="alert" style={{ margin: 0 }}>
              {errorMsg}
            </p>
            {needsKey && props.onOpenSettings && (
              <button className="btn primary" onClick={props.onOpenSettings}>
                {t("genOpenSettings")}
              </button>
            )}
          </div>
        )}

        {showBibleMemory && (
          <div className="bible-card" style={{ marginTop: 12 }} data-testid="story-bible-memory">
            <p className="small" style={{ marginTop: 0 }}>
              <strong>{t("longWorldLabel")}:</strong> {manifest.worldMemory.worldDescription}
            </p>
            <p className="small">
              <strong>{t("longConflictLabel")}:</strong> {manifest.worldMemory.centralConflict}
            </p>

            {manifest.worldMemory.occurredEvents.length > 0 && (
              <div>
                <strong className="small">
                  {t("chapBibleEvents", { n: manifest.worldMemory.occurredEvents.length })}
                </strong>
                <ul className="small muted" style={{ marginTop: 4 }}>
                  {manifest.worldMemory.occurredEvents.map((ev, i) => (
                    <li key={i}>{ev}</li>
                  ))}
                </ul>
              </div>
            )}

            {manifest.worldMemory.openPlotThreads.length > 0 && (
              <div>
                <strong className="small">
                  {t("chapBibleOpenThreads", { n: manifest.worldMemory.openPlotThreads.length })}
                </strong>
                <ul className="small muted" style={{ marginTop: 4 }}>
                  {manifest.worldMemory.openPlotThreads.map((th, i) => (
                    <li key={i}>{th}</li>
                  ))}
                </ul>
              </div>
            )}

            {manifest.worldMemory.keyItems.length > 0 && (
              <div>
                <strong className="small">{t("chapBibleItems", { n: manifest.worldMemory.keyItems.length })}</strong>
                <ul className="small muted" style={{ marginTop: 4 }}>
                  {manifest.worldMemory.keyItems.map((it, i) => (
                    <li key={i}>
                      <strong>{it.name}</strong> ({it.holderOrLocation}) — {it.description}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {manifest.worldMemory.timelineLog.length > 0 && (
              <div>
                <strong className="small">{t("chapBibleTimeline")}</strong>
                <ol className="small muted" style={{ marginTop: 4 }}>
                  {manifest.worldMemory.timelineLog.map((entry) => (
                    <li key={entry.chapterIndex}>
                      <strong>{entry.title}:</strong> {entry.summary}
                    </li>
                  ))}
                </ol>
              </div>
            )}
          </div>
        )}
      </div>

      <div style={{ marginTop: 14 }}>
        {manifest.chapters.map((ch) => {
          const stat = audioStats.find((s) => s.chapterIndex === ch.index);
          const roleDesc = CHAPTER_ROLE_DESCRIPTION[ch.role][data.language];
          const isThisBusy = busyChapterIdx === ch.index;
          const badgeCls =
            ch.status === "completed"
              ? "badge"
              : ch.status === "failed"
                ? "badge warn"
                : "badge muted";

          return (
            <div className="card panel" key={ch.index} style={{ marginBottom: 10 }} data-testid={`chapter-card-${ch.index}`}>
              <div className="row between wrap">
                <div className="row wrap">
                  <strong>
                    #{ch.index} · {ch.title}
                  </strong>
                  <span className="badge muted">{roleDesc}</span>
                  <span className={badgeCls}>{t(STATUS_LABEL[isThisBusy ? "generating" : ch.status])}</span>
                </div>

                <div className="row wrap">
                  {ch.status === "completed" && analysis && (
                    <>
                      <button
                        className="btn"
                        disabled={busy}
                        onClick={() => onVoiceChapter(ch.index)}
                      >
                        {t("chapVoiceChapterBtn")}
                      </button>
                      <button
                        className="btn"
                        disabled={busy}
                        onClick={() => void handleRegenerateChapter(ch.index, false)}
                      >
                        {isThisBusy ? t("chapRegenerating") : t("chapRegenerateBtn")}
                      </button>
                    </>
                  )}
                </div>
              </div>

              <p className="small" style={{ margin: "6px 0" }}>
                {ch.summary}
              </p>
              <p className="muted small" style={{ margin: "2px 0" }}>
                <strong>{t("longChapterNewProgress")}:</strong> {ch.newPlotProgress}
              </p>

              {ch.status === "completed" && stat && (
                <p className="muted small" style={{ margin: "6px 0 0" }}>
                  {t("chapCardMeta", {
                    lines: ch.lineIds.length,
                    words: ch.wordCount,
                    sec: stat.effectiveDurationSec,
                    voiced: stat.readyWavCount,
                    totalVoiced: stat.totalVoicedTargets,
                  })}
                </p>
              )}

              {ch.lastError && (
                <p className="error small" style={{ margin: "6px 0 0" }}>
                  {ch.lastError}
                </p>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
