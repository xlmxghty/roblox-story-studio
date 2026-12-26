import { useState } from "react";
import { sha256Hex } from "../core/hash";
import { assertValidImage } from "../core/images";
import type { PickedFile } from "../core/types";
import { useApp } from "./context";
import { useBlobUrl } from "./hooks";
import { loadProfiles } from "./VoiceProfiles";

export type LanternAvatar = { name: string; file: PickedFile };
export const qualityDefault = "English, ages 13+. Maya faces a visible conflict in seconds 1–3. Show the stakes by second 15. Use short conversational lines, distinct emotions and restrained intonation cues in the existing fields, never spoken stage directions. Show actions and concrete visual clues. Make each turn change Maya’s choices. Resolve the mystery naturally without padding. Include a self-contained 20–35 second hook and small payoff that keeps the final reveal secret.";
export const lanternBrief = "Maya is the recurring protagonist of this Glitch Lantern Roblox mystery. Give her the central discovery and an active role in solving it.";

function Preview({ file }: { file: PickedFile }) {
  const url = useBlobUrl(file.bytes, assertValidImage(file.name, file.bytes).mime);
  return url ? <img src={url} width={62} height={72} style={{ objectFit: "contain" }} alt={file.name} /> : null;
}

export function LanternTemplate({ active, apply, avatar, select, disabled }: {
  active: boolean; apply: () => void; avatar?: LanternAvatar;
  select: (avatar?: LanternAvatar) => void; disabled: boolean;
}) {
  const { platform, confirm, uiLang, err } = useApp();
  const l = (en: string, ru: string) => uiLang === "ru" ? ru : en;
  const [error, report] = useState("");
  const [picking, busy] = useState(false);
  const maya = active && loadProfiles(platform.settings)?.find(p =>
    p.name === "Maya" && p.voice.engine === "gemini" && p.voice.voiceName === "Kore");

  async function pick() {
    busy(true);
    report("");
    try {
      const [file] = await platform.pickFiles("images", false);
      if (!file) return;
      assertValidImage(file.name, file.bytes);
      const mismatch = maya && maya.image && maya.image !== await sha256Hex(file.bytes);
      const warning = mismatch ? l("Different from the saved avatar. ", "Снимок отличается от сохранённого. ") : "";
      if (await confirm(warning + l("Use this image for Maya? ", "Использовать этот снимок для Maya? ") + file.name))
        select({ name: "Maya", file });
    } catch (e) { report(err(e)); } finally { busy(false); }
  }

  return <div className="field">
    <div className="row wrap">
      <button className="btn" disabled={disabled || active} onClick={apply} type="button">
        {l("Apply template", "Применить шаблон")} · Glitch Lantern</button>
      <small>EN · 16:9 · 5–8 {l("min", "мин")} · Maya</small>
    </div>
    {active && <>
      <small>{maya ? l("Maya · Kore available. Confirm in Voiceover → Local profiles.", "Maya · Kore доступен. Подтвердите в «Озвучка → Локальные профили».")
        : l("No Maya · Kore profile. Choose a voice later.", "Профиля Maya · Kore нет. Выберите голос позже.")}</small>
      <div className="row wrap">
        <button className="btn" type="button" disabled={disabled || picking} onClick={pick}>
          {l("Choose Maya avatar", "Выбрать аватар Maya")}</button>
        {avatar && <><Preview file={avatar.file} /><span>{avatar.file.name}</span>
          <button className="btn" type="button" disabled={disabled} onClick={() => select(undefined)}>
            {l("Remove selection", "Снять выбор")}</button></>}
      </div>
    </>}
    {error && <small role="alert">{error}</small>}
  </div>;
}
