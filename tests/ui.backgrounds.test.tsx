// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { App } from "../src/app/App";
import { AppProvider } from "../src/app/context";
import { AnalysisBuilder } from "../src/core/analysis/builder";
import { AI_STUDIO_FALLBACK_URL, NANO_BANANA_MODEL_ID, NANO_BANANA_PROVIDER } from "../src/core/backgrounds/engine";
import { encodePcmToWav } from "../src/core/audio/wav";
import { join } from "../src/core/fs";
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

function makeWebpVp8x(width: number, height: number): Uint8Array {
  const b = new Uint8Array(30);
  b.set([0x52, 0x49, 0x46, 0x46], 0);
  b.set([0x57, 0x45, 0x42, 0x50], 8);
  b.set([0x56, 0x50, 0x38, 0x58], 12);
  const w1 = width - 1;
  const h1 = height - 1;
  b[24] = w1 & 0xff;
  b[25] = (w1 >>> 8) & 0xff;
  b[26] = (w1 >>> 16) & 0xff;
  b[27] = h1 & 0xff;
  b[28] = (h1 >>> 8) & 0xff;
  b[29] = (h1 >>> 16) & 0xff;
  return b;
}

async function seedProjectWithLocations(p: FakePlatform) {
  const repo = new ProjectRepository(nodeFs, p.projectsRoot);
  const proj = await repo.create({
    name: "ФоныТест",
    language: "ru",
    format: "16:9",
    scriptText: "Арина: Привет!\nЛиза: Пошли в парк!",
    scriptSource: "paste",
    characters: [],
  });
  const b = new AnalysisBuilder("ru");
  const arina = b.character("Арина");
  b.setLocation("Кинотеатр", "Зал с большим экраном");
  b.line({ kind: "dialogue", speakerId: arina.id, text: "Привет!", origin: "ai" });
  b.setLocation("Парк", "Вечерние фонари");
  b.line({ kind: "dialogue", speakerId: arina.id, text: "Пошли в парк!", origin: "ai" });
  const analysis = b.build({
    method: "gemini-generated",
    scriptSha256: proj.data.script.textSha256,
    now: "2026-12-14T00:00:00Z",
  });
  const locCinema = analysis.locations[0]!;
  const locPark = analysis.locations[1]!;
  await repo.saveAnalysis(proj.dir, analysis);
  return { repo, proj, locCinema, locPark };
}

describe("UI: Backgrounds tab", () => {
  it("displays locations, uploads & replaces backgrounds, previews in lightbox, restores history, warns on format mismatch without deleting, and revokes Blob URLs", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    const { repo, proj, locCinema, locPark } = await seedProjectWithLocations(p);
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL");

    mount(p, "ru");
    await user.click(await screen.findByRole("button", { name: "ФоныТест" }));
    await user.click(await screen.findByRole("tab", { name: "Фоны" }));

    const cinemaCard = await screen.findByTestId(`bg-card-${locCinema.id}`);
    const parkCard = screen.getByTestId(`bg-card-${locPark.id}`);

    // Both locations initially show missing status
    expect(within(cinemaCard).getByText("Нет фона")).toBeTruthy();
    expect(within(parkCard).getByText("Нет фона")).toBeTruthy();

    // 1. Upload 16:9 background for Кинотеатр
    p.queue.push([{ name: "cinema_v1.png", bytes: makePng(1920, 1080, 1) }]);
    await user.click(within(cinemaCard).getByRole("button", { name: "Загрузить фон" }));

    await waitFor(() => {
      expect(within(cinemaCard).getByText("Готово")).toBeTruthy();
      expect(cinemaCard.querySelector("img")?.getAttribute("src")).toMatch(/^blob:/);
      expect(within(cinemaCard).getByText(/1920×1080/)).toBeTruthy();
    });
    // Парк remains unaffected
    expect(within(parkCard).getByText("Нет фона")).toBeTruthy();

    // 2. Open larger lightbox preview and close it
    await user.click(within(cinemaCard).getByRole("button", { name: "Открыть крупнее" }));
    const lightbox = await screen.findByTestId("bg-lightbox");
    expect(within(lightbox).getByText("Кинотеатр")).toBeTruthy();
    await user.click(within(lightbox).getByRole("button", { name: "Закрыть" }));
    expect(screen.queryByTestId("bg-lightbox")).toBeNull();

    // 3. Replace Кинотеатр background -> previous version moves into Version history
    p.queue.push([{ name: "cinema_v2.png", bytes: makePng(1280, 720, 2) }]);
    await user.click(within(cinemaCard).getByRole("button", { name: "Заменить фон" }));
    await waitFor(() => {
      expect(within(cinemaCard).getByText(/1280×720/)).toBeTruthy();
      expect(within(cinemaCard).getByText("История версий (1)")).toBeTruthy();
    });

    // 4. Switch project format from 16:9 to 9:16 -> image is NOT deleted, warning badge & notice appear
    await user.click(screen.getByRole("radio", { name: "9:16" }));
    await waitFor(() => {
      expect(within(cinemaCard).getByText("Другой формат")).toBeTruthy();
      expect(within(cinemaCard).getByText(/не совпадает с форматом проекта \(9:16\)/i)).toBeTruthy();
      expect(cinemaCard.querySelector("img")?.getAttribute("src")).toMatch(/^blob:/);
    });

    // Switch back to 16:9 -> returns to "Готово"
    await user.click(screen.getByRole("radio", { name: "16:9" }));
    await waitFor(() => {
      expect(within(cinemaCard).getByText("Готово")).toBeTruthy();
    });

    // 5. Restore previous version (1920×1080) from history
    await user.click(within(cinemaCard).getByText("История версий (1)"));
    await user.click(within(cinemaCard).getByRole("button", { name: "Восстановить" }));
    await waitFor(() => {
      expect(within(cinemaCard).getByTestId("bg-active-meta").textContent).toContain("1920×1080");
      expect((within(cinemaCard).getByRole("button", { name: "Удалить" }) as HTMLButtonElement).disabled).toBe(false);
    });

    // 6. Delete active background with confirmation -> status becomes "Нет фона", history preserved
    await user.click(within(cinemaCard).getByRole("button", { name: "Удалить" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "OK" }));
    await waitFor(() => {
      expect(within(cinemaCard).getByText("Нет фона")).toBeTruthy();
    });
    const manifest = await repo.loadBackgroundManifest(proj.dir);
    expect(manifest?.locations[locCinema.id]?.active).toBeNull();
    expect(manifest?.locations[locCinema.id]?.history).toHaveLength(2);

    // 7. Leaving tab revokes Blob URLs
    await user.click(screen.getByRole("tab", { name: "Сценарий" }));
    expect(revokeSpy).toHaveBeenCalled();
    revokeSpy.mockRestore();
  });

  it("resumes the exact location across tabs without launching Edge twice or counting unused locations", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    const { repo, proj } = await seedProjectWithLocations(p);
    const a = (await repo.loadAnalysis(proj.dir))!;
    a.lines[1]!.locationId = a.lines[0]!.locationId;
    a.lines[1]!.sceneBreak = true;
    await repo.saveAnalysis(proj.dir, a);
    const open = vi.spyOn(p, "openExternalUrl");
    mount(p, "ru");
    await user.click(await screen.findByRole("button", { name: "ФоныТест" }));
    await user.click(await screen.findByRole("tab", { name: "Фоны" }));
    await user.click(await screen.findByText("Следующий фон · Кинотеатр"));
    const modal = within(await screen.findByTestId("nano-banana-modal"));
    fireEvent.change(modal.getByLabelText(/Промпт для Nano Banana/), { target: { value: "Cinema at night" } });
    await user.click(modal.getByText("Скопировать промпт и открыть AI Studio"));
    expect(open).toHaveBeenCalledWith(expect.stringContaining("aistudio.google.com"), "Microsoft Edge");
    await user.click(modal.getByText("Закрыть"));
    await user.click(screen.getByRole("tab", { name: "Сценарий" }));
    await user.click(screen.getByRole("tab", { name: "Фоны" }));
    await screen.findByText("Локаций в монтаже: 1 · сцен: 2");
    expect(screen.queryByText(/Следующий фон/)).toBeNull();
    await user.click(screen.getByText("Продолжить импорт · Кинотеатр"));
    expect(screen.getByDisplayValue("Cinema at night")).toBeTruthy();
    expect(open).toHaveBeenCalledTimes(1);
    p.queue.push([{ name: "night.jpg", bytes: makeJpeg(1920, 1080) }]);
    await user.click(screen.getByText("Выбрать файл"));
    expect(await repo.loadBackgroundManifest(proj.dir)).toBeNull();
    await user.click(await screen.findByText("Импортировать фон"));
    await waitFor(() => expect(screen.queryByText(/Продолжить импорт/)).toBeNull());
    expect((await repo.loadBackgroundManifest(proj.dir))?.locations[a.lines[0]!.locationId]?.active?.prompt).toBe("Cinema at night");
  });

  it("Nano Banana 3 assistant: copies prompt, opens AI Studio with fallback, imports via file/paste/drop, checks ratio, confirms replacement, keeps history, and leaves script/analysis/WAV untouched", async () => {
    const user = userEvent.setup();
    const p = fakePlatform(tempRoot());
    const { repo, proj, locCinema } = await seedProjectWithLocations(p);

    // Seed an existing WAV file to prove Nano Banana flow never touches audio, script, or analysis
    const wavRel = "audio/lines/existing.wav";
    const wavBytes = encodePcmToWav(new Uint8Array(2400), 24000, 1, 16);
    await nodeFs.mkdirp(join(proj.dir, "audio/lines"));
    await nodeFs.writeBytes(join(proj.dir, wavRel), wavBytes);
    const analysisBefore = new TextDecoder().decode(await nodeFs.readBytes(join(proj.dir, "script/analysis.json")));
    const storyBefore = new TextDecoder().decode(await nodeFs.readBytes(join(proj.dir, "script/story.txt")));
    const projectBefore = new TextDecoder().decode(await nodeFs.readBytes(join(proj.dir, "project.json")));

    mount(p, "ru");
    await user.click(await screen.findByRole("button", { name: "ФоныТест" }));
    await user.click(await screen.findByRole("tab", { name: "Фоны" }));

    const cinemaCard = await screen.findByTestId(`bg-card-${locCinema.id}`);

    // 1. Open Nano Banana 3 modal
    await user.click(within(cinemaCard).getByRole("button", { name: "Сгенерировать в Nano Banana" }));
    const modal = await screen.findByTestId("nano-banana-modal");
    expect(within(modal).getByText("Nano Banana 3")).toBeTruthy();
    expect(within(modal).getByText(NANO_BANANA_MODEL_ID)).toBeTruthy();
    expect(within(modal).getByText(/Зал с большим экраном/, { selector: "p" })).toBeTruthy();

    // Edit prompt freely (must NOT modify analysis.json)
    const promptBox = within(modal).getByLabelText(/Промпт для Nano Banana 3/i) as HTMLTextAreaElement;
    expect(promptBox.value).toContain("NO Roblox avatars");
    await user.type(promptBox, " Extra neon reflections on floor.");
    const editedPrompt = promptBox.value;

    // 2. Copy prompt & open AI Studio -> primary fails once -> automatic fallback to AI Studio root
    p.openUrlErrors.push(new Error("primary URL failed"));
    await user.click(within(modal).getByRole("button", { name: "Скопировать промпт и открыть AI Studio" }));
    await waitFor(() => {
      expect(p.copiedTexts).toEqual([editedPrompt]);
      expect(p.openedUrls).toEqual([
        `https://aistudio.google.com/prompts/new_chat?model=${NANO_BANANA_MODEL_ID}`,
        AI_STUDIO_FALLBACK_URL,
      ]);
      expect(modal.getAttribute("data-session-started-at")).not.toBe("");
    });

    // 3. Import mismatched 9:16 JPEG via Cmd+V paste -> shows warning -> user cancels confirm -> nothing saved
    const pasteFile = new File([makeJpeg(720, 1280) as BlobPart], "vertical.jpg", { type: "image/jpeg" });
    const pasteEv = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEv, "clipboardData", {
      value: {
        items: [{ kind: "file", type: "image/jpeg", getAsFile: () => pasteFile }],
        files: [pasteFile],
      },
    });
    fireEvent(window, pasteEv);

    const preview1 = await within(modal).findByTestId("nb-candidate-preview");
    expect(within(preview1).getByText(/720×1280/)).toBeTruthy();
    expect(within(preview1).getByText(/не совпадает с форматом проекта \(16:9\)/i)).toBeTruthy();

    await user.click(within(preview1).getByRole("button", { name: "Импортировать фон" }));
    const mismatchDialog = await screen.findByRole("alertdialog");
    await user.click(within(mismatchDialog).getByRole("button", { name: "Отмена" }));
    expect(await repo.loadBackgroundManifest(proj.dir)).toBeNull();

    // Clear candidate and import matching 16:9 PNG via Choose file -> saves with source="ai", provider, and edited prompt
    await user.click(within(preview1).getByRole("button", { name: "Очистить" }));
    p.queue.push([{ name: "nano_cinema_v1.png", bytes: makePng(1920, 1080, 11) }]);
    await user.click(within(modal).getByRole("button", { name: "Выбрать файл" }));

    const preview2 = await within(modal).findByTestId("nb-candidate-preview");
    expect(within(preview2).getByText("Формат совпадает")).toBeTruthy();
    await user.click(within(preview2).getByRole("button", { name: "Импортировать фон" }));

    await waitFor(() => {
      expect(screen.queryByTestId("nano-banana-modal")).toBeNull();
      expect(within(cinemaCard).getByText("Готово")).toBeTruthy();
    });

    const m1 = await repo.loadBackgroundManifest(proj.dir);
    const v1Asset = m1?.locations[locCinema.id]?.active;
    expect(v1Asset?.source).toBe("ai");
    expect(v1Asset?.provider).toBe(NANO_BANANA_PROVIDER);
    expect(v1Asset?.prompt).toBe(editedPrompt);

    // 4. Open modal again and drop a 16:9 WebP -> requires replacement confirmation -> keeps v1 in history[]
    await user.click(within(cinemaCard).getByRole("button", { name: "Сгенерировать в Nano Banana" }));
    const modal2 = await screen.findByTestId("nano-banana-modal");
    const dropzone = within(modal2).getByTestId("nb-dropzone");
    const webpFile = new File([makeWebpVp8x(1344, 768) as BlobPart], "nano_cinema_v2.webp", { type: "image/webp" });
    fireEvent.drop(dropzone, { dataTransfer: { files: [webpFile] } });

    const preview3 = await within(modal2).findByTestId("nb-candidate-preview");
    expect(within(preview3).getByText(/1344×768/)).toBeTruthy();
    expect(within(preview3).getByText(/WEBP/)).toBeTruthy();
    await user.click(within(preview3).getByRole("button", { name: "Импортировать фон" }));

    // Replacement confirmation dialog appears because locCinema already has an active background
    const replaceDialog = await screen.findByRole("alertdialog");
    expect(within(replaceDialog).getByText(/Заменить текущий фон для локации «Кинотеатр»/i)).toBeTruthy();
    await user.click(within(replaceDialog).getByRole("button", { name: "OK" }));

    await waitFor(() => {
      expect(screen.queryByTestId("nano-banana-modal")).toBeNull();
      expect(within(cinemaCard).getByText("История версий (1)")).toBeTruthy();
    });

    const m2 = await repo.loadBackgroundManifest(proj.dir);
    expect(m2?.locations[locCinema.id]?.active?.mime).toBe("image/webp");
    expect(m2?.locations[locCinema.id]?.history.map((h) => h.id)).toEqual([v1Asset!.id]);

    // Zero Gemini API calls made, and analysis.json / story.txt / project.json / WAV completely untouched!
    expect(p.geminiCalls).toHaveLength(0);
    expect(p.ttsCalls).toHaveLength(0);
    expect(new TextDecoder().decode(await nodeFs.readBytes(join(proj.dir, "script/analysis.json")))).toBe(analysisBefore);
    expect(new TextDecoder().decode(await nodeFs.readBytes(join(proj.dir, "script/story.txt")))).toBe(storyBefore);
    expect(new TextDecoder().decode(await nodeFs.readBytes(join(proj.dir, "project.json")))).toBe(projectBefore);
    expect(await nodeFs.readBytes(join(proj.dir, wavRel))).toEqual(wavBytes);
  });
});
