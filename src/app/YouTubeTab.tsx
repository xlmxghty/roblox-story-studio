import { textClient } from "../platform/text";
import { useEffect, useRef, useState } from "react";
import { AI_STUDIO_FALLBACK_URL, buildAiStudioUrl } from "../core/backgrounds/engine";
import { join, readText, writeBytesAtomic } from "../core/fs";
import type { StoryBible } from "../core/generator/types";
import type { ProjectData, VideoFormat } from "../core/types";
import { emptyBook, fields, parsePublication, publicationRequest, readBook, type Book, type Copy, type Draft } from "../core/youtube";
import { useApp } from "./context";
import { useProjectImage } from "./hooks";

type Props = { dir: string; data: ProjectData; script: string; bible?: StoryBible; active: boolean };
const writes = new Map<string, Promise<void>>();

export function YouTubeTab({ dir, data, script, bible, active }: Props) {
  const { platform, uiLang, err } = useApp();
  const client = textClient(platform, () => !!!mounted.current);
  const l = (en: string, ru: string) => uiLang === "ru" ? ru : en;
  const labels = { title: l("Title", "Название"), description: l("Description", "Описание"),
    tags: l("Tags · comma separated", "Теги через запятую"), thumbnail: l("Thumbnail prompt", "Промпт для превью") };
  const path = join(dir, "script/youtube.json");
  const [book, setBook] = useState<Book>();
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  const [format, select] = useState<VideoFormat>(data.format);
  const [busy, setBusy] = useState(false);
  const [proposal, suggest] = useState<Partial<Copy>>({});
  const [message, report] = useState("");
  const [save, status] = useState<"saving" | "saved" | "error">();
  const revision = useRef(0);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const draft = book?.[format];
  const hero = data.characters.find(c => c.id === draft?.hero) ?? data.characters[0];
  const url = useProjectImage(dir, active ? hero?.image.file : undefined, hero?.image.mime);

  useEffect(() => {
    if (!active || book) return;
    let live = true;
    async function load() {
      await writes.get(path)?.catch(() => {});
      const result = await platform.fs.exists(path)
        ? readBook(await readText(platform.fs, path)) : emptyBook(data.language);
      if (live) setBook(result);
    }
    load().catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [active, book, path, platform, data.language, attempt]);

  if (!active) return null;
  if (!book || !draft) return failed ? <p role="alert">
    {l("Cannot read youtube.json. File left intact.", "Не удалось прочитать youtube.json. Файл сохранён без изменений.")}
    <button className="btn" onClick={() => { setFailed(false); retry(attempt + 1); }}>{l("Retry", "Повторить")}</button>
  </p> : <p>…</p>;

  function change(patch: Partial<Draft>) {
    const next = { ...book!, [format]: { ...draft!, ...patch } };
    setBook(next);
    report("");
    status("saving");
    const id = ++revision.current;
    const pending = (writes.get(path) ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (revision.current !== id) return;
      await writeBytesAtomic(platform.fs, path, new TextEncoder().encode(JSON.stringify(next, null, 2)));
    });
    writes.set(path, pending);
    pending.then(() => { if (revision.current === id) status("saved"); },
      () => { if (revision.current === id) status("error"); }).finally(() => {
      if (writes.get(path) === pending) writes.delete(path);
    });
  }

  async function generate() {
    setBusy(true);
    report("");
    try {
      const model = client.model;
      const raw = await client.transport.generate(publicationRequest(model, format, draft!.language,
        hero?.name || bible?.characters[0]?.name || "", script, bible));
      const result = parsePublication(raw);
      if (!mounted.current) return;
      if (fields.some(k => draft![k].trim())) suggest(result);
      else change({ ...result, hero: hero?.id ?? "" });
    } catch (e) {
      report(l("Generation failed. Retry or edit manually. ", "Генерация не удалась. Повторите или заполните вручную. ") + err(e));
    } finally { setBusy(false); }
  }

  async function copy(value: string, open = false) {
    try {
      if (!platform.copyText) throw new Error();
      await platform.copyText(value);
    } catch { report(l("Select and copy the text manually.", "Выделите и скопируйте текст вручную.")); return; }
    report(l("Copied", "Скопировано"));
    if (!open) return;
    try {
      if (!platform.openExternalUrl) throw new Error();
      await platform.openExternalUrl(buildAiStudioUrl(), "Microsoft Edge")
        .catch(() => platform.openExternalUrl!(AI_STUDIO_FALLBACK_URL, "Microsoft Edge"));
    } catch { report(l("Copied. Open AI Studio in Edge manually.", "Скопировано. Откройте AI Studio в Edge вручную.")); }
  }

  return <section className="yt-draft">
    <div className="row between">
      <h3>{l("YouTube draft", "Подготовка к публикации на YouTube")}</h3>
      <span role="status">{save === "saved" ? l("Saved", "Сохранено") : save === "saving" ? "…" :
        save === "error" && <button className="btn" onClick={() => change({})}>{l("Save failed · retry", "Не сохранено · повторить")}</button>}</span>
    </div>
    <div className="row">
      {(["16:9", "9:16"] as const).map(f => <button key={f} disabled={busy} aria-pressed={format === f}
        className={format === f ? "btn primary" : "btn"} onClick={() => { select(f); suggest({}); report(""); }}>
        {f === "16:9" ? l("Film", "Фильм") : "Shorts"} {f}</button>)}
      <select disabled={busy} aria-label={l("Copy language", "Язык текста")} value={draft.language}
        onChange={e => { change({ language: e.target.value as Draft["language"] }); suggest({}); }}>
        <option value="en">English</option><option value="ru">Русский</option>
      </select>
    </div>
    <p className="muted">{l("The text provider uses the opening, concept and character names. Review for spoilers before publishing. Nothing is posted.",
      "Текстовая модель использует начало сценария, концепцию и имена героев. Проверьте текст на спойлеры. Публикации нет.")}</p>
    <div className="row">
      {hero && url && <img src={url} alt={hero.name} width="64" height="76" style={{ objectFit: "contain" }} />}
      {hero ? <>
        <label>{l("Lead avatar", "Главный герой")} <select disabled={busy} value={hero.id}
          onChange={e => { change({ hero: e.target.value }); suggest({}); }}>
          {data.characters.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
        <button className="btn" onClick={() => platform.revealInFinder(join(dir, hero.image.file)).catch(e => report(err(e)))}>
          {l("Show reference in Finder", "Показать референс в Finder")}</button>
      </> : <span>{l("Add a reference in Characters.", "Добавьте референс в разделе персонажей.")}</span>}
      <button className="btn primary" disabled={busy || !script.trim()} onClick={generate}>
        {busy ? "…" : client.chat ? l("Generate with ChatGPT","Создать с ChatGPT") : l("Generate with Gemini", "Создать с Gemini")}</button>
    </div>
    {!script.trim() && <p>{l("Add a script first.", "Сначала добавьте сценарий.")}</p>}
    {message && <p role="status">{message}</p>}
    {fields.map(k => <div className="field" key={k}>
      <div className="row between"><label htmlFor={"yt-" + k}>{labels[k]}</label>
        <small>{k === "title" && draft.title.length + "/100 "}<button className="btn" disabled={!draft[k].trim()}
          onClick={() => copy(draft[k])}>{l("Copy", "Копировать")}</button></small></div>
      <textarea id={"yt-" + k} disabled={busy} rows={k === "title" ? 1 : k === "tags" ? 2 : 4}
        value={draft[k]} onChange={e => change({ [k]: e.target.value })} />
      {proposal[k] && <div className="yt-option"><p>{proposal[k]}</p>
        <button className="btn" onClick={() => { change({ [k]: proposal[k] }); suggest({ ...proposal, [k]: undefined }); }}>
          {l("Use suggestion", "Принять вариант")}</button>
        <button className="btn" onClick={() => suggest({ ...proposal, [k]: undefined })}>{l("Keep mine", "Оставить своё")}</button></div>}
    </div>)}
    <p className="muted">{l("In Nano Banana, attach the selected avatar from Finder and paste the prompt. No image is sent automatically.",
      "В Nano Banana прикрепите выбранный аватар из Finder и вставьте промпт. Изображение не отправляется автоматически.")}</p>
    <button className="btn primary" disabled={!draft.thumbnail.trim()} onClick={() => copy(draft.thumbnail, true)}>
      {l("Copy prompt and open AI Studio in Edge", "Скопировать промпт и открыть AI Studio в Edge")}</button>
  </section>;
}
