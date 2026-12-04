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
import { basename, join, type DirEntry, type FileSystem } from "../core/fs";
import type { PickedFile } from "../core/types";
import type { PickKind, Platform } from "./types";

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
  };
}
