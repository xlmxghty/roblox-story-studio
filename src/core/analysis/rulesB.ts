import type { Lang } from "../types";
import { AnalysisBuilder } from "./builder";
import { nameKey, paragraphs } from "./text";
import { parseMarker } from "./rulesA";
import type { ReviewReason } from "./types";

const PRONOUNS = new Set(["he", "she", "they", "it", "i", "we", "you", "он", "она", "они", "оно", "я", "мы"]);
const SPEECH_VERB_EN = new Set(["said", "asked", "replied", "answered", "shouted", "whispered", "cried", "exclaimed", "added", "laughed", "muttered", "called", "yelled"]);
const SPEECH_STEMS_RU = ["сказал", "спросил", "ответил", "крикнул", "прошептал", "воскликнул", "добавил", "проговорил", "пробормотал", "заметил", "буркнул", "произн", "усмехнул", "улыбнул"];
const STOP_CAPS = new Set(["the", "a", "an", "he", "she", "it", "they", "i", "we", "you", "then", "and", "but", "when", "as", "in", "on", "at", "after", "before", "and", "он", "она", "они", "я", "мы", "но", "и", "когда", "потом", "тогда", "это", "в", "на"]);

function isSpeechVerb(w: string): boolean {
  const k = w.toLowerCase();
  if (SPEECH_VERB_EN.has(k)) return true;
  return SPEECH_STEMS_RU.some((s) => k.startsWith(s) && k.length - s.length <= 3);
}

type Res = { kind: "name"; name: string } | { kind: "pronoun" } | { kind: "none" };
const NONE: Res = { kind: "none" };

function words(s: string): string[] {
  return s.split(/[^\p{L}\p{N}'’]+/u).filter(Boolean);
}

function stripPossessive(w: string): string {
  return w.replace(/['’]s$/i, "");
}

/** Who does a short remark such as "he said." / "said Alex," / "Alex smiled." point at? Exact names only. */
function resolveRemark(remark: string, names: Map<string, string>): Res {
  const ws = words(remark);
  const first = ws[0];
  if (!first) return NONE;
  const n0 = names.get(nameKey(stripPossessive(first)));
  if (n0) return { kind: "name", name: n0 };
  if (PRONOUNS.has(first.toLowerCase())) return { kind: "pronoun" };
  if (isSpeechVerb(first) && ws[1]) {
    const n1 = names.get(nameKey(stripPossessive(ws[1])));
    if (n1) return { kind: "name", name: n1 };
    if (PRONOUNS.has(ws[1].toLowerCase())) return { kind: "pronoun" };
  }
  return NONE;
}

function collectNames(text: string, known: string[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const k of known) names.set(nameKey(k), k.trim());
  const counts = new Map<string, { n: number; form: string }>();
  for (const w of words(text)) {
    if (!/^[\p{Lu}][\p{Ll}]{1,}$/u.test(stripPossessive(w))) continue;
    const base = stripPossessive(w);
    if (STOP_CAPS.has(base.toLowerCase())) continue;
    const e = counts.get(nameKey(base)) ?? { n: 0, form: base };
    e.n++;
    counts.set(nameKey(base), e);
  }
  for (const [k, e] of counts) if (e.n >= 2 && !names.has(k)) names.set(k, e.form);
  return names;
}

interface Piece {
  speaker: string | null;
  reason: ReviewReason | null;
  text: string;
}

const QUOTE = /(«[^»]+»|“[^”]+”|„[^“”]+[“”]|"[^"]+")/g;
const IS_QUOTE = /^(?:«[^»]+»|“[^”]+”|„[^“”]+[“”]|"[^"]+")$/;
const LEAD = /^\s*([^.!?…]{1,90}[.!?…]*)/;

function bySpeech(res: Res | undefined): Res | undefined {
  return res && res.kind !== "none" ? res : undefined;
}

function pick(...rs: (Res | undefined)[]): Res {
  const named = rs.find((r) => r?.kind === "name");
  if (named) return named;
  return rs.find((r) => r?.kind === "pronoun") ?? NONE;
}

function parseQuoted(par: string, names: Map<string, string>): { speech: Piece[]; narration: string[] } {
  const parts = par.split(QUOTE).filter((p) => p !== "");
  const segs = parts.map((p) => (IS_QUOTE.test(p) ? { q: true, text: p.slice(1, -1).trim() } : { q: false, text: p }));
  const after = new Map<number, Res>();
  const before = new Map<number, Res>();
  const consumedLead = new Set<number>();
  const consumedTail = new Set<number>();
  segs.forEach((s, i) => {
    if (s.q) return;
    const lead = LEAD.exec(s.text);
    if (lead && segs[i - 1]?.q) {
      const r = resolveRemark(lead[1]!, names);
      if (r.kind !== "none") {
        after.set(i, r);
        consumedLead.add(i);
      }
    }
    const clause = /([^.!?…]{1,60})[:,—–-]\s*$/.exec(s.text);
    if (clause && segs[i + 1]?.q) {
      const r = resolveRemark(clause[1]!, names);
      if (r.kind !== "none") {
        before.set(i, r);
        consumedTail.add(i);
      }
    }
  });
  const speech: Piece[] = [];
  const narration: string[] = [];
  segs.forEach((s, i) => {
    if (s.q) {
      const prevT = segs[i - 1] && !segs[i - 1]!.q ? i - 1 : -1;
      const nextT = segs[i + 1] && !segs[i + 1]!.q ? i + 1 : -1;
      const inherit = prevT >= 0 && segs[i - 2]?.q && /[,—–-]\s*$/.test(segs[prevT]!.text) ? after.get(prevT) : undefined;
      const r = pick(bySpeech(nextT >= 0 ? after.get(nextT) : undefined), bySpeech(prevT >= 0 ? before.get(prevT) : undefined), bySpeech(inherit));
      speech.push({ speaker: r.kind === "name" ? r.name : null, reason: r.kind === "name" ? null : r.kind === "pronoun" ? "pronoun" : "unknown_speaker", text: s.text });
      return;
    }
    let t = s.text;
    if (consumedLead.has(i)) {
      const lead = LEAD.exec(t);
      if (lead) t = t.slice(lead[0].length);
    }
    if (consumedTail.has(i)) t = t.replace(/[^.!?…]{1,60}[:,—–-]\s*$/, "");
    t = t.replace(/^[\s,.:;—–-]+|[\s,—–-]+$/g, "").trim();
    if (/\p{L}/u.test(t)) narration.push(t);
  });
  return { speech, narration };
}

function parseDash(par: string, names: Map<string, string>): Piece[] {
  const body = par.replace(/^[—–-]\s*/, "");
  const parts = body.split(/\s[—–]\s|\s-\s/).map((p) => p.trim()).filter(Boolean);
  const out: Piece[] = [];
  let cur: { text: string; res: Res } | null = null;
  let lastRemarkComma = false;
  let lastWasRemark = false;
  const flush = () => {
    if (!cur) return;
    out.push({
      speaker: cur.res.kind === "name" ? cur.res.name : null,
      reason: cur.res.kind === "name" ? null : cur.res.kind === "pronoun" ? "pronoun" : "unknown_speaker",
      text: cur.text.replace(/,\s*$/, "").trim(),
    });
    cur = null;
  };
  for (const part of parts) {
    if (!cur) {
      cur = { text: part, res: NONE };
      continue;
    }
    if (lastWasRemark && lastRemarkComma) {
      cur.text += ` ${part}`;
      lastWasRemark = false;
      continue;
    }
    const first = words(part)[0] ?? "";
    const res = resolveRemark(part, names);
    const remark = part.length <= 90 && (res.kind !== "none" || (first !== "" && first === first.toLowerCase() && /\p{Ll}/u.test(first)));
    if (remark) {
      if (cur.res.kind === "none") cur.res = res;
      lastWasRemark = true;
      lastRemarkComma = /,\s*$/.test(part);
    } else {
      flush();
      cur = { text: part, res: NONE };
      lastWasRemark = false;
    }
  }
  flush();
  return out;
}

/** Format B without AI: only direct speech with an explicit name next to it gets a speaker.
 *  Everything else (pronouns, no attribution) is left unassigned and flagged for manual review. */
export function buildFromFormatB(text: string, lang: Lang, knownNames: string[] = []): AnalysisBuilder {
  const b = new AnalysisBuilder(lang);
  const names = collectNames(text, knownNames);
  for (const par of paragraphs(text)) {
    const marker = parseMarker(par);
    if (marker) {
      b.setLocation(marker.name, marker.description, { explicitBreak: true });
      continue;
    }
    if (/^[—–]\s|^-\s/.test(par)) {
      for (const p of parseDash(par, names)) addSpeech(b, p);
      continue;
    }
    const { speech, narration } = parseQuoted(par, names);
    // Keep story order roughly: narration of a paragraph first, then its speech (quotes rarely precede their own narration beat).
    for (const n of narration) b.line({ kind: "narration", speakerId: b.narrator().id, text: n, origin: "rule", included: false });
    for (const p of speech) addSpeech(b, p);
  }
  return b;
}

function addSpeech(b: AnalysisBuilder, p: Piece): void {
  if (!/\p{L}|\p{N}/u.test(p.text)) return;
  const c = p.speaker ? b.character(p.speaker) : null;
  b.line({
    kind: "dialogue",
    speakerId: c?.id ?? null,
    text: p.text,
    origin: "rule",
    needsReview: !c,
    reviewReason: c ? null : (p.reason ?? "unknown_speaker"),
  });
}
