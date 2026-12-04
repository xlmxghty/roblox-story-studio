import { AppError, type Lang } from "../core/types";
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

export function describeError(e: unknown, t: Translate): string {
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
