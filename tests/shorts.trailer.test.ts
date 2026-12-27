import { describe, expect, it } from "vitest";
import { AnalysisBuilder } from "../src/core/analysis/builder";
import { createDefaultAudioManifest } from "../src/core/audio/engine";
import { encodePcmToWav } from "../src/core/audio/wav";
import { createDefaultBackgroundManifest, saveLocationBackground } from "../src/core/backgrounds/engine";
import { join } from "../src/core/fs";
import type { StoryBible } from "../src/core/generator/types";
import { ProjectRepository } from "../src/core/repository";
import { analyzeTrailerCandidates } from "../src/core/shorts/analyzer";
import {
  assembleShortsTrailer,
  buildTrailerVideoTimeline,
  excludeTrailerClip,
  reorderTrailerClips,
  replaceTrailerClip,
  SpoilerConfirmationRequiredError,
} from "../src/core/shorts/assembler";
import { computePlanLineOverlap, generateShortsFactoryConcepts } from "../src/core/shorts/factory";
import { evaluateSpoilerRisk, resolveDisplayedSpoiler } from "../src/core/shorts/spoilers";
import { buildExportSegments, exportProjectVideo } from "../src/core/video/exporter";
import { beatMotion, beatScale, motionScale, openingMotion, pushInsByLine } from "../src/core/video/motion";
import { generateSrt } from "../src/core/video/srt";
import { buildVideoTimeline } from "../src/core/video/timeline";
import { nodeFs, tempRoot } from "./helpers/nodeFs";
import { fakePlatform } from "./helpers/platform";

function makePngHeader(width: number, height: number, tag = 1): Uint8Array {
  const b = new Uint8Array(32);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  b.set([0x00, 0x00, 0x00, 0x0d], 8);
  b.set([0x49, 0x48, 0x44, 0x52], 12);
  const dv = new DataView(b.buffer);
  dv.setUint32(16, width, false);
  dv.setUint32(20, height, false);
  b[31] = tag & 0xff;
  return b;
}

async function seedRichStoryProject() {
  const root = tempRoot();
  const p = fakePlatform(root);
  const repo = new ProjectRepository(nodeFs, root);
  const proj = await repo.create({
    name: "ТайнаСтаройБашни",
    language: "ru",
    format: "16:9",
    scriptText: "История башни",
    scriptSource: "generated",
    characters: [
      { name: "Ева", file: { name: "eva.png", bytes: makePngHeader(500, 800, 1) } },
      { name: "Макс", file: { name: "max.png", bytes: makePngHeader(500, 800, 2) } },
      { name: "Виктор", file: { name: "victor.png", bytes: makePngHeader(500, 800, 3) } },
    ],
  });

  const b = new AnalysisBuilder("ru");
  const eva = b.character("Ева");
  eva.imageCharacterId = proj.data.characters[0]!.id;
  const max = b.character("Макс");
  max.imageCharacterId = proj.data.characters[1]!.id;
  const victor = b.character("Виктор");
  victor.imageCharacterId = proj.data.characters[2]!.id;

  const sceneSpecs: {
    loc: string;
    desc: string;
    lines: {
      speakerId: string;
      text: string;
      emotion: "neutral" | "scared" | "angry" | "surprised" | "sad" | "excited" | "thoughtful" | "happy";
      intonation: string;
      action: string;
      durSec: number;
    }[];
  }[] = [
    {
      loc: "Холл школы",
      desc: "Тихий школьный холл перед закатом",
      lines: [
        { speakerId: eva.id, text: "Привет.", emotion: "neutral", intonation: "", action: "", durSec: 1.5 },
        { speakerId: max.id, text: "Привет, пошли домой.", emotion: "neutral", intonation: "", action: "", durSec: 2.0 },
        {
          speakerId: eva.id,
          text: "Подожди, откуда в моём шкафчике этот странный чёрный ключ с шифром?",
          emotion: "surprised",
          intonation: "тревожно",
          action: "показывает ключ",
          durSec: 4.5,
        },
        {
          speakerId: max.id,
          text: "Спрячь его! Если кто-то узнает про тайну подвала, за нами придут.",
          emotion: "scared",
          intonation: "шёпотом",
          action: "оглядывается",
          durSec: 4.5,
        },
      ],
    },
    {
      loc: "Старый архив",
      desc: "Пыльный архив с мерцающими лампами",
      lines: [
        {
          speakerId: eva.id,
          text: "Кто стёр все записи за прошлый год и что здесь скрывают?",
          emotion: "thoughtful",
          intonation: "напряжённо",
          action: "листает журнал",
          durSec: 4.5,
        },
        {
          speakerId: victor.id,
          text: "Не смейте приближаться к двери башни, вам здесь не место!",
          emotion: "angry",
          intonation: "резко",
          action: "преграждает путь",
          durSec: 4.2,
        },
        {
          speakerId: max.id,
          text: "Ты солгал нам про исчезновение брата! Не верю ни одному слову!",
          emotion: "angry",
          intonation: "громко",
          action: "шагает вперёд",
          durSec: 4.4,
        },
      ],
    },
    {
      loc: "Лестница башни",
      desc: "Узкая каменная лестница над пропастью",
      lines: [
        {
          speakerId: eva.id,
          text: "Слышишь шаги сверху?! Стой, дверь за нами только что заперлась — это ловушка!",
          emotion: "scared",
          intonation: "в панике",
          action: "дёргает ручку",
          durSec: 4.2,
        },
        {
          speakerId: max.id,
          text: "Мне страшно, Ева... если мы ошибёмся с кодом портала, мы останемся в темноте.",
          emotion: "sad",
          intonation: "дрожащим голосом",
          action: "опускает взгляд",
          durSec: 5.0,
        },
        {
          speakerId: eva.id,
          text: "Смотри, тень за стеклом движется прямо к нам! Что это за знак?!",
          emotion: "surprised",
          intonation: "задыхаясь",
          action: "отступает",
          durSec: 4.3,
        },
      ],
    },
    {
      loc: "Зеркальный зал",
      desc: "Круглый зал с голубым порталом",
      lines: [
        {
          speakerId: victor.id,
          text: "Вы зашли слишком далеко! Отдай ключ сейчас же или никто не выйдет!",
          emotion: "angry",
          intonation: "угрожающе",
          action: "протягивает руку",
          durSec: 4.5,
        },
        {
          speakerId: eva.id,
          text: "Если я поверну ключ в портале... кто на самом деле стоит за этим шёпотом?",
          emotion: "scared",
          intonation: "на пределе",
          action: "держит ключ у замка",
          durSec: 4.4,
        },
        {
          speakerId: max.id,
          text: "Беги, Ева, пол рушится! У нас осталась одна секунда!",
          emotion: "scared",
          intonation: "кричит",
          action: "прыгает к колонне",
          durSec: 3.8,
        },
      ],
    },
    {
      loc: "Крыша на рассвете",
      desc: "Светлый рассвет над школой после бури",
      lines: [
        {
          speakerId: victor.id,
          text: "Я признаюсь, прости, это я всё подстроил ради спасения архива.",
          emotion: "sad",
          intonation: "тихо",
          action: "снимает плащ",
          durSec: 4.2,
        },
        {
          speakerId: max.id,
          text: "Значит, предатель — Виктор, теперь всё встало на свои места и тайна раскрыта.",
          emotion: "thoughtful",
          intonation: "спокойно",
          action: "кивает",
          durSec: 4.5,
        },
        {
          speakerId: eva.id,
          text: "Проклятие снято, мы спасены и наконец-то мы свободны!",
          emotion: "happy",
          intonation: "радостно",
          action: "улыбается",
          durSec: 4.0,
        },
      ],
    },
  ];

  const durationsById = new Map<string, number>();
  for (let si = 0; si < sceneSpecs.length; si++) {
    const sc = sceneSpecs[si]!;
    b.setLocation(sc.loc, sc.desc);
    for (let li = 0; li < sc.lines.length; li++) {
      const ln = sc.lines[li]!;
      const created = b.line({
        kind: "dialogue",
        speakerId: ln.speakerId,
        text: ln.text,
        emotion: ln.emotion,
        intonation: ln.intonation,
        action: ln.action,
        transition: li === 0 && si > 0 ? "fade" : "cut",
        origin: "ai",
      });
      durationsById.set(created.id, ln.durSec);
    }
  }

  const analysis = b.build({
    method: "gemini-generated",
    scriptSha256: proj.data.script.textSha256,
    now: "2026-12-14T12:00:00Z",
  });
  await repo.saveAnalysis(proj.dir, analysis);

  // Create real WAV files on disk matching exact durations
  const audioManifest = createDefaultAudioManifest(() => "2026-12-14T12:00:00Z");
  for (const line of analysis.lines) {
    const dur = durationsById.get(line.id) ?? 3.0;
    const samples = Math.round(24000 * dur);
    const wav = encodePcmToWav(new Uint8Array(samples * 2), 24000, 1, 16);
    const rel = `audio/lines/${line.id}.wav`;
    audioManifest.lines[line.id] = {
      lineId: line.id,
      engine: "gemini",
      file: rel,
      cacheKey: `ck_${line.id}`,
      durationSec: dur,
      sampleRate: 24000,
      channels: 1,
      bitsPerSample: 16,
      bytes: wav.byteLength,
      model: "gemini-3.8-flash-tts",
      voiceName: "Aoede",
      createdAt: "2026-12-14T12:00:00Z",
    };
    await repo.saveLineAudio(proj.dir, rel, wav, audioManifest);
  }

  // Save 9:16 backgrounds for all locations so Shorts MP4 export is 100% ready
  let bgManifest = createDefaultBackgroundManifest("2026-12-14T12:00:00Z");
  for (let i = 0; i < analysis.locations.length; i++) {
    const loc = analysis.locations[i]!;
    const saved = await saveLocationBackground({
      dir: proj.dir,
      manifest: bgManifest,
      location: loc,
      file: { name: `bg_${i}.png`, bytes: makePngHeader(1080, 1920, i + 10) },
      repo,
      now: () => "2026-12-14T12:00:00Z",
    });
    bgManifest = saved.manifest;
  }

  const bible: StoryBible = {
    version: 1,
    title: "Тайна старой башни",
    synopsis: "Ева и Макс ищут правду о портале в школьной башне.",
    params: {
      idea: "Тайна башни",
      genre: "mystery",
      language: "ru",
      format: "16:9",
      targetDurationSec: 180,
      characterCount: 3,
    },
    characters: [
      {
        name: "Виктор",
        aliases: [],
        role: "хранитель",
        traits: "строгий",
        relationships: "скрывает правду",
        speechStyle: "резкая",
        secrets: "Виктор подстроил блокировку архива ради спасения брата",
      },
    ],
    locations: analysis.locations.map((l) => ({ name: l.name, description: l.description })),
    scenes: [],
    resolutionSummary: "Проклятие снято и герои свободны на крыше на рассвете",
  };

  return { p, repo, proj, analysis, audioManifest, bgManifest, bible };
}

describe("Shorts source scene regression", () => {
  async function fixture() {
    const { proj, p, analysis, audioManifest, bgManifest, bible } = await seedRichStoryProject();
    const plan = assembleShortsTrailer({ analysis, audioManifest, backgroundManifest: bgManifest, bible });
    const [a, b, c, d] = analysis.lines;
    const lines = [a!, b!, { ...c!, locationId: "other" }, { ...d!, speakerId: analysis.characters[2]!.id }];
    const project = { ...proj.data, scenePushIns: [{ firstLineId: a!.id, characterId: a!.speakerId! }] };
    const build = (groups: number[][], source = lines) => buildTrailerVideoTimeline({
      project, analysis: { ...analysis, lines: source }, audioManifest, backgroundManifest: bgManifest,
      plan: { ...plan, clips: groups.map(g => ({
        ...plan.clips[0]!, lineIds: g.map(i => lines[i]?.id ?? "missing"),
      })) },
    });
    return { build, project, lines, p, proj, analysis: { ...analysis, lines }, audioManifest };
  }

  it("keeps co-present listeners local to each visit and falls back to explicit speakers", async () => {
    const { build, lines } = await fixture();
    const [a, b, , d] = lines;
    expect(build([[0], [3]]).scenes.map(s => s.characterIds)).toEqual([
      [a!.speakerId, b!.speakerId], [d!.speakerId],
    ]);
    expect(build([[], [99]]).scenes).toEqual([]);
    expect(build([[0, 99]]).scenes[0]?.characterIds).toEqual([a!.speakerId]);
    expect(build([[0, 3]]).scenes[0]?.characterIds).toEqual([a!.speakerId, d!.speakerId]);
    const duplicate = build([[0]], [...lines, a!]);
    expect(duplicate.scenes[0]?.characterIds).toEqual([a!.speakerId]);
    expect(duplicate.lines[0]?.sourceOpening).toBeNull();
  });

  it("keeps source order and eases both speakers in a partial clip", async () => {
    const { build, lines } = await fixture();
    const [a,b,c,d] = lines;
    const source = [a!,b!,{...c!,locationId:a!.locationId,speakerId:d!.speakerId}];
    const timeline = build([[1]], source);
    const scene = timeline.scenes[0]!;
    expect(scene.characterIds).toEqual(source.map(l => l.speakerId));
    const motion = beatMotion(scene,scene.lines[0]!);
    expect(motion?.steps).toBe(4);
    expect(beatScale(motion,b!.speakerId!,0)).toBeLessThan(beatScale(motion,b!.speakerId!,2));
    expect(beatScale(motion,a!.speakerId!,0)).toBeGreaterThan(beatScale(motion,a!.speakerId!,2));
    expect(beatScale(motion,d!.speakerId!,0)).toBe(1);
    expect(beatScale(motion,b!.speakerId!,4)).toBe(1);
  });

  it("does not restart motion when the second line becomes its own clip", async () => {
    const { build, project, p, proj, analysis, audioManifest } = await fixture();
    const timeline = build([[0], [1]]);
    const ids = pushInsByLine(project, analysis);
    const motions = timeline.lines.map(l => openingMotion(ids.get(l.lineId), l));
    expect(motions[0]?.steps).toBe(10);
    expect(motions[1]).toBeUndefined();
    expect(build([[1]]).lines[0]?.sourceOpening).toEqual(timeline.lines[1]?.sourceOpening);
    const srt = generateSrt(timeline);
    const original = buildExportSegments(timeline).segments;
    await exportProjectVideo({
      dir: proj.dir, project, analysis, timeline, outputPath: join(proj.dir, "renders", "split.mp4"),
      quality: "standard", subtitlePosition: "above_speaker", fs: nodeFs,
      transport: p.videoExport!, bgAssets: {}, charAssets: {}, charHasAlpha: {},
      renderSegmentPng: async () => makePngHeader(1080, 1920, 77),
    });
    const segments = p.videoExportCalls[0]!.segments;
    expect(segments.map(s => s.motionSteps)).toEqual([10, undefined, 4]);
    expect(segments.map(({ motionSteps, motionStepMs, ...rest }) => rest)).toEqual(original);
    expect(generateSrt(timeline)).toEqual(srt);
    const first = timeline.lines[0]!;
    audioManifest.lines[first.lineId]!.durationSec = 0.035;
    expect(openingMotion(ids.get(first.lineId), build([[0]]).lines[0]!)).toBeUndefined();
  });

  it("samples the source curve before, inside and after the 400 ms window", async () => {
    const { build } = await fixture();
    const line = build([[0]]).lines[0]!;
    const at = (offsetMs: number) => openingMotion(new Set(["a"]), {
      ...line, sourceOpening: { offsetMs, durationMs: 1500 },
    });
    expect(at(-2000)).toBeUndefined();
    expect(motionScale(at(0)!, 0)).toBe(0.88);
    expect(at(160)?.steps).toBe(6);
    expect(motionScale(at(160)!, 0)).toBe(motionScale(at(0)!, 4));
    expect(motionScale(at(160)!, 6)).toBe(1);
    expect(at(400)).toBeUndefined();
    expect(at(1600)).toBeUndefined();
  });
});

describe("V4.1 & V4.5 — Shorts Trailer Maker (45s) & Shorts Factory", () => {
  it("scores 9 narrative dimensions in context, penalizes mundane greetings, and distinguishes open mystery questions from declarative spoilers", async () => {
    const { analysis, audioManifest, bgManifest, bible } = await seedRichStoryProject();

    // Open mystery question ("Кто стёр все записи...?") must be SAFE, not flagged as culprit reveal
    const openQuestionLine = analysis.lines.find((l) => l.text.includes("Кто стёр все записи"))!;
    const openEval = evaluateSpoilerRisk({
      lines: [openQuestionLine],
      storyPosition: 0.3,
      sceneIndex: 1,
      totalScenes: 5,
      analysis,
      bible,
    });
    expect(openEval.spoilerRisk).toBe("safe");

    // Final confession, culprit reveal, and conflict outcome lines MUST be blocked with exact categories
    const confessionLine = analysis.lines.find((l) => l.text.includes("Я признаюсь"))!;
    const culpritLine = analysis.lines.find((l) => l.text.includes("предатель — Виктор"))!;
    const outcomeLine = analysis.lines.find((l) => l.text.includes("Проклятие снято"))!;

    const confEval = evaluateSpoilerRisk({
      lines: [confessionLine],
      storyPosition: 0.88,
      sceneIndex: 4,
      totalScenes: 5,
      analysis,
      bible,
    });
    expect(confEval.spoilerRisk).toBe("blocked");
    expect(confEval.spoilerReasons).toContain("final_confession");
    expect(confEval.spoilerReasons).toContain("ending_zone");

    const culpEval = evaluateSpoilerRisk({
      lines: [culpritLine],
      storyPosition: 0.93,
      sceneIndex: 4,
      totalScenes: 5,
      analysis,
      bible,
    });
    expect(culpEval.spoilerRisk).toBe("blocked");
    expect(culpEval.spoilerReasons).toContain("hidden_culprit");
    expect(culpEval.spoilerReasons).toContain("resolution_explanation");

    const outEval = evaluateSpoilerRisk({
      lines: [outcomeLine],
      storyPosition: 1.0,
      sceneIndex: 4,
      totalScenes: 5,
      analysis,
      bible,
    });
    expect(outEval.spoilerRisk).toBe("blocked");
    expect(outEval.spoilerReasons).toContain("conflict_outcome");

    const candidates = analyzeTrailerCandidates({
      analysis,
      audioManifest,
      backgroundManifest: bgManifest,
      bible,
    });
    const greetingCand = candidates.find((c) => c.lineIds.length === 1 && c.previewText.endsWith("Привет."))!;
    const trapCand = candidates.find((c) => c.lineIds.length === 1 && c.previewText.includes("это ловушка!"))!;
    expect(trapCand.compositeScore).toBeGreaterThan(greetingCand.compositeScore + 35);
    expect(trapCand.scores.tension).toBeGreaterThan(70);
    expect(trapCand.scores.hookStrength).toBeGreaterThan(greetingCand.scores.hookStrength + 30);
  });

  it("keeps a safe two-line exchange after the hook for a brief-led short", async () => {
    const { analysis, audioManifest, bible } = await seedRichStoryProject();
    const candidates = analyzeTrailerCandidates({ analysis, audioManifest, bible });
    const lines = analysis.lines.filter(l => l.included);
    const pool = [0, 1, 2].map(i => ({ ...candidates[0]!, candidateId: "beat" + i,
      lineIds: i === 1 ? [lines[3]!.id, lines[4]!.id] : [lines[i === 0 ? 1 : 6]!.id],
      storyPosition: [0.18, 0.45, 0.7][i]!, spoilerRisk: "safe" as const,
      previewText: i === 1 ? "Who moved it? The clock moved by itself." : "What happened?",
      speechDurationMs: 3500 }));
    pool[0]!.scores = { ...pool[0]!.scores, hookStrength: 100 };
    pool[0]!.compositeScore = 100;
    const plan = assembleShortsTrailer({ analysis, audioManifest, candidates: pool, targetDurationMs: 30000,
      bible: { ...bible, params: { ...bible.params, qualityBrief: "Short story" } } });
    expect(plan.clips[0]?.phase).toBe("hook");
    expect(plan.clips.at(-1)?.lineIds).toEqual(pool[1]!.lineIds);
  });

  it("assembles a ~45s 9:16 trailer (not a naive start trim), excludes all spoilers, preserves A/V sync & original story immutability, and exports MP4", async () => {
    const { p, proj, analysis, audioManifest, bgManifest, bible } = await seedRichStoryProject();
    const originalTimeline = buildVideoTimeline({
      project: proj.data,
      analysis,
      audioManifest,
      backgroundManifest: bgManifest,
    });
    const analysisJsonBefore = new TextDecoder().decode(await nodeFs.readBytes(join(proj.dir, "script/analysis.json")));

    const plan = assembleShortsTrailer({
      analysis,
      audioManifest,
      backgroundManifest: bgManifest,
      bible,
    });

    expect(plan.format).toBe("9:16");
    expect(plan.clips.length).toBeGreaterThanOrEqual(4);

    // 1. Must NOT be a naive cut starting with line 0 ("Привет.")
    const firstLineId = analysis.lines[0]!.id;
    expect(plan.clips[0]!.lineIds[0]).not.toBe(firstLineId);
    expect(plan.clips[0]!.phase).toBe("hook");
    expect(plan.clips[plan.clips.length - 1]!.phase).toBe("cliffhanger");

    // 2. Zero blocked/warning spoilers in automatic assembly; zero lines from final scene 4 ("Крыша на рассвете")
    for (const clip of plan.clips) {
      expect(clip.spoilerRisk).toBe("safe");
      expect(clip.sceneIndex).toBeLessThan(4);
    }

    // 3. Post-hook body clips follow chronological story order (never fabricates reverse causality)
    const lineIdxMap = new Map(analysis.lines.map((l, i) => [l.id, i]));
    const bodyStarts = plan.clips.slice(1).map((c) => lineIdxMap.get(c.lineIds[0]!) ?? 0);
    for (let i = 1; i < bodyStarts.length; i++) {
      expect(bodyStarts[i]!).toBeGreaterThan(bodyStarts[i - 1]!);
    }

    // 4. Exact WAV-based duration (~45s target, <= 49.5s ceiling) & 9:16 VideoTimeline A/V sync
    const trailerTimeline = buildTrailerVideoTimeline({
      project: proj.data,
      analysis,
      plan,
      audioManifest,
      backgroundManifest: bgManifest,
    });
    expect(trailerTimeline.format).toBe("9:16");
    expect(trailerTimeline.width).toBe(1080);
    expect(trailerTimeline.height).toBe(1920);
    expect(trailerTimeline.readyForExport).toBe(true);
    expect(trailerTimeline.totalDurationMs).toBeGreaterThanOrEqual(34_000);
    expect(trailerTimeline.totalDurationMs).toBeLessThanOrEqual(49_500);

    // Exact sum of export segments equals trailerTimeline.totalDurationMs (millisecond-accurate A/V sync!)
    const { segments } = buildExportSegments(trailerTimeline);
    const sumSegMs = segments.reduce((acc, s) => acc + s.durationMs, 0);
    expect(sumSegMs).toBe(trailerTimeline.totalDurationMs);

    // Separate SRT matches trailer timestamps without touching main timeline
    const srt = generateSrt(trailerTimeline);
    expect(srt).not.toContain("Проклятие снято");
    expect(srt).toContain("00:00:00,000 -->");

    // Exports 9:16 MP4 reusing existing exportProjectVideo without mutating original analysis.json or timeline
    const outPath = join(proj.dir, "renders/shorts_test_9x16.mp4");
    const exportRes = await exportProjectVideo({
      dir: proj.dir,
      project: { ...proj.data, format: "9:16" },
      analysis,
      timeline: trailerTimeline,
      outputPath: outPath,
      quality: "standard",
      subtitlePosition: "above_speaker",
      fs: nodeFs,
      transport: p.videoExport!,
      bgAssets: {},
      charAssets: {},
      charHasAlpha: {},
      renderSegmentPng: async () => makePngHeader(1080, 1920, 77),
    });
    expect(exportRes.width).toBe(1080);
    expect(exportRes.height).toBe(1920);
    expect(
      new TextDecoder().decode(await nodeFs.readBytes(join(proj.dir, "script/analysis.json"))),
    ).toBe(analysisJsonBefore);
    expect(
      buildVideoTimeline({
        project: proj.data,
        analysis,
        audioManifest,
        backgroundManifest: bgManifest,
      }).totalDurationMs,
    ).toBe(originalTimeline.totalDurationMs);
  });

  it("supports editor controls (exclude, reorder, replace) and enforces explicit confirmation before allowing a spoiler clip", async () => {
    const { analysis, audioManifest, bgManifest, bible } = await seedRichStoryProject();
    const candidates = analyzeTrailerCandidates({
      analysis,
      audioManifest,
      backgroundManifest: bgManifest,
      bible,
    });
    const plan = assembleShortsTrailer({
      analysis,
      audioManifest,
      backgroundManifest: bgManifest,
      bible,
      candidates,
    });

    const firstClip = plan.clips[0]!;
    const afterExclude = excludeTrailerClip(plan, firstClip.clipId);
    expect(afterExclude.clips).toHaveLength(plan.clips.length - 1);
    expect(afterExclude.excludedCandidateIds).toContain(firstClip.candidateId);

    const reordered = reorderTrailerClips(afterExclude, 0, 1);
    expect(reordered.clips[0]!.clipId).toBe(afterExclude.clips[1]!.clipId);
    expect(reordered.clips[0]!.transition).toBe("cut"); // first clip is always cut

    // Attempting to replace a clip with a blocked finale spoiler MUST throw SpoilerConfirmationRequiredError unless confirmed
    const spoilerCand = candidates.find((c) => c.spoilerRisk === "blocked")!;
    expect(() => replaceTrailerClip(reordered, reordered.clips[0]!.clipId, spoilerCand)).toThrowError(
      SpoilerConfirmationRequiredError,
    );

    const confirmed = replaceTrailerClip(reordered, reordered.clips[0]!.clipId, spoilerCand, {
      confirmSpoilerOverride: true,
    });
    expect(confirmed.clips[0]!.candidateId).toBe(spoilerCand.candidateId);
    expect(confirmed.clips[0]!.spoilerOverrideConfirmed).toBe(true);
  });

  it("V4.5 Shorts Factory generates distinct narrative concept trailers without near-duplicate compositions", async () => {
    const { analysis, audioManifest, bgManifest, bible } = await seedRichStoryProject();
    const concepts = generateShortsFactoryConcepts({
      analysis,
      audioManifest,
      backgroundManifest: bgManifest,
      bible,
      targetDurationMs: 20_000, // tighter 20s target on this 15-line fixture so 5 distinct angles partition cleanly
    });

    expect(concepts.length).toBeGreaterThanOrEqual(4);
    const angles = concepts.map((c) => c.angle);
    expect(new Set(angles).size).toBe(concepts.length);

    for (let i = 0; i < concepts.length; i++) {
      expect(concepts[i]!.format).toBe("9:16");
      expect(concepts[i]!.clips.every((cl) => cl.spoilerRisk === "safe")).toBe(true);
      for (let j = i + 1; j < concepts.length; j++) {
        const overlap = computePlanLineOverlap(concepts[i]!, concepts[j]!);
        expect(overlap).toBeLessThan(0.85);
      }
    }
  });
});

describe("Short single-location stories", () => {
  function story(texts: string[]) {
    const b = new AnalysisBuilder("en");
    const speakerId = b.character("Lee").id;
    b.setLocation("Station");
    for (const text of texts) b.line({ kind: "dialogue", speakerId, text, origin: "ai" });
    return b.build({ method: "gemini-generated", scriptSha256: "fixture", now: "2026-12-14T12:00:00Z" });
  }

  it("keeps the reveal and beats overlapping it out of Trailer and Factory, including saved risk labels", () => {
    const analysis = story([
      "Why is the gate locked?", "We have a minute!", "Where is the key?",
      "Run to the platform!", "Someone is watching us.", "Can you hear that?",
      "Who is behind the window?", "The guard is laughing on the radio.",
      "It was all a clever trick.", "The train is leaving!",
      "We can go home.",
    ]);
    const reveal = analysis.lines.slice(7).map(l => l.id);
    const candidates = analyzeTrailerCandidates({ analysis });
    const overlapping = candidates.filter(c => c.lineIds.some(id => reveal.includes(id)));
    expect(overlapping.some(c => c.lineIds[0] === analysis.lines[6]!.id)).toBe(true);
    expect(overlapping.every(c => c.spoilerRisk !== "safe")).toBe(true);
    const twist = candidates.find(c => c.candidateId === reveal[1])!;
    expect(twist.spoilerReasons).toContain("resolution_explanation");
    const saved = { spoilerRisk: "safe" as const, spoilerReasons: [] };
    expect(resolveDisplayedSpoiler(saved, twist).spoilerRisk).toBe("blocked");
    expect(resolveDisplayedSpoiler(twist, saved).spoilerRisk).toBe("blocked");
    expect(saved.spoilerRisk).toBe("safe");
    const concepts = generateShortsFactoryConcepts({ analysis });
    expect(concepts.length).toBeGreaterThan(0);
    for (const plan of [assembleShortsTrailer({ analysis }), ...concepts]) {
      expect(plan.clips.length).toBeGreaterThan(0);
      expect(plan.clips.flatMap(c => c.lineIds).some(id => reveal.includes(id))).toBe(false);
    }
  });

  it("keeps an ordinary short question and reply usable", () => {
    const analysis = story(["Where did you park?", "Near the station."]);
    const plan = assembleShortsTrailer({ analysis });
    expect(plan.clips.flatMap(c => c.lineIds)).toHaveLength(2);
    expect(plan.clips.every(c => c.spoilerRisk === "safe")).toBe(true);
  });
});
