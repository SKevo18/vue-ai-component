import { retryAfter } from "../core/sse";
import type { Dialect } from "../core/types";

export type KeyServiceId = "openai-platform" | "anthropic-claude-platform" | "google-studio" | "openrouter";
export type LoginServiceId = "openai-oauth" | "openai-codex" | "anthropic-claude-code" | "google-antigravity";
export type ServiceId = KeyServiceId | LoginServiceId;

export interface ServiceInfo {
  id: ServiceId;
  /** key services take API keys, login services are the subscription sign-ins */
  kind: "key" | "login";
  name: string;
  dialect: Dialect;
  keysUrl?: string;
  docsUrl?: string;
  usageUrl?: string;
}

export const SERVICES: readonly ServiceInfo[] = [
  {
    id: "openai-platform",
    kind: "key",
    name: "OpenAI Platform",
    dialect: "responses",
    keysUrl: "https://platform.openai.com/api-keys",
    docsUrl: "https://platform.openai.com/docs/api-reference",
    usageUrl: "https://platform.openai.com/usage",
  },
  {
    id: "anthropic-claude-platform",
    kind: "key",
    name: "Claude Platform",
    dialect: "messages",
    keysUrl: "https://platform.claude.com/settings/keys",
    docsUrl: "https://docs.claude.com/en/api/overview",
    usageUrl: "https://platform.claude.com/usage",
  },
  {
    id: "google-studio",
    kind: "key",
    name: "Google AI Studio",
    dialect: "generate",
    keysUrl: "https://aistudio.google.com/apikey",
    docsUrl: "https://ai.google.dev/gemini-api/docs",
    usageUrl: "https://aistudio.google.com/usage",
  },
  {
    id: "openrouter",
    kind: "key",
    name: "OpenRouter",
    dialect: "responses",
    keysUrl: "https://openrouter.ai/settings/keys",
    docsUrl: "https://openrouter.ai/docs",
    usageUrl: "https://openrouter.ai/activity",
  },
  { id: "openai-oauth", kind: "login", name: "ChatGPT", dialect: "responses" },
  { id: "openai-codex", kind: "login", name: "ChatGPT (Codex)", dialect: "responses" },
  { id: "anthropic-claude-code", kind: "login", name: "Claude Code", dialect: "messages" },
  { id: "google-antigravity", kind: "login", name: "Google Antigravity", dialect: "generate" },
];

export const KEY_SERVICES = SERVICES.filter((s) => s.kind === "key").map((s) => s.id as KeyServiceId);
export const LOGIN_SERVICES = SERVICES.filter((s) => s.kind === "login").map((s) => s.id as LoginServiceId);

// every id of the union is in SERVICES, so the table is complete
export const SERVICE_INFO = Object.fromEntries(SERVICES.map((s) => [s.id, s])) as Record<ServiceId, ServiceInfo>;

export function service(id: string): ServiceInfo | undefined {
  return Object.hasOwn(SERVICE_INFO, id) ? SERVICE_INFO[id as ServiceId] : undefined;
}

export function isKeyService(id: string): id is KeyServiceId {
  return (KEY_SERVICES as string[]).includes(id);
}

/** the health of one key. An empty state means the key was never used. */
export interface KeyStatus {
  state: "" | "ok" | "invalid" | "limited";
  code?: string;
  reason?: string;
  /** RFC 3339 */
  at?: string;
  /** RFC 3339, the end of a limit of the whole key */
  until?: string;
  /** the limits of single models by model id, `until` and `at` in RFC 3339 */
  models?: Record<string, { until: string; code?: string; reason?: string; at: string }>;
}

export type ServiceUse = "chat" | "image" | "speech";

export interface UseSettings {
  /** the default model of the use */
  model?: string;
  /** the models users may pick from site keys. The browser ignores it. */
  models?: string[];
  /** the default voice of speech */
  voice?: string;
  /** deep-merged into every request body of the use. Settings win over the app's request. */
  body?: Record<string, unknown>;
}

export interface ServiceSettings {
  /** replaces the vendor origin, empty for the vendor default */
  base_url?: string;
  chat?: UseSettings;
  image?: UseSettings;
  speech?: UseSettings;
}

export const SERVICE_USES: readonly ServiceUse[] = ["chat", "image", "speech"];

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** a copy of `base` with `patch` merged in. Nested objects merge and any other value replaces. */
export function deepMerge(base: Record<string, unknown>, patch: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!patch) return base;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (UNSAFE_KEYS.has(k)) continue;
    const current = Object.hasOwn(out, k) ? out[k] : undefined;
    out[k] = isObject(current) && isObject(v) ? deepMerge(current, v) : v;
  }
  return out;
}

export const MAX_SETTINGS_BYTES = 64 * 1024;

/**
 * the problems of a settings document by field path (`base_url`, `chat.body`, ...), empty when it is valid. The paths
 * match the server's 422 fields under `services.<id>.settings.`.
 */
export function settingsErrors(value: unknown): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!isObject(value)) return { "": "object" };
  const base = value.base_url;
  if (base !== undefined && base !== "") {
    let ok = typeof base === "string" && base.length <= 300;
    if (ok) {
      try {
        const url = new URL(base as string);
        ok = url.protocol === "https:" || url.protocol === "http:";
      } catch {
        ok = false;
      }
    }
    if (!ok) errors.base_url = "url";
  }
  for (const use of SERVICE_USES) {
    const u = value[use];
    if (u === undefined) continue;
    if (!isObject(u)) {
      errors[use] = "object";
      continue;
    }
    for (const field of ["model", "voice"] as const) if (u[field] !== undefined && typeof u[field] !== "string") errors[`${use}.${field}`] = "string";
    if (u.models !== undefined && !(Array.isArray(u.models) && u.models.every((m) => typeof m === "string"))) errors[`${use}.models`] = "list";
    if (u.body !== undefined && !isObject(u.body)) errors[`${use}.body`] = "object";
  }
  if (new TextEncoder().encode(JSON.stringify(value)).length > MAX_SETTINGS_BYTES) errors[""] = "size";
  return errors;
}

const holds = (until: string | undefined, now: number) => !!until && Date.parse(until) > now;

/**
 * whether a request for `model` may use the key now. Disabled and invalid keys are skipped, and so are keys still
 * limited as a whole or for the model. Without a model, as for model lists, model limits do not count.
 */
export function usableKey(key: { enabled: boolean; status: KeyStatus }, now: number, model?: string): boolean {
  if (!key.enabled || key.status.state === "invalid") return false;
  if (key.status.state === "limited" && holds(key.status.until, now)) return false;
  return !(model && holds(key.status.models?.[model]?.until, now));
}

/** when the key is usable for `model` again, or 0 when it is usable now or never will be */
export function usableAt(key: { enabled: boolean; status: KeyStatus }, now: number, model?: string): number {
  if (!key.enabled || key.status.state === "invalid") return 0;
  const whole = key.status.state === "limited" && holds(key.status.until, now) ? Date.parse(key.status.until ?? "") : 0;
  const limit = model ? key.status.models?.[model]?.until : undefined;
  return Math.max(whole, holds(limit, now) ? Date.parse(limit ?? "") : 0);
}

/** what one vendor answer does to the key that made the request */
export type Verdict =
  | { kind: "ok" }
  | { kind: "invalid"; code?: string; reason?: string }
  /** a 429. With `model` the limit holds for that model only, else for the whole key. */
  | { kind: "limited"; until: number; model?: string; code?: string; reason?: string }
  /** 5xx or a network error. The state stays and the next key tries. */
  | { kind: "next" }
  /** another 4xx. The state stays and the answer goes back unchanged. */
  | { kind: "answer" };

const LIMIT_MS = 10 * 60 * 1000;
const INVALID_400 = /API_KEY_INVALID|API key not valid|API key expired/i;

/** the code and message of a vendor error body in the shapes the vendors use */
export function vendorError(body: string): { code?: string; reason?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body.trim() ? { reason: body.trim().slice(0, 300) } : {};
  }
  const error = isObject(parsed) ? parsed.error : undefined;
  if (typeof error === "string") return { code: error, reason: isObject(parsed) && typeof parsed.message === "string" ? parsed.message.slice(0, 300) : undefined };
  if (!isObject(error)) return {};
  const details = Array.isArray(error.details) ? error.details : [];
  const detail = details.find((d): d is Record<string, unknown> => isObject(d) && typeof d.reason === "string");
  const code = [detail?.reason, error.code, error.type, error.status].find((c) => typeof c === "string" && c) as string | undefined;
  return { code, reason: typeof error.message === "string" ? error.message.slice(0, 300) : undefined };
}

/** the wait of a Google `RetryInfo` detail in milliseconds, for example `"41s"` or `"1.5s"` */
function retryDelay(body: string): number | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const error = isObject(parsed) ? parsed.error : undefined;
  const details = isObject(error) && Array.isArray(error.details) ? error.details : [];
  for (const d of details) {
    if (!isObject(d) || typeof d["@type"] !== "string" || !d["@type"].endsWith("google.rpc.RetryInfo") || typeof d.retryDelay !== "string") continue;
    const seconds = /^(\d+(?:\.\d+)?)s$/.exec(d.retryDelay.trim());
    if (seconds) return Number(seconds[1]) * 1000;
  }
  return undefined;
}

const PAYMENT_MS = 60 * 60 * 1000;

/**
 * applies the key health table to a vendor answer for a request of `model`. A 429 limits the model when the request
 * named one, and the whole key without a model or for OpenAI `insufficient_quota`. The limit ends at Retry-After, else
 * at Google's RetryInfo delay, else after ten minutes. A 402 (no credits for the model) limits the same way for an hour.
 */
export function judge(status: number, headers: Headers, body: string, now: number, model?: string): Verdict {
  if (status >= 200 && status < 300) return { kind: "ok" };
  const error = vendorError(body);
  if (status === 401 || status === 403 || (status === 400 && INVALID_400.test(body))) return { kind: "invalid", ...error };
  if (status === 402) return { kind: "limited", until: now + PAYMENT_MS, ...error, ...(model && { model }) };
  const quota = error.code === "insufficient_quota";
  if (status === 429 || quota) {
    const delay = retryDelay(body);
    const until = retryAfter(headers, now) ?? (delay === undefined ? now + LIMIT_MS : now + delay);
    return { kind: "limited", until, ...error, ...(model && !quota && { model }) };
  }
  if (status >= 500) return { kind: "next" };
  return { kind: "answer" };
}

/** the key's status after a verdict on a request for `model`. Ended model limits are dropped. */
export function nextStatus(status: KeyStatus, verdict: Verdict, model: string | undefined, now: number): KeyStatus {
  if (verdict.kind === "next" || verdict.kind === "answer") return status;
  const at = new Date(now).toISOString();
  const models = Object.fromEntries(Object.entries(status.models ?? {}).filter(([id, limit]) => holds(limit.until, now) && !(verdict.kind === "ok" && id === model)));
  const kept = Object.keys(models).length ? { models } : {};
  if (verdict.kind === "ok") return { state: "ok", at, ...kept };
  const detail = { ...(verdict.code && { code: verdict.code }), ...(verdict.reason && { reason: verdict.reason }) };
  if (verdict.kind === "invalid") return { state: "invalid", ...detail, at, ...kept };
  const until = new Date(verdict.until).toISOString();
  if (!verdict.model) return { state: "limited", ...detail, at, until, ...kept };
  const { models: _old, ...rest } = status;
  return { ...rest, models: { ...models, [verdict.model]: { until, ...detail, at } } };
}

/**
 * the key's status with its limit for `model` removed, or without a model with every model limit and a limit of the
 * whole key removed. An invalid key stays invalid.
 */
export function clearedStatus(status: KeyStatus, model?: string): KeyStatus {
  const { models, ...rest } = status;
  const left = model ? Object.fromEntries(Object.entries(models ?? {}).filter(([id]) => id !== model)) : {};
  const kept = Object.keys(left).length ? { models: left } : {};
  if (model || rest.state !== "limited") return { ...rest, ...kept };
  return { state: "", ...(rest.at && { at: rest.at }) };
}
