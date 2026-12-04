import type { FileSystem } from "../core/fs";
import type { PickedFile } from "../core/types";

export type PickKind = "script" | "images";

/** Everything the UI needs from the host. Tauri in the app, fakes in tests. */
export interface Platform {
  fs: FileSystem;
  projectsRoot: string;
  /** Open a native file dialog and return the files' contents. Empty array = cancelled. */
  pickFiles(kind: PickKind, multiple: boolean): Promise<PickedFile[]>;
  revealInFinder(path: string): Promise<void>;
  autosaveMs: number;
}
