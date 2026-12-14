import { AppError, type Lang } from "../core/types";
import { AnalysisCancelled, GeminiError, InvalidAiResponse } from "../core/analysis/gemini";
import { PiperError, TtsCancelled, TtsError, TtsSpeakerMissingError } from "../core/audio/types";
import { VideoExportError } from "../core/video/types";
import { en, type Dict } from "./en";
import { ru } from "./ru";

export type { Dict };
export type Key = keyof Dict;
export const dictionaries: Record<Lang, Dict> = { en, ru };

export function format(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? `{${k}}`));
}

export type Translate = (key: Key, vars?: Record<string, string | number>) => string;

export function makeTranslator(lang: Lang): Translate {
  const dict = dictionaries[lang];
  return (key, vars) => format(dict[key], vars);
}

export function detectUiLanguage(navigatorLang: string | undefined): Lang {
  return navigatorLang?.toLowerCase().startsWith("ru") ? "ru" : "en";
}

function describeGemini(e: GeminiError | TtsError, t: Translate): string {
  const msg = e.message;
  switch (e.code) {
    case "no_key": return t("errGeminiNoKey");
    case "network": return t("errGeminiNetwork");
    case "auth": return t("errGeminiAuth", { msg });
    case "quota": return t("errGeminiQuota", { msg });
    case "bad_request": return t("errGeminiBad", { msg });
    case "blocked": return t("errGeminiBlocked", { msg });
    case "server": return t("errGeminiServer", { msg });
    case "empty": return t("errGeminiEmpty", { msg });
    default: return t("errGeminiUnknown", { msg });
  }
}

function describePiper(e: PiperError, t: Translate): string {
  switch (e.code) {
    case "not_installed": return t("errPiperNotInstalled");
    case "model_missing": return t("errPiperModelMissing");
    case "invalid_model": return t("errPiperInvalidModel");
    case "process_failed": return t("errPiperProcess");
    case "timeout": return t("errPiperTimeout");
    case "network": return t("errPiperNetwork");
    case "io": return t("errPiperIo");
    default: return t("errPiperUnknown");
  }
}

function describeVideoExport(e: VideoExportError, t: Translate): string {
  switch (e.code) {
    case "ffmpeg_missing":
      return t("errVideoFfmpegMissing");
    case "missing_files":
      return t("errVideoMissingFiles");
    case "invalid_timeline":
      return t("errVideoInvalidTimeline");
    case "cancelled":
      return t("videoExportCancelled");
    case "ffmpeg_failed":
      return t("errVideoFfmpegFailed", { msg: e.message });
    default:
      return t("errGeneric", { msg: e.message });
  }
}

export function describeError(e: unknown, t: Translate): string {
  if (e instanceof VideoExportError) return describeVideoExport(e, t);
  if (e instanceof PiperError) return describePiper(e, t);
  if (e instanceof GeminiError || e instanceof TtsError) return describeGemini(e, t);
  if (e instanceof TtsSpeakerMissingError) {
    return e.reason === "no_speaker" ? t("audioErrNoSpeaker") : t("audioErrNoVoice");
  }
  if (e instanceof InvalidAiResponse) return t("errAiInvalid");
  if (e instanceof AnalysisCancelled || e instanceof TtsCancelled) return t("cancelled");
  if (e instanceof AppError) {
    const name = e.detail ?? "";
    switch (e.code) {
      case "unsupported_image":
        return t("errUnsupportedImage", { name });
      case "empty_file":
        return t("errEmptyFile", { name });
      case "file_too_large":
        return t("errTooLarge", { name });
      case "docx_failed":
        return t("errDocx", { name });
      case "text_decode_failed":
        return t("errDecode", { name });
      case "project_newer_version":
        return t("errNewerVersion");
      case "project_corrupt":
        return t("errCorrupt");
      default:
        return t("errGeneric", { msg: e.message });
    }
  }
  return t("errGeneric", { msg: e instanceof Error ? e.message : String(e) });
}
