import { useCallback, useEffect, useMemo, useState } from "react";
import { buildScenes } from "../core/analysis/scenes";
import type { Analysis, AnalysisLocation } from "../core/analysis/types";
import {
  createDefaultBackgroundManifest,
  inspectBackgroundStatus,
  NANO_BANANA_PROVIDER,
  removeLocationBackground,
  restoreLocationBackgroundVersion,
  saveLocationBackground,
} from "../core/backgrounds/engine";
import type { BackgroundAsset, BackgroundManifest, BackgroundStatus, LocationBackgroundEntry } from "../core/backgrounds/types";
import { join } from "../core/fs";
import type { PickedFile, VideoFormat } from "../core/types";
import type { Key } from "../i18n";
import { useApp } from "./context";
import { formatDate, useProjectImage } from "./hooks";
import { NanoBananaModal } from "./NanoBananaModal";

const BG_STATUS_KEY: Record<BackgroundStatus, Key> = {
  ready: "bgStatusReady",
  missing: "bgStatusMissing",
  format_mismatch: "bgStatusMismatch",
};

function BackgroundHistoryItem(props: {
  dir: string;
  asset: BackgroundAsset;
  busy: boolean;
  onPreview: (asset: BackgroundAsset) => void;
  onRestore: (assetId: string) => void;
}) {
  const { t, uiLang } = useApp();
  const { dir, asset, busy, onPreview, onRestore } = props;
  const url = useProjectImage(dir, asset.file, asset.mime);
  const dims = asset.width > 0 && asset.height > 0 ? `${asset.width}×${asset.height}` : "—";

  return (
    <div className="row between wrap bg-history-item" data-testid={`bg-history-${asset.id}`}>
      <div className="row">
        <div className="bg-history-thumb">
          {url && <img src={url} alt={asset.originalName ?? asset.file} />}
        </div>
        <div>
          <div className="small">
            <strong>{dims}</strong> · {asset.aspectRatio} · {asset.mime.replace("image/", "").toUpperCase()}
          </div>
          <div className="muted small">{formatDate(asset.createdAt, uiLang)}</div>
        </div>
      </div>
      <div className="row">
        <button className="btn" disabled={busy} onClick={() => onPreview(asset)}>
          {t("bgPreviewBtn")}
        </button>
        <button className="btn" disabled={busy} onClick={() => onRestore(asset.id)}>
          {t("bgRestoreBtn")}
        </button>
      </div>
    </div>
  );
}

function BackgroundLightbox(props: {
  dir: string;
  locationName: string;
  asset: BackgroundAsset;
  onClose: () => void;
}) {
  const { t } = useApp();
  const { dir, locationName, asset, onClose } = props;
  const url = useProjectImage(dir, asset.file, asset.mime);
  const dims = asset.width > 0 && asset.height > 0 ? `${asset.width}×${asset.height}` : "—";

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t("bgLightboxTitle", { name: locationName })}
      onClick={onClose}
      data-testid="bg-lightbox"
    >
      <div className="modal lightbox-modal" onClick={(e) => e.stopPropagation()}>
        <div className="row between" style={{ marginBottom: 10 }}>
          <div>
            <strong>{locationName}</strong>
            <div className="muted small">
              {dims} · {asset.aspectRatio} · {asset.mime.replace("image/", "").toUpperCase()}
            </div>
          </div>
          <button className="btn" onClick={onClose}>
            {t("bgCloseBtn")}
          </button>
        </div>
        <div className="lightbox-img-wrap">
          {url && <img src={url} alt={locationName} />}
        </div>
      </div>
    </div>
  );
}

function LocationBackgroundCard(props: {
  dir: string;
  location: AnalysisLocation;
  sceneNumbers: number[];
  entry: LocationBackgroundEntry | undefined;
  status: BackgroundStatus;
  projectFormat: VideoFormat;
  busy: boolean;
  onUpload: () => void;
  onGenerateNanoBanana: () => void;
  onDelete: () => void;
  onPreview: (asset: BackgroundAsset) => void;
  onRestore: (assetId: string) => void;
}) {
  const { t } = useApp();
  const {
    dir,
    location,
    sceneNumbers,
    entry,
    status,
    projectFormat,
    busy,
    onUpload,
    onGenerateNanoBanana,
    onDelete,
    onPreview,
    onRestore,
  } = props;
  const active = status === "missing" ? null : (entry?.active ?? null);
  const url = useProjectImage(dir, active?.file, active?.mime);

  const badgeClass = status === "ready" ? "badge" : status === "format_mismatch" ? "badge warn" : "badge muted";
  const dims = active && active.width > 0 && active.height > 0 ? `${active.width}×${active.height}` : null;
  const sourceLabel = active ? (active.source === "ai" ? t("bgSourceAi") : t("bgSourceUpload")) : "";

  return (
    <div className="card bg-card" data-testid={`bg-card-${location.id}`}>
      <div className={`bg-preview ${projectFormat === "9:16" ? "vertical" : ""}`}>
        {active && url ? (
          <img
            src={url}
            alt={location.name}
            onClick={() => onPreview(active)}
            style={{ cursor: "zoom-in" }}
          />
        ) : (
          <span className="thumb-empty">{t("bgEmptyPreview")}</span>
        )}
      </div>

      <div className="card-body">
        <div className="row between wrap" style={{ marginBottom: 6 }}>
          <strong>{location.name}</strong>
          <span className={badgeClass}>{t(BG_STATUS_KEY[status])}</span>
        </div>

        {location.description.trim() && (
          <p className="muted small" style={{ marginBottom: 6 }}>
            {location.description}
          </p>
        )}

        {sceneNumbers.length > 0 && (
          <p className="muted small" style={{ marginBottom: 6 }}>
            {t("bgUsedInScenes", { scenes: sceneNumbers.join(", ") })}
          </p>
        )}

        {active && (
          <p className="muted small" style={{ marginBottom: 6 }} data-testid="bg-active-meta">
            {[dims, active.aspectRatio, active.mime.replace("image/", "").toUpperCase(), sourceLabel]
              .filter(Boolean)
              .join(" · ")}
          </p>
        )}

        {status === "format_mismatch" && active && (
          <p className="notice small" role="status" style={{ marginBottom: 8 }}>
            {t("bgFormatMismatchNotice", {
              imgRatio: active.aspectRatio,
              projectFormat,
            })}
          </p>
        )}

        <div className="row wrap" style={{ marginTop: 8 }}>
          <button className="btn primary" disabled={busy} onClick={onGenerateNanoBanana}>
            {t("nbOpenBtn")}
          </button>
          <button className="btn" disabled={busy} onClick={onUpload}>
            {active ? t("bgReplaceBtn") : t("bgUploadBtn")}
          </button>
          {active && (
            <button className="btn" disabled={busy} onClick={() => onPreview(active)}>
              {t("bgPreviewBtn")}
            </button>
          )}
          {active && (
            <button className="btn" disabled={busy} onClick={onDelete}>
              {t("bgDeleteBtn")}
            </button>
          )}
        </div>

        {entry && entry.history.length > 0 && (
          <details style={{ marginTop: 10 }}>
            <summary>{t("bgHistoryTitle", { n: entry.history.length })}</summary>
            <div className="bg-history-list">
              {entry.history.map((item) => (
                <BackgroundHistoryItem
                  key={item.id}
                  dir={dir}
                  asset={item}
                  busy={busy}
                  onPreview={onPreview}
                  onRestore={onRestore}
                />
              ))}
            </div>
          </details>
        )}
      </div>
    </div>
  );
}

export function BackgroundsTab(props: { dir: string; format: VideoFormat;
  brief?: string;
  pendingArt: Record<string, string>; onPending: (key: string, prompt: string | null) => void;
}) {
  const { repo, platform, t, err, confirm } = useApp();
  const { dir, format } = props;

  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [manifest, setManifest] = useState<BackgroundManifest | null>(null);
  const [fileExistsMap, setFileExistsMap] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(true);
  const [busyLocId, setBusyLocId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ locationName: string; asset: BackgroundAsset } | null>(null);
  const artKey = (loc: AnalysisLocation) => JSON.stringify([dir, format, loc.id, loc.name, loc.description]);
  const [nanoBananaLoc, setNanoBananaLoc] = useState<AnalysisLocation | null>(null);

  const checkActiveFiles = useCallback(
    async (m: BackgroundManifest): Promise<Record<string, boolean>> => {
      const next: Record<string, boolean> = {};
      for (const [locId, entry] of Object.entries(m.locations)) {
        if (entry.active) {
          next[locId] = await platform.fs.exists(join(dir, entry.active.file)).catch(() => false);
        } else {
          next[locId] = false;
        }
      }
      return next;
    },
    [dir, platform.fs],
  );

  useEffect(() => {
    let alive = true;
    setLoading(true);
    Promise.all([repo.loadAnalysis(dir), repo.loadBackgroundManifest(dir)])
      .then(async ([a, m]) => {
        if (!alive) return;
        const resolvedManifest = m ?? createDefaultBackgroundManifest();
        const existsMap = await checkActiveFiles(resolvedManifest);
        if (!alive) return;
        setAnalysis(a);
        setManifest(resolvedManifest);
        setFileExistsMap(existsMap);
      })
      .catch((e) => {
        if (alive) setErrorMsg(err(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [repo, dir, checkActiveFiles, err]);

  const scenesByLocation = useMemo(() => {
    const map = new Map<string, number[]>();
    if (!analysis) return map;
    const scenes = buildScenes(analysis);
    for (const s of scenes) {
      if (!s.locationId) continue;
      const list = map.get(s.locationId) ?? [];
      list.push(s.index);
      map.set(s.locationId, list);
    }
    return map;
  }, [analysis]);

  const statuses = useMemo(() => {
    const map: Record<string, BackgroundStatus> = {};
    if (!analysis || !manifest) return map;
    for (const loc of analysis.locations) {
      const entry = manifest.locations[loc.id];
      const exists = Boolean(fileExistsMap[loc.id]);
      map[loc.id] = inspectBackgroundStatus(entry, format, exists);
    }
    return map;
  }, [analysis, manifest, fileExistsMap, format]);

  async function onUpload(loc: AnalysisLocation) {
    if (!manifest) return;
    setErrorMsg(null);
    setBusyLocId(loc.id);
    try {
      const [file] = await platform.pickFiles("images", false);
      if (!file) return;
      const res = await saveLocationBackground({
        dir,
        manifest,
        location: loc,
        file,
        source: "upload",
        repo,
      });
      const existsMap = await checkActiveFiles(res.manifest);
      setManifest(res.manifest);
      setFileExistsMap(existsMap);
    } catch (e) {
      setErrorMsg(err(e));
    } finally {
      setBusyLocId(null);
    }
  }

  async function onImportFromNanoBanana(loc: AnalysisLocation, opts: { file: PickedFile; prompt: string }) {
    if (!manifest) return;
    setErrorMsg(null);
    setBusyLocId(loc.id);
    try {
      const res = await saveLocationBackground({
        dir,
        manifest,
        location: loc,
        file: opts.file,
        source: "ai",
        provider: NANO_BANANA_PROVIDER,
        prompt: opts.prompt,
        repo,
      });
      const existsMap = await checkActiveFiles(res.manifest);
      setManifest(res.manifest);
      setFileExistsMap(existsMap);
      props.onPending(artKey(loc), null);
    } finally {
      setBusyLocId(null);
    }
  }

  async function onDelete(loc: AnalysisLocation) {
    if (!manifest) return;
    const ok = await confirm(t("bgDeleteConfirm", { name: loc.name }));
    if (!ok) return;
    setErrorMsg(null);
    setBusyLocId(loc.id);
    try {
      const next = await removeLocationBackground({
        dir,
        manifest,
        locationId: loc.id,
        repo,
      });
      const existsMap = await checkActiveFiles(next);
      setManifest(next);
      setFileExistsMap(existsMap);
    } catch (e) {
      setErrorMsg(err(e));
    } finally {
      setBusyLocId(null);
    }
  }

  async function onRestore(locId: string, assetId: string) {
    if (!manifest) return;
    setErrorMsg(null);
    setBusyLocId(locId);
    try {
      const next = await restoreLocationBackgroundVersion({
        dir,
        manifest,
        locationId: locId,
        assetId,
        repo,
        fs: platform.fs,
      });
      const existsMap = await checkActiveFiles(next);
      setManifest(next);
      setFileExistsMap(existsMap);
    } catch (e) {
      setErrorMsg(err(e));
    } finally {
      setBusyLocId(null);
    }
  }

  if (loading) {
    return null;
  }

  if (!analysis) {
    return <p className="muted">{t("bgNoAnalysis")}</p>;
  }

  if (analysis.locations.length === 0) {
    return <p className="muted">{t("bgNoLocations")}</p>;
  }

  const used = analysis.locations.filter(l => scenesByLocation.has(l.id));
  const readyCount = used.filter(l => statuses[l.id] === "ready").length;
  const mismatchCount = used.filter(l => statuses[l.id] === "format_mismatch").length;
  const missingCount = used.length - readyCount - mismatchCount;
  const pending = analysis.locations.filter(l => props.pendingArt[artKey(l)] !== undefined);
  const next = used.find(l => statuses[l.id] === "missing" && !pending.includes(l));

  return (
    <div data-testid="backgrounds-tab">
      <div className="card panel">
        <div className="row between wrap">
          <div>
            <h2 style={{ marginBottom: 4 }}>{t("bgTitle")}</h2>
            <p className="muted small" style={{ margin: 0 }}>
              {t("bgSummary", {
                format,
                ready: readyCount,
                missing: missingCount,
                mismatch: mismatchCount,
              })}
            </p>
          </div>
          <span className="badge muted">{t("bgProjectFormatBadge", { format })}</span>
        </div>
        <div className="row wrap">
          <strong>{t("bgUsed", { count: used.length, scenes: [...scenesByLocation.values()].flat().length })}</strong>
          {next && <button className="btn" disabled={!!busyLocId} onClick={() => setNanoBananaLoc(next)}>
            {t("bgNext", { name: next.name })}
          </button>}
        </div>
        {pending.map(loc => <div key={loc.id} className="row wrap">
          <button className="btn primary" disabled={!!busyLocId} onClick={() => setNanoBananaLoc(loc)}>
            {t("bgResume", { name: loc.name })}
          </button>
          <button className="btn" onClick={() => props.onPending(artKey(loc), null)}>{t("bgDismiss")}</button>
        </div>)}
      </div>

      {errorMsg && (
        <p className="error" role="alert">
          {errorMsg}
        </p>
      )}

      <div className="bg-grid">
        {analysis.locations.map((loc) => (
          <LocationBackgroundCard
            key={loc.id}
            dir={dir}
            location={loc}
            sceneNumbers={scenesByLocation.get(loc.id) ?? []}
            entry={manifest?.locations[loc.id]}
            status={statuses[loc.id] ?? "missing"}
            projectFormat={format}
            busy={busyLocId === loc.id}
            onUpload={() => void onUpload(loc)}
            onGenerateNanoBanana={() => setNanoBananaLoc(loc)}
            onDelete={() => void onDelete(loc)}
            onPreview={(asset) => setLightbox({ locationName: loc.name, asset })}
            onRestore={(assetId) => void onRestore(loc.id, assetId)}
          />
        ))}
      </div>

      {lightbox && (
        <BackgroundLightbox
          dir={dir}
          locationName={lightbox.locationName}
          asset={lightbox.asset}
          onClose={() => setLightbox(null)}
        />
      )}

      {nanoBananaLoc && (
        <NanoBananaModal
          location={nanoBananaLoc}
          brief={props.brief}
          initialPrompt={props.pendingArt[artKey(nanoBananaLoc)]}
          onOpened={prompt => props.onPending(artKey(nanoBananaLoc), prompt)}
          format={format}
          hasExistingBackground={Boolean(
            manifest?.locations[nanoBananaLoc.id]?.active && fileExistsMap[nanoBananaLoc.id],
          )}
          onImport={(opts) => onImportFromNanoBanana(nanoBananaLoc, opts)}
          onClose={() => setNanoBananaLoc(null)}
        />
      )}
    </div>
  );
}
