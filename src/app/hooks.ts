import { useEffect, useState } from "react";
import type { ImageMime } from "../core/types";
import { useApp } from "./context";

/** Loads a project file into a temporary blob URL for <img>. */
export function useProjectImage(dir: string, relative: string | undefined, mime: ImageMime = "image/png"): string | null {
  const { repo } = useApp();
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!relative) {
      setUrl(null);
      return;
    }
    let revoked = false;
    let created: string | null = null;
    repo
      .readBytes(dir, relative)
      .then((bytes) => {
        if (revoked) return;
        created = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
        setUrl(created);
      })
      .catch(() => setUrl(null));
    return () => {
      revoked = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [repo, dir, relative, mime]);
  return url;
}

export function useBlobUrl(bytes: Uint8Array, mime: string): string {
  const [url, setUrl] = useState("");
  useEffect(() => {
    const u = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [bytes, mime]);
  return url;
}

export function formatDate(iso: string, lang: string): string {
  try {
    return new Intl.DateTimeFormat(lang === "ru" ? "ru-RU" : "en-US", { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
  } catch {
    return iso;
  }
}
