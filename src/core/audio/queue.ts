import type { AppSettings, Secrets } from "../../platform/types";
import type { Analysis } from "../analysis/types";
import { join, type FileSystem } from "../fs";
import type { ProjectRepository } from "../repository";
import { computeTtsCacheKey, isLineAudioFresh, resolveVoiceEngine } from "./cache";
import { resolveVoiceForLine, synthesizeLine } from "./engine";
import {
  earliestCooldownEndMs,
  GlobalGeminiRateLimiter,
  migrateLegacyGeminiKey,
  putProjectOnCooldown,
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
    currentRequestState: "idle",
    activeLineId: undefined,
    updatedAt: nowIso,
  };
}

function classifyErrorScope(e: TtsError): TtsErrorScope {
  if (e.errorScope) return e.errorScope;
  if (e.status === 401 || e.code === "no_key") return "project_auth";
  if (e.status === 403 || e.code === "auth") return "account_or_model";
  if (e.status === 429 || e.code === "quota") return "account_or_model";
  if (e.code === "server" || e.code === "network") return "transient";
  if (e.code === "bad_request") return "bad_request";
  return "account_or_model";
}

function makeQueueId(nowMs: number): string {
  return `q_${nowMs.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * Executes or resumes a persistent, sequential TTS queue with:
 * - Global persistent rate limiting across all Gemini TTS projects and app restarts;
 * - Adaptive per-project rotation without artificial request caps (progressive 15 → 30 → 60 → 120 → 240 min cooldown on confirmed project quota 429);
 * - Strict error classification (never rotates around global account/org/model/billing limits);
 * - Immediate per-line WAV + manifest + queue persistence;
 * - Complete independence of local Piper lines from Gemini keys and rate limits.
 */
export async function runAudioQueue(opts: RunAudioQueueOptions): Promise<RunAudioQueueResult> {
  const nowMs = opts.nowMs ?? (() => Date.now());
  const nowIso = () => new Date(nowMs()).toISOString();
  const sleep = opts.sleep ?? defaultSleep;
  const maxTransientRetries = opts.maxTransientRetries ?? 3;
  const baseBackoffSec = opts.baseBackoffSec ?? 5;
  const rateLimiter = new GlobalGeminiRateLimiter(opts.settings);

  // Ensure legacy single key is migrated automatically without user re-entry.
  let projects = await migrateLegacyGeminiKey(opts.secrets, opts.settings, { now: nowIso });
  let manifest = opts.manifest;

  let state: AudioQueueState;
  if (opts.resumeState) {
    state = {
      ...opts.resumeState,
      lineIds: [...opts.resumeState.lineIds],
      completedLineIds: [...opts.resumeState.completedLineIds],
      pendingLineIds: [...opts.resumeState.pendingLineIds],
      failedLines: { ...opts.resumeState.failedLines },
      status: "running",
      pauseCode: undefined,
      pauseReason: undefined,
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

  const persistAndNotify = async () => {
    state.updatedAt = nowIso();
    await opts.repo.saveAudioQueue(opts.dir, state);
    await opts.onUpdate?.({ ...state, failedLines: { ...state.failedLines } }, manifest, projects);
  };

  await persistAndNotify();
  if (state.pendingLineIds.length === 0) {
    state.status = "completed";
    state.currentRequestState = "idle";
    state.activeLineId = undefined;
    await persistAndNotify();
    return { state, manifest, projects };
  }

  const shouldStop = () => Boolean(opts.control?.isStopped() || opts.control?.signal?.aborted);
  const shouldPause = () => Boolean(opts.control?.isPaused());

  while (state.pendingLineIds.length > 0) {
    if (shouldStop()) {
      state.status = "stopped";
      state.currentRequestState = "idle";
      state.activeLineId = undefined;
      await persistAndNotify();
      return { state, manifest, projects };
    }
    if (shouldPause()) {
      state.status = "paused";
      state.pauseCode = "user_paused";
      state.currentRequestState = "idle";
      state.activeLineId = undefined;
      await persistAndNotify();
      return { state, manifest, projects };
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
          signal: opts.control?.signal,
          now: nowIso,
        });
        manifest = res.manifest;
        state.pendingLineIds.shift();
        if (!state.completedLineIds.includes(lineId)) state.completedLineIds.push(lineId);
        delete state.failedLines[lineId];
        state.currentRequestState = "idle";
        await persistAndNotify();
        continue;
      } catch (e) {
        if (e instanceof TtsCancelled || shouldStop()) {
          state.status = "stopped";
          state.currentRequestState = "idle";
          await persistAndNotify();
          return { state, manifest, projects };
        }
        const msg = sanitizeLogText(e instanceof Error ? e.message : String(e));
        state.failedLines[lineId] = msg;
        state.status = "paused";
        state.pauseCode = e instanceof PiperError ? "piper_error" : "error";
        state.pauseReason = msg;
        state.currentRequestState = "idle";
        await persistAndNotify();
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

    // 3. Process this Gemini line with bounded retries & project rotation where permitted.
    const triedProjectIds = new Set<string>();
    let transientAttempts = 0;
    let lineFinished = false;

    while (!lineFinished) {
      if (shouldStop()) {
        state.status = "stopped";
        state.currentRequestState = "idle";
        await persistAndNotify();
        return { state, manifest, projects };
      }
      if (shouldPause()) {
        state.status = "paused";
        state.pauseCode = "user_paused";
        state.currentRequestState = "idle";
        await persistAndNotify();
        return { state, manifest, projects };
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
        state.currentRequestState = "idle";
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
        return { state, manifest, projects };
      }

      state.activeProjectId = selected.id;
      state.activeProjectName = selected.name;

      // Enforce global persistent rate limit BEFORE every Gemini TTS request.
      const nextAllowedMs = rateLimiter.getNextAllowedAtMs(nowMs());
      if (nextAllowedMs > nowMs()) {
        state.currentRequestState = "waiting_rate_limit";
        state.nextAllowedAt = new Date(nextAllowedMs).toISOString();
        await persistAndNotify();
        try {
          await sleep(nextAllowedMs - nowMs(), opts.control?.signal);
        } catch (e) {
          if (e instanceof TtsCancelled || shouldStop()) {
            state.status = "stopped";
            state.currentRequestState = "idle";
            await persistAndNotify();
            return { state, manifest, projects };
          }
          throw e;
        }
        if (shouldStop()) {
          state.status = "stopped";
          state.currentRequestState = "idle";
          await persistAndNotify();
          return { state, manifest, projects };
        }
        if (shouldPause()) {
          state.status = "paused";
          state.pauseCode = "user_paused";
          state.currentRequestState = "idle";
          await persistAndNotify();
          return { state, manifest, projects };
        }
      }

      state.currentRequestState = transientAttempts > 0 ? "retrying" : "synthesizing";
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
          signal: opts.control?.signal,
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
        await persistAndNotify();
      } catch (e) {
        if (e instanceof TtsCancelled || shouldStop()) {
          state.status = "stopped";
          state.currentRequestState = "idle";
          await persistAndNotify();
          return { state, manifest, projects };
        }

        const ttsErr =
          e instanceof TtsError
            ? e
            : new TtsError("unknown", sanitizeLogText(e instanceof Error ? e.message : String(e)));
        const safeMsg = sanitizeLogText(ttsErr.message);
        const scope = classifyErrorScope(ttsErr);

        // A. Invalid request (400/404): never retry.
        if (scope === "bad_request") {
          state.failedLines[lineId] = safeMsg;
          state.pendingLineIds.shift();
          state.currentRequestState = "idle";
          lineFinished = true;
          await persistAndNotify();
          continue;
        }

        // B. Confirmed local project auth issue (401 or local 403): disable this project and switch.
        if (scope === "project_auth") {
          projects = updateGeminiProject(opts.settings, selected.id, {
            status: "auth_error",
            lastError: safeMsg,
          });
          triedProjectIds.add(selected.id);
          state.activeProjectId = undefined;
          state.activeProjectName = undefined;
          await persistAndNotify();
          continue;
        }

        // C. Confirmed per-project quota exhaustion: apply progressive adaptive cooldown (or Retry-After) and switch.
        if (scope === "project_quota") {
          const cd = putProjectOnCooldown(opts.settings, selected.id, nowMs(), safeMsg, ttsErr.retryAfterSec);
          projects = cd.projects;
          triedProjectIds.add(selected.id);
          state.activeProjectId = undefined;
          state.activeProjectName = undefined;
          await persistAndNotify();
          continue;
        }

        // D. Global account / organization / model / billing / ambiguous 429 or 403:
        // NEVER rotate around this restriction. Pause the entire queue and preserve progress.
        if (scope === "account_or_model") {
          state.status = "paused";
          state.pauseCode = "account_or_model_limit";
          state.pauseReason = safeMsg;
          state.currentRequestState = "idle";
          if (ttsErr.retryAfterSec) {
            const until = rateLimiter.applyGlobalCooldown(nowMs(), ttsErr.retryAfterSec);
            state.nextAllowedAt = new Date(until).toISOString();
          }
          await persistAndNotify();
          return { state, manifest, projects };
        }

        // E. Temporary rate limit (429 RPM/RPS) or transient 5xx/network error:
        // Wait Retry-After or exponential backoff, up to `maxTransientRetries` times (no infinite retries).
        if (scope === "rate_limit" || scope === "transient") {
          transientAttempts += 1;
          if (transientAttempts > maxTransientRetries) {
            state.failedLines[lineId] = safeMsg;
            state.status = "paused";
            state.pauseCode = scope === "rate_limit" ? "rate_limit" : "transient_exhausted";
            state.pauseReason = safeMsg;
            state.currentRequestState = "idle";
            await persistAndNotify();
            return { state, manifest, projects };
          }
          const backoffSec = ttsErr.retryAfterSec ?? baseBackoffSec * Math.pow(2, transientAttempts - 1);
          const until = rateLimiter.applyGlobalCooldown(nowMs(), backoffSec);
          state.currentRequestState = "retrying";
          state.nextAllowedAt = new Date(until).toISOString();
          await persistAndNotify();
          continue;
        }

        // F. Any other error (format/empty/unknown): pause queue without infinite retries.
        state.failedLines[lineId] = safeMsg;
        state.status = "paused";
        state.pauseCode = "error";
        state.pauseReason = safeMsg;
        state.currentRequestState = "idle";
        await persistAndNotify();
        return { state, manifest, projects };
      }
    }
  }

  state.status = "completed";
  state.currentRequestState = "idle";
  state.activeLineId = undefined;
  state.nextAllowedAt = undefined;
  await persistAndNotify();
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
      const wavBytes = await opts.transport.synthesize({
        model: opts.model,
        text: opts.text,
        voice: opts.voice,
        style: opts.style,
        sampleRate: opts.sampleRate,
        secretName: selected.secretName,
      });
      recordProjectTtsSuccess(opts.settings, selected.id, nowMs());
      return { wavBytes, project: selected };
    } catch (e) {
      if (e instanceof TtsCancelled || opts.signal?.aborted) throw new TtsCancelled();

      const ttsErr =
        e instanceof TtsError
          ? e
          : new TtsError("unknown", sanitizeLogText(e instanceof Error ? e.message : String(e)));
      const safeMsg = sanitizeLogText(ttsErr.message);
      const scope = classifyErrorScope(ttsErr);

      if (scope === "project_auth") {
        updateGeminiProject(opts.settings, selected.id, {
          status: "auth_error",
          lastError: safeMsg,
        });
        triedProjectIds.add(selected.id);
        continue;
      }

      if (scope === "project_quota") {
        putProjectOnCooldown(opts.settings, selected.id, nowMs(), safeMsg, ttsErr.retryAfterSec);
        triedProjectIds.add(selected.id);
        continue;
      }

      if (scope === "account_or_model" || scope === "rate_limit") {
        if (ttsErr.retryAfterSec) {
          rateLimiter.applyGlobalCooldown(nowMs(), ttsErr.retryAfterSec);
        }
        throw new TtsError(ttsErr.code, safeMsg, ttsErr.status, ttsErr.retryAfterSec, scope);
      }

      throw new TtsError(ttsErr.code, safeMsg, ttsErr.status, ttsErr.retryAfterSec, scope);
    }
  }
}
