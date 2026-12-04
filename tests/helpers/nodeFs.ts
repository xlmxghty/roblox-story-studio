import { promises as fsp } from "node:fs";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DirEntry, FileSystem } from "../../src/core/fs";
import type { PickedFile } from "../../src/core/types";

export const nodeFs: FileSystem = {
  async readBytes(p) {
    return new Uint8Array(await fsp.readFile(p));
  },
  async writeBytes(p, b) {
    await fsp.writeFile(p, b);
  },
  async exists(p) {
    try {
      await fsp.access(p);
      return true;
    } catch {
      return false;
    }
  },
  async mkdirp(p) {
    await fsp.mkdir(p, { recursive: true });
  },
  rename: (a, b) => fsp.rename(a, b),
  copy: (a, b) => fsp.copyFile(a, b),
  async list(p): Promise<DirEntry[]> {
    const items = await fsp.readdir(p, { withFileTypes: true });
    return items.map((i) => ({ name: i.name, isDirectory: i.isDirectory() }));
  },
};

export function tempRoot(): string {
  return path.join(mkdtempSync(path.join(tmpdir(), "rss-test-")), "Projects");
}

export function fixture(name: string): PickedFile {
  return { name, bytes: new Uint8Array(readFileSync(path.join(__dirname, "..", "fixtures", name))) };
}
