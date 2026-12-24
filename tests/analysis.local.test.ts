import { describe, expect, it } from "vitest";
import { analyzeLocal, detectFormat } from "../src/core/analysis/local";
import { buildScenes } from "../src/core/analysis/scenes";
import type { Analysis } from "../src/core/analysis/types";
import { analyzeTrailerCandidates } from "../src/core/shorts/analyzer";
import type { ProjectData } from "../src/core/types";
import { buildExportSegments } from "../src/core/video/exporter";
import { generateSrt } from "../src/core/video/srt";
import { buildVideoTimeline } from "../src/core/video/timeline";

const base = { scriptSha256: "x", projectCharacters: [] as { id: string; name: string }[] };

function view(a: Analysis) {
  const name = (id: string | null) => a.characters.find((c) => c.id === id)?.name ?? null;
  return a.lines.map((l) => ({ kind: l.kind, who: name(l.speakerId), text: l.text, review: l.reviewReason, loc: a.locations.find((x) => x.id === l.locationId)?.name }));
}

describe("format A (explicit names)", () => {
  it("English story", () => {
    const text = "Alex: Hi, Mia! Where are you going?\n\nMia: I'm going to the school.\n\nAlex: Wait for me!";
    expect(detectFormat(text).format).toBe("A");
    const a = analyzeLocal({ ...base, text, language: "en" });
    expect(a.method).toBe("rules-a");
    expect(a.characters.map((c) => c.name)).toEqual(["Alex", "Mia"]);
    expect(view(a).map((l) => `${l.who}|${l.text}`)).toEqual(["Alex|Hi, Mia! Where are you going?", "Mia|I'm going to the school.", "Alex|Wait for me!"]);
    expect(a.lines.every((l) => !l.needsReview)).toBe(true);
  });

  it("Russian story with Cyrillic names, ё and case differences", () => {
    const text = "Алёна: Привет!\nМакс: Привет, Алёна!\nалена: Куда идёшь?";
    const a = analyzeLocal({ ...base, text, language: "ru" });
    expect(a.characters.map((c) => c.name)).toEqual(["Алёна", "Макс"]);
    expect(view(a)[2]!.who).toBe("Алёна");
  });

  it("explicit emotion tags only; no invented emotions", () => {
    const a = analyzeLocal({ ...base, text: "Alex (angry): Go away!\nMia: Okay.\nAlex (злится): Уходи!", language: "en" });
    expect(a.lines.map((l) => l.emotion)).toEqual(["angry", "neutral", "angry"]);
  });

  it("location markers group lines into scenes and reuse earlier locations", () => {
    const text = [
      "[Location: School | bright classroom with desks]",
      "Alex: Hi!", "Mia: Hello!",
      "[Location: Park]",
      "Alex: Nice day.",
      "Location: school",
      "Mia: Bye!",
    ].join("\n");
    const a = analyzeLocal({ ...base, text, language: "en" });
    expect(a.locations.map((l) => l.name)).toEqual(["School", "Park"]);
    expect(a.locations[0]!.description).toBe("bright classroom with desks");
    const scenes = buildScenes(a);
    expect(scenes.map((s) => [s.lineIds.length, s.firstUse])).toEqual([[2, true], [1, true], [1, false]]);
    expect(scenes[2]!.locationId).toBe(scenes[0]!.locationId); // same background reused
  });

  it("lines without markers go to one default location", () => {
    const a = analyzeLocal({ ...base, text: "A: one\nB: two", language: "ru" });
    expect(a.locations).toHaveLength(1);
    expect(a.locations[0]!.name).toBe("Локация 1");
  });

  it("does not treat 'He said: ...' or times as speakers", () => {
    const text = "Alex: It is 10:30 now.\nMia: Okay.\nHe said: wait.";
    const a = analyzeLocal({ ...base, text, language: "en" });
    expect(a.characters.map((c) => c.name)).toEqual(["Alex", "Mia", "Narrator"]);
    expect(a.lines[0]!.text).toBe("It is 10:30 now.");
    expect(a.lines[2]!.kind).toBe("narration");
    expect(a.lines[2]!.included).toBe(false);
  });

  it("flags a speaker who appears once and is not a known character", () => {
    const text = "Alex: a\nMia: b\nAlex: c\nMia: d\nВнимание: тут что-то";
    const a = analyzeLocal({ ...base, text, language: "ru" });
    expect(a.lines[4]!.reviewReason).toBe("rare_name");
    const known = analyzeLocal({ ...base, text, language: "ru", projectCharacters: [{ id: "p1", name: "Внимание" }] });
    expect(known.lines[4]!.needsReview).toBe(false);
  });

  it("maps uploaded character images by exact name", () => {
    const a = analyzeLocal({ ...base, text: "Alex: a\nMia: b", language: "en", projectCharacters: [{ id: "p-mia", name: " mia " }, { id: "p-x", name: "Zed" }] });
    expect(a.characters.find((c) => c.name === "Mia")!.imageCharacterId).toBe("p-mia");
    expect(a.characters.find((c) => c.name === "Alex")!.imageCharacterId).toBeNull();
  });
});

describe("format B (literary text, local rules)", () => {
  it("English: names next to speech are assigned, pronouns are flagged, nothing is invented", () => {
    const text = [
      "Alex walked into the room.",
      '"Hi, Mia!" he said.',
      "Mia turned around and smiled.",
      '"I\'m glad you\'re here," she replied.',
      '"Look!" Mia said.',
      'Alex said: "Let\'s go."',
    ].join("\n");
    expect(detectFormat(text).format).toBe("B");
    const a = analyzeLocal({ ...base, text, language: "en", projectCharacters: [{ id: "1", name: "Alex" }, { id: "2", name: "Mia" }] });
    const speech = view(a).filter((l) => l.kind === "dialogue");
    expect(speech).toEqual([
      expect.objectContaining({ text: "Hi, Mia!", who: null, review: "pronoun" }),
      expect.objectContaining({ text: "I'm glad you're here,", who: null, review: "pronoun" }),
      expect.objectContaining({ text: "Look!", who: "Mia", review: null }),
      expect.objectContaining({ text: "Let's go.", who: "Alex", review: null }),
    ]);
    const narration = view(a).filter((l) => l.kind === "narration").map((l) => l.text);
    expect(narration).toEqual(["Alex walked into the room.", "Mia turned around and smiled."]);
    expect(a.lines.filter((l) => l.kind === "narration").every((l) => !l.included)).toBe(true);
  });

  it("unattributed quote is flagged unknown_speaker", () => {
    const a = analyzeLocal({ ...base, text: 'The door opened.\n"Who is there?"', language: "en" });
    const l = a.lines.find((x) => x.kind === "dialogue")!;
    expect(l.speakerId).toBeNull();
    expect(l.reviewReason).toBe("unknown_speaker");
  });

  it("Russian dash dialogue with attribution", () => {
    const text = "— Привет, — сказал Алекс. — Как дела?\n— Хорошо, — ответила Мия.";
    const a = analyzeLocal({ ...base, text, language: "ru", projectCharacters: [{ id: "1", name: "Алекс" }, { id: "2", name: "Мия" }] });
    expect(view(a).map((l) => `${l.who}|${l.text}|${l.review}`)).toEqual([
      "Алекс|Привет|null",
      "null|Как дела?|unknown_speaker",
      "Мия|Хорошо|null",
    ]);
  });

  it("Russian guillemet quotes and a speaker split across a sentence", () => {
    const text = "Алекс сказал: «Пойдём в парк». «Хорошо», — улыбнулась Мия.";
    const a = analyzeLocal({ ...base, text, language: "ru", projectCharacters: [{ id: "1", name: "Алекс" }, { id: "2", name: "Мия" }] });
    expect(view(a).filter((l) => l.kind === "dialogue").map((l) => `${l.who}|${l.text}`)).toEqual(["Алекс|Пойдём в парк", "Мия|Хорошо"]);
  });

  it("quote followed by split attribution: 'Hi,' said Alex, 'how are you?'", () => {
    const a = analyzeLocal({ ...base, text: '"Hi," said Alex, "how are you?"', language: "en", projectCharacters: [{ id: "1", name: "Alex" }] });
    expect(view(a).filter((l) => l.kind === "dialogue").map((l) => `${l.who}|${l.text}`)).toEqual(["Alex|Hi,", "Alex|how are you?"]);
  });

  it("location marker lines work in literary text too", () => {
    const a = analyzeLocal({ ...base, text: '[Сцена: Школа]\n«Привет», — сказал Алекс.', language: "ru", projectCharacters: [{ id: "1", name: "Алекс" }] });
    expect(a.locations.map((l) => l.name)).toEqual(["Школа"]);
  });
});

describe("explicit scene boundaries in the same location", () => {
  it("splits two explicit scenes in the same location, preserves transitions, and handles excluded lines", () => {
    const text = [
      "[Scene: Room 404 | dim locked room]",
      "Alex: The door is locked.",
      "Mia: Wait, listen.",
      "[Scene: Room 404]",
      "A cold draft sweeps across the floor.",
      "Mia: Someone is outside!",
      "Alex: Don't move.",
      "[Scene: Hallway]",
      "Alex: It's empty now.",
    ].join("\n");

    const a = analyzeLocal({ ...base, text, language: "en" });
    expect(a.locations.map((l) => l.name)).toEqual(["Room 404", "Hallway"]);

    // Set explicit transitions on the first included line of scene 2 ("fade") and scene 3 ("cut")
    const includedLines = a.lines.filter((l) => l.included);
    expect(includedLines).toHaveLength(5);
    includedLines[2]!.transition = "fade";
    includedLines[4]!.transition = "cut";

    const scenes = buildScenes(a);
    expect(scenes).toHaveLength(3);
    expect(scenes.map((s) => ({ loc: s.locationId, len: s.lineIds.length, firstUse: s.firstUse, transition: s.transition }))).toEqual([
      { loc: a.locations[0]!.id, len: 2, firstUse: true, transition: "cut" },
      { loc: a.locations[0]!.id, len: 2, firstUse: false, transition: "fade" },
      { loc: a.locations[1]!.id, len: 1, firstUse: true, transition: "cut" },
    ]);

    // Downstream timeline, export fade boundaries, SRT, and Shorts candidates
    const project: ProjectData = {
      schemaVersion: 1,
      id: "proj-1",
      name: "Room 404",
      language: "en",
      format: "16:9",
      status: "draft",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      characters: [],
      script: { source: "paste", textSha256: "x", charCount: 20, updatedAt: "2026-01-01T00:00:00Z" },
    };
    const timeline = buildVideoTimeline({ project, analysis: a });
    expect(timeline.scenes).toHaveLength(3);
    expect(timeline.scenes[1]!.locationId).toBe(timeline.scenes[0]!.locationId);
    expect(timeline.scenes[1]!.transition).toBe("fade");

    const exported = buildExportSegments(timeline);
    expect(exported.fadeBoundariesMs).toEqual([timeline.scenes[1]!.startMs]);

    const srt = generateSrt(timeline);
    expect(srt).toContain("Someone is outside!");

    // Shorts analyzer must not merge across the explicit scene boundary
    const candidates = analyzeTrailerCandidates({ analysis: a });
    const crossesBoundary = candidates.some(
      (c) => c.lineIds.includes(includedLines[1]!.id) && c.lineIds.includes(includedLines[2]!.id),
    );
    expect(crossesBoundary).toBe(false);
  });

  it("does not split normal lines or legacy projects without explicit sceneBreak even when transition changes from cut to fade", () => {
    const lines = [
      "[Location: Room 404]",
      ...Array.from({ length: 11 }, (_, i) => `${i % 2 === 0 ? "Alex" : "Mia"}: Line ${i + 1}.`),
    ].join("\n");
    const a = analyzeLocal({ ...base, text: lines, language: "en" });
    expect(a.lines).toHaveLength(11);
    for (let i = 0; i < 11; i++) {
      a.lines[i]!.transition = i < 5 ? "cut" : "fade";
    }
    const scenes = buildScenes(a);
    expect(scenes).toHaveLength(1);
    expect(scenes[0]!.lineIds).toHaveLength(11);
    expect(scenes[0]!.transition).toBe("cut");
  });
});
