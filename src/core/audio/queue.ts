import type { AppSettings, Secrets } from "../../platform/types";
import type { Analysis } from "../analysis/types";
import { join, type FileSystem } from "../fs";
import type { ProjectRepository } from "../repository";
import { computeTtsCacheKey, isLineAudioFresh, resolveVoiceEngine } from "./cache";
import { raceWithAbort, resolveVoiceForLine, synthesizeLine } from "./engine";
import {
  GlobalGeminiRateLimiter,
  isProjectCheckRunning,
  loadGeminiProjects,
  MAX_GLOBAL_COOLDOWN_SEC,
  migrateLegacyGeminiKey,
  projectQuotaGroupKey,
  recordProjectAuthFailure,
  recordProjectQuotaFailure,
  recordProjectRateLimitFailure,
  recordProjectTtsSuccess,
  sanitizeLogText,
  selectAvailableProject,
  TtsBusyError,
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
  retryAfterSec?: number;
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
let activeDirectTtsCount = 0;

export function isProjectQueueActive(dir: string): boolean {
  return activeProjectQueues.has(dir);
}

/**
 * Returns true whenever a TTS queue, voice preview, or single-line synthesis is currently running
 * (excluding project availability checks themselves).
 */
export function isTtsGenerationRunning(): boolean {
  return activeProjectQueues.size > 0 || activeDirectTtsCount > 0;
}

/**
 * Returns true whenever ANY TTS activity is running (queue, preview, single-line synthesis, or project check).
 */
export function isAnyTtsActivityRunning(): boolean {
  return isTtsGenerationRunning() || isProjectCheckRunning();
}

/** Tracks an external single-line TTS operation (e.g. `AudioTab.resynthesizeOne`) for `isAnyTtsActivityRunning()`. */
export function trackExternalTtsActivity(): () => void {
  activeDirectTtsCount += 1;
  let released = false;
  return () => {
    if (!released) {
      released = true;
      activeDirectTtsCount = Math.max(0, activeDirectTtsCount - 1);
    }
  };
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
  /** Max retries for transient 5xx/network/rate-limit errors when no alternative project exists (default: 3). */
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
 * Executes or resumes a persistent, sequential TTS queue (V2 Reliability Architecture):
 * - Every new queue run treats all enabled Gemini projects as fresh candidates in saved rotation order
 *   (old `cooldownUntil`, `quota_exhausted`, `rate_limited`, or `auth_error` fields NEVER block a new run);
 * - Uses temporary run-scoped exclusion sets (`runUnavailableGroups` by `googleProjectId` and `runUnavailableProjectIds`)
 *   so an exhausted Google project group is skipped for all remaining lines in the SAME run (without duplicate retries
 *   on sibling keys of the same Google project), and automatically gets a fresh chance on the next run;
 * - No pre-line test probes: the real synthesis request for the current line determines project availability;
 * - Strict error classification, immediate per-line atomic WAV + manifest persistence, and full Piper independence.
 */
export async function runAudioQueue(opts: RunAudioQueueOptions): Promise<RunAudioQueueResult> {
  if (isProjectCheckRunning()) {
    throw new TtsBusyError();
  }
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

  // V2 rule: clear any stale Retry-After backoff stored in localStorage from a previous run
  // so old cooldown/Retry-After values never block starting a fresh queue run.
  rateLimiter.clearTransientCooldown(nowMs());

  // Ensure legacy single key is migrated automatically without user re-entry.
  let projects = await migrateLegacyGeminiKey(opts.secrets, opts.settings, { now: nowIso });
  projects = loadGeminiProjects(opts.settings);
  let manifest = opts.manifest;

  // V2 run-scoped temporary unavailable sets:
  // - `runUnavailableGroups`: Google project groups (`projectQuotaGroupKey(p)`) that returned quota/rate-limit/5xx in THIS run.
  // - `runUnavailableProjectIds`: Individual key entries (`p.id`) that returned auth/Keychain errors in THIS run.
  // Automatically reset on every new `runAudioQueue` invocation!
  const runUnavailableGroups = new Set<string>();
  const runUnavailableProjectIds = new Set<string>();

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

  let lastProjectErrorMsg: string | undefined;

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

    // 3. Process this Gemini line using run-scoped project exclusions (`runUnavailableGroups` & `runUnavailableProjectIds`).
    let transientAttempts = 0;
    let lineSwitchAttempts = 0;
    let lineFinished = false;

    while (!lineFinished) {
      if (shouldPause() || shouldStop()) {
        return finishCancelledOrPaused();
      }

      projects = loadGeminiProjects(opts.settings);
      const selected = selectAvailableProject(projects, nowMs(), {
        preferredId: state.activeProjectId,
        excludeIds: runUnavailableProjectIds,
        excludeGroupKeys: runUnavailableGroups,
      });

      if (!selected) {
        const enabledProjects = projects.filter((p) => p.enabled && p.status !== "disabled");
        const hasAnyEnabled = enabledProjects.length > 0;
        const allFailedByAuthInRun =
          hasAnyEnabled &&
          runUnavailableGroups.size === 0 &&
          enabledProjects.every((p) => runUnavailableProjectIds.has(p.id));
        state.status = "paused";
        state.activeProjectId = undefined;
        state.activeProjectName = undefined;
        state.activeLineId = undefined;
        state.nextAllowedAt = undefined;
        state.currentRequestState = "idle";
        if (lastProjectErrorMsg) {
          state.pauseReason = lastProjectErrorMsg;
        }
        if (!hasAnyEnabled) {
          state.pauseCode = "no_projects";
        } else if (allFailedByAuthInRun) {
          state.pauseCode = "auth_failed";
        } else {
          state.pauseCode = "all_projects_cooldown";
        }
        await persistAndNotify();
        emit({
          type: "queue_finished",
          lineId,
          queueStatus: "paused",
          pauseCode: state.pauseCode,
          message: `Queue paused (${state.pauseCode}): all independent Gemini projects unavailable in this run${lastProjectErrorMsg ? ` — ${lastProjectErrorMsg}` : ""}`,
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

      if (lineSwitchAttempts > 0 || transientAttempts > 0) {
        emit({
          type: "line_retry",
          lineId,
          engine: "gemini",
          projectId: selected.id,
          projectName: selected.name,
          attempt: lineSwitchAttempts + transientAttempts + 1,
          message: `Retrying line ${lineId} via project "${selected.name}" (${selected.id})`,
        });
      }

      // Enforce global rolling RPM / inter-request spacing BEFORE every Gemini TTS request.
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

      state.currentRequestState = lineSwitchAttempts > 0 || transientAttempts > 0 ? "retrying" : "synthesizing";
      state.nextAllowedAt = undefined;
      await persistAndNotify();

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
          retryAfterSec: ttsErr.retryAfterSec,
          message: `Error on line ${lineId} via project "${selected.name}" [code=${ttsErr.code}, scope=${scope}${ttsErr.status ? `, http=${ttsErr.status}` : ""}]: ${safeMsg}`,
        });

        // A. Line-specific error (400/404 bad_request, empty audio, content block, invalid WAV):
        // Never penalize the API key and never rotate projects — mark this line failed and continue.
        if (scope === "bad_request" || scope === "line_error") {
          state.failedLines[lineId] = safeMsg;
          state.pendingLineIds.shift();
          state.currentRequestState = "idle";
          lineFinished = true;
          await persistAndNotify();
          continue;
        }

        // B. Local project auth/Keychain error (401, missing key, or project-scoped 403):
        // Record diagnostic auth_error, mark this key unavailable in the current run, and switch to next candidate.
        if (scope === "project_auth") {
          projects = recordProjectAuthFailure(opts.settings, selected.id, nowMs(), safeMsg);
          lastProjectErrorMsg = safeMsg;
          runUnavailableProjectIds.add(selected.id);
          lineSwitchAttempts += 1;
          transientAttempts = 0;
          state.activeProjectId = undefined;
          state.activeProjectName = undefined;
          const nextProj = selectAvailableProject(projects, nowMs(), {
            excludeIds: runUnavailableProjectIds,
            excludeGroupKeys: runUnavailableGroups,
          });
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
              : `Project "${selected.name}" failed authentication; no more available projects in this run`,
          });
          await persistAndNotify();
          continue;
        }

        // C. Per-project quota exhaustion (HTTP 429 daily / free-tier / project quota):
        // Record diagnostic-only quota info (NO blocking cooldownUntil) and mark the entire Google project group
        // unavailable for the remainder of THIS run so sibling keys and subsequent lines do not re-hit it.
        if (scope === "project_quota") {
          const diag = recordProjectQuotaFailure(opts.settings, selected.id, nowMs(), safeMsg, ttsErr.retryAfterSec);
          projects = diag.projects;
          lastProjectErrorMsg = safeMsg;
          runUnavailableGroups.add(projectQuotaGroupKey(selected));
          lineSwitchAttempts += 1;
          transientAttempts = 0;
          state.activeProjectId = undefined;
          state.activeProjectName = undefined;
          const nextProj = selectAvailableProject(projects, nowMs(), {
            excludeIds: runUnavailableProjectIds,
            excludeGroupKeys: runUnavailableGroups,
          });
          emit({
            type: "project_switched",
            lineId,
            projectId: selected.id,
            projectName: selected.name,
            nextProjectId: nextProj?.id,
            nextProjectName: nextProj?.name,
            errorScope: scope,
            retryAfterSec: ttsErr.retryAfterSec,
            message: nextProj
              ? `Project group "${selected.name}" quota exhausted for this run; switching to "${nextProj.name}"`
              : `Project group "${selected.name}" quota exhausted; all independent projects tried in this run`,
          });
          await persistAndNotify();
          continue;
        }

        // D. Per-minute / per-second rate limit (HTTP 429 RPM/TPM/RPS):
        // If another independent Google project group is available in this run, exclude this group for the run
        // and switch immediately without waiting. Otherwise perform bounded short backoff retries (max 120s).
        if (scope === "rate_limit") {
          const selectedGroup = projectQuotaGroupKey(selected);
          const candidateGroupsExcluded = new Set(runUnavailableGroups);
          candidateGroupsExcluded.add(selectedGroup);
          const nextProj = selectAvailableProject(projects, nowMs(), {
            excludeIds: runUnavailableProjectIds,
            excludeGroupKeys: candidateGroupsExcluded,
          });

          if (nextProj) {
            const diag = recordProjectRateLimitFailure(opts.settings, selected.id, nowMs(), safeMsg, ttsErr.retryAfterSec);
            projects = diag.projects;
            lastProjectErrorMsg = safeMsg;
            runUnavailableGroups.add(selectedGroup);
            lineSwitchAttempts += 1;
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
              retryAfterSec: ttsErr.retryAfterSec,
              message: `Project "${selected.name}" hit RPM/TPM limit; switching to independent project "${nextProj.name}"`,
            });
            await persistAndNotify();
            continue;
          }

          transientAttempts += 1;
          const rawBackoffSec = ttsErr.retryAfterSec ?? baseBackoffSec * Math.pow(2, transientAttempts - 1);
          if (transientAttempts > maxTransientRetries || rawBackoffSec > MAX_GLOBAL_COOLDOWN_SEC) {
            const diag = recordProjectRateLimitFailure(opts.settings, selected.id, nowMs(), safeMsg, ttsErr.retryAfterSec);
            projects = diag.projects;
            state.failedLines[lineId] = safeMsg;
            state.status = "paused";
            state.pauseCode = "rate_limit";
            state.pauseReason = safeMsg;
            state.activeProjectId = undefined;
            state.activeProjectName = undefined;
            state.activeLineId = undefined;
            state.nextAllowedAt = undefined;
            state.currentRequestState = "idle";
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
        if (scope === "transient") {
          transientAttempts += 1;
          const rawBackoffSec = ttsErr.retryAfterSec ?? baseBackoffSec * Math.pow(2, transientAttempts - 1);
          if (transientAttempts > maxTransientRetries || rawBackoffSec > MAX_GLOBAL_COOLDOWN_SEC) {
            if (ttsErr.code !== "network") {
              const selectedGroup = projectQuotaGroupKey(selected);
              const candidateGroupsExcluded = new Set(runUnavailableGroups);
              candidateGroupsExcluded.add(selectedGroup);
              const nextProj = selectAvailableProject(projects, nowMs(), {
                excludeIds: runUnavailableProjectIds,
                excludeGroupKeys: candidateGroupsExcluded,
              });
              if (nextProj) {
                runUnavailableGroups.add(selectedGroup);
                lineSwitchAttempts += 1;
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
            state.nextAllowedAt = undefined;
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
        state.status = "paused";
        state.pauseCode = "account_or_model_limit";
        state.pauseReason = safeMsg;
        state.activeProjectId = undefined;
        state.activeProjectName = undefined;
        state.activeLineId = undefined;
        state.nextAllowedAt = undefined;
        state.currentRequestState = "idle";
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
 * Executes a single Gemini TTS request (such as voice preview) through the V2 project manager:
 * tries all enabled projects fresh in rotation order (ignoring old cooldowns), skips sibling keys
 * of the same `googleProjectId` on quota failure, and enforces `GlobalGeminiRateLimiter`.
 */
export async function synthesizeGeminiTtsDirect(
  opts: DirectGeminiTtsOptions,
): Promise<{ wavBytes: Uint8Array; project: GeminiApiProject }> {
  if (isProjectCheckRunning()) {
    throw new TtsBusyError();
  }
  activeDirectTtsCount += 1;
  try {
    const nowMs = opts.nowMs ?? (() => Date.now());
    const nowIso = () => new Date(nowMs()).toISOString();
    const sleep = opts.sleep ?? defaultSleep;
    const rateLimiter = new GlobalGeminiRateLimiter(opts.settings);
    rateLimiter.clearTransientCooldown(nowMs());

    await migrateLegacyGeminiKey(opts.secrets, opts.settings, { now: nowIso });
    const triedProjectIds = new Set<string>();
    const triedGroups = new Set<string>();

    while (true) {
      if (opts.signal?.aborted) throw new TtsCancelled();

      const projects = loadGeminiProjects(opts.settings);
      const selected = selectAvailableProject(projects, nowMs(), {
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
          recordProjectAuthFailure(opts.settings, selected.id, nowMs(), safeMsg);
          triedProjectIds.add(selected.id);
          continue;
        }

        if (scope === "project_quota") {
          recordProjectQuotaFailure(opts.settings, selected.id, nowMs(), safeMsg, ttsErr.retryAfterSec);
          triedGroups.add(projectQuotaGroupKey(selected));
          continue;
        }

        if (scope === "rate_limit") {
          const selectedGroup = projectQuotaGroupKey(selected);
          const nextExcludedGroups = new Set(triedGroups);
          nextExcludedGroups.add(selectedGroup);
          const alt = selectAvailableProject(loadGeminiProjects(opts.settings), nowMs(), {
            excludeIds: triedProjectIds,
            excludeGroupKeys: nextExcludedGroups,
          });
          recordProjectRateLimitFailure(opts.settings, selected.id, nowMs(), safeMsg, ttsErr.retryAfterSec);
          if (alt) {
            triedGroups.add(selectedGroup);
            continue;
          }
          throw new TtsError(ttsErr.code, safeMsg, ttsErr.status, ttsErr.retryAfterSec, scope);
        }

        throw new TtsError(ttsErr.code, safeMsg, ttsErr.status, ttsErr.retryAfterSec, scope);
      }
    }
  } finally {
    activeDirectTtsCount = Math.max(0, activeDirectTtsCount - 1);
  }
}
