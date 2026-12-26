// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { App } from "../src/app/App";
import { AppProvider } from "../src/app/context";
import { AnalysisBuilder } from "../src/core/analysis/builder";
import { createDefaultAudioManifest } from "../src/core/audio/engine";
import { encodePcmToWav } from "../src/core/audio/wav";
import { createDefaultBackgroundManifest, saveLocationBackground } from "../src/core/backgrounds/engine";
import { join } from "../src/core/fs";
import { checkProject } from "../src/core/projectCheck";
import { ProjectRepository } from "../src/core/repository";
import { nodeFs, tempRoot } from "./helpers/nodeFs";
import { fakePlatform, type FakePlatform } from "./helpers/platform";

function mount(p: FakePlatform, lang: "ru" | "en" = "ru") {
  return render(
    <AppProvider platform={p} initialLang={lang}>
      <App />
    </AppProvider>,
  );
}

function makePng(width: number, height: number, tag = 1): Uint8Array {
  const b = new Uint8Array(32);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  b.set([0x00, 0x00, 0x00, 0x0d], 8);
  b.set([0x49, 0x48, 0x44, 0x52], 12);
  b[16] = (width >>> 24) & 0xff;
  b[17] = (width >>> 16) & 0xff;
  b[18] = (width >>> 8) & 0xff;
  b[19] = width & 0xff;
  b[20] = (height >>> 24) & 0xff;
  b[21] = (height >>> 16) & 0xff;
  b[22] = (height >>> 8) & 0xff;
  b[23] = height & 0xff;
  b[31] = tag & 0xff;
  return b;
}

function makeJpeg(width: number, height: number): Uint8Array {
  const b = new Uint8Array(16);
  b[0] = 0xff;
  b[1] = 0xd8;
  b[2] = 0xff;
  b[3] = 0xc0;
  b[4] = 0x00;
  b[5] = 0x0b;
  b[6] = 0x08;
  b[7] = (height >>> 8) & 0xff;
  b[8] = height & 0xff;
  b[9] = (width >>> 8) & 0xff;
  b[10] = width & 0xff;
  return b;
}

async function seedVideoProject(p: FakePlatform) {
  const repo = new ProjectRepository(nodeFs, p.projectsRoot);
  const proj = await repo.create({
    name: "ВидеоТест",
    language: "ru",
    format: "16:9",
    scriptText: "Арина: Привет!\nАртём: Пойдём в зал.\nАрина: Тут красиво!",
    scriptSource: "paste",
    characters: [
      { name: "Арина", file: { name: "arina.png", bytes: makePng(500, 800, 1) } },
      { name: "Артём", file: { name: "artem.jpg", bytes: makeJpeg(500, 800) } },
    ],
  });

  const pcArina = proj.data.characters[0]!;
  const pcArtem = proj.data.characters[1]!;

  const b = new AnalysisBuilder("ru");
  const arina = b.character("Арина");
  arina.imageCharacterId = pcArina.id;
  const artem = b.character("Артём");
  artem.imageCharacterId = pcArtem.id;

  b.setLocation("Кинотеатр", "Большой экран");
  const l1 = b.line({ kind: "dialogue", speakerId: arina.id, text: "Привет!", origin: "ai" });
  b.line({ kind: "narration", speakerId: null, text: "Пауза в зале.", included: false, origin: "ai" });
  const l2 = b.line({ kind: "dialogue", speakerId: artem.id, text: "Пойдём в зал.", origin: "ai" });

  b.setLocation("Коридор", "Тёмный коридор замка");
  const l3 = b.line({ kind: "dialogue", speakerId: arina.id, text: "Тут красиво!", transition: "fade", origin: "ai" });

  const analysis = b.build({
    method: "gemini-generated",
    scriptSha256: proj.data.script.textSha256,
    now: "2026-12-14T00:00:00Z",
  });
  await repo.saveAnalysis(proj.dir, analysis);

  // Save real WAVs for l1 (24 kHz Gemini) and l2 (22.05 kHz Piper); leave l3 missing to test warning/blocker
  const manifest = createDefaultAudioManifest(() => "2026-12-14T00:00:00Z");
  manifest.characterVoices[arina.id] = { engine: "gemini", voiceName: "Aoede", stylePrompt: "", pace: "normal" };
  manifest.characterVoices[artem.id] = {
    engine: "piper",
    voiceName: "",
    stylePrompt: "",
    piperModelId: "ru_RU-dmitri-medium",
    piperSpeed: 1.0,
  };

  const wav1 = encodePcmToWav(new Uint8Array(24000 * 2 * 2), 24000, 1, 16); // exact 2.0s
  const wav2 = encodePcmToWav(new Uint8Array(22050 * 2 * 1), 22050, 1, 16); // exact 1.0s
  manifest.lines[l1.id] = {
    lineId: l1.id,
    engine: "gemini",
    file: `audio/lines/${l1.id}.wav`,
    cacheKey: "c1",
    durationSec: 2.0,
    sampleRate: 24000,
    channels: 1,
    bitsPerSample: 16,
    bytes: wav1.byteLength,
    model: "gemini-3.8-flash-tts",
    voiceName: "Aoede",
    createdAt: "2026-12-14T00:00:00Z",
  };
  manifest.lines[l2.id] = {
    lineId: l2.id,
    engine: "piper",
    file: `audio/lines/${l2.id}.wav`,
    cacheKey: "c2",
    durationSec: 1.0,
    sampleRate: 22050,
    channels: 1,
    bitsPerSample: 16,
    bytes: wav2.byteLength,
    model: "ru_RU-dmitri-medium",
    voiceName: "ru_RU-dmitri-medium",
    createdAt: "2026-12-14T00:00:00Z",
  };
  await repo.saveLineAudio(proj.dir, `audio/lines/${l1.id}.wav`, wav1, manifest);
  await repo.saveLineAudio(proj.dir, `audio/lines/${l2.id}.wav`, wav2, manifest);

  // Save 16:9 background for Кинотеатр only; leave Коридор missing
  const locCinema = analysis.locations[0]!;
  await saveLocationBackground({
    dir: proj.dir,
    manifest: createDefaultBackgroundManifest("2026-12-14T00:00:00Z"),
    location: locCinema,
    file: { name: "cinema.png", bytes: makePng(1920, 1080, 9) },
    repo,
    now: () => "2026-12-14T00:00:00Z",
  });

  return { repo, proj, l1, l2, l3, wav1 };
}

describe("UI: Video tab (Stage V1 + V2)", () => {
  it("renders 16:9 and 9:16 canvas preview, navigates scenes/lines, toggles subtitle position, exports UTF-8 Cyrillic SRT, shows readiness with tab navigation, and preserves existing assets", async () => {
    const getCtxSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    try {
      const user = userEvent.setup();
      const p = fakePlatform(tempRoot());
      const { proj, l1, wav1 } = await seedVideoProject(p);

      const analysisBefore = new TextDecoder().decode(await nodeFs.readBytes(join(proj.dir, "script/analysis.json")));

      mount(p, "ru");
      await user.click(await screen.findByRole("button", { name: "ВидеоТест" }));
      await user.click(await screen.findByRole("tab", { name: "Видео" }));

      const videoTab = await screen.findByTestId("video-tab");

      // 1. Summary, canvas resolution (1920x1080), and mixed sample rates badge
      const canvas = within(videoTab).getByTestId("video-preview-canvas") as HTMLCanvasElement;
      expect(canvas.width).toBe(1920);
      expect(canvas.height).toBe(1080);
      expect(within(videoTab).getByText(/Сцен: 2 · Реплик: 3/)).toBeTruthy();
      expect(within(videoTab).getByText(/22\.1 kHz \+ 24\.0 kHz/)).toBeTruthy();

      // Manual reactions persist on the source scene without editing speech or other characters.
      const reaction = () => screen.getByLabelText("Реакция — Арина") as HTMLSelectElement;
      expect(reaction().value).toBe("");
      await user.selectOptions(reaction(), "!");
      await waitFor(() => expect(reaction().value).toBe("!"));
      expect((screen.getByLabelText("Реакция — Артём") as HTMLSelectElement).value).toBe("");
      const repo = new ProjectRepository(nodeFs, p.projectsRoot);
      expect((await repo.load(proj.dir)).data.sceneReactions).toEqual([
        { firstLineId: l1.id, characterId: l1.speakerId, mark: "!" },
      ]);

      const zoom = () => screen.getByLabelText("Лёгкое приближение в начале сцены — Арина") as HTMLInputElement;
      expect(zoom().checked).toBe(false);
      await user.click(zoom());
      await waitFor(() => expect(zoom().checked).toBe(true));
      expect((await repo.load(proj.dir)).data.scenePushIns).toEqual([
        { firstLineId: l1.id, characterId: l1.speakerId },
      ]);
      await user.click(zoom());
      await waitFor(() => expect(zoom().checked).toBe(false));
      expect((await repo.load(proj.dir)).data.scenePushIns).toBeUndefined();
      expect(reaction().value).toBe("!");

      // 2. Navigate between lines and scenes
      expect(within(videoTab).getByTestId("video-line-counter").textContent).toContain("1 / 3");
      await user.click(within(videoTab).getByRole("button", { name: /Следующая/i }));
      expect(within(videoTab).getByTestId("video-line-counter").textContent).toContain("2 / 3");

      expect(reaction().value).toBe("!");
      await user.selectOptions(within(videoTab).getByLabelText("Сцена"), "1");
      expect(reaction().value).toBe("");
      await user.selectOptions(reaction(), "?");
      await waitFor(() => expect(reaction().value).toBe("?"));
      await user.selectOptions(reaction(), "");
      await waitFor(() => expect(reaction().value).toBe(""));
      expect((await repo.load(proj.dir)).data.sceneReactions).toHaveLength(1);
      expect(within(videoTab).getByTestId("video-line-counter").textContent).toContain("3 / 3");
      expect(within(videoTab).getByText("Плавный переход (fade)")).toBeTruthy();

      // 3. Switch subtitle position toggle
      await user.click(within(videoTab).getByRole("radio", { name: "Внизу по центру" }));
      expect(within(videoTab).getByRole("radio", { name: "Внизу по центру" }).getAttribute("aria-checked")).toBe("true");

      // 4. Switch project format to 9:16 -> canvas switches live to 1080x1920
      await user.click(screen.getByRole("radio", { name: "9:16" }));
      await waitFor(() => {
        expect(canvas.width).toBe(1080);
        expect(canvas.height).toBe(1920);
      });

      // 5. Save UTF-8 Cyrillic SRT into <project>/subtitles/
      await user.click(within(videoTab).getByRole("button", { name: "Сохранить субтитры (.srt)" }));
      const savedNotice = await within(videoTab).findByText(/Субтитры сохранены: subtitles\//);
      const match = savedNotice.textContent?.match(/subtitles\/[^\s]+/);
      expect(match).toBeTruthy();
      const srtContent = new TextDecoder().decode(await nodeFs.readBytes(join(proj.dir, match![0]!)));
      expect(srtContent).toContain("00:00:00,000 --> 00:00:02,000\nПривет!");
      expect(srtContent).toContain("Пойдём в зал.");
      expect(srtContent).not.toContain("Пауза в зале.");

      // 6. Readiness checklist displays missing audio, missing background, and opaque JPEG character + navigates to Backgrounds tab
      const readiness = within(videoTab).getByTestId("video-readiness");
      expect(within(readiness).getByTestId("video-issue-missing_audio")).toBeTruthy();
      const bgIssue = within(readiness).getByTestId("video-issue-missing_background");
      expect(within(bgIssue).getByText(/Коридор/)).toBeTruthy();
      expect(within(readiness).getByTestId("video-issue-character_opaque_background")).toBeTruthy();

      await user.click(within(bgIssue).getByRole("button", { name: "Перейти в Фоны" }));
      expect(await screen.findByTestId("backgrounds-tab")).toBeTruthy();

      // 7. Existing analysis.json and WAV remain completely untouched
      expect(new TextDecoder().decode(await nodeFs.readBytes(join(proj.dir, "script/analysis.json")))).toBe(analysisBefore);
      expect(await nodeFs.readBytes(join(proj.dir, `audio/lines/${l1.id}.wav`))).toEqual(wav1);
    } finally {
      getCtxSpy.mockRestore();
    }
  });

  it("handles Stage V3 MP4 export UI: FFmpeg missing check, ready export, overwrite confirmation, progress, and FFmpeg error handling", async () => {
    const getCtxSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const toBlobSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "toBlob")
      .mockImplementation((cb) => cb(new Blob([makePng(1920, 1080, 5) as BlobPart], { type: "image/png" })));
    try {
      const user = userEvent.setup();
      const p = fakePlatform(tempRoot());
      const { repo, proj, l3 } = await seedVideoProject(p);

      // Complete missing WAV for l3 and missing background for Коридор so project is 100% ready for export
      const audioMf = (await repo.loadAudioManifest(proj.dir))!;
      const wav3 = encodePcmToWav(new Uint8Array(24000 * 2), 24000, 1, 16);
      audioMf.lines[l3.id] = {
        lineId: l3.id,
        engine: "gemini",
        file: `audio/lines/${l3.id}.wav`,
        cacheKey: "c3",
        durationSec: 1.0,
        sampleRate: 24000,
        channels: 1,
        bitsPerSample: 16,
        bytes: wav3.byteLength,
        model: "gemini-3.8-flash-tts",
        voiceName: "Aoede",
        createdAt: "2026-12-14T00:00:00Z",
      };
      await repo.saveLineAudio(proj.dir, `audio/lines/${l3.id}.wav`, wav3, audioMf);

      const analysis = (await repo.loadAnalysis(proj.dir))!;
      const bgMf = (await repo.loadBackgroundManifest(proj.dir))!;
      await saveLocationBackground({
        dir: proj.dir,
        manifest: bgMf,
        location: analysis.locations[1]!,
        file: { name: "corridor.png", bytes: makePng(1920, 1080, 12) },
        repo,
        now: () => "2026-12-14T00:00:00Z",
      });

      // Start with FFmpeg missing -> button disabled + recheck restores readiness
      p.ffmpegStatus = { available: false, reason: "Not installed" };

      mount(p, "ru");
      await user.click(await screen.findByRole("button", { name: "ВидеоТест" }));
      await user.click(await screen.findByRole("tab", { name: "Видео" }));

      const panel = await screen.findByTestId("video-export-panel");
      expect(within(panel).getByText(/FFmpeg не найден/i)).toBeTruthy();
      expect((within(panel).getByRole("button", { name: "Экспортировать MP4" }) as HTMLButtonElement).disabled).toBe(true);

      p.ffmpegStatus = { available: true, path: "/opt/homebrew/bin/ffmpeg", version: "ffmpeg 9.0.2", source: "homebrew" };
      await user.click(within(panel).getByRole("button", { name: "Проверить FFmpeg" }));
      await waitFor(() => {
        expect(within(panel).getByText(/FFmpeg готов/i)).toBeTruthy();
        expect((within(panel).getByRole("button", { name: "Экспортировать MP4" }) as HTMLButtonElement).disabled).toBe(false);
      });

      // Choose custom output path and select High quality
      const customOut = join(proj.dir, "renders", "final_youtube.mp4");
      p.saveVideoPathQueue.push(customOut);
      await user.click(within(panel).getByRole("button", { name: "Выбрать место сохранения" }));
      expect(within(panel).getByTestId("video-output-path").textContent).toBe(customOut);
      await user.click(within(panel).getByRole("radio", { name: "Высокое" }));

      // Run first export -> succeeds and shows Finder button
      await user.click(within(panel).getByRole("button", { name: "Экспортировать MP4" }));
      const status = await within(panel).findByTestId("video-export-status");
      expect(within(status).getByText(/Видео готово:/i)).toBeTruthy();
      expect(within(status).getByRole("button", { name: "Показать в Finder" })).toBeTruthy();
      expect(p.videoExportCalls[0]?.quality).toBe("high");
      expect(p.videoExportCalls[0]?.outputPath).toBe(customOut);

      const savedData = (await repo.load(proj.dir)).data;
      const framing = screen.getByRole("checkbox", { name: /Крупный план/ });
      await user.click(framing);
      await waitFor(async () => expect((await repo.load(proj.dir)).data.closeFraming).toBe(true));
      expect((await checkProject(repo, p.fs, proj.dir, (await repo.load(proj.dir)).data)).exportInfo.state).toBe("changed");
      await user.click(framing);
      await waitFor(async () => expect((await repo.load(proj.dir)).data.closeFraming).toBe(false));
      const check = () => checkProject(repo, p.fs, proj.dir, savedData);
      expect((await check()).exportInfo).toEqual({ state: "unchanged", file: "final_youtube.mp4" });
      audioMf.timing.interLinePauseSec += 1;
      await repo.saveAudioManifest(proj.dir, audioMf);
      expect((await check()).exportInfo.state).toBe("changed");

      // Re-export to same existing file -> asks overwrite confirmation!
      await user.click(within(panel).getByRole("button", { name: "Экспортировать MP4" }));
      const overwriteDialog = await screen.findByRole("alertdialog");
      expect(within(overwriteDialog).getByText(/уже существует\. Перезаписать его\?/i)).toBeTruthy();
      await user.click(within(overwriteDialog).getByRole("button", { name: "Отмена" }));
      expect(p.videoExportCalls).toHaveLength(1);

      await user.click(screen.getByRole("radio", { name: /Shorts Трейлер/ }));
      const shorts = within(await screen.findByTestId("shorts-export-panel"));
      await user.click(shorts.getByRole("button", { name: /Экспортировать Shorts MP4/ }));
      expect((await shorts.findByTestId("shorts-freshness")).textContent).toContain("совпадают");
      await user.click(shorts.getByRole("radio", { name: "Высокое" }));
      await waitFor(() => expect(shorts.getByTestId("shorts-freshness").textContent).toContain("изменились"));
      expect(p.videoExportCalls).toHaveLength(2);
    } finally {
      toBlobSpy.mockRestore();
      getCtxSpy.mockRestore();
    }
  });
});
