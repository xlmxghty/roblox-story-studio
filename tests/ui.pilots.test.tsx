// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { App } from "../src/app/App";
import { AppProvider } from "../src/app/context";
import { fakePlatform } from "./helpers/platform";
import { tempRoot } from "./helpers/nodeFs";

async function open(platform: ReturnType<typeof fakePlatform>) {
  const user = userEvent.setup();
  render(<AppProvider platform={platform} initialLang="ru"><App /></AppProvider>);
  await user.click(screen.getByText("Аналитика"));
  return user;
}

it("compares pilots by format and age after remount, including blank and zero", async () => {
  const platform = fakePlatform(tempRoot());
  const user = await open(platform);
  const click = (label: string) => user.click(screen.getByText(label));
  async function add(title: string, value: string, metric = "Показы") {
    await user.type(screen.getByLabelText("Название или ID ролика"), title);
    await user.type(screen.getByLabelText(metric), value);
    await click("Сохранить замер");
  }
  await add("A", "0");
  await add("B", "8");
  expect(screen.getByText("B")).toBeTruthy();
  await click("Первые 7 дней");
  await add("A", "33");
  await click("Shorts");
  await add("C", "14", "Заинтересованные просмотры");
  await add("D", "25", "Заинтересованные просмотры");
  cleanup();
  await open(platform);
  const first = within(screen.getAllByRole("row")[1]!);
  expect(first.getByText("0")).toBeTruthy();
  expect(first.getAllByText("—")).toHaveLength(4);
  expect(screen.getByText("8")).toBeTruthy();
  await user.click(first.getByText("Изменить"));
  await user.type(screen.getByLabelText("CTR, %"), "2,5");
  await click("Сохранить замер");
  expect(screen.getByText("2,5")).toBeTruthy();
  await click("Shorts");
  expect(screen.queryByRole("table")).toBeNull();
  await click("Первые 7 дней");
  expect(screen.getByText("14")).toBeTruthy();
  expect(screen.getByText("25")).toBeTruthy();
  expect(screen.queryByText("33")).toBeNull();
  await click("Фильмы");
  expect(screen.getByText("33")).toBeTruthy();
  expect(screen.queryByText("8")).toBeNull();
});

it("rejects impossible percentages and protects unreadable records", async () => {
  const platform = fakePlatform(tempRoot());
  const user = await open(platform);
  await user.type(screen.getByLabelText("Название или ID ролика"), "A");
  await user.type(screen.getByLabelText("CTR, %"), "101");
  await user.click(screen.getByText("Сохранить замер"));
  expect(screen.getByRole("alert").textContent).toContain("CTR");
  expect(screen.queryByRole("table")).toBeNull();
  platform.settings.set("pilots.v1.short.24h", "broken");
  await user.click(screen.getByText("Shorts"));
  expect(screen.getByRole("alert").textContent).toContain("Хранилище");
  expect(platform.settings.get("pilots.v1.short.24h")).toBe("broken");
});

it("keeps the draft and reports a rejected write", async () => {
  const platform = fakePlatform(tempRoot());
  const user = await open(platform);
  platform.settings.set = () => {};
  await user.type(screen.getByLabelText("Название или ID ролика"), "A");
  await user.type(screen.getByLabelText("Показы"), "15");
  await user.click(screen.getByText("Сохранить замер"));
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(screen.getByDisplayValue("15")).toBeTruthy();
  expect(screen.queryByRole("table")).toBeNull();
});
