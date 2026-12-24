import type { Analysis } from "../analysis/types";
import { createDefaultAudioManifest } from "../audio/engine";
import type { AudioManifest } from "../audio/types";
import type { BackgroundManifest } from "../backgrounds/types";
import { basename, join, readText, writeBytesAtomic, type FileSystem } from "../fs";
import { sha256Hex } from "../hash";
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
    script: data.script.textSha256, format: data.format, language: analysis?.language,
    lines: analysis?.lines.map(l => l.included ? l : { sceneBreak: l.sceneBreak }),
    cast, images: data.characters.filter(c => images.has(c.id)).map(c => [c.id, c.image.sha256, c.cutout?.sha256]),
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
