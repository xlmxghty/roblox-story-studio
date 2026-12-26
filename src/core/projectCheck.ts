import { inspectMovie, movieInputs } from "./video/movieStamp";
import { buildScenes } from "./analysis/scenes";
import { inspectLineAudioStatus } from "./audio/cache";
import { createDefaultAudioManifest } from "./audio/engine";
import { inspectBackgroundStatus } from "./backgrounds/engine";
import { join, readText, type FileSystem } from "./fs";
import { CHARACTER_POSE_KEYS, resolveCharacterPoseKey, type CharacterPoseKey } from "./poses";
import { slugify, type ProjectRepository } from "./repository";
import type { ProjectData } from "./types";
import { fields, readBook } from "./youtube";

export function defaultMoviePath(dir: string, data: ProjectData) {
  return join(dir, "renders", `${slugify(data.name)}_${data.format.replace(":", "x")}.mp4`);
}

// Read only on request. A saved MP4 is evidence of a file, never proof of freshness.
export async function checkProject(repo: ProjectRepository, fs: FileSystem, dir: string, data: ProjectData) {
  const [analysis, backgrounds, audio, queue] = await Promise.all([
    repo.loadAnalysis(dir), repo.loadBackgroundManifest(dir), repo.loadAudioManifest(dir), repo.loadAudioQueue(dir),
  ]);
  const exists = (relative: string) => fs.exists(join(dir, relative));
  const scenes = analysis ? buildScenes(analysis) : [];
  const locations = new Set(scenes.map(s => s.locationId));
  const missing: string[] = [];
  const mismatch: string[] = [];
  for (const id of locations) {
    const entry = backgrounds?.locations[id];
    const name = analysis?.locations.find(l => l.id === id)?.name || id;
    const status = inspectBackgroundStatus(entry, data.format, !!entry?.active && await exists(entry.active.file));
    if (status === "missing") missing.push(name);
    if (status === "format_mismatch") mismatch.push(name);
  }

  const manifest = audio ?? createDefaultAudioManifest();
  const lines = analysis?.lines.filter(l => l.included) ?? [];
  const speakers = new Set(lines.map(l => l.speakerId));
  const actors = analysis?.characters.filter(c => speakers.has(c.id) && c.kind !== "narrator") ?? [];
  const unlinked: string[] = [];
  const broken: string[] = [];
  for (const actor of actors) {
    const avatar = data.characters.find(c => c.id === actor.imageCharacterId);
    if (!avatar) {
      unlinked.push(actor.name);
      continue;
    }
    const hasBaseImage = Boolean((avatar.cutout && await exists(avatar.cutout.file)) || await exists(avatar.image.file));
    if (hasBaseImage) continue;

    // Base cutout + original image are both missing on disk!
    // An incomplete pose pack MUST NOT mask a missing base PNG unless EVERY beat where this actor appears
    // (speaking lines, silent pauses after lines, and listener beats in shared scenes) resolves to an
    // existing pose file on disk without needing fallback to the missing base PNG!
    const existingPoses = new Set<CharacterPoseKey>();
    for (const k of CHARACTER_POSE_KEYS) {
      const pf = avatar.posePack?.poses[k];
      if (pf && await exists(pf.file)) existingPoses.add(k);
    }
    if (existingPoses.size === 0) {
      broken.push(actor.name);
      continue;
    }

    const isPoseReady = (k: CharacterPoseKey) => existingPoses.has(k);
    const lineById = new Map((analysis?.lines ?? []).map(l => [l.id, l]));
    let needsMissingBaseFallback = false;

    for (let si = 0; si < scenes.length && !needsMissingBaseFallback; si++) {
      const sc = scenes[si]!;
      const sceneLines = sc.lineIds.map(id => lineById.get(id)).filter((l): l is NonNullable<typeof l> => Boolean(l && l.included));
      const actorInScene = sceneLines.some(l => l.speakerId === actor.id);
      if (!actorInScene) continue;

      for (let li = 0; li < sceneLines.length; li++) {
        const ln = sceneLines[li]!;
        const isSpeaking = ln.speakerId === actor.id;
        if (!resolveCharacterPoseKey(avatar, { isSpeaking, emotion: isSpeaking ? ln.emotion : null, isPoseReady })) {
          needsMissingBaseFallback = true;
          break;
        }
        const isVeryLastLine = si === scenes.length - 1 && li === sceneLines.length - 1;
        if (!isVeryLastLine) {
          // Silent pause beat after line resolves with isSpeaking = false (requires neutral or fixedPose)
          if (!resolveCharacterPoseKey(avatar, { isSpeaking: false, emotion: null, isPoseReady })) {
            needsMissingBaseFallback = true;
            break;
          }
        }
      }
    }

    if (needsMissingBaseFallback) {
      broken.push(actor.name);
    }
  }
  const voices = new Set<string>();
  let ready = 0, stale = 0, unknown = 0;
  if (analysis) {
    for (const line of lines) {
      if (!analysis.characters.some(c => c.id === line.speakerId)) { unknown++; continue; }
      const { status } = await inspectLineAudioStatus({ line, language: analysis.language, manifest, fileExists: exists });
      if (status === "ready") ready++;
      if (status === "stale") stale++;
      if (status === "no_voice") voices.add(analysis.characters.find(c => c.id === line.speakerId)!.name);
    }
  }
  let metadata = 0;
  const path = join(dir, "script/youtube.json");
  if (await fs.exists(path)) {
    try {
      const draft = readBook(await readText(fs, path))[data.format];
      metadata = fields.filter(k => draft[k].trim()).length;
    } catch { metadata = -1; }
  }
  const exportInfo = await inspectMovie(fs, dir, defaultMoviePath(dir, data), await movieInputs(data, analysis, audio, backgrounds));
  return {
    scenes: scenes.length, outdated: !!analysis && analysis.basedOnScriptSha256 !== data.script.textSha256,
    locations: locations.size, missing, mismatch, unlinked, broken, actors: actors.length,
    voices: [...voices], unknown, ready, stale, total: lines.length, metadata,
    interrupted: queue?.status === "running" || queue?.status === "paused",
    movie: exportInfo.state !== "missing", exportInfo,
  };
}
