import type { Analysis } from "../analysis/types";
import { createDefaultAudioManifest } from "../audio/engine";
import type { AudioManifest } from "../audio/types";
import type { BackgroundManifest } from "../backgrounds/types";
import { basename, join, readText, writeBytesAtomic, type FileSystem } from "../fs";
import { sha256Hex } from "../hash";
import { posePackInputSnapshot } from "../poses";
import type { ProjectData } from "../types";

const stampFile = "renders/last-film.v1.json";

// Compare saved production inputs, not the MP4 bytes or transient preview controls.
export async function movieInputs(data: ProjectData, analysis: Analysis | null, audio: AudioManifest | null,
  bg: BackgroundManifest | null) {
  const lines = analysis?.lines.filter(l => l.included) ?? [];
  const speakers = new Set(lines.map(l => l.speakerId));
  const cast = analysis?.characters.filter(c => speakers.has(c.id)) ?? [];
  const images = new Set(cast.map(c => c.imageCharacterId));
  const sound = audio ?? createDefaultAudioManifest();
  return sha256Hex(JSON.stringify({
    closeFraming: data.closeFraming || undefined,
    script: data.script.textSha256, format: data.format, language: analysis?.language,
    lines: analysis?.lines.map(l => l.included ? l : { sceneBreak: l.sceneBreak }),
    cast, images: data.characters.filter(c => images.has(c.id)).map(c => {
      const poseSnap = posePackInputSnapshot(c.posePack);
      return poseSnap !== undefined
        ? [c.id, c.image.sha256, c.cutout?.sha256, poseSnap]
        : [c.id, c.image.sha256, c.cutout?.sha256];
    }),
    reactions: data.sceneReactions, motion: data.scenePushIns,
    locations: [...new Set(lines.map(l => l.locationId))].map(id => [id, bg?.locations[id]?.active?.sha256]),
    timing: sound.timing, model: sound.model, voices: cast.map(c => sound.characterVoices[c.id]),
    recordings: lines.map(l => sound.lines[l.id]),
  }));
}

export async function recordMovie(fs: FileSystem, dir: string, output: string, digest: string) {
  const file = basename(output);
  // Never persist an external filesystem path in a portable project.
  if (output !== join(dir, "renders", file) || !/\.mp4$/i.test(file)) return;
  await writeBytesAtomic(fs, join(dir, stampFile), new TextEncoder().encode(JSON.stringify({ file, digest })));
}

export async function inspectMovie(fs: FileSystem, dir: string, fallback: string, digest: string) {
  try {
    const saved = JSON.parse(await readText(fs, join(dir, stampFile)));
    if (typeof saved.file === "string" && /^[^/\\]+\.mp4$/i.test(saved.file) &&
        typeof saved.digest === "string" && /^[a-f0-9]{64}$/.test(saved.digest) &&
        await fs.exists(join(dir, "renders", saved.file))) {
      return { file: saved.file as string, state: saved.digest === digest ? "unchanged" : "changed" } as const;
    }
  } catch { /* Legacy or unreadable stamp. Never assume freshness. */ }
  return await fs.exists(fallback) ? { file: basename(fallback), state: "unknown" } as const :
    { file: "", state: "missing" } as const;
}

// A Factory angle can be recut under the same filename. Compare the actual ordered
// timeline, excluding volatile plan/clip IDs, along with the source project inputs.
export async function shortInputs(source: string, timeline: import("./types").VideoTimeline,
  subtitles: import("./types").SubtitlePosition, quality: import("./types").VideoExportQuality) {
  return sha256Hex(JSON.stringify({ source, scenes: timeline.scenes, subtitles, quality }));
}

export async function recordShort(fs: FileSystem, path: string, digest: string) {
  await writeBytesAtomic(fs, path + ".inputs-v1.json", new TextEncoder().encode(JSON.stringify({ digest })));
}

export async function inspectShort(fs: FileSystem, path: string, digest: string) {
  if (!await fs.exists(path)) return "missing";
  try {
    const saved = JSON.parse(await readText(fs, path + ".inputs-v1.json"));
    if (typeof saved.digest !== "string" || !/^[a-f0-9]{64}$/.test(saved.digest)) return "unknown";
    return saved.digest === digest ? "unchanged" : "changed";
  } catch { return "unknown"; }
}
