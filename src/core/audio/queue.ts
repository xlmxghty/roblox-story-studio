import type { AppSettings, Secrets } from "../../platform/types";
import type { Analysis } from "../analysis/types";
import { join, type FileSystem } from "../fs";
import type { ProjectRepository } from "../repository";
import { computeTtsCacheKey, isLineAudioFresh, resolveVoiceEngine } from "./cache";
import { raceWithAbort, resolveVoiceForLine, synthesizeLine } from "./engine";
import {
  earliestCooldownEndMs,
  GlobalGeminiRateLimiter,
  MAX_GLOBAL_COOLDOWN_SEC,
  migrateLegacyGeminiKey,
  projectQuotaGroupKey,
  putProjectOnCooldown,
  putProjectOnRateLimitCooldown,
  recordProjectTtsSuccess,
  releaseExpiredCooldowns,
  sanitizeLogText,
  selectAvailableProject,
  updateGeminiProject,
  type GeminiApiProject,
} from "./geminiProjects";
import {
  DEFAULT_TTS_MODEL,
  DEFAULT_TTS_SAMPLE_RATE,
  PiperError,
  TtsCancelled,
  TtsError,
  TtsSpeakerMissingError,
  TtsValidationError,
  type AudioManifest,
  type PiperTransport,
  type TtsErrorScope,
  type TtsTransport,
} from "./types";

export type AudioQueueMode = "all" | "missing_or_stale";
export type AudioQueueStatus = "idle" | "running" | "paused" | "stopped" | "completed";
export type AudioQueueRequestState = "idle" | "waiting_rate_limit" | "synthesizing" | "retrying";

export type AudioQueuePauseCode =
  | "user_paused"
  | "interrupted"
  | "no_projects"
  | "all_projects_cooldown"
  | "account_or_model_limit"
  | "rate_limit"
  | "auth_failed"
  | "transient_exhausted"
  | "piper_error"
  | "error";

export type TtsQueueDiagnosticType =
  | "queue_started"
  | "line_started"
  | "project_selected"
  | "request_error"
  | "project_switched"
  | "line_retry"
  | "wav_saved"
  | "queue_finished";

/**
 * Secret-safe diagnostic record describing every lifecycle step of the TTS queue.
 * Never contains API keys, Keychain values, or tokens.
 */
export interface TtsQueueDiagnosticEvent {
  timestamp: string;
  queueId: string;
  type: TtsQueueDiagnosticType;
  message: string;
  lineId?: string;
  engine?: "gemini" | "piper";
  projectId?: string;
  projectName?: string;
  nextProjectId?: string;
  nextProjectName?: string;
  errorCode?: string;
  errorScope?: TtsErrorScope;
  httpStatus?: number;
  cooldownSec?: number;
  attempt?: number;
  file?: string;
  durationSec?: number;
  queueStatus?: AudioQueueStatus;
  pauseCode?: AudioQueuePauseCode;
}

const MAX_DIAGNOSTIC_EVENTS = 250;
const recentDiagnostics: TtsQueueDiagnosticEvent[] = [];

export function getRecentTtsDiagnostics(): TtsQueueDiagnosticEvent[] {
  return [...recentDiagnostics];
}

export function clearTtsDiagnostics(): void {
  recentDiagnostics.length = 0;
}

function isTestEnv(): boolean {
  try {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    if (proc?.env?.VITEST || proc?.env?.NODE_ENV === "test") return true;
  } catch {
    /* ignore */
  }
  return false;
}

function recordDiagnostic(
  ev: TtsQueueDiagnosticEvent,
  onDiagnostic?: (event: TtsQueueDiagnosticEvent) => void,
): void {
  const safeEvent: TtsQueueDiagnosticEvent = {
    ...ev,
    message: sanitizeLogText(ev.message),
    projectName: ev.projectName ? sanitizeLogText(ev.projectName) : undefined,
    nextProjectName: ev.nextProjectName ? sanitizeLogText(ev.nextProjectName) : undefined,
  };
  recentDiagnostics.push(safeEvent);
  if (recentDiagnostics.length > MAX_DIAGNOSTIC_EVENTS) {
    recentDiagnostics.splice(0, recentDiagnostics.length - MAX_DIAGNOSTIC_EVENTS);
  }
  onDiagnostic?.(safeEvent);
  if (!isTestEnv()) {
    const prefix = `[TTS Queue ${safeEvent.queueId}] ${safeEvent.type}`;
    if (safeEvent.type === "request_error") {
      console.warn(`${prefix}: ${safeEvent.message}`);
    } else {
      console.info(`${prefix}: ${safeEvent.message}`);
    }
  }
}

/**
 * Per-project directory active run registry so overlapping runs (e.g. rapid tab unmount/remount)
 * cleanly cancel the stale loop and wait for it to release before starting a new queue.
 * Entries are unconditionally removed in `finally`, so a lock can never stay stuck.
 */
interface ActiveQueueSlot {
  token: symbol;
  abort: () => void;
  done: Promise<void>;
}

const activeProjectQueues = new Map<string, ActiveQueueSlot>();

export function isProjectQueueActive(dir: string): boolean {
  return activeProjectQueues.has(dir);
}

/**
 * Persistent queue state stored in `<project>/audio/queue.json`.
 * Never stores raw API keys or secrets.
 */
export interface AudioQueueState {
  version: 1;
  queueId: string;
  mode: AudioQueueMode;
  lineIds: string[];
  completedLineIds: string[];
  pendingLineIds: string[];
  failedLines: Record<string, string>;
  status: AudioQueueStatus;
  pauseCode?: AudioQueuePauseCode;
  pauseReason?: string;
  activeProjectId?: string;
  activeProjectName?: string;
  activeLineId?: string;
  currentRequestState?: AudioQueueRequestState;
  nextAllowedAt?: string;
  /** Optional chapter scope (1-based) when voicing a single chapter in V4 long stories. */
  chapterIndex?: number;
  createdAt: string;
  updatedAt: string;
}

export interface AudioQueueControl {
  isPaused: () => boolean;
  isStopped: () => boolean;
  signal?: AbortSignal;
}

export interface RunAudioQueueOptions {
  dir: string;
  analysis: Analysis;
  manifest: AudioManifest;
  repo: ProjectRepository;
  fs: FileSystem;
  settings: AppSettings;
  secrets: Secrets;
  transport: TtsTransport;
  piper?: PiperTransport;
  /** Existing queue state to resume, OR pass `mode` to create a fresh queue. */
  resumeState?: AudioQueueState;
  mode?: AudioQueueMode;
  /** Optional subset of line IDs to synthesize (e.g. a single chapter in 20m/40m stories). */
  scopeLineIds?: ReadonlySet<string>;
  /** Optional 1-based chapter label stored in `AudioQueueState` for UI progress display. */
  chapterIndex?: number;
  control?: AudioQueueControl;
  /** Max retries for transient 5xx/network/rate-limit errors (default: 3). */
  maxTransientRetries?: number;
  /** Base exponential backoff in seconds for transient errors (default: 5). */
  baseBackoffSec?: number;
  nowMs?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onUpdate?: (state: AudioQueueState, manifest: AudioManifest, projects: GeminiApiProject[]) => void | Promise<void>;
  onDiagnostic?: (event: TtsQueueDiagnosticEvent) => void;
}

export interface RunAudioQueueResult {
  state: AudioQueueState;
  manifest: AudioManifest;
  projects: GeminiApiProject[];
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new TtsCancelled());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new TtsCancelled());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Builds the exact ordered list of eligible line IDs for a queue mode:
 * - `"all"`: all included lines with an assigned speaker and configured voice.
 * - `"missing_or_stale"`: only eligible lines whose WAV is missing or stale (`!isLineAudioFresh`).
 */
export async function buildQueueLineIds(opts: {
  dir: string;
  analysis: Analysis;
  manifest: AudioManifest;
  fs: FileSystem;
  mode: AudioQueueMode;
  sampleRate?: number;
  scopeLineIds?: ReadonlySet<string>;
}): Promise<string[]> {
  const sampleRate = opts.sampleRate ?? DEFAULT_TTS_SAMPLE_RATE;
  const model = opts.manifest.model.trim() || DEFAULT_TTS_MODEL;
  const ids: string[] = [];

  for (const line of opts.analysis.lines) {
    if (opts.scopeLineIds && !opts.scopeLineIds.has(line.id)) continue;
    if (!line.included || !line.speakerId) continue;
    const voice = resolveVoiceForLine(line, opts.manifest);
    if (!voice) continue;

    if (opts.mode === "missing_or_stale") {
      const existing = opts.manifest.lines[line.id];
      if (existing) {
        const cacheKey = await computeTtsCacheKey({
          text: line.text,
          language: opts.analysis.language,
          model,
          voice,
          emotion: line.emotion,
          intonation: line.intonation,
          sampleRate,
        });
        const fileExists = await opts.fs.exists(join(opts.dir, existing.file));
        if (isLineAudioFresh(existing, cacheKey, fileExists)) {
          continue;
        }
      }
    }
    ids.push(line.id);
  }
  return ids;
}

/**
 * Normalizes a queue loaded from disk after an app restart or crash:
 * any `"running"` queue becomes `"paused"` (`interrupted`) so the user can safely resume it.
 */
export function normalizeRecoveredQueue(state: AudioQueueState, nowIso: string): AudioQueueState {
  if (state.status !== "running") return state;
  return {
    ...state,
    status: "paused",
    pauseCode: state.pauseCode ?? "interrupted",
    currentRequestState: "idle",
    activeLineId: undefined,
    updatedAt: nowIso,
  };
}

/**
 * Creates a resumable queue targeting ONLY the failed lines from a previous run
 * so already-voiced WAVs are never re-synthesized.
 */
export function buildFailedLinesRetryQueue(
  prevState: AudioQueueState,
  nowIso = new Date().toISOString(),
): AudioQueueState {
  const failedIds = prevState.lineIds.filter((id) => Boolean(prevState.failedLines[id]));
  return {
    ...prevState,
    pendingLineIds: [...failedIds],
    failedLines: {},
    status: failedIds.length === 0 ? "completed" : "paused",
    pauseCode: failedIds.length === 0 ? undefined : "user_paused",
    pauseReason: undefined,
    activeProjectId: undefined,
    activeProjectName: undefined,
    currentRequestState: "idle",
    activeLineId: undefined,
    updatedAt: nowIso,
  };
}

function stripUrlsFromSignal(s: string): string {
  return s.replace(/https?:\/\/\S+/gi, " ");
}

/**
 * Classifies any TTS or line validation error into an actionable scope so that:
 * - Project/key auth and quota errors rotate cleanly to the next available Google Cloud Project;
 * - RPM/TPM rate limits rotate to another available project (or apply bounded short backoff if single-project);
 * - Line-specific errors (bad text, empty audio, invalid WAV, content block) fail ONLY that line without rotating keys;
 * - True global account/org/region/model restrictions pause the queue cleanly without infinite rotation.
 */
export function classifyTtsError(rawErr: unknown): { ttsErr: TtsError; scope: TtsErrorScope } {
  if (
    rawErr instanceof TtsValidationError ||
    rawErr instanceof TtsSpeakerMissingError ||
    (rawErr instanceof Error && rawErr.name === "WavFormatError")
  ) {
    const safeMsg = sanitizeLogText(rawErr.message);
    return {
      ttsErr: new TtsError("bad_request", safeMsg, undefined, undefined, "line_error"),
      scope: "line_error",
    };
  }

  const ttsErr =
    rawErr instanceof TtsError
      ? rawErr
      : new TtsError("unknown", sanitizeLogText(rawErr instanceof Error ? rawErr.message : String(rawErr)));

  if (ttsErr.errorScope) {
    return { ttsErr, scope: ttsErr.errorScope };
  }

  if (ttsErr.status === 401 || ttsErr.code === "no_key") {
    return { ttsErr, scope: "project_auth" };
  }
  if (ttsErr.code === "bad_request" || ttsErr.status === 400 || ttsErr.status === 404) {
    return { ttsErr, scope: "bad_request" };
  }
  if (ttsErr.code === "blocked" || ttsErr.code === "empty") {
    return { ttsErr, scope: "line_error" };
  }

  const sig = stripUrlsFromSignal(ttsErr.message).toLowerCase();

  if (ttsErr.status === 403 || ttsErr.code === "auth") {
    const isGlobal =
      sig.includes("billing_disabled") ||
      sig.includes("billing") ||
      sig.includes("account_suspended") ||
      sig.includes("region_not_supported") ||
      sig.includes("user_location_unsupported") ||
      sig.includes("user location is not supported") ||
      sig.includes("location_not_supported") ||
      sig.includes("org_policy") ||
      sig.includes("organization");
    const isLocalKey =
      !isGlobal &&
      (sig.includes("api_key_invalid") ||
        sig.includes("api_key_expired") ||
        sig.includes("api_key_revoked") ||
        sig.includes("api_key_service_blocked") ||
        sig.includes("service_disabled") ||
        sig.includes("access_not_configured") ||
        sig.includes("consumer_suspended") ||
        sig.includes("consumer_invalid") ||
        sig.includes("project_deleted") ||
        sig.includes("project_invalid") ||
        sig.includes("api key not valid") ||
        sig.includes("api key expired") ||
        sig.includes("invalid api key") ||
        sig.includes("has not been used in project") ||
        sig.includes("caller does not have permission") ||
        sig.includes("keychain error"));
    return { ttsErr, scope: isLocalKey ? "project_auth" : "account_or_model" };
  }

  if (ttsErr.status === 429 || ttsErr.code === "quota") {
    const isGlobal =
      sig.includes("organization") ||
      sig.includes("org_policy") ||
      sig.includes("account_suspended") ||
      sig.includes("account_quota") ||
      sig.includes("account quota") ||
      sig.includes("model_overloaded") ||
      sig.includes("model overloaded") ||
      sig.includes("service overloaded") ||
      sig.includes("server overloaded") ||
      sig.includes("capacity") ||
      sig.includes("global_quota") ||
      sig.includes("global quota");
    if (isGlobal) {
      return { ttsErr, scope: "account_or_model" };
    }
    const isDailyOrZero =
      sig.includes("perday") ||
      sig.includes("per_day") ||
      sig.includes("per day") ||
      sig.includes("daily") ||
      sig.includes("limit: 0") ||
      sig.includes("limit=0");
    const isRpm =
      !isDailyOrZero &&
      (sig.includes("rate_limit") ||
        sig.includes("rate limit") ||
        sig.includes("per minute") ||
        sig.includes("perminute") ||
        sig.includes("per_minute") ||
        sig.includes("per second") ||
        sig.includes("persecond") ||
        sig.includes("per_second") ||
        sig.includes("rpm") ||
        sig.includes("tpm") ||
        sig.includes("rps") ||
        sig.includes("too many requests"));
    return { ttsErr, scope: isRpm ? "rate_limit" : "project_quota" };
  }

  if (ttsErr.code === "server" || ttsErr.code === "network" || (ttsErr.status !== undefined && ttsErr.status >= 500)) {
    return { ttsErr, scope: "transient" };
  }

  // Unknown format/decode/runtime line errors affect only the current line and must neither
  // claim a global Google account ban nor spin through all API keys.
  return { ttsErr, scope: "line_error" };
}

function makeQueueId(nowMs: number): string {
  return `q_${nowMs.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

const ERROR_PAUSE_CODES: ReadonlySet<AudioQueuePauseCode> = new Set([
  "all_projects_cooldown",
  "rate_limit",
  "transient_exhausted",
  "auth_failed",
  "account_or_model_limit",
  "no_projects",
  "error",
]);

/**
 * Executes or resumes a persistent, sequential TTS queue with:
 * - Per-project active-run coordination (cancels any stale loop on the same project and always releases in `finally`);
 * - Global persistent rate limiting across all Gemini TTS projects and app restarts;
 * - Adaptive per-project rotation without artificial request caps (progressive 15 → 30 → 60 → 120 → 240 min cooldown on project quota 429, short RPM cooldown on RPM/TPM 429);
 * - Strict error classification (rotates across projects on project quota/auth/RPM errors, skips broken lines without key rotation, pauses cleanly on global account/model restrictions);
 * - Immediate per-line WAV + manifest + queue persistence;
 * - Complete independence of local Piper lines from Gemini keys and rate limits.
 */
export async function runAudioQueue(opts: RunAudioQueueOptions): Promise<RunAudioQueueResult> {
  // If a previous queue run for this project directory is still winding down, abort it and wait for release.
  const prevSlot = activeProjectQueues.get(opts.dir);
  if (prevSlot) {
    prevSlot.abort();
    await prevSlot.done.catch(() => undefined);
  }

  const slotCtrl = new AbortController();
  const forwardExternalAbort = () => slotCtrl.abort();
  if (opts.control?.signal) {
    if (opts.control.signal.aborted) {
      slotCtrl.abort();
    } else {
      opts.control.signal.addEventListener("abort", forwardExternalAbort, { once: true });
    }
  }

  let releaseDone!: () => void;
  const donePromise = new Promise<void>((resolve) => {
    releaseDone = resolve;
  });
  const token = Symbol("tts_queue_run");
  activeProjectQueues.set(opts.dir, {
    token,
    abort: () => slotCtrl.abort(),
    done: donePromise,
  });

  try {
    return await executeAudioQueue(opts, slotCtrl.signal);
  } finally {
    opts.control?.signal?.removeEventListener("abort", forwardExternalAbort);
    const current = activeProjectQueues.get(opts.dir);
    if (current?.token === token) {
      activeProjectQueues.delete(opts.dir);
    }
    releaseDone();
  }
}

async function executeAudioQueue(opts: RunAudioQueueOptions, effectiveSignal: AbortSignal): Promise<RunAudioQueueResult> {
  const nowMs = opts.nowMs ?? (() => Date.now());
  const nowIso = () => new Date(nowMs()).toISOString();
  const sleep = opts.sleep ?? defaultSleep;
  const maxTransientRetries = opts.maxTransientRetries ?? 3;
  const baseBackoffSec = opts.baseBackoffSec ?? 5;
  const rateLimiter = new GlobalGeminiRateLimiter(opts.settings);

  // Ensure legacy single key is migrated automatically without user re-entry.
  let projects = await migrateLegacyGeminiKey(opts.secrets, opts.settings, { now: nowIso });
  projects = releaseExpiredCooldowns(opts.settings, nowMs());
  let manifest = opts.manifest;

  let state: AudioQueueState;
  if (opts.resumeState) {
    const clearStalePreferredProject =
      opts.resumeState.pauseCode !== undefined && ERROR_PAUSE_CODES.has(opts.resumeState.pauseCode);
    state = {
      ...opts.resumeState,
      lineIds: [...opts.resumeState.lineIds],
      completedLineIds: [...opts.resumeState.completedLineIds],
      pendingLineIds: [...opts.resumeState.pendingLineIds],
      failedLines: { ...opts.resumeState.failedLines },
      activeProjectId: clearStalePreferredProject ? undefined : opts.resumeState.activeProjectId,
      activeProjectName: clearStalePreferredProject ? undefined : opts.resumeState.activeProjectName,
      status: "running",
      pauseCode: undefined,
      pauseReason: undefined,
      nextAllowedAt: undefined,
      currentRequestState: "idle",
      updatedAt: nowIso(),
    };
  } else {
    const mode = opts.mode ?? "missing_or_stale";
    const lineIds = await buildQueueLineIds({
      dir: opts.dir,
      analysis: opts.analysis,
      manifest,
      fs: opts.fs,
      mode,
      scopeLineIds: opts.scopeLineIds,
    });
    const ts = nowIso();
    state = {
      version: 1,
      queueId: makeQueueId(nowMs()),
      mode,
      lineIds,
      completedLineIds: [],
      pendingLineIds: [...lineIds],
      failedLines: {},
      status: lineIds.length === 0 ? "completed" : "running",
      currentRequestState: "idle",
      ...(opts.chapterIndex !== undefined ? { chapterIndex: opts.chapterIndex } : {}),
      createdAt: ts,
      updatedAt: ts,
    };
  }

  const emit = (partial: Omit<TtsQueueDiagnosticEvent, "timestamp" | "queueId">) => {
    recordDiagnostic(
      {
        timestamp: nowIso(),
        queueId: state.queueId,
        ...partial,
      },
      opts.onDiagnostic,
    );
  };

  const persistAndNotify = async () => {
    state.updatedAt = nowIso();
    await opts.repo.saveAudioQueue(opts.dir, state);
    await opts.onUpdate?.({ ...state, failedLines: { ...state.failedLines } }, manifest, projects);
  };

  emit({
    type: "queue_started",
    message: `Queue started (mode=${state.mode}, pending=${state.pendingLineIds.length}, total=${state.lineIds.length})`,
    queueStatus: state.status,
  });

  await persistAndNotify();
  if (state.pendingLineIds.length === 0) {
    state.status = "completed";
    state.currentRequestState = "idle";
    state.activeLineId = undefined;
    state.nextAllowedAt = undefined;
    await persistAndNotify();
    emit({
      type: "queue_finished",
      message: "Queue completed (no pending lines to synthesize)",
      queueStatus: "completed",
    });
    return { state, manifest, projects };
  }

  // Note: `AudioTab.pauseQueue()` sets `pausedRef.current = true` AND aborts `signal` to interrupt sleeps/HTTP waits.
  // Always check `shouldPause()` BEFORE treating `effectiveSignal.aborted` as a permanent stop!
  const shouldPause = () => Boolean(opts.control?.isPaused() && !opts.control?.isStopped());
  const shouldStop = () => Boolean(opts.control?.isStopped() || (effectiveSignal.aborted && !shouldPause()));

  const finishCancelledOrPaused = async (): Promise<RunAudioQueueResult> => {
    if (shouldPause()) {
      state.status = "paused";
      state.pauseCode = "user_paused";
      state.currentRequestState = "idle";
      state.activeLineId = undefined;
      state.nextAllowedAt = undefined;
      await persistAndNotify();
      emit({
        type: "queue_finished",
        message: `Queue paused by user (${state.completedLineIds.length}/${state.lineIds.length} completed)`,
        queueStatus: "paused",
        pauseCode: "user_paused",
      });
      return { state, manifest, projects };
    }
    state.status = "stopped";
    state.currentRequestState = "idle";
    state.activeLineId = undefined;
    state.nextAllowedAt = undefined;
    await persistAndNotify();
    emit({
      type: "queue_finished",
      message: `Queue stopped (${state.completedLineIds.length}/${state.lineIds.length} completed)`,
      queueStatus: "stopped",
    });
    return { state, manifest, projects };
  };

  while (state.pendingLineIds.length > 0) {
    if (shouldPause() || shouldStop()) {
      return finishCancelledOrPaused();
    }

    const lineId = state.pendingLineIds[0]!;
    const line = opts.analysis.lines.find((l) => l.id === lineId);
    const voice = line ? resolveVoiceForLine(line, manifest) : null;

    if (!line || !line.included || !voice) {
      state.pendingLineIds.shift();
      await persistAndNotify();
      continue;
    }

    const engine = resolveVoiceEngine(voice);
    state.activeLineId = lineId;

    emit({
      type: "line_started",
      lineId,
      engine,
      message: `Processing line ${lineId} (${state.completedLineIds.length + 1}/${state.lineIds.length}) via ${engine}`,
    });

    // 1. Local Piper lines run directly without Gemini keys or Gemini rate limits.
    if (engine === "piper") {
      state.currentRequestState = "synthesizing";
      await persistAndNotify();
      try {
        const res = await synthesizeLine({
          dir: opts.dir,
          analysis: opts.analysis,
          lineId,
          manifest,
          repo: opts.repo,
          fs: opts.fs,
          transport: opts.transport,
          piper: opts.piper,
          force: state.mode === "all",
          signal: effectiveSignal,
          now: nowIso,
        });
        manifest = res.manifest;
        state.pendingLineIds.shift();
        if (!state.completedLineIds.includes(lineId)) state.completedLineIds.push(lineId);
        delete state.failedLines[lineId];
        state.currentRequestState = "idle";
        emit({
          type: "wav_saved",
          lineId,
          engine: "piper",
          file: res.entry.file,
          durationSec: res.entry.durationSec,
          message: `Saved Piper WAV ${res.entry.file} (${res.entry.durationSec}s)`,
        });
        await persistAndNotify();
        continue;
      } catch (e) {
        if (e instanceof TtsCancelled || shouldPause() || shouldStop()) {
          return finishCancelledOrPaused();
        }
        const msg = sanitizeLogText(e instanceof Error ? e.message : String(e));
        state.failedLines[lineId] = msg;
        state.status = "paused";
        state.pauseCode = e instanceof PiperError ? "piper_error" : "error";
        state.pauseReason = msg;
        state.currentRequestState = "idle";
        state.activeLineId = undefined;
        emit({
          type: "request_error",
          lineId,
          engine: "piper",
          errorCode: e instanceof PiperError ? e.code : "unknown",
          message: `Piper error on line ${lineId}: ${msg}`,
        });
        await persistAndNotify();
        emit({
          type: "queue_finished",
          queueStatus: "paused",
          pauseCode: state.pauseCode,
          message: `Queue paused due to Piper error: ${msg}`,
        });
        return { state, manifest, projects };
      }
    }

    // 2. Gemini TTS line: never re-synthesize an already fresh WAV in missing_or_stale mode.
    if (state.mode === "missing_or_stale") {
      const existing = manifest.lines[lineId];
      if (existing) {
        const cacheKey = await computeTtsCacheKey({
          text: line.text,
          language: opts.analysis.language,
          model: manifest.model.trim() || DEFAULT_TTS_MODEL,
          voice,
          emotion: line.emotion,
          intonation: line.intonation,
          sampleRate: DEFAULT_TTS_SAMPLE_RATE,
        });
        const fileExists = await opts.fs.exists(join(opts.dir, existing.file));
        if (isLineAudioFresh(existing, cacheKey, fileExists)) {
          state.pendingLineIds.shift();
          if (!state.completedLineIds.includes(lineId)) state.completedLineIds.push(lineId);
          delete state.failedLines[lineId];
          await persistAndNotify();
          continue;
        }
      }
    }

    // 3. Process this Gemini line with bounded retries & automatic project rotation.
    const triedProjectIds = new Set<string>();
    let transientAttempts = 0;
    let projectSwitchCount = 0;
    let lastProjectErrorMsg: string | undefined;
    let lineFinished = false;

    while (!lineFinished) {
      if (shouldPause() || shouldStop()) {
        return finishCancelledOrPaused();
      }

      projects = releaseExpiredCooldowns(opts.settings, nowMs());
      const selected = selectAvailableProject(projects, nowMs(), {
        preferredId: state.activeProjectId,
        excludeIds: triedProjectIds,
      });

      if (!selected) {
        const earliest = earliestCooldownEndMs(projects, nowMs());
        const hasAnyEnabled = projects.some((p) => p.enabled);
        const allAuthFailed = hasAnyEnabled && projects.filter((p) => p.enabled).every((p) => p.status === "auth_error");
        state.status = "paused";
        state.activeProjectId = undefined;
        state.activeProjectName = undefined;
        state.activeLineId = undefined;
        state.currentRequestState = "idle";
        if (lastProjectErrorMsg) {
          state.pauseReason = lastProjectErrorMsg;
        }
        if (!hasAnyEnabled) {
          state.pauseCode = "no_projects";
        } else if (allAuthFailed) {
          state.pauseCode = "auth_failed";
        } else if (earliest !== null) {
          state.pauseCode = "all_projects_cooldown";
          state.nextAllowedAt = new Date(earliest).toISOString();
        } else {
          state.pauseCode = "no_projects";
        }
        await persistAndNotify();
        emit({
          type: "queue_finished",
          lineId,
          queueStatus: "paused",
          pauseCode: state.pauseCode,
          message: `Queue paused (${state.pauseCode}): no available Gemini projects remaining${lastProjectErrorMsg ? ` — ${lastProjectErrorMsg}` : ""}`,
        });
        return { state, manifest, projects };
      }

      state.activeProjectId = selected.id;
      state.activeProjectName = selected.name;

      emit({
        type: "project_selected",
        lineId,
        engine: "gemini",
        projectId: selected.id,
        projectName: selected.name,
        message: `Selected Gemini project "${selected.name}" (${selected.id}) for line ${lineId}`,
      });

      if (projectSwitchCount > 0 || transientAttempts > 0) {
        emit({
          type: "line_retry",
          lineId,
          engine: "gemini",
          projectId: selected.id,
          projectName: selected.name,
          attempt: projectSwitchCount + transientAttempts + 1,
          message: `Retrying line ${lineId} via project "${selected.name}" (${selected.id})`,
        });
      }

      // Enforce global persistent rate limit BEFORE every Gemini TTS request.
      const nextAllowedMs = rateLimiter.getNextAllowedAtMs(nowMs());
      if (nextAllowedMs > nowMs()) {
        state.currentRequestState = "waiting_rate_limit";
        state.nextAllowedAt = new Date(nextAllowedMs).toISOString();
        await persistAndNotify();
        try {
          await sleep(nextAllowedMs - nowMs(), effectiveSignal);
        } catch (e) {
          if (e instanceof TtsCancelled || shouldPause() || shouldStop()) {
            return finishCancelledOrPaused();
          }
          throw e;
        }
        if (shouldPause() || shouldStop()) {
          return finishCancelledOrPaused();
        }
      }

      state.currentRequestState = projectSwitchCount > 0 || transientAttempts > 0 ? "retrying" : "synthesizing";
      state.nextAllowedAt = undefined;
      await persistAndNotify();

      // Record attempt in global persistent rate limiter right before sending.
      rateLimiter.recordRequest(nowMs());

      try {
        const res = await synthesizeLine({
          dir: opts.dir,
          analysis: opts.analysis,
          lineId,
          manifest,
          repo: opts.repo,
          fs: opts.fs,
          transport: opts.transport,
          piper: opts.piper,
          secretName: selected.secretName,
          force: state.mode === "all",
          signal: effectiveSignal,
          now: nowIso,
        });
        manifest = res.manifest;

        // Record informational success stats and reset any consecutive quota-hit streak.
        // No artificial request cap: keep using this project as long as Google accepts requests.
        const successOutcome = recordProjectTtsSuccess(opts.settings, selected.id, nowMs());
        projects = successOutcome.projects;

        state.pendingLineIds.shift();
        if (!state.completedLineIds.includes(lineId)) state.completedLineIds.push(lineId);
        delete state.failedLines[lineId];
        state.currentRequestState = "idle";
        lineFinished = true;
        emit({
          type: "wav_saved",
          lineId,
          engine: "gemini",
          projectId: selected.id,
          projectName: selected.name,
          file: res.entry.file,
          durationSec: res.entry.durationSec,
          message: `Saved WAV ${res.entry.file} (${res.entry.durationSec}s) using project "${selected.name}"`,
        });
        await persistAndNotify();
      } catch (e) {
        if (e instanceof TtsCancelled || shouldPause() || shouldStop()) {
          return finishCancelledOrPaused();
        }

        const { ttsErr, scope } = classifyTtsError(e);
        const safeMsg = sanitizeLogText(ttsErr.message);

        emit({
          type: "request_error",
          lineId,
          engine: "gemini",
          projectId: selected.id,
          projectName: selected.name,
          errorCode: ttsErr.code,
          errorScope: scope,
          httpStatus: ttsErr.status,
          message: `Error on line ${lineId} via project "${selected.name}" [code=${ttsErr.code}, scope=${scope}${ttsErr.status ? `, http=${ttsErr.status}` : ""}]: ${safeMsg}`,
        });

        // A. Line-specific error (400/404 bad_request, empty audio, content block, invalid WAV):
        // Never penalize the API key and never spin through all projects — mark this line failed and continue.
        if (scope === "bad_request" || scope === "line_error") {
          state.failedLines[lineId] = safeMsg;
          state.pendingLineIds.shift();
          state.currentRequestState = "idle";
          lineFinished = true;
          await persistAndNotify();
          continue;
        }

        // B. Local project auth/Keychain error (401, missing key, or project-scoped 403):
        // Mark this project as auth_error and switch immediately to the next available project.
        if (scope === "project_auth") {
          projects = updateGeminiProject(opts.settings, selected.id, {
            status: "auth_error",
            lastError: safeMsg,
          });
          lastProjectErrorMsg = safeMsg;
          triedProjectIds.add(selected.id);
          projectSwitchCount += 1;
          transientAttempts = 0;
          state.activeProjectId = undefined;
          state.activeProjectName = undefined;
          const nextProj = selectAvailableProject(projects, nowMs(), { excludeIds: triedProjectIds });
          emit({
            type: "project_switched",
            lineId,
            projectId: selected.id,
            projectName: selected.name,
            nextProjectId: nextProj?.id,
            nextProjectName: nextProj?.name,
            errorScope: scope,
            message: nextProj
              ? `Switching from "${selected.name}" (auth_error) to "${nextProj.name}"`
              : `Project "${selected.name}" marked auth_error; no more available projects`,
          });
          await persistAndNotify();
          continue;
        }

        // C. Per-project quota exhaustion (HTTP 429 daily / free-tier / project quota):
        // Apply progressive adaptive cooldown (15 → 30 → 60 → 120 → 240 min, or project Retry-After)
        // strictly to this project (NEVER to GlobalGeminiRateLimiter) and switch to the next project.
        if (scope === "project_quota") {
          const cd = putProjectOnCooldown(opts.settings, selected.id, nowMs(), safeMsg, ttsErr.retryAfterSec);
          projects = cd.projects;
          lastProjectErrorMsg = safeMsg;
          const selectedGroup = projectQuotaGroupKey(selected);
          for (const p of projects) {
            if (projectQuotaGroupKey(p) === selectedGroup) {
              triedProjectIds.add(p.id);
            }
          }
          triedProjectIds.add(selected.id);
          projectSwitchCount += 1;
          transientAttempts = 0;
          state.activeProjectId = undefined;
          state.activeProjectName = undefined;
          const nextProj = selectAvailableProject(projects, nowMs(), { excludeIds: triedProjectIds });
          emit({
            type: "project_switched",
            lineId,
            projectId: selected.id,
            projectName: selected.name,
            nextProjectId: nextProj?.id,
            nextProjectName: nextProj?.name,
            errorScope: scope,
            cooldownSec: cd.cooldownSec,
            message: nextProj
              ? `Project "${selected.name}" placed on cooldown (${Math.round(cd.cooldownSec / 60)}m); switching to "${nextProj.name}"`
              : `Project "${selected.name}" placed on cooldown (${Math.round(cd.cooldownSec / 60)}m); all projects exhausted`,
          });
          await persistAndNotify();
          continue;
        }

        // D. Per-minute / per-second rate limit (HTTP 429 RPM/TPM/RPS):
        // If another project is available, put ONLY this project on a short RPM cooldown (without escalating
        // daily consecutiveQuotaHits) and rotate immediately to the next project!
        // If NO other project is available, perform bounded short backoff retries (never multi-hour hangs).
        if (scope === "rate_limit") {
          const selectedGroup = projectQuotaGroupKey(selected);
          const excludeIfSwitched = new Set(triedProjectIds);
          for (const p of projects) {
            if (projectQuotaGroupKey(p) === selectedGroup) {
              excludeIfSwitched.add(p.id);
            }
          }
          const nextProj = selectAvailableProject(projects, nowMs(), { excludeIds: excludeIfSwitched });

          if (nextProj) {
            const cd = putProjectOnRateLimitCooldown(opts.settings, selected.id, nowMs(), safeMsg, ttsErr.retryAfterSec);
            projects = cd.projects;
            lastProjectErrorMsg = safeMsg;
            for (const id of excludeIfSwitched) triedProjectIds.add(id);
            projectSwitchCount += 1;
            transientAttempts = 0;
            state.activeProjectId = undefined;
            state.activeProjectName = undefined;
            emit({
              type: "project_switched",
              lineId,
              projectId: selected.id,
              projectName: selected.name,
              nextProjectId: nextProj.id,
              nextProjectName: nextProj.name,
              errorScope: scope,
              cooldownSec: cd.cooldownSec,
              message: `Project "${selected.name}" hit RPM/TPM limit (short cooldown ${cd.cooldownSec}s); switching to "${nextProj.name}"`,
            });
            await persistAndNotify();
            continue;
          }

          transientAttempts += 1;
          const rawBackoffSec = ttsErr.retryAfterSec ?? baseBackoffSec * Math.pow(2, transientAttempts - 1);
          if (transientAttempts > maxTransientRetries || rawBackoffSec > MAX_GLOBAL_COOLDOWN_SEC) {
            const cd = putProjectOnRateLimitCooldown(opts.settings, selected.id, nowMs(), safeMsg, ttsErr.retryAfterSec);
            projects = cd.projects;
            state.failedLines[lineId] = safeMsg;
            state.status = "paused";
            state.pauseCode = "rate_limit";
            state.pauseReason = safeMsg;
            state.activeProjectId = undefined;
            state.activeProjectName = undefined;
            state.activeLineId = undefined;
            state.currentRequestState = "idle";
            state.nextAllowedAt = cd.cooldownUntil;
            await persistAndNotify();
            emit({
              type: "queue_finished",
              lineId,
              queueStatus: "paused",
              pauseCode: "rate_limit",
              message: `Queue paused due to RPM/TPM rate limit with no alternative projects: ${safeMsg}`,
            });
            return { state, manifest, projects };
          }

          const until = rateLimiter.applyGlobalCooldown(nowMs(), rawBackoffSec);
          state.currentRequestState = "retrying";
          state.nextAllowedAt = new Date(until).toISOString();
          await persistAndNotify();
          continue;
        }

        // E. Transient 5xx server or network error:
        // Retry with bounded exponential backoff; if retries on this project are exhausted on a 5xx server
        // error and another project is available, switch to the next project before giving up.
        if (scope === "transient") {
          transientAttempts += 1;
          const rawBackoffSec = ttsErr.retryAfterSec ?? baseBackoffSec * Math.pow(2, transientAttempts - 1);
          if (transientAttempts > maxTransientRetries || rawBackoffSec > MAX_GLOBAL_COOLDOWN_SEC) {
            if (ttsErr.code !== "network") {
              const excludeCurrent = new Set(triedProjectIds);
              excludeCurrent.add(selected.id);
              const nextProj = selectAvailableProject(projects, nowMs(), { excludeIds: excludeCurrent });
              if (nextProj) {
                triedProjectIds.add(selected.id);
                projectSwitchCount += 1;
                transientAttempts = 0;
                lastProjectErrorMsg = safeMsg;
                state.activeProjectId = undefined;
                state.activeProjectName = undefined;
                emit({
                  type: "project_switched",
                  lineId,
                  projectId: selected.id,
                  projectName: selected.name,
                  nextProjectId: nextProj.id,
                  nextProjectName: nextProj.name,
                  errorScope: scope,
                  message: `Project "${selected.name}" failed after ${maxTransientRetries} server retries; switching to "${nextProj.name}"`,
                });
                await persistAndNotify();
                continue;
              }
            }

            state.failedLines[lineId] = safeMsg;
            state.status = "paused";
            state.pauseCode = "transient_exhausted";
            state.pauseReason = safeMsg;
            state.activeProjectId = undefined;
            state.activeProjectName = undefined;
            state.activeLineId = undefined;
            state.currentRequestState = "idle";
            await persistAndNotify();
            emit({
              type: "queue_finished",
              lineId,
              queueStatus: "paused",
              pauseCode: "transient_exhausted",
              message: `Queue paused after transient error retries exhausted: ${safeMsg}`,
            });
            return { state, manifest, projects };
          }

          const until = rateLimiter.applyGlobalCooldown(nowMs(), rawBackoffSec);
          state.currentRequestState = "retrying";
          state.nextAllowedAt = new Date(until).toISOString();
          await persistAndNotify();
          continue;
        }

        // F. Global account / organization / region / billing / model-overload restriction:
        // Never rotate around global restrictions, and never write multi-hour locks into GlobalGeminiRateLimiter.
        state.status = "paused";
        state.pauseCode = "account_or_model_limit";
        state.pauseReason = safeMsg;
        state.activeProjectId = undefined;
        state.activeProjectName = undefined;
        state.activeLineId = undefined;
        state.currentRequestState = "idle";
        if (ttsErr.retryAfterSec && ttsErr.retryAfterSec > 0) {
          state.nextAllowedAt = new Date(nowMs() + ttsErr.retryAfterSec * 1000).toISOString();
        }
        await persistAndNotify();
        emit({
          type: "queue_finished",
          lineId,
          queueStatus: "paused",
          pauseCode: "account_or_model_limit",
          message: `Queue paused due to global account/model restriction: ${safeMsg}`,
        });
        return { state, manifest, projects };
      }
    }
  }

  state.status = "completed";
  state.currentRequestState = "idle";
  state.activeLineId = undefined;
  state.nextAllowedAt = undefined;
  await persistAndNotify();
  emit({
    type: "queue_finished",
    queueStatus: "completed",
    message: `Queue completed (${state.completedLineIds.length}/${state.lineIds.length} voiced, ${Object.keys(state.failedLines).length} failed)`,
  });
  return { state, manifest, projects };
}

export interface DirectGeminiTtsOptions {
  settings: AppSettings;
  secrets: Secrets;
  transport: TtsTransport;
  model: string;
  text: string;
  voice: string;
  style?: string;
  sampleRate?: number;
  signal?: AbortSignal;
  nowMs?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Executes a single Gemini TTS request (such as voice preview) through the exact same
 * project manager, GlobalGeminiRateLimiter, per-project cycle counter, and error/rotation rules
 * as the automatic queue — so previews can never bypass the global rate limiter or quota policies.
 */
export async function synthesizeGeminiTtsDirect(
  opts: DirectGeminiTtsOptions,
): Promise<{ wavBytes: Uint8Array; project: GeminiApiProject }> {
  const nowMs = opts.nowMs ?? (() => Date.now());
  const nowIso = () => new Date(nowMs()).toISOString();
  const sleep = opts.sleep ?? defaultSleep;
  const rateLimiter = new GlobalGeminiRateLimiter(opts.settings);

  await migrateLegacyGeminiKey(opts.secrets, opts.settings, { now: nowIso });
  const triedProjectIds = new Set<string>();

  while (true) {
    if (opts.signal?.aborted) throw new TtsCancelled();

    const projects = releaseExpiredCooldowns(opts.settings, nowMs());
    const selected = selectAvailableProject(projects, nowMs(), { excludeIds: triedProjectIds });
    if (!selected) {
      const hasAnyEnabled = projects.some((p) => p.enabled);
      if (!hasAnyEnabled) {
        throw new TtsError("no_key", "No available Gemini API project configured", undefined, undefined, "project_auth");
      }
      const allAuthFailed = projects.filter((p) => p.enabled).every((p) => p.status === "auth_error");
      if (allAuthFailed) {
        throw new TtsError("auth", "All configured Gemini API project keys failed authentication", 401, undefined, "project_auth");
      }
      throw new TtsError("quota", "All configured Gemini API projects are currently on cooldown", 429, undefined, "project_quota");
    }

    // Enforce global persistent rate limit BEFORE sending.
    const nextAllowedMs = rateLimiter.getNextAllowedAtMs(nowMs());
    if (nextAllowedMs > nowMs()) {
      await sleep(nextAllowedMs - nowMs(), opts.signal);
    }
    if (opts.signal?.aborted) throw new TtsCancelled();

    rateLimiter.recordRequest(nowMs());

    try {
      const wavBytes = await raceWithAbort(
        opts.transport.synthesize({
          model: opts.model,
          text: opts.text,
          voice: opts.voice,
          style: opts.style,
          sampleRate: opts.sampleRate,
          secretName: selected.secretName,
        }),
        opts.signal,
      );
      recordProjectTtsSuccess(opts.settings, selected.id, nowMs());
      return { wavBytes, project: selected };
    } catch (e) {
      if (e instanceof TtsCancelled || opts.signal?.aborted) throw new TtsCancelled();

      const { ttsErr, scope } = classifyTtsError(e);
      const safeMsg = sanitizeLogText(ttsErr.message);

      if (scope === "project_auth") {
        updateGeminiProject(opts.settings, selected.id, {
          status: "auth_error",
          lastError: safeMsg,
        });
        triedProjectIds.add(selected.id);
        continue;
      }

      if (scope === "project_quota") {
        const cd = putProjectOnCooldown(opts.settings, selected.id, nowMs(), safeMsg, ttsErr.retryAfterSec);
        const selectedGroup = projectQuotaGroupKey(selected);
        for (const p of cd.projects) {
          if (projectQuotaGroupKey(p) === selectedGroup) {
            triedProjectIds.add(p.id);
          }
        }
        triedProjectIds.add(selected.id);
        continue;
      }

      if (scope === "rate_limit") {
        const currentProjects = releaseExpiredCooldowns(opts.settings, nowMs());
        const selectedGroup = projectQuotaGroupKey(selected);
        const excludeCurrent = new Set(triedProjectIds);
        for (const p of currentProjects) {
          if (projectQuotaGroupKey(p) === selectedGroup) {
            excludeCurrent.add(p.id);
          }
        }
        const alt = selectAvailableProject(currentProjects, nowMs(), {
          excludeIds: excludeCurrent,
        });
        putProjectOnRateLimitCooldown(opts.settings, selected.id, nowMs(), safeMsg, ttsErr.retryAfterSec);
        if (alt) {
          for (const id of excludeCurrent) triedProjectIds.add(id);
          continue;
        }
        throw new TtsError(ttsErr.code, safeMsg, ttsErr.status, ttsErr.retryAfterSec, scope);
      }

      throw new TtsError(ttsErr.code, safeMsg, ttsErr.status, ttsErr.retryAfterSec, scope);
    }
  }
}
