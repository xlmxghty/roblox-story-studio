import type { Lang } from "../types";
import type { Emotion } from "./types";

export function nameKey(s: string): string {
  return s.normalize("NFC").toLowerCase().replace(/ё/g, "е").replace(/\s+/g, " ").trim();
}

export function cleanName(s: string): string {
  return s.normalize("NFC").replace(/\s+/g, " ").replace(/^[\s"'«»“”„]+|[\s"'«»“”„.,;:!?]+$/g, "").trim();
}

export function paragraphs(text: string): string[] {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

/** Lowercase, drop quotes/dashes/punctuation, collapse spaces — used to check that a line really occurs in the story. */
export function looseKey(s: string): string {
  return s
    .normalize("NFC")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const WORDS_PER_SECOND: Record<Lang, number> = { en: 2.7, ru: 2.3 };

/** Rough speaking time. A real value replaces it once audio exists (stage 5). */
export function estimateDurationSec(text: string, lang: Lang): number {
  const words = text.split(/\s+/).filter(Boolean).length;
  const sec = Math.max(1, words / WORDS_PER_SECOND[lang] + 0.35);
  return Math.round(sec * 10) / 10;
}

const EMOTION_WORDS: [Emotion, string[]][] = [
  ["happy", ["happy", "glad", "cheerful", "smiling", "радостно", "весело", "счастливо", "радуется", "улыбаясь"]],
  ["sad", ["sad", "upset", "crying", "грустно", "печально", "плачет", "расстроенно"]],
  ["angry", ["angry", "angrily", "mad", "furious", "зло", "сердито", "злится", "гневно", "в гневе"]],
  ["surprised", ["surprised", "shocked", "amazed", "удивлённо", "удивленно", "удивляется", "изумлённо"]],
  ["scared", ["scared", "afraid", "frightened", "испуганно", "страшно", "боится", "в страхе"]],
  ["excited", ["excited", "thrilled", "взволнованно", "восторженно", "радостно крича", "в восторге"]],
  ["thoughtful", ["thoughtful", "thinking", "pensive", "задумчиво", "размышляя"]],
  ["neutral", ["neutral", "calm", "calmly", "спокойно", "нейтрально"]],
];

/** Maps an explicit tag like "(angry)" / "(злится)" to an emotion. Unknown tags stay neutral and are kept as intonation text. */
export function emotionFromTag(tag: string): { emotion: Emotion; intonation: string } {
  const k = tag.toLowerCase().trim();
  for (const [emotion, words] of EMOTION_WORDS) {
    if (words.some((w) => k === w || k.startsWith(w))) return { emotion, intonation: k };
  }
  return { emotion: "neutral", intonation: k };
}
