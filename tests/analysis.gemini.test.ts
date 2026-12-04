import { describe, expect, it } from "vitest";
import { analyzeWithGemini, chunkText, extractJson, GeminiError, InvalidAiResponse, testGemini, validateAiResult, type GeminiRequest, type GeminiTransport } from "../src/core/analysis/gemini";
import { buildScenes } from "../src/core/analysis/scenes";

const STORY = [
  "Alex walked into the kitchen.",
  '"Hi, Mia!" he said.',
  "Mia turned around and smiled.",
  '"I\'m glad you\'re here," she replied.',
  "Later, in the park, they sat on a bench.",
  '"Nice weather," Alex said.',
  "Back in the kitchen, Mia made tea.",
  '"Thank you," said Alex.',
].join("\n");

const GOOD = {
  characters: [{ name: "Alex", aliases: [] }, { name: "Mia", aliases: ["Mia-chan"] }],
  locations: [{ name: "Kitchen", description: "bright cozy kitchen" }, { name: "Park", description: "sunny park with a bench" }],
  lines: [
    { kind: "narration", speaker: null, text: "Alex walked into the kitchen.", emotion: "neutral", intonation: "", action: "", location: "Kitchen", transition: "cut", confidence: 1 },
    { kind: "dialogue", speaker: "Alex", text: "Hi, Mia!", emotion: "happy", intonation: "warm", action: "waves", location: "Kitchen", transition: "cut", confidence: 0.95 },
    { kind: "dialogue", speaker: "Mia", text: "I'm glad you're here,", emotion: "happy", intonation: "", action: "", location: "Kitchen", transition: "cut", confidence: 0.9 },
    { kind: "dialogue", speaker: "Alex", text: "Nice weather,", emotion: "neutral", intonation: "", action: "", location: "Park", transition: "fade", confidence: 0.95 },
    { kind: "dialogue", speaker: "Alex", text: "Thank you,", emotion: "happy", intonation: "", action: "", location: "kitchen", transition: "fade", confidence: 0.4 },
  ],
};

function transport(answers: (string | Error)[], seen: GeminiRequest[] = []): GeminiTransport {
  let i = 0;
  return {
    async generate(req) {
      seen.push(req);
      const a = answers[Math.min(i++, answers.length - 1)]!;
      if (a instanceof Error) throw a;
      return a;
    },
  };
}

const opts = { text: STORY, language: "en" as const, model: "m", scriptSha256: "h", projectCharacters: [{ id: "p-alex", name: "Alex" }] };

describe("Gemini analysis (mock transport — no real API call was made)", () => {
  it("builds scenes, reuses locations, maps images, flags what the model could not support", async () => {
    const seen: GeminiRequest[] = [];
    const a = await analyzeWithGemini({ ...opts, transport: transport([JSON.stringify(GOOD)], seen) });
    expect(a.method).toBe("gemini");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.prompt).toContain("Alex"); // user's character names are passed as hints
    expect(seen[0]!.schema).toHaveProperty("properties.lines");
    expect(a.locations.map((l) => l.name)).toEqual(["Kitchen", "Park"]); // "kitchen" merged into "Kitchen"
    expect(a.characters.find((c) => c.name === "Mia")!.aliases).toEqual(["Mia-chan"]);
    expect(a.characters.find((c) => c.name === "Alex")!.imageCharacterId).toBe("p-alex");
    const scenes = buildScenes(a);
    expect(scenes.map((s) => s.firstUse)).toEqual([true, true, false]);
    const low = a.lines.find((l) => l.text === "Thank you,")!;
    expect(low.needsReview && low.reviewReason).toBe("low_confidence");
    expect(a.lines.find((l) => l.text === "Hi, Mia!")!.needsReview).toBe(false);
    expect(a.lines.filter((l) => l.kind === "narration").every((l) => !l.included)).toBe(true);
  });

  it("flags lines whose text is not in the story (hallucination) and unknown speakers", async () => {
    const bad = {
      ...GOOD,
      lines: [
        { ...GOOD.lines[1]!, text: "This was never said" },
        { ...GOOD.lines[1]!, speaker: null },
        { ...GOOD.lines[1]!, speaker: "Stranger" },
      ],
    };
    const a = await analyzeWithGemini({ ...opts, transport: transport([JSON.stringify(bad)]) });
    expect(a.lines.map((l) => l.reviewReason)).toEqual(["not_in_source", "unknown_speaker", "unknown_speaker"]);
    expect(a.lines.every((l) => l.needsReview)).toBe(true);
  });

  it("repairs invalid output: fenced JSON is accepted, broken JSON is retried with the error", async () => {
    const seen: GeminiRequest[] = [];
    const a = await analyzeWithGemini({
      ...opts,
      transport: transport(["I think this is it: {oops", "```json\n" + JSON.stringify(GOOD) + "\n```"], seen),
    });
    expect(seen).toHaveLength(2);
    expect(seen[1]!.prompt).toContain("rejected");
    expect(a.lines).toHaveLength(5);
  });

  it("gives up after 3 invalid answers without returning partial data", async () => {
    const seen: GeminiRequest[] = [];
    await expect(analyzeWithGemini({ ...opts, transport: transport(['{"lines": 5}'], seen) })).rejects.toBeInstanceOf(InvalidAiResponse);
    expect(seen).toHaveLength(3);
  });

  it("propagates API errors (no key, quota)", async () => {
    await expect(analyzeWithGemini({ ...opts, transport: transport([new GeminiError("no_key", "no key")]) })).rejects.toMatchObject({ code: "no_key" });
    await expect(analyzeWithGemini({ ...opts, transport: transport([new GeminiError("quota", "429", 429)]) })).rejects.toMatchObject({ code: "quota", status: 429 });
  });

  it("long stories are split at paragraph borders and context is carried to the next part", async () => {
    const para = "Mia said something quite long here and then kept talking about nothing. ".repeat(10).trim();
    const long = Array.from({ length: 20 }, () => para).join("\n");
    const chunks = chunkText(long, 1800);
    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks.every((c) => c.length <= 1800)).toBe(true);
    expect(chunks.join("\n")).toBe(long);
    const seen: GeminiRequest[] = [];
    const empty = JSON.stringify({ characters: [{ name: "Mia", aliases: [] }], locations: [{ name: "Home", description: "" }], lines: [{ ...GOOD.lines[2]!, speaker: "Mia", text: "something quite long", location: "Home" }] });
    const progress: number[] = [];
    const a = await analyzeWithGemini({ ...opts, text: long, projectCharacters: [], transport: transport([empty], seen), onProgress: (d) => progress.push(d) });
    expect(seen.length).toBe(Math.ceil(long.length / 4500) || 1);
    expect(seen[1]!.prompt).toContain("Characters found in earlier parts: Mia");
    expect(seen[1]!.prompt).toContain("starts in: Home");
    expect(a.characters.filter((c) => c.name === "Mia")).toHaveLength(1);
    expect(progress[progress.length - 1]).toBe(seen.length);
  });

  it("a single paragraph longer than the limit is still split", () => {
    const one = "Sentence number one is here. ".repeat(400);
    const chunks = chunkText(one, 2000);
    expect(chunks.length).toBeGreaterThan(4);
    expect(chunks.every((c) => c.length <= 2100)).toBe(true);
  });

  it("extractJson / validateAiResult edge cases", () => {
    expect(extractJson('blah {"lines": []} trailing')).toEqual({ lines: [] });
    expect(() => extractJson("nothing")).toThrow();
    expect(validateAiResult({ lines: [{ kind: "dialogue", text: "" }] }).ok).toBe(false);
    expect(validateAiResult({ lines: [{ kind: "shout", text: "x" }] }).ok).toBe(false);
    const ok = validateAiResult({ lines: [{ kind: "dialogue", text: " hi ", confidence: 7, emotion: 5 }] });
    expect(ok.ok && ok.value.lines[0]).toMatchObject({ text: "hi", confidence: 1, emotion: "neutral", speaker: null });
  });

  it("connection test accepts {ok:true} only", async () => {
    await expect(testGemini(transport(['{"ok": true}']), "m")).resolves.toBeUndefined();
    await expect(testGemini(transport(['{"ok": false}']), "m")).rejects.toBeInstanceOf(GeminiError);
  });
});
