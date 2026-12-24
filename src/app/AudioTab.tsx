import { loadProfiles, VoiceProfiles } from "./VoiceProfiles";
import type { Character } from "../core/types";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Analysis, AnalysisCharacter, AnalysisLine } from "../core/analysis/types";
import {
  inspectLineAudioStatus,
  isVoiceConfigured,
  normalizePiperSpeed,
  resolveVoiceEngine,
  type LineAudioStatus,
} from "../core/audio/cache";
import { createDefaultAudioManifest, resolveVoiceForLine, synthesizeLine } from "../core/audio/engine";
import {
  GlobalGeminiRateLimiter,
  isProjectCheckRunning,
  loadGeminiProjects,
  migrateLegacyGeminiKey,
  projectQuotaGroupKey,
  recordProjectAuthFailure,
  recordProjectQuotaFailure,
  recordProjectRateLimitFailure,
  recordProjectTtsSuccess,
  sanitizeLogText,
  selectAvailableProject,
  TtsBusyError,
} from "../core/audio/geminiProjects";
import { PIPER_VOICE_CATALOG } from "../core/audio/piperCatalog";
import {
  buildFailedLinesRetryQueue,
  classifyTtsError,
  defaultSleep,
  normalizeRecoveredQueue,
  runAudioQueue,
  synthesizeGeminiTtsDirect,
  trackExternalTtsActivity,
  type AudioQueueState,
} from "../core/audio/queue";
import { computeChapterAudioStats } from "../core/chapters/manager";
import type { ChapterManifest } from "../core/chapters/types";
import {
  DEFAULT_PIPER_SPEED,
  DEFAULT_TTS_MODEL,
  DEFAULT_TTS_SAMPLE_RATE,
  PRESET_TTS_VOICES,
  PiperError,
  TtsCancelled,
  TtsError,
  type AudioManifest,
  type LineAudioEntry,
  type PiperInstallStatus,
  type SpeakingPace,
  type TtsEngine,
  type VoiceProfile,
} from "../core/audio/types";
import { parseWav } from "../core/audio/wav";
import { join } from "../core/fs";
import type { Key } from "../i18n";
import { AudioQueuePanel } from "./AudioQueuePanel";
import { useApp } from "./context";
import { PiperModelsPanel, piperModelLabel } from "./PiperModelsPanel";

const STATUS_KEY: Record<LineAudioStatus, Key> = {
  ready: "audioStatusReady",
  missing: "audioStatusMissing",
  stale: "audioStatusStale",
  excluded: "audioStatusExcluded",
  no_speaker: "audioStatusNoSpeaker",
  no_voice: "audioStatusNoVoice",
};

/** Loads a WAV file from the project folder into an object URL and always revokes it on change or unmount. */
function useProjectAudio(dir: string, relPath?: string, revision?: string): string | null {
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
  }, [repo, dir, relPath, revision]);

  return url;
}

function AudioLineCard(props: {
  dir: string;
  line: AnalysisLine;
  character: AnalysisCharacter | null;
  voice: VoiceProfile | null;
  status: LineAudioStatus;
  entry?: LineAudioEntry;
  busy: boolean;
  lineBusy: boolean;
  onResynthesize: () => void;
}) {
  const { t } = useApp();
  const { dir, line, character, voice, status, entry, busy, lineBusy, onResynthesize } = props;
  const hasFile = Boolean(entry && (status === "ready" || status === "stale"));
  const audioUrl = useProjectAudio(dir, hasFile ? entry?.file : undefined, entry?.createdAt);
  const canSynthesize = line.included && Boolean(line.speakerId) && Boolean(voice);

  const badgeClass =
    status === "ready"
      ? "badge"
      : status === "stale" || status === "no_speaker" || status === "no_voice"
        ? "badge warn"
        : "badge muted";

  const engine = resolveVoiceEngine(voice);
  const voiceBadge = voice
    ? engine === "piper"
      ? `${t("audioEnginePiper")} · ${piperModelLabel(voice.piperModelId ?? "", t)}`
      : voice.voiceName
    : null;

  return (
    <div className={line.included ? "line" : "line muted-line"} data-testid="audio-line">
      <div className="row between wrap">
        <div className="row wrap">
          <strong>{character ? character.name : t("audioStatusNoSpeaker")}</strong>
          {voiceBadge && <span className="badge muted">{voiceBadge}</span>}
          {line.intonation.trim() && <span className="muted small">({line.intonation.trim()})</span>}
          <span className={badgeClass}>{t(STATUS_KEY[status])}</span>
          {entry && hasFile && <span className="muted small">{t("audioDuration", { sec: entry.durationSec })}</span>}
        </div>
        <button className="btn" disabled={!canSynthesize || busy || lineBusy} onClick={onResynthesize}>
          {lineBusy ? t("audioSynthesizingLine") : t("audioResynthesize")}
        </button>
      </div>

      <p style={{ margin: 0 }}>{line.text}</p>

      {audioUrl && (
        <audio controls src={audioUrl} aria-label={`${character?.name ?? ""}: ${line.text}`} style={{ width: "100%" }} />
      )}
    </div>
  );
}

export function AudioTab(props: {
  dir: string;
  voiceChapterRequest?: number | null;
  onVoiceChapterHandled?: () => void;
  onOpenSettings?: () => void;
  avatars?: Character[];
  onProgressChange?: (value: { done: number; total: number } | null) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const { repo, platform, t, err } = useApp();
  const { dir } = props;

  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [profiles, setProfiles] = useState(() => loadProfiles(platform.settings));
  const [manifest, setManifest] = useState<AudioManifest | null>(null);
  const [chapterManifest, setChapterManifest] = useState<ChapterManifest | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  const [statuses, setStatuses] = useState<Record<string, LineAudioStatus>>({});

  const [batchBusy, setBatchBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const { onProgressChange } = props;
  useEffect(() => { onProgressChange?.(progress); }, [progress, onProgressChange]);
  const [queueState, setQueueState] = useState<AudioQueueState | null>(null);
  const [busyLineId, setBusyLineId] = useState<string | null>(null);
  const [previewCharId, setPreviewCharId] = useState<string | null>(null);
  const [previewUrls, setPreviewUrls] = useState<Record<string, string>>({});
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [piperInstalled, setPiperInstalled] = useState(false);
  const [piperModelIds, setPiperModelIds] = useState<Set<string>>(new Set());

  const abortRef = useRef<AbortController | null>(null);
  const lineAbortRef = useRef<AbortController | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const pausedRef = useRef(false);
  const stoppedRef = useRef(false);
  const previewUrlsRef = useRef<Record<string, string>>({});
  const onBusyChangeRef = useRef(props.onBusyChange);
  onBusyChangeRef.current = props.onBusyChange;

  const setBatchBusyState = useCallback((busy: boolean) => {
    setBatchBusy(busy);
    onBusyChangeRef.current?.(busy);
  }, []);

  const handlePiperStateChange = useCallback((st: PiperInstallStatus, ids: string[]) => {
    setPiperInstalled(st.installed);
    setPiperModelIds(new Set(ids));
  }, []);

  const refreshStatuses = useCallback(
    async (an: Analysis, mf: AudioManifest) => {
      const next: Record<string, LineAudioStatus> = {};
      for (const line of an.lines) {
        const res = await inspectLineAudioStatus({
          line,
          language: an.language,
          manifest: mf,
          fileExists: (rel) => platform.fs.exists(join(dir, rel)),
        });
        next[line.id] = res.status;
      }
      setStatuses(next);
    },
    [dir, platform.fs],
  );

  useEffect(() => {
    let alive = true;
    mountedRef.current = true;
    Promise.all([
      repo.loadAnalysis(dir),
      repo.loadAudioManifest(dir),
      repo.loadAudioQueue(dir).catch(() => null),
      repo.loadChapterManifest(dir).catch(() => null),
      migrateLegacyGeminiKey(platform.secrets, platform.settings).catch(() => []),
    ])
      .then(async ([an, mf, savedQueue, chapMf, projects]) => {
        if (!alive) return;
        const effectiveManifest: AudioManifest = mf
          ? { ...mf, model: DEFAULT_TTS_MODEL }
          : createDefaultAudioManifest();
        setAnalysis(an);
        setManifest(effectiveManifest);
        setChapterManifest(chapMf);
        setHasKey(projects.some((p) => p.enabled));
        const hasFailedLines = savedQueue ? Object.keys(savedQueue.failedLines).length > 0 : false;
        if (savedQueue && savedQueue.lineIds.length > 0 && (savedQueue.status !== "completed" || hasFailedLines)) {
          const recovered = normalizeRecoveredQueue(savedQueue, new Date().toISOString());
          if (recovered.status !== savedQueue.status) {
            void repo.saveAudioQueue(dir, recovered).catch(() => undefined);
          }
          setQueueState(recovered);
        } else {
          setQueueState(null);
        }
        setLoaded(true);
        if (an) await refreshStatuses(an, effectiveManifest);
      })
      .catch((e) => {
        if (!alive) return;
        setErrorMsg(err(e));
        setLoaded(true);
      });

    return () => {
      alive = false;
      mountedRef.current = false;
      abortRef.current?.abort();
      lineAbortRef.current?.abort();
      previewAbortRef.current?.abort();
      onBusyChangeRef.current?.(false);
      for (const url of Object.values(previewUrlsRef.current)) {
        URL.revokeObjectURL(url);
      }
      previewUrlsRef.current = {};
    };
  }, [repo, platform, dir, err, refreshStatuses]);

  async function updateCharacterVoice(charId: string, patch: Partial<VoiceProfile>) {
    if (!manifest || !analysis) return;
    setErrorMsg(null);
    const nextVoices = { ...manifest.characterVoices };
    const prev: VoiceProfile = nextVoices[charId] ?? {
      engine: "gemini",
      voiceName: "",
      stylePrompt: "",
      pace: "normal",
      piperModelId: "",
      piperSpeed: DEFAULT_PIPER_SPEED,
    };
    const merged: VoiceProfile = { ...prev, ...patch };
    nextVoices[charId] = merged;
    const preview = previewUrlsRef.current[charId];
    if (preview) {
      URL.revokeObjectURL(preview);
      delete previewUrlsRef.current[charId];
      setPreviewUrls({ ...previewUrlsRef.current });
    }

    const next: AudioManifest = {
      ...manifest,
      model: DEFAULT_TTS_MODEL,
      characterVoices: nextVoices,
      updatedAt: new Date().toISOString(),
    };
    setManifest(next);
    try {
      await repo.saveAudioManifest(dir, next);
      await refreshStatuses(analysis, next);
    } catch (e) {
      setErrorMsg(err(e));
    }
  }

  async function previewCharacterVoice(char: AnalysisCharacter) {
    if (!manifest) return;
    if (batchBusy || busyLineId !== null || previewCharId !== null) return;
    const voice = manifest.characterVoices[char.id];
    if (!voice || !isVoiceConfigured(voice)) {
      setErrorMsg(t("audioErrNoVoice"));
      return;
    }
    setErrorMsg(null);
    setStatusMsg(null);
    const engine = resolveVoiceEngine(voice);

    if (engine === "gemini") {
      if (isProjectCheckRunning()) {
        setErrorMsg(t("geminiProjectsCheckBusyNotice"));
        return;
      }
      const projects = await migrateLegacyGeminiKey(platform.secrets, platform.settings).catch(() => []);
      const hasAnyEnabled = projects.some((p) => p.enabled);
      setHasKey(hasAnyEnabled);
      if (!hasAnyEnabled) {
        setErrorMsg(t("audioNoKeyNotice"));
        return;
      }
    }

    previewAbortRef.current?.abort();
    const previewCtrl = new AbortController();
    previewAbortRef.current = previewCtrl;
    setPreviewCharId(char.id);
    try {
      const sampleText = t("audioPreviewSample", { name: char.name });
      let wavBytes: Uint8Array;
      if (engine === "piper") {
        if (!platform.piper) {
          throw new PiperError("not_installed", "Local Piper engine is not installed.");
        }
        wavBytes = await platform.piper.synthesize({
          modelId: voice.piperModelId!.trim(),
          text: sampleText,
          speed: normalizePiperSpeed(voice.piperSpeed),
        });
      } else {
        const res = await synthesizeGeminiTtsDirect({
          settings: platform.settings,
          secrets: platform.secrets,
          transport: platform.tts,
          model: DEFAULT_TTS_MODEL,
          text: sampleText,
          voice: voice.voiceName,
          style: voice.stylePrompt.trim() || undefined,
          sampleRate: DEFAULT_TTS_SAMPLE_RATE,
          signal: previewCtrl.signal,
          sleep: platform.sleep,
        });
        wavBytes = res.wavBytes;
      }
      if (!mountedRef.current || previewAbortRef.current !== previewCtrl || previewCtrl.signal.aborted) return;
      parseWav(wavBytes);
      const copy = new Uint8Array(wavBytes.byteLength);
      copy.set(wavBytes);
      const nextUrl = URL.createObjectURL(new Blob([copy], { type: "audio/wav" }));
      const prevUrl = previewUrlsRef.current[char.id];
      if (prevUrl) URL.revokeObjectURL(prevUrl);
      previewUrlsRef.current = { ...previewUrlsRef.current, [char.id]: nextUrl };
      setPreviewUrls({ ...previewUrlsRef.current });
    } catch (e) {
      if (mountedRef.current && previewAbortRef.current === previewCtrl && !(e instanceof TtsCancelled)) {
        setErrorMsg(err(e));
      }
    } finally {
      if (previewAbortRef.current === previewCtrl) {
        previewAbortRef.current = null;
        if (mountedRef.current) {
          setPreviewCharId(null);
        }
      }
    }
  }

  async function runBatch(
    force: boolean,
    resumeState?: AudioQueueState,
    scopeLineIds?: ReadonlySet<string>,
    chapterIndex?: number,
  ) {
    if (!analysis || !manifest) return;
    if (batchBusy || busyLineId !== null || previewCharId !== null) return;
    if (isProjectCheckRunning()) {
      setErrorMsg(t("geminiProjectsCheckBusyNotice"));
      return;
    }
    setErrorMsg(null);
    setStatusMsg(null);

    const eligibleLines = analysis.lines.filter(
      (l) => (!scopeLineIds || scopeLineIds.has(l.id)) && l.included && resolveVoiceForLine(l, manifest),
    );
    const needsGeminiKey = eligibleLines.some((l) => resolveVoiceEngine(resolveVoiceForLine(l, manifest)) === "gemini");
    if (needsGeminiKey) {
      const projects = await migrateLegacyGeminiKey(platform.secrets, platform.settings).catch(() => []);
      const keyOk = projects.some((p) => p.enabled);
      setHasKey(keyOk);
      if (!keyOk) {
        setErrorMsg(t("audioNoKeyNotice"));
        return;
      }
    }

    const ctrl = new AbortController();
    abortRef.current = ctrl;
    pausedRef.current = false;
    stoppedRef.current = false;
    setBatchBusyState(true);
    const startManifest: AudioManifest = { ...manifest, model: DEFAULT_TTS_MODEL };
    let lastRefreshedManifest: AudioManifest = startManifest;
    setProgress({
      done: resumeState ? resumeState.completedLineIds.length : 0,
      total: resumeState ? resumeState.lineIds.length : eligibleLines.length,
    });

    try {
      const res = await runAudioQueue({
        dir,
        analysis,
        manifest: startManifest,
        repo,
        fs: platform.fs,
        settings: platform.settings,
        secrets: platform.secrets,
        transport: platform.tts,
        piper: platform.piper,
        resumeState,
        mode: force ? "all" : "missing_or_stale",
        scopeLineIds,
        chapterIndex,
        sleep: platform.sleep,
        control: {
          isPaused: () => pausedRef.current,
          isStopped: () => stoppedRef.current,
          signal: ctrl.signal,
        },
        onUpdate: async (st, mf) => {
          if (!mountedRef.current || abortRef.current !== ctrl) return;
          if (mf !== lastRefreshedManifest) {
            lastRefreshedManifest = mf;
            setManifest(mf);
            await refreshStatuses(analysis, mf);
            if (!mountedRef.current || abortRef.current !== ctrl) return;
          }
          // Only paint live running progress inside `onUpdate`; terminal states ("paused", "stopped",
          // "completed") are committed atomically alongside `setBatchBusy(false)` after `runAudioQueue`
          // returns so the UI never renders a paused/error queue while `running` (`batchBusy`) is still true.
          if (st.status === "running") {
            setQueueState(st);
            setProgress({ done: st.completedLineIds.length, total: st.lineIds.length });
          }
        },
      });
      if (!mountedRef.current || abortRef.current !== ctrl) return;
      if (res.manifest !== lastRefreshedManifest) {
        lastRefreshedManifest = res.manifest;
        await refreshStatuses(analysis, res.manifest);
        if (!mountedRef.current || abortRef.current !== ctrl) return;
      }
      // Commit terminal queue state and release `batchBusy` in the same React render batch.
      abortRef.current = null;
      setBatchBusyState(false);
      setProgress(null);
      setManifest(res.manifest);
      setQueueState(res.state);
      if (res.state.status === "stopped") {
        setStatusMsg(t("audioBatchStopped"));
      } else if (res.state.status === "completed") {
        if (eligibleLines.length === 0) {
          setStatusMsg(t("audioNoEligibleLines"));
        } else {
          const gen = res.state.completedLineIds.length;
          const cached = Math.max(0, eligibleLines.length - res.state.lineIds.length);
          setStatusMsg(t("audioBatchDone", { gen, cached }));
        }
      }
    } catch (e) {
      if (!mountedRef.current || abortRef.current !== ctrl) return;
      const latest = await repo.loadAudioManifest(dir).catch(() => null);
      if (latest && mountedRef.current && abortRef.current === ctrl) {
        setManifest(latest);
        await refreshStatuses(analysis, latest);
      }
      if (!mountedRef.current || abortRef.current !== ctrl) return;
      abortRef.current = null;
      setBatchBusyState(false);
      setProgress(null);
      if (!(e instanceof TtsCancelled)) {
        setErrorMsg(e instanceof TtsBusyError ? t("geminiProjectsCheckBusyNotice") : err(e));
      }
    } finally {
      if (abortRef.current === ctrl) {
        abortRef.current = null;
        if (mountedRef.current) {
          setBatchBusyState(false);
          setProgress(null);
        } else {
          onBusyChangeRef.current?.(false);
        }
      }
    }
  }

  function pauseQueue() {
    pausedRef.current = true;
    abortRef.current?.abort();
  }

  function stopQueue() {
    stoppedRef.current = true;
    abortRef.current?.abort();
    if (!batchBusy && queueState && queueState.status === "paused") {
      const next: AudioQueueState = {
        ...queueState,
        status: "stopped",
        currentRequestState: "idle",
        updatedAt: new Date().toISOString(),
      };
      setQueueState(next);
      void repo.saveAudioQueue(dir, next);
      setStatusMsg(t("audioBatchStopped"));
    }
  }

  async function resynthesizeOne(lineId: string) {
    if (!analysis || !manifest) return;
    if (batchBusy || busyLineId !== null || previewCharId !== null) return;
    setErrorMsg(null);
    setStatusMsg(null);

    const line = analysis.lines.find((l) => l.id === lineId);
    const voice = line ? resolveVoiceForLine(line, manifest) : null;
    const isGemini = resolveVoiceEngine(voice) === "gemini";

    if (isGemini) {
      if (isProjectCheckRunning()) {
        setErrorMsg(t("geminiProjectsCheckBusyNotice"));
        return;
      }
      const projects = await migrateLegacyGeminiKey(platform.secrets, platform.settings).catch(() => []);
      const keyOk = projects.some((p) => p.enabled);
      setHasKey(keyOk);
      if (!keyOk) {
        setErrorMsg(t("audioNoKeyNotice"));
        return;
      }
    }

    const lineCtrl = new AbortController();
    lineAbortRef.current = lineCtrl;
    setBusyLineId(lineId);
    const untrackTts = trackExternalTtsActivity();
    try {
      let updatedManifest: AudioManifest | null = null;
      if (!isGemini) {
        const res = await synthesizeLine({
          dir,
          analysis,
          lineId,
          manifest: { ...manifest, model: DEFAULT_TTS_MODEL },
          repo,
          fs: platform.fs,
          transport: platform.tts,
          piper: platform.piper,
          force: true,
          signal: lineCtrl.signal,
        });
        updatedManifest = res.manifest;
      } else {
        const rateLimiter = new GlobalGeminiRateLimiter(platform.settings);
        rateLimiter.clearTransientCooldown(Date.now());
        const sleepFn = platform.sleep ?? defaultSleep;
        const triedProjectIds = new Set<string>();
        const triedGroups = new Set<string>();

        while (!updatedManifest) {
          const now = Date.now();
          const projects = loadGeminiProjects(platform.settings);
          const selected = selectAvailableProject(projects, now, {
            excludeIds: triedProjectIds,
            excludeGroupKeys: triedGroups,
          });
          if (!selected) {
            const enabledProjects = projects.filter((p) => p.enabled && p.status !== "disabled");
            if (enabledProjects.length === 0) {
              throw new TtsError("no_key", "No available Gemini API project configured", undefined, undefined, "project_auth");
            }
            const allAuthFailed = triedGroups.size === 0 && enabledProjects.every((p) => triedProjectIds.has(p.id));
            if (allAuthFailed) {
              throw new TtsError("auth", "All configured Gemini API project keys failed authentication", 401, undefined, "project_auth");
            }
            throw new TtsError("quota", "All configured Gemini API projects exhausted quota on this attempt", 429, undefined, "project_quota");
          }

          const nextAllowedMs = rateLimiter.getNextAllowedAtMs(Date.now());
          if (nextAllowedMs > Date.now()) {
            await sleepFn(nextAllowedMs - Date.now(), lineCtrl.signal);
          }
          rateLimiter.recordRequest(Date.now());

          try {
            const res = await synthesizeLine({
              dir,
              analysis,
              lineId,
              manifest: { ...manifest, model: DEFAULT_TTS_MODEL },
              repo,
              fs: platform.fs,
              transport: platform.tts,
              secretName: selected.secretName,
              piper: platform.piper,
              force: true,
              signal: lineCtrl.signal,
            });
            recordProjectTtsSuccess(platform.settings, selected.id, Date.now());
            updatedManifest = res.manifest;
          } catch (e) {
            if (e instanceof TtsCancelled || lineCtrl.signal.aborted) throw e;
            const { ttsErr, scope } = classifyTtsError(e);
            const safeMsg = sanitizeLogText(ttsErr.message);

            if (scope === "project_auth") {
              recordProjectAuthFailure(platform.settings, selected.id, Date.now(), safeMsg);
              triedProjectIds.add(selected.id);
              continue;
            }
            if (scope === "project_quota") {
              recordProjectQuotaFailure(platform.settings, selected.id, Date.now(), safeMsg, ttsErr.retryAfterSec);
              triedGroups.add(projectQuotaGroupKey(selected));
              continue;
            }
            if (scope === "rate_limit") {
              const selectedGroup = projectQuotaGroupKey(selected);
              const nextExcludedGroups = new Set(triedGroups);
              nextExcludedGroups.add(selectedGroup);
              const alt = selectAvailableProject(loadGeminiProjects(platform.settings), Date.now(), {
                excludeIds: triedProjectIds,
                excludeGroupKeys: nextExcludedGroups,
              });
              recordProjectRateLimitFailure(platform.settings, selected.id, Date.now(), safeMsg, ttsErr.retryAfterSec);
              if (alt) {
                triedGroups.add(selectedGroup);
                continue;
              }
            }
            throw e;
          }
        }
      }

      if (mountedRef.current && lineAbortRef.current === lineCtrl && updatedManifest) {
        setManifest(updatedManifest);
        await refreshStatuses(analysis, updatedManifest);
        if (queueState && queueState.failedLines[lineId]) {
          const nextFailed = { ...queueState.failedLines };
          delete nextFailed[lineId];
          const nextQueue: AudioQueueState = {
            ...queueState,
            failedLines: nextFailed,
            updatedAt: new Date().toISOString(),
          };
          setQueueState(nextQueue);
          void repo.saveAudioQueue(dir, nextQueue).catch(() => undefined);
        }
      }
    } catch (e) {
      if (mountedRef.current && lineAbortRef.current === lineCtrl && !(e instanceof TtsCancelled)) {
        setErrorMsg(err(e));
      }
    } finally {
      untrackTts();
      if (lineAbortRef.current === lineCtrl) {
        lineAbortRef.current = null;
        if (mountedRef.current) {
          setBusyLineId(null);
        }
      }
    }
  }

  useEffect(() => {
    if (!loaded || !props.voiceChapterRequest || !chapterManifest || batchBusy) return;
    const ch = chapterManifest.chapters.find((c) => c.index === props.voiceChapterRequest);
    props.onVoiceChapterHandled?.();
    if (ch && ch.lineIds.length > 0) {
      void runBatch(false, undefined, new Set(ch.lineIds), ch.index);
    }
  }, [loaded, props.voiceChapterRequest, chapterManifest, batchBusy]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!loaded) return <p className="muted">{t("loadingProjects")}</p>;
  if (!analysis || !manifest) {
    return (
      <div className="card panel">
        <p className="muted">{t("audioNoAnalysis")}</p>
      </div>
    );
  }

  const charById = new Map(analysis.characters.map((c) => [c.id, c]));
  const statusValues = Object.values(statuses);
  const readyCount = statusValues.filter((s) => s === "ready").length;
  const staleCount = statusValues.filter((s) => s === "stale").length;
  const missingCount = statusValues.filter((s) => s === "missing").length;
  const remainingCount = staleCount + missingCount;
  const pct = progress && progress.total > 0 ? Math.min(100, Math.round((progress.done / progress.total) * 100)) : 0;
  const chapterAudioStats = chapterManifest
    ? computeChapterAudioStats(chapterManifest, analysis, manifest, undefined, statuses)
    : [];
  const failedCount = queueState ? Object.keys(queueState.failedLines).length : 0;
  const anyTtsOpBusy = batchBusy || busyLineId !== null || previewCharId !== null;

  return (
    <div>
      {hasKey === false && (
        <div className="notice resume-banner" role="alert">
          <span>{t("audioNoKeyNotice")}</span>
          {props.onOpenSettings && (
            <button className="btn primary" onClick={props.onOpenSettings}>
              {t("genOpenSettings")}
            </button>
          )}
        </div>
      )}

      <p className="muted small">{t("audioModelNotice", { model: DEFAULT_TTS_MODEL })}</p>

      <PiperModelsPanel disabled={batchBusy || busyLineId !== null} onStateChange={handlePiperStateChange} />

      <h2 className="h2">{t("audioCharactersTitle")}</h2>
      {analysis.characters.map((char) => {
        const voice = manifest.characterVoices[char.id];
        const engine: TtsEngine = resolveVoiceEngine(voice);
        const configured = isVoiceConfigured(voice);
        const previewUrl = previewUrls[char.id];
        const selectedPiperId = voice?.piperModelId ?? "";
        const piperSpeed = normalizePiperSpeed(voice?.piperSpeed);
        const activeBadge = configured
          ? engine === "piper"
            ? `${t("audioEnginePiper")} · ${piperModelLabel(selectedPiperId, t)}`
            : voice!.voiceName
          : null;

        return (
          <div className="bible-card" key={char.id} data-testid={`voice-char-${char.id}`}>
            <div className="row between wrap">
              <div className="row wrap">
                <strong>{char.name}</strong>
                {activeBadge && <span className="badge">{activeBadge}</span>}
              </div>
              <button
                className="btn"
                disabled={!configured || anyTtsOpBusy}
                onClick={() => void previewCharacterVoice(char)}
              >
                {previewCharId === char.id ? t("audioPreviewLoading") : t("audioPreviewBtn")}
              </button>
            </div>

            <VoiceProfiles rows={profiles} setRows={setProfiles} name={char.name} voice={voice} busy={anyTtsOpBusy}
              image={props.avatars?.find(a => a.id === char.imageCharacterId)?.image.sha256}
              apply={v => updateCharacterVoice(char.id, v)} />
            <div className="row wrap">
              <label className="inline">
                <span>{t("audioEngineLabel")}</span>
                <select
                  aria-label={`${t("audioEngineLabel")}: ${char.name}`}
                  value={engine}
                  onChange={(e) => void updateCharacterVoice(char.id, { engine: e.target.value as TtsEngine })}
                >
                  <option value="gemini">{t("audioEngineGemini")}</option>
                  <option value="piper">{t("audioEnginePiper")}</option>
                </select>
              </label>

              {engine === "gemini" ? (
                <>
                  <label className="inline">
                    <span>{t("audioVoiceLabel")}</span>
                    <select
                      aria-label={`${t("audioVoiceLabel")}: ${char.name}`}
                      value={voice?.voiceName ?? ""}
                      onChange={(e) => void updateCharacterVoice(char.id, { engine: "gemini", voiceName: e.target.value })}
                    >
                      <option value="">{t("audioVoiceUnassigned")}</option>
                      {PRESET_TTS_VOICES.map((v) => (
                        <option key={v} value={v}>
                          {v}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="inline">
                    <span>{t("audioPaceLabel")}</span>
                    <select
                      aria-label={`${t("audioPaceLabel")}: ${char.name}`}
                      value={voice?.pace ?? "normal"}
                      disabled={!voice?.voiceName.trim()}
                      onChange={(e) => void updateCharacterVoice(char.id, { pace: e.target.value as SpeakingPace })}
                    >
                      <option value="slow">{t("audioPaceSlow")}</option>
                      <option value="normal">{t("audioPaceNormal")}</option>
                      <option value="fast">{t("audioPaceFast")}</option>
                    </select>
                  </label>

                  <label className="inline" style={{ flex: 1 }}>
                    <span>{t("audioStyleLabel")}</span>
                    <input
                      value={voice?.stylePrompt ?? ""}
                      disabled={!voice?.voiceName.trim()}
                      aria-label={`${t("audioStyleLabel")}: ${char.name}`}
                      placeholder={t("audioStylePlaceholder")}
                      onChange={(e) => void updateCharacterVoice(char.id, { stylePrompt: e.target.value })}
                    />
                  </label>
                </>
              ) : (
                <>
                  <label className="inline">
                    <span>{t("piperVoiceSelectLabel")}</span>
                    <select
                      aria-label={`${t("piperVoiceSelectLabel")}: ${char.name}`}
                      value={selectedPiperId}
                      onChange={(e) => void updateCharacterVoice(char.id, { engine: "piper", piperModelId: e.target.value })}
                    >
                      <option value="">{t("audioVoiceUnassigned")}</option>
                      {PIPER_VOICE_CATALOG.map((m) => {
                        const label = piperModelLabel(m.id, t);
                        const ready = piperModelIds.has(m.id);
                        return (
                          <option key={m.id} value={m.id}>
                            {ready ? label : `${label} (${t("piperModelNotInstalled")})`}
                          </option>
                        );
                      })}
                    </select>
                  </label>

                  <label className="inline">
                    <span>{t("piperSpeedLabel")}</span>
                    <input
                      type="range"
                      min={0.5}
                      max={2.0}
                      step={0.1}
                      style={{ width: 110 }}
                      aria-label={`${t("piperSpeedLabel")}: ${char.name}`}
                      value={piperSpeed}
                      onChange={(e) =>
                        void updateCharacterVoice(char.id, {
                          engine: "piper",
                          piperSpeed: normalizePiperSpeed(Number(e.target.value)),
                        })
                      }
                    />
                    <span className="muted small">{piperSpeed.toFixed(1)}×</span>
                  </label>
                </>
              )}
            </div>

            {engine === "piper" && !piperInstalled && (
              <small className="muted">{t("piperSetupHint")}</small>
            )}
            {engine === "piper" && piperInstalled && selectedPiperId && !piperModelIds.has(selectedPiperId) && (
              <small className="muted">{t("piperModelNotDownloadedHint")}</small>
            )}

            {previewUrl && (
              <audio controls src={previewUrl} aria-label={`${t("audioPreviewBtn")}: ${char.name}`} style={{ width: "100%" }} />
            )}
          </div>
        );
      })}

      <div className="card panel" style={{ marginTop: 16 }}>
        <h2 className="h2" style={{ marginTop: 0 }}>{t("audioBatchTitle")}</h2>
        <p className="muted small" role="status">
          {t("audioSummary", { ready: readyCount, remaining: remainingCount, stale: staleCount })}
        </p>

        <div className="row wrap" style={{ marginTop: 8 }}>
          <button className="btn primary" disabled={anyTtsOpBusy} onClick={() => void runBatch(false)}>
            {t("audioSynthesizeMissing")}
          </button>
          <button className="btn" disabled={anyTtsOpBusy} onClick={() => void runBatch(true)}>
            {t("audioSynthesizeAll")}
          </button>
          {!batchBusy && queueState && failedCount > 0 && (
            <button
              className="btn"
              disabled={anyTtsOpBusy}
              onClick={() => void runBatch(false, buildFailedLinesRetryQueue(queueState))}
            >
              {t("audioRetryFailedBtn", { n: failedCount })}
            </button>
          )}
          {batchBusy && (!queueState || queueState.lineIds.length === 0) && (
            <button className="btn" onClick={stopQueue}>
              {t("genStop")}
            </button>
          )}
        </div>

        {chapterManifest && chapterAudioStats.length > 0 && (
          <div style={{ marginTop: 12 }} data-testid="audio-chapters-progress">
            <strong className="small">{t("audioChaptersTitle")}</strong>
            {chapterManifest.chapters.map((ch) => {
              const st = chapterAudioStats.find((s) => s.chapterIndex === ch.index);
              if (!st || ch.lineIds.length === 0) return null;
              return (
                <div
                  className="row between wrap"
                  key={ch.index}
                  style={{ marginTop: 6 }}
                  data-testid={`audio-chapter-row-${ch.index}`}
                >
                  <span className="small">
                    {t("audioChapterRow", {
                      n: ch.index,
                      title: ch.title,
                      ready: st.readyWavCount,
                      total: st.totalVoicedTargets,
                      sec: st.effectiveDurationSec,
                    })}
                  </span>
                  <button
                    className="btn"
                    disabled={anyTtsOpBusy || st.isFullyVoiced}
                    onClick={() => void runBatch(false, undefined, new Set(ch.lineIds), ch.index)}
                  >
                    {t("chapVoiceChapterBtn")}
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {batchBusy && progress && (
          <div style={{ marginTop: 8 }}>
            <p className="small" role="status">
              {t("audioProgress", { done: progress.done, total: progress.total })}
            </p>
            <div className="progress-bar">
              <div className="progress-fill" style={{ width: `${pct}%` }} />
            </div>
          </div>
        )}

        {queueState && queueState.lineIds.length > 0 && (
          <AudioQueuePanel
            queue={queueState}
            running={batchBusy}
            onPause={pauseQueue}
            onResume={() => void runBatch(queueState.mode === "all", queueState)}
            onStop={stopQueue}
          />
        )}

        {statusMsg && !batchBusy && (
          <p className="small" role="status" style={{ marginTop: 8 }}>
            {statusMsg}
          </p>
        )}
        {errorMsg && (
          <p className="error" role="alert" style={{ marginTop: 8 }}>
            {errorMsg}
          </p>
        )}
      </div>

      <h2 className="h2">{t("audioLinesTitle")} ({analysis.lines.length})</h2>
      <div className="lines">
        {analysis.lines.map((line) => (
          <AudioLineCard
            key={line.id}
            dir={dir}
            line={line}
            character={line.speakerId ? charById.get(line.speakerId) ?? null : null}
            voice={resolveVoiceForLine(line, manifest)}
            status={statuses[line.id] ?? "missing"}
            entry={manifest.lines[line.id]}
            busy={anyTtsOpBusy}
            lineBusy={busyLineId === line.id}
            onResynthesize={() => void resynthesizeOne(line.id)}
          />
        ))}
      </div>
    </div>
  );
}
