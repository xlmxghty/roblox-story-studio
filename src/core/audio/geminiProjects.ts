import type { AppSettings, SecretName, Secrets } from "../../platform/types";
import { raceWithAbort } from "./engine";
import {
  DEFAULT_TTS_MODEL,
  DEFAULT_TTS_SAMPLE_RATE,
  TtsCancelled,
  TtsError,
  type TtsErrorScope,
  type TtsTransport,
} from "./types";
import { parseWav } from "./wav";

export const GEMINI_PROJECTS_SETTINGS_KEY = "geminiTtsProjects";
export const GEMINI_RATE_LIMIT_SETTINGS_KEY = "geminiTtsRateLimit";
export const GEMINI_RATE_STATE_SETTINGS_KEY = "geminiTtsRateState";
export const GEMINI_LEGACY_DISMISSED_SETTINGS_KEY = "geminiTtsLegacyDismissed";

/** Minimal 2-character transcript used ONLY when the user explicitly clicks "Check projects". */
export const MINIMAL_TTS_PROBE_TEXT = "Ok";
export const MINIMAL_TTS_PROBE_VOICE = "Kore";

export type GeminiProjectStatus =
  | "available"
  | "quota_exhausted"
  | "rate_limited"
  | "auth_error"
  | "unavailable"
  | "needs_check"
  | "disabled";

export type GeminiProjectCheckCategory =
  | "available"
  | "quota_exhausted"
  | "rate_limited"
  | "auth_error"
  | "connection_error"
  | "unknown_error";

export class TtsBusyError extends Error {
  readonly code = "tts_busy";
  constructor(message = "Cannot check Gemini projects while TTS generation is active") {
    super(message);
    this.name = "TtsBusyError";
  }
}

export interface GeminiApiProject {
  id: string;
  name: string;
  /**
   * Optional Google AI Studio / GCP Project identifier (e.g. `my-project-123`).
   * Multiple keys sharing the same non-empty `googleProjectId` belong to one independent Google project group
   * and are NEVER probed or retried as separate quotas.
   */
  googleProjectId?: string;
  /** Keychain secret name (`"gemini_api_key"` for migrated legacy key, or `"gemini_api_key_<id>"`). */
  secretName: SecretName;
  /** Masked preview like `AIza…x9fQ`. Full API keys are NEVER stored here. */
  maskedKey: string;
  enabled: boolean;
  /**
   * Diagnostic status from the most recent synthesis attempt or manual check.
   * V2 rule: persisted statuses (`quota_exhausted`, `rate_limited`, `auth_error`, `unavailable`) and
   * legacy `cooldownUntil` timestamps NEVER block a new queue run from trying an enabled project.
   */
  status: GeminiProjectStatus;
  /** Informational count of confirmed successful Gemini TTS requests for this project. */
  successfulRequestsInCycle: number;
  /** Diagnostic count of consecutive quota (429) responses since the last successful request. */
  consecutiveQuotaHits: number;
  /** Legacy/diagnostic timestamp field; retained for compatibility only and NEVER blocks selection. */
  cooldownUntil?: string;
  /** Diagnostic ISO timestamp of the most recent error on this project. */
  lastErrorAt?: string;
  /** Diagnostic Retry-After hint (seconds) from the server's last quota/rate-limit response (non-blocking). */
  lastRetryAfterSec?: number;
  /** Diagnostic sanitized error message from the most recent failure. */
  lastError?: string;
  /** ISO timestamp of the most recent manual check ("Проверить проекты"). */
  lastCheckedAt?: string;
  /** Diagnostic category from the most recent manual check. */
  lastCheckCategory?: GeminiProjectCheckCategory;
  createdAt: string;
}

export interface GeminiRateLimitConfig {
  /** Global max Gemini TTS requests in a rolling 60-second window (default: 3). */
  maxRequestsPerMinute: number;
  /** Global minimum interval in seconds between consecutive Gemini TTS requests (default: 20). */
  minIntervalSec: number;
}

export const DEFAULT_GEMINI_RATE_LIMIT: GeminiRateLimitConfig = {
  maxRequestsPerMinute: 3,
  minIntervalSec: 20,
};

/**
 * Maximum in-run transient backoff (in seconds) allowed inside a single active retry loop.
 * Persisted `globalCooldownUntilMs` values from previous runs NEVER block starting a new run.
 */
export const MAX_GLOBAL_COOLDOWN_SEC = 120;

export interface GeminiRateLimiterState {
  /** Timestamps (epoch ms) of recent Gemini TTS requests within the rolling 60s window. */
  recentRequestTimestampsMs: number[];
  /** Timestamp (epoch ms) of the most recent Gemini TTS request. */
  lastRequestAtMs: number | null;
  /** Transient backoff timestamp (epoch ms) used only within an active single-project retry loop. */
  globalCooldownUntilMs: number | null;
}

/** Masks an API key without ever exposing its middle characters. */
export function maskApiKey(raw: string): string {
  const s = raw.trim();
  const chars = [...s];
  if (chars.length <= 8) return "****";
  return `${chars.slice(0, 4).join("")}…${chars.slice(-4).join("")}`;
}

/** Strips any Google API key pattern (`AIza...`) or known secret values from logs and error strings. */
export function sanitizeLogText(text: string, knownSecrets: string[] = []): string {
  let out = text.replace(/AIza[0-9A-Za-z_-]{16,}/g, "[REDACTED]");
  for (const s of knownSecrets) {
    const trimmed = s.trim();
    if (trimmed.length >= 6 && out.includes(trimmed)) {
      out = out.split(trimmed).join("[REDACTED]");
    }
  }
  return out;
}

export function normalizeRateLimitConfig(cfg?: Partial<GeminiRateLimitConfig>): GeminiRateLimitConfig {
  const rpmRaw = Number(cfg?.maxRequestsPerMinute ?? DEFAULT_GEMINI_RATE_LIMIT.maxRequestsPerMinute);
  const intRaw = Number(cfg?.minIntervalSec ?? DEFAULT_GEMINI_RATE_LIMIT.minIntervalSec);
  return {
    maxRequestsPerMinute: Number.isFinite(rpmRaw) ? Math.max(1, Math.min(60, Math.round(rpmRaw))) : 3,
    minIntervalSec: Number.isFinite(intRaw) ? Math.max(0, Math.min(300, Math.round(intRaw))) : 20,
  };
}

export function loadRateLimitConfig(settings: AppSettings): GeminiRateLimitConfig {
  const raw = settings.get(GEMINI_RATE_LIMIT_SETTINGS_KEY);
  if (!raw) return { ...DEFAULT_GEMINI_RATE_LIMIT };
  try {
    return normalizeRateLimitConfig(JSON.parse(raw) as Partial<GeminiRateLimitConfig>);
  } catch {
    return { ...DEFAULT_GEMINI_RATE_LIMIT };
  }
}

export function saveRateLimitConfig(settings: AppSettings, cfg: Partial<GeminiRateLimitConfig>): GeminiRateLimitConfig {
  const normalized = normalizeRateLimitConfig(cfg);
  settings.set(GEMINI_RATE_LIMIT_SETTINGS_KEY, JSON.stringify(normalized));
  return normalized;
}

function isProject(x: unknown): x is GeminiApiProject {
  if (typeof x !== "object" || x === null) return false;
  const o = x as Record<string, unknown>;
  return (
    typeof o.id === "string" &&
    typeof o.name === "string" &&
    typeof o.secretName === "string" &&
    typeof o.maskedKey === "string" &&
    typeof o.enabled === "boolean" &&
    typeof o.status === "string"
  );
}

/** Normalizes a project's grouping key so multiple keys of the same Google AI Studio Project share one group. */
export function projectQuotaGroupKey(p: Pick<GeminiApiProject, "id" | "googleProjectId">): string {
  const gid = p.googleProjectId?.trim().toLowerCase();
  return gid ? `gcp:${gid}` : `id:${p.id}`;
}

export function loadGeminiProjects(settings: AppSettings): GeminiApiProject[] {
  const raw = settings.get(GEMINI_PROJECTS_SETTINGS_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isProject).map((p) => {
      const consecutiveQuotaHits =
        typeof p.consecutiveQuotaHits === "number" && Number.isFinite(p.consecutiveQuotaHits)
          ? Math.max(0, Math.floor(p.consecutiveQuotaHits))
          : 0;
      const successfulRequestsInCycle =
        typeof p.successfulRequestsInCycle === "number" && Number.isFinite(p.successfulRequestsInCycle)
          ? Math.max(0, Math.floor(p.successfulRequestsInCycle))
          : 0;
      const normalizedStatus: GeminiProjectStatus = !p.enabled ? "disabled" : p.status === "disabled" ? "needs_check" : p.status;
      return {
        ...p,
        successfulRequestsInCycle,
        consecutiveQuotaHits,
        status: normalizedStatus,
      };
    });
  } catch {
    return [];
  }
}

export function saveGeminiProjects(settings: AppSettings, projects: GeminiApiProject[]): void {
  // Never persist raw API keys; sanitize any error strings before saving.
  const safe = projects.map((p) => ({
    ...p,
    lastError: p.lastError ? sanitizeLogText(p.lastError) : undefined,
  }));
  settings.set(GEMINI_PROJECTS_SETTINGS_KEY, JSON.stringify(safe));
}

function makeProjectId(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `p_${Date.now().toString(36)}_${rand}`;
}

/**
 * Safely migrates a legacy single `"gemini_api_key"` stored in Keychain into the projects list
 * without asking the user to re-enter the key and without modifying the Keychain entry.
 */
export async function migrateLegacyGeminiKey(
  secrets: Secrets,
  settings: AppSettings,
  opts?: { defaultName?: string; now?: () => string },
): Promise<GeminiApiProject[]> {
  const existing = loadGeminiProjects(settings);
  if (existing.length > 0) return existing;
  if (settings.get(GEMINI_LEGACY_DISMISSED_SETTINGS_KEY) === "1") return [];

  const hasLegacy = await secrets.has("gemini_api_key").catch(() => false);
  if (!hasLegacy) return [];

  const masked = (await secrets.mask?.("gemini_api_key").catch(() => null)) ?? "••••";
  const ts = (opts?.now ?? (() => new Date().toISOString()))();
  const migrated: GeminiApiProject = {
    id: "legacy_default",
    name: opts?.defaultName ?? "Default project",
    secretName: "gemini_api_key",
    maskedKey: masked,
    enabled: true,
    status: "needs_check",
    successfulRequestsInCycle: 0,
    consecutiveQuotaHits: 0,
    createdAt: ts,
  };
  const next = [migrated];
  saveGeminiProjects(settings, next);
  return next;
}

export async function addGeminiProject(
  secrets: Secrets,
  settings: AppSettings,
  input: { name: string; apiKey: string; googleProjectId?: string },
  now: () => string = () => new Date().toISOString(),
): Promise<GeminiApiProject> {
  const trimmedKey = input.apiKey.trim();
  if (!trimmedKey) throw new Error("API key must not be empty");
  const list = loadGeminiProjects(settings);
  const id = makeProjectId();
  const secretName: SecretName = `gemini_api_key_${id}`;
  await secrets.set(secretName, trimmedKey);

  const label = input.name.trim() || `Project ${list.length + 1}`;
  const gid = input.googleProjectId?.trim() || undefined;
  const sibling = gid ? list.find((p) => p.googleProjectId?.trim().toLowerCase() === gid.toLowerCase()) : undefined;

  const nowIso = now();
  const project: GeminiApiProject = {
    id,
    name: label,
    googleProjectId: gid,
    secretName,
    maskedKey: maskApiKey(trimmedKey),
    enabled: true,
    status: "needs_check",
    successfulRequestsInCycle: sibling?.successfulRequestsInCycle ?? 0,
    consecutiveQuotaHits: sibling?.consecutiveQuotaHits ?? 0,
    createdAt: nowIso,
  };
  saveGeminiProjects(settings, [...list, project]);
  return project;
}

export async function removeGeminiProject(
  secrets: Secrets,
  settings: AppSettings,
  projectId: string,
): Promise<GeminiApiProject[]> {
  const list = loadGeminiProjects(settings);
  const target = list.find((p) => p.id === projectId);
  if (target) {
    if (target.secretName === "gemini_api_key") {
      // Never delete the legacy Keychain secret `gemini_api_key`: it is still used by
      // Gemini Story Generation and analysis. Only detach it from the TTS projects list.
      settings.set(GEMINI_LEGACY_DISMISSED_SETTINGS_KEY, "1");
    } else {
      await secrets.remove(target.secretName);
    }
  }
  const next = list.filter((p) => p.id !== projectId);
  saveGeminiProjects(settings, next);
  return next;
}

export function updateGeminiProject(
  settings: AppSettings,
  projectId: string,
  patch: Partial<Omit<GeminiApiProject, "id" | "secretName" | "maskedKey" | "createdAt">>,
): GeminiApiProject[] {
  const list = loadGeminiProjects(settings);
  const next = list.map((p) => {
    if (p.id !== projectId) return p;
    const updated: GeminiApiProject = { ...p, ...patch };
    if (patch.enabled === false) {
      updated.status = "disabled";
    } else if (patch.enabled === true && p.status === "disabled") {
      updated.status = "needs_check";
    }
    return updated;
  });
  saveGeminiProjects(settings, next);
  return next;
}

/**
 * Applies a diagnostic state update to the target project AND any sibling keys that share the same
 * `googleProjectId`.
 */
export function applyProjectGroupQuotaState(
  settings: AppSettings,
  projectId: string,
  updater: (p: GeminiApiProject) => Partial<GeminiApiProject>,
): GeminiApiProject[] {
  const list = loadGeminiProjects(settings);
  const target = list.find((p) => p.id === projectId);
  if (!target) return list;
  const groupKey = projectQuotaGroupKey(target);
  const next = list.map((p) => {
    if (projectQuotaGroupKey(p) !== groupKey) return p;
    return { ...p, ...updater(p) };
  });
  saveGeminiProjects(settings, next);
  return next;
}

/**
 * Records one confirmed successful TTS request for `projectId` (and any sibling keys of the same
 * Google AI Studio Project). Resets `consecutiveQuotaHits` back to 0 and clears previous error diagnostics.
 */
export function recordProjectTtsSuccess(
  settings: AppSettings,
  projectId: string,
  _nowMs?: number,
): { projects: GeminiApiProject[] } {
  const projects = applyProjectGroupQuotaState(settings, projectId, (p) => ({
    status: p.enabled ? "available" : "disabled",
    successfulRequestsInCycle: p.successfulRequestsInCycle + 1,
    consecutiveQuotaHits: 0,
    cooldownUntil: undefined,
    lastRetryAfterSec: undefined,
    lastError: undefined,
    lastCheckCategory: "available",
  }));

  return { projects };
}

/**
 * Records diagnostic quota-exhaustion metadata for `projectId` (and any sibling keys sharing `googleProjectId`).
 * V2 rule: NEVER writes a blocking `cooldownUntil` lock — every new queue run re-evaluates all enabled projects.
 */
export function recordProjectQuotaFailure(
  settings: AppSettings,
  projectId: string,
  nowMs: number,
  reason: string,
  retryAfterSec?: number,
): { projects: GeminiApiProject[]; consecutiveQuotaHits: number } {
  const list = loadGeminiProjects(settings);
  const target = list.find((p) => p.id === projectId);
  const groupKey = target ? projectQuotaGroupKey(target) : undefined;
  const prevHits = groupKey
    ? list
        .filter((p) => projectQuotaGroupKey(p) === groupKey)
        .reduce((max, p) => Math.max(max, p.consecutiveQuotaHits ?? 0), 0)
    : 0;
  const nextHits = prevHits + 1;
  const errIso = new Date(nowMs).toISOString();
  const cleanRetry =
    typeof retryAfterSec === "number" && Number.isFinite(retryAfterSec) && retryAfterSec > 0
      ? Math.ceil(retryAfterSec)
      : undefined;
  const projects = applyProjectGroupQuotaState(settings, projectId, (p) => ({
    status: p.enabled ? "quota_exhausted" : "disabled",
    consecutiveQuotaHits: nextHits,
    cooldownUntil: undefined,
    lastErrorAt: errIso,
    lastRetryAfterSec: cleanRetry,
    lastError: sanitizeLogText(reason),
  }));
  return { projects, consecutiveQuotaHits: nextHits };
}

/**
 * Records diagnostic RPM/TPM rate-limit metadata for `projectId` (and any sibling keys sharing `googleProjectId`)
 * without incrementing `consecutiveQuotaHits` and without setting any blocking cooldown.
 */
export function recordProjectRateLimitFailure(
  settings: AppSettings,
  projectId: string,
  nowMs: number,
  reason: string,
  retryAfterSec?: number,
): { projects: GeminiApiProject[] } {
  const errIso = new Date(nowMs).toISOString();
  const cleanRetry =
    typeof retryAfterSec === "number" && Number.isFinite(retryAfterSec) && retryAfterSec > 0
      ? Math.ceil(retryAfterSec)
      : undefined;
  const projects = applyProjectGroupQuotaState(settings, projectId, (p) => ({
    status: p.enabled ? "rate_limited" : "disabled",
    cooldownUntil: undefined,
    lastErrorAt: errIso,
    lastRetryAfterSec: cleanRetry,
    lastError: sanitizeLogText(reason),
  }));
  return { projects };
}

/**
 * Records diagnostic authentication failure metadata for a specific key without permanently blocking future runs.
 */
export function recordProjectAuthFailure(
  settings: AppSettings,
  projectId: string,
  nowMs: number,
  reason: string,
): GeminiApiProject[] {
  return updateGeminiProject(settings, projectId, {
    status: "auth_error",
    cooldownUntil: undefined,
    lastErrorAt: new Date(nowMs).toISOString(),
    lastError: sanitizeLogText(reason),
  });
}

export interface SelectProjectOptions {
  /** Currently active working project ID within an ongoing run (preferred while it continues succeeding). */
  preferredId?: string;
  /** Run-scoped project IDs excluded during the current queue run (e.g. failed with auth_error in this run). */
  excludeIds?: ReadonlySet<string>;
  /** Run-scoped Google project group keys (`projectQuotaGroupKey(p)`) excluded during the current queue run. */
  excludeGroupKeys?: ReadonlySet<string>;
}

/**
 * Selects the next enabled candidate project in saved rotation order.
 * V2 architecture:
 * - Persisted `cooldownUntil` and quota/rate statuses (`quota_exhausted`, `rate_limited`, `unavailable`, `needs_check`)
 *   NEVER disqualify or reorder an enabled project on a new run!
 * - Keys with `status === "auth_error"` (invalid/revoked API key) remain eligible as fallback candidates
 *   if no non-auth-error project succeeds, so even transient Keychain/permission errors are never permanently deadlocked,
 *   while avoiding repeated 401 hits ahead of valid keys.
 * - Only `enabled === false` (`status === "disabled"`), `opts.excludeIds`, and `opts.excludeGroupKeys`
 *   (which hold temporary run-scoped failures for the current run only) exclude a project.
 */
export function selectAvailableProject(
  projects: GeminiApiProject[],
  _nowMs?: number,
  opts?: SelectProjectOptions,
): GeminiApiProject | null {
  const usable = projects.filter((p) => {
    if (!p.enabled || p.status === "disabled") return false;
    if (opts?.excludeIds?.has(p.id)) return false;
    if (opts?.excludeGroupKeys?.has(projectQuotaGroupKey(p))) return false;
    return true;
  });

  if (usable.length === 0) return null;

  if (opts?.preferredId) {
    const pref = usable.find((p) => p.id === opts.preferredId);
    if (pref) return pref;
  }

  const ordered = [
    ...usable.filter((p) => p.status !== "auth_error"),
    ...usable.filter((p) => p.status === "auth_error"),
  ];
  return ordered[0]!;
}

function stripUrls(s: string): string {
  return s.replace(/https?:\/\/\S+/gi, " ");
}

/** Classifies a probe error into both `TtsErrorScope` and one of the 6 user-facing check categories. */
export function classifyProbeError(rawErr: unknown): {
  ttsErr: TtsError;
  scope: TtsErrorScope;
  category: GeminiProjectCheckCategory;
} {
  const ttsErr =
    rawErr instanceof TtsError
      ? rawErr
      : new TtsError("unknown", sanitizeLogText(rawErr instanceof Error ? rawErr.message : String(rawErr)));

  if (ttsErr.code === "network") {
    return { ttsErr, scope: "transient", category: "connection_error" };
  }
  if (ttsErr.status === 401 || ttsErr.code === "no_key" || ttsErr.errorScope === "project_auth") {
    return { ttsErr, scope: "project_auth", category: "auth_error" };
  }

  const sig = stripUrls(ttsErr.message).toLowerCase();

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
    return {
      ttsErr,
      scope: isGlobal ? "account_or_model" : "project_auth",
      category: "auth_error",
    };
  }

  if (ttsErr.errorScope === "rate_limit") {
    return { ttsErr, scope: "rate_limit", category: "rate_limited" };
  }
  if (ttsErr.errorScope === "project_quota") {
    return { ttsErr, scope: "project_quota", category: "quota_exhausted" };
  }

  if (ttsErr.status === 429 || ttsErr.code === "quota") {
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
    if (isRpm) {
      return { ttsErr, scope: "rate_limit", category: "rate_limited" };
    }
    return { ttsErr, scope: "project_quota", category: "quota_exhausted" };
  }

  return {
    ttsErr,
    scope: ttsErr.errorScope ?? "transient",
    category: "unknown_error",
  };
}

function diagnosticStatusFromCategory(cat: GeminiProjectCheckCategory): GeminiProjectStatus {
  switch (cat) {
    case "available":
      return "available";
    case "quota_exhausted":
      return "quota_exhausted";
    case "rate_limited":
      return "rate_limited";
    case "auth_error":
      return "auth_error";
    case "connection_error":
    case "unknown_error":
      return "unavailable";
  }
}

export interface GeminiProjectGroupCheckResult {
  groupKey: string;
  googleProjectId?: string;
  projectId: string;
  projectName: string;
  memberProjectIds: string[];
  memberNames: string[];
  category: GeminiProjectCheckCategory;
  ok: boolean;
  checkedAt: string;
  errorMessage?: string;
  retryAfterSec?: number;
  /** True only when `transport.synthesize` on `gemini-3.8-flash-tts` actually produced valid WAV audio. */
  verifiedViaTtsSynthesis: boolean;
}

export interface GeminiProjectsCheckProgress {
  current: number;
  total: number;
  currentProjectName: string;
  results: GeminiProjectGroupCheckResult[];
}

export interface GeminiProjectsBatchCheckSummary {
  totalGroupsChecked: number;
  availableGroups: number;
  checkedAt: string;
  results: GeminiProjectGroupCheckResult[];
  projects: GeminiApiProject[];
}

export interface CheckAllGeminiProjectsOptions {
  transport: TtsTransport;
  settings: AppSettings;
  secrets?: Secrets;
  /** Optional filter to probe only one specific project's group. */
  onlyProjectId?: string;
  /** Returns true when any TTS queue or synthesis is currently active; prevents concurrent checking. */
  isTtsBusy?: () => boolean;
  /** Optional abort signal to cancel an in-progress check cleanly without writing false errors. */
  signal?: AbortSignal;
  /** Whether to enforce and record requests in `GlobalGeminiRateLimiter` (default: true). */
  respectRateLimit?: boolean;
  /** Optional short extra delay between sequential probes (ms, default 0). */
  interProbeDelayMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  nowMs?: () => number;
  now?: () => string;
  onProgress?: (progress: GeminiProjectsCheckProgress) => void;
}

let activeProjectCheckCount = 0;
let inFlightProbeIpcCount = 0;

/**
 * Returns true while a Gemini project availability check is active OR while a cancelled check's
 * underlying Rust/Tauri IPC request has not yet settled (preventing overlapping TTS HTTP requests).
 */
export function isProjectCheckRunning(): boolean {
  return activeProjectCheckCount > 0 || inFlightProbeIpcCount > 0;
}

/**
 * Tracks an underlying transport IPC promise so the internal busy lock stays held until the
 * actual HTTP/IPC request settles even if `raceWithAbort` cancels the JS caller earlier.
 * Idempotent: guaranteed to decrement at most once per promise.
 */
function trackInFlightProbeIpc<T>(promise: Promise<T>): Promise<T> {
  inFlightProbeIpcCount += 1;
  let settled = false;
  const release = () => {
    if (!settled) {
      settled = true;
      inFlightProbeIpcCount = Math.max(0, inFlightProbeIpcCount - 1);
    }
  };
  promise.then(release, release);
  return promise;
}

function defaultProbeSleep(ms: number, signal?: AbortSignal): Promise<void> {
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
 * Sequentially checks all enabled independent Google project groups for real Gemini TTS availability:
 * 1. Refuses to run in parallel with an active TTS queue/synthesis (`isTtsBusy()`) or another check;
 * 2. Deduplicates multiple keys sharing the same `googleProjectId` (strictly 1 probe per group);
 * 3. Runs optional zero-quota `checkKey` pre-flight first (so invalid keys/offline state spend 0 TTS requests),
 *    then enforces `GlobalGeminiRateLimiter` and executes a minimal 1-word (`"Ok"`) `gemini-3.8-flash-tts`
 *    synthesis probe (`transport.synthesize`) and validates the returned WAV header — never mistaking text API
 *    or metadata-only `GET /models` for TTS quota;
 * 4. Supports clean cancellation via `signal` without recording false failures or leaking locks;
 * 5. Updates diagnostic-only project metadata without ever creating blocking cooldowns.
 */
export async function checkAllGeminiProjects(
  opts: CheckAllGeminiProjectsOptions,
): Promise<GeminiProjectsBatchCheckSummary> {
  if (isProjectCheckRunning() || opts.isTtsBusy?.()) {
    throw new TtsBusyError();
  }
  if (opts.signal?.aborted) {
    throw new TtsCancelled();
  }

  activeProjectCheckCount += 1;
  let checkSlotReleased = false;
  const releaseCheckSlot = () => {
    if (!checkSlotReleased) {
      checkSlotReleased = true;
      activeProjectCheckCount = Math.max(0, activeProjectCheckCount - 1);
    }
  };
  try {
    const nowMs = opts.nowMs ?? (() => Date.now());
    const nowFn = opts.now ?? (() => new Date(nowMs()).toISOString());
    const sleepFn = opts.sleep ?? defaultProbeSleep;
    const enforceRate = opts.respectRateLimit !== false;
    const rateLimiter = new GlobalGeminiRateLimiter(opts.settings);
    if (enforceRate) {
      rateLimiter.clearTransientCooldown(nowMs());
    }

    if (opts.secrets) {
      await migrateLegacyGeminiKey(opts.secrets, opts.settings, { now: nowFn });
    }
    if (opts.signal?.aborted) {
      throw new TtsCancelled();
    }

    const allProjects = loadGeminiProjects(opts.settings);
    const targetOnly = opts.onlyProjectId ? allProjects.find((p) => p.id === opts.onlyProjectId) : undefined;
    const targetOnlyGroup = targetOnly ? projectQuotaGroupKey(targetOnly) : undefined;

    // Group enabled projects by independent Google project group in saved rotation order.
    const groupOrder: string[] = [];
    const groupMembers = new Map<string, GeminiApiProject[]>();
    for (const p of allProjects) {
      if (!p.enabled || p.status === "disabled") continue;
      const gk = projectQuotaGroupKey(p);
      if (targetOnlyGroup && gk !== targetOnlyGroup) continue;
      let bucket = groupMembers.get(gk);
      if (!bucket) {
        bucket = [];
        groupMembers.set(gk, bucket);
        groupOrder.push(gk);
      }
      bucket.push(p);
    }

    const results: GeminiProjectGroupCheckResult[] = [];
    const delayMs = opts.interProbeDelayMs ?? 0;

    for (let i = 0; i < groupOrder.length; i++) {
      if (opts.signal?.aborted) {
        throw new TtsCancelled();
      }
      if (opts.isTtsBusy?.()) {
        throw new TtsBusyError();
      }

      const gk = groupOrder[i]!;
      const members = groupMembers.get(gk)!;
      // If checking a specific project ID within a group, use that project's key; otherwise use the first enabled member.
      const rep = (opts.onlyProjectId ? members.find((m) => m.id === opts.onlyProjectId) : undefined) ?? members[0]!;

      opts.onProgress?.({
        current: i + 1,
        total: groupOrder.length,
        currentProjectName: rep.name,
        results: [...results],
      });

      if (i > 0 && delayMs > 0) {
        await sleepFn(delayMs, opts.signal);
        if (opts.signal?.aborted) {
          throw new TtsCancelled();
        }
        if (opts.isTtsBusy?.()) {
          throw new TtsBusyError();
        }
      }

      const ts = nowFn();
      let category: GeminiProjectCheckCategory = "available";
      let errorMessage: string | undefined;
      let retryAfterSec: number | undefined;
      let verifiedViaTtsSynthesis = false;

      try {
        // Optional zero-quota metadata pre-flight: catches revoked/invalid keys or offline network
        // immediately without issuing a synthesis request or consuming a rate-limit slot.
        if (opts.transport.checkKey) {
          await raceWithAbort(
            trackInFlightProbeIpc(opts.transport.checkKey(rep.secretName, DEFAULT_TTS_MODEL)),
            opts.signal,
          );
        }

        if (opts.signal?.aborted) {
          throw new TtsCancelled();
        }

        // Enforce the global Gemini TTS rate limiter (rolling RPM + min inter-request spacing)
        // right before the real synthesis request, recording it exactly once.
        if (enforceRate) {
          const nextAllowedMs = rateLimiter.getNextAllowedAtMs(nowMs());
          if (nextAllowedMs > nowMs()) {
            await sleepFn(nextAllowedMs - nowMs(), opts.signal);
            if (opts.signal?.aborted) {
              throw new TtsCancelled();
            }
            if (opts.isTtsBusy?.()) {
              throw new TtsBusyError();
            }
          }
          rateLimiter.recordRequest(nowMs());
        }

        // Authoritative minimal 1-word TTS probe on `gemini-3.8-flash-tts` (audio/wav).
        const wavBytes = await raceWithAbort(
          trackInFlightProbeIpc(
            opts.transport.synthesize({
              model: DEFAULT_TTS_MODEL,
              text: MINIMAL_TTS_PROBE_TEXT,
              voice: MINIMAL_TTS_PROBE_VOICE,
              sampleRate: DEFAULT_TTS_SAMPLE_RATE,
              secretName: rep.secretName,
            }),
          ),
          opts.signal,
        );
        parseWav(wavBytes);
        verifiedViaTtsSynthesis = true;
        category = "available";
      } catch (e) {
        if (e instanceof TtsCancelled || opts.signal?.aborted) {
          throw new TtsCancelled();
        }
        if (e instanceof TtsBusyError) {
          throw e;
        }
        const classified = classifyProbeError(e);
        category = classified.category;
        errorMessage = sanitizeLogText(classified.ttsErr.message);
        if (
          typeof classified.ttsErr.retryAfterSec === "number" &&
          Number.isFinite(classified.ttsErr.retryAfterSec) &&
          classified.ttsErr.retryAfterSec > 0
        ) {
          retryAfterSec = Math.ceil(classified.ttsErr.retryAfterSec);
        }
      }

      const diagStatus = diagnosticStatusFromCategory(category);
      // Persist diagnostic check outcome across the group (or on `rep` alone if `auth_error`, since key validity is per-key).
      if (category === "auth_error") {
        updateGeminiProject(opts.settings, rep.id, {
          status: rep.enabled ? diagStatus : "disabled",
          cooldownUntil: undefined,
          lastCheckedAt: ts,
          lastCheckCategory: category,
          lastError: errorMessage,
          lastErrorAt: ts,
          lastRetryAfterSec: undefined,
        });
      } else {
        applyProjectGroupQuotaState(opts.settings, rep.id, (p) => ({
          status: p.enabled ? diagStatus : "disabled",
          cooldownUntil: undefined,
          lastCheckedAt: ts,
          lastCheckCategory: category,
          lastError: category === "available" ? undefined : errorMessage,
          lastErrorAt: category === "available" ? p.lastErrorAt : ts,
          lastRetryAfterSec: category === "available" ? undefined : retryAfterSec,
        }));
      }

      results.push({
        groupKey: gk,
        googleProjectId: rep.googleProjectId,
        projectId: rep.id,
        projectName: rep.name,
        memberProjectIds: members.map((m) => m.id),
        memberNames: members.map((m) => m.name),
        category,
        ok: category === "available" && verifiedViaTtsSynthesis,
        checkedAt: ts,
        errorMessage,
        retryAfterSec,
        verifiedViaTtsSynthesis,
      });

      opts.onProgress?.({
        current: i + 1,
        total: groupOrder.length,
        currentProjectName: rep.name,
        results: [...results],
      });
    }

    const finalProjects = loadGeminiProjects(opts.settings);
    return {
      totalGroupsChecked: results.length,
      availableGroups: results.filter((r) => r.ok).length,
      checkedAt: nowFn(),
      results,
      projects: finalProjects,
    };
  } finally {
    releaseCheckSlot();
  }
}

/**
 * Checks a single saved project via the real minimal `gemini-3.8-flash-tts` synthesis probe
 * (never reports `ok: true` from metadata-only `GET /models` or text generation).
 */
export async function checkGeminiProject(
  transport: TtsTransport,
  settings: AppSettings,
  projectId: string,
  now?: () => string,
  opts?: {
    isTtsBusy?: () => boolean;
    signal?: AbortSignal;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    nowMs?: () => number;
    respectRateLimit?: boolean;
  },
): Promise<{
  project: GeminiApiProject;
  ok: boolean;
  category: GeminiProjectCheckCategory;
  error?: TtsError;
}> {
  const list = loadGeminiProjects(settings);
  const target = list.find((p) => p.id === projectId);
  if (!target) throw new Error(`Project ${projectId} not found`);

  const summary = await checkAllGeminiProjects({
    transport,
    settings,
    onlyProjectId: projectId,
    isTtsBusy: opts?.isTtsBusy,
    signal: opts?.signal,
    sleep: opts?.sleep,
    nowMs: opts?.nowMs,
    respectRateLimit: opts?.respectRateLimit,
    now,
  });
  const updated = summary.projects.find((p) => p.id === projectId)!;
  const res = summary.results[0];
  if (!res) {
    return {
      project: updated,
      ok: false,
      category: "unknown_error",
      error: new TtsError("unknown", "Project is disabled"),
    };
  }
  if (res.ok) {
    return {
      project: updated,
      ok: true,
      category: res.category,
    };
  }
  return {
    project: updated,
    ok: false,
    category: res.category,
    error: new TtsError(
      res.category === "auth_error"
        ? "auth"
        : res.category === "quota_exhausted" || res.category === "rate_limited"
          ? "quota"
          : res.category === "connection_error"
            ? "network"
            : "unknown",
      res.errorMessage ?? "TTS check failed",
    ),
  };
}

/**
 * Global persistent rate limiter shared across ALL Gemini TTS requests in the application
 * (enforces rolling RPM and minimum inter-request spacing across restarts without imposing
 * multi-minute blocking cooldowns across new runs).
 */
export class GlobalGeminiRateLimiter {
  constructor(private settings: AppSettings) {}

  getConfig(): GeminiRateLimitConfig {
    return loadRateLimitConfig(this.settings);
  }

  loadState(nowMs: number): GeminiRateLimiterState {
    const raw = this.settings.get(GEMINI_RATE_STATE_SETTINGS_KEY);
    if (!raw) {
      return { recentRequestTimestampsMs: [], lastRequestAtMs: null, globalCooldownUntilMs: null };
    }
    try {
      const parsed = JSON.parse(raw) as Partial<GeminiRateLimiterState>;
      const maxCooldownMs = MAX_GLOBAL_COOLDOWN_SEC * 1000;
      const recent = Array.isArray(parsed.recentRequestTimestampsMs)
        ? parsed.recentRequestTimestampsMs.filter(
            (t) => typeof t === "number" && Number.isFinite(t) && t <= nowMs && nowMs - t < 60_000,
          )
        : [];
      const last =
        typeof parsed.lastRequestAtMs === "number" &&
        Number.isFinite(parsed.lastRequestAtMs) &&
        parsed.lastRequestAtMs <= nowMs
          ? parsed.lastRequestAtMs
          : null;
      const cooldown =
        typeof parsed.globalCooldownUntilMs === "number" &&
        Number.isFinite(parsed.globalCooldownUntilMs) &&
        parsed.globalCooldownUntilMs > nowMs
          ? Math.min(parsed.globalCooldownUntilMs, nowMs + maxCooldownMs)
          : null;
      return { recentRequestTimestampsMs: recent, lastRequestAtMs: last, globalCooldownUntilMs: cooldown };
    } catch {
      return { recentRequestTimestampsMs: [], lastRequestAtMs: null, globalCooldownUntilMs: null };
    }
  }

  private saveState(state: GeminiRateLimiterState): void {
    this.settings.set(GEMINI_RATE_STATE_SETTINGS_KEY, JSON.stringify(state));
  }

  /**
   * Clears any stale Retry-After / transient backoff timestamp stored in `localStorage` when starting
   * a brand-new queue run so old Retry-After delays never block a user's fresh attempt.
   */
  clearTransientCooldown(nowMs: number): void {
    const state = this.loadState(nowMs);
    if (state.globalCooldownUntilMs !== null) {
      this.saveState({
        ...state,
        globalCooldownUntilMs: null,
      });
    }
  }

  /** Returns the earliest epoch ms at which the next Gemini TTS request is allowed. */
  getNextAllowedAtMs(nowMs: number): number {
    const cfg = this.getConfig();
    const state = this.loadState(nowMs);
    let next = nowMs;

    if (state.lastRequestAtMs !== null && cfg.minIntervalSec > 0) {
      next = Math.max(next, state.lastRequestAtMs + cfg.minIntervalSec * 1000);
    }
    if (state.recentRequestTimestampsMs.length >= cfg.maxRequestsPerMinute) {
      const sorted = [...state.recentRequestTimestampsMs].sort((a, b) => a - b);
      const idx = sorted.length - cfg.maxRequestsPerMinute;
      const blockingTs = sorted[idx]!;
      next = Math.max(next, blockingTs + 60_000);
    }
    if (state.globalCooldownUntilMs !== null) {
      next = Math.max(next, state.globalCooldownUntilMs);
    }
    return next;
  }

  /** Records a Gemini TTS request attempt and persists the updated rolling window immediately. */
  recordRequest(nowMs: number): void {
    const state = this.loadState(nowMs);
    const recent = [...state.recentRequestTimestampsMs, nowMs].filter((t) => nowMs - t < 60_000);
    this.saveState({
      recentRequestTimestampsMs: recent,
      lastRequestAtMs: nowMs,
      globalCooldownUntilMs: state.globalCooldownUntilMs,
    });
  }

  /** Applies a bounded short transient backoff within an active single-project retry loop (max 120s). */
  applyGlobalCooldown(nowMs: number, delaySec: number): number {
    const state = this.loadState(nowMs);
    const boundedSec = Math.max(1, Math.min(MAX_GLOBAL_COOLDOWN_SEC, Math.ceil(delaySec)));
    const until = nowMs + boundedSec * 1000;
    const nextUntil = state.globalCooldownUntilMs ? Math.max(state.globalCooldownUntilMs, until) : until;
    this.saveState({
      ...state,
      globalCooldownUntilMs: nextUntil,
    });
    return nextUntil;
  }
}
