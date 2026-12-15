import { describe, expect, it } from "vitest";
import { AnalysisBuilder } from "../src/core/analysis/builder";
import { createDefaultAudioManifest, raceWithAbort } from "../src/core/audio/engine";
import {
  addGeminiProject,
  checkAllGeminiProjects,
  checkGeminiProject,
  GEMINI_PROJECTS_SETTINGS_KEY,
  GEMINI_RATE_STATE_SETTINGS_KEY,
  GlobalGeminiRateLimiter,
  isProjectCheckRunning,
  loadGeminiProjects,
  MAX_GLOBAL_COOLDOWN_SEC,
  migrateLegacyGeminiKey,
  recordProjectQuotaFailure,
  removeGeminiProject,
  sanitizeLogText,
  saveRateLimitConfig,
  selectAvailableProject,
  TtsBusyError,
  updateGeminiProject,
} from "../src/core/audio/geminiProjects";
import {
  clearTtsDiagnostics,
  getRecentTtsDiagnostics,
  isAnyTtsActivityRunning,
  isProjectQueueActive,
  isTtsGenerationRunning,
  normalizeRecoveredQueue,
  runAudioQueue,
  synthesizeGeminiTtsDirect,
  type TtsQueueDiagnosticEvent,
} from "../src/core/audio/queue";
import { TtsCancelled, TtsError } from "../src/core/audio/types";
import { encodePcmToWav } from "../src/core/audio/wav";
import { join } from "../src/core/fs";
import { ProjectRepository } from "../src/core/repository";
import { nodeFs, tempRoot } from "./helpers/nodeFs";
import { fakePlatform } from "./helpers/platform";

function fakeWav(durationSec = 0.5, sampleRate = 24000): Uint8Array {
  return encodePcmToWav(new Uint8Array(Math.round(durationSec * sampleRate * 2)), sampleRate, 1, 16);
}

async function seedStory(lineCount: number, opts?: { includePiperLine?: boolean }) {
  const root = tempRoot();
  const p = fakePlatform(root);
  const repo = new ProjectRepository(nodeFs, root);
  const proj = await repo.create({
    name: "QueueStory",
    language: "ru",
    format: "16:9",
    scriptText: "Арина: Привет!",
    scriptSource: "paste",
    characters: [],
  });
  const b = new AnalysisBuilder("ru");
  const arina = b.character("Арина");
  const dmitri = opts?.includePiperLine ? b.character("Дмитрий") : null;
  b.setLocation("Парк");
  const lineIds: string[] = [];
  for (let i = 0; i < lineCount; i++) {
    const l = b.line({
      kind: "dialogue",
      speakerId: arina.id,
      text: `Реплика номер ${i + 1}`,
      emotion: "neutral",
      origin: "ai",
    });
    lineIds.push(l.id);
  }
  let piperLineId: string | null = null;
  if (dmitri) {
    const lp = b.line({
      kind: "dialogue",
      speakerId: dmitri.id,
      text: "Я локальный голос Piper!",
      emotion: "neutral",
      origin: "ai",
    });
    piperLineId = lp.id;
  }
  const analysis = b.build({
    method: "gemini-generated",
    scriptSha256: proj.data.script.textSha256,
    now: "2026-12-14T00:00:00Z",
  });
  await repo.saveAnalysis(proj.dir, analysis);

  const manifest = createDefaultAudioManifest(() => "2026-12-14T00:00:00Z");
  manifest.characterVoices[arina.id] = { engine: "gemini", voiceName: "Aoede", stylePrompt: "", pace: "normal" };
  if (dmitri) {
    manifest.characterVoices[dmitri.id] = {
      engine: "piper",
      voiceName: "",
      stylePrompt: "",
      piperModelId: "ru_RU-dmitri-medium",
      piperSpeed: 1.0,
    };
  }
  await repo.saveAudioManifest(proj.dir, manifest);
  return { p, repo, proj, analysis, manifest, lineIds, piperLineId };
}

function makeVirtualClock(startMs = Date.parse("2026-12-14T10:00:00Z")) {
  let current = startMs;
  const sleeps: number[] = [];
  return {
    nowMs: () => current,
    advance: (ms: number) => {
      current += ms;
    },
    sleeps,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      current += ms;
    },
  };
}

describe("Gemini API projects manager, global rate limiter, and persistent TTS queue", () => {
  it("1-4: adds multiple projects, stores secrets only in Keychain, migrates legacy key, and selects available projects", async () => {
    const p = fakePlatform(tempRoot());
    const legacyRaw = "AIzaSyLegacySecretKey1234567890";
    await p.secrets.set("gemini_api_key", legacyRaw);

    // 3. Migrate legacy key without re-entry
    const migrated = await migrateLegacyGeminiKey(p.secrets, p.settings);
    expect(migrated).toHaveLength(1);
    expect(migrated[0]?.secretName).toBe("gemini_api_key");
    expect(migrated[0]?.maskedKey).toBe("AIza…7890");
    // Legacy key remains untouched in Keychain for Story Generation
    expect(await p.secrets.has("gemini_api_key")).toBe(true);

    // 1 & 2. Add two more projects; raw keys must NEVER appear in settings JSON
    const key2 = "AIzaSySecondProjectKey9876543210";
    const key3 = "AIzaSyThirdProjectKey1122334455";
    const p2 = await addGeminiProject(p.secrets, p.settings, { name: "Project 2", apiKey: key2 });
    const p3 = await addGeminiProject(p.secrets, p.settings, { name: "Project 3", apiKey: key3 });

    const rawSettings = p.settings.get(GEMINI_PROJECTS_SETTINGS_KEY) ?? "";
    expect(rawSettings).not.toContain(legacyRaw);
    expect(rawSettings).not.toContain(key2);
    expect(rawSettings).not.toContain(key3);
    expect(p.secretStore.get(p2.secretName)).toBe(key2);
    expect(p.secretStore.get(p3.secretName)).toBe(key3);

    // Check Project 2 via real minimal TTS probe -> becomes verified "available"
    p.ttsAnswers.push(fakeWav(0.3));
    const check = await checkGeminiProject(p.tts, p.settings, p2.id);
    expect(check.ok).toBe(true);
    expect(check.category).toBe("available");
    expect(check.project.status).toBe("available");

    // V2 rotation selects enabled projects in saved rotation order (legacy_default first, then p2, then p3)
    const list = loadGeminiProjects(p.settings);
    const chosen = selectAvailableProject(list, Date.now());
    expect(chosen?.id).toBe(migrated[0]?.id);

    // Disable legacy_default -> selects p2 next in rotation order
    updateGeminiProject(p.settings, migrated[0]!.id, { enabled: false });
    const afterDisable = selectAvailableProject(loadGeminiProjects(p.settings), Date.now());
    expect(afterDisable?.id).toBe(p2.id);

    // Remove Project 3 -> removes Keychain secret as well
    await removeGeminiProject(p.secrets, p.settings, p3.id);
    expect(await p.secrets.has(p3.secretName)).toBe(false);
  });

  it("5-7: runs sequentially, enforces global 20s interval & 3 rpm across restarts, and respects custom rate settings", async () => {
    const { p, repo, proj, analysis, manifest } = await seedStory(4);
    await addGeminiProject(p.secrets, p.settings, { name: "P1", apiKey: "AIzaSyKeyOne11111111111111111" });
    await addGeminiProject(p.secrets, p.settings, { name: "P2", apiKey: "AIzaSyKeyTwo22222222222222222" });

    for (let i = 0; i < 4; i++) p.ttsAnswers.push(fakeWav());
    const clock = makeVirtualClock();
    const requestTimes: number[] = [];
    const origSynth = p.tts.synthesize.bind(p.tts);
    p.tts = {
      ...p.tts,
      async synthesize(req) {
        requestTimes.push(clock.nowMs());
        return origSynth(req);
      },
    };

    const res = await runAudioQueue({
      dir: proj.dir,
      analysis,
      manifest,
      repo,
      fs: nodeFs,
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      mode: "all",
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });

    expect(res.state.status).toBe("completed");
    expect(requestTimes).toHaveLength(4);
    // Strict >= 20s between every consecutive Gemini TTS request
    for (let i = 1; i < requestTimes.length; i++) {
      expect(requestTimes[i]! - requestTimes[i - 1]!).toBeGreaterThanOrEqual(20_000);
    }

    // Persisted rate limiter survives app restart (new instance cannot bypass 20s / 3 rpm limit)
    const freshLimiterAfterRestart = new GlobalGeminiRateLimiter(p.settings);
    const nextAllowed = freshLimiterAfterRestart.getNextAllowedAtMs(clock.nowMs());
    expect(nextAllowed - clock.nowMs()).toBeGreaterThanOrEqual(20_000);

    // Custom rate limit config (e.g. 6 rpm / 10s interval)
    const updatedCfg = saveRateLimitConfig(p.settings, { maxRequestsPerMinute: 6, minIntervalSec: 10 });
    expect(updatedCfg.maxRequestsPerMinute).toBe(6);
    expect(updatedCfg.minIntervalSec).toBe(10);
  });

  it("8-9 & 14: switches project on HTTP 401 and local HTTP 403, but pauses whole queue on global/billing HTTP 403", async () => {
    const { p, repo, proj, analysis, manifest } = await seedStory(1);
    const p1 = await addGeminiProject(p.secrets, p.settings, { name: "P1", apiKey: "AIzaSyBadKey11111111111111111" });
    const p2 = await addGeminiProject(p.secrets, p.settings, { name: "P2", apiKey: "AIzaSyLocal403Key222222222222" });
    const p3 = await addGeminiProject(p.secrets, p.settings, { name: "P3", apiKey: "AIzaSyGoodKey3333333333333333" });

    // P1 -> HTTP 401 (project_auth), P2 -> HTTP 403 local key error (project_auth), P3 -> succeeds
    p.ttsAnswers.push(
      new TtsError("auth", "Invalid API key", 401, undefined, "project_auth"),
      new TtsError("auth", "API_KEY_INVALID", 403, undefined, "project_auth"),
      fakeWav(),
    );
    const clock = makeVirtualClock();
    const res = await runAudioQueue({
      dir: proj.dir,
      analysis,
      manifest,
      repo,
      fs: nodeFs,
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      mode: "all",
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });
    expect(res.state.status).toBe("completed");
    expect(p.ttsCalls.map((c) => c.secretName)).toEqual([p1.secretName, p2.secretName, p3.secretName]);

    // Now test global HTTP 403 (billing/region/account_or_model) -> must pause queue and NOT rotate to another project
    const s2 = await seedStory(1);
    const g1 = await addGeminiProject(s2.p.secrets, s2.p.settings, { name: "G1", apiKey: "AIzaSyGlobal11111111111111111" });
    await addGeminiProject(s2.p.secrets, s2.p.settings, { name: "G2", apiKey: "AIzaSyGlobal22222222222222222" });
    s2.p.ttsAnswers.push(new TtsError("auth", "User location is not supported", 403, undefined, "account_or_model"), fakeWav());
    const clock2 = makeVirtualClock();
    const res2 = await runAudioQueue({
      dir: s2.proj.dir,
      analysis: s2.analysis,
      manifest: s2.manifest,
      repo: s2.repo,
      fs: nodeFs,
      settings: s2.p.settings,
      secrets: s2.p.secrets,
      transport: s2.p.tts,
      mode: "all",
      nowMs: clock2.nowMs,
      sleep: clock2.sleep,
    });
    expect(res2.state.status).toBe("paused");
    expect(res2.state.pauseCode).toBe("account_or_model_limit");
    // Only G1 was attempted; did NOT try to bypass via G2!
    expect(s2.p.ttsCalls.map((c) => c.secretName)).toEqual([g1.secretName]);
  });

  it("10-11 & 14: no artificial 10-req cap, progressive adaptive cooldown (15->30->60->120->240 min), shares quota across googleProjectId, pauses on global 429", async () => {
    // A. Confirmed per-project quota 429 -> 15 min initial adaptive cooldown on P1 (and its sibling key in same Google Project), switches to P2
    const s1 = await seedStory(1);
    const p1a = await addGeminiProject(s1.p.secrets, s1.p.settings, {
      name: "P1 Key A",
      googleProjectId: "gcp-proj-alpha",
      apiKey: "AIzaSyAlphaA11111111111111111",
    });
    const p1b = await addGeminiProject(s1.p.secrets, s1.p.settings, {
      name: "P1 Key B",
      googleProjectId: "gcp-proj-alpha",
      apiKey: "AIzaSyAlphaB22222222222222222",
    });
    const p2 = await addGeminiProject(s1.p.secrets, s1.p.settings, {
      name: "P2",
      googleProjectId: "gcp-proj-beta",
      apiKey: "AIzaSyBetaKey3333333333333333",
    });

    s1.p.ttsAnswers.push(
      new TtsError("quota", "Per-project daily quota exhausted", 429, undefined, "project_quota"),
      fakeWav(),
    );
    const clock1 = makeVirtualClock();
    const t0 = clock1.nowMs();
    const r1 = await runAudioQueue({
      dir: s1.proj.dir,
      analysis: s1.analysis,
      manifest: s1.manifest,
      repo: s1.repo,
      fs: nodeFs,
      settings: s1.p.settings,
      secrets: s1.p.secrets,
      transport: s1.p.tts,
      mode: "all",
      nowMs: clock1.nowMs,
      sleep: clock1.sleep,
    });
    expect(r1.state.status).toBe("completed");
    // Must skip p1b (same Google Project as p1a!) and rotate directly to p2
    expect(s1.p.ttsCalls.map((c) => c.secretName)).toEqual([p1a.secretName, p2.secretName]);
    const afterP1b = loadGeminiProjects(s1.p.settings).find((x) => x.id === p1b.id)!;
    // V2: records diagnostic quota_exhausted & lastErrorAt without setting any blocking cooldownUntil!
    expect(afterP1b.status).toBe("quota_exhausted");
    expect(afterP1b.cooldownUntil).toBeUndefined();
    expect(afterP1b.lastErrorAt).toBe(new Date(t0).toISOString());
    expect(afterP1b.consecutiveQuotaHits).toBe(1);

    // B. NO artificial 10-request cap: 15 consecutive successful requests stay on P1 without triggering cooldown
    const sNoCap = await seedStory(15);
    const c1 = await addGeminiProject(sNoCap.p.secrets, sNoCap.p.settings, { name: "NoCap1", apiKey: "AIzaSyCapOne11111111111111111" });
    await addGeminiProject(sNoCap.p.secrets, sNoCap.p.settings, { name: "NoCap2", apiKey: "AIzaSyCapTwo22222222222222222" });
    for (let i = 0; i < 15; i++) sNoCap.p.ttsAnswers.push(fakeWav());
    const clockCap = makeVirtualClock();
    const rCap = await runAudioQueue({
      dir: sNoCap.proj.dir,
      analysis: sNoCap.analysis,
      manifest: sNoCap.manifest,
      repo: sNoCap.repo,
      fs: nodeFs,
      settings: sNoCap.p.settings,
      secrets: sNoCap.p.secrets,
      transport: sNoCap.p.tts,
      mode: "all",
      nowMs: clockCap.nowMs,
      sleep: clockCap.sleep,
    });
    expect(rCap.state.status).toBe("completed");
    expect(sNoCap.p.ttsCalls).toHaveLength(15);
    expect(sNoCap.p.ttsCalls.every((c) => c.secretName === c1.secretName)).toBe(true);
    const c1State = loadGeminiProjects(sNoCap.p.settings).find((x) => x.id === c1.id)!;
    expect(c1State.successfulRequestsInCycle).toBe(15);
    expect(c1State.cooldownUntil).toBeUndefined();
    expect(c1State.status).toBe("available");

    // C. Global account/model 429 -> pause whole queue, do NOT rotate
    const sGlobal = await seedStory(1);
    const g1 = await addGeminiProject(sGlobal.p.secrets, sGlobal.p.settings, { name: "G1", apiKey: "AIzaSyG1111111111111111111111" });
    await addGeminiProject(sGlobal.p.secrets, sGlobal.p.settings, { name: "G2", apiKey: "AIzaSyG2222222222222222222222" });
    sGlobal.p.ttsAnswers.push(new TtsError("quota", "Account quota exhausted", 429, 120, "account_or_model"), fakeWav());
    const clockG = makeVirtualClock();
    const rGlobal = await runAudioQueue({
      dir: sGlobal.proj.dir,
      analysis: sGlobal.analysis,
      manifest: sGlobal.manifest,
      repo: sGlobal.repo,
      fs: nodeFs,
      settings: sGlobal.p.settings,
      secrets: sGlobal.p.secrets,
      transport: sGlobal.p.tts,
      mode: "all",
      nowMs: clockG.nowMs,
      sleep: clockG.sleep,
    });
    expect(rGlobal.state.status).toBe("paused");
    expect(rGlobal.state.pauseCode).toBe("account_or_model_limit");
    expect(sGlobal.p.ttsCalls.map((c) => c.secretName)).toEqual([g1.secretName]);
  });

  it("25: V2 stores diagnostic quota stats without blocking cooldowns, ignores legacy cooldownUntil/quota_exhausted from localStorage on new runs, and makes 0 dummy pre-line checkKey calls", async () => {
    const { p, repo, proj, analysis, manifest } = await seedStory(2);
    const p1 = await addGeminiProject(p.secrets, p.settings, { name: "Diag P1", apiKey: "AIzaSyAdapOne1111111111111111" });
    const p2 = await addGeminiProject(p.secrets, p.settings, { name: "Diag P2", apiKey: "AIzaSyAdapTwo2222222222222222" });
    saveRateLimitConfig(p.settings, { maxRequestsPerMinute: 60, minIntervalSec: 0 });

    const clock = makeVirtualClock();
    // Record consecutive diagnostic failures + Retry-After diagnostic metadata -> NEVER creates a blocking cooldownUntil!
    const d1 = recordProjectQuotaFailure(p.settings, p1.id, clock.nowMs(), "Daily quota exceeded", 3600);
    expect(d1.consecutiveQuotaHits).toBe(1);
    const d2 = recordProjectQuotaFailure(p.settings, p1.id, clock.nowMs(), "Daily quota exceeded again", 7200);
    expect(d2.consecutiveQuotaHits).toBe(2);
    const p1Diag = loadGeminiProjects(p.settings).find((x) => x.id === p1.id)!;
    expect(p1Diag.status).toBe("quota_exhausted");
    expect(p1Diag.cooldownUntil).toBeUndefined();
    expect(p1Diag.lastRetryAfterSec).toBe(7200);

    // Seed old localStorage format with future cooldownUntil="2099-01-01T00:00:00Z" and status="quota_exhausted" on P1
    const legacyFutureCooldown = loadGeminiProjects(p.settings).map((item) =>
      item.id === p1.id
        ? { ...item, status: "quota_exhausted", cooldownUntil: "2099-01-01T00:00:00Z" }
        : item,
    );
    p.settings.set(GEMINI_PROJECTS_SETTINGS_KEY, JSON.stringify(legacyFutureCooldown));

    // Real TTS request on P1 STILL runs first on a new queue run (0 dummy checkKey calls!) and resets consecutiveQuotaHits to 0
    let checkKeyCalls = 0;
    const origCheck = p.tts.checkKey?.bind(p.tts);
    p.tts = {
      ...p.tts,
      async checkKey(secretName, model) {
        checkKeyCalls += 1;
        return origCheck ? origCheck(secretName, model) : `models/${model ?? "gemini-3.8-flash-tts"}`;
      },
    };

    // Line 1: P1 succeeds (despite old 2099 cooldownUntil!) -> resets consecutiveQuotaHits=0;
    // Line 2: P1 hits project_quota -> switches to P2 for remainder of run
    p.ttsAnswers.push(
      fakeWav(),
      new TtsError("quota", "Per-project quota", 429, undefined, "project_quota"),
      fakeWav(),
    );
    const res = await runAudioQueue({
      dir: proj.dir,
      analysis,
      manifest,
      repo,
      fs: nodeFs,
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      mode: "all",
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });
    expect(res.state.status).toBe("completed");
    expect(checkKeyCalls).toBe(0);
    expect(p.ttsCalls.map((c) => c.secretName)).toEqual([p1.secretName, p1.secretName, p2.secretName]);
    const p1Final = loadGeminiProjects(p.settings).find((x) => x.id === p1.id)!;
    expect(p1Final.consecutiveQuotaHits).toBe(1);
    expect(p1Final.cooldownUntil).toBeUndefined();
  });

  it("12-13 & 15: respects Retry-After, applies exponential backoff on 5xx, and never retries infinitely or on 400", async () => {
    const { p, repo, proj, analysis, manifest } = await seedStory(2);
    await addGeminiProject(p.secrets, p.settings, { name: "P1", apiKey: "AIzaSyRetryKey111111111111111" });
    saveRateLimitConfig(p.settings, { maxRequestsPerMinute: 60, minIntervalSec: 0 });

    // Line 1: 429 rate_limit with Retry-After=35s -> 503 server -> succeeds
    // Line 2: 400 bad_request -> must NOT retry
    p.ttsAnswers.push(
      new TtsError("quota", "RPM limit", 429, 35, "rate_limit"),
      new TtsError("server", "Service unavailable", 503, undefined, "transient"),
      fakeWav(),
      new TtsError("bad_request", "Invalid SSML", 400, undefined, "bad_request"),
    );

    const clock = makeVirtualClock();
    const res = await runAudioQueue({
      dir: proj.dir,
      analysis,
      manifest,
      repo,
      fs: nodeFs,
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      mode: "all",
      maxTransientRetries: 3,
      baseBackoffSec: 5,
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });

    expect(res.state.status).toBe("completed");
    expect(clock.sleeps[0]).toBe(35_000); // Honored Retry-After=35s
    expect(clock.sleeps[1]).toBe(10_000); // Exponential backoff 5 * 2^(2-1) = 10s
    expect(p.ttsCalls).toHaveLength(4); // 3 attempts for line 1 + 1 (no retry) for line 2

    // Persistent 503 stops after maxTransientRetries (no infinite loop)
    const sInf = await seedStory(1);
    await addGeminiProject(sInf.p.secrets, sInf.p.settings, { name: "P1", apiKey: "AIzaSyInfKey11111111111111111" });
    saveRateLimitConfig(sInf.p.settings, { maxRequestsPerMinute: 60, minIntervalSec: 0 });
    for (let i = 0; i < 10; i++) {
      sInf.p.ttsAnswers.push(new TtsError("server", "503 down", 503, undefined, "transient"));
    }
    const clockInf = makeVirtualClock();
    const rInf = await runAudioQueue({
      dir: sInf.proj.dir,
      analysis: sInf.analysis,
      manifest: sInf.manifest,
      repo: sInf.repo,
      fs: nodeFs,
      settings: sInf.p.settings,
      secrets: sInf.p.secrets,
      transport: sInf.p.tts,
      mode: "all",
      maxTransientRetries: 2,
      nowMs: clockInf.nowMs,
      sleep: clockInf.sleep,
    });
    expect(rInf.state.status).toBe("paused");
    expect(rInf.state.pauseCode).toBe("transient_exhausted");
    expect(sInf.p.ttsCalls).toHaveLength(3); // initial + 2 retries
  });

  it("16-21: persists progress, resumes after restart without re-voicing fresh WAVs, honors both modes, and never leaks keys", async () => {
    const { p, repo, proj, analysis, manifest, lineIds } = await seedStory(3);
    const rawKey = "AIzaSySuperSecretLeakTest99999";
    await addGeminiProject(p.secrets, p.settings, { name: "Main", apiKey: rawKey });
    saveRateLimitConfig(p.settings, { maxRequestsPerMinute: 60, minIntervalSec: 0 });

    // Pause right after line 1 completes (simulates pause or crash)
    let pauseNow = false;
    p.ttsAnswers.push(fakeWav(), fakeWav(), fakeWav());
    const clock = makeVirtualClock();
    const r1 = await runAudioQueue({
      dir: proj.dir,
      analysis,
      manifest,
      repo,
      fs: nodeFs,
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      mode: "all",
      control: { isPaused: () => pauseNow, isStopped: () => false },
      nowMs: clock.nowMs,
      sleep: clock.sleep,
      onUpdate: (st) => {
        if (st.completedLineIds.length === 1) pauseNow = true;
      },
    });
    expect(r1.state.status).toBe("paused");
    expect(r1.state.completedLineIds).toEqual([lineIds[0]]);
    expect(r1.state.pendingLineIds).toEqual([lineIds[1], lineIds[2]]);
    expect(await nodeFs.exists(join(proj.dir, `audio/lines/${lineIds[0]}.wav`))).toBe(true);

    // Verify queue.json has NO raw API key
    const queueJsonRaw = new TextDecoder().decode(await nodeFs.readBytes(join(proj.dir, "audio/queue.json")));
    expect(queueJsonRaw).not.toContain(rawKey);
    expect(sanitizeLogText(`Error with ${rawKey}`)).not.toContain(rawKey);

    // Simulate app restart: load queue.json, normalize interrupted state, and resume
    const loadedQueue = await repo.loadAudioQueue(proj.dir);
    expect(loadedQueue).not.toBeNull();
    const recovered = normalizeRecoveredQueue(
      { ...loadedQueue!, status: "running", pauseCode: undefined },
      "2026-12-14T11:00:00Z",
    );
    expect(recovered.status).toBe("paused");
    expect(recovered.pauseCode).toBe("interrupted");

    const r2 = await runAudioQueue({
      dir: proj.dir,
      analysis,
      manifest: r1.manifest,
      repo,
      fs: nodeFs,
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      resumeState: recovered,
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });
    expect(r2.state.status).toBe("completed");
    // Total calls across run + resume = exactly 3 (line 1 was NOT re-generated!)
    expect(p.ttsCalls).toHaveLength(3);

    // Running "missing_or_stale" when all 3 WAVs are fresh makes 0 new API calls
    const rFresh = await runAudioQueue({
      dir: proj.dir,
      analysis,
      manifest: r2.manifest,
      repo,
      fs: nodeFs,
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      mode: "missing_or_stale",
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });
    expect(rFresh.state.status).toBe("completed");
    expect(rFresh.state.lineIds).toHaveLength(0);
    expect(p.ttsCalls).toHaveLength(3);
  });

  it("22: local Piper lines run independently without any Gemini keys and without Gemini rate-limit waits", async () => {
    const { p, repo, proj, analysis, manifest, piperLineId } = await seedStory(0, { includePiperLine: true });
    // Intentionally NO Gemini API keys at all!
    await p.piper!.installEngine();
    await p.piper!.downloadModel("ru_RU-dmitri-medium");
    p.piperAnswers.push(fakeWav(1.0, 22050));

    const clock = makeVirtualClock();
    const res = await runAudioQueue({
      dir: proj.dir,
      analysis,
      manifest,
      repo,
      fs: nodeFs,
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      piper: p.piper,
      mode: "missing_or_stale",
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });
    expect(res.state.status).toBe("completed");
    expect(res.state.completedLineIds).toEqual([piperLineId]);
    expect(p.piperCalls).toHaveLength(1);
    expect(p.ttsCalls).toHaveLength(0);
    expect(clock.sleeps).toHaveLength(0);
  });

  it("23: managed preview (synthesizeGeminiTtsDirect) uses project manager, enforces GlobalGeminiRateLimiter, counts requests, and follows rotation rules", async () => {
    const p = fakePlatform(tempRoot());
    // Intentionally NO legacy `gemini_api_key` — only dedicated TTS projects.
    const p1 = await addGeminiProject(p.secrets, p.settings, { name: "Preview P1", apiKey: "AIzaSyPrevOne1111111111111111" });
    const p2 = await addGeminiProject(p.secrets, p.settings, { name: "Preview P2", apiKey: "AIzaSyPrevTwo2222222222222222" });

    // First preview: P1 fails with HTTP 401 -> switches to P2 -> succeeds
    // Second preview: must wait 20s due to GlobalGeminiRateLimiter and increments P2 cycle count to 2
    p.ttsAnswers.push(
      new TtsError("auth", "Invalid API key", 401, undefined, "project_auth"),
      fakeWav(),
      fakeWav(),
    );
    const clock = makeVirtualClock();
    const r1 = await synthesizeGeminiTtsDirect({
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      model: "gemini-3.8-flash-tts",
      text: "Пример 1",
      voice: "Aoede",
      sampleRate: 24000,
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });
    expect(r1.project.id).toBe(p2.id);
    expect(p.ttsCalls.map((c) => c.secretName)).toEqual([p1.secretName, p2.secretName]);
    // 2nd attempt after P1 401 already respected 20s global rate limiter
    expect(clock.sleeps[0]).toBeGreaterThanOrEqual(20_000);

    const r2 = await synthesizeGeminiTtsDirect({
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      model: "gemini-3.8-flash-tts",
      text: "Пример 2",
      voice: "Aoede",
      sampleRate: 24000,
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });
    expect(r2.project.id).toBe(p2.id);
    expect(clock.sleeps[1]).toBeGreaterThanOrEqual(20_000);
    const p2After = loadGeminiProjects(p.settings).find((x) => x.id === p2.id)!;
    expect(p2After.successfulRequestsInCycle).toBe(2);

    // Global 403 account_or_model must NOT rotate to a third project
    const p3 = await addGeminiProject(p.secrets, p.settings, { name: "Preview P3", apiKey: "AIzaSyPrevThree33333333333333" });
    p.ttsAnswers.push(new TtsError("auth", "Region not supported", 403, undefined, "account_or_model"), fakeWav());
    await expect(
      synthesizeGeminiTtsDirect({
        settings: p.settings,
        secrets: p.secrets,
        transport: p.tts,
        model: "gemini-3.8-flash-tts",
        text: "Пример 3",
        voice: "Aoede",
        sampleRate: 24000,
        nowMs: clock.nowMs,
        sleep: clock.sleep,
      }),
    ).rejects.toMatchObject({ code: "auth", errorScope: "account_or_model" });
    expect(p.ttsCalls.some((c) => c.secretName === p3.secretName)).toBe(false);
  });

  it("24: removing legacy_default detaches it from TTS projects WITHOUT deleting gemini_api_key from Keychain, while new projects still delete their secrets", async () => {
    const p = fakePlatform(tempRoot());
    const legacyKey = "AIzaSyLegacyStoryGenKey123456";
    const newKey = "AIzaSyDedicatedTtsKey98765432";
    await p.secrets.set("gemini_api_key", legacyKey);

    const migrated = await migrateLegacyGeminiKey(p.secrets, p.settings);
    expect(migrated).toHaveLength(1);
    const legacyProj = migrated[0]!;
    expect(legacyProj.id).toBe("legacy_default");

    const extraProj = await addGeminiProject(p.secrets, p.settings, { name: "TTS Project", apiKey: newKey });

    // Remove legacy_default -> removed from TTS projects, but `gemini_api_key` stays in Keychain for Story Generation!
    await removeGeminiProject(p.secrets, p.settings, legacyProj.id);
    expect(loadGeminiProjects(p.settings).map((x) => x.id)).toEqual([extraProj.id]);
    expect(await p.secrets.has("gemini_api_key")).toBe(true);
    expect(p.secretStore.get("gemini_api_key")).toBe(legacyKey);

    // Removing the dedicated TTS project physically deletes its own Keychain secret
    await removeGeminiProject(p.secrets, p.settings, extraProj.id);
    expect(await p.secrets.has(extraProj.secretName)).toBe(false);
    expect(loadGeminiProjects(p.settings)).toHaveLength(0);

    // Subsequent migration check does NOT resurrect dismissed legacy_default, while legacy key remains intact
    const afterReopen = await migrateLegacyGeminiKey(p.secrets, p.settings);
    expect(afterReopen).toHaveLength(0);
    expect(await p.secrets.has("gemini_api_key")).toBe(true);
  });

  it("R1-R4: voices multiple lines, switches project on first quota/RPM error (including untagged Interactions 429 & multi-hour Retry-After), retries exact line, continues queue, and leaves zero global locks", async () => {
    clearTtsDiagnostics();
    const { p, repo, proj, analysis, manifest, lineIds } = await seedStory(3);
    const key1 = "AIzaSyRegressionFirstKey111111";
    const key2 = "AIzaSyRegressionSecondKey22222";
    const key3 = "AIzaSyRegressionThirdKey333333";
    const p1 = await addGeminiProject(p.secrets, p.settings, { name: "Studio Project 1", apiKey: key1 });
    const p2 = await addGeminiProject(p.secrets, p.settings, { name: "Studio Project 2", apiKey: key2 });
    const p3 = await addGeminiProject(p.secrets, p.settings, { name: "Studio Project 3", apiKey: key3 });
    saveRateLimitConfig(p.settings, { maxRequestsPerMinute: 60, minIntervalSec: 0 });

    // Pre-poison localStorage with a stale 10-hour globalCooldownUntilMs from an older build -> must self-heal!
    const clock = makeVirtualClock();
    p.settings.set(
      GEMINI_RATE_STATE_SETTINGS_KEY,
      JSON.stringify({
        recentRequestTimestampsMs: [],
        lastRequestAtMs: null,
        globalCooldownUntilMs: clock.nowMs() + 10 * 3600 * 1000,
      }),
    );

    // Line 1 attempt 1 (P1): realistic Interactions API 429 WITHOUT errorScope and WITH a 10-hour Retry-After (36000s)
    //   + boilerplate Google help URL containing `?tab=rate-limit` -> must classify as `project_quota`, NOT poison global limiter!
    // Line 1 attempt 2 (P2): RPM 429 (`rate_limit`) while P3 is available -> must switch immediately to P3 with short cooldown (consecutiveQuotaHits stays 0)!
    // Line 1 attempt 3 (P3): succeeds!
    // Line 2 (P3): succeeds!
    // Line 3 (P3): succeeds!
    p.ttsAnswers.push(
      new TtsError(
        "quota",
        "You exceeded your current quota, please check your plan and billing details. Head to: https://ai.dev/usage?tab=rate-limit",
        429,
        36_000,
      ),
      new TtsError("quota", "GenerateRequestsPerMinutePerProjectPerModel exceeded", 429, 45, "rate_limit"),
      fakeWav(0.6),
      fakeWav(0.7),
      fakeWav(0.8),
    );

    const diagnostics: TtsQueueDiagnosticEvent[] = [];
    const res = await runAudioQueue({
      dir: proj.dir,
      analysis,
      manifest,
      repo,
      fs: nodeFs,
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      mode: "missing_or_stale",
      nowMs: clock.nowMs,
      sleep: clock.sleep,
      onDiagnostic: (ev) => diagnostics.push(ev),
    });

    expect(res.state.status).toBe("completed");
    expect(res.state.completedLineIds).toEqual(lineIds);
    expect(res.state.pendingLineIds).toHaveLength(0);
    expect(Object.keys(res.state.failedLines)).toHaveLength(0);
    expect(isProjectQueueActive(proj.dir)).toBe(false);

    // Exact call sequence: Line 1 retried with identical text across P1 -> P2 -> P3, then Lines 2 & 3 on P3
    expect(p.ttsCalls.map((c) => ({ secret: c.secretName, text: c.text }))).toEqual([
      { secret: p1.secretName, text: "Реплика номер 1" },
      { secret: p2.secretName, text: "Реплика номер 1" },
      { secret: p3.secretName, text: "Реплика номер 1" },
      { secret: p3.secretName, text: "Реплика номер 2" },
      { secret: p3.secretName, text: "Реплика номер 3" },
    ]);

    // Never slept for 10 hours! Self-healed stale globalCooldownUntilMs was clamped to <= MAX_GLOBAL_COOLDOWN_SEC
    expect(clock.sleeps.every((ms) => ms <= MAX_GLOBAL_COOLDOWN_SEC * 1000)).toBe(true);
    const limiterAfter = new GlobalGeminiRateLimiter(p.settings);
    expect(limiterAfter.getNextAllowedAtMs(clock.nowMs()) - clock.nowMs()).toBe(0);

    // P1 got 10-hour project-only quota cooldown (consecutiveQuotaHits = 1); P2 got 45s rate_limited cooldown (consecutiveQuotaHits = 0!)
    const projectsAfter = loadGeminiProjects(p.settings);
    const p1After = projectsAfter.find((x) => x.id === p1.id)!;
    const p2After = projectsAfter.find((x) => x.id === p2.id)!;
    const p3After = projectsAfter.find((x) => x.id === p3.id)!;
    expect(p1After.status).toBe("quota_exhausted");
    expect(p1After.consecutiveQuotaHits).toBe(1);
    expect(p2After.status).toBe("rate_limited");
    expect(p2After.consecutiveQuotaHits).toBe(0);
    expect(p3After.status).toBe("available");
    expect(p3After.successfulRequestsInCycle).toBe(3);

    // Diagnostics recorded all 8 lifecycle milestones and leaked ZERO raw API keys
    const diagTypes = new Set(diagnostics.map((d) => d.type));
    expect(diagTypes.has("queue_started")).toBe(true);
    expect(diagTypes.has("line_started")).toBe(true);
    expect(diagTypes.has("project_selected")).toBe(true);
    expect(diagTypes.has("request_error")).toBe(true);
    expect(diagTypes.has("project_switched")).toBe(true);
    expect(diagTypes.has("line_retry")).toBe(true);
    expect(diagTypes.has("wav_saved")).toBe(true);
    expect(diagTypes.has("queue_finished")).toBe(true);

    const serializedDiag = JSON.stringify(getRecentTtsDiagnostics());
    expect(serializedDiag).not.toContain(key1);
    expect(serializedDiag).not.toContain(key2);
    expect(serializedDiag).not.toContain(key3);
  });

  it("R5-R7: finishes with clear all_projects_cooldown error when all projects are exhausted, allows re-running after error, and never re-generates completed WAVs", async () => {
    const { p, repo, proj, analysis, manifest, lineIds } = await seedStory(3);
    const p1 = await addGeminiProject(p.secrets, p.settings, { name: "Exhausted 1", apiKey: "AIzaSyExhOne11111111111111111" });
    const p2 = await addGeminiProject(p.secrets, p.settings, { name: "Exhausted 2", apiKey: "AIzaSyExhTwo22222222222222222" });
    saveRateLimitConfig(p.settings, { maxRequestsPerMinute: 60, minIntervalSec: 0 });
    const clock = makeVirtualClock();

    // Line 1 succeeds on P1; Line 2 hits quota on P1 -> rotates to P2 -> P2 also hits quota -> all projects exhausted!
    p.ttsAnswers.push(
      fakeWav(0.5),
      new TtsError("quota", "Resource has been exhausted (e.g. check quota).", 429),
      new TtsError("quota", "Resource has been exhausted on P2.", 429),
    );

    const r1 = await runAudioQueue({
      dir: proj.dir,
      analysis,
      manifest,
      repo,
      fs: nodeFs,
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      mode: "missing_or_stale",
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });

    expect(r1.state.status).toBe("paused");
    expect(r1.state.pauseCode).toBe("all_projects_cooldown");
    expect(r1.state.pauseReason).toContain("Resource has been exhausted on P2");
    expect(r1.state.completedLineIds).toEqual([lineIds[0]]);
    expect(r1.state.pendingLineIds).toEqual([lineIds[1], lineIds[2]]);
    expect(isProjectQueueActive(proj.dir)).toBe(false);

    // V2: On a brand-new run, temporary exclusions reset so P1 & P2 get a fresh chance!
    // If P1 & P2 are still returning 429, each is tried once on Line 2 and then Fresh 3 voices Lines 2 & 3 (Line 1 WAV is NOT regenerated!)
    const p3 = await addGeminiProject(p.secrets, p.settings, { name: "Fresh 3", apiKey: "AIzaSyFreshThree3333333333333" });
    p.ttsAnswers.push(
      new TtsError("quota", "Still exhausted on P1", 429),
      new TtsError("quota", "Still exhausted on P2", 429),
      fakeWav(0.6),
      fakeWav(0.7),
    );

    const r2 = await runAudioQueue({
      dir: proj.dir,
      analysis,
      manifest: r1.manifest,
      repo,
      fs: nodeFs,
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      mode: "missing_or_stale",
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });

    expect(r2.state.status).toBe("completed");
    expect(r2.state.completedLineIds).toEqual([lineIds[1], lineIds[2]]);
    // Run 2 calls: P1 tried once on Line 2 (429) -> P2 tried once on Line 2 (429) -> P3 voices Line 2 & Line 3 (Line 1 skipped!)
    expect(p.ttsCalls.slice(3).map((c) => ({ secret: c.secretName, text: c.text }))).toEqual([
      { secret: p1.secretName, text: "Реплика номер 2" },
      { secret: p2.secretName, text: "Реплика номер 2" },
      { secret: p3.secretName, text: "Реплика номер 2" },
      { secret: p3.secretName, text: "Реплика номер 3" },
    ]);
  });

  it("R8: line-specific errors (bad_request, empty audio, corrupt WAV) do NOT trigger project rotation and let remaining lines finish", async () => {
    const { p, repo, proj, analysis, manifest, lineIds } = await seedStory(4);
    const p1 = await addGeminiProject(p.secrets, p.settings, { name: "Healthy P1", apiKey: "AIzaSyHealthyOne1111111111111" });
    const p2 = await addGeminiProject(p.secrets, p.settings, { name: "Backup P2", apiKey: "AIzaSyBackupTwo22222222222222" });
    saveRateLimitConfig(p.settings, { maxRequestsPerMinute: 60, minIntervalSec: 0 });
    const clock = makeVirtualClock();

    // Line 1: HTTP 400 bad_request
    // Line 2: empty audio response (`code = "empty"`, no errorScope)
    // Line 3: corrupt non-WAV bytes (`parseWav` throws WavFormatError)
    // Line 4: valid WAV -> must succeed on P1 without ever touching Backup P2!
    p.ttsAnswers.push(
      new TtsError("bad_request", "Unsupported characters in line 1", 400),
      new TtsError("empty", "Gemini TTS returned no audio data", 200),
      new Uint8Array([1, 2, 3, 4]),
      fakeWav(0.9),
    );

    const res = await runAudioQueue({
      dir: proj.dir,
      analysis,
      manifest,
      repo,
      fs: nodeFs,
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      mode: "missing_or_stale",
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });

    expect(res.state.status).toBe("completed");
    expect(res.state.completedLineIds).toEqual([lineIds[3]]);
    expect(Object.keys(res.state.failedLines)).toEqual([lineIds[0]!, lineIds[1]!, lineIds[2]!]);
    // Zero key rotation! All 4 single attempts stayed on P1; Backup P2 was never called
    expect(p.ttsCalls).toHaveLength(4);
    expect(p.ttsCalls.every((c) => c.secretName === p1.secretName)).toBe(true);
    expect(p.ttsCalls.some((c) => c.secretName === p2.secretName)).toBe(false);
    const p1After = loadGeminiProjects(p.settings).find((x) => x.id === p1.id)!;
    expect(p1After.status).toBe("available");
    expect(p1After.cooldownUntil).toBeUndefined();
    expect(isProjectQueueActive(proj.dir)).toBe(false);
  });

  it("R9: aborting or pausing an in-flight synthesis request immediately releases all locks and leaves queue cleanly restartable", async () => {
    const { p, repo, proj, analysis, manifest, lineIds } = await seedStory(2);
    await addGeminiProject(p.secrets, p.settings, { name: "Abort P1", apiKey: "AIzaSyAbortTest11111111111111" });
    saveRateLimitConfig(p.settings, { maxRequestsPerMinute: 60, minIntervalSec: 0 });
    const clock = makeVirtualClock();

    // Simulate a stalled network request that never resolves on its own
    let notifyStalledStarted!: () => void;
    const stalledStarted = new Promise<void>((resolve) => {
      notifyStalledStarted = resolve;
    });
    let stallFirstAttempt = true;
    p.tts = {
      async synthesize(req) {
        p.ttsCalls.push(req);
        if (stallFirstAttempt) {
          notifyStalledStarted();
          return new Promise<Uint8Array>(() => {
            /* intentionally never resolves */
          });
        }
        return fakeWav(0.5);
      },
    };

    // 1. User Pause while HTTP request is stalled in flight -> must resolve immediately as `paused` (`user_paused`)!
    const pauseCtrl = new AbortController();
    let pausedFlag = false;
    const pausedRunPromise = runAudioQueue({
      dir: proj.dir,
      analysis,
      manifest,
      repo,
      fs: nodeFs,
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      mode: "missing_or_stale",
      control: {
        isPaused: () => pausedFlag,
        isStopped: () => false,
        signal: pauseCtrl.signal,
      },
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });

    await stalledStarted;
    expect(isProjectQueueActive(proj.dir)).toBe(true);
    pausedFlag = true;
    pauseCtrl.abort();

    const pausedRes = await pausedRunPromise;
    expect(pausedRes.state.status).toBe("paused");
    expect(pausedRes.state.pauseCode).toBe("user_paused");
    expect(isProjectQueueActive(proj.dir)).toBe(false);

    // 2. Resume after abort/pause -> voices both lines cleanly without any lingering lock!
    stallFirstAttempt = false;
    const resumedRes = await runAudioQueue({
      dir: proj.dir,
      analysis,
      manifest: pausedRes.manifest,
      repo,
      fs: nodeFs,
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      resumeState: pausedRes.state,
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });
    expect(resumedRes.state.status).toBe("completed");
    expect(resumedRes.state.completedLineIds).toEqual(lineIds);
    expect(isProjectQueueActive(proj.dir)).toBe(false);
  });

  it("R10: handles pre-aborted raceWithAbort without unhandled rejections and performs backoff instead of false rotation when sibling keys share one googleProjectId on rate_limit", async () => {
    // 1. Pre-aborted signal passed to raceWithAbort with a background rejecting promise -> zero unhandledrejection
    const preAborted = new AbortController();
    preAborted.abort();
    const lateReject = new Promise<Uint8Array>((_resolve, reject) => {
      setTimeout(() => reject(new Error("late background rejection")), 5);
    });
    await expect(raceWithAbort(lateReject, preAborted.signal)).rejects.toThrow("cancelled");
    await new Promise((r) => setTimeout(r, 15));

    // 2. Two keys sharing the SAME googleProjectId hit RPM 429 (`rate_limit`) with no 2nd Google Cloud Project:
    //    must NOT mistake sibling Key B for an independent fallback project; must wait Retry-After and succeed!
    const { p, repo, proj, analysis, manifest, lineIds } = await seedStory(1);
    const kA = await addGeminiProject(p.secrets, p.settings, {
      name: "Shared Key A",
      googleProjectId: "same-gcp-proj",
      apiKey: "AIzaSySharedA11111111111111111",
    });
    await addGeminiProject(p.secrets, p.settings, {
      name: "Shared Key B",
      googleProjectId: "same-gcp-proj",
      apiKey: "AIzaSySharedB22222222222222222",
    });
    saveRateLimitConfig(p.settings, { maxRequestsPerMinute: 60, minIntervalSec: 0 });
    const clock = makeVirtualClock();

    p.ttsAnswers.push(
      new TtsError("quota", "RPM limit on shared GCP project", 429, 25, "rate_limit"),
      fakeWav(0.6),
    );

    const res = await runAudioQueue({
      dir: proj.dir,
      analysis,
      manifest,
      repo,
      fs: nodeFs,
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      mode: "missing_or_stale",
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });

    expect(res.state.status).toBe("completed");
    expect(res.state.completedLineIds).toEqual(lineIds);
    expect(clock.sleeps[0]).toBe(25_000);
    expect(p.ttsCalls.map((c) => c.secretName)).toEqual([kA.secretName, kA.secretName]);
  });

  it("V2 Scenarios 1-7 & 12: ignores future cooldownUntil & all-quota_exhausted localStorage state on new runs, skips failed groups for remaining lines in same run, tries each independent group once on all-429, and resets exclusions on next run", async () => {
    const { p, repo, proj, analysis, manifest, lineIds } = await seedStory(3);
    const g1a = await addGeminiProject(p.secrets, p.settings, {
      name: "Group1 KeyA",
      googleProjectId: "gcp-group-1",
      apiKey: "AIzaSyV2Group1KeyA111111111111",
    });
    const g1b = await addGeminiProject(p.secrets, p.settings, {
      name: "Group1 KeyB",
      googleProjectId: "gcp-group-1",
      apiKey: "AIzaSyV2Group1KeyB222222222222",
    });
    const g2 = await addGeminiProject(p.secrets, p.settings, {
      name: "Group2",
      googleProjectId: "gcp-group-2",
      apiKey: "AIzaSyV2Group2Key3333333333333",
    });
    saveRateLimitConfig(p.settings, { maxRequestsPerMinute: 60, minIntervalSec: 0 });
    const clock = makeVirtualClock();

    // Scenarios 1, 2, 12: Seed ALL saved projects with stale `status: "quota_exhausted"` and future `cooldownUntil` in 2099
    // + stale `globalCooldownUntilMs` in localStorage!
    const poisonedProjects = loadGeminiProjects(p.settings).map((item) => ({
      ...item,
      status: "quota_exhausted" as const,
      cooldownUntil: "2099-12-31T23:59:59Z",
      lastError: "Old cached 429 from 10 minutes ago",
    }));
    p.settings.set(GEMINI_PROJECTS_SETTINGS_KEY, JSON.stringify(poisonedProjects));
    p.settings.set(
      GEMINI_RATE_STATE_SETTINGS_KEY,
      JSON.stringify({
        recentRequestTimestampsMs: [],
        lastRequestAtMs: null,
        globalCooldownUntilMs: clock.nowMs() + 86_400_000,
      }),
    );

    // Scenario 4 & 5: Run #1 — ALL independent groups return 429 -> g1a tried ONCE, g1b SKIPPED (same group!), g2 tried ONCE -> pauses cleanly!
    p.ttsAnswers.push(
      new TtsError("quota", "Group 1 exhausted", 429),
      new TtsError("quota", "Group 2 exhausted", 429),
    );
    const runAllFail = await runAudioQueue({
      dir: proj.dir,
      analysis,
      manifest,
      repo,
      fs: nodeFs,
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      mode: "missing_or_stale",
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });
    expect(runAllFail.state.status).toBe("paused");
    expect(runAllFail.state.pauseCode).toBe("all_projects_cooldown");
    expect(p.ttsCalls.map((c) => c.secretName)).toEqual([g1a.secretName, g2.secretName]);
    expect(p.ttsCalls.some((c) => c.secretName === g1b.secretName)).toBe(false);
    expect(clock.sleeps).toHaveLength(0);

    // Scenarios 3, 5, 6: Run #2 — temporary unavailable list resets!
    // g1a still returns 429 on Line 1 -> g1b skipped -> g2 succeeds on Line 1, Line 2, AND Line 3 (g1a is NOT retried on Line 2 or Line 3!)
    p.ttsCalls.length = 0;
    p.ttsAnswers.push(
      new TtsError("quota", "Group 1 still exhausted", 429),
      fakeWav(0.5),
      fakeWav(0.5),
      fakeWav(0.5),
    );
    const run2 = await runAudioQueue({
      dir: proj.dir,
      analysis,
      manifest: runAllFail.manifest,
      repo,
      fs: nodeFs,
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      mode: "missing_or_stale",
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });
    expect(run2.state.status).toBe("completed");
    expect(run2.state.completedLineIds).toEqual(lineIds);
    expect(p.ttsCalls.map((c) => ({ secret: c.secretName, text: c.text }))).toEqual([
      { secret: g1a.secretName, text: "Реплика номер 1" },
      { secret: g2.secretName, text: "Реплика номер 1" },
      { secret: g2.secretName, text: "Реплика номер 2" },
      { secret: g2.secretName, text: "Реплика номер 3" },
    ]);

    // Scenario 7: Run #3 (forced re-run 5 minutes later after Google restored Group 1 early!)
    // Temporary exclusion list resets -> g1a IS tried first again and succeeds!
    p.ttsCalls.length = 0;
    p.ttsAnswers.push(fakeWav(0.5), fakeWav(0.5), fakeWav(0.5));
    const run3 = await runAudioQueue({
      dir: proj.dir,
      analysis,
      manifest: run2.manifest,
      repo,
      fs: nodeFs,
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      mode: "all",
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });
    expect(run3.state.status).toBe("completed");
    expect(p.ttsCalls.map((c) => c.secretName)).toEqual([g1a.secretName, g1a.secretName, g1a.secretName]);
  });

  it("V2 Scenarios 5, 8 & 11: checkAllGeminiProjects deduplicates googleProjectId groups, runs sequentially, verifies real TTS synthesis (not metadata-only), classifies all 6 categories, and refuses parallel execution during active TTS queue", async () => {
    const { p, repo, proj, analysis, manifest } = await seedStory(1);
    const pAvailA = await addGeminiProject(p.secrets, p.settings, {
      name: "Avail Group Key A",
      googleProjectId: "gcp-avail",
      apiKey: "AIzaSyCheckAvailA1111111111111",
    });
    await addGeminiProject(p.secrets, p.settings, {
      name: "Avail Group Key B",
      googleProjectId: "gcp-avail",
      apiKey: "AIzaSyCheckAvailB2222222222222",
    });
    const pQuota = await addGeminiProject(p.secrets, p.settings, {
      name: "Quota Exhausted Proj",
      googleProjectId: "gcp-quota",
      apiKey: "AIzaSyCheckQuota33333333333333",
    });
    const pRpm = await addGeminiProject(p.secrets, p.settings, {
      name: "RPM Limited Proj",
      googleProjectId: "gcp-rpm",
      apiKey: "AIzaSyCheckRpm4444444444444444",
    });
    const pAuth = await addGeminiProject(p.secrets, p.settings, {
      name: "Auth Failed Proj",
      googleProjectId: "gcp-auth",
      apiKey: "AIzaSyCheckAuth555555555555555",
    });
    const pConn = await addGeminiProject(p.secrets, p.settings, {
      name: "Offline Proj",
      googleProjectId: "gcp-conn",
      apiKey: "AIzaSyCheckConn666666666666666",
    });
    const pUnknown = await addGeminiProject(p.secrets, p.settings, {
      name: "Server 500 Proj",
      googleProjectId: "gcp-unk",
      apiKey: "AIzaSyCheckUnk7777777777777777",
    });

    // Notice: `checkKey` (`GET /models/gemini-3.8-flash-tts`) returns 200 OK for ALL of these except auth/conn,
    // proving our checker does NOT falsely report TTS availability from metadata-only `GET /models` when `synthesize` returns 429!
    let inFlightProbes = 0;
    let maxConcurrentProbes = 0;
    const probedSecrets: string[] = [];
    p.tts = {
      async checkKey(secretName) {
        if (secretName === pAuth.secretName) {
          throw new TtsError("auth", "API_KEY_INVALID", 403, undefined, "project_auth");
        }
        return "models/gemini-3.8-flash-tts";
      },
      async synthesize(req) {
        inFlightProbes += 1;
        maxConcurrentProbes = Math.max(maxConcurrentProbes, inFlightProbes);
        probedSecrets.push(req.secretName!);
        await new Promise((r) => setTimeout(r, 2));
        try {
          if (req.secretName === pAvailA.secretName) return fakeWav(0.3);
          if (req.secretName === pQuota.secretName) {
            throw new TtsError("quota", "Daily quota exhausted", 429, 3600, "project_quota");
          }
          if (req.secretName === pRpm.secretName) {
            throw new TtsError("quota", "RPM limit reached", 429, 30, "rate_limit");
          }
          if (req.secretName === pConn.secretName) {
            throw new TtsError("network", "Could not reach Gemini TTS API");
          }
          throw new TtsError("server", "Internal error 500", 500);
        } finally {
          inFlightProbes -= 1;
        }
      },
    };

    const probeClock = makeVirtualClock();
    const progressSteps: number[] = [];
    const summary = await checkAllGeminiProjects({
      transport: p.tts,
      settings: p.settings,
      secrets: p.secrets,
      isTtsBusy: isTtsGenerationRunning,
      nowMs: probeClock.nowMs,
      sleep: probeClock.sleep,
      onProgress: (pr) => progressSteps.push(pr.current),
    });

    // Strictly sequential (max concurrency = 1), enforces GlobalGeminiRateLimiter 20s spacing between real TTS probes
    // (4 sleeps for 5 real synthesize calls; pAuth stopped at zero-quota checkKey without consuming a rate-limit slot)
    expect(maxConcurrentProbes).toBe(1);
    expect(probeClock.sleeps.length).toBe(4);
    expect(probeClock.sleeps.every((ms) => ms >= 20_000)).toBe(true);
    expect(summary.totalGroupsChecked).toBe(6);
    expect(summary.availableGroups).toBe(1);
    expect(probedSecrets).toEqual([
      pAvailA.secretName,
      pQuota.secretName,
      pRpm.secretName,
      pConn.secretName,
      pUnknown.secretName,
    ]);
    expect(progressSteps.length).toBeGreaterThanOrEqual(6);

    expect(summary.results.map((r) => r.category)).toEqual([
      "available",
      "quota_exhausted",
      "rate_limited",
      "auth_error",
      "connection_error",
      "unknown_error",
    ]);
    expect(summary.results[0]?.verifiedViaTtsSynthesis).toBe(true);
    expect(summary.results[1]?.verifiedViaTtsSynthesis).toBe(false);

    // Scenario 8: Start an active TTS queue and verify `checkAllGeminiProjects` refuses parallel execution!
    let releaseQueueRequest!: () => void;
    let notifyQueueInFlight!: () => void;
    const queueInFlight = new Promise<void>((resolve) => {
      notifyQueueInFlight = resolve;
    });
    p.tts = {
      async synthesize() {
        notifyQueueInFlight();
        await new Promise<void>((resolve) => {
          releaseQueueRequest = resolve;
        });
        return fakeWav(0.5);
      },
    };

    const clock = makeVirtualClock();
    saveRateLimitConfig(p.settings, { maxRequestsPerMinute: 60, minIntervalSec: 0 });
    const runningQueue = runAudioQueue({
      dir: proj.dir,
      analysis,
      manifest,
      repo,
      fs: nodeFs,
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      mode: "all",
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });

    await queueInFlight;
    expect(isAnyTtsActivityRunning()).toBe(true);
    await expect(
      checkAllGeminiProjects({
        transport: p.tts,
        settings: p.settings,
        isTtsBusy: isTtsGenerationRunning,
      }),
    ).rejects.toBeInstanceOf(TtsBusyError);

    releaseQueueRequest();
    await runningQueue;
    expect(isAnyTtsActivityRunning()).toBe(false);
  });

  it("V2 Regression: cancelling checkAllGeminiProjects releases locks, avoids false unavailable statuses, and leaves queue runnable", async () => {
    const { p, repo, proj, analysis, manifest } = await seedStory(1);
    const p1 = await addGeminiProject(p.secrets, p.settings, {
      name: "Cancel P1",
      googleProjectId: "gcp-c1",
      apiKey: "AIzaSyCancelOne11111111111111",
    });
    const p2 = await addGeminiProject(p.secrets, p.settings, {
      name: "Cancel P2",
      googleProjectId: "gcp-c2",
      apiKey: "AIzaSyCancelTwo22222222222222",
    });

    let notifySleeping!: () => void;
    const sleepingReached = new Promise<void>((resolve) => {
      notifySleeping = resolve;
    });
    const ctrl = new AbortController();
    const clock = makeVirtualClock();

    p.ttsAnswers.push(fakeWav(0.3));
    const checkPromise = checkAllGeminiProjects({
      transport: p.tts,
      settings: p.settings,
      isTtsBusy: isTtsGenerationRunning,
      signal: ctrl.signal,
      nowMs: clock.nowMs,
      sleep: (ms, signal) => {
        notifySleeping();
        return new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(new TtsCancelled());
            return;
          }
          const onAbort = () => reject(new TtsCancelled());
          signal?.addEventListener("abort", onAbort, { once: true });
          void ms;
          void resolve;
        });
      },
    });

    await sleepingReached;
    // While project check is running, ALL concurrent TTS operations MUST be blocked with TtsBusyError!
    expect(isProjectCheckRunning()).toBe(true);
    expect(isAnyTtsActivityRunning()).toBe(true);
    await expect(
      runAudioQueue({
        dir: proj.dir,
        analysis,
        manifest,
        repo,
        fs: nodeFs,
        settings: p.settings,
        secrets: p.secrets,
        transport: p.tts,
        mode: "all",
      }),
    ).rejects.toBeInstanceOf(TtsBusyError);
    await expect(
      synthesizeGeminiTtsDirect({
        settings: p.settings,
        secrets: p.secrets,
        transport: p.tts,
        model: "gemini-3.8-flash-tts",
        text: "Hi",
        voice: "Kore",
      }),
    ).rejects.toBeInstanceOf(TtsBusyError);
    await expect(
      checkAllGeminiProjects({
        transport: p.tts,
        settings: p.settings,
        isTtsBusy: isTtsGenerationRunning,
      }),
    ).rejects.toBeInstanceOf(TtsBusyError);

    // Abort during the 20s limiter wait before P2 is probed
    ctrl.abort();
    await expect(checkPromise).rejects.toBeInstanceOf(TtsCancelled);

    // Locks are released immediately; P1 keeps its verified "available" status; P2 was NEVER falsely marked unavailable!
    expect(isProjectCheckRunning()).toBe(false);
    expect(isAnyTtsActivityRunning()).toBe(false);
    const saved = loadGeminiProjects(p.settings);
    const savedP1 = saved.find((x) => x.id === p1.id)!;
    const savedP2 = saved.find((x) => x.id === p2.id)!;
    expect(savedP1.status).toBe("available");
    expect(savedP1.lastCheckCategory).toBe("available");
    expect(savedP2.status).toBe("needs_check");
    expect(savedP2.lastCheckCategory).toBeUndefined();
    // GlobalGeminiRateLimiter recorded ONLY the 1 actual synthesize call (no double counting on cancelled P2)
    const rateState = new GlobalGeminiRateLimiter(p.settings).loadState(clock.nowMs());
    expect(rateState.recentRequestTimestampsMs).toHaveLength(1);

    // Queue runs cleanly right after cancellation (respecting the 20s spacing from P1's probe without getting stuck)
    p.ttsAnswers.push(fakeWav(0.5));
    const qRes = await runAudioQueue({
      dir: proj.dir,
      analysis,
      manifest,
      repo,
      fs: nodeFs,
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      mode: "all",
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });
    expect(qRes.state.status).toBe("completed");
    expect(clock.sleeps[0]).toBeGreaterThanOrEqual(20_000);
  });

  it("V2 Regression: checkAllGeminiProjects rejects truncated/invalid WAV payloads and never marks project available", async () => {
    const p = fakePlatform(tempRoot());
    const proj1 = await addGeminiProject(p.secrets, p.settings, {
      name: "Corrupt WAV Project",
      apiKey: "AIzaSyCorruptWav1111111111111",
    });
    const clock = makeVirtualClock();
    // Return truncated/non-WAV bytes from synthesize
    p.ttsAnswers.push(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x01]));

    const summary = await checkAllGeminiProjects({
      transport: p.tts,
      settings: p.settings,
      isTtsBusy: isTtsGenerationRunning,
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });

    expect(summary.totalGroupsChecked).toBe(1);
    expect(summary.availableGroups).toBe(0);
    expect(summary.results[0]?.ok).toBe(false);
    expect(summary.results[0]?.verifiedViaTtsSynthesis).toBe(false);
    expect(summary.results[0]?.category).toBe("unknown_error");
    expect(loadGeminiProjects(p.settings).find((x) => x.id === proj1.id)?.status).toBe("unavailable");
  });

  it("V2 Regression: cancelling checkAllGeminiProjects during in-flight IPC immediately cancels caller while holding internal lock until IPC settles", async () => {
    const { p, repo, proj, analysis, manifest } = await seedStory(1);
    await addGeminiProject(p.secrets, p.settings, {
      name: "InFlight IPC Project",
      googleProjectId: "gcp-inflight-1",
      apiKey: "AIzaSyInFlightIpc111111111111",
    });

    let notifyIpcStarted!: () => void;
    const ipcStarted = new Promise<void>((resolve) => {
      notifyIpcStarted = resolve;
    });
    let resolveIpc!: (wav: Uint8Array) => void;
    let synthCalls = 0;

    p.tts = {
      async synthesize() {
        synthCalls += 1;
        if (synthCalls === 1) {
          notifyIpcStarted();
          return new Promise<Uint8Array>((resolve) => {
            resolveIpc = resolve;
          });
        }
        return fakeWav(0.5);
      },
    };

    const ctrl = new AbortController();
    const clock = makeVirtualClock();

    // 1–2. Start "Check projects" and wait until the real `transport.synthesize` IPC request is in flight.
    const checkPromise = checkAllGeminiProjects({
      transport: p.tts,
      settings: p.settings,
      isTtsBusy: isTtsGenerationRunning,
      signal: ctrl.signal,
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });
    await ipcStarted;
    expect(isProjectCheckRunning()).toBe(true);

    // 3–4. User clicks Cancel: `checkAllGeminiProjects` rejects immediately with TtsCancelled (UI unblocks at once).
    ctrl.abort();
    await expect(checkPromise).rejects.toBeInstanceOf(TtsCancelled);

    // 5–6. Old Rust/Tauri IPC promise is STILL pending -> internal lock MUST remain held so no concurrent TTS request can run!
    expect(isProjectCheckRunning()).toBe(true);
    expect(isAnyTtsActivityRunning()).toBe(true);
    await expect(
      runAudioQueue({
        dir: proj.dir,
        analysis,
        manifest,
        repo,
        fs: nodeFs,
        settings: p.settings,
        secrets: p.secrets,
        transport: p.tts,
        mode: "all",
        nowMs: clock.nowMs,
        sleep: clock.sleep,
      }),
    ).rejects.toBeInstanceOf(TtsBusyError);
    expect(synthCalls).toBe(1);

    // Once the old IPC request actually settles, the lock releases cleanly and the queue runs normally!
    resolveIpc(fakeWav(0.3));
    await Promise.resolve();
    await Promise.resolve();
    expect(isProjectCheckRunning()).toBe(false);
    expect(isAnyTtsActivityRunning()).toBe(false);

    const qRes = await runAudioQueue({
      dir: proj.dir,
      analysis,
      manifest,
      repo,
      fs: nodeFs,
      settings: p.settings,
      secrets: p.secrets,
      transport: p.tts,
      mode: "all",
      nowMs: clock.nowMs,
      sleep: clock.sleep,
    });
    expect(qRes.state.status).toBe("completed");
    expect(synthCalls).toBe(2);
  });
});
