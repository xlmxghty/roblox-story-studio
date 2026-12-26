import { open, save } from "@tauri-apps/plugin-dialog";
import {
  copyFile,
  exists,
  mkdir,
  readDir,
  readFile,
  rename,
  writeFile,
} from "@tauri-apps/plugin-fs";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { documentDir } from "@tauri-apps/api/path";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { GeminiError, type GeminiErrorCode, type GeminiTransport } from "../core/analysis/gemini";
import {
  PiperError,
  TtsError,
  type PiperDownloadProgress,
  type PiperDownloadStatus,
  type PiperErrorCode,
  type PiperInstallStatus,
  type PiperInstalledModel,
  type PiperTransport,
  type TtsTransport,
} from "../core/audio/types";
import { basename, join, type DirEntry, type FileSystem } from "../core/fs";
import type { PickedFile, PickedPoseFolder } from "../core/types";
import {
  VideoExportError,
  type FfmpegStatus,
  type VideoExportErrorCode,
  type VideoExportPlan,
  type VideoExportProgress,
  type VideoExportResult,
  type VideoExportTransport,
} from "../core/video/types";
import type { AppSettings, PickKind, Platform, Secrets } from "./types";

export const tauriFs: FileSystem = {
  readBytes: (p) => readFile(p),
  writeBytes: (p, b) => writeFile(p, b),
  exists: (p) => exists(p),
  mkdirp: (p) => mkdir(p, { recursive: true }),
  rename: (a, b) => rename(a, b),
  copy: (a, b) => copyFile(a, b),
  async list(p): Promise<DirEntry[]> {
    const entries = await readDir(p);
    return entries.map((e) => ({ name: e.name, isDirectory: e.isDirectory }));
  },
};

const FILTERS: Record<PickKind, { name: string; extensions: string[] }[]> = {
  script: [{ name: "Text / Word", extensions: ["txt", "docx"] }],
  images: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp"] }],
};

const tauriSecrets: Secrets = {
  has: (name) => invoke<boolean>("secret_has", { name }),
  set: (name, value) => invoke<void>("secret_set", { name, value }),
  remove: (name) => invoke<void>("secret_delete", { name }),
  mask: (name) => invoke<string | null>("secret_mask", { name }),
};

const tauriSettings: AppSettings = {
  get(key) {
    try {
      return localStorage.getItem(`rss.${key}`);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`rss.${key}`, value);
    } catch {
      /* storage unavailable */
    }
  },
};

const CODES: GeminiErrorCode[] = ["no_key", "network", "auth", "quota", "bad_request", "blocked", "server", "empty", "unknown"];

/** The HTTP request is made in Rust, which reads the key from the Keychain itself. */
const tauriGemini: GeminiTransport = {
  async generate(req) {
    try {
      return await invoke<string>("gemini_generate", {
        model: req.model,
        system: req.system,
        prompt: req.prompt,
        schema: req.schema,
        temperature: req.temperature,
      });
    } catch (e) {
      const o = (typeof e === "object" && e !== null ? e : {}) as { code?: string; message?: string; status?: number };
      const code = CODES.includes(o.code as GeminiErrorCode) ? (o.code as GeminiErrorCode) : "unknown";
      throw new GeminiError(code, o.message ?? String(e), o.status);
    }
  },
};

const tauriTts: TtsTransport = {
  async synthesize(req) {
    try {
      const raw = await invoke<number[]>("gemini_tts", {
        model: req.model,
        text: req.text,
        voice: req.voice,
        style: req.style,
        sampleRate: req.sampleRate,
        secretName: req.secretName,
      });
      return new Uint8Array(raw);
    } catch (e) {
      const o = (typeof e === "object" && e !== null ? e : {}) as {
        code?: string;
        message?: string;
        status?: number;
        retryAfterSec?: number;
        errorScope?: string;
      };
      const code = CODES.includes(o.code as GeminiErrorCode) ? (o.code as GeminiErrorCode) : "unknown";
      throw new TtsError(code, o.message ?? String(e), o.status, o.retryAfterSec, o.errorScope as TtsError["errorScope"]);
    }
  },
  async checkKey(secretName, model) {
    try {
      return await invoke<string>("gemini_tts_check_key", { secretName, model });
    } catch (e) {
      const o = (typeof e === "object" && e !== null ? e : {}) as {
        code?: string;
        message?: string;
        status?: number;
        retryAfterSec?: number;
        errorScope?: string;
      };
      const code = CODES.includes(o.code as GeminiErrorCode) ? (o.code as GeminiErrorCode) : "unknown";
      throw new TtsError(code, o.message ?? String(e), o.status, o.retryAfterSec, o.errorScope as TtsError["errorScope"]);
    }
  },
};

const PIPER_CODES: PiperErrorCode[] = [
  "not_installed",
  "model_missing",
  "invalid_model",
  "process_failed",
  "timeout",
  "io",
  "network",
  "unknown",
];

function toPiperError(e: unknown): PiperError {
  const o = (typeof e === "object" && e !== null ? e : {}) as { code?: string; message?: string };
  const code = PIPER_CODES.includes(o.code as PiperErrorCode) ? (o.code as PiperErrorCode) : "unknown";
  return new PiperError(code, o.message ?? String(e));
}

const tauriPiper: PiperTransport = {
  async checkStatus() {
    try {
      return await invoke<PiperInstallStatus>("piper_status");
    } catch (e) {
      throw toPiperError(e);
    }
  },
  async installEngine() {
    try {
      return await invoke<PiperInstallStatus>("piper_install_engine");
    } catch (e) {
      throw toPiperError(e);
    }
  },
  async uninstallEngine(confirmed) {
    try {
      await invoke<void>("piper_uninstall_engine", { confirmed });
    } catch (e) {
      throw toPiperError(e);
    }
  },
  async listInstalledModels() {
    try {
      return await invoke<PiperInstalledModel[]>("piper_list_models");
    } catch (e) {
      throw toPiperError(e);
    }
  },
  async downloadModel(modelId, onProgress) {
    const unlisten = onProgress
      ? await listen<PiperDownloadProgress>("piper-download-progress", (ev) => {
          if (ev.payload.modelId === modelId) onProgress(ev.payload);
        })
      : null;
    try {
      return await invoke<PiperInstalledModel>("piper_download_model", { modelId });
    } catch (e) {
      throw toPiperError(e);
    } finally {
      unlisten?.();
    }
  },
  async getDownloadStatus() {
    try {
      return await invoke<PiperDownloadStatus>("piper_download_status");
    } catch (e) {
      throw toPiperError(e);
    }
  },
  async cancelDownload() {
    try {
      await invoke<void>("piper_cancel_download");
    } catch (e) {
      throw toPiperError(e);
    }
  },
  async deleteModel(modelId) {
    try {
      await invoke<void>("piper_delete_model", { modelId });
    } catch (e) {
      throw toPiperError(e);
    }
  },
  async synthesize(req) {
    try {
      const raw = await invoke<number[]>("piper_synthesize", {
        modelId: req.modelId,
        text: req.text,
        speed: req.speed,
      });
      return new Uint8Array(raw);
    } catch (e) {
      throw toPiperError(e);
    }
  },
};

const VIDEO_EXPORT_CODES: VideoExportErrorCode[] = [
  "ffmpeg_missing",
  "missing_files",
  "invalid_timeline",
  "ffmpeg_failed",
  "cancelled",
  "io",
  "unknown",
];

function toVideoExportError(e: unknown): VideoExportError {
  if (e instanceof VideoExportError) return e;
  const o = (typeof e === "object" && e !== null ? e : {}) as { code?: string; message?: string };
  const code = VIDEO_EXPORT_CODES.includes(o.code as VideoExportErrorCode)
    ? (o.code as VideoExportErrorCode)
    : "unknown";
  return new VideoExportError(code, o.message ?? String(e));
}

const tauriVideoExport: VideoExportTransport = {
  async checkFfmpeg() {
    try {
      return await invoke<FfmpegStatus>("video_check_ffmpeg");
    } catch (e) {
      return { available: false, reason: e instanceof Error ? e.message : String(e) };
    }
  },
  async pathExists(path: string) {
    try {
      return await invoke<boolean>("video_path_exists", { path });
    } catch {
      return false;
    }
  },
  async renderMp4(plan: VideoExportPlan, onProgress?: (p: VideoExportProgress) => void) {
    const unlisten = onProgress
      ? await listen<VideoExportProgress>("video-export-progress", (ev) => {
          if (ev.payload.jobId === plan.jobId) onProgress(ev.payload);
        })
      : null;
    try {
      return await invoke<VideoExportResult>("video_export_mp4", { plan });
    } catch (e) {
      throw toVideoExportError(e);
    } finally {
      unlisten?.();
    }
  },
  async cancelExport(jobId: string) {
    try {
      await invoke<void>("video_cancel_export", { jobId });
    } catch {
      /* ignore if job already finished */
    }
  },
  async cleanupTempJob(projectDir: string, jobId: string) {
    try {
      await invoke<void>("video_cleanup_export_job", { projectDir, jobId });
    } catch {
      /* ignore cleanup error */
    }
  },
};

export async function createTauriPlatform(): Promise<Platform> {
  const projectsRoot = join(await documentDir(), "Roblox Story Studio", "Projects");
  return {
    fs: tauriFs,
    projectsRoot,
    autosaveMs: 800,
    async pickFiles(kind, multiple): Promise<PickedFile[]> {
      const picked = await open({ multiple, directory: false, filters: FILTERS[kind] });
      if (picked === null) return [];
      const paths = Array.isArray(picked) ? picked : [picked];
      const files: PickedFile[] = [];
      for (const p of paths) files.push({ name: basename(p), bytes: await readFile(p) });
      return files;
    },
    async pickPoseFolder(): Promise<PickedPoseFolder | null> {
      const picked = await open({ multiple: false, directory: true });
      if (picked === null) return null;
      const dirPath = Array.isArray(picked) ? picked[0] : picked;
      if (!dirPath) return null;
      const raw = await invoke<{ folderName: string; files: { name: string; bytes: number[] }[] }>(
        "read_pose_folder",
        { dir: dirPath },
      );
      return {
        folderName: raw.folderName,
        files: raw.files.map((f) => ({ name: f.name, bytes: new Uint8Array(f.bytes) })),
      };
    },
    async pickSaveVideoPath(defaultPath: string): Promise<string | null> {
      const chosen = await save({
        defaultPath,
        filters: [{ name: "MP4 Video", extensions: ["mp4"] }],
      });
      if (!chosen) return null;
      return chosen.toLowerCase().endsWith(".mp4") ? chosen : `${chosen}.mp4`;
    },
    revealInFinder: (path) => revealItemInDir(path),
    async openExternalUrl(url: string, browser?: "Microsoft Edge"): Promise<void> {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" || parsed.hostname !== "aistudio.google.com") {
        throw new Error(`Disallowed external URL: ${url}`);
      }
      await openUrl(url, browser);
    },
    async copyText(text: string): Promise<void> {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(text);
          return;
        } catch {
          /* fall back to execCommand below */
        }
      }
      if (typeof document !== "undefined") {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "true");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        document.body.removeChild(ta);
        if (ok) return;
      }
      throw new Error("Clipboard write failed");
    },
    secrets: tauriSecrets,
    settings: tauriSettings,
    gemini: tauriGemini,
    siwc: {
      status: () => invoke("siwc_status"),
      signIn: (accountId, enableUsage) => invoke("siwc_sign_in", {accountId, enableUsage}),
      select: accountId => invoke("siwc_select_account", {accountId}),
      disconnect: accountId => invoke("siwc_disconnect", {accountId}),
      models: accountId => invoke("siwc_models", {accountId}),
      generate: request => invoke("siwc_generate", {...request}),
      usage: () => openUrl("https://chatgpt.com/settings/usage"),
    },
    tts: tauriTts,
    piper: tauriPiper,
    videoExport: tauriVideoExport,
  };
}
