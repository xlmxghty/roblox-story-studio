import type { Lang } from "../types";
import { buildFromFormatA, dialogueRatio } from "./rulesA";
import { buildFromFormatB } from "./rulesB";
import { flagRareNames, matchImages } from "./builder";
import type { Analysis } from "./types";

export type ScriptFormat = "A" | "B";

export function detectFormat(text: string, knownNames: string[] = []): { format: ScriptFormat; ratio: number } {
  const ratio = dialogueRatio(text, knownNames);
  return { format: ratio >= 0.6 ? "A" : "B", ratio };
}

export interface LocalOptions {
  text: string;
  language: Lang;
  format?: ScriptFormat;
  scriptSha256: string;
  projectCharacters: { id: string; name: string }[];
  now?: Date;
}

/** Local analysis, no network and no key. */
export function analyzeLocal(o: LocalOptions): Analysis {
  const known = o.projectCharacters.map((c) => c.name);
  const format = o.format ?? detectFormat(o.text, known).format;
  const builder = format === "A" ? buildFromFormatA(o.text, o.language, known) : buildFromFormatB(o.text, o.language, known);
  const analysis = builder.build({
    method: format === "A" ? "rules-a" : "rules-b",
    scriptSha256: o.scriptSha256,
    now: (o.now ?? new Date()).toISOString(),
  });
  if (format === "A") flagRareNames(analysis, known);
  matchImages(analysis, o.projectCharacters);
  return analysis;
}
