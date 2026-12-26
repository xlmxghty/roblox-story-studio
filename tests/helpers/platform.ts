import { GeminiError, type GeminiTransport } from "../../src/core/analysis/gemini";
import { maskApiKey } from "../../src/core/audio/geminiProjects";
import { PIPER_VOICES_REVISION } from "../../src/core/audio/piperCatalog";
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
import type { PickedFile, PickedPoseFolder } from "../../src/core/types";
import {
  VideoExportError,
  type FfmpegStatus,
  type VideoExportPlan,
  type VideoExportResult,
  type VideoExportTransport,
} from "../../src/core/video/types";
import type { PickKind, Platform, SecretName } from "../../src/platform/types";
import { nodeFs } from "./nodeFs";

export interface FakePlatform extends Platform {
  queue: PickedFile[][];
  poseFolderQueue: (PickedPoseFolder | null)[];
  secretStore: Map<string, string>;
  settingStore: Map<string, string>;
  geminiCalls: { model: string; prompt: string }[];
  /** Set what the fake Gemini answers: a JSON string, or an Error to throw. */
  geminiAnswers: (string | Error)[];
  ttsCalls: TtsRequest[];
  ttsAnswers: (Uint8Array | Error)[];
  piperInstalled: boolean;
  piperVersion: string;
  piperModels: Map<string, PiperInstalledModel>;
  piperCalls: PiperSynthesisRequest[];
  piperAnswers: (Uint8Array | Error)[];
  openedUrls: string[];
  openUrlErrors: Error[];
  copiedTexts: string[];
  saveVideoPathQueue: (string | null)[];
  ffmpegStatus: FfmpegStatus;
  videoExportCalls: VideoExportPlan[];
  videoExportAnswers: (VideoExportResult | Error)[];
  videoExportCancelledIds: string[];
  videoExportCleanedIds: string[];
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
      const keyName = req.secretName ?? "gemini_api_key";
      if (!secretStore.has(keyName)) throw new TtsError("no_key", "No Gemini API key saved", undefined, undefined, "project_auth");
      const a = ttsAnswers.shift();
      if (a === undefined) throw new TtsError("unknown", "no scripted TTS answer");
      if (a instanceof Error) throw a;
      return a;
    },
    async checkKey(secretName, model) {
      const keyName = secretName ?? "gemini_api_key";
      if (!secretStore.has(keyName)) throw new TtsError("no_key", "No Gemini API key saved", undefined, undefined, "project_auth");
      return `models/${model ?? "gemini-3.8-flash-tts"}`;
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
    poseFolderQueue: [],
    secretStore,
    settingStore,
    geminiCalls,
    geminiAnswers,
    ttsCalls,
    ttsAnswers,
    piperInstalled: false,
    piperVersion: "1.9.0",
    piperModels,
    piperCalls,
    piperAnswers,
    openedUrls: [],
    openUrlErrors: [],
    copiedTexts: [],
    saveVideoPathQueue: [],
    ffmpegStatus: {
      available: true,
      path: "/opt/homebrew/bin/ffmpeg",
      version: "ffmpeg version 9.0.2",
      source: "homebrew",
    },
    videoExportCalls: [],
    videoExportAnswers: [],
    videoExportCancelledIds: [],
    videoExportCleanedIds: [],
    async pickFiles(_k: PickKind) {
      return p.queue.shift() ?? [];
    },
    async pickPoseFolder() {
      return p.poseFolderQueue.shift() ?? null;
    },
    async pickSaveVideoPath(defaultPath: string) {
      if (p.saveVideoPathQueue.length > 0) {
        return p.saveVideoPathQueue.shift() ?? null;
      }
      return defaultPath;
    },
    async revealInFinder() {},
    async openExternalUrl(url: string) {
      p.openedUrls.push(url);
      const err = p.openUrlErrors.shift();
      if (err) throw err;
    },
    async copyText(text: string) {
      p.copiedTexts.push(text);
    },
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
      async mask(n: SecretName) {
        const v = secretStore.get(n);
        return v ? maskApiKey(v) : null;
      },
    },
    async sleep(_ms, signal) {
      if (signal?.aborted) throw new Error("cancelled");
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
          ? { installed: true, binaryPath: "/mock/piper/bin/piper", version: p.piperVersion }
          : { installed: false, reason: "Piper binary is not installed" };
      },
      async installEngine() {
        p.piperInstalled = true;
        return { installed: true, binaryPath: "/mock/piper/bin/piper", version: p.piperVersion };
      },
      async uninstallEngine(confirmed: boolean) {
        if (!confirmed) throw new PiperError("unknown", "Engine uninstall requires explicit user confirmation");
        p.piperInstalled = false;
      },
      async listInstalledModels() {
        return [...piperModels.values()];
      },
      async downloadModel(modelId, onProgress) {
        const existing = piperModels.get(modelId);
        if (existing && !existing.updateAvailable) return existing;
        piperDownloadCancelled = false;
        piperDlStatus = { state: "downloading", modelId, downloadedBytes: 0, totalBytes: 63_221_984, file: "onnx" };
        onProgress?.({ modelId, downloadedBytes: 31_610_992, totalBytes: 63_221_984, file: "onnx" });
        if (piperDownloadCancelled) {
          piperDlStatus = { state: "cancelled", modelId, downloadedBytes: 0 };
          throw new PiperError("unknown", "Download cancelled");
        }
        const m: PiperInstalledModel = {
          modelId,
          onnxPath: `/mock/piper/models/${modelId}/${modelId}.onnx`,
          configPath: `/mock/piper/models/${modelId}/${modelId}.onnx.json`,
          modelCardPath: `/mock/piper/models/${modelId}/MODEL_CARD`,
          bytes: 63_221_984,
          revision: PIPER_VOICES_REVISION,
          updateAvailable: false,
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
        const installed = piperModels.get(req.modelId);
        if (!installed) throw new PiperError("model_missing", `Model ${req.modelId} is not installed`);
        const reqMin = installed.revision === PIPER_VOICES_REVISION ? [1, 5] : [1, 0];
        const parts = p.piperVersion.replace(/^v/i, "").split(".").map(Number);
        const maj = parts[0];
        const min = parts[1];
        const versionOk =
          maj !== undefined &&
          min !== undefined &&
          !Number.isNaN(maj) &&
          !Number.isNaN(min) &&
          (maj > reqMin[0]! || (maj === reqMin[0]! && min >= reqMin[1]!));
        if (!versionOk) {
          throw new PiperError(
            "process_failed",
            `Model '${req.modelId}' requires Piper ${reqMin[0]}.${reqMin[1]}.0 or newer (installed: ${p.piperVersion || "unknown"})`,
          );
        }
        const a = piperAnswers.shift();
        if (a === undefined) throw new PiperError("unknown", "no scripted Piper answer");
        if (a instanceof Error) throw a;
        return a;
      },
    } satisfies PiperTransport,
    videoExport: {
      async checkFfmpeg() {
        return p.ffmpegStatus;
      },
      async pathExists(path: string) {
        return nodeFs.exists(path);
      },
      async renderMp4(plan, onProgress) {
        p.videoExportCalls.push(plan);
        onProgress?.({ jobId: plan.jobId, stage: "mixing_audio", percent: 40 });
        onProgress?.({ jobId: plan.jobId, stage: "encoding", percent: 75 });
        const ans = p.videoExportAnswers.shift();
        if (ans instanceof Error) throw ans;
        if (ans) {
          onProgress?.({ jobId: plan.jobId, stage: "finalizing", percent: 100 });
          return ans;
        }
        // Default mock writes a valid placeholder MP4 file on disk so tests can inspect output.
        const outBytes = new Uint8Array(2048);
        outBytes.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32], 0);
        await nodeFs.writeBytes(plan.outputPath, outBytes);
        onProgress?.({ jobId: plan.jobId, stage: "finalizing", percent: 100 });
        return {
          outputPath: plan.outputPath,
          bytes: outBytes.byteLength,
          durationSec: plan.totalDurationMs / 1000,
          width: plan.width,
          height: plan.height,
        };
      },
      async cancelExport(jobId: string) {
        p.videoExportCancelledIds.push(jobId);
      },
      async cleanupTempJob(_projectDir: string, jobId: string) {
        p.videoExportCleanedIds.push(jobId);
      },
    } satisfies VideoExportTransport,
  };
  return p;
}

export { VideoExportError };
