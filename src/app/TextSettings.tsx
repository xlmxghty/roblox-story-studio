import { useEffect, useState } from "react";
import { siwcError, textClient, type AccountStatus } from "../platform/text";
import { useApp } from "./context";

export function TextSettings() {
  const {platform, uiLang, confirm} = useApp();
  const {siwc, settings} = platform;
  const l = (en:string, ru:string) => uiLang === "ru" ? ru : en;
  const [chat, choose] = useState(textClient(platform).chat);
  const [status, update] = useState<AccountStatus>();
  const [models, list] = useState<{slug:string;displayName:string}[]>([]);
  const [busy, lock] = useState(false);
  const [message, report] = useState("");
  const active = status?.accounts.find(a => a.id === status.activeAccountId);
  const [selected, select] = useState(settings.get("siwcModel") ?? "");
  async function run(action: () => Promise<void>) {
    lock(true); report("");
    try { await action(); }
    catch (e) { report(siwcError(e)); }
    finally { lock(false); }
  }
  async function refresh(s: AccountStatus) {
    update(s); list([]);
    const a = s.accounts.find(a => a.id === s.activeAccountId);
    select(a && a.id === settings.get("siwcAccount") ? settings.get("siwcModel") ?? "" : "");
    if (a?.connected && a.sharing && siwc) list(await siwc.models(a.id));
  }
  const reload = () => run(async () => { if (siwc) await refresh(await siwc.status()); });
  useEffect(() => { if (siwc) void reload(); }, [siwc]);
  return <fieldset disabled={busy} className="field">
    <legend>{l("Text provider", "Текстовый провайдер")}</legend>
    <select aria-label={l("Text provider", "Текстовый провайдер")} value={chat ? "chatgpt":"gemini"}
      onChange={e => { settings.set("textProvider", e.target.value); choose(e.target.value === "chatgpt"); }}>
      <option value="gemini">Gemini</option><option value="chatgpt">ChatGPT</option>
    </select>
    <small>{l("Voice and images stay on Gemini and Nano Banana. No automatic fallback.",
      "Озвучка и изображения остаются в Gemini и Nano Banana. Автопереключения нет.")}</small>
    {siwc && <>
      <div className="row wrap">
        <button className="btn" onClick={() => run(async () => refresh(await siwc.signIn(null, false)))}>Continue with ChatGPT</button>
        <button className="btn" onClick={reload}>{l("Refresh","Обновить")}</button>
        <button className="btn" onClick={() => run(siwc.usage)}>{l("Manage usage","Управление лимитами")}</button>
      </div>
      {status && !active && <small>{l("No active account","Нет активного аккаунта")}</small>}
      {status?.accounts.map(a => <div key={a.id} className="row wrap">
        <span>{a.id === active?.id && "✓ "}{a.email ?? "ChatGPT"} (…{a.id.slice(-6)}) · {!a.connected ? l("Disconnected","Отключён") :
          a.sharing ? l("Usage sharing enabled","Доступ к лимитам включён") : l("Identity only","Только вход")}</span>
        {a.connected && a.id !== active?.id && <button className="btn" onClick={() => run(async () => refresh(await siwc.select(a.id)))}>{l("Select","Выбрать")}</button>}
        {a.connected && a.sharing && <button className="btn" onClick={() => run(async () => refresh(await siwc.signIn(a.id,true)))}>{l("Reconnect","Переподключить")}</button>}
        {!a.sharing || !a.connected ? <button className="btn" onClick={() => run(async () => refresh(await siwc.signIn(a.id,true)))}>{l("Enable usage sharing","Разрешить использование лимита")}</button> : null}
        <button className="btn" onClick={() => run(async () => {
          if (!await confirm(l("Disconnect ","Отключить ") + (a.email ?? a.id.slice(-6)) + "?")) return;
          const result = await siwc.disconnect(a.id);
          if (a.id === settings.get("siwcAccount")) { settings.set("siwcAccount",""); settings.set("siwcModel",""); }
          await refresh(result.status);
          if (!result.remoteRevoked) report(l("Disconnected locally. Remote revocation unconfirmed.","Отключено локально. Отзыв на сервере не подтверждён."));
        })}>{l("Disconnect","Отключить")}</button>
      </div>)}
      {active?.connected && active.sharing && <select aria-label={l("ChatGPT model","Модель ChatGPT")} value={selected}
        onChange={e => { settings.set("siwcAccount",active.id); settings.set("siwcModel",e.target.value); select(e.target.value); report(""); }}>
        <option value="">{l("Choose ChatGPT model","Выберите модель ChatGPT")}</option>
        {models.map(m => <option key={m.slug} value={m.slug}>{m.displayName}</option>)}
      </select>}
      {active?.connected && active.sharing && <button type="button" className="btn"
        disabled={!models.some(m => m.slug === selected)}
        onClick={() => run(async () => {
          const result = await siwc.generate({accountId: active.id, model: selected, system: "", prompt: "Say exactly: OK"});
          report(result.trim() === "OK" ? "ChatGPT · OK" : l("Unexpected reply (expected OK)", "Ответ отличается от OK"));
        })}>{l("Test ChatGPT", "Проверить ChatGPT")}</button>}
    </>}
    {busy && <small role="status">{l("Waiting for ChatGPT…","Ожидание ChatGPT…")}</small>}
    {message && <small role="alert">{message}</small>}
  </fieldset>;
}
