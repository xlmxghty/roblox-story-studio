// @vitest-environment jsdom
import { promises as fsp } from "node:fs";
import path from "node:path";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { App } from "../src/app/App";
import { AppProvider } from "../src/app/context";
import { GeminiError } from "../src/core/analysis/gemini";
import type { Analysis } from "../src/core/analysis/types";
import { ProjectRepository } from "../src/core/repository";
import { fakePlatform, type FakePlatform } from "./helpers/platform";
import { fixture, nodeFs, tempRoot } from "./helpers/nodeFs";

async function seed(p: FakePlatform, text: string, language: "en" | "ru" = "en") {
  const repo = new ProjectRepository(nodeFs, p.projectsRoot);
  return repo.create({ name: "Story", language, format: "16:9", scriptText: text, scriptSource: "paste", characters: [{ name: "Alex", file: fixture("hero.png") }] });
}

function mount(p: FakePlatform, lang: "en" | "ru" = "en") {
  return render(
    <AppProvider platform={p} initialLang={lang}>
      <App />
    </AppProvider>,
  );
}

async function openAnalysis(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Story" }));
  await user.click(await screen.findByRole("tab", { name: "Analysis" }));
}

async function readAnalysis(dir: string): Promise<Analysis> {
  return JSON.parse(await fsp.readFile(path.join(dir, "script/analysis.json"), "utf8"));
}

describe("UI: story analysis", () => {
  it("local analysis of format A, manual fix of a speaker, persistence after reopening", async () => {
    const p = fakePlatform(tempRoot());
    const proj = await seed(p, "[Location: School]\nAlex: Hi!\nMia: Hello!\n[Location: Park]\nAlex: Nice day.\n[Location: School]\nMia: Bye!");
    const user = userEvent.setup();
    const view = mount(p);
    await openAnalysis(user);
    expect(await screen.findByText("No analysis yet. Choose how to analyze the story.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Analyze with Gemini" }) as HTMLButtonElement).disabled).toBe(true);

    await user.click(screen.getByRole("button", { name: "Analyze locally" }));
    await screen.findByText(/Method: rules, format A/);
    expect(screen.getAllByTestId("line")).toHaveLength(4);
    expect(screen.getByText(/3 scenes/)).toBeTruthy();
    expect(screen.getByText("background reused")).toBeTruthy();
    // Alex's uploaded image was matched by name
    expect((screen.getByLabelText("Characters: Alex") as HTMLSelectElement).value).toBe(proj.data.characters[0]!.id);

    // change the speaker of the 2nd line (Mia -> Alex) and edit its text
    const lines = screen.getAllByTestId("line");
    await user.selectOptions(within(lines[1]!).getByLabelText("— choose speaker —"), "Alex");
    const ta = within(lines[1]!).getByLabelText("Lines");
    await user.clear(ta);
    await user.type(ta, "Hello there!");
    await waitFor(async () => {
      const a = await readAnalysis(proj.dir);
      const l = a.lines.find((x) => x.text === "Hello there!")!;
      expect(a.characters.find((c) => c.id === l.speakerId)!.name).toBe("Alex");
    });
    await waitFor(() => expect(screen.getAllByRole("status").some((s) => s.textContent === "Saved")).toBe(true));
    view.unmount();

    // "restart"
    const p2 = fakePlatform(p.projectsRoot);
    mount(p2);
    await openAnalysis(user);
    await screen.findByText(/Method: rules, format A/);
    expect((within(screen.getAllByTestId("line")[1]!).getByLabelText("Lines") as HTMLTextAreaElement).value).toBe("Hello there!");
    // project list shows the new status
  });

  it("literary text without AI: unclear speakers are flagged, filter and 'mark as checked' work", async () => {
    const p = fakePlatform(tempRoot());
    const proj = await seed(p, 'Alex walked in.\n"Hi," he said.\n"Look!" Alex said.');
    const user = userEvent.setup();
    mount(p);
    await openAnalysis(user);
    await user.click(await screen.findByRole("button", { name: "Analyze locally" }));
    await screen.findByText(/literary text \(local\)/);
    expect(screen.getAllByText(/Only a pronoun/)).toHaveLength(1);
    await user.click(screen.getByRole("radio", { name: /Needs review \(1\)/ }));
    expect(screen.getAllByTestId("line")).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Mark as checked" }));
    await waitFor(async () => expect((await readAnalysis(proj.dir)).lines.every((l) => !l.needsReview)).toBe(true));
  });

  it("Gemini: runs with a saved key, then a failed re-run keeps the existing analysis", async () => {
    const p = fakePlatform(tempRoot());
    const proj = await seed(p, 'Alex: Hi!\nMia: Hello!');
    p.secretStore.set("gemini_api_key", "test-key");
    p.settingStore.set("geminiModel", "my-model");
    p.geminiAnswers.push(
      JSON.stringify({ characters: [{ name: "Alex", aliases: [] }, { name: "Mia", aliases: [] }], locations: [{ name: "Hall", description: "a hall" }], lines: [
        { kind: "dialogue", speaker: "Alex", text: "Hi!", emotion: "happy", intonation: "", action: "", location: "Hall", transition: "cut", confidence: 0.9 },
        { kind: "dialogue", speaker: "Mia", text: "Hello!", emotion: "neutral", intonation: "", action: "", location: "Hall", transition: "cut", confidence: 0.9 },
      ] }),
      new GeminiError("quota", "slow down", 429),
    );
    const user = userEvent.setup();
    mount(p);
    await openAnalysis(user);
    await user.click(await screen.findByRole("button", { name: "Analyze with Gemini" }));
    await screen.findByText("Method: Gemini (my-model)");
    expect(p.geminiCalls[0]!.model).toBe("my-model");
    expect((await readAnalysis(proj.dir)).method).toBe("gemini");

    await user.click(screen.getByRole("button", { name: "Analyze with Gemini" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "OK" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Gemini limit reached");
    expect(alert.textContent).toContain("were not changed");
    expect(screen.getByText("Method: Gemini (my-model)")).toBeTruthy();
    expect((await readAnalysis(proj.dir)).lines).toHaveLength(2);
  });

  it("stale banner appears after the script text changes", async () => {
    const p = fakePlatform(tempRoot());
    await seed(p, "Alex: Hi!\nMia: Hello!");
    const user = userEvent.setup();
    mount(p);
    await openAnalysis(user);
    await user.click(await screen.findByRole("button", { name: "Analyze locally" }));
    await screen.findByText(/Method: rules/);
    await user.click(screen.getByRole("tab", { name: "Script" }));
    await user.type(await screen.findByLabelText("Story text"), " More.");
    await user.click(screen.getByRole("tab", { name: "Analysis" }));
    await screen.findByText(/story text changed after this analysis/);
  });

  it("Russian interface shows Russian analysis UI", async () => {
    const p = fakePlatform(tempRoot());
    await seed(p, "Алекс: Привет!\nМия: Привет!", "ru");
    const user = userEvent.setup();
    mount(p, "ru");
    await user.click(await screen.findByRole("button", { name: "Story" }));
    await user.click(await screen.findByRole("tab", { name: "Анализ" }));
    await user.click(await screen.findByRole("button", { name: "Анализ локально" }));
    await screen.findByText(/Метод: правила, формат A/);
    expect(screen.getAllByTestId("line")).toHaveLength(2);
  });
});

describe("UI: Gemini settings", () => {
  it("saves and removes the key through the keychain interface; the key is never shown back", async () => {
    const p = fakePlatform(tempRoot());
    const user = userEvent.setup();
    mount(p);
    await user.click(await screen.findByRole("button", { name: "Settings" }));
    expect(await screen.findByText("No key saved.")).toBeTruthy();
    await user.type(screen.getByLabelText("API key"), "  secret-123  ");
    await user.click(screen.getByRole("button", { name: "Save key" }));
    await screen.findByText("A key is saved in the macOS Keychain.");
    expect(p.secretStore.get("gemini_api_key")).toBe("secret-123");
    expect(document.body.textContent).not.toContain("secret-123");
    expect((screen.getByLabelText("API key") as HTMLInputElement).value).toBe("");
    await user.click(screen.getByRole("button", { name: "Remove key" }));
    await screen.findByText("No key saved.");
    expect(p.secretStore.size).toBe(0);
  });

  it("connection test reports success and failure", async () => {
    const p = fakePlatform(tempRoot());
    p.secretStore.set("gemini_api_key", "k");
    p.geminiAnswers.push('{"ok": true}', new GeminiError("auth", "bad key", 403));
    const user = userEvent.setup();
    mount(p);
    await user.click(await screen.findByRole("button", { name: "Settings" }));
    await user.click(await screen.findByRole("button", { name: "Test connection" }));
    await screen.findByText("Connection works.");
    await user.click(screen.getByRole("button", { name: "Test connection" }));
    await screen.findByText(/Gemini rejected the API key/);
  });
});
