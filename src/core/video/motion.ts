import { buildScenes } from "../analysis/scenes";
import type { Analysis } from "../analysis/types";
import type { ProjectData } from "../types";
import type { VideoTimeline } from "./types";

export const STEP_MS = 40;

export interface PushIn {
  ids: Set<string>;
  steps: number;
  sourceSteps: number;
  offsetSteps: number;
}

/** Resolve the source scene even if a trailer omits its opening line. */
export function pushInsByLine(project: ProjectData, analysis: Analysis | null) {
  const result = new Map<string, Set<string>>();
  if (!analysis || !Array.isArray(project.scenePushIns) || !project.scenePushIns.length) return result;
  for (const scene of buildScenes(analysis)) {
    const ids = new Set(project.scenePushIns.filter(p => p?.firstLineId === scene.lineIds[0]).map(p => p.characterId));
    if (ids.size) for (const id of scene.lineIds) result.set(id, ids);
  }
  return result;
}

// At most ten 40 ms PNGs. Reserve a final frame at normal size, even on short lines.
export function openingMotion(ids: Set<string> | undefined, line: VideoTimeline["lines"][number] | null) {
  if (!ids?.size || !line) return undefined;
  const source = line.sourceOpening;
  if (source === null) return undefined;
  const duration = source?.durationMs ?? line.audioDurationMs;
  const offset = source?.offsetMs ?? 0;
  if (!Number.isFinite(duration) || !Number.isFinite(offset) || offset < 0) return undefined;
  const sourceSteps = Math.min(10, Math.floor(duration / STEP_MS) - 1);
  const offsetSteps = offset / STEP_MS;
  const steps = Math.min(Math.ceil(sourceSteps - offsetSteps), Math.floor(line.audioDurationMs / STEP_MS) - 1);
  return steps > 0 ? { ids, steps, sourceSteps, offsetSteps } : undefined;
}

/** Preview and export sample the same easing curve, even for a partial opening. */
export function motionScale(motion: PushIn, step: number) {
  return step >= motion.steps ? 1 : pushInScale(motion.offsetSteps + step, motion.sourceSteps);
}

export function pushInScale(step: number, steps: number) {
  const remaining = 1 - Math.min(1, Math.max(0, step / steps));
  return 1 - 0.12 * remaining ** 2;
}

export const LISTENER_SCALE = 0.93;
type Line = VideoTimeline["lines"][number];
type Scene = VideoTimeline["scenes"][number];

export function beatMotion(scene: Scene | null, line: Line | null, ids?: Set<string>) {
  if (!scene || !line) return undefined;
  const index = scene.lines.findIndex(l => l.lineIndex === line.lineIndex);
  const opening = index === 0 ? openingMotion(ids, line) : undefined;
  const previous = line.sourcePreviousSpeaker !== undefined
    ? line.sourcePreviousSpeaker : scene.lines[index - 1]?.speakerId;
  const cast = scene.characterIds;
  const incoming = line.speakerId && cast.includes(line.speakerId) ? line.speakerId : null;
  const outgoing = previous && cast.includes(previous) ? previous : null;
  // The timeline clamps very short WAVs to 100 ms. Avoid subdividing those holds.
  const ease = cast.length > 1 && incoming !== outgoing && line.audioDurationMs > 100
    ? Math.min(4, Math.floor(line.audioDurationMs / STEP_MS) - 1) : 0;
  const steps = Math.max(opening?.steps ?? 0, ease);
  return steps ? { steps, opening, incoming, outgoing, ease } : undefined;
}

// Slot boxes are the settled state. Ease both speakers about their fixed floor marks.
export function beatScale(m: ReturnType<typeof beatMotion>, id: string, step?: number) {
  if (!m || step === undefined) return 1;
  if (m.opening?.ids.has(id)) return motionScale(m.opening, step);
  if (!m.ease || step >= m.ease) return 1;
  const t = step / m.ease;
  const remaining = (1 - LISTENER_SCALE) * (1 - t * t * (3 - 2 * t));
  return id === m.incoming ? 1 - remaining : id === m.outgoing ? 1 + remaining / LISTENER_SCALE : 1;
}
