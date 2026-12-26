import { AnalysisCancelled, DEFAULT_GEMINI_MODEL, type GeminiRequest, type GeminiTransport } from "../core/analysis/gemini";
import type { Platform } from "./types";

export interface AccountStatus {
  activeAccountId: string | null;
  accounts: {id: string; email: string | null; connected: boolean; sharing: boolean}[];
}
export interface Siwc {
  status(): Promise<AccountStatus>;
  signIn(accountId: string | null, enableUsage: boolean): Promise<AccountStatus>;
  select(accountId: string): Promise<AccountStatus>;
  disconnect(accountId: string): Promise<{status: AccountStatus; remoteRevoked: boolean}>;
  models(accountId: string): Promise<{slug: string; displayName: string}[]>;
  generate(request: Omit<GeminiRequest, "temperature"> & {accountId: string}): Promise<string>;
  usage(): Promise<void>;
}
export function siwcError(e: unknown) {
  const code = (e as {code?: string} | null)?.code;
  switch (code) {
    case "busy": return "ChatGPT · Please wait / Дождитесь завершения операции";
    case "auth": case "invalid_grant": return "ChatGPT · Reconnect in Settings / Войдите повторно в настройках";
    case "sharing_disabled": return "ChatGPT · Enable usage sharing / Разрешите использование лимита";
    case "quota": case "subscription_sharing_usage_limit_exceeded":
      return "ChatGPT · Limit reached. Settings → Manage usage / Лимит исчерпан. Настройки → Управление лимитами";
    default: return "ChatGPT · Check access and model in Settings / Проверьте доступ и модель в настройках";
  }
}
export function textClient(p: Platform, cancelled?: () => boolean) {
  const provider = p.settings.get("textProvider") === "chatgpt" ? "chatgpt" : "gemini";
  const chat = provider === "chatgpt";
  const accountId = p.settings.get("siwcAccount") ?? "";
  const model = chat ? p.settings.get("siwcModel") || "" : p.settings.get("geminiModel")?.trim() || DEFAULT_GEMINI_MODEL;
  const ready = async () => {
    if (!chat) return p.secrets.has("gemini_api_key");
    if (!accountId || !model || !p.siwc) return false;
    const s = await p.siwc.status();
    return s.activeAccountId === accountId && s.accounts.some(a => a.id === accountId && a.connected && a.sharing);
  };
  const transport: GeminiTransport = !chat ? p.gemini : {
    provider,
    async generate({model: requested, system, prompt, schema}) {
      try {
        if (!p.siwc || requested !== model || !await ready()) throw new Error();
        if (cancelled?.()) throw new AnalysisCancelled();
        const raw = await p.siwc.generate({accountId, model, system, prompt, schema});
        if (cancelled?.()) throw new AnalysisCancelled();
        return raw;
      } catch (e) {
        if (e instanceof AnalysisCancelled || cancelled?.()) throw new AnalysisCancelled();
        throw new Error(siwcError(e));
      }
    },
  };
  return {provider: provider as "gemini" | "chatgpt", chat, model, transport, ready,
    mismatch: (state?: {provider?: string; model: string} | null) => !!state &&
      ((state.provider ?? "gemini") !== provider || (!!state.model && state.model !== model))};
}
