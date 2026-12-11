import { useCallback, useEffect, useState } from "react";
import { PIPER_VOICE_CATALOG } from "../core/audio/piperCatalog";
import {
  PiperError,
  type PiperDownloadProgress,
  type PiperInstalledModel,
  type PiperInstallStatus,
} from "../core/audio/types";
import type { Translate } from "../i18n";
import { useApp } from "./context";

export function piperModelLabel(modelId: string, t: Translate): string {
  if (modelId === "ru_RU-dmitri-medium") return t("piperModelDmitri");
  if (modelId === "ru_RU-denis-medium") return t("piperModelDenis");
  return modelId;
}

function toMb(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

export function PiperModelsPanel(props: {
  disabled?: boolean;
  onStateChange: (status: PiperInstallStatus, installedIds: string[]) => void;
}) {
  const { platform, t, err, confirm } = useApp();
  const { disabled, onStateChange } = props;
  const piper = platform.piper;

  const [engineStatus, setEngineStatus] = useState<PiperInstallStatus | null>(null);
  const [installedModels, setInstalledModels] = useState<Map<string, PiperInstalledModel>>(new Map());
  const [checkFailed, setCheckFailed] = useState(false);

  // Single active operation lock prevents concurrent downloads/installs from colliding.
  const [installingEngine, setInstallingEngine] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [progress, setProgress] = useState<PiperDownloadProgress | null>(null);
  const [busyAction, setBusyAction] = useState(false);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const refresh = useCallback(async (preserveError = false) => {
    if (!piper) {
      const missing: PiperInstallStatus = { installed: false };
      setEngineStatus(missing);
      setInstalledModels(new Map());
      onStateChange(missing, []);
      return;
    }
    setCheckFailed(false);
    if (!preserveError) setErrorMsg(null);
    try {
      const [st, models] = await Promise.all([piper.checkStatus(), piper.listInstalledModels()]);
      const map = new Map(models.map((m) => [m.modelId, m]));
      const ids = models.map((m) => m.modelId);
      setEngineStatus(st);
      setInstalledModels(map);
      onStateChange(st, ids);
    } catch (e) {
      setCheckFailed(true);
      setErrorMsg(err(e));
      const fallback: PiperInstallStatus = { installed: false };
      setEngineStatus(fallback);
      onStateChange(fallback, []);
    }
  }, [piper, err, onStateChange]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (!piper) return null;

  const anyBusy = Boolean(disabled || installingEngine || downloadingId !== null || busyAction);

  async function installEngine() {
    if (!piper || anyBusy) return;
    setErrorMsg(null);
    setInfoMsg(null);
    setInstallingEngine(true);
    try {
      const st = await piper.installEngine();
      setEngineStatus(st);
      const models = await piper.listInstalledModels();
      const map = new Map(models.map((m) => [m.modelId, m]));
      const ids = models.map((m) => m.modelId);
      setInstalledModels(map);
      onStateChange(st, ids);
    } catch (e) {
      const dlSt = await piper.getDownloadStatus().catch(() => null);
      if (dlSt?.state === "cancelled") {
        setInfoMsg(t("piperDownloadCancelled"));
      } else {
        setErrorMsg(err(e));
      }
      await refresh(true);
    } finally {
      setInstallingEngine(false);
    }
  }

  async function uninstallEngine() {
    if (!piper || anyBusy) return;
    const ok = await confirm(t("piperUninstallConfirm"));
    if (!ok) return;
    setErrorMsg(null);
    setInfoMsg(null);
    setBusyAction(true);
    try {
      await piper.uninstallEngine(true);
      await refresh();
    } catch (e) {
      setErrorMsg(err(e));
    } finally {
      setBusyAction(false);
    }
  }

  async function downloadModel(modelId: string) {
    const existing = installedModels.get(modelId);
    if (!piper || anyBusy || (existing && !existing.updateAvailable)) return;
    setErrorMsg(null);
    setInfoMsg(null);
    setDownloadingId(modelId);
    setProgress(null);
    try {
      await piper.downloadModel(modelId, (ev) => {
        setProgress(ev);
      });
      await refresh();
    } catch (e) {
      const dlSt = await piper.getDownloadStatus().catch(() => null);
      if (dlSt?.state === "cancelled" || (e instanceof PiperError && e.message.toLowerCase().includes("cancel"))) {
        setInfoMsg(t("piperDownloadCancelled"));
      } else {
        setErrorMsg(err(e));
      }
      await refresh(true);
    } finally {
      setDownloadingId(null);
      setProgress(null);
    }
  }

  async function cancelActiveDownload() {
    if (!piper) return;
    try {
      await piper.cancelDownload();
    } catch {
      /* ignore cancel error */
    }
  }

  async function deleteModel(modelId: string) {
    if (!piper || anyBusy) return;
    const label = piperModelLabel(modelId, t);
    const ok = await confirm(t("piperDeleteModelConfirm", { name: label }));
    if (!ok) return;
    setErrorMsg(null);
    setInfoMsg(null);
    setBusyAction(true);
    try {
      await piper.deleteModel(modelId);
      await refresh();
    } catch (e) {
      setErrorMsg(err(e));
    } finally {
      setBusyAction(false);
    }
  }

  const isInstalled = Boolean(engineStatus?.installed);
  const pct =
    progress && progress.totalBytes && progress.totalBytes > 0
      ? Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100))
      : null;

  return (
    <div className="card panel" style={{ marginBottom: 16 }} data-testid="piper-panel">
      <div className="row between wrap">
        <div className="row wrap">
          <strong>{t("piperPanelTitle")}</strong>
          <span className={isInstalled ? "badge" : checkFailed ? "badge warn" : "badge muted"} role="status">
            {checkFailed
              ? t("piperStatusError")
              : isInstalled
                ? t("piperStatusInstalled")
                : t("piperStatusMissing")}
          </span>
        </div>

        <div className="row wrap">
          {!isInstalled && !installingEngine && (
            <button className="btn primary" disabled={anyBusy} onClick={() => void installEngine()}>
              {t("piperInstallBtn")}
            </button>
          )}
          {installingEngine && (
            <button className="btn" onClick={() => void cancelActiveDownload()}>
              {t("cancel")}
            </button>
          )}
          {isInstalled && (
            <button className="btn" disabled={anyBusy} onClick={() => void uninstallEngine()}>
              {t("piperUninstallBtn")}
            </button>
          )}
          <button className="btn" disabled={anyBusy} onClick={() => void refresh()}>
            {t("piperRefreshBtn")}
          </button>
        </div>
      </div>

      {installingEngine && (
        <p className="muted small" role="status" style={{ marginTop: 6 }}>
          {t("piperInstalling")}
        </p>
      )}

      {infoMsg && (
        <p className="small" role="status" style={{ marginTop: 6 }}>
          {infoMsg}
        </p>
      )}
      {errorMsg && (
        <p className="error" role="alert" style={{ marginTop: 6 }}>
          {errorMsg}
        </p>
      )}

      <div style={{ marginTop: 10 }}>
        <p className="small" style={{ fontWeight: 600, marginBottom: 6 }}>
          {t("piperModelsTitle")}
        </p>
        {PIPER_VOICE_CATALOG.map((model) => {
          const installedEntry = installedModels.get(model.id);
          const installed = Boolean(installedEntry);
          const updateAvailable = Boolean(installedEntry?.updateAvailable);
          const isDownloadingThis = downloadingId === model.id;
          const displayName = piperModelLabel(model.id, t);
          const mb = Math.round(model.sizeBytes / (1024 * 1024));

          return (
            <div className="row between wrap" key={model.id} style={{ padding: "6px 0", borderTop: "1px solid var(--line)" }} data-testid={`piper-model-${model.id}`}>
              <div>
                <div className="row wrap">
                  <strong>{displayName}</strong>
                  <span className={installed ? "badge" : "badge muted"}>
                    {installed ? t("piperModelInstalled") : t("piperModelNotInstalled")}
                  </span>
                  {updateAvailable && (
                    <span className="badge warn">{t("piperModelUpdateAvailable")}</span>
                  )}
                </div>
                <small className="muted">{t("piperModelMeta", { license: model.licenseLabel, mb })}</small>
                {isDownloadingThis && (
                  <div style={{ marginTop: 4 }}>
                    <small className="muted" role="status">
                      {pct !== null && progress?.totalBytes
                        ? t("piperDownloading", {
                            pct,
                            done: toMb(progress.downloadedBytes),
                            total: toMb(progress.totalBytes),
                          })
                        : t("piperDownloadingUnknown")}
                    </small>
                    {pct !== null && (
                      <div className="progress-bar">
                        <div className="progress-fill" style={{ width: `${pct}%` }} />
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="row">
                {isDownloadingThis ? (
                  <button className="btn" onClick={() => void cancelActiveDownload()}>
                    {t("cancel")}
                  </button>
                ) : installed ? (
                  <>
                    {updateAvailable && (
                      <button className="btn primary" disabled={anyBusy} onClick={() => void downloadModel(model.id)}>
                        {t("piperUpdateModelBtn")}
                      </button>
                    )}
                    <button className="btn" disabled={anyBusy} onClick={() => void deleteModel(model.id)}>
                      {t("piperDeleteModelBtn")}
                    </button>
                  </>
                ) : (
                  <button className="btn" disabled={anyBusy} onClick={() => void downloadModel(model.id)}>
                    {t("piperDownloadBtn")}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
