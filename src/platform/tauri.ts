import { open } from "@tauri-apps/plugin-dialog";
import {
  copyFile,
  exists,
  mkdir,
  readDir,
  readFile,
  rename,
  writeFile,
} from "@tauri-apps/plugin-fs";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { documentDir } from "@tauri-apps/api/path";
import { invoke } from "@tauri-apps/api/core";
import { GeminiError, type GeminiErrorCode, type GeminiTransport } from "../core/analysis/gemini";
import { TtsError, type TtsTransport } from "../core/audio/types";
import { basename, join, type DirEntry, type FileSystem } from "../core/fs";
import type { PickedFile } from "../core/types";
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
      });
      return new Uint8Array(raw);
    } catch (e) {
      const o = (typeof e === "object" && e !== null ? e : {}) as { code?: string; message?: string; status?: number };
      const code = CODES.includes(o.code as GeminiErrorCode) ? (o.code as GeminiErrorCode) : "unknown";
      throw new TtsError(code, o.message ?? String(e), o.status);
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
    revealInFinder: (path) => revealItemInDir(path),
    secrets: tauriSecrets,
    settings: tauriSettings,
    gemini: tauriGemini,
    tts: tauriTts,
  };
}
