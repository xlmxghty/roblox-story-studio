// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { App } from "../src/app/App";
import { AppProvider } from "../src/app/context";
import { AnalysisBuilder } from "../src/core/analysis/builder";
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
      expect(within(cinemaCard).getByText(/1920×1080/)).toBeTruthy();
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
});
