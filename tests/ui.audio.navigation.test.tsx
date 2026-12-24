// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { App } from "../src/app/App";
import { AppProvider } from "../src/app/context";
import { AnalysisBuilder } from "../src/core/analysis/builder";
import { createDefaultAudioManifest } from "../src/core/audio/engine";
import type { TtsRequest } from "../src/core/audio/types";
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

async function seedVoicedProject(p: FakePlatform, name: string, lineTexts: string[]) {
  const repo = new ProjectRepository(nodeFs, p.projectsRoot);
  const proj = await repo.create({
    name,
    language: "ru",
    format: "16:9",
    scriptText: lineTexts.map((t) => `Арина: ${t}`).join("\n"),
    scriptSource: "paste",
    characters: [],
  });
  const b = new AnalysisBuilder("ru");
  const arina = b.character("Арина");
  b.setLocation("Комната 404");
  const lines = lineTexts.map((text) =>
    b.line({ kind: "dialogue", speakerId: arina.id, text, emotion: "neutral", intonation: "", origin: "ai" }),
  );
  const analysis = b.build({
    method: "gemini-generated",
    scriptSha256: proj.data.script.textSha256,
    now: "2026-12-11T00:00:00Z",
  });
  await repo.saveAnalysis(proj.dir, analysis);
  const manifest = createDefaultAudioManifest();
  manifest.characterVoices[arina.id] = {
    engine: "gemini",
    voiceName: "Kore",
    stylePrompt: "",
    pace: "normal",
  };
  await repo.saveAudioManifest(proj.dir, manifest);
  return { repo, proj, arina, lines };
}

interface DeferredCall {
  req: TtsRequest;
  resolve: () => void;
}

function installDeferredTts(p: FakePlatform): DeferredCall[] {
  const calls: DeferredCall[] = [];
  p.tts = {
    synthesize(req: TtsRequest) {
      p.ttsCalls.push(req);
      return new Promise<Uint8Array>((resolve) => {
        calls.push({
          req,
          resolve: () => resolve(fakeWav(1.0)),
        });
      });
    },
  };
  return calls;
}

describe("UI: Gemini TTS queue across tab navigation", () => {
  it("keeps running Gemini TTS queue when switching from Озвучка to Фоны in the same project and does not re-synthesize ready WAVs", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    await p.secrets.set("gemini_api_key", "test-key");
    const { repo, proj } = await seedVoicedProject(p, "Room 404", [
      "Первая реплика",
      "Вторая реплика",
      "Третья реплика",
    ]);
    const calls = installDeferredTts(p);

    mount(p, "ru");
    await user.click(await screen.findByRole("button", { name: "Room 404" }));
    await user.click(await screen.findByRole("tab", { name: "Озвучка" }));
    await screen.findByRole("button", { name: "Доозвучить отсутствующие и изменённые" });

    // Start Gemini TTS queue
    await user.click(screen.getByRole("button", { name: "Доозвучить отсутствующие и изменённые" }));
    await waitFor(() => expect(calls).toHaveLength(1));

    // Switch to "Фоны" while the first line is still in-flight
    await user.click(screen.getByRole("tab", { name: "Фоны" }));
    expect(screen.getByRole("tab", { name: "Фоны" }).getAttribute("aria-selected")).toBe("true");

    // Resolve all 3 lines while user remains on "Фоны"
    calls[0]!.resolve();
    await waitFor(() => expect(calls).toHaveLength(2));
    calls[1]!.resolve();
    await waitFor(() => expect(calls).toHaveLength(3));
    calls[2]!.resolve();

    // Queue finishes 3/3 on disk
    await waitFor(async () => {
      const q = await repo.loadAudioQueue(proj.dir);
      expect(q?.status).toBe("completed");
      expect(q?.completedLineIds).toHaveLength(3);
    });

    // Return to "Озвучка": all 3 lines are ready
    await user.click(screen.getByRole("tab", { name: "Озвучка" }));
    await waitFor(() => {
      const cards = screen.getAllByTestId("audio-line");
      expect(cards).toHaveLength(3);
      for (const card of cards) {
        expect(within(card).getByText("Готово")).toBeTruthy();
      }
    });

    // Clicking synthesize again must not re-generate already-ready WAVs
    await user.click(screen.getByRole("button", { name: "Доозвучить отсутствующие и изменённые" }));
    expect(await screen.findByText(/Озвучено: 0, взято из кэша: 3/i)).toBeTruthy();
    expect(calls).toHaveLength(3);
  });

  it("supports returning to Озвучка mid-queue, explicit Pause -> Resume without duplicates, and explicit Stop", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    await p.secrets.set("gemini_api_key", "test-key");
    const { repo, proj } = await seedVoicedProject(p, "Room 404 Controls", [
      "Реплика 1",
      "Реплика 2",
      "Реплика 3",
    ]);
    const calls = installDeferredTts(p);

    mount(p, "ru");
    await user.click(await screen.findByRole("button", { name: "Room 404 Controls" }));
    await user.click(await screen.findByRole("tab", { name: "Озвучка" }));
    await screen.findByRole("button", { name: "Доозвучить отсутствующие и изменённые" });

    // Start queue and switch to Фоны
    await user.click(screen.getByRole("button", { name: "Доозвучить отсутствующие и изменённые" }));
    await waitFor(() => expect(calls).toHaveLength(1));
    await user.click(screen.getByRole("tab", { name: "Фоны" }));

    // Complete line 1 while on Фоны, line 2 starts
    calls[0]!.resolve();
    await waitFor(() => expect(calls).toHaveLength(2));

    // Return to Озвучка mid-queue -> live controls visible
    await waitFor(() => expect(screen.getByTestId("live-tts").textContent).toContain("1 из 3"));
    await user.click(screen.getByRole("button", { name: "Управление очередью" }));
    expect(screen.queryByTestId("live-tts")).toBeNull();
    const panel = await screen.findByTestId("audio-queue-panel");
    await user.click(within(panel).getByRole("button", { name: "Пауза" }));

    // Wait for paused state with Resume button
    const resumeBtn = await within(screen.getByTestId("audio-queue-panel")).findByRole("button", {
      name: /Продолжить/i,
    });
    await user.click(resumeBtn);

    // Line 2 restarts (line 1 is NOT re-synthesized)
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[2]!.req.text).toBe("Реплика 2");
    calls[2]!.resolve();

    // Line 3 starts -> explicit Stop
    await waitFor(() => expect(calls).toHaveLength(4));
    expect(calls[3]!.req.text).toBe("Реплика 3");
    await user.click(within(screen.getByTestId("audio-queue-panel")).getByRole("button", { name: /^Остановить$/ }));

    await waitFor(async () => {
      const q = await repo.loadAudioQueue(proj.dir);
      expect(q?.status).toBe("stopped");
      expect(q?.completedLineIds).toHaveLength(2);
    });
  });

  it("aborts running Gemini TTS queue when leaving the project", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    await p.secrets.set("gemini_api_key", "test-key");
    await seedVoicedProject(p, "Project A", ["Реплика A1", "Реплика A2"]);
    await seedVoicedProject(p, "Project B", ["Реплика B1"]);
    const calls = installDeferredTts(p);

    mount(p, "ru");
    await user.click(await screen.findByRole("button", { name: "Project A" }));
    await user.click(await screen.findByRole("tab", { name: "Озвучка" }));
    await screen.findByRole("button", { name: "Доозвучить отсутствующие и изменённые" });

    await user.click(screen.getByRole("button", { name: "Доозвучить отсутствующие и изменённые" }));
    await waitFor(() => expect(calls).toHaveLength(1));

    // Leave Project A via Back button
    await user.click(screen.getByRole("button", { name: /← Проекты/ }));
    // Even if the in-flight transport call resolves afterwards, the aborted queue must not continue to line 2
    calls[0]!.resolve();
    await user.click(await screen.findByRole("button", { name: "Project B" }));
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toHaveLength(1);
  });
});
