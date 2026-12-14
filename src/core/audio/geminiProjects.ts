import type { AppSettings, SecretName, Secrets } from "../../platform/types";
import { DEFAULT_TTS_MODEL, TtsError, type TtsTransport } from "./types";

export const GEMINI_PROJECTS_SETTINGS_KEY = "geminiTtsProjects";
export const GEMINI_RATE_LIMIT_SETTINGS_KEY = "geminiTtsRateLimit";
export const GEMINI_RATE_STATE_SETTINGS_KEY = "geminiTtsRateState";
export const GEMINI_LEGACY_DISMISSED_SETTINGS_KEY = "geminiTtsLegacyDismissed";

export type GeminiProjectStatus =
  | "available"
  | "quota_exhausted"
  | "rate_limited"
  | "auth_error"
  | "unavailable"
  | "needs_check"
  | "disabled";

export interface GeminiApiProject {
  id: string;
  name: string;
  /**
   * Optional Google AI Studio / GCP Project identifier (e.g. `my-project-123`).
   * Multiple keys sharing the same non-empty `googleProjectId` share one quota counter & cooldown
   * and are NEVER treated as independent quotas.
   */
  googleProjectId?: string;
  /** Keychain secret name (`"gemini_api_key"` for migrated legacy key, or `"gemini_api_key_<id>"`). */
  secretName: SecretName;
  /** Masked preview like `AIza…x9fQ`. Full API keys are NEVER stored here. */
  maskedKey: string;
  enabled: boolean;
  status: GeminiProjectStatus;
  /** Informational count of confirmed successful Gemini TTS requests for this project. */
  successfulRequestsInCycle: number;
  /** Number of consecutive confirmed per-project quota (429) hits since the last successful request. */
  consecutiveQuotaHits: number;
  /** ISO timestamp until which this project is paused (adaptive quota cooldown or Retry-After). */
  cooldownUntil?: string;
  lastError?: string;
  lastCheckedAt?: string;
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
 * Maximum global cooldown (in seconds) that can be written into the shared `GlobalGeminiRateLimiter`.
 * Multi-minute or multi-hour `Retry-After` delays belong on per-project `cooldownUntil`, never on the
 * global rate limiter — otherwise one exhausted project's daily reset timer would freeze the whole app.
 */
export const MAX_GLOBAL_COOLDOWN_SEC = 120;

/** Default short per-project cooldown (seconds) when a project hits an RPM/TPM rate limit without Retry-After. */
export const DEFAULT_PROJECT_RATE_LIMIT_COOLDOWN_SEC = 60;
export const MAX_PROJECT_RATE_LIMIT_COOLDOWN_SEC = 300;

/**
 * Progressive adaptive cooldown durations (in minutes) applied after consecutive confirmed
 * per-project quota (HTTP 429 `project_quota`) responses: 15 → 30 → 60 → 120 → 240 min.
 */
export const ADAPTIVE_QUOTA_COOLDOWN_MINUTES = [15, 30, 60, 120, 240] as const;

export function computeAdaptiveCooldownSec(consecutiveQuotaHits: number, retryAfterSec?: number): number {
  if (typeof retryAfterSec === "number" && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    return Math.ceil(retryAfterSec);
  }
  const idx = Math.max(
    0,
    Math.min(ADAPTIVE_QUOTA_COOLDOWN_MINUTES.length - 1, Math.floor(consecutiveQuotaHits) - 1),
  );
  return ADAPTIVE_QUOTA_COOLDOWN_MINUTES[idx]! * 60;
}

export interface GeminiRateLimiterState {
  /** Timestamps (epoch ms) of recent Gemini TTS requests within the rolling 60s window. */
  recentRequestTimestampsMs: number[];
  /** Timestamp (epoch ms) of the most recent Gemini TTS request. */
  lastRequestAtMs: number | null;
  /** Optional global pause timestamp (epoch ms) from Retry-After. */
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

/** Normalizes a project's grouping key so multiple keys of the same Google AI Studio Project share quota & cooldown. */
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
      // Safe migration from the removed artificial 10-request / 24h cap AND recovery from
      // orphaned quota/rate-limit states saved without `cooldownUntil` (which would otherwise
      // never expire in `releaseExpiredCooldowns`).
      const isLegacyArtificialCap =
        p.status === "quota_exhausted" && Boolean(p.cooldownUntil) && !p.lastError && consecutiveQuotaHits === 0;
      const isOrphanedQuotaWithoutCooldown =
        (p.status === "quota_exhausted" || p.status === "rate_limited") && !p.cooldownUntil;
      return {
        ...p,
        successfulRequestsInCycle,
        consecutiveQuotaHits,
        status: isLegacyArtificialCap
          ? p.enabled
            ? "available"
            : "disabled"
          : isOrphanedQuotaWithoutCooldown
            ? p.enabled
              ? "needs_check"
              : "disabled"
            : p.status,
        cooldownUntil: isLegacyArtificialCap ? undefined : p.cooldownUntil,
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
  // If another key already belongs to the same Google AI Studio Project, inherit its cycle count & cooldown.
  const sibling = gid ? list.find((p) => p.googleProjectId?.trim().toLowerCase() === gid.toLowerCase()) : undefined;

  const nowIso = now();
  const nowEpochMs = Date.parse(nowIso);
  const siblingCooling = Boolean(sibling && isProjectInCooldown(sibling, nowEpochMs));

  const project: GeminiApiProject = {
    id,
    name: label,
    googleProjectId: gid,
    secretName,
    maskedKey: maskApiKey(trimmedKey),
    enabled: true,
    // New keys are NEVER assumed to have available quota until checked or tested.
    status: siblingCooling ? "quota_exhausted" : "needs_check",
    successfulRequestsInCycle: sibling?.successfulRequestsInCycle ?? 0,
    consecutiveQuotaHits: sibling?.consecutiveQuotaHits ?? 0,
    cooldownUntil: siblingCooling ? sibling?.cooldownUntil : undefined,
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
 * Applies a quota/cooldown update to the target project AND any sibling keys that share the same
 * `googleProjectId`, so multiple keys of one Google AI Studio Project never multiply quota.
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
 * Google AI Studio Project). The counter is purely informational — there is no artificial cap.
 * Any success also resets `consecutiveQuotaHits` back to 0 and clears previous cooldown/error state.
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
    lastError: undefined,
  }));

  return { projects };
}

/**
 * Places a project (and any sibling keys sharing `googleProjectId`) on progressive adaptive cooldown
 * (`15 → 30 → 60 → 120 → 240` minutes) after a confirmed per-project quota 429.
 * If Google provides a `Retry-After` delay (`retryAfterSec`), respects it instead of the table.
 */
export function putProjectOnCooldown(
  settings: AppSettings,
  projectId: string,
  nowMs: number,
  reason: string,
  retryAfterSec?: number,
): { projects: GeminiApiProject[]; cooldownUntil: string; cooldownSec: number; consecutiveQuotaHits: number } {
  const list = loadGeminiProjects(settings);
  const target = list.find((p) => p.id === projectId);
  const groupKey = target ? projectQuotaGroupKey(target) : undefined;
  const prevHits = groupKey
    ? list
        .filter((p) => projectQuotaGroupKey(p) === groupKey)
        .reduce((max, p) => Math.max(max, p.consecutiveQuotaHits ?? 0), 0)
    : 0;
  const nextHits = prevHits + 1;
  const sec = computeAdaptiveCooldownSec(nextHits, retryAfterSec);
  const cooldownUntil = new Date(nowMs + sec * 1000).toISOString();
  const projects = applyProjectGroupQuotaState(settings, projectId, (p) => ({
    status: p.enabled ? "quota_exhausted" : "disabled",
    consecutiveQuotaHits: nextHits,
    cooldownUntil,
    lastError: sanitizeLogText(reason),
  }));
  return { projects, cooldownUntil, cooldownSec: sec, consecutiveQuotaHits: nextHits };
}

/**
 * Places a project (and any sibling keys sharing `googleProjectId`) on a short temporary
 * RPM/TPM cooldown (`status: "rate_limited"`) WITHOUT escalating `consecutiveQuotaHits`
 * (which is reserved strictly for daily/project quota 15 → 30 → 60 → 120 → 240 min cooldowns).
 */
export function putProjectOnRateLimitCooldown(
  settings: AppSettings,
  projectId: string,
  nowMs: number,
  reason: string,
  retryAfterSec?: number,
): { projects: GeminiApiProject[]; cooldownUntil: string; cooldownSec: number } {
  const rawSec =
    typeof retryAfterSec === "number" && Number.isFinite(retryAfterSec) && retryAfterSec > 0
      ? Math.ceil(retryAfterSec)
      : DEFAULT_PROJECT_RATE_LIMIT_COOLDOWN_SEC;
  const sec = Math.max(5, Math.min(MAX_PROJECT_RATE_LIMIT_COOLDOWN_SEC, rawSec));
  const cooldownUntil = new Date(nowMs + sec * 1000).toISOString();
  const projects = applyProjectGroupQuotaState(settings, projectId, (p) => ({
    status: p.enabled ? "rate_limited" : "disabled",
    cooldownUntil,
    lastError: sanitizeLogText(reason),
  }));
  return { projects, cooldownUntil, cooldownSec: sec };
}

/**
 * Automatically returns projects whose cooldown has expired back to the available pool without
 * sending any dummy/test API calls. Preserves `consecutiveQuotaHits` until a real TTS request succeeds
 * so repeated quota failures continue escalating cleanly (`15 → 30 → 60 → 120 → 240` min).
 */
export function releaseExpiredCooldowns(settings: AppSettings, nowMs: number): GeminiApiProject[] {
  const list = loadGeminiProjects(settings);
  let changed = false;
  const next = list.map((p) => {
    if (!p.cooldownUntil) return p;
    const untilMs = Date.parse(p.cooldownUntil);
    if (!Number.isFinite(untilMs) || nowMs >= untilMs) {
      changed = true;
      const recoveredStatus: GeminiProjectStatus = !p.enabled
        ? "disabled"
        : p.status === "quota_exhausted" || p.status === "rate_limited"
          ? "available"
          : p.status;
      return {
        ...p,
        status: recoveredStatus,
        cooldownUntil: undefined,
      };
    }
    return p;
  });
  if (changed) {
    saveGeminiProjects(settings, next);
  }
  return next;
}

/**
 * Checks key & model availability via `GET /v1beta/models/gemini-3.8-flash-tts` without spending TTS quota.
 * Updates the project's persisted status based on the classified error scope.
 */
export async function checkGeminiProject(
  transport: TtsTransport,
  settings: AppSettings,
  projectId: string,
  now: () => string = () => new Date().toISOString(),
): Promise<{ project: GeminiApiProject; ok: boolean; error?: TtsError }> {
  const list = loadGeminiProjects(settings);
  const target = list.find((p) => p.id === projectId);
  if (!target) throw new Error(`Project ${projectId} not found`);

  const ts = now();
  try {
    if (transport.checkKey) {
      await transport.checkKey(target.secretName, DEFAULT_TTS_MODEL);
    } else {
      throw new TtsError("unknown", "Key verification transport is unavailable");
    }
    const nowMs = Date.parse(ts);
    const stillCooling = target.cooldownUntil && Number.isFinite(Date.parse(target.cooldownUntil)) && nowMs < Date.parse(target.cooldownUntil);
    const updatedList = updateGeminiProject(settings, projectId, {
      status: !target.enabled ? "disabled" : stillCooling ? "quota_exhausted" : "available",
      lastError: undefined,
      cooldownUntil: stillCooling ? target.cooldownUntil : undefined,
      lastCheckedAt: ts,
    });
    return { project: updatedList.find((p) => p.id === projectId)!, ok: true };
  } catch (e) {
    const ttsErr = e instanceof TtsError ? e : new TtsError("unknown", e instanceof Error ? e.message : String(e));
    let nextStatus: GeminiProjectStatus = "unavailable";
    let cooldownUntil: string | undefined;
    if (ttsErr.code === "auth" || ttsErr.code === "no_key") {
      nextStatus = ttsErr.errorScope === "account_or_model" ? "unavailable" : "auth_error";
    } else if (ttsErr.code === "quota") {
      const isRpm = ttsErr.errorScope === "rate_limit";
      nextStatus = isRpm ? "rate_limited" : "quota_exhausted";
      const fallbackSec = isRpm ? DEFAULT_PROJECT_RATE_LIMIT_COOLDOWN_SEC : ADAPTIVE_QUOTA_COOLDOWN_MINUTES[0] * 60;
      const delaySec =
        typeof ttsErr.retryAfterSec === "number" && Number.isFinite(ttsErr.retryAfterSec) && ttsErr.retryAfterSec > 0
          ? Math.ceil(ttsErr.retryAfterSec)
          : fallbackSec;
      cooldownUntil = new Date(Date.parse(ts) + delaySec * 1000).toISOString();
    } else if (ttsErr.code === "network" || ttsErr.code === "server") {
      // Never permanently mark a project unavailable due to a transient offline/5xx check error.
      nextStatus = target.status === "available" ? "available" : "needs_check";
    }
    const updatedList = updateGeminiProject(settings, projectId, {
      status: target.enabled ? nextStatus : "disabled",
      lastError: sanitizeLogText(ttsErr.message),
      cooldownUntil,
      lastCheckedAt: ts,
    });
    return { project: updatedList.find((p) => p.id === projectId)!, ok: false, error: ttsErr };
  }
}

/** Returns true if a project is currently in an active cooldown window at `nowMs`. */
export function isProjectInCooldown(p: GeminiApiProject, nowMs: number): boolean {
  if (!p.cooldownUntil) return false;
  const untilMs = Date.parse(p.cooldownUntil);
  return Number.isFinite(untilMs) && nowMs < untilMs;
}

/**
 * Selects the next usable enabled project at `nowMs`.
 * - Skips disabled, auth_error, and projects (or Google Project groups) still inside cooldownUntil.
 * - Prefers `preferredId` if still usable, then verified `"available"` projects before `"needs_check"`.
 */
export function selectAvailableProject(
  projects: GeminiApiProject[],
  nowMs: number,
  opts?: { preferredId?: string; excludeIds?: Set<string> },
): GeminiApiProject | null {
  // Collect Google Project groups that are currently on cooldown on ANY sibling key.
  const cooledGroups = new Set<string>();
  for (const p of projects) {
    if (isProjectInCooldown(p, nowMs)) {
      cooledGroups.add(projectQuotaGroupKey(p));
    }
  }

  const usable = projects.filter((p) => {
    if (!p.enabled || p.status === "disabled") return false;
    if (opts?.excludeIds?.has(p.id)) return false;
    if (p.status === "auth_error") return false;
    if (cooledGroups.has(projectQuotaGroupKey(p))) return false;
    if (!p.cooldownUntil && p.status === "quota_exhausted") {
      return false;
    }
    return true;
  });

  if (usable.length === 0) return null;

  if (opts?.preferredId) {
    const pref = usable.find((p) => p.id === opts.preferredId);
    if (pref) return pref;
  }

  const verified = usable.find((p) => p.status === "available");
  return verified ?? usable[0]!;
}

/** Returns the earliest cooldown end timestamp (ms) among enabled cooled-down projects, if any. */
export function earliestCooldownEndMs(projects: GeminiApiProject[], nowMs: number): number | null {
  let earliest: number | null = null;
  for (const p of projects) {
    if (!p.enabled || !p.cooldownUntil) continue;
    const ms = Date.parse(p.cooldownUntil);
    if (Number.isFinite(ms) && ms > nowMs) {
      if (earliest === null || ms < earliest) earliest = ms;
    }
  }
  return earliest;
}

/**
 * Global persistent rate limiter shared across ALL Gemini TTS requests in the application
 * (across all projects/keys and across app restarts).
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

  /** Records a Gemini TTS request attempt and persists the updated window immediately. */
  recordRequest(nowMs: number): void {
    const state = this.loadState(nowMs);
    const recent = [...state.recentRequestTimestampsMs, nowMs].filter((t) => nowMs - t < 60_000);
    this.saveState({
      recentRequestTimestampsMs: recent,
      lastRequestAtMs: nowMs,
      globalCooldownUntilMs: state.globalCooldownUntilMs,
    });
  }

  /** Applies a bounded short server Retry-After or backoff cooldown globally (capped to MAX_GLOBAL_COOLDOWN_SEC). */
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
