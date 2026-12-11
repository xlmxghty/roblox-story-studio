// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { App } from "../src/app/App";
import { AppProvider } from "../src/app/context";
import { AnalysisBuilder } from "../src/core/analysis/builder";
import { PIPER_LEGACY_REVISION, PIPER_VOICES_REVISION } from "../src/core/audio/piperCatalog";
import { PiperError } from "../src/core/audio/types";
import { encodePcmToWav } from "../src/core/audio/wav";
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

function fakeWav(durationSec = 1.0): Uint8Array {
  return encodePcmToWav(new Uint8Array(Math.round(durationSec * 22050 * 2)), 22050, 1, 16);
}

async function seedProjectWithThreeChars(p: FakePlatform) {
  const repo = new ProjectRepository(nodeFs, p.projectsRoot);
  const proj = await repo.create({
    name: "PiperTestProject",
    language: "ru",
    format: "16:9",
    scriptText: "Mark: Привет!\nChase: Пошли!\nEva: Я с вами!",
    scriptSource: "paste",
    characters: [],
  });
  const b = new AnalysisBuilder("ru");
  const mark = b.character("Mark");
  const chase = b.character("Chase");
  const eva = b.character("Eva");
  b.setLocation("Парк");
  const l1 = b.line({ kind: "dialogue", speakerId: mark.id, text: "Привет!", emotion: "happy", intonation: "", origin: "ai" });
  const l2 = b.line({ kind: "dialogue", speakerId: chase.id, text: "Пошли!", emotion: "neutral", intonation: "", origin: "ai" });
  const l3 = b.line({ kind: "dialogue", speakerId: eva.id, text: "Я с вами!", emotion: "happy", intonation: "", origin: "ai" });
  const analysis = b.build({ method: "gemini-generated", scriptSha256: proj.data.script.textSha256, now: "2026-12-11T00:00:00Z" });
  await repo.saveAnalysis(proj.dir, analysis);

  // Pre-seed legacy Gemini voice manifest (no `engine` field) to verify backward compatibility.
  await repo.saveAudioManifest(proj.dir, {
    version: 1,
    model: "gemini-3.8-flash-tts",
    characterVoices: {
      [mark.id]: { voiceName: "Charon", stylePrompt: "спокойно", pace: "normal" },
      [chase.id]: { voiceName: "Puck", stylePrompt: "", pace: "fast" },
      [eva.id]: { voiceName: "Aoede", stylePrompt: "", pace: "normal" },
    },
    lines: {},
    timing: { interLinePauseSec: 0.35, sceneTransitionPauseSec: 0.9 },
    updatedAt: "2026-12-11T00:00:00Z",
  });

  return { repo, proj, mark, chase, eva, l1, l2, l3 };
}

describe("UI: Stage P3 — Piper manager & per-character TTS engine selection", () => {
  it("preserves legacy Gemini voices, switches a single character to Piper without losing Gemini settings, and saves to manifest", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    const { repo, proj, mark, chase, eva } = await seedProjectWithThreeChars(p);

    mount(p, "ru");
    await user.click(await screen.findByRole("button", { name: "PiperTestProject" }));
    await user.click(await screen.findByRole("tab", { name: "Озвучка" }));

    // Existing Gemini voices stay untouched (no auto-switch to Piper).
    const markEngine = (await screen.findByLabelText("Движок: Mark")) as HTMLSelectElement;
    const chaseEngine = screen.getByLabelText("Движок: Chase") as HTMLSelectElement;
    const evaEngine = screen.getByLabelText("Движок: Eva") as HTMLSelectElement;
    expect(markEngine.value).toBe("gemini");
    expect(chaseEngine.value).toBe("gemini");
    expect(evaEngine.value).toBe("gemini");
    expect((screen.getByLabelText("Голос: Mark") as HTMLSelectElement).value).toBe("Charon");
    expect((screen.getByLabelText("Голос: Chase") as HTMLSelectElement).value).toBe("Puck");
    expect((screen.getByLabelText("Голос: Eva") as HTMLSelectElement).value).toBe("Aoede");

    // Switch only Mark to Piper and choose Dmitri + speed 1.2
    await user.selectOptions(markEngine, "piper");
    await user.selectOptions(screen.getByLabelText("Голос Piper: Mark"), "ru_RU-dmitri-medium");
    fireEvent.change(screen.getByLabelText("Скорость: Mark"), { target: { value: "1.2" } });

    await waitFor(async () => {
      const m = await repo.loadAudioManifest(proj.dir);
      expect(m?.characterVoices[mark.id]?.engine).toBe("piper");
      expect(m?.characterVoices[mark.id]?.piperModelId).toBe("ru_RU-dmitri-medium");
      expect(m?.characterVoices[mark.id]?.piperSpeed).toBe(1.2);
      // Original Gemini voice settings remain preserved in the profile
      expect(m?.characterVoices[mark.id]?.voiceName).toBe("Charon");
      expect(m?.characterVoices[mark.id]?.stylePrompt).toBe("спокойно");
      // Other characters remain untouched
      expect(m?.characterVoices[chase.id]?.voiceName).toBe("Puck");
      expect(m?.characterVoices[eva.id]?.voiceName).toBe("Aoede");
    });

    // Switch Mark back to Gemini -> Charon is still selected
    await user.selectOptions(markEngine, "gemini");
    expect((screen.getByLabelText("Голос: Mark") as HTMLSelectElement).value).toBe("Charon");
  });

  it("manages Piper engine and 2 CC0 models (install, download progress, cancel, delete with confirmation, uninstall)", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    const { proj } = await seedProjectWithThreeChars(p);

    // Put a project WAV file on disk to ensure deleting a model never touches project WAVs.
    const projectWavPath = `${proj.dir}/audio/lines/line_1.wav`;
    await nodeFs.mkdirp(`${proj.dir}/audio/lines`);
    await nodeFs.writeBytes(projectWavPath, fakeWav(0.5));

    // Intercept downloadModel once to test progress display + cancel, then allow normal download.
    let attempt = 0;
    const origDownload = p.piper!.downloadModel.bind(p.piper);
    let releaseDownload: (() => void) | undefined;
    let cancelledFlag = false;
    p.piper = {
      ...p.piper!,
      async downloadModel(modelId, onProgress) {
        attempt++;
        if (attempt === 1) {
          cancelledFlag = false;
          onProgress?.({ modelId, downloadedBytes: 31_600_000, totalBytes: 63_201_294, file: "onnx" });
          await new Promise<void>((resolve) => {
            releaseDownload = resolve;
          });
          if (cancelledFlag) {
            throw new PiperError("unknown", "Download cancelled");
          }
        }
        return origDownload(modelId, onProgress);
      },
      async cancelDownload() {
        cancelledFlag = true;
        releaseDownload?.();
      },
    };

    mount(p, "ru");
    await user.click(await screen.findByRole("button", { name: "PiperTestProject" }));
    await user.click(await screen.findByRole("tab", { name: "Озвучка" }));

    const panel = await screen.findByTestId("piper-panel");

    // Initial state: not installed; only Dmitri & Denis are listed (no Irina / Ruslan)
    expect(within(panel).getByText("Не установлен")).toBeTruthy();
    expect(within(panel).getByTestId("piper-model-ru_RU-dmitri-medium")).toBeTruthy();
    expect(within(panel).getByTestId("piper-model-ru_RU-denis-medium")).toBeTruthy();
    expect(within(panel).queryByText(/Irina|Ирина|Ruslan|Руслан/i)).toBeNull();

    // Install Piper engine on explicit user click
    await user.click(within(panel).getByRole("button", { name: "Установить Piper" }));
    expect(await within(panel).findByText("Установлен и готов")).toBeTruthy();

    // Start downloading Dmitri -> verify progress (% and MB) -> cancel
    const dmitriRow = within(panel).getByTestId("piper-model-ru_RU-dmitri-medium");
    await user.click(within(dmitriRow).getByRole("button", { name: "Скачать" }));
    expect(await within(dmitriRow).findByText(/Загрузка… 50%/i)).toBeTruthy();
    await user.click(within(dmitriRow).getByRole("button", { name: "Отмена" }));
    expect(await within(panel).findByText("Загрузка отменена.")).toBeTruthy();
    expect(within(dmitriRow).getByText("Не установлена")).toBeTruthy();

    // Now download Dmitri to completion
    await user.click(within(dmitriRow).getByRole("button", { name: "Скачать" }));
    expect(await within(dmitriRow).findByText("Установлена")).toBeTruthy();

    // Delete Dmitri model with confirmation -> project WAV file stays intact
    await user.click(within(dmitriRow).getByRole("button", { name: "Удалить" }));
    await user.click(await screen.findByRole("button", { name: "OK" }));
    expect(await within(dmitriRow).findByText("Не установлена")).toBeTruthy();
    expect(await nodeFs.exists(projectWavPath)).toBe(true);

    // Uninstall Piper engine with confirmation
    await user.click(within(panel).getByRole("button", { name: "Удалить Piper" }));
    await user.click(await screen.findByRole("button", { name: "OK" }));
    expect(await within(panel).findByText("Не установлен")).toBeTruthy();
  });

  it("synthesizes offline with Piper without a Gemini API key, and never falls back to Gemini on Piper error", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    // Intentionally DO NOT set gemini_api_key!
    await seedProjectWithThreeChars(p);

    mount(p, "ru");
    await user.click(await screen.findByRole("button", { name: "PiperTestProject" }));
    await user.click(await screen.findByRole("tab", { name: "Озвучка" }));

    // Switch Mark to Piper + Dmitri while Piper is NOT installed
    await user.selectOptions(await screen.findByLabelText("Движок: Mark"), "piper");
    await user.selectOptions(screen.getByLabelText("Голос Piper: Mark"), "ru_RU-dmitri-medium");

    // Attempt to re-voice Mark's line -> must show user-friendly Piper error and NEVER call Gemini
    const lineCards = screen.getAllByTestId("audio-line");
    await user.click(within(lineCards[0]!).getByRole("button", { name: "Переозвучить" }));
    const errEl = await screen.findByText(/Локальный движок Piper не установлен/i);
    // Must not leak filesystem paths or SHA-256 hashes
    expect(errEl.textContent).not.toMatch(/\/mock\/|[a-f0-9]{64}/i);
    expect(p.ttsCalls).toHaveLength(0);

    // Install Piper and download Dmitri model via UI
    const panel = screen.getByTestId("piper-panel");
    await user.click(within(panel).getByRole("button", { name: "Установить Piper" }));
    expect(await within(panel).findByText("Установлен и готов")).toBeTruthy();
    const dmitriRow = within(panel).getByTestId("piper-model-ru_RU-dmitri-medium");
    await user.click(within(dmitriRow).getByRole("button", { name: "Скачать" }));
    expect(await within(dmitriRow).findByText("Установлена")).toBeTruthy();

    // Synthesize Mark's line offline via Piper (still no Gemini key!)
    p.piperAnswers.push(fakeWav(1.0));
    await user.click(within(lineCards[0]!).getByRole("button", { name: "Переозвучить" }));

    await waitFor(() => {
      const updated = screen.getAllByTestId("audio-line");
      expect(within(updated[0]!).getByText("Готово")).toBeTruthy();
      expect(within(updated[0]!).getByText("Локальный Piper · Дмитрий")).toBeTruthy();
      expect(updated[0]!.querySelector("audio")?.getAttribute("src")).toMatch(/^blob:/);
    });
    expect(p.piperCalls).toHaveLength(2);
    expect(p.piperCalls[1]?.modelId).toBe("ru_RU-dmitri-medium");
    expect(p.ttsCalls).toHaveLength(0);
  });

  it("marks existing Gemini WAV as stale without auto-regenerating or deleting WAV when switching character to Piper", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    await p.secrets.set("gemini_api_key", "test-key");
    const { proj, l1 } = await seedProjectWithThreeChars(p);
    p.ttsAnswers.push(fakeWav(1.0));

    mount(p, "ru");
    await user.click(await screen.findByRole("button", { name: "PiperTestProject" }));
    await user.click(await screen.findByRole("tab", { name: "Озвучка" }));

    // Generate Mark's line with Gemini
    const lineCards = await screen.findAllByTestId("audio-line");
    await user.click(within(lineCards[0]!).getByRole("button", { name: "Переозвучить" }));
    await waitFor(() => {
      expect(within(screen.getAllByTestId("audio-line")[0]!).getByText("Готово")).toBeTruthy();
    });
    const wavPath = `${proj.dir}/audio/lines/${l1.id}.wav`;
    expect(await nodeFs.exists(wavPath)).toBe(true);

    // Switch Mark to Piper -> line becomes stale, Piper is NOT auto-invoked, WAV stays on disk
    await user.selectOptions(screen.getByLabelText("Движок: Mark"), "piper");
    await user.selectOptions(screen.getByLabelText("Голос Piper: Mark"), "ru_RU-dmitri-medium");

    await waitFor(() => {
      expect(within(screen.getAllByTestId("audio-line")[0]!).getByText("Устарело")).toBeTruthy();
    });
    expect(p.piperCalls).toHaveLength(0);
    expect(await nodeFs.exists(wavPath)).toBe(true);
  });

  it("renders Piper UI and engine options cleanly in English localization", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    await seedProjectWithThreeChars(p);

    mount(p, "en");
    await user.click(await screen.findByRole("button", { name: "PiperTestProject" }));
    await user.click(await screen.findByRole("tab", { name: "Voiceover" }));

    const panel = await screen.findByTestId("piper-panel");
    expect(within(panel).getByText("Local Piper engine (offline)")).toBeTruthy();
    expect(within(panel).getByText("Not installed", { selector: "span[role='status']" })).toBeTruthy();
    expect(within(panel).getByRole("button", { name: "Install Piper" })).toBeTruthy();
    expect(within(panel).getByText("Dmitri")).toBeTruthy();
    expect(within(panel).getByText("Denis")).toBeTruthy();
    expect(within(panel).queryByText(/Irina|Ruslan/i)).toBeNull();

    const markEngine = screen.getByLabelText("Engine: Mark") as HTMLSelectElement;
    expect(markEngine.value).toBe("gemini");
    await user.selectOptions(markEngine, "piper");
    expect(screen.getByLabelText("Piper voice: Mark")).toBeTruthy();
    expect(screen.getByLabelText("Speed: Mark")).toBeTruthy();
  });

  it("P4.2: displays Update available badge and Update button for legacy v1.0.0 model, keeps it on failed upgrade, and upgrades safely on click", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    p.piperInstalled = true;
    p.piperModels.set("ru_RU-dmitri-medium", {
      modelId: "ru_RU-dmitri-medium",
      onnxPath: "/mock/piper/models/ru_RU-dmitri-medium/ru_RU-dmitri-medium.onnx",
      configPath: "/mock/piper/models/ru_RU-dmitri-medium/ru_RU-dmitri-medium.onnx.json",
      modelCardPath: "/mock/piper/models/ru_RU-dmitri-medium/MODEL_CARD",
      bytes: 63_201_294,
      revision: PIPER_LEGACY_REVISION,
      updateAvailable: true,
    });
    // Fail the first upgrade attempt (checksum mismatch) to verify the legacy model is preserved,
    // then allow the second attempt to succeed.
    let upgradeAttempt = 0;
    const origDownload = p.piper!.downloadModel.bind(p.piper);
    p.piper = {
      ...p.piper!,
      async downloadModel(modelId, onProgress) {
        upgradeAttempt++;
        if (upgradeAttempt === 1) {
          throw new PiperError("invalid_model", "Pinned ONNX SHA-256 mismatch");
        }
        return origDownload(modelId, onProgress);
      },
    };
    await seedProjectWithThreeChars(p);

    mount(p, "ru");
    await user.click(await screen.findByRole("button", { name: "PiperTestProject" }));
    await user.click(await screen.findByRole("tab", { name: "Озвучка" }));

    const panel = await screen.findByTestId("piper-panel");
    const dmitriRow = within(panel).getByTestId("piper-model-ru_RU-dmitri-medium");
    // Wait for PiperModelsPanel's async refresh() (checkStatus + listInstalledModels) to complete.
    expect(await within(dmitriRow).findByText("Установлена")).toBeTruthy();
    expect(within(dmitriRow).getByText("Доступно обновление")).toBeTruthy();
    expect(within(dmitriRow).getByText(/CC0 · CC BY 4\.0/)).toBeTruthy();
    expect(within(dmitriRow).getByRole("button", { name: "Обновить" })).toBeTruthy();
    expect(within(dmitriRow).queryByRole("button", { name: "Скачать" })).toBeNull();

    // Failed upgrade must NOT delete or overwrite the existing legacy v1.0.0 model.
    await user.click(within(dmitriRow).getByRole("button", { name: "Обновить" }));
    expect(await within(panel).findByRole("alert")).toBeTruthy();
    expect(await within(dmitriRow).findByText("Установлена")).toBeTruthy();
    expect(within(dmitriRow).getByText("Доступно обновление")).toBeTruthy();
    expect(p.piperModels.get("ru_RU-dmitri-medium")?.revision).toBe(PIPER_LEGACY_REVISION);
    expect(p.piperModels.get("ru_RU-dmitri-medium")?.bytes).toBe(63_201_294);

    // Second click succeeds: upgrades to the pinned revision and clears the update badge.
    await user.click(within(dmitriRow).getByRole("button", { name: "Обновить" }));
    await waitFor(() => {
      expect(within(dmitriRow).queryByText("Доступно обновление")).toBeNull();
      expect(within(dmitriRow).queryByRole("button", { name: "Обновить" })).toBeNull();
    });
    expect(within(dmitriRow).getByText("Установлена")).toBeTruthy();
    expect(p.piperModels.get("ru_RU-dmitri-medium")?.revision).toBe(PIPER_VOICES_REVISION);
    expect(p.piperModels.get("ru_RU-dmitri-medium")?.bytes).toBe(63_221_984);
  });
});
