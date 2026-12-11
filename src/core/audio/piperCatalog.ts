import type { Lang } from "../types";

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
  /** Verified ONNX file size in bytes from official rhasspy/piper-voices v1.0.0 voices.json. */
  sizeBytes: number;
  /** Dataset license declared in the official MODEL_CARD. */
  datasetLicense: "CC0";
  commercialUseAllowed: boolean;
  /** Direct official download URLs (pinned to rhasspy/piper-voices v1.0.0). */
  onnxUrl: string;
  configUrl: string;
  modelCardUrl: string;
  /** Human-readable source directory URL on Hugging Face. */
  sourceUrl: string;
}

const HF_BASE = "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0";
const HF_TREE = "https://huggingface.co/rhasspy/piper-voices/tree/v1.0.0";

/**
 * Approved initial catalog of local Russian Piper voice models.
 * Only CC0 models verified for commercial use are included in Stage P1.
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
    sizeBytes: 63_201_294,
    datasetLicense: "CC0",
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
    sizeBytes: 63_201_294,
    datasetLicense: "CC0",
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
