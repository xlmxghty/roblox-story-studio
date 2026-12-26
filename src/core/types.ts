export type Lang = "ru" | "en";
export type VideoFormat = "16:9" | "9:16";
export type ContentMode = "standard" | "shorts_trailer" | "long_20m" | "long_40m";
export type ScriptSource = "paste" | "txt" | "docx" | "generated";
export type ImageMime = "image/png" | "image/jpeg" | "image/webp";
export type ProjectStatus = "draft" | "analyzed";

import type { AnalysisSummary } from "./analysis/types";
import type { CharacterPosePack } from "./poses";

export const SCHEMA_VERSION = 1;

/** One immutable original image file. Never modified after import. */
export interface CharacterImage {
  /** Path relative to the project folder. */
  file: string;
  mime: ImageMime;
  bytes: number;
  sha256: string;
  originalName: string;
  addedAt: string;
}

export interface Character {
  id: string;
  name: string;
  image: CharacterImage;
  /** Earlier originals kept on disk after "replace image". */
  previousImages: CharacterImage[];
  /** Optional manually imported transparent PNG. */
  cutout?: CharacterImage | null;
  /** Optional imported transparent PNG pose pack for automatic emotion switching. */
  posePack?: CharacterPosePack | null;
}

export interface ScriptMeta {
  source: ScriptSource;
  originalName?: string;
  /** Copy of the imported file, relative to the project folder. */
  originalFile?: string;
  textSha256: string;
  charCount: number;
  updatedAt: string;
}

/** Visual only. Scenes are derived, so anchor to their first included line, never their index. */
export interface SceneReaction {
  firstLineId: string;
  characterId: string; // AnalysisCharacter.id, including listeners
  mark: "!" | "?";
}

export interface ProjectData {
  closeFraming?: boolean;
  scenePushIns?: { firstLineId: string; characterId: string }[];
  sceneReactions?: SceneReaction[];
  schemaVersion: number;
  id: string;
  name: string;
  language: Lang;
  format: VideoFormat;
  /** Optional V4 content mode (`standard` when omitted on existing projects). */
  contentMode?: ContentMode;
  status: ProjectStatus;
  createdAt: string;
  updatedAt: string;
  script: ScriptMeta;
  characters: Character[];
  /** Present once the story has been analysed. The analysis itself is in script/analysis.json. */
  analysis?: AnalysisSummary;
}

export interface LoadedProject {
  dir: string;
  data: ProjectData;
  scriptText: string;
  /** True if project.json was damaged and restored from the backup copy. */
  recovered: boolean;
}

export interface ProjectSummary {
  dir: string;
  id: string;
  name: string;
  language: Lang;
  format: VideoFormat;
  contentMode?: ContentMode;
  status: ProjectStatus;
  updatedAt: string;
  characterCount: number;
  thumbnail?: string;
  recovered: boolean;
}

export interface PickedFile {
  name: string;
  bytes: Uint8Array;
}

export interface PickedPoseFolder {
  folderName: string;
  files: PickedFile[];
}

export class AppError extends Error {
  constructor(
    public code:
      | "unsupported_image"
      | "empty_file"
      | "file_too_large"
      | "docx_failed"
      | "text_decode_failed"
      | "project_corrupt"
      | "project_newer_version"
      | "project_not_found",
    message: string,
    public detail?: string,
  ) {
    super(message);
    this.name = "AppError";
  }
}
