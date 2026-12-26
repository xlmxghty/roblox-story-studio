// @vitest-environment jsdom
import { deflateSync } from "node:zlib";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { App } from "../src/app/App";
import { AppProvider } from "../src/app/context";
import { ProjectRepository } from "../src/core/repository";
import { nodeFs, tempRoot } from "./helpers/nodeFs";
import { fakePlatform, type FakePlatform } from "./helpers/platform";

vi.mock("../src/app/characterImage", async (original) => ({
  ...(await original<typeof import("../src/app/characterImage")>()),
  isTransparentPng: async (bytes: Uint8Array) => bytes[bytes.length - 1] !== 0xee,
}));

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePosePng(color: [number, number, number], opaqueFlag = false): Uint8Array {
  const width = 24;
  const height = 32;
  const rowLen = 1 + width * 4;
  const raw = new Uint8Array(rowLen * height);
  for (let y = 0; y < height; y++) {
    const base = y * rowLen;
    for (let x = 0; x < width; x++) {
      const px = base + 1 + x * 4;
      const inside = x >= 4 && x < 20 && y >= 4 && y < 28;
      raw[px] = color[0];
      raw[px + 1] = color[1];
      raw[px + 2] = color[2];
      raw[px + 3] = inside || opaqueFlag ? 255 : 0;
    }
  }
  const chunk = (tag: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length, false);
    for (let i = 0; i < 4; i++) out[4 + i] = tag.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
    return out;
  };
  const ihdr = new Uint8Array(13);
  const idv = new DataView(ihdr.buffer);
  idv.setUint32(0, width, false);
  idv.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const c1 = chunk("IHDR", ihdr);
  const c2 = chunk("IDAT", new Uint8Array(deflateSync(raw, { level: 1 })));
  const c3 = chunk("IEND", new Uint8Array(0));
  const extra = opaqueFlag ? 1 : 0;
  const png = new Uint8Array(sig.length + c1.length + c2.length + c3.length + extra);
  let off = 0;
  for (const part of [sig, c1, c2, c3]) {
    png.set(part, off);
    off += part.length;
  }
  if (opaqueFlag) png[png.length - 1] = 0xee;
  return png;
}

function mount(p: FakePlatform, lang: "ru" | "en" = "ru") {
  return render(
    <AppProvider platform={p} initialLang={lang}>
      <App />
    </AppProvider>,
  );
}

describe("UI: Character Pose Pack import, preview, manual overrides, reset & RU/EN localization", () => {
  it("imports a partial pose folder onto a specific character, previews thumbnails, saves manual selection & emotion overrides, resets, and removes in RU and EN", async () => {
    const root = tempRoot();
    const p = fakePlatform(root);
    const repo = new ProjectRepository(nodeFs, root);
    const proj = await repo.create({
      name: "ГероиПозы",
      language: "ru",
      format: "16:9",
      scriptText: "Майя: Привет!\nФ03: Как дела?",
      scriptSource: "paste",
      characters: [
        { name: "Майя", file: { name: "maya.png", bytes: makePosePng([200, 60, 90]) } },
        { name: "F03", file: { name: "f03.png", bytes: makePosePng([70, 140, 210]) } },
      ],
    });
    const mayaId = proj.data.characters[0]!.id;
    const f03Id = proj.data.characters[1]!.id;

    const user = userEvent.setup();
    const view = mount(p, "ru");

    await user.click(await screen.findByRole("button", { name: "ГероиПозы" }));
    await user.click(await screen.findByRole("tab", { name: /Персонажи/ }));

    const mayaCard = await screen.findByTestId(`char-card-${mayaId}`);
    const f03Card = await screen.findByTestId(`char-card-${f03Id}`);

    // 1. Folder with zero valid transparent pose PNGs shows clear RU message and leaves character unchanged
    p.poseFolderQueue.push({
      folderName: "EmptyFolder",
      files: [{ name: "notes.txt", bytes: new Uint8Array([1, 2, 3]) }],
    });
    await user.click(within(mayaCard).getByRole("button", { name: "Импорт папки поз" }));
    expect(await screen.findByText(/не найдено прозрачных PNG поз/i)).toBeTruthy();

    // 2. Import partial pose folder onto Maya (4 valid + 1 non-transparent skipped); F03 remains untouched
    p.poseFolderQueue.push({
      folderName: "Maya",
      files: [
        { name: "neutral.png", bytes: makePosePng([220, 80, 80]) },
        { name: "speaking.png", bytes: makePosePng([220, 120, 80]) },
        { name: "angry.png", bytes: makePosePng([250, 30, 30]) },
        { name: "hello.png", bytes: makePosePng([100, 220, 120]) },
        { name: "sad.png", bytes: makePosePng([80, 80, 80], true) }, // opaque -> skipped
      ],
    });
    await user.click(within(mayaCard).getByRole("button", { name: "Импорт папки поз" }));

    const packBox = await within(mayaCard).findByTestId(`pose-pack-${mayaId}`);
    expect(within(packBox).getByText("Поз: 4 / 9")).toBeTruthy();
    expect(within(packBox).getByText("Папка: Maya")).toBeTruthy();
    expect(screen.getByText(/Импортировано поз: 4; пропущено непрозрачных или повреждённых PNG: 1/)).toBeTruthy();
    expect(within(f03Card).queryByTestId(`pose-pack-${f03Id}`)).toBeNull();

    // 3. Click pose thumbnail to preview
    const angryThumb = within(packBox).getByRole("button", { name: /angry/i });
    await user.click(angryThumb);
    expect(angryThumb.getAttribute("aria-pressed")).toBe("true");

    // 4. Override an emotion mapping ("Грусть" -> "hello") and test fixed pose mode + reset
    const emotionSelect = within(packBox).getByLabelText("Сопоставление эмоций Майя: Грусть") as HTMLSelectElement;
    expect(emotionSelect.value).toBe("");
    await user.selectOptions(emotionSelect, "hello");
    await waitFor(async () => {
      const saved = (await repo.load(proj.dir)).data.characters[0]!;
      expect(saved.posePack?.overrides).toEqual({ sad: "hello" });
    });

    const modeSelect = within(packBox).getByLabelText("Выбор позы: Майя") as HTMLSelectElement;
    await user.selectOptions(modeSelect, "angry");
    await waitFor(async () => {
      const saved = (await repo.load(proj.dir)).data.characters[0]!;
      expect(saved.posePack?.fixedPose).toBe("angry");
    });

    // Reset manual overrides
    await user.click(within(packBox).getByRole("button", { name: "Сбросить ручной выбор" }));
    await waitFor(async () => {
      const saved = (await repo.load(proj.dir)).data.characters[0]!;
      expect(saved.posePack?.fixedPose).toBeUndefined();
      expect(saved.posePack?.overrides).toBeUndefined();
    });

    // 5. Unmount & reopen in English UI to verify persistence and EN labels + Remove poses
    view.unmount();
    const enView = mount(p, "en");
    await user.click(await screen.findByRole("button", { name: "ГероиПозы" }));
    await user.click(await screen.findByRole("tab", { name: /Characters/ }));

    const mayaCardEn = await screen.findByTestId(`char-card-${mayaId}`);
    expect(within(mayaCardEn).getByText("Poses: 4 / 9")).toBeTruthy();
    expect(within(mayaCardEn).getByRole("button", { name: "Replace pose folder" })).toBeTruthy();

    await user.click(within(mayaCardEn).getByRole("button", { name: "Remove poses" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "OK" }));
    await waitFor(() => expect(within(mayaCardEn).queryByTestId(`pose-pack-${mayaId}`)).toBeNull());
    expect((await repo.load(proj.dir)).data.characters[0]!.posePack).toBeUndefined();
    enView.unmount();
  });
});
