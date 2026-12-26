import { textClient } from "../platform/text";
import { useEffect, useRef, useState } from "react";
import { AnalysisCancelled } from "../core/analysis/gemini";
import type { Scene } from "../core/analysis/scenes";
import type { Analysis } from "../core/analysis/types";
import {
  continueStory,
  inspectEndingForEdits,
  inspectLineForEdits,
  inspectSceneForEdits,
  regenerateLine,
  regenerateScene,
  rewriteEnding,
  type RewriteConflictMode,
  type RewriteResult,
} from "../core/generator/rewrite";
import type { RangeEditInspection } from "../core/generator/serialize";
import type { StoryBibleState } from "../core/generator/types";
import type { ProjectData } from "../core/types";
import { useApp } from "./context";

export type AiActionKind = "scene" | "continue" | "ending";

export interface PendingLineRewrite {
  lineId: string;
  instruction: string;
}

interface PendingConflict {
  kind: "scene" | "ending" | "line";
  inspection: RangeEditInspection;
  lineId?: string;
  instruction: string;
}

export function SceneAiControls(props: {
  dir: string;
  data: ProjectData;
  analysis: Analysis;
  scenes: Scene[];
  pendingLineRequest: PendingLineRewrite | null;
  onClearLineRequest: () => void;
  onApplied: (res: RewriteResult, updatedProject: ProjectData) => void;
}) {
  const { repo, platform, t, err } = useApp();
  const client = textClient(platform, () => !!abortRef.current?.signal.aborted);
  const { dir, data, analysis, scenes, pendingLineRequest, onClearLineRequest, onApplied } = props;

  const [action, setAction] = useState<AiActionKind>("scene");
  const [sceneIndex, setSceneIndex] = useState(0);
  const [endingFrom, setEndingFrom] = useState(Math.max(0, scenes.length - 1));
  const [addScenes, setAddScenes] = useState(2);
  const [instruction, setInstruction] = useState("");
  const [bibleState, setBibleState] = useState<StoryBibleState | null>(null);
  const [bibleLoaded, setBibleLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [conflict, setConflict] = useState<PendingConflict | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    let alive = true;
    setBibleLoaded(false);
    repo
      .loadStoryBible(dir)
      .then((s) => {
        if (!alive) return;
        setBibleState(s);
        setBibleLoaded(true);
      })
      .catch(() => {
        if (!alive) return;
        setBibleState(null);
        setBibleLoaded(true);
      });
    return () => {
      alive = false;
      abortRef.current?.abort();
    };
  }, [repo, dir]);

  async function ensureBibleState(): Promise<StoryBibleState | null> {
    if (bibleLoaded) return bibleState;
    const loaded = await repo.loadStoryBible(dir).catch(() => null);
    setBibleState(loaded);
    setBibleLoaded(true);
    return loaded;
  }

  useEffect(() => {
    if (sceneIndex >= scenes.length) setSceneIndex(Math.max(0, scenes.length - 1));
    if (endingFrom >= scenes.length) setEndingFrom(Math.max(0, scenes.length - 1));
  }, [scenes.length, sceneIndex, endingFrom]);

  // Triggered when user clicks "Rewrite with AI" on a specific LineRow.
  useEffect(() => {
    if (!pendingLineRequest) return;
    const req = pendingLineRequest;
    onClearLineRequest();
    void (async () => {
      const currentBible = await ensureBibleState();
      const inspection = inspectLineForEdits(analysis, req.lineId, currentBible);
      if (inspection.requiresConfirmation) {
        setConflict({ kind: "line", inspection, lineId: req.lineId, instruction: req.instruction });
      } else {
        await executeLineRewrite(req.lineId, req.instruction, false, currentBible);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingLineRequest]);

  const model = client.model;

  async function persistAndNotify(res: RewriteResult) {
    if (!res.changed) {
      setStatusMsg(t("aiNoUnmodifiedLines"));
      return;
    }
    res.state.provider = res.analysis.provider = client.provider;
    res.state.model = res.analysis.model = model;
    const updatedProject = await repo.saveGeneratedSnapshot(dir, res.scriptText, res.analysis, res.state, {
      preserveScriptSource: data.script.source !== "generated",
    });
    setBibleState(res.state);
    onApplied(res, updatedProject);
    setStatusMsg(t("aiDone"));
  }

  async function runGuarded(fn: (signal: AbortSignal) => Promise<RewriteResult>) {
    setErrorMsg(null);
    setStatusMsg(null);
    const hasKey = await client.ready().catch(() => false);
    if (!hasKey) {
      setErrorMsg((client.chat ? t("chatSetup") : t("genNoKeyNotice")));
      return;
    }
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setBusy(true);
    try {
      const res = await fn(ctrl.signal);
      await persistAndNotify(res);
    } catch (e) {
      if (!(e instanceof AnalysisCancelled)) setErrorMsg(err(e));
    } finally {
      setBusy(false);
      abortRef.current = null;
    }
  }

  async function executeSceneRewrite(mode?: RewriteConflictMode, customInstruction?: string, stateOverride?: StoryBibleState | null) {
    const currentBible = stateOverride !== undefined ? stateOverride : await ensureBibleState();
    await runGuarded((signal) =>
      regenerateScene({
        analysis,
        sceneIndex,
        instruction: customInstruction ?? instruction,
        bibleState: currentBible,
        confirmMode: mode,
        transport: client.transport,
        model,
        signal,
      }),
    );
  }

  async function executeEndingRewrite(mode?: RewriteConflictMode, customInstruction?: string, stateOverride?: StoryBibleState | null) {
    const currentBible = stateOverride !== undefined ? stateOverride : await ensureBibleState();
    await runGuarded((signal) =>
      rewriteEnding({
        analysis,
        fromSceneIndex: endingFrom,
        instruction: customInstruction ?? instruction,
        bibleState: currentBible,
        confirmMode: mode,
        transport: client.transport,
        model,
        signal,
      }),
    );
  }

  async function executeLineRewrite(lineId: string, lineInstruction: string, confirmReplace: boolean, stateOverride?: StoryBibleState | null) {
    const currentBible = stateOverride !== undefined ? stateOverride : await ensureBibleState();
    await runGuarded((signal) =>
      regenerateLine({
        analysis,
        lineId,
        instruction: lineInstruction,
        bibleState: currentBible,
        confirmReplace,
        transport: client.transport,
        model,
        signal,
      }),
    );
  }

  async function onRunPrimary() {
    setConflict(null);
    setErrorMsg(null);
    setStatusMsg(null);

    const currentBible = await ensureBibleState();

    if (action === "continue") {
      await runGuarded((signal) =>
        continueStory({
          analysis,
          sceneCount: addScenes,
          instruction,
          bibleState: currentBible,
          transport: client.transport,
          model,
          signal,
        }),
      );
      return;
    }

    if (action === "scene") {
      if (scenes.length === 0) return;
      const { inspection } = inspectSceneForEdits(analysis, sceneIndex, currentBible);
      if (inspection.requiresConfirmation) {
        setConflict({ kind: "scene", inspection, instruction });
        return;
      }
      await executeSceneRewrite("replace_all", undefined, currentBible);
      return;
    }

    if (action === "ending") {
      if (scenes.length === 0) return;
      const { inspection } = inspectEndingForEdits(analysis, endingFrom, currentBible);
      if (inspection.requiresConfirmation) {
        setConflict({ kind: "ending", inspection, instruction });
        return;
      }
      await executeEndingRewrite("replace_all", undefined, currentBible);
    }
  }

  function resolveConflict(choice: "preserve" | "replace" | "cancel") {
    const current = conflict;
    setConflict(null);
    if (!current || choice === "cancel") return;

    if (current.kind === "line" && current.lineId) {
      if (choice === "preserve") {
        setStatusMsg(t("aiNoUnmodifiedLines"));
        return;
      }
      void executeLineRewrite(current.lineId, current.instruction, true);
      return;
    }

    const mode: RewriteConflictMode = choice === "preserve" ? "preserve_manual" : "replace_all";
    if (current.kind === "scene") void executeSceneRewrite(mode, current.instruction);
    else if (current.kind === "ending") void executeEndingRewrite(mode, current.instruction);
  }

  const affectedEndingScenes =
    scenes.length > 0 ? scenes.slice(endingFrom).map((s) => `#${s.index + 1}`).join(", ") : "";

  const protectedCount = conflict
    ? conflict.inspection.modifiedLineIds.length + conflict.inspection.missingBaselineLineIds.length
    : 0;

  return (
    <div className="card panel" style={{ marginTop: 14 }}>
      <div className="row between wrap" style={{ marginBottom: 8 }}>
        <strong>{t("aiEditTitle")}</strong>
        <div className="seg" role="radiogroup" aria-label={t("aiEditTitle")}>
          {(
            [
              ["scene", "aiEditScene"],
              ["continue", "aiContinueStory"],
              ["ending", "aiRewriteEnding"],
            ] as const
          ).map(([k, labelKey]) => (
            <button
              key={k}
              type="button"
              role="radio"
              aria-checked={action === k}
              className={action === k ? "seg-item active" : "seg-item"}
              onClick={() => {
                setAction(k);
                setConflict(null);
              }}
            >
              {t(labelKey)}
            </button>
          ))}
        </div>
      </div>

      {action === "scene" && scenes.length > 0 && (
        <div className="row wrap" style={{ marginBottom: 8 }}>
          <label className="inline">
            <span>{t("aiSelectScene")}</span>
            <select
              aria-label={t("aiSelectScene")}
              value={sceneIndex}
              onChange={(e) => setSceneIndex(Number(e.target.value))}
            >
              {scenes.map((s) => {
                const loc = analysis.locations.find((l) => l.id === s.locationId)?.name ?? "?";
                return (
                  <option key={s.index} value={s.index}>
                    {t("sceneRow", { n: s.index + 1, loc, lines: s.lineIds.length, sec: s.durationSec })}
                  </option>
                );
              })}
            </select>
          </label>
        </div>
      )}

      {action === "continue" && (
        <div className="row wrap" style={{ marginBottom: 8 }}>
          <label className="inline">
            <span>{t("aiAddScenesCount")}</span>
            <input
              type="number"
              min={1}
              max={4}
              style={{ width: 72 }}
              aria-label={t("aiAddScenesCount")}
              value={addScenes}
              onChange={(e) => setAddScenes(Math.max(1, Math.min(4, Number(e.target.value) || 1)))}
            />
          </label>
        </div>
      )}

      {action === "ending" && scenes.length > 0 && (
        <div className="field" style={{ marginBottom: 8 }}>
          <label className="inline">
            <span>{t("aiFromScene")}</span>
            <select
              aria-label={t("aiFromScene")}
              value={endingFrom}
              onChange={(e) => setEndingFrom(Number(e.target.value))}
            >
              {scenes.map((s) => {
                const loc = analysis.locations.find((l) => l.id === s.locationId)?.name ?? "?";
                return (
                  <option key={s.index} value={s.index}>
                    #{s.index + 1} — {loc}
                  </option>
                );
              })}
            </select>
          </label>
          <small className="muted">{t("aiAffectedScenes", { list: affectedEndingScenes })}</small>
        </div>
      )}

      <div className="row wrap">
        <input
          style={{ flex: 1 }}
          value={instruction}
          aria-label={t("aiInstructionLabel")}
          placeholder={t("aiInstructionPlaceholder")}
          onChange={(e) => setInstruction(e.target.value)}
        />
        {busy ? (
          <button className="btn" onClick={() => abortRef.current?.abort()}>
            {t("genStop")}
          </button>
        ) : (
          <button
            className="btn primary"
            disabled={(action === "scene" || action === "ending") && scenes.length === 0}
            onClick={() => void onRunPrimary()}
          >
            {action === "scene"
              ? t("aiEditScene")
              : action === "continue"
                ? t("aiContinueStory")
                : t("aiRewriteEnding")}
          </button>
        )}
      </div>

      {busy && (
        <p className="muted small" role="status">
          {t("aiRunning")}
        </p>
      )}
      {statusMsg && !busy && (
        <p className="small" role="status">
          {statusMsg}
        </p>
      )}
      {errorMsg && (
        <p className="error" role="alert">
          {errorMsg}
        </p>
      )}

      {conflict && (
        <div className="notice" role="alert" style={{ marginTop: 10 }}>
          <strong>
            {conflict.inspection.status === "manual_edits"
              ? t("aiManualWarningTitle")
              : t("aiUnknownBaselineTitle")}
          </strong>
          <p className="small">
            {conflict.inspection.status === "manual_edits"
              ? t("aiManualWarningBody", { n: protectedCount })
              : t("aiUnknownBaselineBody", { n: protectedCount })}
          </p>
          <div className="row wrap" style={{ marginTop: 8 }}>
            <button className="btn" onClick={() => resolveConflict("preserve")}>
              {t("aiPreserveManual")}
            </button>
            <button className="btn primary" onClick={() => resolveConflict("replace")}>
              {t("aiConfirmReplace")}
            </button>
            <button className="btn" onClick={() => resolveConflict("cancel")}>
              {t("cancel")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
