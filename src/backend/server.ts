import { retryAfter, toAiError } from "../core/sse";
import { AiError } from "../core/types";
import { KEY_SERVICES, LOGIN_SERVICES, SERVICE_INFO, service as serviceInfo, type KeyServiceId, type KeyStatus, type LoginServiceId, type ServiceId, type ServiceSettings, type ServiceUse } from "./services";
import type { AiBackend, AiConnection, AiModel, ChatTransport, LoginResult, LoginStart, MediaBackend, MediaContent } from "./types";

/** a login service's entry of `GET status` */
export interface ServerLoginStatus {
  kind: "login";
  /** the site toggle is on and the host allows the user */
  enabled: boolean;
  connected: boolean;
  email?: string;
  account_id?: string;
  expires_at?: string;
  /** false when the credential was sealed with another browser's key */
  key_match?: boolean;
}

/** a key service's entry of `GET status`, listed while the site has an enabled key for it */
export interface ServerSiteStatus {
  kind: "site";
  /** the host lets the user use the site keys */
  enabled: boolean;
  /** enabled and at least one key is not invalid */
  connected: boolean;
  /** the site's default models and voice */
  uses?: { chat?: string; image?: string; speech?: string; voice?: string };
  /** the uses whose model lists hold only the admin's allowlist */
  restricted?: Partial<Record<ServiceUse, boolean>>;
}

export type ServerServiceStatus = ServerLoginStatus | ServerSiteStatus;

type Overrides = Partial<Omit<AiConnection, "id" | "kind" | "connected" | "enabled">> & {
  /** shown in the paste step of a sign-in */
  hint?: string;
};

/** a service id, or one with overrides of its default name, links and texts */
export type ServerService = ServiceId | ({ id: ServiceId } & Overrides);

export interface ServerBackendOptions {
  /** where the aiserver handler is mounted, for example `/api/ai` */
  baseUrl: string;
  fetch?: typeof fetch;
  /** extra headers of every request, for example a browser key the server seals credentials with */
  headers?: HeadersInit | (() => HeadersInit);
  /** the listed kinds, default both. `site` lists the site key pools as `site:<service>`. */
  kinds?: ("login" | "site")[];
  /** the listed services in this order, default every service the server lists with sign-ins first */
  services?: ServerService[];
  /** user-facing text for an error code, default the server's message */
  message?: (code: string, fallback: string) => string;
  /** adjusts each listed connection, for example with a note when `key_match` is false */
  connection?: (connection: AiConnection, status: ServerServiceStatus) => AiConnection;
}

const LOGIN_DEFAULTS: Record<LoginServiceId, Overrides> = {
  "openai-oauth": { login: "paste", hint: "The page after the sign-in does not load. Copy its address and paste it here." },
  "openai-codex": { login: "device", wire: { reasoning: true } },
  "anthropic-claude-code": { login: "paste" },
  "google-antigravity": { login: "paste" },
};

const SITE_PREFIX = "site:";

/** server codes that mean the browser must sign in again */
const AUTH_CODES = /^(not_connected|oauth_expired|oauth_key_(missing|mismatch|invalid)|unauthorized)$/;

interface StartResponse {
  flow: "device" | "code";
  login_id: string;
  authorize_url?: string;
  verification_url?: string;
  user_code?: string;
  interval?: number;
  expires_in: number;
}

interface StatusResponse {
  services?: Partial<Record<string, ServerServiceStatus>>;
}

interface ServerError {
  code: string;
  message: string;
  /** `{error: code, message}`, the shape of some hosts, which the harness cannot read */
  flat: boolean;
  fields?: Record<string, string>;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** the code and message of a server error, `{error: {code, message, fields}}` or `{error: code, message}` */
function serverError(body: string): ServerError | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  const { error } = parsed;
  if (typeof error === "string") return { code: error, message: typeof parsed.message === "string" ? parsed.message : error, flat: true };
  if (isObject(error) && typeof error.code === "string") {
    const fields = isObject(error.fields) ? Object.fromEntries(Object.entries(error.fields).map(([k, v]) => [k, String(v)])) : undefined;
    return { code: error.code, message: typeof error.message === "string" ? error.message : error.code, flat: false, fields };
  }
  return null;
}

/** a server error with the field paths of a 422 validation answer */
export class ServerFieldsError extends AiError {
  /** messages by field path, for example `services.google-studio.keys.0.secret` */
  fields: Record<string, string>;

  constructor(message: string, status: number, code: string, fields: Record<string, string>) {
    super("bad_request", message, status, code);
    this.name = "ServerFieldsError";
    this.fields = fields;
  }
}

type Call = <T>(method: string, path: string, body?: unknown, signal?: AbortSignal) => Promise<{ status: number; data: T }>;

interface ClientOptions {
  baseUrl: string;
  fetch?: typeof fetch;
  headers?: HeadersInit | (() => HeadersInit);
  message?: (code: string, fallback: string) => string;
}

interface Client {
  base: string;
  fetch: typeof fetch;
  headers(extra?: Record<string, string>): Headers;
  message(code: string, fallback: string): string;
  call: Call;
}

function serverClient(options: ClientOptions): Client {
  const base = options.baseUrl.replace(/\/+$/, "");
  const doFetch = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const message = (code: string, fallback: string) => options.message?.(code, fallback) ?? fallback;

  function headers(extra: Record<string, string> = {}): Headers {
    const h = new Headers(typeof options.headers === "function" ? options.headers() : options.headers);
    for (const [k, v] of Object.entries(extra)) h.set(k, v);
    return h;
  }

  async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<{ status: number; data: T }> {
    let res: Response;
    try {
      res = await doFetch(base + path, {
        method,
        credentials: "same-origin",
        // a JSON content type on every write, with or without a body, passes CSRF checks that demand one
        headers: headers(method === "GET" ? {} : { "Content-Type": "application/json" }),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
    } catch (e) {
      if ((e as Error)?.name === "AbortError" || signal?.aborted) throw new AiError("aborted", "aborted");
      throw new AiError("network", (e as Error)?.message || "network error");
    }
    const text = await res.text();
    if (!res.ok) {
      const e = serverError(text);
      if (!e) throw toAiError(res.status, text, res.headers);
      if (e.fields) throw new ServerFieldsError(message(e.code, e.message), res.status, e.code, e.fields);
      const kind = res.status === 401 || res.status === 403 || AUTH_CODES.test(e.code) ? "auth" : res.status === 429 ? "rate_limit" : res.status >= 500 ? "server" : "bad_request";
      throw new AiError(kind, message(e.code, e.message), res.status, e.code, res.status === 429 ? retryAfter(res.headers) : undefined);
    }
    return { status: res.status, data: (text ? JSON.parse(text) : null) as T };
  }

  return { base, fetch: doFetch, headers, message, call };
}

/**
 * a chat error of the server itself gets the vendor shape the harness reads, and sign-in errors become 401. Retry-After
 * stays, so the caller learns when a limit ends.
 */
async function chatError(res: Response, message: Client["message"]): Promise<Response> {
  if (res.ok) return res;
  const text = await res.text();
  const e = serverError(text);
  if (!e || !(e.flat || AUTH_CODES.test(e.code) || e.code.startsWith("oauth_"))) return new Response(text, { status: res.status, headers: res.headers });
  const status = AUTH_CODES.test(e.code) ? 401 : res.status;
  const headers = new Headers({ "Content-Type": "application/json" });
  const retry = res.headers.get("Retry-After");
  if (retry) headers.set("Retry-After", retry);
  return new Response(JSON.stringify({ error: { code: e.code, message: message(e.code, e.message) } }), { status, headers });
}

/** the connection of a service status. Login services keep their id, site pools become `site:<service>`. */
function serverConnection(service: ServiceId, st: ServerServiceStatus, override: Overrides = {}): AiConnection {
  const info = SERVICE_INFO[service];
  const { hint: _override, ...over } = override;
  if (st.kind === "site") {
    return { name: info.name, dialect: info.dialect, docsUrl: info.docsUrl, ...over, id: SITE_PREFIX + service, kind: "site", connected: st.connected, enabled: st.enabled, ...(st.restricted && { restricted: { ...st.restricted } }) };
  }
  const { hint: _hint, ...defaults } = LOGIN_DEFAULTS[service as LoginServiceId] ?? {};
  const here = st.connected && st.key_match !== false;
  return {
    name: info.name,
    dialect: info.dialect,
    ...defaults,
    ...over,
    id: service,
    kind: "subscription",
    connected: here,
    account: here ? st.email || st.account_id || undefined : undefined,
    enabled: st.enabled,
  };
}

interface MediaAnswer {
  data?: { b64_json?: string; mime_type?: string }[];
}

/** the image and speech routes. A service without the kind answers 404, which lists no models. */
function mediaRoutes(call: Call, route: (id: string) => Promise<string>): MediaBackend {
  async function list(id: string, path: string, signal?: AbortSignal): Promise<AiModel[]> {
    try {
      const { data } = await call<{ models?: AiModel[] }>("GET", `/${await route(id)}/${path}`, undefined, signal);
      return data.models ?? [];
    } catch (e) {
      if (e instanceof AiError && e.status === 404) return [];
      throw e;
    }
  }
  async function make(id: string, path: string, request: unknown, signal?: AbortSignal): Promise<MediaContent> {
    const { data } = await call<MediaAnswer | null>("POST", `/${await route(id)}/${path}`, request, signal);
    const first = data?.data?.[0];
    if (!first?.b64_json) throw new AiError("server", "The server returned no media.");
    return { data: first.b64_json, mimeType: first.mime_type ?? "application/octet-stream" };
  }
  return {
    imageModels: (id, signal) => list(id, "image-models", signal),
    speechModels: (id, signal) => list(id, "speech-models", signal),
    generateImage: (id, request, signal) => make(id, "images", request, signal),
    synthesizeSpeech: (id, request, signal) => make(id, "speech", request, signal),
  };
}

/** the service ids the backend lists, in order */
function listedServices(options: ServerBackendOptions, listed: { id: ServiceId }[]): ServiceId[] {
  const kinds = options.kinds ?? ["login", "site"];
  const all: ServiceId[] = options.services ? listed.map((s) => s.id) : [...LOGIN_SERVICES, ...KEY_SERVICES];
  return all.filter((id) => kinds.includes(SERVICE_INFO[id].kind === "login" ? "login" : "site"));
}

/** the server backend, which always has the sign-in methods */
export type ServerBackend = AiBackend & MediaBackend & Required<Pick<AiBackend, "startLogin" | "completeLogin" | "logout">>;

/**
 * The backend of a server running the aiserver handler, with subscription sign-ins and the site's key pools behind the
 * server's proxy. Merge it with createBrowserKeys to offer the user's own keys next to them.
 */
export function createServerBackend(options: ServerBackendOptions): ServerBackend {
  const { base, fetch: doFetch, headers, message, call } = serverClient(options);
  const listed = (options.services ?? []).map((s) => (typeof s === "string" ? { id: s } : s));
  const overrides = new Map<string, Overrides>(listed.map(({ id, ...rest }) => [id, rest]));
  const ids = listedServices(options, listed);
  const logins = new Map<string, string>();
  /** the service and status of each listed connection id */
  const statuses = new Map<string, { service: ServiceId; status: ServerServiceStatus }>();

  /** the path segment of a connection, listing the connections first when they are unknown */
  async function route(id: string, kind?: ServerServiceStatus["kind"]): Promise<string> {
    if (!statuses.size) await backend.connections();
    const entry = statuses.get(id);
    if (!entry || (kind && entry.status.kind !== kind)) throw new AiError("bad_request", `Unknown connection ${id}`);
    return encodeURIComponent(entry.service);
  }

  const backend: ServerBackend = {
    async connections() {
      const { data } = await call<StatusResponse>("GET", "/status");
      const found = data?.services ?? {};
      statuses.clear();
      const out: AiConnection[] = [];
      for (const id of ids) {
        const st = found[id];
        // a status of the other kind is a server that does not match this package
        if (!st || st.kind !== (SERVICE_INFO[id].kind === "login" ? "login" : "site")) continue;
        const c = serverConnection(id, st, overrides.get(id));
        statuses.set(c.id, { service: id, status: st });
        out.push(options.connection ? options.connection(c, st) : c);
      }
      return out;
    },

    async startLogin(id): Promise<LoginStart> {
      const p = await route(id, "login");
      const { data } = await call<StartResponse>("POST", `/oauth/${p}/start`);
      logins.set(id, data.login_id);
      if (data.flow === "device") return { kind: "device", url: data.verification_url ?? "", code: data.user_code ?? "", interval: data.interval ?? 5, expiresIn: data.expires_in };
      return { kind: "paste", url: data.authorize_url ?? "", hint: overrides.get(id)?.hint ?? LOGIN_DEFAULTS[id as LoginServiceId]?.hint, expiresIn: data.expires_in };
    },

    async completeLogin(id, pasted): Promise<LoginResult> {
      const p = await route(id, "login");
      const loginId = logins.get(id);
      if (!loginId) throw new AiError("bad_request", message("oauth_login", "The sign-in attempt is unknown or expired. Start again."), 400, "oauth_login");
      const { status } = await call("POST", `/oauth/${p}/complete`, { login_id: loginId, code: (pasted ?? "").trim() });
      if (status === 202) return "pending";
      logins.delete(id);
      return "connected";
    },

    async logout(id) {
      await call("DELETE", `/oauth/${await route(id, "login")}`);
    },

    async models(id, signal): Promise<AiModel[]> {
      const { data } = await call<{ models?: AiModel[] }>("GET", `/${await route(id)}/models`, undefined, signal);
      return data.models ?? [];
    },

    ...mediaRoutes(call, (id) => route(id)),

    /** the caller sends through core/sse send, which turns a failed response into an AiError */
    transport(id): ChatTransport {
      return async ({ body }, signal) => {
        const res = await doFetch(`${base}/${await route(id)}/chat`, {
          method: "POST",
          credentials: "same-origin",
          headers: headers({ "Content-Type": "application/json", Accept: "text/event-stream" }),
          body: JSON.stringify(body),
          signal,
        });
        return chatError(res, message);
      };
    },
  };
  return backend;
}

/** one key of the site document, the secret masked */
export interface SiteKey {
  id: string;
  label: string;
  hint: string;
  enabled: boolean;
  /** env keys come from the server's environment and take only `enabled` */
  source: "admin" | "env";
  status: KeyStatus;
}

export interface SiteService {
  keys: SiteKey[];
  settings: ServiceSettings;
}

/** the site document as `GET admin/site` answers it */
export interface SiteAdmin {
  /** the sign-in toggles of the login services the server offers */
  logins: Partial<Record<LoginServiceId, boolean>>;
  services: Record<KeyServiceId, SiteService>;
  /** the environment variable of each key service's env keys */
  env: Partial<Record<KeyServiceId, string>>;
}

/** a key to save. Without `id` it is new and needs `secret`. An existing key keeps its secret unless one is given. */
export interface SiteKeyInput {
  id?: string;
  label: string;
  enabled: boolean;
  secret?: string;
}

export interface SiteAdminInput {
  logins: Partial<Record<LoginServiceId, boolean>>;
  services: Partial<Record<KeyServiceId, { keys: SiteKeyInput[]; settings: ServiceSettings }>>;
}

export interface SiteAdminClient {
  load(): Promise<SiteAdmin>;
  /** a 422 answer throws ServerFieldsError with the field paths */
  save(input: SiteAdminInput): Promise<SiteAdmin>;
  /** verifies every enabled key of the service by listing models */
  check(service: KeyServiceId): Promise<SiteAdmin>;
  /** removes a site key's limit for `model`, or all its limits. An invalid key stays invalid. */
  clearLimits(service: KeyServiceId, keyId: string, model?: string): Promise<SiteAdmin>;
  /** the vendor's models through a usable site key, ignoring the allowlist */
  models(service: KeyServiceId, use: ServiceUse, signal?: AbortSignal): Promise<AiModel[]>;
}

export type SiteAdminOptions = ClientOptions;

/** the site administration routes of the aiserver handler */
export function createSiteAdmin(options: SiteAdminOptions): SiteAdminClient {
  const { call } = serverClient(options);
  const segment = (service: KeyServiceId) => {
    if (serviceInfo(service)?.kind !== "key") throw new AiError("bad_request", `Unknown key service ${service}`);
    return encodeURIComponent(service);
  };
  return {
    load: async () => (await call<SiteAdmin>("GET", "/admin/site")).data,
    save: async (input) => (await call<SiteAdmin>("PUT", "/admin/site", input)).data,
    check: async (service) => (await call<SiteAdmin>("POST", `/admin/site/${segment(service)}/check`)).data,
    clearLimits: async (service, keyId, model) => (await call<SiteAdmin>("POST", `/admin/site/${segment(service)}/keys/${encodeURIComponent(keyId)}/clear`, model ? { model } : undefined)).data,
    async models(service, use, signal) {
      const { data } = await call<{ models?: AiModel[] }>("GET", `/admin/site/${segment(service)}/models?use=${encodeURIComponent(use)}`, undefined, signal);
      return data?.models ?? [];
    },
  };
}
