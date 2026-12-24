import type { Lang } from "../types";
import { cleanName, nameKey } from "./text";
import {
  newId,
  type Analysis,
  type AnalysisCharacter,
  type AnalysisLine,
  type AnalysisLocation,
  type AnalysisMethod,
  type Origin,
} from "./types";

export class AnalysisBuilder {
  characters: AnalysisCharacter[] = [];
  locations: AnalysisLocation[] = [];
  lines: AnalysisLine[] = [];
  private currentLocation: AnalysisLocation | null = null;
  private pendingSceneBreak = false;

  constructor(private lang: Lang) {}

  character(rawName: string): AnalysisCharacter {
    const name = cleanName(rawName);
    const key = nameKey(name);
    const found = this.characters.find((c) => c.kind === "character" && (nameKey(c.name) === key || c.aliases.some((a) => nameKey(a) === key)));
    if (found) return found;
    const c: AnalysisCharacter = { id: newId("ch"), name, aliases: [], kind: "character", imageCharacterId: null };
    this.characters.push(c);
    return c;
  }

  narrator(): AnalysisCharacter {
    const found = this.characters.find((c) => c.kind === "narrator");
    if (found) return found;
    const c: AnalysisCharacter = {
      id: newId("ch"),
      name: this.lang === "ru" ? "Рассказчик" : "Narrator",
      aliases: [],
      kind: "narrator",
      imageCharacterId: null,
    };
    this.characters.push(c);
    return c;
  }

  location(rawName: string, description = ""): AnalysisLocation {
    const name = cleanName(rawName);
    const key = nameKey(name);
    let loc = this.locations.find((l) => nameKey(l.name) === key);
    if (!loc) {
      loc = { id: newId("loc"), name, description };
      this.locations.push(loc);
    } else if (description && !loc.description) {
      loc.description = description;
    }
    return loc;
  }

  setLocation(name: string, description = "", opts?: { explicitBreak?: boolean }): void {
    this.currentLocation = this.location(name, description);
    if (opts?.explicitBreak && this.lines.length > 0) {
      this.pendingSceneBreak = true;
    }
  }

  /** Location for the next line; creates a neutral default if none was set yet. */
  activeLocation(): AnalysisLocation {
    if (!this.currentLocation) {
      this.currentLocation = this.location(this.lang === "ru" ? "Локация 1" : "Location 1");
    }
    return this.currentLocation;
  }

  line(p: Partial<AnalysisLine> & { text: string; kind: AnalysisLine["kind"]; origin: Origin }): AnalysisLine {
    const breakFlag = p.sceneBreak ?? (this.pendingSceneBreak ? true : undefined);
    this.pendingSceneBreak = false;
    const line: AnalysisLine = {
      id: newId("ln"),
      speakerId: null,
      emotion: "neutral",
      intonation: "",
      action: "",
      locationId: this.activeLocation().id,
      transition: "cut",
      included: p.kind === "dialogue",
      needsReview: false,
      reviewReason: null,
      ...p,
      ...(breakFlag !== undefined ? { sceneBreak: breakFlag } : {}),
    };
    this.lines.push(line);
    return line;
  }

  build(meta: { method: AnalysisMethod; model?: string; scriptSha256: string; now: string }): Analysis {
    return {
      version: 1,
      method: meta.method,
      model: meta.model,
      language: this.lang,
      basedOnScriptSha256: meta.scriptSha256,
      createdAt: meta.now,
      updatedAt: meta.now,
      characters: this.characters,
      locations: this.locations,
      lines: this.lines,
    };
  }
}

/** Auto-fill the character ↔ uploaded image mapping where the names match exactly (case/ё-insensitive). */
export function matchImages(analysis: Analysis, project: { id: string; name: string }[]): void {
  const used = new Set<string>(analysis.characters.map((c) => c.imageCharacterId).filter((x): x is string => !!x));
  for (const c of analysis.characters) {
    if (c.kind !== "character" || c.imageCharacterId) continue;
    const key = nameKey(c.name);
    const hit = project.find((p) => !used.has(p.id) && nameKey(p.name) === key);
    if (hit) {
      c.imageCharacterId = hit.id;
      used.add(hit.id);
    }
  }
}

/** Flags speakers that occur once and are not known project characters: often a "Note:" style line, not a person. */
export function flagRareNames(analysis: Analysis, knownNames: string[]): void {
  const known = new Set(knownNames.map(nameKey));
  const counts = new Map<string, number>();
  for (const l of analysis.lines) if (l.kind === "dialogue" && l.speakerId) counts.set(l.speakerId, (counts.get(l.speakerId) ?? 0) + 1);
  const speakers = new Set([...counts.keys()]);
  if (speakers.size < 3) return; // with only two speakers a one-line character is normal
  for (const l of analysis.lines) {
    if (l.kind !== "dialogue" || !l.speakerId || l.needsReview) continue;
    const c = analysis.characters.find((x) => x.id === l.speakerId);
    if (c && counts.get(c.id) === 1 && !known.has(nameKey(c.name))) {
      l.needsReview = true;
      l.reviewReason = "rare_name";
    }
  }
}
