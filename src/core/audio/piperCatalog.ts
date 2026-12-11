import type { Lang } from "../types";

/** Pinned immutable commit of official rhasspy/piper-voices (2026-12-10). Never use floating `main`. */
export const PIPER_VOICES_REVISION = "b955d4c0b44d917ff51af8cd5710545f874ccc54";

/** Legacy revision kept for backward-compatible recognition of previously installed models. */
export const PIPER_LEGACY_REVISION = "v1.0.0";

export interface PiperModelCatalogEntry {
  /** Official Piper voice ID (matches filename stem without .onnx). */
  id: string;
  /** Human-readable display name. */
  name: string;
  language: Lang;
  locale: string;
  gender: "male" | "female";
  quality: "low" | "medium" | "high";
  /** Output PCM WAV sample rate in Hz. */
  sampleRate: number;
  /** Verified ONNX file size in bytes from official voices.json at PIPER_VOICES_REVISION. */
  sizeBytes: number;
  /** Official ONNX MD5 digest from voices.json at PIPER_VOICES_REVISION. */
  onnxMd5: string;
  /** Official ONNX SHA-256 digest (Hugging Face LFS oid) at PIPER_VOICES_REVISION. */
  onnxSha256: string;
  /** Verified .onnx.json config size in bytes. */
  configBytes: number;
  /** Official .onnx.json MD5 digest from voices.json at PIPER_VOICES_REVISION. */
  configMd5: string;
  /** Official MODEL_CARD size in bytes. */
  modelCardBytes: number;
  /** Official MODEL_CARD MD5 digest from voices.json at PIPER_VOICES_REVISION. */
  modelCardMd5: string;
  /** Pinned immutable revision in rhasspy/piper-voices. */
  revision: string;
  /** Minimum Piper engine version required by this model's config (`piper_version`). */
  minPiperVersion: string;
  /** Russian dataset license declared in the official MODEL_CARD. */
  datasetLicense: "CC0";
  /** Base checkpoint license declared in the official MODEL_CARD (CC0 or CC BY 4.0). */
  baseModelLicense: "CC0" | "CC BY 4.0";
  /** Short human-readable license label for UI display. */
  licenseLabel: string;
  commercialUseAllowed: boolean;
  /** Direct official download URLs (pinned to PIPER_VOICES_REVISION). */
  onnxUrl: string;
  configUrl: string;
  modelCardUrl: string;
  /** Human-readable source directory URL on Hugging Face. */
  sourceUrl: string;
}

const HF_BASE = `https://huggingface.co/rhasspy/piper-voices/resolve/${PIPER_VOICES_REVISION}`;
const HF_TREE = `https://huggingface.co/rhasspy/piper-voices/tree/${PIPER_VOICES_REVISION}`;

/**
 * Approved catalog of local Russian Piper voice models (Stage P4.2).
 * Pinned to immutable commit b955d4c0b44d917ff51af8cd5710545f874ccc54 of rhasspy/piper-voices.
 * Models with restricted or undocumented dataset licenses (e.g. irina, ruslan) are intentionally excluded.
 */
export const PIPER_VOICE_CATALOG: readonly PiperModelCatalogEntry[] = [
  {
    id: "ru_RU-dmitri-medium",
    name: "Dmitri (RU, medium)",
    language: "ru",
    locale: "ru_RU",
    gender: "male",
    quality: "medium",
    sampleRate: 22050,
    sizeBytes: 63_221_984,
    onnxMd5: "3f68914893fb107c454fd05e80196981",
    onnxSha256: "9ed9941bac7373f2ec1be36627e0e71a349a59ca5522d4363fd50701db05193a",
    configBytes: 6_197,
    configMd5: "7ba9b8c1470022d238b09c997bd46a9f",
    modelCardBytes: 454,
    modelCardMd5: "970ea746486a886c50e303322cfc6b98",
    revision: PIPER_VOICES_REVISION,
    minPiperVersion: "1.5.0",
    datasetLicense: "CC0",
    baseModelLicense: "CC BY 4.0",
    licenseLabel: "CC0 · CC BY 4.0",
    commercialUseAllowed: true,
    onnxUrl: `${HF_BASE}/ru/ru_RU/dmitri/medium/ru_RU-dmitri-medium.onnx`,
    configUrl: `${HF_BASE}/ru/ru_RU/dmitri/medium/ru_RU-dmitri-medium.onnx.json`,
    modelCardUrl: `${HF_BASE}/ru/ru_RU/dmitri/medium/MODEL_CARD`,
    sourceUrl: `${HF_TREE}/ru/ru_RU/dmitri/medium`,
  },
  {
    id: "ru_RU-denis-medium",
    name: "Denis (RU, medium)",
    language: "ru",
    locale: "ru_RU",
    gender: "male",
    quality: "medium",
    sampleRate: 22050,
    sizeBytes: 63_221_984,
    onnxMd5: "0fdddcfaf23c01e9804bab8004e7d725",
    onnxSha256: "879bc365cb14d1380e3f5ed6044162ccf54c99f6161871569b7f830aec3ce841",
    configBytes: 6_196,
    configMd5: "f4932d114829349b68007cbf4ee5147e",
    modelCardBytes: 418,
    modelCardMd5: "73e83feade9efaf4a342c62c0d84cae0",
    revision: PIPER_VOICES_REVISION,
    minPiperVersion: "1.5.0",
    datasetLicense: "CC0",
    baseModelLicense: "CC0",
    licenseLabel: "CC0",
    commercialUseAllowed: true,
    onnxUrl: `${HF_BASE}/ru/ru_RU/denis/medium/ru_RU-denis-medium.onnx`,
    configUrl: `${HF_BASE}/ru/ru_RU/denis/medium/ru_RU-denis-medium.onnx.json`,
    modelCardUrl: `${HF_BASE}/ru/ru_RU/denis/medium/MODEL_CARD`,
    sourceUrl: `${HF_TREE}/ru/ru_RU/denis/medium`,
  },
] as const;

export function findPiperCatalogModel(modelId: string): PiperModelCatalogEntry | undefined {
  return PIPER_VOICE_CATALOG.find((m) => m.id === modelId);
}
