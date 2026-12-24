import { useState } from "react";
import { isVoiceConfigured, normalizePiperSpeed, resolveVoiceEngine } from "../core/audio/cache";
import type { VoiceProfile } from "../core/audio/types";
import type { AppSettings } from "../platform/types";
import { useApp } from "./context";

const key = "cast.v1";
type Profile = { name: string; image?: string; voice: VoiceProfile };

// Only carry settings for the selected engine. Never copy project paths, audio or credentials.
function activeVoice(v: VoiceProfile): VoiceProfile {
  if (resolveVoiceEngine(v) === "piper") return {
    engine: "piper", voiceName: "", stylePrompt: "", piperModelId: v.piperModelId, piperSpeed: normalizePiperSpeed(v.piperSpeed),
  };
  return { engine: "gemini", voiceName: v.voiceName, stylePrompt: v.stylePrompt, pace: v.pace ?? "normal" };
}

export function loadProfiles(settings: AppSettings): Profile[] | null {
  try {
    const raw = settings.get(key);
    if (raw === null) return [];
    const rows = JSON.parse(raw);
    if (!Array.isArray(rows)) return null;
    return rows.map(({ name, image, voice }) => {
      if (typeof name !== "string" || !name.trim() || (image !== undefined && typeof image !== "string") ||
        !["gemini", "piper"].includes(voice.engine) || typeof voice.stylePrompt !== "string" ||
        typeof voice.voiceName !== "string" || !["slow", "normal", "fast"].includes(voice.pace ?? "normal") ||
        !isVoiceConfigured(voice)) throw new Error("Invalid profile");
      return { name, image, voice: activeVoice(voice) };
    });
  } catch { return null; }
}

export function VoiceProfiles({ name, image, voice, busy, apply, rows, setRows }: {
  rows: Profile[] | null; setRows: (rows: Profile[] | null) => void;
  name: string; image?: string; voice?: VoiceProfile; busy: boolean; apply: (v: VoiceProfile) => Promise<void>;
}) {
  const { platform, uiLang, confirm } = useApp();
  const l = (en: string, ru: string) => uiLang === "ru" ? ru : en;
  const [choice, select] = useState("");
  const [notice, report] = useState("");
  const selected = rows?.find(p => p.name === choice);
  const label = (p: Profile) => p.name + " · " + (p.voice.piperModelId || p.voice.voiceName);
  const failure = l("Cannot save local profiles", "Не удалось сохранить локальные профили");

  async function store(remove: boolean) {
    const current = loadProfiles(platform.settings);
    const target = remove ? choice : name.trim();
    if (!current || !target || (!remove && !voice)) return report(failure);
    const prior = current.find(p => p.name === target);
    const action = remove ? l("Delete local profile", "Удалить локальный профиль") :
      prior ? l("Replace local profile", "Заменить локальный профиль") : l("Save local profile", "Сохранить локальный профиль");
    if (!await confirm(action + " «" + target + "»?")) return;
    const next = current.filter(p => p.name !== target);
    if (!remove) next.push({ name: target, image, voice: activeVoice(voice!) });
    const json = JSON.stringify(next);
    platform.settings.set(key, json);
    if (platform.settings.get(key) !== json) return report(failure);
    setRows(next);
    select(remove ? "" : target);
    report(remove ? l("Removed", "Удалено") : l("Saved locally", "Сохранено локально"));
  }

  return <details onToggle={e => { if (e.currentTarget.open) setRows(loadProfiles(platform.settings)); }}>
    <summary>{l("Local profiles", "Локальные профили")} · {name}</summary>
    <p className="muted small">{l("Save voice settings and a fingerprint of the linked avatar. Import the same image in another project to see its profile in Analysis.",
      "Сохраняются голос и отпечаток привязанного аватара. Импортируйте тот же снимок в другой проект, и в «Анализе» появится подсказка.")}</p>
    {rows === null ? failure : <div className="row wrap">
      <button className="btn" disabled={busy || !isVoiceConfigured(voice)} onClick={() => store(false)}>
        {l("Save profile", "Сохранить профиль")}</button>
      <select aria-label={l("Profile for ", "Профиль для ") + name} disabled={busy} value={choice}
        onChange={e => { select(e.target.value); report(""); }}>
        <option value="">{l("Choose profile", "Выберите профиль")}</option>
        {rows.map(p => <option key={p.name} value={p.name}>{label(p)}</option>)}
      </select>
      {selected && <>
        <button className="btn" disabled={busy} onClick={async () => {
          if (await confirm(label(selected) + " → " + name + ". " + l("Apply voice only? Existing audio may become outdated.",
            "Применить только голос? Готовые записи могут устареть."))) {
            report("");
            await apply(selected.voice);
          }
        }}>{l("Apply voice", "Применить голос")}</button>
        <button className="btn" disabled={busy} onClick={() => store(true)}>{l("Delete profile", "Удалить профиль")}</button>
      </>}
      <small role="status">{notice}</small>
    </div>}
  </details>;
}
