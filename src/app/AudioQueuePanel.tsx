import type { AudioQueuePauseCode, AudioQueueState } from "../core/audio/queue";
import type { Key } from "../i18n";
import { useApp } from "./context";

const PAUSE_KEY: Record<AudioQueuePauseCode, Key> = {
  user_paused: "queuePauseUser",
  interrupted: "queuePauseInterrupted",
  no_projects: "queuePauseNoProjects",
  all_projects_cooldown: "queuePauseAllCooldown",
  account_or_model_limit: "queuePauseAccountLimit",
  rate_limit: "queuePauseRateLimit",
  auth_failed: "queuePauseAuthFailed",
  transient_exhausted: "queuePauseTransient",
  piper_error: "queuePauseError",
  error: "queuePauseError",
};

function formatLocalTime(iso?: string): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function AudioQueuePanel(props: {
  queue: AudioQueueState;
  running: boolean;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
}) {
  const { t } = useApp();
  const { queue, running, onPause, onResume, onStop } = props;

  const total = queue.lineIds.length;
  const done = queue.completedLineIds.length;
  const left = queue.pendingLineIds.length;
  const errors = Object.keys(queue.failedLines).length;
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;

  const reqLabel =
    queue.currentRequestState === "waiting_rate_limit"
      ? t("queueReqWaiting")
      : queue.currentRequestState === "synthesizing"
        ? t("queueReqSynthesizing")
        : queue.currentRequestState === "retrying"
          ? t("queueReqRetrying")
          : t("queueReqIdle");

  const nextTime = formatLocalTime(queue.nextAllowedAt);

  return (
    <div className="card panel" style={{ marginTop: 12 }} data-testid="audio-queue-panel">
      <div className="row between wrap">
        <strong>{t("queueTitle")}</strong>
        <span className="badge muted" role="status">
          {t("queueProgress", { done, total })}
        </span>
      </div>

      <p className="muted small" style={{ marginTop: 6 }}>
        {t("queueStats", { done, left, errors })}
      </p>

      <div className="progress-bar" style={{ marginTop: 6 }}>
        <div className="progress-fill" style={{ width: `${pct}%` }} />
      </div>

      {queue.activeProjectName && (
        <p className="small" style={{ marginTop: 6 }}>
          {t("queueActiveProject", { name: queue.activeProjectName })}
        </p>
      )}

      {running && (
        <p className="muted small" role="status" style={{ marginTop: 4 }}>
          {reqLabel}
        </p>
      )}

      {nextTime && (
        <p className="muted small" style={{ marginTop: 4 }}>
          {t("queueNextAllowed", { time: nextTime })}
        </p>
      )}

      {queue.status === "paused" && queue.pauseCode && (
        <p className="error small" role="alert" style={{ marginTop: 6 }}>
          {t(PAUSE_KEY[queue.pauseCode])}
          {queue.pauseReason ? ` (${queue.pauseReason})` : ""}
        </p>
      )}

      {queue.status === "stopped" && (
        <p className="muted small" role="status" style={{ marginTop: 6 }}>
          {t("queueStoppedNote")}
        </p>
      )}

      <div className="row wrap" style={{ marginTop: 8 }}>
        {running && (
          <button className="btn" onClick={onPause}>
            {t("queuePauseBtn")}
          </button>
        )}
        {!running && queue.status === "paused" && left > 0 && (
          <button className="btn primary" onClick={onResume}>
            {t("queueResumeBtn")}
          </button>
        )}
        {(running || (queue.status === "paused" && left > 0)) && (
          <button className="btn" onClick={onStop}>
            {t("queueStopBtn")}
          </button>
        )}
      </div>
    </div>
  );
}
