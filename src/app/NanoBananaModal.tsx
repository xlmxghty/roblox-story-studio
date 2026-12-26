import { useCallback, useEffect, useState } from "react";
import type { AnalysisLocation } from "../core/analysis/types";
import {
  AI_STUDIO_FALLBACK_URL,
  buildAiStudioUrl,
  buildBackgroundPrompt,
  inspectCandidateImage,
  NANO_BANANA_MODEL_ID,
  NANO_BANANA_MODEL_LABEL,
  type InspectedBackgroundCandidate,
} from "../core/backgrounds/engine";
import type { PickedFile, VideoFormat } from "../core/types";
import { useApp } from "./context";
import { useBlobUrl } from "./hooks";

async function readBrowserFile(file: File): Promise<PickedFile> {
  let buf: ArrayBuffer;
  if (typeof file.arrayBuffer === "function") {
    buf = await file.arrayBuffer();
  } else {
    buf = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
      reader.readAsArrayBuffer(file);
    });
  }
  const fallbackExt =
    file.type === "image/jpeg" ? "jpg" : file.type === "image/webp" ? "webp" : "png";
  return {
    name: file.name?.trim() || `pasted.${fallbackExt}`,
    bytes: new Uint8Array(buf),
  };
}

function CandidatePreview(props: {
  candidate: InspectedBackgroundCandidate;
  projectFormat: VideoFormat;
  hasExistingBackground: boolean;
  busy: boolean;
  onImport: () => void;
  onClear: () => void;
}) {
  const { t } = useApp();
  const { candidate, projectFormat, hasExistingBackground, busy, onImport, onClear } = props;
  const previewUrl = useBlobUrl(candidate.file.bytes, candidate.mime);
  const dims =
    candidate.width > 0 && candidate.height > 0 ? `${candidate.width}×${candidate.height}` : "—";

  return (
    <div className="card panel nb-candidate" data-testid="nb-candidate-preview">
      <div className="nb-candidate-img-wrap">
        {previewUrl && <img src={previewUrl} alt={candidate.file.name} />}
      </div>
      <div className="row between wrap" style={{ marginTop: 8 }}>
        <div className="small">
          <strong>{candidate.file.name}</strong> · {dims} · {candidate.aspectRatio} ·{" "}
          {candidate.mime.replace("image/", "").toUpperCase()}
        </div>
        <span className={candidate.formatMatches ? "badge" : "badge warn"}>
          {candidate.formatMatches ? t("nbFormatMatch") : t("bgStatusMismatch")}
        </span>
      </div>

      {!candidate.formatMatches && (
        <p className="notice small" role="status" style={{ marginTop: 8 }}>
          {t("nbMismatchWarning", {
            imgRatio: candidate.aspectRatio,
            projectFormat,
          })}
        </p>
      )}

      {hasExistingBackground && (
        <p className="muted small" style={{ marginTop: 6 }}>
          {t("nbReplaceHint")}
        </p>
      )}

      <div className="row end wrap" style={{ marginTop: 10 }}>
        <button className="btn" disabled={busy} onClick={onClear}>
          {t("nbClearCandidateBtn")}
        </button>
        <button className="btn primary" disabled={busy} onClick={onImport}>
          {t("nbImportBtn")}
        </button>
      </div>
    </div>
  );
}

export function NanoBananaModal(props: {
  location: AnalysisLocation;
  format: VideoFormat;
  hasExistingBackground: boolean;
  brief?: string;
  initialPrompt?: string;
  onOpened: (prompt: string) => void;
  onImport: (opts: { file: PickedFile; prompt: string }) => Promise<void>;
  onClose: () => void;
}) {
  const { platform, t, err, confirm } = useApp();
  const { location, format, hasExistingBackground, onImport, onClose } = props;

  function defaultPrompt() {
    const base = buildBackgroundPrompt(location, format);
    return props.brief ? base + "\nStory context for lighting and visible props only: " + props.brief +
      "\nRender only the empty location. No people, avatars, dialogue, text or solution clues." : base;
  }
  const [prompt, setPrompt] = useState(() => props.initialPrompt ?? defaultPrompt());
  const [sessionStartedAt, setSessionStartedAt] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [candidate, setCandidate] = useState<InspectedBackgroundCandidate | null>(null);
  const [busy, setBusy] = useState(false);

  const acceptPickedFile = useCallback(
    (file: PickedFile) => {
      setErrorMsg(null);
      try {
        setCandidate(null);
        const inspected = inspectCandidateImage(file, format);
        setCandidate(inspected);
      } catch (e) {
        setErrorMsg(err(e));
      }
    },
    [format, err],
  );

  // Escape closes the assistant modal safely without touching the project.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  // Listen for Cmd+V / Ctrl+V image paste anywhere while the modal is open.
  // Never intercepts plain-text paste inside the editable prompt textarea.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const cd = e.clipboardData;
      if (!cd) return;
      let imageFile: File | null = null;
      if (cd.items) {
        for (const item of Array.from(cd.items)) {
          if (item.kind === "file" && item.type.startsWith("image/")) {
            imageFile = item.getAsFile();
            if (imageFile) break;
          }
        }
      }
      if (!imageFile && cd.files) {
        for (const f of Array.from(cd.files)) {
          if (f.type.startsWith("image/") || /\.(png|jpe?g|webp)$/i.test(f.name)) {
            imageFile = f;
            break;
          }
        }
      }
      if (!imageFile) return;
      e.preventDefault();
      void readBrowserFile(imageFile)
        .then(acceptPickedFile)
        .catch((ex) => setErrorMsg(err(ex)));
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [acceptPickedFile, err]);

  async function copyPromptOnly() {
    setErrorMsg(null);
    try {
      if (platform.copyText) {
        await platform.copyText(prompt);
      }
      setStatusMsg(t("nbPromptCopied"));
    } catch (e) {
      setErrorMsg(err(e));
    }
  }

  async function copyAndOpenAiStudio() {
    setErrorMsg(null);
    setStatusMsg(null);
    const startedIso = new Date().toISOString();
    setSessionStartedAt(startedIso);
    const startedClock = new Date(startedIso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

    let copied = false;
    try {
      if (platform.copyText) {
        await platform.copyText(prompt);
        copied = true;
      }
    } catch {
      copied = false;
    }

    const primaryUrl = buildAiStudioUrl(NANO_BANANA_MODEL_ID);
    try {
      if (!platform.openExternalUrl) {
        throw new Error("External browser opener is unavailable");
      }
      await platform.openExternalUrl(primaryUrl, "Microsoft Edge");
      props.onOpened(prompt);
      setStatusMsg(
        copied
          ? t("nbOpenedWithCopy", { time: startedClock, format })
          : t("nbOpenedNoCopy", { time: startedClock, format }),
      );
    } catch {
      // Fallback to AI Studio root URL if the parameterized URL fails to open.
      try {
        if (platform.openExternalUrl) {
          await platform.openExternalUrl(AI_STUDIO_FALLBACK_URL, "Microsoft Edge");
          props.onOpened(prompt);
          setStatusMsg(t("nbOpenedFallback", { time: startedClock, format }));
          return;
        }
      } catch {
        setErrorMsg(t("nbOpenFailed"));
        return;
      }
      setErrorMsg(t("nbOpenFailed"));
    }
  }

  async function openFallbackHome() {
    setErrorMsg(null);
    try {
      if (!platform.openExternalUrl) throw new Error("External browser opener is unavailable");
      await platform.openExternalUrl(AI_STUDIO_FALLBACK_URL, "Microsoft Edge");
      props.onOpened(prompt);
    } catch (e) {
      setErrorMsg(err(e));
    }
  }

  async function pickFromComputer() {
    setErrorMsg(null);
    try {
      const [file] = await platform.pickFiles("images", false);
      if (!file) return;
      acceptPickedFile(file);
    } catch (e) {
      setErrorMsg(err(e));
    }
  }

  function onDrop(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragging(false);
    const f = e.dataTransfer?.files?.[0];
    if (!f) return;
    void readBrowserFile(f)
      .then(acceptPickedFile)
      .catch((ex) => setErrorMsg(err(ex)));
  }

  async function confirmAndImport() {
    if (!candidate) return;
    if (!candidate.formatMatches) {
      const okMismatch = await confirm(
        t("nbMismatchConfirm", {
          imgRatio: candidate.aspectRatio,
          projectFormat: format,
        }),
      );
      if (!okMismatch) return;
    }
    if (hasExistingBackground) {
      const okReplace = await confirm(t("nbReplaceConfirm", { name: location.name }));
      if (!okReplace) return;
    }

    setBusy(true);
    setErrorMsg(null);
    try {
      await onImport({ file: candidate.file, prompt });
      onClose();
    } catch (e) {
      setErrorMsg(err(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t("nbModalTitle", { name: location.name })}
      onClick={() => !busy && onClose()}
      data-testid="nano-banana-modal"
      data-session-started-at={sessionStartedAt ?? ""}
    >
      <div
        className="modal nb-modal"
        onClick={(e) => e.stopPropagation()}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setDragging(false);
          }
        }}
        onDrop={onDrop}
      >
        <div className="row between wrap" style={{ marginBottom: 10 }}>
          <div>
            <h2 style={{ marginBottom: 4 }}>{t("nbModalTitle", { name: location.name })}</h2>
            <div className="row wrap">
              <span className="badge">{NANO_BANANA_MODEL_LABEL}</span>
              <span className="badge muted">{NANO_BANANA_MODEL_ID}</span>
              <span className="badge muted">{t("bgProjectFormatBadge", { format })}</span>
            </div>
          </div>
          <button className="btn" disabled={busy} onClick={onClose}>
            {t("bgCloseBtn")}
          </button>
        </div>

        {location.description.trim() && (
          <p className="muted small" style={{ marginBottom: 10 }}>
            <strong>{t("nbLocationDescLabel")}:</strong> {location.description}
          </p>
        )}

        <div className="field" style={{ marginBottom: 12 }}>
          <div className="row between wrap">
            <span>{t("nbPromptLabel")}</span>
            <div className="row wrap">
              <button
                className="btn"
                type="button"
                disabled={busy}
                onClick={() => setPrompt(defaultPrompt())}
              >
                {t("nbResetPromptBtn")}
              </button>
              <button className="btn" type="button" disabled={busy} onClick={() => void copyPromptOnly()}>
                {t("nbCopyPromptBtn")}
              </button>
            </div>
          </div>
          <textarea
            rows={7}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            aria-label={t("nbPromptLabel")}
          />
          <small className="muted">{t("nbPromptNote")}</small>
        </div>

        <div className="row wrap" style={{ marginBottom: 10 }}>
          <button className="btn primary" type="button" disabled={busy} onClick={() => void copyAndOpenAiStudio()}>
            {t("nbCopyAndOpenBtn")}
          </button>
          <button className="btn" type="button" disabled={busy} onClick={() => void openFallbackHome()}>
            {t("nbOpenFallbackBtn")}
          </button>
        </div>

        {statusMsg && (
          <p className="small" role="status" style={{ marginBottom: 10 }}>
            {statusMsg}
          </p>
        )}

        {errorMsg && (
          <p className="error" role="alert" style={{ marginBottom: 10 }}>
            {errorMsg}
          </p>
        )}

        {!candidate ? (
          <div className={`nb-dropzone ${dragging ? "dragging" : ""}`} data-testid="nb-dropzone">
            <p className="small" style={{ fontWeight: 600, marginTop: 0 }}>
              {t("nbImportHeading")}
            </p>
            <p className="muted small">{t("nbImportHint")}</p>
            <button className="btn" type="button" disabled={busy} onClick={() => void pickFromComputer()}>
              {t("nbChooseFileBtn")}
            </button>
          </div>
        ) : (
          <CandidatePreview
            candidate={candidate}
            projectFormat={format}
            hasExistingBackground={hasExistingBackground}
            busy={busy}
            onImport={() => void confirmAndImport()}
            onClear={() => setCandidate(null)}
          />
        )}
      </div>
    </div>
  );
}
