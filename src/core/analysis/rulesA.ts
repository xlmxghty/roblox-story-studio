import type { Lang } from "../types";
import { AnalysisBuilder } from "./builder";
import { emotionFromTag, nameKey, paragraphs } from "./text";

export const MARKER_BRACKET = /^\s*[[(]\s*(?:location|scene|локация|сцена|место)\s*[:：]\s*(.+?)\s*[\])]\s*$/iu;
export const MARKER_PLAIN = /^\s*(?:location|scene|локация|сцена)\s*[:：]\s*(.+?)\s*$/iu;
const DIALOGUE = /^\s*([^:：\n]{1,40}?)\s*(?:[(（]([^)）]{1,40})[)）])?\s*[:：]\s*(\S.*)$/u;

export function parseMarker(line: string): { name: string; description: string } | null {
  const m = MARKER_BRACKET.exec(line) ?? MARKER_PLAIN.exec(line);
  if (!m) return null;
  const [name, ...rest] = m[1]!.split("|");
  return { name: name!.trim(), description: rest.join("|").trim() };
}

function nameLike(name: string, known: Set<string>): boolean {
  const words = name.trim().split(/\s+/);
  if (words.length < 1 || words.length > 3 || name.length > 30) return false;
  if (!/\p{L}/u.test(words[0]!)) return false;
  if (known.has(nameKey(name))) return true;
  return words.every((w) => /^[\p{L}\p{N}][\p{L}\p{N}'’.-]*$/u.test(w) && /^[\p{Lu}\p{N}]/u.test(w));
}

interface ParsedLine {
  kind: "dialogue" | "narration" | "marker";
  speaker?: string;
  tag?: string;
  text: string;
  marker?: { name: string; description: string };
}

function parseLines(text: string, extraKnown: string[]): ParsedLine[] {
  const rows = paragraphs(text);
  // Pass 1: names written with a capital letter. Pass 2 may then accept lowercase spellings of the same names.
  const known = new Set(extraKnown.map(nameKey));
  for (const r of rows) {
    if (parseMarker(r)) continue;
    const m = DIALOGUE.exec(r);
    if (m && nameLike(m[1]!, known)) known.add(nameKey(m[1]!));
  }
  return rows.map((r): ParsedLine => {
    const marker = parseMarker(r);
    if (marker) return { kind: "marker", text: r, marker };
    const m = DIALOGUE.exec(r);
    if (m && nameLike(m[1]!, known)) return { kind: "dialogue", speaker: m[1]!, tag: m[2], text: m[3]!.trim() };
    return { kind: "narration", text: r };
  });
}

/** Share of non-empty lines that look like "Name: text". */
export function dialogueRatio(text: string, extraKnown: string[] = []): number {
  const parsed = parseLines(text, extraKnown).filter((l) => l.kind !== "marker");
  if (parsed.length === 0) return 0;
  return parsed.filter((l) => l.kind === "dialogue").length / parsed.length;
}

/** Format A: explicit "Name: line". Fully local, deterministic, no AI. */
export function buildFromFormatA(text: string, lang: Lang, knownNames: string[] = []): AnalysisBuilder {
  const b = new AnalysisBuilder(lang);
  for (const p of parseLines(text, knownNames)) {
    if (p.kind === "marker") {
      b.setLocation(p.marker!.name, p.marker!.description, { explicitBreak: true });
    } else if (p.kind === "dialogue") {
      const c = b.character(p.speaker!);
      const tag = p.tag ? emotionFromTag(p.tag) : { emotion: "neutral" as const, intonation: "" };
      b.line({ kind: "dialogue", speakerId: c.id, text: p.text, emotion: tag.emotion, intonation: tag.intonation, origin: "rule" });
    } else {
      const n = b.narrator();
      b.line({ kind: "narration", speakerId: n.id, text: p.text, origin: "rule", included: false });
    }
  }
  return b;
}
