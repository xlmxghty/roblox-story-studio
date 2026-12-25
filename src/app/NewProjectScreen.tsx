import { LanternTemplate, type LanternAvatar } from "./LanternTemplate";
import { useState } from "react";
import { importScriptFile } from "../core/textImport";
import type { Lang, PickedFile, ScriptSource, VideoFormat } from "../core/types";
import { useApp } from "./context";
import { useBlobUrl } from "./hooks";
import { Segmented } from "./Segmented";
import { assertValidImage } from "../core/images";

interface DraftCharacter {
  key: number;
  name: string;
  file: PickedFile;
  mime: string;
}

function DraftThumb({ c }: { c: DraftCharacter }) {
  const url = useBlobUrl(c.file.bytes, c.mime);
  return url ? <img src={url} alt="" /> : <span className="thumb-empty" />;
}

let keySeq = 0;

export function baseName(file: string): string {
  return file.replace(/\.[^.]+$/, "");
}

export function NewProjectScreen(props: { onCancel: () => void; onCreated: (dir: string) => void }) {
  const { platform, repo, t, err, uiLang } = useApp();
  const [name, setName] = useState("");
  const [lantern, enableLantern] = useState(false);
  const [avatar, selectAvatar] = useState<LanternAvatar>();
  const [language, setLanguage] = useState<Lang>(uiLang);
  const [format, setFormat] = useState<VideoFormat>("16:9");
  const [text, setText] = useState("");
  const [source, setSource] = useState<ScriptSource>("paste");
  const [original, setOriginal] = useState<PickedFile | undefined>();
  const [chars, setChars] = useState<DraftCharacter[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const addError = (m: string) => setErrors((e) => [...e, m]);

  async function importScript() {
    setErrors([]);
    try {
      const [file] = await platform.pickFiles("script", false);
      if (!file) return;
      const res = await importScriptFile(file.name, file.bytes);
      setText(res.text);
      setSource(res.source);
      setOriginal(file);
      if (name.trim() === "") setName(baseName(file.name));
    } catch (e) {
      addError(err(e));
    }
  }

  async function addImages() {
    setErrors([]);
    const files = await platform.pickFiles("images", true);
    const next: DraftCharacter[] = [];
    for (const f of files) {
      try {
        const s = assertValidImage(f.name, f.bytes);
        next.push({ key: ++keySeq, name: baseName(f.name), file: f, mime: s.mime });
      } catch (e) {
        addError(err(e));
      }
    }
    setChars((c) => [...c, ...next]);
  }

  async function create() {
    const problems: string[] = [];
    if (name.trim() === "") problems.push(t("nameRequired"));
    if (text.trim() === "") problems.push(t("scriptRequired"));
    if (problems.length > 0) {
      setErrors(problems);
      return;
    }
    setBusy(true);
    setErrors([]);
    try {
      const project = await repo.create({
        name,
        language,
        format,
        scriptText: text,
        scriptSource: source,
        scriptOriginal: original,
        characters: [...(avatar ? [avatar] : []), ...chars.map((c) => ({ name: c.name || baseName(c.file.name), file: c.file }))],
      });
      props.onCreated(project.dir);
    } catch (e) {
      setErrors([err(e)]);
      setBusy(false);
    }
  }

  return (
    <section className="form">
      <header className="screen-head">
        <h1>{t("newProjectTitle")}</h1>
      </header>

      <LanternTemplate active={lantern} avatar={avatar} select={selectAvatar} disabled={busy} apply={() => {
        enableLantern(true);
        setLanguage("en");
        setFormat("16:9");
      }} />
      <label className="field">
        <span>{t("fieldName")}</span>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("fieldNamePlaceholder")} />
      </label>

      <div className="two-col">
        <div className="field">
          <span>{t("fieldLanguage")}</span>
          <Segmented
            label={t("fieldLanguage")}
            value={language}
            onChange={setLanguage}
            options={[
              { value: "ru", label: t("langRu") },
              { value: "en", label: t("langEn") },
            ]}
          />
        </div>
        <div className="field">
          <span>{t("fieldFormat")}</span>
          <Segmented
            cards
            label={t("fieldFormat")}
            value={format}
            onChange={setFormat}
            options={[
              { value: "16:9", label: t("format169"), hint: t("format169Hint") },
              { value: "9:16", label: t("format916"), hint: t("format916Hint") },
            ]}
          />
        </div>
      </div>

      <div className="field">
        <div className="row between">
          <span>{t("fieldScript")}</span>
          <button className="btn" type="button" onClick={importScript}>
            {t("importScript")}
          </button>
        </div>
        <textarea
          rows={10}
          value={text}
          placeholder={t("scriptPlaceholder")}
          onChange={(e) => {
            setText(e.target.value);
            if (source !== "paste" && original) {
              /* edited after import: keep the original file, text is the source of truth */
            }
          }}
          aria-label={t("fieldScript")}
        />
        {original && <small className="muted">{t("importedFrom", { name: original.name })}</small>}
      </div>

      <div className="field">
        <div className="row between">
          <span>{t("fieldCharacters")}</span>
          <button className="btn" type="button" onClick={addImages}>
            {t("addImages")}
          </button>
        </div>
        <small className="muted">{t("charactersHint")}</small>
        {chars.length > 0 && (
          <ul className="char-draft-list">
            {chars.map((c) => (
              <li key={c.key} className="char-draft">
                <DraftThumb c={c} />
                <input
                  value={c.name}
                  placeholder={t("characterNamePlaceholder")}
                  aria-label={t("characterNamePlaceholder")}
                  onChange={(e) => setChars((all) => all.map((x) => (x.key === c.key ? { ...x, name: e.target.value } : x)))}
                />
                <button className="btn" type="button" onClick={() => setChars((all) => all.filter((x) => x.key !== c.key))}>
                  {t("remove")}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {errors.length > 0 && (
        <ul className="error" role="alert">
          {errors.map((m, i) => (
            <li key={i}>{m}</li>
          ))}
        </ul>
      )}

      <div className="row end">
        <button className="btn" type="button" onClick={props.onCancel} disabled={busy}>
          {t("cancel")}
        </button>
        <button className="btn primary" type="button" onClick={create} disabled={busy}>
          {busy ? t("creating") : t("createProject")}
        </button>
      </div>
    </section>
  );
}
