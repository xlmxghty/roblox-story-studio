/** Minimal file-system abstraction. The app uses the Tauri implementation,
 *  tests use a real temp directory implementation. */
export interface DirEntry {
  name: string;
  isDirectory: boolean;
}

export interface FileSystem {
  readBytes(path: string): Promise<Uint8Array>;
  writeBytes(path: string, bytes: Uint8Array): Promise<void>;
  exists(path: string): Promise<boolean>;
  mkdirp(path: string): Promise<void>;
  /** Must replace the destination if it exists. */
  rename(from: string, to: string): Promise<void>;
  copy(from: string, to: string): Promise<void>;
  list(path: string): Promise<DirEntry[]>;
}

export function join(...parts: string[]): string {
  const joined = parts
    .filter((p) => p.length > 0)
    .join("/")
    .replace(/\/{2,}/g, "/");
  return joined;
}

export function basename(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i >= 0 ? path.slice(i + 1) : path;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

export async function readText(fs: FileSystem, path: string): Promise<string> {
  return decoder.decode(await fs.readBytes(path));
}

export async function writeText(fs: FileSystem, path: string, text: string): Promise<void> {
  await fs.writeBytes(path, encoder.encode(text));
}

/** Crash-safe write: temp file, then rename over the target. */
export async function writeBytesAtomic(fs: FileSystem, path: string, bytes: Uint8Array): Promise<void> {
  const tmp = `${path}.tmp`;
  await fs.writeBytes(tmp, bytes);
  await fs.rename(tmp, path);
}
