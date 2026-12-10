import { GeminiError, type GeminiTransport } from "../../src/core/analysis/gemini";
import { TtsError, type TtsRequest, type TtsTransport } from "../../src/core/audio/types";
import type { PickedFile } from "../../src/core/types";
import type { PickKind, Platform, SecretName } from "../../src/platform/types";
import { nodeFs } from "./nodeFs";

export interface FakePlatform extends Platform {
  queue: PickedFile[][];
  secretStore: Map<string, string>;
  settingStore: Map<string, string>;
  geminiCalls: { model: string; prompt: string }[];
  /** Set what the fake Gemini answers: a JSON string, or an Error to throw. */
  geminiAnswers: (string | Error)[];
  ttsCalls: TtsRequest[];
  ttsAnswers: (Uint8Array | Error)[];
}

export function fakePlatform(root: string): FakePlatform {
  const secretStore = new Map<string, string>();
  const settingStore = new Map<string, string>();
  const geminiCalls: { model: string; prompt: string }[] = [];
  const geminiAnswers: (string | Error)[] = [];
  const ttsCalls: TtsRequest[] = [];
  const ttsAnswers: (Uint8Array | Error)[] = [];
  const tts: TtsTransport = {
    async synthesize(req) {
      ttsCalls.push(req);
      if (!secretStore.has("gemini_api_key")) throw new TtsError("no_key", "No Gemini API key saved");
      const a = ttsAnswers.shift();
      if (a === undefined) throw new TtsError("unknown", "no scripted TTS answer");
      if (a instanceof Error) throw a;
      return a;
    },
  };
  const gemini: GeminiTransport = {
    async generate(req) {
      geminiCalls.push({ model: req.model, prompt: req.prompt });
      if (!secretStore.has("gemini_api_key")) throw new GeminiError("no_key", "No Gemini API key saved");
      const a = geminiAnswers.shift();
      if (a === undefined) throw new GeminiError("unknown", "no scripted answer");
      if (a instanceof Error) throw a;
      return a;
    },
  };
  const p: FakePlatform = {
    fs: nodeFs,
    projectsRoot: root,
    autosaveMs: 40,
    queue: [],
    secretStore,
    settingStore,
    geminiCalls,
    geminiAnswers,
    ttsCalls,
    ttsAnswers,
    async pickFiles(_k: PickKind) {
      return p.queue.shift() ?? [];
    },
    async revealInFinder() {},
    secrets: {
      async has(n: SecretName) {
        return secretStore.has(n);
      },
      async set(n: SecretName, v: string) {
        secretStore.set(n, v);
      },
      async remove(n: SecretName) {
        secretStore.delete(n);
      },
    },
    settings: {
      get: (k) => settingStore.get(k) ?? null,
      set: (k, v) => void settingStore.set(k, v),
    },
    gemini,
    tts,
  };
  return p;
}
