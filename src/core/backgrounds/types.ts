import type { BackgroundAspectRatio } from "../images";
import type { ImageMime, VideoFormat } from "../types";

export type BackgroundSource = "upload" | "ai";

export interface BackgroundAsset {
  /** Stable identifier for this saved background version (used when restoring from history). */
  id: string;
  /** Relative path inside the project folder, e.g. `backgrounds/loc_1-a1b2c3d4.png`. */
  file: string;
  mime: ImageMime;
  bytes: number;
  sha256: string;
  width: number;
  height: number;
  aspectRatio: BackgroundAspectRatio;
  source: BackgroundSource;
  originalName?: string;
  /** Optional prompt used if `source === "ai"`. */
  prompt?: string;
  /** Optional provider/model id used if `source === "ai"`. */
  provider?: string;
  createdAt: string;
}

export interface LocationBackgroundEntry {
  locationId: string;
  locationName: string;
  /** Active background image for this location, or `null` when none is assigned. */
  active: BackgroundAsset | null;
  /** Previous versions kept on disk so the user can inspect and restore them at any time. */
  history: BackgroundAsset[];
}

export interface BackgroundManifest {
  version: 1;
  locations: Record<string, LocationBackgroundEntry>;
  updatedAt: string;
}

export type BackgroundStatus = "ready" | "missing" | "format_mismatch";

/**
 * Extensible contract for future free local or external AI background image generators.
 * Kept strictly decoupled from storage and UI so providers can be plugged in later
 * without changing `backgrounds/manifest.json` or `BackgroundsTab`.
 */
export interface BackgroundGenerationRequest {
  locationId: string;
  locationName: string;
  locationDescription: string;
  prompt: string;
  format: VideoFormat;
  width: number;
  height: number;
  signal?: AbortSignal;
}

export interface BackgroundGenerationResult {
  bytes: Uint8Array;
  provider: string;
  prompt: string;
  fileName?: string;
}

export interface BackgroundImageGenerator {
  readonly id: string;
  readonly label: string;
  isAvailable(): Promise<boolean>;
  generate(req: BackgroundGenerationRequest): Promise<BackgroundGenerationResult>;
}
