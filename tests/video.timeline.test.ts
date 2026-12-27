import { describe, expect, it } from "vitest";
import { AnalysisBuilder } from "../src/core/analysis/builder";
import { createDefaultAudioManifest } from "../src/core/audio/engine";
import { createDefaultBackgroundManifest } from "../src/core/backgrounds/engine";
import type { ProjectData } from "../src/core/types";
import { computeCoverCrop, computeFrameLayout, getSafeMargins } from "../src/core/video/layout";
import { formatSrtTimestamp, generateSrt, wrapSubtitleText } from "../src/core/video/srt";
import { buildVideoTimeline } from "../src/core/video/timeline";

function makeProject(format: "16:9" | "9:16" = "16:9"): ProjectData {
  return {
    schemaVersion: 1,
    id: "proj-1",
    name: "Вампирская история",
    language: "ru",
    format,
    status: "analyzed",
    createdAt: "2026-12-14T00:00:00Z",
    updatedAt: "2026-12-14T00:00:00Z",
    script: {
      source: "paste",
      textSha256: "abc123",
      charCount: 120,
      updatedAt: "2026-12-14T00:00:00Z",
    },
    characters: [
      {
        id: "pc-arina",
        name: "Арина",
        image: {
          file: "characters/originals/pc-arina-11111111.png",
          mime: "image/png",
          bytes: 2048,
          sha256: "11111111",
          originalName: "arina.png",
          addedAt: "2026-12-14T00:00:00Z",
        },
        previousImages: [],
        cutout: null,
      },
      {
        id: "pc-artem",
        name: "Артём",
        image: {
          file: "characters/originals/pc-artem-22222222.jpg",
          mime: "image/jpeg",
          bytes: 2048,
          sha256: "22222222",
          originalName: "artem.jpg",
          addedAt: "2026-12-14T00:00:00Z",
        },
        previousImages: [],
        cutout: null,
      },
    ],
  };
}

describe("Video timeline, readiness diagnostics, SRT, and 16:9 / 9:16 layout", () => {
  it("builds exact cumulative timeline from real WAV durations, mixed sample rates, pauses, transitions, and skips excluded lines", () => {
    const project = makeProject("16:9");
    const b = new AnalysisBuilder("ru");
    const arina = b.character("Арина");
    arina.imageCharacterId = "pc-arina";
    const artem = b.character("Артём");
    artem.imageCharacterId = "pc-artem";
    const liza = b.character("Лиза"); // intentionally unmapped imageCharacterId

    b.setLocation("Кинотеатр", "Зал с большим экраном");
    const l1 = b.line({ kind: "dialogue", speakerId: arina.id, text: "Этот фильм был жутким!", origin: "ai" });
    const lExcluded = b.line({ kind: "narration", speakerId: null, text: "Авторская ремарка", included: false, origin: "ai" });
    const l2 = b.line({ kind: "dialogue", speakerId: artem.id, text: "Не бойся, я рядом.", origin: "ai" });

    b.setLocation("Ночная площадь", "Фонари и туман");
    const l3 = b.line({
      kind: "dialogue",
      speakerId: liza.id,
      text: "Мы точно повернули туда? Тут слишком тихо и темно вокруг нас.",
      transition: "fade",
      origin: "ai",
    });

    const analysis = b.build({ method: "gemini-generated", scriptSha256: "abc123", now: "2026-12-14T00:00:00Z" });
    const loc1 = analysis.locations[0]!;
    const loc2 = analysis.locations[1]!;

    const audio = createDefaultAudioManifest(() => "2026-12-14T00:00:00Z");
    audio.timing = { interLinePauseSec: 0.35, sceneTransitionPauseSec: 0.7 };
    // Mixed sample rates: Gemini 24000 Hz + Piper 22050 Hz, with fractional real WAV durations
    audio.lines[l1.id] = {
      lineId: l1.id,
      engine: "gemini",
      file: `audio/lines/${l1.id}.wav`,
      cacheKey: "k1",
      durationSec: 2.345,
      sampleRate: 24000,
      channels: 1,
      bitsPerSample: 16,
      bytes: 112600,
      model: "gemini-3.8-flash-tts",
      voiceName: "Aoede",
      createdAt: "2026-12-14T00:00:00Z",
    };
    audio.lines[l2.id] = {
      lineId: l2.id,
      engine: "piper",
      file: `audio/lines/${l2.id}.wav`,
      cacheKey: "k2",
      durationSec: 1.812,
      sampleRate: 22050,
      channels: 1,
      bitsPerSample: 16,
      bytes: 80000,
      model: "ru_RU-dmitri-medium",
      voiceName: "ru_RU-dmitri-medium",
      createdAt: "2026-12-14T00:00:00Z",
    };
    audio.lines[l3.id] = {
      lineId: l3.id,
      engine: "gemini",
      file: `audio/lines/${l3.id}.wav`,
      cacheKey: "k3",
      durationSec: 3.108,
      sampleRate: 24000,
      channels: 1,
      bitsPerSample: 16,
      bytes: 149000,
      model: "gemini-3.8-flash-tts",
      voiceName: "Kore",
      createdAt: "2026-12-14T00:00:00Z",
    };

    const bg = createDefaultBackgroundManifest("2026-12-14T00:00:00Z");
    bg.locations[loc1.id] = {
      locationId: loc1.id,
      locationName: loc1.name,
      active: {
        id: "bg1",
        file: "backgrounds/loc1.png",
        mime: "image/png",
        bytes: 1000,
        sha256: "a1",
        width: 1920,
        height: 1080,
        aspectRatio: "16:9",
        source: "ai",
        createdAt: "2026-12-14T00:00:00Z",
      },
      history: [],
    };
    bg.locations[loc2.id] = {
      locationId: loc2.id,
      locationName: loc2.name,
      active: {
        id: "bg2",
        file: "backgrounds/loc2.png",
        mime: "image/png",
        bytes: 1000,
        sha256: "a2",
        width: 720,
        height: 1280,
        aspectRatio: "9:16", // mismatch with 16:9 project
        source: "upload",
        createdAt: "2026-12-14T00:00:00Z",
      },
      history: [],
    };

    const tl = buildVideoTimeline({
      project,
      analysis,
      audioManifest: audio,
      backgroundManifest: bg,
      characterImageHasAlpha: { "pc-arina": true, "pc-artem": false },
    });

    // Excluded narration line is strictly omitted
    expect(tl.lines.map((l) => l.lineId)).toEqual([l1.id, l2.id, l3.id]);
    expect(tl.lines.find((l) => l.lineId === lExcluded.id)).toBeUndefined();

    // Mixed sample rates detected
    expect(tl.sampleRates).toEqual([22050, 24000]);

    // Exact integer-millisecond cumulative timestamps (zero rounding drift!)
    // Line 1: 0 .. 2345 (+350 inter-line pause) = 2695
    // Line 2: 2695 .. 4507 (+700 scene transition pause) = 5207
    // Line 3: 5207 .. 8315 (+0 final pause) = 8315
    expect(tl.lines[0]).toMatchObject({ startMs: 0, speechEndMs: 2345, pauseAfterMs: 350, endMs: 2695 });
    expect(tl.lines[1]).toMatchObject({ startMs: 2695, speechEndMs: 4507, pauseAfterMs: 700, endMs: 5207 });
    expect(tl.lines[2]).toMatchObject({ startMs: 5207, speechEndMs: 8315, pauseAfterMs: 0, endMs: 8315 });
    expect(tl.totalDurationMs).toBe(8315);

    // Scene transitions & character roster
    expect(tl.scenes).toHaveLength(2);
    expect(tl.scenes[0]).toMatchObject({ transition: "cut", startMs: 0, endMs: 5207, durationMs: 5207 });
    expect(tl.scenes[0]?.characterIds).toEqual([arina.id, artem.id]);
    expect(tl.scenes[1]).toMatchObject({ transition: "fade", startMs: 5207, endMs: 8315, durationMs: 3108 });
    expect(tl.scenes[1]?.characterIds).toEqual([liza.id]);

    // Diagnostics: no blockers (all WAVs & backgrounds exist), 3 warnings (bg mismatch, char no image, opaque bg)
    expect(tl.readyForExport).toBe(true);
    expect(tl.issues.map((i) => i.code)).toEqual([
      "background_format_mismatch",
      "character_no_image",
      "character_opaque_background",
    ]);

    // SRT generation with exact Cyrillic timestamps
    expect(formatSrtTimestamp(0)).toBe("00:00:00,000");
    expect(formatSrtTimestamp(3_661_045)).toBe("01:01:01,045");
    const srt = generateSrt(tl);
    expect(srt).toContain("1\n00:00:00,000 --> 00:00:02,345\nЭтот фильм был жутким!");
    expect(srt).toContain("2\n00:00:02,695 --> 00:00:04,507\nНе бойся, я рядом.");
    expect(srt).toContain("3\n00:00:05,207 --> 00:00:08,315\n");
    expect(srt).toContain("Мы точно повернули туда?");
    expect(srt).not.toContain("Авторская ремарка");
  });

  it("handles missing WAV, stale WAV, missing background, and missing analysis as proper blockers/warnings without breaking preview timing", () => {
    const project = makeProject("9:16");

    // No analysis at all -> blocker
    const emptyTl = buildVideoTimeline({ project, analysis: null });
    expect(emptyTl.readyForExport).toBe(false);
    expect(emptyTl.issues[0]?.code).toBe("no_analysis");

    // Missing WAV + stale WAV + missing background
    const b = new AnalysisBuilder("ru");
    const arina = b.character("Арина");
    arina.imageCharacterId = "pc-arina";
    b.setLocation("Лес");
    const l1 = b.line({ kind: "dialogue", speakerId: arina.id, text: "Первая реплика без озвучки.", origin: "ai" });
    const l2 = b.line({ kind: "dialogue", speakerId: arina.id, text: "Вторая с устаревшим WAV.", origin: "ai" });
    const analysis = b.build({ method: "gemini-generated", scriptSha256: "abc123", now: "2026-12-14T00:00:00Z" });

    const audio = createDefaultAudioManifest(() => "2026-12-14T00:00:00Z");
    audio.lines[l2.id] = {
      lineId: l2.id,
      file: `audio/lines/${l2.id}.wav`,
      cacheKey: "old",
      durationSec: 2.0,
      sampleRate: 24000,
      channels: 1,
      bitsPerSample: 16,
      bytes: 96000,
      model: "gemini-3.8-flash-tts",
      voiceName: "Aoede",
      createdAt: "2026-12-14T00:00:00Z",
    };

    const tl = buildVideoTimeline({
      project,
      analysis,
      audioManifest: audio,
      backgroundManifest: createDefaultBackgroundManifest(),
      lineAudioStatuses: { [l1.id]: "missing", [l2.id]: "stale" },
    });

    expect(tl.width).toBe(1080);
    expect(tl.height).toBe(1920);
    expect(tl.readyForExport).toBe(false);
    expect(tl.hasMissingAudio).toBe(true);
    expect(tl.hasStaleAudio).toBe(true);
    expect(tl.lines[0]?.audioSource).toBe("missing");
    expect(tl.lines[0]?.audioDurationMs).toBeGreaterThanOrEqual(1000);
    expect(tl.lines[1]?.audioSource).toBe("stale_wav");
    expect(tl.lines[1]?.audioDurationMs).toBe(2000);
    expect(tl.issues.map((i) => i.code)).toEqual(["missing_audio", "stale_audio", "missing_background"]);
  });

  it("computes non-overlapping 16:9 and 9:16 layouts with active speaker highlight, safe zones, and both subtitle positions", () => {
    const chars = [
      { id: "c1", name: "Арина", hasImage: true, hasAlpha: true },
      { id: "c2", name: "Артём", hasImage: true, hasAlpha: false },
      { id: "c3", name: "Лиза", hasImage: false, hasAlpha: true },
    ];

    // 1. 16:9 above_speaker -> speaker highlighted, others dimmed, subtitle strictly ABOVE speaker head
    const l16Above = computeFrameLayout({
      format: "16:9",
      characters: chars,
      activeSpeakerId: "c1",
      subtitleText: "Мы точно не должны здесь оставаться ночью!",
      subtitlePosition: "above_speaker",
    });
    expect(l16Above.width).toBe(1920);
    expect(l16Above.height).toBe(1080);
    expect(l16Above.characters).toHaveLength(3);
    const sp16 = l16Above.characters[0]!;
    const listener16 = l16Above.characters[1]!;
    expect(sp16.isSpeaking).toBe(true);
    expect(sp16.brightness).toBe(1.0);
    expect(listener16.isSpeaking).toBe(false);
    expect(listener16.brightness).toBeLessThan(1.0);
    expect(sp16.box.height).toBeGreaterThan(listener16.box.height);

    const sub16Above = l16Above.subtitle!;
    expect(sub16Above.pointerX).not.toBeNull();
    // Strictly above speaker's head (no overlap with character face!) and inside top safe margin
    expect(sub16Above.box.y + sub16Above.box.height).toBeLessThanOrEqual(sp16.box.y - 20);
    expect(sub16Above.box.y).toBeGreaterThanOrEqual(l16Above.safeMargins.top);

    // 2. 9:16 Shorts above_speaker -> respects YouTube Shorts safe margins (top >= 170, right >= 148, bottom >= 340)
    const l9Above = computeFrameLayout({
      format: "9:16",
      characters: chars.slice(0, 2),
      activeSpeakerId: "c2",
      subtitleText: "Тише! Кто-то идёт по коридору прямо к нам!",
      subtitlePosition: "above_speaker",
    });
    const safe9 = getSafeMargins("9:16");
    expect(l9Above.width).toBe(1080);
    expect(l9Above.height).toBe(1920);
    const sp9 = l9Above.characters[1]!;
    const sub9Above = l9Above.subtitle!;
    expect(sub9Above.box.y).toBeGreaterThanOrEqual(safe9.top);
    expect(sub9Above.box.x).toBeGreaterThanOrEqual(safe9.left);
    expect(sub9Above.box.x + sub9Above.box.width).toBeLessThanOrEqual(1080 - safe9.right);
    expect(sub9Above.box.y + sub9Above.box.height).toBeLessThanOrEqual(sp9.box.y - 20);
    expect(sp9.box.y + sp9.box.height).toBeLessThanOrEqual(1920 - safe9.bottom);

    // 3. 9:16 Shorts bottom_center -> stays strictly above Shorts bottom UI bar (>= 340px clearance)
    const l9Bottom = computeFrameLayout({
      format: "9:16",
      characters: chars.slice(0, 2),
      activeSpeakerId: "c1",
      subtitleText: "Бежим обратно к выходу!",
      subtitlePosition: "bottom_center",
    });
    expect(l9Bottom.subtitle!.pointerX).toBeNull();
    expect(l9Bottom.subtitle!.box.y + l9Bottom.subtitle!.box.height).toBeLessThanOrEqual(1920 - safe9.bottom);
    expect(l9Bottom.subtitle!.box.y).toBeGreaterThan(l9Bottom.characters[0]!.box.y + 180); // well below character face

    // 4. Cover crop preserves target aspect ratio with zero distortion
    const wideIntoTall = computeCoverCrop(1920, 1080, 1080, 1920);
    expect(wideIntoTall.sw / wideIntoTall.sh).toBeCloseTo(1080 / 1920, 3);
    const tallIntoWide = computeCoverCrop(1080, 1920, 1920, 1080);
    expect(tallIntoWide.sw / tallIntoWide.sh).toBeCloseTo(1920 / 1080, 3);

    // 5. Cyrillic wrapping keeps all words cleanly
    const wrapped = wrapSubtitleText("Это очень длинная русская реплика персонажа для проверки переноса строк", 26, 3);
    expect(wrapped.length).toBeLessThanOrEqual(3);
    expect(wrapped.join(" ")).toBe("Это очень длинная русская реплика персонажа для проверки переноса строк");
  });
});

it("frames reactions and portrait shots with fixed feet through pauses and two safe subtitle lines", () => {
  for (const format of ["16:9", "9:16"] as const) {
    const input = { format, characters: ["Maya","Alex"].map(id => ({ id, name: id, hasImage: true, hasAlpha: true })),
      subtitlePosition: "above_speaker" as const, activeSpeakerId: "Maya", subtitleText: "Wait! The clock just moved backwards again.",
      focus: { speakerId: "Maya", emotion: "surprised" } };
    const legacy = computeFrameLayout(input);
    expect(computeFrameLayout({ ...input, closeFraming: false })).toEqual(legacy);
    const shot = computeFrameLayout({ ...input, closeFraming: true });
    const pause = computeFrameLayout({ ...input, closeFraming: true, activeSpeakerId: null, subtitleText: "" });
    expect(shot.characters).toHaveLength(2);
    expect(shot.characters[0]!.box).toEqual(pause.characters[0]!.box);
    expect(shot.characters[0]!.box.height).toBeGreaterThan(legacy.characters[0]!.box.height);
    const sub = shot.subtitle!;
    expect(sub.lines.length).toBeLessThanOrEqual(2);
    expect(sub.lines.join(" ")).toBe(input.subtitleText);
    expect(sub.box.y).toBeGreaterThanOrEqual(shot.safeMargins.top);
    expect(sub.box.y + sub.box.height).toBeLessThan(shot.characters[0]!.box.y);
    expect(sub.box.x + sub.box.width).toBeLessThanOrEqual(shot.width - shot.safeMargins.right);
  }
});

it("keeps long close-framing captions readable inside both safe areas", () => {
  for (const format of ["9:16","16:9"] as const) {
    const subtitleText = "Maya watched the lights flicker twice before she noticed the missing door. ".repeat(3).trim();
    const layout = computeFrameLayout({ format, closeFraming:true, characters:[], activeSpeakerId:null,
      subtitleText, subtitlePosition:"above_speaker" });
    const sub = layout.subtitle!;
    expect(sub.lines.join(" ")).toBe(subtitleText);
    expect(sub.fontSize).toBeGreaterThanOrEqual(34);
    expect(Math.max(...sub.lines.map(line => line.length))).toBeLessThanOrEqual(format === "9:16" ? 32 : 62);
    expect(sub.box.y).toBeGreaterThanOrEqual(layout.safeMargins.top);
    expect(sub.box.y + sub.box.height).toBeLessThanOrEqual(layout.height - layout.safeMargins.bottom);
  }
});

it("keeps all scene marks through speech, reaction and pause, including large casts", () => {
  for (const format of ["16:9", "9:16"] as const) for (const closeFraming of [false,true]) {
    for (const count of [2, 5, 8, 13]) {
      const characters = Array.from({length:count}, (_, i) => ({
        id:String(i), name:String(i), hasImage:true, hasAlpha:true, imageAspect:i%2 ? 1.1 : 0.65
      }));
      const layout = (id:string|null) => computeFrameLayout({format, closeFraming, characters,
        subtitleText:"", subtitlePosition:"above_speaker", activeSpeakerId:id,
        focus:{speakerId:id ?? "0",emotion:"surprised"}}).characters;
      const first = layout("0");
      const last = layout(String(count-1));
      const pause = layout(null);
      expect(pause.map(c=>c.box)).toEqual(first.map(c=>c.box));
      expect(first[0]!.box.height).toBeGreaterThan(last[0]!.box.height);
      const marks = (slots:typeof first) => slots.map(c=>[c.characterId,c.centerX,c.box.y+c.box.height]);
      expect(marks(last)).toEqual(marks(first));
      expect(last.map(c=>c.characterId)).toEqual(characters.map(c=>c.id));
      for (const [i,{box:b}] of last.entries()) {
        expect(b.x).toBeGreaterThanOrEqual(getSafeMargins(format).left);
        expect(b.x+b.width).toBeLessThanOrEqual((format==="16:9"?1920:1080)-getSafeMargins(format).right);
        expect(b.y).toBeGreaterThanOrEqual(getSafeMargins(format).top);
        for (const {box:a} of last.slice(0,i))
          expect(a.x+a.width<=b.x || b.x+b.width<=a.x || a.y+a.height<=b.y || b.y+b.height<=a.y).toBe(true);
      }
    }
  }
});
