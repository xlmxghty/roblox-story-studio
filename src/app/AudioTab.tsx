import { useCallback, useEffect, useRef, useState } from "react";
import type { Analysis, AnalysisCharacter, AnalysisLine } from "../core/analysis/types";
import {
  inspectLineAudioStatus,
  isVoiceConfigured,
  normalizePiperSpeed,
  resolveVoiceEngine,
  type LineAudioStatus,
} from "../core/audio/cache";
import { createDefaultAudioManifest, resolveVoiceForLine, synthesizeAll, synthesizeLine } from "../core/audio/engine";
import { PIPER_VOICE_CATALOG } from "../core/audio/piperCatalog";
import {
  DEFAULT_PIPER_SPEED,
  DEFAULT_TTS_MODEL,
  DEFAULT_TTS_SAMPLE_RATE,
  PRESET_TTS_VOICES,
  PiperError,
  TtsCancelled,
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

export function AudioTab(props: { dir: string; onOpenSettings?: () => void }) {
  const { repo, platform, t, err } = useApp();
  const { dir } = props;

  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [manifest, setManifest] = useState<AudioManifest | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  const [statuses, setStatuses] = useState<Record<string, LineAudioStatus>>({});

  const [batchBusy, setBatchBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [busyLineId, setBusyLineId] = useState<string | null>(null);
  const [previewCharId, setPreviewCharId] = useState<string | null>(null);
  const [previewUrls, setPreviewUrls] = useState<Record<string, string>>({});
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [piperInstalled, setPiperInstalled] = useState(false);
  const [piperModelIds, setPiperModelIds] = useState<Set<string>>(new Set());

  const abortRef = useRef<AbortController | null>(null);
  const previewUrlsRef = useRef<Record<string, string>>({});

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
    Promise.all([
      repo.loadAnalysis(dir),
      repo.loadAudioManifest(dir),
      platform.secrets.has("gemini_api_key").catch(() => false),
    ])
      .then(async ([an, mf, keyOk]) => {
        if (!alive) return;
        const effectiveManifest: AudioManifest = mf
          ? { ...mf, model: DEFAULT_TTS_MODEL }
          : createDefaultAudioManifest();
        setAnalysis(an);
        setManifest(effectiveManifest);
        setHasKey(keyOk);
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
      abortRef.current?.abort();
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
    const voice = manifest.characterVoices[char.id];
    if (!voice || !isVoiceConfigured(voice)) {
      setErrorMsg(t("audioErrNoVoice"));
      return;
    }
    setErrorMsg(null);
    setStatusMsg(null);
    const engine = resolveVoiceEngine(voice);

    if (engine === "gemini") {
      const keyOk = await platform.secrets.has("gemini_api_key").catch(() => false);
      setHasKey(keyOk);
      if (!keyOk) {
        setErrorMsg(t("audioNoKeyNotice"));
        return;
      }
    }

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
        wavBytes = await platform.tts.synthesize({
          model: DEFAULT_TTS_MODEL,
          text: sampleText,
          voice: voice.voiceName,
          style: voice.stylePrompt.trim() || undefined,
          sampleRate: DEFAULT_TTS_SAMPLE_RATE,
        });
      }
      parseWav(wavBytes);
      const copy = new Uint8Array(wavBytes.byteLength);
      copy.set(wavBytes);
      const nextUrl = URL.createObjectURL(new Blob([copy], { type: "audio/wav" }));
      const prevUrl = previewUrlsRef.current[char.id];
      if (prevUrl) URL.revokeObjectURL(prevUrl);
      previewUrlsRef.current = { ...previewUrlsRef.current, [char.id]: nextUrl };
      setPreviewUrls({ ...previewUrlsRef.current });
    } catch (e) {
      setErrorMsg(err(e));
    } finally {
      setPreviewCharId(null);
    }
  }

  async function runBatch(force: boolean) {
    if (!analysis || !manifest) return;
    setErrorMsg(null);
    setStatusMsg(null);

    const eligibleLines = analysis.lines.filter((l) => l.included && resolveVoiceForLine(l, manifest));
    const needsGeminiKey = eligibleLines.some((l) => resolveVoiceEngine(resolveVoiceForLine(l, manifest)) === "gemini");
    if (needsGeminiKey) {
      const keyOk = await platform.secrets.has("gemini_api_key").catch(() => false);
      setHasKey(keyOk);
      if (!keyOk) {
        setErrorMsg(t("audioNoKeyNotice"));
        return;
      }
    }

    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setBatchBusy(true);
    setProgress({ done: 0, total: eligibleLines.length });

    try {
      const res = await synthesizeAll({
        dir,
        analysis,
        manifest: { ...manifest, model: DEFAULT_TTS_MODEL },
        repo,
        fs: platform.fs,
        transport: platform.tts,
        piper: platform.piper,
        force,
        signal: ctrl.signal,
        onProgress: async (p) => {
          setProgress({ done: p.index, total: p.total });
          setManifest(p.manifest);
          await refreshStatuses(analysis, p.manifest);
        },
      });
      setManifest(res.manifest);
      await refreshStatuses(analysis, res.manifest);
      if (res.synthesizedCount === 0 && res.cachedCount === 0) {
        setStatusMsg(t("audioNoEligibleLines"));
      } else {
        setStatusMsg(t("audioBatchDone", { gen: res.synthesizedCount, cached: res.cachedCount }));
      }
    } catch (e) {
      if (e instanceof TtsCancelled) {
        setStatusMsg(t("audioBatchStopped"));
      } else {
        setErrorMsg(err(e));
      }
      // Reload latest persisted manifest so already synthesized lines stay visible.
      const latest = await repo.loadAudioManifest(dir).catch(() => null);
      if (latest) {
        setManifest(latest);
        await refreshStatuses(analysis, latest);
      }
    } finally {
      setBatchBusy(false);
      setProgress(null);
      abortRef.current = null;
    }
  }

  async function resynthesizeOne(lineId: string) {
    if (!analysis || !manifest) return;
    setErrorMsg(null);
    setStatusMsg(null);

    const line = analysis.lines.find((l) => l.id === lineId);
    const voice = line ? resolveVoiceForLine(line, manifest) : null;
    if (resolveVoiceEngine(voice) === "gemini") {
      const keyOk = await platform.secrets.has("gemini_api_key").catch(() => false);
      setHasKey(keyOk);
      if (!keyOk) {
        setErrorMsg(t("audioNoKeyNotice"));
        return;
      }
    }

    setBusyLineId(lineId);
    try {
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
      });
      setManifest(res.manifest);
      await refreshStatuses(analysis, res.manifest);
    } catch (e) {
      setErrorMsg(err(e));
    } finally {
      setBusyLineId(null);
    }
  }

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
                disabled={!configured || previewCharId === char.id || batchBusy}
                onClick={() => void previewCharacterVoice(char)}
              >
                {previewCharId === char.id ? t("audioPreviewLoading") : t("audioPreviewBtn")}
              </button>
            </div>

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
          <button className="btn primary" disabled={batchBusy || busyLineId !== null} onClick={() => void runBatch(false)}>
            {t("audioSynthesizeMissing")}
          </button>
          <button className="btn" disabled={batchBusy || busyLineId !== null} onClick={() => void runBatch(true)}>
            {t("audioSynthesizeAll")}
          </button>
          {batchBusy && (
            <button className="btn" onClick={() => abortRef.current?.abort()}>
              {t("genStop")}
            </button>
          )}
        </div>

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
            busy={batchBusy}
            lineBusy={busyLineId === line.id}
            onResynthesize={() => void resynthesizeOne(line.id)}
          />
        ))}
      </div>
    </div>
  );
}
