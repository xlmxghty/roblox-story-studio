import { textClient } from "../platform/text";
import { ProjectCheck } from "./ProjectCheck";
import { YouTubeTab } from "./YouTubeTab";
import { useCallback, useEffect, useRef, useState } from "react";
import { AnalysisCancelled } from "../core/analysis/gemini";
import { EMOTIONS, type Emotion } from "../core/analysis/types";
import { generateStoryScript } from "../core/generator/engine";
import type { ChapterManifest } from "../core/chapters/types";
import type { StoryBibleState } from "../core/generator/types";
import { assertValidImage } from "../core/images";
import { basename, join } from "../core/fs";
import {
  CHARACTER_POSE_KEYS,
  filterRecognizedPoseFiles,
  isCharacterPoseKey,
  resolveCharacterPoseKey,
  type CharacterPoseKey,
} from "../core/poses";
import { importScriptFile } from "../core/textImport";
import type { Character, LoadedProject, ProjectData } from "../core/types";
import type { Key } from "../i18n";
import { useApp } from "./context";
import { isTransparentPng, loadCharacterImage, loadCharacterPosePackAssets } from "./characterImage";
import { useProjectImage } from "./hooks";
import { Segmented } from "./Segmented";
import { baseName } from "./NewProjectScreen";
import { AnalysisTab } from "./AnalysisTab";
import { AudioTab } from "./AudioTab";
import { BackgroundsTab } from "./BackgroundsTab";
import { ChaptersTab } from "./ChaptersTab";
import { VideoTab } from "./VideoTab";

type SaveState = "saved" | "saving" | "unsaved" | "error";

const POSE_NAME_KEY: Record<CharacterPoseKey, Key> = {
  neutral: "poseName_neutral",
  speaking: "poseName_speaking",
  angry: "poseName_angry",
  confused: "poseName_confused",
  surprised: "poseName_surprised",
  pointing: "poseName_pointing",
  sad: "poseName_sad",
  thinking: "poseName_thinking",
  hello: "poseName_hello",
};

const EMOTION_LABEL_KEY: Record<Emotion, Key> = {
  neutral: "emoNeutral",
  happy: "emoHappy",
  sad: "emoSad",
  angry: "emoAngry",
  surprised: "emoSurprised",
  scared: "emoScared",
  excited: "emoExcited",
  thoughtful: "emoThoughtful",
};

function CharacterCard(props: {
  dir: string;
  c: Character;
  onRename: (name: string) => void;
  onCutout: (clear: boolean) => void;
  onImportPoseFolder: () => void;
  onClearPosePack: () => void;
  onUpdatePoseSettings: (patch: {
    fixedPose?: CharacterPoseKey | null;
    emotionOverride?: { emotion: Emotion; pose: CharacterPoseKey | null };
    resetManual?: boolean;
  }) => void;
  onReplace: () => void;
  onRemove: () => void;
}) {
  const { t, repo } = useApp();
  const { c } = props;
  const posePack = c.posePack;
  const availablePoses = CHARACTER_POSE_KEYS.filter((k) => Boolean(posePack?.poses[k]));
  const originalUrl = useProjectImage(props.dir, c.cutout ? undefined : c.image.file, c.image.mime);
  const [cutoutPreview, setCutoutPreview] = useState<string | null>(null);
  const [poseUrls, setPoseUrls] = useState<Partial<Record<CharacterPoseKey, string>>>({});
  const [inspectedPose, setInspectedPose] = useState<CharacterPoseKey | null>(null);

  useEffect(() => {
    if (!c.cutout) return;
    let alive = true;
    let revoke: (() => void) | undefined;
    setCutoutPreview(null);
    void loadCharacterImage(repo, props.dir, c).then((handle) => {
      if (!alive) return handle.revoke();
      revoke = handle.revoke;
      setCutoutPreview(handle.asset.element.src);
    }).catch(() => { /* Both images unavailable. */ });
    return () => {
      alive = false;
      revoke?.();
    };
  }, [repo, props.dir, c]);

  useEffect(() => {
    if (!posePack || availablePoses.length === 0) {
      setPoseUrls({});
      setInspectedPose(null);
      return;
    }
    let alive = true;
    let revokeAll: (() => void) | undefined;
    void loadCharacterPosePackAssets(repo, props.dir, c)
      .then((handle) => {
        if (!alive) {
          handle.revokeAll();
          return;
        }
        revokeAll = handle.revokeAll;
        const urls: Partial<Record<CharacterPoseKey, string>> = {};
        for (const k of CHARACTER_POSE_KEYS) {
          const asset = handle.poses[k];
          if (asset) urls[k] = asset.element.src;
        }
        setPoseUrls(urls);
      })
      .catch(() => {
        if (alive) setPoseUrls({});
      });
    return () => {
      alive = false;
      revokeAll?.();
    };
  }, [repo, props.dir, c, posePack, availablePoses.length]);

  useEffect(() => {
    if (inspectedPose && !posePack?.poses[inspectedPose]) {
      setInspectedPose(null);
    }
  }, [inspectedPose, posePack]);

  const baseUrl = c.cutout ? cutoutPreview : originalUrl;
  const defaultCardPose: CharacterPoseKey | null = posePack
    ? posePack.fixedPose && posePack.poses[posePack.fixedPose]
      ? posePack.fixedPose
      : posePack.poses.neutral
        ? "neutral"
        : posePack.poses.speaking
          ? "speaking"
          : (availablePoses[0] ?? null)
    : null;
  const activePoseKey = inspectedPose && posePack?.poses[inspectedPose] ? inspectedPose : defaultCardPose;
  const url = (activePoseKey ? poseUrls[activePoseKey] : undefined) ?? baseUrl;

  const [name, setName] = useState(c.name);
  useEffect(() => setName(c.name), [c.name]);
  const commit = () => {
    if (name.trim() !== c.name) props.onRename(name);
  };

  const hasManualPoseSettings = Boolean(
    posePack && (posePack.fixedPose || (posePack.overrides && Object.keys(posePack.overrides).length > 0)),
  );

  return (
    <div className="card char-card" data-testid={`char-card-${c.id}`}>
      <div className="char-img">{url && <img src={url} alt={c.name} />}</div>
      <div className="card-body">
        <input
          value={name}
          aria-label={t("characterNamePlaceholder")}
          onChange={(e) => setName(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        />
        <p className="muted small">
          {t("imageInfo", { type: c.image.mime.replace("image/", "").toUpperCase(), kb: Math.max(1, Math.round(c.image.bytes / 1024)) })}
        </p>
        {c.previousImages.length > 0 && <p className="muted small">{t("previousImagesKept", { n: c.previousImages.length })}</p>}
        {c.cutout && <p className="small">PNG · {c.cutout.originalName}</p>}

        {posePack && availablePoses.length > 0 && (
          <div className="pose-pack-box" data-testid={`pose-pack-${c.id}`}>
            <div className="row wrap" style={{ marginTop: 4 }}>
              <span className="badge">{t("posePackSummary", { count: availablePoses.length })}</span>
              {posePack.folderName && (
                <span className="badge muted">{t("posePackFolderBadge", { folder: posePack.folderName })}</span>
              )}
            </div>

            <div className="pose-thumb-grid" role="list" aria-label={t("posePackSummary", { count: availablePoses.length })}>
              {availablePoses.map((poseKey) => {
                const thumbUrl = poseUrls[poseKey];
                const isCurrent = activePoseKey === poseKey;
                return (
                  <button
                    key={poseKey}
                    type="button"
                    className={isCurrent ? "pose-thumb active" : "pose-thumb"}
                    title={t(POSE_NAME_KEY[poseKey])}
                    aria-pressed={isCurrent}
                    onClick={() => setInspectedPose((prev) => (prev === poseKey ? null : poseKey))}
                  >
                    <span className="pose-thumb-img">
                      {thumbUrl ? <img src={thumbUrl} alt={poseKey} /> : <span className="small muted">PNG</span>}
                    </span>
                    <span className="pose-thumb-label">{poseKey}</span>
                  </button>
                );
              })}
            </div>

            <label className="field" style={{ marginBottom: 8, marginTop: 6 }}>
              <span className="small">{t("poseModeLabel")}</span>
              <select
                aria-label={`${t("poseModeLabel")}: ${c.name}`}
                value={posePack.fixedPose ?? ""}
                onChange={(e) => {
                  const val = e.target.value;
                  props.onUpdatePoseSettings({ fixedPose: isCharacterPoseKey(val) ? val : null });
                }}
              >
                <option value="">{t("poseModeAuto")}</option>
                {availablePoses.map((poseKey) => (
                  <option key={poseKey} value={poseKey}>
                    {t("poseFixedPrefix", { pose: poseKey })}
                  </option>
                ))}
              </select>
            </label>

            <details className="pose-details">
              <summary>{t("posePackManageSummary", { count: availablePoses.length })}</summary>
              <div className="pose-emotion-list">
                {EMOTIONS.map((emo) => {
                  const packWithoutOverride = {
                    ...posePack,
                    fixedPose: null,
                    overrides: undefined,
                  };
                  const autoResolved = resolveCharacterPoseKey({ posePack: packWithoutOverride }, { isSpeaking: true, emotion: emo });
                  const autoLabel = autoResolved ?? t("poseFallbackBase");
                  const currentOverride = posePack.overrides?.[emo] ?? "";
                  return (
                    <label key={emo} className="pose-emotion-row">
                      <span className="small">{t(EMOTION_LABEL_KEY[emo])}</span>
                      <select
                        aria-label={`${t("poseEmotionMapTitle")} ${c.name}: ${t(EMOTION_LABEL_KEY[emo])}`}
                        value={currentOverride}
                        disabled={Boolean(posePack.fixedPose)}
                        onChange={(e) => {
                          const v = e.target.value;
                          props.onUpdatePoseSettings({
                            emotionOverride: { emotion: emo, pose: isCharacterPoseKey(v) ? v : null },
                          });
                        }}
                      >
                        <option value="">{t("poseAutoOption", { resolved: autoLabel })}</option>
                        {availablePoses.map((poseKey) => (
                          <option key={poseKey} value={poseKey}>
                            {poseKey}
                          </option>
                        ))}
                      </select>
                    </label>
                  );
                })}
              </div>
              {hasManualPoseSettings && (
                <button
                  type="button"
                  className="btn"
                  style={{ marginTop: 8 }}
                  onClick={() => props.onUpdatePoseSettings({ resetManual: true })}
                >
                  {t("poseResetManualBtn")}
                </button>
              )}
            </details>
          </div>
        )}

        <div className="row" style={{ flexWrap: "wrap" }}>
          <button className="btn" onClick={props.onImportPoseFolder}>
            {posePack ? t("replacePoseFolder") : t("importPoseFolder")}
          </button>
          {posePack && (
            <button className="btn" onClick={props.onClearPosePack}>
              {t("clearPosePack")}
            </button>
          )}
          <button className="btn" onClick={() => props.onCutout(false)}>{t("importCutout")}</button>
          {c.cutout && <button className="btn" onClick={() => props.onCutout(true)}>{t("useOriginal")}</button>}
          <button className="btn" onClick={props.onReplace}>
            {t("replaceImage")}
          </button>
          <button className="btn" onClick={props.onRemove}>
            {t("remove")}
          </button>
        </div>
      </div>
    </div>
  );
}

const route = ["script", "characters", "analysis", "backgrounds", "audio", "video", "shorts", "youtube"] as const;
type Stage = typeof route[number];

export function ProjectScreen(props: {
  dir: string;
  initialTab?: "video";
  initialVideoMode?: "trailer";
  onBack: () => void;
  onOpenSettings?: () => void;
}) {
  const { repo, platform, t, err, confirm } = useApp();
  const client = textClient(platform, () => !!resumeAbort.current?.signal.aborted);
  const { dir } = props;
  const [project, setProject] = useState<LoadedProject | null>(null);
  const [data, setData] = useState<ProjectData | null>(null);
  const [text, setText] = useState("");
  const [tab, setTab] = useState<"script" | "chapters" | "analysis" | "backgrounds" | "audio" | "video" | "characters" | "youtube">(
    props.initialTab ?? "script",
  );
  const [guided, guide] = useState(false);
  const [videoMode, changeMode] = useState<"full" | "trailer" | "factory">(props.initialVideoMode ?? "full");
  const restored = useRef(false);
  const stage: Stage = tab === "video" && videoMode !== "full" ? "shorts" : tab === "chapters" ? "script" : tab;
  const step = route.indexOf(stage);
  function visit(target: Stage) {
    if (target === "shorts" || target === "video") {
      changeMode(target === "shorts" ? "trailer" : "full");
      setTab("video");
    } else setTab(target);
  }
  useEffect(() => {
    if (guided && data && tab !== "chapters") platform.settings.set("guide.v1." + data.id, stage);
  }, [guided, data?.id, stage, tab, platform]);
  const [save, setSave] = useState<SaveState>("saved");
  const [message, setMessage] = useState<string | null>(null);
  const [poseNotice, setPoseNotice] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [bibleState, setBibleState] = useState<StoryBibleState | null>(null);
  const [chapterManifest, setChapterManifest] = useState<ChapterManifest | null>(null);
  const [voiceChapterReq, setVoiceChapterReq] = useState<number | null>(null);
  const [bibleCorrupt, setBibleCorrupt] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);
  const [resumeNeedsKey, setResumeNeedsKey] = useState(false);
  const [analysisRev, setAnalysisRev] = useState(0);
  const [audioProgress, setAudioProgress] = useState<{ done: number; total: number } | null>(null);
  const [pendingArt, setPendingArt] = useState<Record<string, string>>({});
  const [audioBusy, setAudioBusy] = useState(false);

  const pending = useRef<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const resumeAbort = useRef<AbortController | null>(null);

  useEffect(() => {
    let alive = true;
    Promise.all([
      repo.load(dir),
      repo.loadStoryBible(dir),
      repo.loadChapterManifest(dir).catch(() => null),
      platform.fs.exists(join(dir, "script/story-bible.json")).catch(() => false),
    ])
      .then(([p, bState, chapMf, bibleExists]) => {
        if (!alive) return;
        if (!restored.current) {
          restored.current = true;
          const saved = platform.settings.get("guide.v1." + p.data.id);
          const resume = route.find(item => item === saved);
          if (resume && !props.initialTab) {
            guide(true);
            visit(resume);
          }
        }
        setProject(p);
        setData(p.data);
        setText(p.scriptText);
        setTitle(p.data.name);
        setBibleState(bState);
        setChapterManifest(chapMf);
        setBibleCorrupt(bibleExists && bState === null);
      })
      .catch((e) => alive && setMessage(err(e)));
    return () => {
      alive = false;
      resumeAbort.current?.abort();
    };
  }, [repo, platform, dir, err]);

  const flush = useCallback(async () => {
    window.clearTimeout(timer.current);
    const value = pending.current;
    if (value === null) return;
    pending.current = null;
    setSave("saving");
    try {
      const d = await repo.saveScript(dir, value);
      setData(d);
      setSave(pending.current === null ? "saved" : "unsaved");
    } catch (e) {
      pending.current = pending.current ?? value;
      setSave("error");
      setMessage(t("saveFailed", { msg: err(e) }));
    }
  }, [repo, dir, t, err]);

  // Never lose typed text: flush when leaving the screen or the window.
  useEffect(() => {
    const onHide = () => void flush();
    window.addEventListener("blur", onHide);
    window.addEventListener("beforeunload", onHide);
    return () => {
      window.removeEventListener("blur", onHide);
      window.removeEventListener("beforeunload", onHide);
      void flush();
    };
  }, [flush]);

  const onTextChange = (value: string) => {
    setText(value);
    pending.current = value;
    setSave("unsaved");
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void flush(), platform.autosaveMs);
  };

  const guard = async <T,>(job: () => Promise<T>): Promise<T | undefined> => {
    setMessage(null);
    try {
      return await job();
    } catch (e) {
      setMessage(err(e));
      return undefined;
    }
  };

  async function importScript() {
    await guard(async () => {
      const [file] = await platform.pickFiles("script", false);
      if (!file) return;
      const res = await importScriptFile(file.name, file.bytes);
      if (text.trim() !== "" && !(await confirm(t("replaceScriptConfirm")))) return;
      window.clearTimeout(timer.current);
      pending.current = null;
      setText(res.text);
      setSave("saving");
      setData(await repo.saveScript(dir, res.text, { source: res.source, original: file }));
      setSave("saved");
    });
  }

  async function addImages() {
    await guard(async () => {
      const files = await platform.pickFiles("images", true);
      for (const f of files) {
        assertValidImage(f.name, f.bytes);
        setData(await repo.addCharacter(dir, baseName(f.name), f));
      }
    });
  }

  async function changeCutout(c: Character, clear: boolean) {
    await guard(async () => {
      const file = clear ? null : (await platform.pickFiles("images", false))[0];
      if (file === undefined) return;
      if (file && (assertValidImage(file.name, file.bytes).ext !== "png" ||
          !(await isTransparentPng(file.bytes).catch(() => false)))) {
        setMessage(t("invalidCutout"));
        return;
      }
      setData(await repo.setCharacterCutout(dir, c.id, file));
    });
  }

  async function importPoseFolder(c: Character) {
    await guard(async () => {
      setPoseNotice(null);
      const picked = platform.pickPoseFolder
        ? await platform.pickPoseFolder()
        : await (async () => {
            const files = await platform.pickFiles("images", true);
            return files.length > 0 ? { folderName: "", files } : null;
          })();
      if (!picked) return;

      const { recognized } = filterRecognizedPoseFiles(picked.files);
      if (recognized.length === 0) {
        setMessage(t("poseFolderEmpty"));
        return;
      }

      const validFiles: typeof picked.files = [];
      let skipped = 0;
      for (const { file } of recognized) {
        try {
          if (
            assertValidImage(file.name, file.bytes).ext === "png" &&
            (await isTransparentPng(file.bytes).catch(() => false))
          ) {
            validFiles.push({ name: basename(file.name), bytes: file.bytes });
          } else {
            skipped += 1;
          }
        } catch {
          skipped += 1;
        }
      }

      if (validFiles.length === 0) {
        setMessage(t("poseFolderEmpty"));
        return;
      }

      setData(
        await repo.setCharacterPosePack(dir, c.id, {
          folderName: picked.folderName,
          files: validFiles,
        }),
      );
      if (skipped > 0) {
        setPoseNotice(t("poseFolderSkippedNotice", { imported: validFiles.length, skipped }));
      }
    });
  }

  async function clearPosePack(c: Character) {
    if (!(await confirm(t("clearPosePackConfirm", { name: c.name })))) return;
    await guard(async () => {
      setPoseNotice(null);
      setData(await repo.setCharacterPosePack(dir, c.id, null));
    });
  }

  async function updatePoseSettings(
    c: Character,
    patch: {
      fixedPose?: CharacterPoseKey | null;
      emotionOverride?: { emotion: Emotion; pose: CharacterPoseKey | null };
      resetManual?: boolean;
    },
  ) {
    await guard(async () => {
      setData(await repo.updateCharacterPoseSettings(dir, c.id, patch));
    });
  }

  async function replaceImage(c: Character) {
    await guard(async () => {
      const [f] = await platform.pickFiles("images", false);
      if (!f) return;
      assertValidImage(f.name, f.bytes);
      setData(await repo.replaceCharacterImage(dir, c.id, f));
    });
  }

  async function removeCharacter(c: Character) {
    if (!(await confirm(t("removeCharacterConfirm", { name: c.name })))) return;
    await guard(async () => setData(await repo.removeCharacter(dir, c.id)));
  }

  async function resumeGeneration() {
    if (!bibleState || !data) return;
    if (client.mismatch(bibleState)) return setResumeError(t("providerMismatch"));
    setResumeError(null);
    setResumeNeedsKey(false);
    await flush();

    const hasKey = await client.ready().catch(() => false);
    if (!hasKey) {
      setResumeNeedsKey(true);
      setResumeError((client.chat ? t("chatSetup") : t("genNoKeyNotice")));
      return;
    }

    const loaded = await repo.load(dir);
    const existingAnalysis = await repo.loadAnalysis(dir);
    const hasCompleted = bibleState.completedScenes.length > 0;
    if (hasCompleted && !existingAnalysis) {
      setResumeError(t("genResumeMissingAnalysis"));
      return;
    }
    if (hasCompleted && existingAnalysis && existingAnalysis.basedOnScriptSha256 !== loaded.data.script.textSha256) {
      setResumeError(t("genResumeMismatch"));
      return;
    }

    const ctrl = new AbortController();
    resumeAbort.current = ctrl;
    setResuming(true);
    try {
      const model = client.model;
      await generateStoryScript({
        bible: bibleState.bible,
        transport: client.transport,
        model,
        signal: ctrl.signal,
        resumeFrom: hasCompleted && existingAnalysis ? { analysis: existingAnalysis, state: bibleState } : undefined,
        onBatchComplete: async (snap) => {
          const updated = await repo.saveGeneratedSnapshot(dir, snap.scriptText, snap.analysis, snap.state);
          setData(updated);
          setText(snap.scriptText);
          setBibleState(snap.state);
          setAnalysisRev((r) => r + 1);
        },
        onInterrupted: async (snap) => {
          const updated = await repo.saveGeneratedSnapshot(dir, snap.scriptText, snap.analysis, snap.state);
          setData(updated);
          setText(snap.scriptText);
          setBibleState(snap.state);
          setAnalysisRev((r) => r + 1);
        },
      });
    } catch (e) {
      if (!(e instanceof AnalysisCancelled)) setResumeError(err(e));
    } finally {
      setResuming(false);
      resumeAbort.current = null;
    }
  }

  async function back() {
    resumeAbort.current?.abort();
    await flush();
    props.onBack();
  }

  if (!data || !project) {
    return <section>{message ? <p className="error">{message}</p> : null}<button className="btn" onClick={props.onBack}>{t("back")}</button></section>;
  }

  const labels = [t("tabScript"), t("tabCharacters"), t("tabAnalysis"), t("tabBackgrounds"), t("tabAudio"), t("tabVideo"), "Shorts", "YouTube"];
  const saveLabel =
    save === "saved" ? t("saved") : save === "saving" ? t("saving") : save === "unsaved" ? t("unsaved") : t("saveFailed", { msg: "" });

  return (
    <section>
      <header className="project-head">
        <button className="btn" onClick={() => void back()}>
          ← {t("back")}
        </button>
        <input
          className="title-input"
          value={title}
          aria-label={t("fieldName")}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={() => title.trim() !== data.name && void guard(async () => setData(await repo.updateSettings(dir, { name: title })))}
        />
        <span className={`save-state ${save}`} role="status">
          {saveLabel}
        </span>
        <button className="btn" onClick={() => void platform.revealInFinder(join(dir, "project.json"))}>
          {t("showInFinder")}
        </button>
      </header>

      <div className="row wrap settings-row">
        <Segmented
          label={t("fieldLanguage")}
          value={data.language}
          onChange={(language) => void guard(async () => setData(await repo.updateSettings(dir, { language })))}
          options={[
            { value: "ru", label: t("langRu") },
            { value: "en", label: t("langEn") },
          ]}
        />
        <Segmented
          label={t("fieldFormat")}
          value={data.format}
          onChange={(format) => void guard(async () => setData(await repo.updateSettings(dir, { format })))}
          options={[
            { value: "16:9", label: "16:9" },
            { value: "9:16", label: "9:16" },
          ]}
        />
      </div>

      {project.recovered && <p className="notice">{t("recoveredNotice")}</p>}
      {bibleCorrupt && <p className="notice" role="alert">{t("genResumeCorrupt")}</p>}
      {chapterManifest &&
        chapterManifest.chapters.some((c) => c.status !== "completed") &&
        tab !== "chapters" && (
          <div className="notice resume-banner" role="status">
            <span>
              {t("chapResumeBanner", {
                done: chapterManifest.chapters.filter((c) => c.status === "completed").length,
                total: chapterManifest.chapters.length,
              })}
            </span>
            <button className="btn primary" onClick={() => setTab("chapters")}>
              {t("tabChapters")}
            </button>
          </div>
        )}
      {!chapterManifest &&
        bibleState &&
        (bibleState.status === "in_progress" || bibleState.status === "failed" || bibleState.status === "cancelled") &&
        bibleState.completedScenes.length < bibleState.bible.scenes.length && (
          <div className="notice resume-banner" role="status">
            <span>
              {resuming
                ? t("genResumeRunning", { done: bibleState.completedScenes.length, total: bibleState.bible.scenes.length })
                : t("genResumeBanner", { done: bibleState.completedScenes.length, total: bibleState.bible.scenes.length })}
            </span>
            <div className="row">
              {resuming ? (
                <button className="btn" onClick={() => resumeAbort.current?.abort()}>
                  {t("genStop")}
                </button>
              ) : (
                <button className="btn primary" onClick={() => void resumeGeneration()}>
                  {t("genContinue")}
                </button>
              )}
            </div>
          </div>
        )}
      {resumeError && (
        <div className="row between">
          <p className="error" role="alert">
            {resumeError}
          </p>
          {resumeNeedsKey && props.onOpenSettings && (
            <button className="btn primary" onClick={props.onOpenSettings}>
              {t("genOpenSettings")}
            </button>
          )}
        </div>
      )}
      {message && <p className="error" role="alert">{message}</p>}
      {poseNotice && <p className="notice" role="status">{poseNotice}</p>}

      <div className="row wrap" style={{ marginBottom: 8 }}>
        <button className="btn" aria-pressed={guided} onClick={() => {
          if (guided) platform.settings.set("guide.v1." + data.id, "");
          guide(!guided);
        }}>{t("guideMode")}</button>
        {guided && <>
          <strong role="status">{step + 1}/{route.length} · {labels[step]}</strong>
          {step > 0 && <button className="btn" onClick={() => visit(route[step - 1]!)}>← {labels[step - 1]}</button>}
          {step + 1 < route.length && <button className="btn primary" onClick={() => visit(route[step + 1]!)}>
            {t("guideNext")} · {labels[step + 1]} →
          </button>}
        </>}
      </div>
      {save === "saved" && !resuming && (
        <ProjectCheck key={tab} dir={dir} data={data} hasText={!!text.trim()} navigate={visit} running={audioBusy} />
      )}
      {audioBusy && tab !== "audio" && (
        <div className="notice row between wrap" data-testid="live-tts">
          <span role="status">{t("tabAudio")} · {audioProgress?.total ? t("audioProgress", audioProgress) : "…"}</span>
          <button className="btn" onClick={() => setTab("audio")}>{t("openRunningQueue")}</button>
        </div>
      )}
      <nav className="tabs" role="tablist">
        <button role="tab" aria-selected={tab === "script"} className={tab === "script" ? "tab active" : "tab"} onClick={() => setTab("script")}>
          {t("tabScript")}
        </button>
        {(chapterManifest !== null || data.contentMode === "long_20m" || data.contentMode === "long_40m") && (
          <button role="tab" aria-selected={tab === "chapters"} className={tab === "chapters" ? "tab active" : "tab"} onClick={() => setTab("chapters")}>
            {t("tabChapters")} ({chapterManifest?.chapters.length ?? (data.contentMode === "long_40m" ? 8 : 4)})
          </button>
        )}
        <button role="tab" aria-selected={tab === "analysis"} className={tab === "analysis" ? "tab active" : "tab"} onClick={() => setTab("analysis")}>
          {t("tabAnalysis")}
        </button>
        <button role="tab" aria-selected={tab === "backgrounds"} className={tab === "backgrounds" ? "tab active" : "tab"} onClick={() => setTab("backgrounds")}>
          {t("tabBackgrounds")}
        </button>
        <button role="tab" aria-selected={tab === "audio"} className={tab === "audio" ? "tab active" : "tab"} onClick={() => setTab("audio")}>
          {t("tabAudio")}
        </button>
        <button role="tab" aria-selected={tab === "video"} className={tab === "video" ? "tab active" : "tab"} onClick={() => visit("video")}>
          {t("tabVideo")}
        </button>
        <button role="tab" aria-selected={tab === "youtube"} className={tab === "youtube" ? "tab active" : "tab"} onClick={() => setTab("youtube")}>YouTube</button>
        <button role="tab" aria-selected={tab === "characters"} className={tab === "characters" ? "tab active" : "tab"} onClick={() => setTab("characters")}>
          {t("tabCharacters")} ({data.characters.length})
        </button>
      </nav>

      {tab === "script" && (
        <div className="field">
          <div className="row between">
            <small className="muted">{t("scriptStats", { n: [...text].length })}</small>
            <button className="btn" onClick={() => void importScript()}>
              {t("importScript")}
            </button>
          </div>
          <textarea rows={22} value={text} onChange={(e) => onTextChange(e.target.value)} aria-label={t("fieldScript")} placeholder={t("scriptPlaceholder")} />
        </div>
      )}

      {tab === "chapters" && (
        <ChaptersTab
          dir={dir}
          data={data}
          onProjectUpdated={(nextData, nextScript, nextBible, nextChapters) => {
            setData(nextData);
            setText(nextScript);
            setBibleState(nextBible);
            setChapterManifest(nextChapters);
            setAnalysisRev((r) => r + 1);
          }}
          onVoiceChapter={(chapterIdx) => {
            setVoiceChapterReq(chapterIdx);
            setTab("audio");
          }}
          onOpenSettings={props.onOpenSettings}
        />
      )}

      {tab === "analysis" && (
        <AnalysisTab brief={bibleState?.bible.params.qualityBrief} key={analysisRev} dir={dir} data={data} flushScript={flush} onData={setData} onScriptText={setText} />
      )}

      <div hidden={tab !== "youtube"}>
        <YouTubeTab key={dir} dir={dir} data={data} script={text} bible={bibleState?.bible} active={tab === "youtube"} />
      </div>
      {tab === "backgrounds" && <BackgroundsTab brief={bibleState?.bible.params.qualityBrief} key={analysisRev} dir={dir} format={data.format}
        pendingArt={pendingArt} onPending={(key, prompt) => setPendingArt(prev => {
          const next = { ...prev };
          if (prompt === null) delete next[key];
          else next[key] = prompt;
          return next;
        })} />}

      {(tab === "audio" || audioBusy) && (
        <div hidden={tab !== "audio"} style={tab === "audio" ? undefined : { display: "none" }}>
          <AudioTab
            key={analysisRev}
            dir={dir}
            voiceChapterRequest={voiceChapterReq}
            onVoiceChapterHandled={() => setVoiceChapterReq(null)}
            onOpenSettings={props.onOpenSettings}
            avatars={data.characters}
            onProgressChange={setAudioProgress}
            onBusyChange={setAudioBusy}
          />
        </div>
      )}

      {tab === "video" && (
        <VideoTab
          key={analysisRev}
          dir={dir}
          data={data}
          onData={setData}
          initialMode={videoMode}
          onModeChange={changeMode}
          onNavigateTab={setTab}
        />
      )}

      {tab === "characters" && (
        <div>
          <div className="row end">
            <button className="btn primary" onClick={() => void addImages()}>
              + {t("addImages")}
            </button>
          </div>
          {data.characters.length === 0 && <p className="muted">{t("noCharacters")}</p>}
          <div className="grid">
            {data.characters.map((c) => (
              <CharacterCard
                key={c.id}
                dir={dir}
                c={c}
                onRename={(name) => void guard(async () => setData(await repo.renameCharacter(dir, c.id, name)))}
                onCutout={(clear) => void changeCutout(c, clear)}
                onImportPoseFolder={() => void importPoseFolder(c)}
                onClearPosePack={() => void clearPosePack(c)}
                onUpdatePoseSettings={(patch) => void updatePoseSettings(c, patch)}
                onReplace={() => void replaceImage(c)}
                onRemove={() => void removeCharacter(c)}
              />
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
