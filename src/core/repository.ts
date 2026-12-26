import { basename, join, readText, writeBytesAtomic, writeText, type FileSystem } from "./fs";
import { sha256Hex } from "./hash";
import { assertValidImage } from "./images";
import { scriptExtension } from "./textImport";
import type { Analysis, Emotion } from "./analysis/types";
import {
  CHARACTER_POSE_KEYS,
  filterRecognizedPoseFiles,
  isCharacterPoseKey,
  type CharacterEmotionPoseOverrides,
  type CharacterPoseFiles,
  type CharacterPoseKey,
} from "./poses";
import type { AudioManifest } from "./audio/types";
import type { AudioQueueState } from "./audio/queue";
import type { BackgroundManifest } from "./backgrounds/types";
import type { ChapterManifest } from "./chapters/types";
import type { StoryBibleState } from "./generator/types";
import type { ShortsManifest } from "./shorts/types";
import {
  AppError,
  SCHEMA_VERSION,
  type Character,
  type CharacterImage,
  type ContentMode,
  type Lang,
  type LoadedProject,
  type PickedFile,
  type ProjectData,
  type ProjectSummary,
  type SceneReaction,
  type ScriptSource,
  type VideoFormat,
} from "./types";

const PROJECT_FILE = "project.json";
const STORY_FILE = "script/story.txt";
const ANALYSIS_FILE = "script/analysis.json";
const BIBLE_FILE = "script/story-bible.json";
const CHAPTERS_MANIFEST_FILE = "script/chapters-manifest.json";
const AUDIO_MANIFEST_FILE = "audio/manifest.json";
const AUDIO_QUEUE_FILE = "audio/queue.json";
const AUDIO_LINES_DIR = "audio/lines";
const BACKGROUNDS_DIR = "backgrounds";
const BACKGROUNDS_MANIFEST_FILE = "backgrounds/manifest.json";
const SHORTS_DIR = "shorts";
const SHORTS_MANIFEST_FILE = "shorts/manifest.json";
const SUBTITLES_DIR = "subtitles";
/** Folders created for every project. Later stages fill them; creating them now fixes the layout. */
const SUBDIRS = [
  "script",
  "characters/originals",
  "characters/cutouts",
  "characters/poses",
  "backgrounds",
  "audio",
  "subtitles",
  "scenes",
  "renders",
  "cache",
];

export interface NewProjectInput {
  name: string;
  language: Lang;
  format: VideoFormat;
  contentMode?: ContentMode;
  scriptText: string;
  scriptSource: ScriptSource;
  /** The imported .txt/.docx, copied into the project untouched. */
  scriptOriginal?: PickedFile;
  characters: { name: string; file: PickedFile }[];
}

export interface RepoOptions {
  now?: () => Date;
  newId?: () => string;
}

export function slugify(name: string): string {
  const s = name
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}]+/gu, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return s.length > 0 ? s : "Project";
}

function isProjectData(x: unknown): x is ProjectData {
  if (typeof x !== "object" || x === null) return false;
  const o = x as Record<string, unknown>;
  return (
    typeof o.schemaVersion === "number" &&
    typeof o.id === "string" &&
    typeof o.name === "string" &&
    (o.language === "ru" || o.language === "en") &&
    (o.format === "16:9" || o.format === "9:16") &&
    typeof o.createdAt === "string" &&
    typeof o.updatedAt === "string" &&
    typeof o.script === "object" &&
    o.script !== null &&
    Array.isArray(o.characters)
  );
}

function isAnalysis(x: unknown): x is Analysis {
  if (typeof x !== "object" || x === null) return false;
  const o = x as Record<string, unknown>;
  return o.version === 1 && Array.isArray(o.characters) && Array.isArray(o.locations) && Array.isArray(o.lines) && typeof o.basedOnScriptSha256 === "string";
}

function isStoryBibleState(x: unknown): x is StoryBibleState {
  if (typeof x !== "object" || x === null) return false;
  const o = x as Record<string, unknown>;
  return o.version === 1 && typeof o.bible === "object" && o.bible !== null && Array.isArray(o.completedScenes) && Array.isArray(o.rollingSummary);
}

function isAudioManifest(x: unknown): x is AudioManifest {
  if (typeof x !== "object" || x === null) return false;
  const o = x as Record<string, unknown>;
  return (
    o.version === 1 &&
    typeof o.model === "string" &&
    typeof o.characterVoices === "object" &&
    o.characterVoices !== null &&
    typeof o.lines === "object" &&
    o.lines !== null &&
    typeof o.timing === "object" &&
    o.timing !== null
  );
}

function isAudioQueueState(x: unknown): x is AudioQueueState {
  if (typeof x !== "object" || x === null) return false;
  const o = x as Record<string, unknown>;
  return (
    o.version === 1 &&
    typeof o.queueId === "string" &&
    (o.mode === "all" || o.mode === "missing_or_stale") &&
    Array.isArray(o.lineIds) &&
    Array.isArray(o.completedLineIds) &&
    Array.isArray(o.pendingLineIds) &&
    typeof o.status === "string"
  );
}

function isBackgroundManifest(x: unknown): x is BackgroundManifest {
  if (typeof x !== "object" || x === null) return false;
  const o = x as Record<string, unknown>;
  return o.version === 1 && typeof o.locations === "object" && o.locations !== null && typeof o.updatedAt === "string";
}

function isChapterManifest(x: unknown): x is ChapterManifest {
  if (typeof x !== "object" || x === null) return false;
  const o = x as Record<string, unknown>;
  return (
    o.version === 1 &&
    (o.mode === "long_20m" || o.mode === "long_40m") &&
    Array.isArray(o.chapters) &&
    typeof o.worldMemory === "object" &&
    o.worldMemory !== null &&
    typeof o.updatedAt === "string"
  );
}

function isShortsManifest(x: unknown): x is ShortsManifest {
  if (typeof x !== "object" || x === null) return false;
  const o = x as Record<string, unknown>;
  return o.version === 1 && Array.isArray(o.plans) && typeof o.updatedAt === "string";
}

export class ProjectRepository {
  private queues = new Map<string, Promise<unknown>>();
  private now: () => Date;
  private newId: () => string;

  constructor(
    private fs: FileSystem,
    readonly root: string,
    opts: RepoOptions = {},
  ) {
    this.now = opts.now ?? (() => new Date());
    this.newId = opts.newId ?? (() => crypto.randomUUID());
  }

  private iso(): string {
    return this.now().toISOString();
  }

  /** Serializes all writes to one project so autosave and edits never interleave. */
  private enqueue<T>(dir: string, job: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(dir) ?? Promise.resolve();
    const next = prev.then(job, job);
    this.queues.set(
      dir,
      next.catch(() => undefined),
    );
    return next;
  }

  // ---------- reading ----------

  async list(): Promise<ProjectSummary[]> {
    if (!(await this.fs.exists(this.root))) return [];
    const entries = await this.fs.list(this.root);
    const out: ProjectSummary[] = [];
    for (const e of entries) {
      if (!e.isDirectory) continue;
      const dir = join(this.root, e.name);
      try {
        const { data, recovered } = await this.readMeta(dir);
        const summary: ProjectSummary = {
          dir,
          id: data.id,
          name: data.name,
          language: data.language,
          format: data.format,
          status: data.status,
          updatedAt: data.updatedAt,
          characterCount: data.characters.length,
          thumbnail: data.characters[0]?.image.file,
          recovered,
        };
        if (data.contentMode !== undefined) summary.contentMode = data.contentMode;
        out.push(summary);
      } catch {
        // Not a project folder (or unreadable): skip, never delete.
      }
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async load(dir: string): Promise<LoadedProject> {
    const { data, recovered } = await this.readMeta(dir);
    let scriptText = "";
    const storyPath = join(dir, STORY_FILE);
    if (await this.fs.exists(storyPath)) scriptText = await readText(this.fs, storyPath);
    return { dir, data, scriptText, recovered };
  }

  async readBytes(dir: string, relative: string): Promise<Uint8Array> {
    return this.fs.readBytes(join(dir, relative));
  }

  private async readMeta(dir: string): Promise<{ data: ProjectData; recovered: boolean }> {
    const main = join(dir, PROJECT_FILE);
    const bak = `${main}.bak`;
    const mainExists = await this.fs.exists(main);
    if (!mainExists && !(await this.fs.exists(bak))) {
      throw new AppError("project_not_found", `No project in ${dir}`);
    }
    if (mainExists) {
      try {
        const parsed: unknown = JSON.parse(await readText(this.fs, main));
        if (isProjectData(parsed)) return { data: this.checkVersion(parsed), recovered: false };
      } catch (e) {
        if (e instanceof AppError) throw e;
      }
    }
    // project.json missing or damaged: restore from the previous good copy.
    if (await this.fs.exists(bak)) {
      const parsed: unknown = JSON.parse(await readText(this.fs, bak));
      if (isProjectData(parsed)) {
        const data = this.checkVersion(parsed);
        if (mainExists) await this.fs.copy(main, `${main}.corrupt-${Date.now()}`);
        await writeBytesAtomic(this.fs, main, await this.fs.readBytes(bak));
        return { data, recovered: true };
      }
    }
    throw new AppError("project_corrupt", `Project file is damaged: ${dir}`);
  }

  private checkVersion(data: ProjectData): ProjectData {
    if (data.schemaVersion > SCHEMA_VERSION) {
      throw new AppError("project_newer_version", "Project was created by a newer version of the app");
    }
    return data;
  }


  // ---------- story analysis ----------

  /** Saves the analysis next to the script (atomic, previous version kept as .bak) and records a summary in project.json. */
  saveAnalysis(dir: string, analysis: Analysis): Promise<ProjectData> {
    return this.update(dir, async (d) => {
      const abs = join(dir, ANALYSIS_FILE);
      if (await this.fs.exists(abs)) await this.fs.copy(abs, `${abs}.bak`);
      analysis.updatedAt = this.iso();
      await writeBytesAtomic(this.fs, abs, new TextEncoder().encode(JSON.stringify(analysis, null, 2)));
      d.analysis = {
        file: ANALYSIS_FILE,
        method: analysis.method,
        basedOnScriptSha256: analysis.basedOnScriptSha256,
        updatedAt: analysis.updatedAt,
        lineCount: analysis.lines.length,
        needsReviewCount: analysis.lines.filter((l) => l.needsReview).length,
      };
      d.status = "analyzed";
    });
  }

  async loadAnalysis(dir: string): Promise<Analysis | null> {
    const abs = join(dir, ANALYSIS_FILE);
    for (const path of [abs, `${abs}.bak`]) {
      if (!(await this.fs.exists(path))) continue;
      try {
        const parsed: unknown = JSON.parse(await readText(this.fs, path));
        if (isAnalysis(parsed)) return parsed;
      } catch {
        /* try the backup */
      }
    }
    return null;
  }

  // ---------- AI story generation state & atomic snapshot ----------

  saveStoryBible(dir: string, state: StoryBibleState): Promise<void> {
    return this.enqueue(dir, async () => {
      const abs = join(dir, BIBLE_FILE);
      if (await this.fs.exists(abs)) await this.fs.copy(abs, `${abs}.bak`);
      state.updatedAt = this.iso();
      await writeBytesAtomic(this.fs, abs, new TextEncoder().encode(JSON.stringify(state, null, 2)));
    });
  }

  async loadStoryBible(dir: string): Promise<StoryBibleState | null> {
    const abs = join(dir, BIBLE_FILE);
    for (const path of [abs, `${abs}.bak`]) {
      if (!(await this.fs.exists(path))) continue;
      try {
        const parsed: unknown = JSON.parse(await readText(this.fs, path));
        if (isStoryBibleState(parsed)) return parsed;
      } catch {
        /* try the backup */
      }
    }
    return null;
  }

  /**
   * Atomically persists a generated story snapshot (script/story.txt, script/analysis.json,
   * script/story-bible.json, and project.json) in one queued transaction so script.textSha256
   * and analysis.basedOnScriptSha256 are always identical (no false stale banner).
   */
  saveGeneratedSnapshot(
    dir: string,
    scriptText: string,
    analysis: Analysis,
    state: StoryBibleState,
    opts?: { preserveScriptSource?: boolean },
  ): Promise<ProjectData> {
    return this.update(dir, async (d) => {
      const ts = this.iso();
      const sha = await sha256Hex(scriptText);
      await writeBytesAtomic(this.fs, join(dir, STORY_FILE), new TextEncoder().encode(scriptText));
      if (!opts?.preserveScriptSource) d.script.source = "generated";
      d.script.textSha256 = sha;
      d.script.charCount = [...scriptText].length;
      d.script.updatedAt = ts;

      const analysisAbs = join(dir, ANALYSIS_FILE);
      if (await this.fs.exists(analysisAbs)) await this.fs.copy(analysisAbs, `${analysisAbs}.bak`);
      analysis.basedOnScriptSha256 = sha;
      analysis.updatedAt = ts;
      await writeBytesAtomic(this.fs, analysisAbs, new TextEncoder().encode(JSON.stringify(analysis, null, 2)));

      const bibleAbs = join(dir, BIBLE_FILE);
      if (await this.fs.exists(bibleAbs)) await this.fs.copy(bibleAbs, `${bibleAbs}.bak`);
      state.updatedAt = ts;
      await writeBytesAtomic(this.fs, bibleAbs, new TextEncoder().encode(JSON.stringify(state, null, 2)));

      d.analysis = {
        file: ANALYSIS_FILE,
        method: analysis.method,
        basedOnScriptSha256: sha,
        updatedAt: ts,
        lineCount: analysis.lines.length,
        needsReviewCount: analysis.lines.filter((l) => l.needsReview).length,
      };
      d.status = "analyzed";
    });
  }

  // ---------- V4 Long Story Chapters & Shorts Trailer manifests ----------

  saveChapterManifest(dir: string, manifest: ChapterManifest): Promise<void> {
    return this.enqueue(dir, async () => {
      await this.fs.mkdirp(join(dir, "script"));
      const abs = join(dir, CHAPTERS_MANIFEST_FILE);
      if (await this.fs.exists(abs)) await this.fs.copy(abs, `${abs}.bak`);
      const next: ChapterManifest = { ...manifest, updatedAt: this.iso() };
      await writeBytesAtomic(this.fs, abs, new TextEncoder().encode(JSON.stringify(next, null, 2)));
    });
  }

  async loadChapterManifest(dir: string): Promise<ChapterManifest | null> {
    const abs = join(dir, CHAPTERS_MANIFEST_FILE);
    for (const path of [abs, `${abs}.bak`]) {
      if (!(await this.fs.exists(path))) continue;
      try {
        const parsed: unknown = JSON.parse(await readText(this.fs, path));
        if (isChapterManifest(parsed)) return parsed;
      } catch {
        /* try the backup */
      }
    }
    return null;
  }

  /**
   * Atomically persists a multi-chapter story checkpoint (`story.txt`, `analysis.json`,
   * `story-bible.json`, `chapters-manifest.json`, and `project.json`) with `.bak` backups
   * so an interruption at chapter k never loses chapters 1..(k-1) or desynchronizes hashes.
   */
  saveLongStorySnapshot(
    dir: string,
    scriptText: string,
    analysis: Analysis,
    bibleState: StoryBibleState,
    chapterManifest: ChapterManifest,
  ): Promise<ProjectData> {
    return this.update(dir, async (d) => {
      const ts = this.iso();
      const sha = await sha256Hex(scriptText);
      await writeBytesAtomic(this.fs, join(dir, STORY_FILE), new TextEncoder().encode(scriptText));
      d.script.source = "generated";
      d.script.textSha256 = sha;
      d.script.charCount = [...scriptText].length;
      d.script.updatedAt = ts;
      d.contentMode = chapterManifest.mode;

      const analysisAbs = join(dir, ANALYSIS_FILE);
      if (await this.fs.exists(analysisAbs)) await this.fs.copy(analysisAbs, `${analysisAbs}.bak`);
      analysis.basedOnScriptSha256 = sha;
      analysis.updatedAt = ts;
      await writeBytesAtomic(this.fs, analysisAbs, new TextEncoder().encode(JSON.stringify(analysis, null, 2)));

      const bibleAbs = join(dir, BIBLE_FILE);
      if (await this.fs.exists(bibleAbs)) await this.fs.copy(bibleAbs, `${bibleAbs}.bak`);
      bibleState.updatedAt = ts;
      await writeBytesAtomic(this.fs, bibleAbs, new TextEncoder().encode(JSON.stringify(bibleState, null, 2)));

      const chapAbs = join(dir, CHAPTERS_MANIFEST_FILE);
      if (await this.fs.exists(chapAbs)) await this.fs.copy(chapAbs, `${chapAbs}.bak`);
      const nextChap: ChapterManifest = { ...chapterManifest, updatedAt: ts };
      await writeBytesAtomic(this.fs, chapAbs, new TextEncoder().encode(JSON.stringify(nextChap, null, 2)));

      d.analysis = {
        file: ANALYSIS_FILE,
        method: analysis.method,
        basedOnScriptSha256: sha,
        updatedAt: ts,
        lineCount: analysis.lines.length,
        needsReviewCount: analysis.lines.filter((l) => l.needsReview).length,
      };
      d.status = "analyzed";
    });
  }

  saveShortsManifest(dir: string, manifest: ShortsManifest): Promise<void> {
    return this.enqueue(dir, async () => {
      await this.fs.mkdirp(join(dir, SHORTS_DIR));
      const abs = join(dir, SHORTS_MANIFEST_FILE);
      if (await this.fs.exists(abs)) await this.fs.copy(abs, `${abs}.bak`);
      const next: ShortsManifest = { ...manifest, updatedAt: this.iso() };
      await writeBytesAtomic(this.fs, abs, new TextEncoder().encode(JSON.stringify(next, null, 2)));
    });
  }

  async loadShortsManifest(dir: string): Promise<ShortsManifest | null> {
    const abs = join(dir, SHORTS_MANIFEST_FILE);
    for (const path of [abs, `${abs}.bak`]) {
      if (!(await this.fs.exists(path))) continue;
      try {
        const parsed: unknown = JSON.parse(await readText(this.fs, path));
        if (isShortsManifest(parsed)) return parsed;
      } catch {
        /* try the backup */
      }
    }
    return null;
  }

  // ---------- TTS audio manifest & per-line WAV storage ----------

  saveAudioManifest(dir: string, manifest: AudioManifest): Promise<void> {
    return this.enqueue(dir, async () => {
      await this.fs.mkdirp(join(dir, "audio"));
      const abs = join(dir, AUDIO_MANIFEST_FILE);
      if (await this.fs.exists(abs)) await this.fs.copy(abs, `${abs}.bak`);
      manifest.updatedAt = this.iso();
      await writeBytesAtomic(this.fs, abs, new TextEncoder().encode(JSON.stringify(manifest, null, 2)));
    });
  }

  async loadAudioManifest(dir: string): Promise<AudioManifest | null> {
    const abs = join(dir, AUDIO_MANIFEST_FILE);
    for (const path of [abs, `${abs}.bak`]) {
      if (!(await this.fs.exists(path))) continue;
      try {
        const parsed: unknown = JSON.parse(await readText(this.fs, path));
        if (isAudioManifest(parsed)) return parsed;
      } catch {
        /* try the backup */
      }
    }
    return null;
  }

  /** Atomically persists TTS queue progress (`audio/queue.json`, never contains secrets). */
  saveAudioQueue(dir: string, queue: AudioQueueState): Promise<void> {
    return this.enqueue(dir, async () => {
      await this.fs.mkdirp(join(dir, "audio"));
      const abs = join(dir, AUDIO_QUEUE_FILE);
      if (await this.fs.exists(abs)) await this.fs.copy(abs, `${abs}.bak`);
      const next: AudioQueueState = { ...queue, updatedAt: this.iso() };
      await writeBytesAtomic(this.fs, abs, new TextEncoder().encode(JSON.stringify(next, null, 2)));
    });
  }

  async loadAudioQueue(dir: string): Promise<AudioQueueState | null> {
    const abs = join(dir, AUDIO_QUEUE_FILE);
    for (const path of [abs, `${abs}.bak`]) {
      if (!(await this.fs.exists(path))) continue;
      try {
        const parsed: unknown = JSON.parse(await readText(this.fs, path));
        if (isAudioQueueState(parsed)) return parsed;
      } catch {
        /* try the backup */
      }
    }
    return null;
  }

  /** Atomically writes a single synthesized WAV file under `audio/lines/` and updates `audio/manifest.json`. */
  saveLineAudio(dir: string, relativeWavPath: string, wavBytes: Uint8Array, manifest: AudioManifest): Promise<void> {
    return this.enqueue(dir, async () => {
      await this.fs.mkdirp(join(dir, AUDIO_LINES_DIR));
      await writeBytesAtomic(this.fs, join(dir, relativeWavPath), wavBytes);
      const abs = join(dir, AUDIO_MANIFEST_FILE);
      if (await this.fs.exists(abs)) await this.fs.copy(abs, `${abs}.bak`);
      manifest.updatedAt = this.iso();
      await writeBytesAtomic(this.fs, abs, new TextEncoder().encode(JSON.stringify(manifest, null, 2)));
    });
  }

  // ---------- scene background images & manifest ----------

  saveBackgroundManifest(dir: string, manifest: BackgroundManifest): Promise<void> {
    return this.enqueue(dir, async () => {
      await this.fs.mkdirp(join(dir, BACKGROUNDS_DIR));
      const abs = join(dir, BACKGROUNDS_MANIFEST_FILE);
      if (await this.fs.exists(abs)) await this.fs.copy(abs, `${abs}.bak`);
      const next: BackgroundManifest = { ...manifest, updatedAt: this.iso() };
      await writeBytesAtomic(this.fs, abs, new TextEncoder().encode(JSON.stringify(next, null, 2)));
    });
  }

  async loadBackgroundManifest(dir: string): Promise<BackgroundManifest | null> {
    const abs = join(dir, BACKGROUNDS_MANIFEST_FILE);
    for (const path of [abs, `${abs}.bak`]) {
      if (!(await this.fs.exists(path))) continue;
      try {
        const parsed: unknown = JSON.parse(await readText(this.fs, path));
        if (isBackgroundManifest(parsed)) return parsed;
      } catch {
        /* try the backup */
      }
    }
    return null;
  }

  /** Atomically writes a background image into `backgrounds/` and updates `backgrounds/manifest.json`. */
  saveBackgroundImage(
    dir: string,
    relativeImagePath: string,
    imageBytes: Uint8Array,
    manifest: BackgroundManifest,
  ): Promise<void> {
    return this.enqueue(dir, async () => {
      await this.fs.mkdirp(join(dir, BACKGROUNDS_DIR));
      const imgAbs = join(dir, relativeImagePath);
      if (!(await this.fs.exists(imgAbs))) {
        await writeBytesAtomic(this.fs, imgAbs, imageBytes);
      }
      const abs = join(dir, BACKGROUNDS_MANIFEST_FILE);
      if (await this.fs.exists(abs)) await this.fs.copy(abs, `${abs}.bak`);
      const next: BackgroundManifest = { ...manifest, updatedAt: this.iso() };
      await writeBytesAtomic(this.fs, abs, new TextEncoder().encode(JSON.stringify(next, null, 2)));
    });
  }

  /** Atomically saves a UTF-8 `.srt` subtitle file inside `<project>/subtitles/`. */
  saveSubtitles(dir: string, fileName: string, srtText: string): Promise<string> {
    return this.enqueue(dir, async () => {
      await this.fs.mkdirp(join(dir, SUBTITLES_DIR));
      const safeName = fileName.normalize("NFC").replace(/[^\p{L}\p{N}_.-]+/gu, "_");
      const rel = `${SUBTITLES_DIR}/${safeName.endsWith(".srt") ? safeName : `${safeName}.srt`}`;
      await writeBytesAtomic(this.fs, join(dir, rel), new TextEncoder().encode(srtText));
      return rel;
    });
  }

  // ---------- writing ----------

  private async writeMeta(dir: string, data: ProjectData): Promise<void> {
    const main = join(dir, PROJECT_FILE);
    if (await this.fs.exists(main)) {
      // Keep the last good version as a backup before replacing it.
      await this.fs.copy(main, `${main}.bak`);
    }
    await writeBytesAtomic(this.fs, main, new TextEncoder().encode(JSON.stringify(data, null, 2)));
  }

  private async importImage(
    dir: string,
    characterId: string,
    file: PickedFile,
  ): Promise<CharacterImage> {
    const sniffed = assertValidImage(file.name, file.bytes);
    const sha = await sha256Hex(file.bytes);
    const rel = `characters/originals/${characterId}-${sha.slice(0, 8)}.${sniffed.ext}`;
    const abs = join(dir, rel);
    if (!(await this.fs.exists(abs))) await this.fs.writeBytes(abs, file.bytes);
    return {
      file: rel,
      mime: sniffed.mime,
      bytes: file.bytes.length,
      sha256: sha,
      originalName: basename(file.name),
      addedAt: this.iso(),
    };
  }

  async create(input: NewProjectInput): Promise<LoadedProject> {
    const id = this.newId();
    const dir = join(this.root, `${slugify(input.name)}_${id.slice(0, 8)}`);
    // Validate everything before touching the disk.
    for (const c of input.characters) assertValidImage(c.file.name, c.file.bytes);

    await this.fs.mkdirp(dir);
    for (const sub of SUBDIRS) await this.fs.mkdirp(join(dir, sub));

    const ts = this.iso();
    const text = input.scriptText;
    let originalFile: string | undefined;
    if (input.scriptOriginal) {
      originalFile = `script/original.${scriptExtension(input.scriptOriginal.name)}`;
      await this.fs.writeBytes(join(dir, originalFile), input.scriptOriginal.bytes);
    }
    await writeText(this.fs, join(dir, STORY_FILE), text);

    const characters: Character[] = [];
    for (const c of input.characters) {
      const charId = this.newId();
      characters.push({
        id: charId,
        name: c.name.trim(),
        image: await this.importImage(dir, charId, c.file),
        previousImages: [],
        cutout: null,
      });
    }

    const data: ProjectData = {
      schemaVersion: SCHEMA_VERSION,
      id,
      name: input.name.trim(),
      language: input.language,
      format: input.format,
      status: "draft",
      createdAt: ts,
      updatedAt: ts,
      script: {
        source: input.scriptSource,
        originalName: input.scriptOriginal ? basename(input.scriptOriginal.name) : undefined,
        originalFile,
        textSha256: await sha256Hex(text),
        charCount: [...text].length,
        updatedAt: ts,
      },
      characters,
    };
    if (input.contentMode !== undefined) {
      data.contentMode = input.contentMode;
    }
    await this.enqueue(dir, () => this.writeMeta(dir, data));
    return { dir, data, scriptText: text, recovered: false };
  }

  /** Read-modify-write of project.json inside the per-project queue. */
  private update(dir: string, mutate: (d: ProjectData) => void | Promise<void>): Promise<ProjectData> {
    return this.enqueue(dir, async () => {
      const { data } = await this.readMeta(dir);
      await mutate(data);
      data.updatedAt = this.iso();
      await this.writeMeta(dir, data);
      return data;
    });
  }

  saveScript(
    dir: string,
    text: string,
    source?: { source: ScriptSource; original?: PickedFile },
  ): Promise<ProjectData> {
    return this.update(dir, async (d) => {
      await writeBytesAtomic(this.fs, join(dir, STORY_FILE), new TextEncoder().encode(text));
      d.script.textSha256 = await sha256Hex(text);
      d.script.charCount = [...text].length;
      d.script.updatedAt = this.iso();
      if (source) {
        d.script.source = source.source;
        if (source.original) {
          const rel = `script/original.${scriptExtension(source.original.name)}`;
          // Keep an earlier imported original instead of overwriting it.
          const target = (await this.fs.exists(join(dir, rel)))
            ? `script/original-${Date.now()}.${scriptExtension(source.original.name)}`
            : rel;
          await this.fs.writeBytes(join(dir, target), source.original.bytes);
          d.script.originalName = basename(source.original.name);
          d.script.originalFile = target;
        }
      }
    });
  }

  setScenePushIn(dir: string, firstLineId: string, characterId: string, enabled: boolean): Promise<ProjectData> {
    return this.update(dir, (d) => {
      const next = (d.scenePushIns ?? []).filter(
        (r) => r.firstLineId !== firstLineId || r.characterId !== characterId,
      );
      if (enabled) next.push({ firstLineId, characterId });
      if (next.length) d.scenePushIns = next;
      else delete d.scenePushIns;
    });
  }

  setSceneReaction(
    dir: string, firstLineId: string, characterId: string, mark: SceneReaction["mark"] | null,
  ): Promise<ProjectData> {
    return this.update(dir, (d) => {
      const next = (d.sceneReactions ?? []).filter(
        (r) => r.firstLineId !== firstLineId || r.characterId !== characterId,
      );
      if (mark) next.push({ firstLineId, characterId, mark });
      if (next.length) d.sceneReactions = next;
      else delete d.sceneReactions;
    });
  }

  updateSettings(
    dir: string,
    patch: { closeFraming?: boolean; name?: string; language?: Lang; format?: VideoFormat; contentMode?: ContentMode },
  ): Promise<ProjectData> {
    return this.update(dir, (d) => {
      if (patch.name !== undefined && patch.name.trim().length > 0) d.name = patch.name.trim();
      if (patch.language) d.language = patch.language;
      if (patch.closeFraming !== undefined) d.closeFraming = patch.closeFraming;
      if (patch.format) d.format = patch.format;
      if (patch.contentMode) d.contentMode = patch.contentMode;
    });
  }

  addCharacter(dir: string, name: string, file: PickedFile): Promise<ProjectData> {
    return this.update(dir, async (d) => {
      const id = this.newId();
      d.characters.push({
        id,
        name: name.trim(),
        image: await this.importImage(dir, id, file),
        previousImages: [],
        cutout: null,
      });
    });
  }

  async setCharacterCutout(dir: string, characterId: string, file: PickedFile | null): Promise<ProjectData> {
    return this.update(dir, async (d) => {
      const c = d.characters.find((x) => x.id === characterId);
      if (!c) return;
      if (!file) {
        c.cutout = null;
        return;
      }
      // Pixel transparency is checked by the browser before saving.
      if (assertValidImage(file.name, file.bytes).ext !== "png") throw new Error("Expected PNG");
      const sha256 = await sha256Hex(file.bytes);
      await this.fs.mkdirp(join(dir, "characters/cutouts"));
      const rel = `characters/cutouts/${sha256}.png`;
      const path = join(dir, rel);
      if (!(await this.fs.exists(path))) await this.fs.writeBytes(path, file.bytes);
      else if (await sha256Hex(await this.fs.readBytes(path)) !== sha256) throw new Error("PNG checksum mismatch");
      c.cutout = {
        file: rel, mime: "image/png", sha256, bytes: file.bytes.length,
        originalName: basename(file.name), addedAt: this.iso(),
      };
    });
  }

  /**
   * Copies a validated transparent PNG pose pack into `characters/poses/<sha256>.png` for a specific character,
   * or clears `posePack` when `input` is `null`. Never stores external paths.
   */
  async setCharacterPosePack(
    dir: string,
    characterId: string,
    input: {
      folderName?: string;
      files: PickedFile[];
      overrides?: CharacterEmotionPoseOverrides;
      fixedPose?: CharacterPoseKey | null;
    } | null,
  ): Promise<ProjectData> {
    return this.update(dir, async (d) => {
      const c = d.characters.find((x) => x.id === characterId);
      if (!c) return;
      if (!input) {
        delete c.posePack;
        return;
      }
      const { recognized } = filterRecognizedPoseFiles(input.files);
      if (recognized.length === 0) {
        throw new Error("No recognized pose PNG files in folder");
      }
      for (const { file } of recognized) {
        if (assertValidImage(file.name, file.bytes).ext !== "png") {
          throw new Error(`Expected PNG pose file: ${file.name}`);
        }
      }
      await this.fs.mkdirp(join(dir, "characters/poses"));
      const ts = this.iso();
      const poses: CharacterPoseFiles = {};
      for (const { key, file } of recognized) {
        const sha256 = await sha256Hex(file.bytes);
        const rel = `characters/poses/${sha256}.png`;
        const abs = join(dir, rel);
        if (!(await this.fs.exists(abs))) {
          await writeBytesAtomic(this.fs, abs, file.bytes);
        } else if ((await sha256Hex(await this.fs.readBytes(abs))) !== sha256) {
          throw new Error("PNG checksum mismatch");
        }
        poses[key] = {
          file: rel,
          mime: "image/png",
          sha256,
          bytes: file.bytes.length,
          originalName: basename(file.name),
          addedAt: ts,
        };
      }

      const validKeys = new Set<CharacterPoseKey>(CHARACTER_POSE_KEYS.filter((k) => Boolean(poses[k])));
      const overrides: CharacterEmotionPoseOverrides = {};
      const srcOverrides = input.overrides ?? c.posePack?.overrides;
      if (srcOverrides) {
        for (const [emo, poseKey] of Object.entries(srcOverrides)) {
          if (isCharacterPoseKey(poseKey) && validKeys.has(poseKey)) {
            overrides[emo as Emotion] = poseKey;
          }
        }
      }
      const rawFixed = input.fixedPose !== undefined ? input.fixedPose : c.posePack?.fixedPose;
      const fixedPose = rawFixed && isCharacterPoseKey(rawFixed) && validKeys.has(rawFixed) ? rawFixed : null;
      const cleanFolder = input.folderName ? basename(input.folderName).trim() : undefined;

      c.posePack = {
        ...(cleanFolder ? { folderName: cleanFolder } : {}),
        poses,
        ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
        ...(fixedPose ? { fixedPose } : {}),
        addedAt: ts,
      };
    });
  }

  /**
   * Updates manual pose selection or per-emotion mapping overrides for an existing character pose pack,
   * or resets all manual overrides back to automatic emotion matching (`resetOverrides: true`).
   */
  updateCharacterPoseSettings(
    dir: string,
    characterId: string,
    patch: {
      fixedPose?: CharacterPoseKey | null;
      emotionOverride?: { emotion: Emotion; pose: CharacterPoseKey | null };
      resetManual?: boolean;
    },
  ): Promise<ProjectData> {
    return this.update(dir, (d) => {
      const c = d.characters.find((x) => x.id === characterId);
      const pack = c?.posePack;
      if (!c || !pack) return;
      if (patch.resetManual) {
        delete pack.overrides;
        delete pack.fixedPose;
        return;
      }
      const validKeys = new Set<CharacterPoseKey>(CHARACTER_POSE_KEYS.filter((k) => Boolean(pack.poses[k])));
      if (patch.fixedPose !== undefined) {
        if (patch.fixedPose && validKeys.has(patch.fixedPose)) {
          pack.fixedPose = patch.fixedPose;
        } else {
          delete pack.fixedPose;
        }
      }
      if (patch.emotionOverride) {
        const { emotion, pose } = patch.emotionOverride;
        const nextOverrides: CharacterEmotionPoseOverrides = { ...(pack.overrides ?? {}) };
        if (pose && validKeys.has(pose)) {
          nextOverrides[emotion] = pose;
        } else {
          delete nextOverrides[emotion];
        }
        if (Object.keys(nextOverrides).length > 0) {
          pack.overrides = nextOverrides;
        } else {
          delete pack.overrides;
        }
      }
    });
  }

  renameCharacter(dir: string, characterId: string, name: string): Promise<ProjectData> {
    return this.update(dir, (d) => {
      const c = d.characters.find((x) => x.id === characterId);
      if (c) c.name = name.trim();
    });
  }

  /** The new image becomes active; the old original stays on disk and in previousImages. */
  replaceCharacterImage(dir: string, characterId: string, file: PickedFile): Promise<ProjectData> {
    return this.update(dir, async (d) => {
      const c = d.characters.find((x) => x.id === characterId);
      if (!c) return;
      const img = await this.importImage(dir, characterId, file);
      if (img.sha256 === c.image.sha256) return;
      c.previousImages.push(c.image);
      c.image = img;
      c.cutout = null;
    });
  }

  /** Removes the character from the project. Image files stay on disk (never deleted silently). */
  removeCharacter(dir: string, characterId: string): Promise<ProjectData> {
    return this.update(dir, (d) => {
      d.characters = d.characters.filter((x) => x.id !== characterId);
    });
  }
}
