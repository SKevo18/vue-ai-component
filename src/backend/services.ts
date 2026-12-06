import type { Dialect } from "../core/types";

export type KeyServiceId = "openai-platform" | "anthropic-claude-platform" | "google-studio";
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
  /** RFC 3339, the end of a limit */
  until?: string;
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

/** whether a request may use the key now. Disabled, invalid and still limited keys are skipped. */
export function usableKey(key: { enabled: boolean; status: KeyStatus }, now: number): boolean {
  if (!key.enabled || key.status.state === "invalid") return false;
  return !(key.status.state === "limited" && key.status.until && Date.parse(key.status.until) > now);
}

/** what one vendor answer does to the key that made the request */
export type Verdict =
  | { kind: "ok"; status: KeyStatus }
  | { kind: "invalid"; status: KeyStatus }
  | { kind: "limited"; status: KeyStatus }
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

/** the end of a 429 limit from Retry-After in seconds or as an HTTP date, else ten minutes */
function limitUntil(headers: Headers, now: number): number {
  const value = headers.get("retry-after")?.trim();
  if (value) {
    if (/^\d+$/.test(value)) return now + Number(value) * 1000;
    const date = Date.parse(value);
    if (!Number.isNaN(date)) return date;
  }
  return now + LIMIT_MS;
}

/** applies the key health table to a vendor answer. `body` is read only for answers that need it. */
export function judge(status: number, headers: Headers, body: string, now: number): Verdict {
  const at = new Date(now).toISOString();
  if (status >= 200 && status < 300) return { kind: "ok", status: { state: "ok", at } };
  const error = vendorError(body);
  const quota = error.code === "insufficient_quota";
  if (status === 401 || status === 402 || status === 403 || (status === 400 && INVALID_400.test(body))) {
    return { kind: "invalid", status: { state: "invalid", ...error, at } };
  }
  if (status === 429 || quota) return { kind: "limited", status: { state: "limited", ...error, at, until: new Date(limitUntil(headers, now)).toISOString() } };
  if (status >= 500) return { kind: "next" };
  return { kind: "answer" };
}

/** whether the answer of `status` needs its body read to be judged */
export function needsBody(status: number): boolean {
  return status >= 400;
}
