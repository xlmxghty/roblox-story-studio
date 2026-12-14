import type { AnalysisLocation } from "../analysis/types";
import { basename, join, type FileSystem } from "../fs";
import { sha256Hex } from "../hash";
import { assertValidImage, classifyAspectRatio, readImageDimensions, type BackgroundAspectRatio } from "../images";
import type { ProjectRepository } from "../repository";
import { AppError, type ImageMime, type PickedFile, type VideoFormat } from "../types";
import type {
  BackgroundAsset,
  BackgroundImageGenerator,
  BackgroundManifest,
  BackgroundSource,
  BackgroundStatus,
  LocationBackgroundEntry,
} from "./types";

export function createDefaultBackgroundManifest(nowIso = new Date().toISOString()): BackgroundManifest {
  return {
    version: 1,
    locations: {},
    updatedAt: nowIso,
  };
}

/**
 * Computes the display status of a location's background relative to the project's video format.
 * Switching the project format (`16:9` ↔ `9:16`) never deletes images; instead it surfaces
 * `"format_mismatch"` so the user can keep or replace the background deliberately.
 */
export function inspectBackgroundStatus(
  entry: LocationBackgroundEntry | undefined,
  projectFormat: VideoFormat,
  fileExists: boolean,
): BackgroundStatus {
  if (!entry?.active || !fileExists) return "missing";
  if (entry.active.aspectRatio !== projectFormat) return "format_mismatch";
  return "ready";
}

export const NANO_BANANA_MODEL_ID = "gemini-nano-banana-3";
export const NANO_BANANA_MODEL_LABEL = "Nano Banana 3";
export const NANO_BANANA_PROVIDER = `google-ai-studio:${NANO_BANANA_MODEL_ID}`;
export const AI_STUDIO_FALLBACK_URL = "https://aistudio.google.com/";

/** Builds the Google AI Studio URL for Nano Banana 3, falling back to the AI Studio home URL if modelId is empty. */
export function buildAiStudioUrl(modelId: string = NANO_BANANA_MODEL_ID): string {
  const trimmed = modelId.trim();
  if (!trimmed) return AI_STUDIO_FALLBACK_URL;
  return `https://aistudio.google.com/prompts/new_chat?model=${encodeURIComponent(trimmed)}`;
}

/** Recommended target dimensions for background generation by video format. */
export function targetDimensionsForFormat(format: VideoFormat): { width: number; height: number } {
  return format === "9:16" ? { width: 768, height: 1344 } : { width: 1344, height: 768 };
}

/**
 * Builds an English prompt tailored for Nano Banana 3:
 * - stylized high-quality Roblox 3D environment with cinematic lighting and rich scenery;
 * - open composition suitable for compositing story characters on top later;
 * - explicit 16:9 or 9:16 framing matching the project's video format;
 * - strict prohibition of people, Roblox avatars, NPCs, silhouettes, crowds, faces, hands,
 *   human shadows/reflections, photos of people, text, logos, and watermarks.
 */
export function buildBackgroundPrompt(
  location: Pick<AnalysisLocation, "name" | "description">,
  format: VideoFormat,
): string {
  const name = location.name.trim() || "Game Scene";
  const desc = location.description.trim();
  const formatLine =
    format === "9:16"
      ? "Aspect ratio: 9:16 vertical portrait framing for short-form video."
      : "Aspect ratio: 16:9 horizontal widescreen framing for YouTube video.";

  const locationLines = desc
    ? `Location: ${name}.\nScene details: ${desc}.`
    : `Location: ${name}.`;

  return [
    "Create a high-quality stylized 3D Roblox-style game environment background.",
    locationLines,
    formatLine,
    "Style & lighting: polished stylized 3D game art inspired by modern Roblox worlds, cinematic lighting, rich atmospheric depth, crisp architecture and props, vivid color harmony.",
    "Composition: clean, open midground and foreground floor/space designed as a backdrop so characters can be placed on top later in video editing; eye-level camera angle.",
    "STRICTLY FORBIDDEN (empty environment ONLY): NO people, NO humans, NO Roblox avatars, NO NPCs, NO humanoid figures, NO silhouettes, NO crowds, NO faces, NO hands, NO human shadows, NO reflections of people in glass/mirrors/water, NO portraits or photographs of people, NO text, NO readable signs, NO logos, NO UI elements, NO watermarks.",
  ].join("\n\n");
}

export interface InspectedBackgroundCandidate {
  file: PickedFile;
  mime: ImageMime;
  width: number;
  height: number;
  aspectRatio: BackgroundAspectRatio;
  formatMatches: boolean;
}

/** Validates a pasted, dropped, or picked image (PNG/JPEG/WebP) and checks its aspect ratio before import. */
export function inspectCandidateImage(
  file: PickedFile,
  projectFormat: VideoFormat,
): InspectedBackgroundCandidate {
  const sniffed = assertValidImage(file.name, file.bytes);
  const dims = readImageDimensions(file.bytes);
  const width = dims?.width ?? 0;
  const height = dims?.height ?? 0;
  const aspectRatio = classifyAspectRatio(width, height);
  return {
    file,
    mime: sniffed.mime,
    width,
    height,
    aspectRatio,
    formatMatches: aspectRatio === projectFormat,
  };
}

function safeLocationSlug(locationId: string): string {
  const cleaned = locationId.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 48) : "loc";
}

function makeAssetId(nowIso: string, sha: string): string {
  const ts = Date.parse(nowIso);
  const stamp = Number.isFinite(ts) ? ts.toString(36) : Date.now().toString(36);
  return `bg_${stamp}_${sha.slice(0, 8)}`;
}

/**
 * Validates and saves a background image for one location into `<project>/backgrounds/`
 * and updates `<project>/backgrounds/manifest.json` atomically.
 * Previous active versions are preserved in `history[]`; all other locations remain untouched.
 */
export async function saveLocationBackground(opts: {
  dir: string;
  manifest: BackgroundManifest;
  location: Pick<AnalysisLocation, "id" | "name">;
  file: PickedFile;
  source?: BackgroundSource;
  prompt?: string;
  provider?: string;
  repo: ProjectRepository;
  now?: () => string;
}): Promise<{ manifest: BackgroundManifest; asset: BackgroundAsset }> {
  const sniffed = assertValidImage(opts.file.name, opts.file.bytes);
  const sha = await sha256Hex(opts.file.bytes);
  const dims = readImageDimensions(opts.file.bytes);
  const width = dims?.width ?? 0;
  const height = dims?.height ?? 0;
  const aspectRatio = classifyAspectRatio(width, height);
  const ts = (opts.now ?? (() => new Date().toISOString()))();
  const relFile = `backgrounds/${safeLocationSlug(opts.location.id)}-${sha.slice(0, 8)}.${sniffed.ext}`;

  const asset: BackgroundAsset = {
    id: makeAssetId(ts, sha),
    file: relFile,
    mime: sniffed.mime,
    bytes: opts.file.bytes.length,
    sha256: sha,
    width,
    height,
    aspectRatio,
    source: opts.source ?? "upload",
    originalName: basename(opts.file.name),
    prompt: opts.prompt,
    provider: opts.provider,
    createdAt: ts,
  };

  const prevEntry = opts.manifest.locations[opts.location.id];
  const prevHistory = prevEntry?.history ?? [];

  // Move previous active image into history (avoid duplicating identical sha256 entries).
  let nextHistory = prevHistory.filter((item) => item.sha256 !== asset.sha256);
  if (prevEntry?.active && prevEntry.active.sha256 !== asset.sha256) {
    nextHistory = [prevEntry.active, ...nextHistory];
  }

  const nextEntry: LocationBackgroundEntry = {
    locationId: opts.location.id,
    locationName: opts.location.name,
    active: asset,
    history: nextHistory,
  };

  const nextManifest: BackgroundManifest = {
    version: 1,
    locations: {
      ...opts.manifest.locations,
      [opts.location.id]: nextEntry,
    },
    updatedAt: ts,
  };

  await opts.repo.saveBackgroundImage(opts.dir, relFile, opts.file.bytes, nextManifest);
  return { manifest: nextManifest, asset };
}

/**
 * Restores a previously saved version from `history[]` as the active background for a location.
 * The current active background (if any) is moved back into `history[]`.
 */
export async function restoreLocationBackgroundVersion(opts: {
  dir: string;
  manifest: BackgroundManifest;
  locationId: string;
  assetId: string;
  repo: ProjectRepository;
  fs: FileSystem;
  now?: () => string;
}): Promise<BackgroundManifest> {
  const entry = opts.manifest.locations[opts.locationId];
  if (!entry) {
    throw new AppError("project_not_found", `No background entry for location ${opts.locationId}`);
  }
  const target = entry.history.find((h) => h.id === opts.assetId);
  if (!target) {
    throw new AppError("project_not_found", `Background version ${opts.assetId} not found`);
  }
  if (!(await opts.fs.exists(join(opts.dir, target.file)))) {
    throw new AppError("project_not_found", `Background file missing on disk: ${target.file}`);
  }

  const ts = (opts.now ?? (() => new Date().toISOString()))();
  let nextHistory = entry.history.filter((h) => h.id !== target.id);
  if (entry.active && entry.active.id !== target.id) {
    nextHistory = [entry.active, ...nextHistory];
  }

  const nextManifest: BackgroundManifest = {
    version: 1,
    locations: {
      ...opts.manifest.locations,
      [opts.locationId]: {
        ...entry,
        active: target,
        history: nextHistory,
      },
    },
    updatedAt: ts,
  };

  await opts.repo.saveBackgroundManifest(opts.dir, nextManifest);
  return nextManifest;
}

/**
 * Clears the active background for one location while preserving the previous file in `history[]`
 * so nothing is destroyed silently on disk. All other locations remain untouched.
 */
export async function removeLocationBackground(opts: {
  dir: string;
  manifest: BackgroundManifest;
  locationId: string;
  repo: ProjectRepository;
  now?: () => string;
}): Promise<BackgroundManifest> {
  const entry = opts.manifest.locations[opts.locationId];
  if (!entry || !entry.active) return opts.manifest;

  const ts = (opts.now ?? (() => new Date().toISOString()))();
  const nextHistory = [
    entry.active,
    ...entry.history.filter((h) => h.id !== entry.active!.id && h.sha256 !== entry.active!.sha256),
  ];

  const nextManifest: BackgroundManifest = {
    version: 1,
    locations: {
      ...opts.manifest.locations,
      [opts.locationId]: {
        ...entry,
        active: null,
        history: nextHistory,
      },
    },
    updatedAt: ts,
  };

  await opts.repo.saveBackgroundManifest(opts.dir, nextManifest);
  return nextManifest;
}

/**
 * Runs a pluggable free AI `BackgroundImageGenerator` and stores the generated image in
 * `backgrounds/` + `backgrounds/manifest.json` using the exact same versioned storage pipeline.
 */
export async function generateLocationBackground(opts: {
  dir: string;
  manifest: BackgroundManifest;
  location: Pick<AnalysisLocation, "id" | "name" | "description">;
  format: VideoFormat;
  generator: BackgroundImageGenerator;
  prompt?: string;
  repo: ProjectRepository;
  signal?: AbortSignal;
  now?: () => string;
}): Promise<{ manifest: BackgroundManifest; asset: BackgroundAsset }> {
  const prompt = opts.prompt?.trim() || buildBackgroundPrompt(opts.location, opts.format);
  const { width, height } = targetDimensionsForFormat(opts.format);
  const generated = await opts.generator.generate({
    locationId: opts.location.id,
    locationName: opts.location.name,
    locationDescription: opts.location.description,
    prompt,
    format: opts.format,
    width,
    height,
    signal: opts.signal,
  });

  return saveLocationBackground({
    dir: opts.dir,
    manifest: opts.manifest,
    location: opts.location,
    file: {
      name: generated.fileName ?? `${opts.location.id}.png`,
      bytes: generated.bytes,
    },
    source: "ai",
    prompt: generated.prompt,
    provider: generated.provider,
    repo: opts.repo,
    now: opts.now,
  });
}
