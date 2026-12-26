import type { FileSystem } from "../core/fs";
import type { GeminiTransport } from "../core/analysis/gemini";
import type { PiperTransport, TtsTransport } from "../core/audio/types";
import type { PickedFile, PickedPoseFolder } from "../core/types";
import type { VideoExportTransport } from "../core/video/types";

export type PickKind = "script" | "images";
export type SecretName = "gemini_api_key" | `gemini_api_key_${string}`;

/** Secrets live in the macOS Keychain. The web view can store, delete, check, or mask one but never read it back. */
export interface Secrets {
  has(name: SecretName): Promise<boolean>;
  set(name: SecretName, value: string): Promise<void>;
  remove(name: SecretName): Promise<void>;
  /** Optional masked preview (e.g. `AIza…x9fQ`); never exposes the full secret. */
  mask?(name: SecretName): Promise<string | null>;
}

/** Non-secret app settings (e.g. the Gemini model name). */
export interface AppSettings {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

/** Everything the UI needs from the host. Tauri in the app, fakes in tests. */
export interface Platform {
  siwc?: import("./text").Siwc;
  fs: FileSystem;
  projectsRoot: string;
  /** Open a native file dialog and return the files' contents. Empty array = cancelled. */
  pickFiles(kind: PickKind, multiple: boolean): Promise<PickedFile[]>;
  /** Open a native directory picker and read recognized character pose PNGs from that folder. Null = cancelled. */
  pickPoseFolder?(): Promise<PickedPoseFolder | null>;
  /** Open a native save-file dialog for MP4 export. Returns chosen absolute path or null if cancelled. */
  pickSaveVideoPath?(defaultPath: string): Promise<string | null>;
  revealInFinder(path: string): Promise<void>;
  /** Open an allowed external HTTPS URL (e.g. Google AI Studio) in the user's default system browser. */
  openExternalUrl?(url: string, browser?: "Microsoft Edge"): Promise<void>;
  /** Copy plain text (e.g. a generated background prompt) to the system clipboard. */
  copyText?(text: string): Promise<void>;
  autosaveMs: number;
  secrets: Secrets;
  settings: AppSettings;
  gemini: GeminiTransport;
  tts: TtsTransport;
  /** Optional local Piper transport (wired to Rust backend in Stage P2). */
  piper?: PiperTransport;
  /** Optional local FFmpeg MP4 export transport (wired to Rust backend in Stage V3). */
  videoExport?: VideoExportTransport;
  /** Optional custom sleep function (used in tests to avoid real-time waits). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}
