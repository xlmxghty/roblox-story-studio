import { GeminiError, type GeminiTransport } from "../../src/core/analysis/gemini";
import {
  PiperError,
  TtsError,
  type PiperDownloadStatus,
  type PiperInstalledModel,
  type PiperSynthesisRequest,
  type PiperTransport,
  type TtsRequest,
  type TtsTransport,
} from "../../src/core/audio/types";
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
  piperInstalled: boolean;
  piperModels: Map<string, PiperInstalledModel>;
  piperCalls: PiperSynthesisRequest[];
  piperAnswers: (Uint8Array | Error)[];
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
  const piperModels = new Map<string, PiperInstalledModel>();
  const piperCalls: PiperSynthesisRequest[] = [];
  const piperAnswers: (Uint8Array | Error)[] = [];
  let piperDownloadCancelled = false;
  let piperDlStatus: PiperDownloadStatus = { state: "idle", downloadedBytes: 0 };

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
    piperInstalled: false,
    piperModels,
    piperCalls,
    piperAnswers,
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
    piper: {
      async checkStatus() {
        return p.piperInstalled
          ? { installed: true, binaryPath: "/mock/piper/bin/piper", version: "piper-macos-arm64-v1" }
          : { installed: false, reason: "Piper binary is not installed" };
      },
      async installEngine() {
        p.piperInstalled = true;
        return { installed: true, binaryPath: "/mock/piper/bin/piper", version: "piper-macos-arm64-v1" };
      },
      async uninstallEngine(confirmed: boolean) {
        if (!confirmed) throw new PiperError("unknown", "Engine uninstall requires explicit user confirmation");
        p.piperInstalled = false;
      },
      async listInstalledModels() {
        return [...piperModels.values()];
      },
      async downloadModel(modelId, onProgress) {
        if (piperModels.has(modelId)) return piperModels.get(modelId)!;
        piperDownloadCancelled = false;
        piperDlStatus = { state: "downloading", modelId, downloadedBytes: 0, totalBytes: 63_201_294, file: "onnx" };
        onProgress?.({ modelId, downloadedBytes: 31_600_000, totalBytes: 63_201_294, file: "onnx" });
        if (piperDownloadCancelled) {
          piperDlStatus = { state: "cancelled", modelId, downloadedBytes: 0 };
          throw new PiperError("unknown", "Download cancelled");
        }
        const m: PiperInstalledModel = {
          modelId,
          onnxPath: `/mock/piper/models/${modelId}/${modelId}.onnx`,
          configPath: `/mock/piper/models/${modelId}/${modelId}.onnx.json`,
          modelCardPath: `/mock/piper/models/${modelId}/MODEL_CARD`,
          bytes: 63_201_294,
        };
        piperModels.set(modelId, m);
        piperDlStatus = { state: "idle", downloadedBytes: 0 };
        return m;
      },
      async getDownloadStatus() {
        return piperDlStatus;
      },
      async cancelDownload() {
        piperDownloadCancelled = true;
        piperDlStatus = { ...piperDlStatus, state: "cancelled" };
      },
      async deleteModel(modelId) {
        piperModels.delete(modelId);
      },
      async synthesize(req) {
        piperCalls.push(req);
        if (!p.piperInstalled) throw new PiperError("not_installed", "Piper binary is not installed");
        if (!piperModels.has(req.modelId)) throw new PiperError("model_missing", `Model ${req.modelId} is not installed`);
        const a = piperAnswers.shift();
        if (a === undefined) throw new PiperError("unknown", "no scripted Piper answer");
        if (a instanceof Error) throw a;
        return a;
      },
    } satisfies PiperTransport,
  };
  return p;
}
