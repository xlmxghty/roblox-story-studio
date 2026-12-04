import { AppError, type ScriptSource } from "./types";

export const MAX_TEXT_BYTES = 5 * 1024 * 1024;

/** Decodes a .txt file: UTF-8 (with/without BOM), UTF-16 BOM, then Windows-1251
 *  (common for Russian text files saved by old editors). */
export function decodeTextFile(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return normalizeNewlines(new TextDecoder("utf-16le").decode(bytes.slice(2)));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return normalizeNewlines(new TextDecoder("utf-16be").decode(bytes.slice(2)));
  }
  const body = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.slice(3) : bytes;
  try {
    return normalizeNewlines(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    try {
      return normalizeNewlines(new TextDecoder("windows-1251", { fatal: true }).decode(body));
    } catch {
      throw new AppError("text_decode_failed", "Cannot decode text file");
    }
  }
}

export function normalizeNewlines(s: string): string {
  return s.replace(/\r\n?/g, "\n");
}

export async function extractDocxText(bytes: Uint8Array, name = ""): Promise<string> {
  const mammoth = (await import("mammoth/mammoth.browser.js")).default;
  const copy = new Uint8Array(bytes); // own ArrayBuffer, exact length
  try {
    const result = await mammoth.extractRawText({ arrayBuffer: copy.buffer as ArrayBuffer });
    return normalizeNewlines(result.value).replace(/\n{3,}/g, "\n\n").trim();
  } catch (e) {
    throw new AppError("docx_failed", `Cannot read .docx: ${e instanceof Error ? e.message : String(e)}`, name);
  }
}

export interface ImportedScript {
  text: string;
  source: ScriptSource;
}

export async function importScriptFile(name: string, bytes: Uint8Array): Promise<ImportedScript> {
  if (bytes.length === 0) throw new AppError("empty_file", `Empty file: ${name}`, name);
  if (bytes.length > MAX_TEXT_BYTES) throw new AppError("file_too_large", `File too large: ${name}`, name);
  const lower = name.toLowerCase();
  if (lower.endsWith(".docx")) {
    const text = await extractDocxText(bytes, name);
    if (text.length === 0) throw new AppError("empty_file", `No text in document: ${name}`, name);
    return { text, source: "docx" };
  }
  const text = decodeTextFile(bytes).trim();
  if (text.length === 0) throw new AppError("empty_file", `No text in file: ${name}`, name);
  return { text, source: "txt" };
}

export function scriptExtension(name: string): "txt" | "docx" {
  return name.toLowerCase().endsWith(".docx") ? "docx" : "txt";
}
