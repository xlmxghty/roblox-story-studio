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
  generate(request: Omit<GeminiRequest, "temperature" | "schema"> & {accountId: string; schema?: GeminiRequest["schema"]}): Promise<string>;
  usage(): Promise<void>;
}
// Allow only known diagnostic values. Never interpolate a backend message or body.
const knownCodes = new Set("account api_error auth browser busy callback chatpass_v2_invalid_authorization_context chatpass_v2_scope_not_authorized config consent_denied context_length_exceeded crypto empty forbidden identity incomplete invalid_client invalid_grant invalid_request_error invalid_type invalid_value missing_required_parameter model model_not_found network protocol unexpected_content_type malformed_sse invalid_utf8 missing_delta limit quota rate_limit_exceeded refresh_wait server server_error sharing_disabled storage subscription_sharing_invalid_user subscription_sharing_route_not_supported subscription_sharing_unsupported_capability subscription_sharing_usage_limit_exceeded subscription_sharing_usage_unavailable subscription_sharing_user_not_eligible subscription_sharing_user_unavailable timeout token unavailable unsupported unsupported_parameter unsupported_value".split(" "));
export function siwcError(e: unknown) {
  const d = e as {code?:string; step?:string; mime?:string; shape?:string; status?:number; requestId?:string; param?:string} | null;
  const code = d?.code && knownCodes.has(d.code) ? d.code : "invoke";
  const details = [code];
  if (d?.step && ["refresh","catalog","responses","stream"].includes(d.step)) details.push(d.step);
  if (typeof d?.status === "number" && Number.isInteger(d.status) && d.status >= 100 && d.status <= 599) details.push("HTTP " + d.status);
  if (d?.mime && ["text/event-stream","text/html","application/json","missing","other"].includes(d.mime)) details.push("MIME " + d.mime);
  if (d?.shape && ["empty","html","json","sse","other"].includes(d.shape)) details.push("body " + d.shape);
  if (typeof d?.requestId === "string" && /^(?:req[_-][a-zA-Z0-9_-]{1,90}|[a-fA-F0-9-]{16,64})$/.test(d.requestId)) details.push("request ID " + d.requestId);
  if (d?.param && ["model","input","instructions","stream","store","schema"].includes(d.param)) details.push("param " + d.param);
  return hint(code) + " [" + details.join(" · ") + "]";
}
function hint(code: string) {
  switch (code) {
    case "busy": return "ChatGPT · Please wait / Дождитесь завершения операции";
    case "subscription_sharing_invalid_user": case "auth": case "invalid_grant": return "ChatGPT · Reconnect in Settings / Войдите повторно в настройках";
    case "chatpass_v2_scope_not_authorized": case "sharing_disabled": return "ChatGPT · Enable usage sharing / Разрешите использование лимита";
    case "rate_limit_exceeded": case "quota": case "subscription_sharing_usage_limit_exceeded":
      return "ChatGPT · Limit reached. Settings → Manage usage / Лимит исчерпан. Настройки → Управление лимитами";
    case "model": case "model_not_found": return "ChatGPT · Refresh models / Обновите список моделей";
    case "network": return "ChatGPT · Connection failed / Ошибка соединения";
    default: return "ChatGPT · Request failed / Запрос не выполнен";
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
