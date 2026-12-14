// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { App } from "../src/app/App";
import { AppProvider } from "../src/app/context";
import { AnalysisBuilder } from "../src/core/analysis/builder";
import { addGeminiProject, loadGeminiProjects, putProjectOnCooldown, recordProjectTtsSuccess } from "../src/core/audio/geminiProjects";
import { DEFAULT_TTS_MODEL, TtsError } from "../src/core/audio/types";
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
  return encodePcmToWav(new Uint8Array(Math.round(durationSec * 24000 * 2)), 24000, 1, 16);
}

async function seedAnalyzedProject(p: FakePlatform) {
  const repo = new ProjectRepository(nodeFs, p.projectsRoot);
  const proj = await repo.create({
    name: "ОзвучкаТест",
    language: "ru",
    format: "16:9",
    scriptText: "Арина: Привет!\nЛиза: Как дела?",
    scriptSource: "paste",
    characters: [],
  });
  const b = new AnalysisBuilder("ru");
  const arina = b.character("Арина");
  const liza = b.character("Лиза");
  b.setLocation("Кинотеатр");
  const l1 = b.line({ kind: "dialogue", speakerId: arina.id, text: "Привет!", emotion: "happy", intonation: "весело", origin: "ai" });
  const l2 = b.line({ kind: "dialogue", speakerId: liza.id, text: "Как дела?", emotion: "neutral", intonation: "", origin: "ai" });
  const lExcluded = b.line({ kind: "narration", speakerId: null, text: "Тишина.", included: false, origin: "ai" });
  const lNoSpeaker = b.line({ kind: "dialogue", speakerId: null, text: "Кто там?", included: true, origin: "ai" });
  const analysis = b.build({ method: "gemini-generated", scriptSha256: proj.data.script.textSha256, now: "2026-12-11T00:00:00Z" });
  await repo.saveAnalysis(proj.dir, analysis);
  return { repo, proj, arina, liza, l1, l2, lExcluded, lNoSpeaker };
}

describe("UI: Audio / TTS tab (Stage 2)", () => {
  it("displays characters, saves voice/style/pace to manifest, shows statuses, voices lines, plays WAV, and revokes Blob URLs", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    await p.secrets.set("gemini_api_key", "test-key");
    const { repo, proj, arina, liza } = await seedAnalyzedProject(p);

    const revokeSpy = vi.spyOn(URL, "revokeObjectURL");

    p.ttsAnswers.push(fakeWav(1.0), fakeWav(1.2), fakeWav(1.5));

    mount(p, "ru");
    await user.click(await screen.findByRole("button", { name: "ОзвучкаТест" }));
    await user.click(await screen.findByRole("tab", { name: "Озвучка" }));

    // Characters displayed
    const arinaCard = await screen.findByTestId(`voice-char-${arina.id}`);
    const lizaCard = screen.getByTestId(`voice-char-${liza.id}`);
    expect(within(arinaCard).getByText("Арина")).toBeTruthy();
    expect(within(lizaCard).getByText("Лиза")).toBeTruthy();

    // Assign voices, pace, and style -> saved to audio/manifest.json
    await user.selectOptions(screen.getByLabelText("Голос: Арина"), "Kore");
    await user.selectOptions(screen.getByLabelText("Темп речи: Арина"), "fast");
    await user.type(screen.getByLabelText("Стиль речи: Арина"), "энергично");
    await user.selectOptions(screen.getByLabelText("Голос: Лиза"), "Aoede");

    await waitFor(async () => {
      const m = await repo.loadAudioManifest(proj.dir);
      expect(m?.model).toBe(DEFAULT_TTS_MODEL);
      expect(m?.characterVoices[arina.id]?.voiceName).toBe("Kore");
      expect(m?.characterVoices[arina.id]?.pace).toBe("fast");
      expect(m?.characterVoices[arina.id]?.stylePrompt).toBe("энергично");
      expect(m?.characterVoices[liza.id]?.voiceName).toBe("Aoede");
    });

    // Check initial line statuses
    const cards = screen.getAllByTestId("audio-line");
    expect(within(cards[0]!).getByText("Нет аудио")).toBeTruthy();
    expect(within(cards[1]!).getByText("Нет аудио")).toBeTruthy();
    expect(within(cards[2]!).getByText("Не озвучивается")).toBeTruthy();
    expect(within(cards[3]!).getByText("Нет говорящего", { selector: "span.badge" })).toBeTruthy();

    // Synthesize missing & outdated
    await user.click(screen.getByRole("button", { name: "Доозвучить отсутствующие и изменённые" }));
    expect(await screen.findByText(/Озвучено: 2, взято из кэша: 0/i)).toBeTruthy();
    expect(p.ttsCalls).toHaveLength(2);
    expect(p.ttsCalls.every((c) => c.model === DEFAULT_TTS_MODEL)).toBe(true);

    // Statuses updated to "Готово" and HTML <audio> players rendered
    await waitFor(() => {
      const updated = screen.getAllByTestId("audio-line");
      expect(within(updated[0]!).getByText("Готово")).toBeTruthy();
      expect(within(updated[1]!).getByText("Готово")).toBeTruthy();
      expect(updated[0]!.querySelector("audio")?.getAttribute("src")).toMatch(/^blob:/);
    });

    // Changing character voice marks line 1 as "Устарело"
    await user.selectOptions(screen.getByLabelText("Голос: Арина"), "Puck");
    await waitFor(() => {
      const updated = screen.getAllByTestId("audio-line");
      expect(within(updated[0]!).getByText("Устарело")).toBeTruthy();
      expect(within(updated[1]!).getByText("Готово")).toBeTruthy();
    });

    // Re-voice single line 1 only (uses 3rd scripted WAV)
    const revoiceBtns = screen.getAllByRole("button", { name: "Переозвучить" });
    await user.click(revoiceBtns[0]!);
    await waitFor(() => {
      const updated = screen.getAllByTestId("audio-line");
      expect(within(updated[0]!).getByText("Готово")).toBeTruthy();
      expect(p.ttsCalls).toHaveLength(3);
    });

    // Switching away from Audio tab revokes Blob URLs (no memory leak)
    await user.click(screen.getByRole("tab", { name: "Сценарий" }));
    expect(revokeSpy).toHaveBeenCalled();
    revokeSpy.mockRestore();
  });

  it("stops batch generation on Stop button and stops cleanly on free-tier quota error", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    await p.secrets.set("gemini_api_key", "test-key");
    const { repo, proj, l1, l2 } = await seedAnalyzedProject(p);

    let releaseLine2: (() => void) | undefined;
    let failWithQuota = false;
    let call = 0;
    p.tts = {
      async synthesize() {
        if (failWithQuota) throw new TtsError("quota", "Free-tier quota reached", 429);
        call++;
        if (call === 1) return fakeWav(1.0);
        await new Promise<void>((resolve) => {
          releaseLine2 = resolve;
        });
        return fakeWav(1.0);
      },
    };

    mount(p, "ru");
    await user.click(await screen.findByRole("button", { name: "ОзвучкаТест" }));
    await user.click(await screen.findByRole("tab", { name: "Озвучка" }));

    await user.selectOptions(await screen.findByLabelText("Голос: Арина"), "Kore");
    await user.selectOptions(screen.getByLabelText("Голос: Лиза"), "Aoede");

    // Start batch and stop mid-way after line 1 finishes
    await user.click(screen.getByRole("button", { name: "Озвучить всё" }));
    await screen.findByText(/Обработано 1 из 2 реплик/i);
    await user.click(screen.getByRole("button", { name: "Остановить" }));
    releaseLine2?.();

    expect(await screen.findByText(/Генерация остановлена/i)).toBeTruthy();
    const afterStop = await repo.loadAudioManifest(proj.dir);
    expect(afterStop?.lines[l1.id]).toBeDefined();
    expect(afterStop?.lines[l2.id]).toBeUndefined();

    // Next attempt hits quota error on line 2 -> stops cleanly with clear quota message
    failWithQuota = true;
    await user.click(screen.getByRole("button", { name: "Доозвучить отсутствующие и изменённые" }));
    expect(await screen.findByText(/Достигнут лимит Gemini/i)).toBeTruthy();
  });

  it("shows missing API key notice when no key is saved", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    await seedAnalyzedProject(p);

    mount(p, "ru");
    await user.click(await screen.findByRole("button", { name: "ОзвучкаТест" }));
    await user.click(await screen.findByRole("tab", { name: "Озвучка" }));

    expect(await screen.findByText(/добавьте API-ключ Gemini в настройках/i)).toBeTruthy();
  });

  it("previews character voice via dedicated Gemini TTS project without legacy gemini_api_key and updates project counter", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    const projKey = await addGeminiProject(p.secrets, p.settings, {
      name: "Voiceover Project",
      apiKey: "AIzaSyDedicatedPreview12345678",
    });
    const { arina } = await seedAnalyzedProject(p);
    p.ttsAnswers.push(fakeWav(0.8));

    mount(p, "ru");
    await user.click(await screen.findByRole("button", { name: "ОзвучкаТест" }));
    await user.click(await screen.findByRole("tab", { name: "Озвучка" }));

    await user.selectOptions(await screen.findByLabelText("Голос: Арина"), "Aoede");
    const arinaCard = screen.getByTestId(`voice-char-${arina.id}`);
    await user.click(within(arinaCard).getByRole("button", { name: "Прослушать пример" }));

    await waitFor(() => {
      expect(arinaCard.querySelector("audio")?.getAttribute("src")).toMatch(/^blob:/);
    });
    expect(p.ttsCalls).toHaveLength(1);
    expect(p.ttsCalls[0]?.secretName).toBe(projKey.secretName);
    expect(loadGeminiProjects(p.settings)[0]?.successfulRequestsInCycle).toBe(1);
  });

  it("shows informational usage count and remaining adaptive cooldown in Settings without artificial 10-req/24h cap fields", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    const projKey = await addGeminiProject(p.secrets, p.settings, {
      name: "Adaptive Project",
      apiKey: "AIzaSyAdaptiveSettings12345678",
    });
    for (let i = 0; i < 12; i++) {
      recordProjectTtsSuccess(p.settings, projKey.id);
    }
    putProjectOnCooldown(p.settings, projKey.id, Date.now(), "Daily quota exhausted");

    mount(p, "ru");
    await user.click(await screen.findByRole("button", { name: "Настройки" }));

    const section = await screen.findByTestId("gemini-projects-section");
    expect(within(section).getByText(/Успешных запросов: 12/)).toBeTruthy();
    expect(within(section).getByText(/осталось 15 мин/)).toBeTruthy();
    expect(within(section).queryByLabelText(/Лимит успешных запросов/i)).toBeNull();
    expect(within(section).queryByLabelText(/Кулдаун проекта/i)).toBeNull();
  });

  it("rotates from an exhausted Gemini project to the next project on click, supports Pause -> Resume without turning into Stop, and recovers cleanly after all projects hit cooldown", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    const p1 = await addGeminiProject(p.secrets, p.settings, {
      name: "Project Alpha",
      apiKey: "AIzaSyUiAlpha1111111111111111",
    });
    const p2 = await addGeminiProject(p.secrets, p.settings, {
      name: "Project Beta",
      apiKey: "AIzaSyUiBeta22222222222222222",
    });
    await seedAnalyzedProject(p);

    // 1) Start batch: Project Alpha fails with 429 on Line 1 -> switches to Project Beta -> Line 1 succeeds;
    //    Line 2 blocks in-flight so user can click Pause (`Пауза`), then Resume (`Продолжить`)!
    let notifyLine2InFlight!: () => void;
    const line2InFlight = new Promise<void>((resolve) => {
      notifyLine2InFlight = resolve;
    });
    let stallLine2Once = true;
    p.tts = {
      async synthesize(req) {
        p.ttsCalls.push(req);
        if (req.secretName === p1.secretName) {
          throw new TtsError("quota", "Resource has been exhausted (e.g. check quota).", 429);
        }
        if (req.text === "Как дела?" && stallLine2Once) {
          stallLine2Once = false;
          notifyLine2InFlight();
          return new Promise<Uint8Array>(() => {
            /* stalled in-flight until user clicks Pause */
          });
        }
        return fakeWav(1.0);
      },
    };

    mount(p, "ru");
    await user.click(await screen.findByRole("button", { name: "ОзвучкаТест" }));
    await user.click(await screen.findByRole("tab", { name: "Озвучка" }));

    await user.selectOptions(await screen.findByLabelText("Голос: Арина"), "Kore");
    await user.selectOptions(screen.getByLabelText("Голос: Лиза"), "Aoede");

    await user.click(screen.getByRole("button", { name: "Доозвучить отсутствующие и изменённые" }));

    // Wait until Line 1 rotated Alpha -> Beta, saved WAV, and Line 2 entered synthesis
    await line2InFlight;
    await user.click(await screen.findByRole("button", { name: "Пауза" }));

    // Pause MUST keep status="paused" and render the Resume ("Продолжить") button (not turn into "stopped"!)
    const queuePanel = await screen.findByTestId("audio-queue-panel");
    expect(await within(queuePanel).findByText(/Очередь поставлена на паузу пользователем/i)).toBeTruthy();
    const resumeBtn = within(queuePanel).getByRole("button", { name: "Продолжить" });

    // Clicking Resume completes Line 2 on Project Beta without re-voicing Line 1
    await user.click(resumeBtn);
    expect(await screen.findByText(/Озвучено: 2, взято из кэша: 0/i)).toBeTruthy();

    expect(p.ttsCalls.map((c) => ({ secret: c.secretName, text: c.text }))).toEqual([
      { secret: p1.secretName, text: "Привет!" },
      { secret: p2.secretName, text: "Привет!" },
      { secret: p2.secretName, text: "Как дела?" },
      { secret: p2.secretName, text: "Как дела?" },
    ]);

    // 2) Now suppose Project Beta also hits 429 on a forced re-synthesis -> ends cleanly (not stuck busy),
    //    and adding Project Gamma allows immediate re-run!
    p.tts = {
      async synthesize(req) {
        p.ttsCalls.push(req);
        if (req.secretName === p2.secretName) {
          throw new TtsError("quota", "Daily quota reached on Beta", 429);
        }
        return fakeWav(1.1);
      },
    };

    await user.click(screen.getByRole("button", { name: "Озвучить всё" }));
    expect(await screen.findByText(/Достигнут лимит Gemini/i)).toBeTruthy();
    // Voiceover button is immediately re-enabled (no stuck batchBusy lock!)
    expect((screen.getByRole("button", { name: "Озвучить всё" }) as HTMLButtonElement).disabled).toBe(false);

    const p3 = await addGeminiProject(p.secrets, p.settings, {
      name: "Project Gamma",
      apiKey: "AIzaSyUiGamma3333333333333333",
    });
    await user.click(screen.getByRole("button", { name: "Озвучить всё" }));
    expect(await screen.findByText(/Озвучено: 2, взято из кэша: 0/i)).toBeTruthy();
    expect(p.ttsCalls.slice(-2).every((c) => c.secretName === p3.secretName)).toBe(true);
  });
});
