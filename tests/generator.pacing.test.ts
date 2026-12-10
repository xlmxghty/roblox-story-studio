import { describe, expect, it } from "vitest";
import { AnalysisBuilder } from "../src/core/analysis/builder";
import { computeBatchTarget, computePacingBudget, evaluateDurationMatch } from "../src/core/generator/pacing";

describe("generator pacing", () => {
  it("scales scene count and word budget with target duration for RU and EN", () => {
    const shortRu = computePacingBudget(60, "ru");
    const longRu = computePacingBudget(600, "ru");
    const longEn = computePacingBudget(600, "en");

    expect(shortRu.recommendedScenes).toBeGreaterThanOrEqual(2);
    expect(shortRu.recommendedScenes).toBeLessThanOrEqual(4);
    expect(longRu.recommendedScenes).toBeGreaterThanOrEqual(12);
    expect(longRu.recommendedScenes).toBeLessThanOrEqual(20);
    expect(longRu.targetWords).toBeGreaterThan(shortRu.targetWords * 5);
    // English speaking rate (2.7 w/s) yields more words than Russian (2.3 w/s) for the same duration.
    expect(longEn.targetWords).toBeGreaterThan(longRu.targetWords);
  });

  it("adapts remaining batch target when earlier scenes ran short or long", () => {
    const shortSoFar = computeBatchTarget({
      lang: "ru",
      targetTotalSec: 360,
      generatedDurationSec: 40, // far below expected ~147s
      completedSceneCount: 5,
      batchSceneCount: 3,
      totalSceneCount: 10,
    });
    expect(shortSoFar.adjustmentNote).toContain("короче плана");

    const longSoFar = computeBatchTarget({
      lang: "en",
      targetTotalSec: 360,
      generatedDurationSec: 220, // far above expected ~147s
      completedSceneCount: 5,
      batchSceneCount: 3,
      totalSceneCount: 10,
    });
    expect(longSoFar.adjustmentNote).toContain("longer than planned");
  });

  it("evaluates estimated speech duration against target", () => {
    const b = new AnalysisBuilder("ru");
    const hero = b.character("Арина");
    b.setLocation("Кинотеатр");
    for (let i = 0; i < 12; i++) {
      b.line({
        kind: "dialogue",
        speakerId: hero.id,
        text: "Один два три четыре пять шесть семь восемь девять десять",
        origin: "ai",
      });
    }
    const analysis = b.build({ method: "gemini-generated", scriptSha256: "abc", now: "2026-12-10T00:00:00Z" });
    const check = evaluateDurationMatch(analysis, 65);
    expect(check.estimatedSpeechSec).toBeGreaterThan(45);
    expect(check.withinTolerance).toBe(true);
  });
});
