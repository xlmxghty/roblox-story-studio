import { buildScenes } from "../analysis/scenes";
import type { Analysis } from "../analysis/types";
import type { ProjectData, SceneReaction } from "../types";

export type ReactionMarks = ReadonlyMap<string, SceneReaction["mark"]>;

/** Use source line IDs even when a Short starts in the middle of a scene. */
export function reactionsByLine(project: ProjectData, analysis: Analysis | null): Map<string, ReactionMarks> {
  const result = new Map<string, ReactionMarks>();
  if (!analysis || !Array.isArray(project.sceneReactions) || !project.sceneReactions.length) return result;
  const byStart = new Map<string, Map<string, SceneReaction["mark"]>>();
  for (const r of project.sceneReactions) {
    if (r?.mark !== "!" && r?.mark !== "?") continue;
    const marks = byStart.get(r.firstLineId) ?? new Map<string, SceneReaction["mark"]>();
    marks.set(r.characterId, r.mark);
    byStart.set(r.firstLineId, marks);
  }
  for (const scene of buildScenes(analysis)) {
    const marks = byStart.get(scene.lineIds[0]!);
    if (marks) for (const id of scene.lineIds) result.set(id, marks);
  }
  return result;
}
