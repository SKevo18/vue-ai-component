import { base64 } from "../core/attachments";
import { toAiError } from "../core/sse";
import { AiError } from "../core/types";
import { audioType, GEMINI_VOICES, geminiImageBody, geminiInline, geminiKind, geminiOrder, geminiSpeechBody, openaiImage, openaiImageBody, openaiSpeechBody, openaiSpeechModels, playableAudio, type GeminiAnswer } from "../providers/media";
import { knownVoice, openrouterAudioType, openrouterChatModels, openrouterImage, openrouterImageBody, openrouterImageModels, openrouterSpeechBody, openrouterSpeechModels, openrouterSpeechOptions, type OpenRouterModel } from "../providers/openrouter";
import { clearedStatus, deepMerge, judge, KEY_SERVICES, nextStatus, SERVICE_INFO, settingsErrors, usableAt, usableKey, type KeyServiceId, type KeyStatus, type ServiceSettings, type ServiceUse, type Verdict } from "./services";
import { hasKeyPools, type AiBackend, type AiConnection, type AiModel, type BrowserKey, type BrowserPool, type ChatTransport, type ImageRequest, type KeyPools, type MediaBackend, type MediaContent, type SpeechRequest } from "./types";

const ORIGINS: Record<KeyServiceId, string> = {
  "openai-platform": "https://api.openai.com",
  "anthropic-claude-platform": "https://api.anthropic.com",
  "google-studio": "https://generativelanguage.googleapis.com",
  openrouter: "https://openrouter.ai/api",
};

/** the browser keys of the old single-key storage, `<prefix>key:<provider>`, and the pools they move to */
const OLD_KEYS: [string, KeyServiceId][] = [
  ["openai", "openai-platform"],
  ["anthropic", "anthropic-claude-platform"],
  ["gemini", "google-studio"],
];

/** the chat model list of each service, which also checks a key. OpenRouter's user list needs the key. */
const MODEL_PATHS: Record<KeyServiceId, string> = {
  "openai-platform": "/v1/models",
  "anthropic-claude-platform": "/v1/models?limit=1000",
  "google-studio": "/v1beta/models?pageSize=1000",
  openrouter: "/v1/models/user",
};

/** how long OpenRouter's speech catalog is kept */
const SPEECH_CATALOG_MS = 5 * 60 * 1000;

/** the model list of a use */
function modelsPath(s: KeyServiceId, use: ServiceUse): string {
  if (s !== "openrouter" || use === "chat") return MODEL_PATHS[s];
  return use === "image" ? "/v1/images/models" : "/v1/audio/speech/models";
}

const OPENAI_SKIP = /image|realtime|audio|tts|transcribe|search|instruct|embedding|moderation|dall-e|whisper/;

interface StoredKey {
  id: string;
  label: string;
  key: string;
  enabled: boolean;
  status: KeyStatus;
}

interface StoredPool {
  keys: StoredKey[];
  settings: ServiceSettings;
}

type Stored = Partial<Record<KeyServiceId, StoredPool>>;

export interface BrowserKeysOptions {
  /** default `ai:`. The pools live under `<prefix>services`. */
  prefix?: string;
  storage?: Storage;
  /** the offered key services in this order, default all of them */
  services?: KeyServiceId[];
  fetch?: typeof fetch;
  /** the app's address, sent to OpenRouter as HTTP-Referer for attribution. Default the page's origin. */
  appUrl?: string;
  /** the app's name, sent to OpenRouter as X-OpenRouter-Title for attribution */
  appName?: string;
}

export type BrowserKeys = AiBackend & MediaBackend & KeyPools & Required<Pick<AiBackend, "clearBrowserKeys">>;

function mask(key: string): string {
  return key.length > 12 ? `${key.slice(0, 3)}...${key.slice(-4)}` : "...";
}

function newId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** the app attribution OpenRouter asks for, both headers allowed by its CORS */
interface App {
  url?: string;
  name?: string;
}

function headers(s: KeyServiceId, key: string, app: App = {}): Record<string, string> {
  if (s === "openrouter") return { Authorization: `Bearer ${key}`, ...(app.url && { "HTTP-Referer": app.url }), ...(app.name && { "X-OpenRouter-Title": app.name }) };
  if (s === "openai-platform") return { Authorization: `Bearer ${key}` };
  if (s === "anthropic-claude-platform") return { "x-api-key": key, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" };
  return { "x-goog-api-key": key };
}

const generateContent = (model: string) => `/v1beta/models/${encodeURIComponent(model)}:generateContent`;

/** a model list answer of any of the vendors */
interface VendorModels {
  data?: ({ id: string; created?: number; display_name?: string } & OpenRouterModel)[];
  models?: { name: string; displayName?: string; supportedGenerationMethods?: string[] }[];
}

/** the models of one use from a vendor's model list */
function parseModels(s: KeyServiceId, use: ServiceUse, answer: VendorModels): AiModel[] {
  if (s === "openai-platform") {
    const all = answer.data ?? [];
    if (use === "speech") return openaiSpeechModels(all);
    const wanted = use === "image" ? (id: string) => /^gpt-image/.test(id) : (id: string) => /^(gpt-|chatgpt-|o\d)/.test(id) && !OPENAI_SKIP.test(id);
    return all
      .filter((m) => wanted(m.id))
      .toSorted((a, b) => (b.created ?? 0) - (a.created ?? 0))
      .map((m) => ({ id: m.id }));
  }
  if (s === "anthropic-claude-platform") return (answer.data ?? []).map((m) => ({ id: m.id, name: m.display_name }));
  if (s === "openrouter") {
    const list = answer.data ?? [];
    return use === "chat" ? openrouterChatModels(list) : use === "image" ? openrouterImageModels(list) : openrouterSpeechModels(list);
  }
  return (answer.models ?? [])
    .filter((m) => m.supportedGenerationMethods?.includes("generateContent"))
    .map((m) => ({ id: m.name.replace(/^models\//, ""), name: m.displayName, ...(use === "speech" && { voices: GEMINI_VOICES }) }))
    .filter((m) => geminiKind(m.id) === use)
    .toSorted(geminiOrder);
}

/** the list with the settings' default model first, and for speech the default voice first */
function withDefaults(models: AiModel[], settings: ServiceSettings, use: ServiceUse): AiModel[] {
  const chosen = settings[use]?.model;
  const voice = use === "speech" ? settings.speech?.voice : undefined;
  let out = models;
  if (chosen) out = [models.find((m) => m.id === chosen) ?? { id: chosen }, ...models.filter((m) => m.id !== chosen)];
  if (voice)
    out = out.map((m) => {
      const own = knownVoice(m.voices ?? [], voice);
      return { ...m, voices: [own, ...(m.voices ?? []).filter((v) => v !== own)] };
    });
  return out;
}

/** throws the vendor error of a failed answer */
async function ok(res: Response): Promise<Response> {
  if (res.ok) return res;
  throw toAiError(res.status, await res.text().catch(() => ""), res.headers);
}

const emptyPool = (): StoredPool => ({ keys: [], settings: {} });

function masked(pool: StoredPool | undefined): BrowserPool {
  return { keys: (pool?.keys ?? []).map((k) => ({ id: k.id, label: k.label, hint: mask(k.key), enabled: k.enabled, status: k.status })), settings: pool?.settings ?? {} };
}

/** a parsed storage value with every malformed entry dropped */
function parseStored(raw: string | null | undefined): Stored {
  let parsed: unknown;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    return {};
  }
  const out: Stored = {};
  if (!parsed || typeof parsed !== "object") return out;
  for (const s of KEY_SERVICES) {
    const pool: Partial<StoredPool> | undefined = Object.hasOwn(parsed, s) ? Reflect.get(parsed, s) : undefined;
    if (!pool || typeof pool !== "object") continue;
    const keys = Array.isArray(pool.keys) ? pool.keys.filter((k): k is StoredKey => !!k && typeof k.id === "string" && typeof k.key === "string") : [];
    out[s] = {
      keys: keys.map((k) => ({ id: k.id, label: typeof k.label === "string" ? k.label : "", key: k.key, enabled: k.enabled !== false, status: k.status && typeof k.status === "object" && typeof k.status.state === "string" ? k.status : { state: "" } })),
      settings: pool.settings && typeof pool.settings === "object" ? pool.settings : {},
    };
  }
  return out;
}

interface PoolStore {
  load(): Stored;
  update(change: (doc: Stored) => void): void;
  /** stores the health of keys after a request for `model` and never throws, so the request still answers */
  record(s: KeyServiceId, health: Map<string, Verdict>, model?: string): void;
  clear(): void;
}

function poolStore(prefix: string, storage: () => Storage | undefined): PoolStore {
  const docKey = `${prefix}services`;
  let migrated = false;

  /** moves the keys of the old storage into the pools, once */
  function migrate(store: Storage) {
    const found = OLD_KEYS.flatMap(([old, s]) => {
      const key = store.getItem(`${prefix}key:${old}`)?.trim();
      return key ? [{ old, s, key }] : [];
    });
    if (found.length) {
      const doc = parseStored(store.getItem(docKey));
      for (const { s, key } of found) {
        const pool = (doc[s] ??= emptyPool());
        if (!pool.keys.some((k) => k.key === key)) pool.keys.push({ id: newId(), label: "", key, enabled: true, status: { state: "" } });
      }
      store.setItem(docKey, JSON.stringify(doc));
      for (const { old } of found) store.removeItem(`${prefix}key:${old}`);
    }
    migrated = true;
  }

  function load(): Stored {
    try {
      const store = storage();
      if (!store) return {};
      if (!migrated) migrate(store);
      return parseStored(store.getItem(docKey));
    } catch {
      return {};
    }
  }

  function update(change: (doc: Stored) => void) {
    const doc = load();
    change(doc);
    try {
      storage()?.setItem(docKey, JSON.stringify(doc));
    } catch {
      throw new AiError("unknown", "This browser cannot store the keys.");
    }
  }

  return {
    load,
    update,
    record(s, health, model) {
      if (!health.size) return;
      try {
        update((doc) => {
          const now = Date.now();
          for (const k of doc[s]?.keys ?? []) {
            const verdict = health.get(k.id);
            if (verdict) k.status = nextStatus(k.status, verdict, model, now);
          }
        });
      } catch {
        // a browser that refuses to store the health still gets the answer
      }
    },
    clear() {
      const doc = load();
      for (const s of KEY_SERVICES) {
        const pool = doc[s];
        if (pool && Object.keys(pool.settings).length) pool.keys = [];
        else delete doc[s];
      }
      try {
        if (Object.keys(doc).length) storage()?.setItem(docKey, JSON.stringify(doc));
        else storage()?.removeItem(docKey);
        for (const [old] of OLD_KEYS) storage()?.removeItem(`${prefix}key:${old}`);
      } catch {
        throw new AiError("unknown", "This browser cannot remove the keys.");
      }
    },
  };
}

interface Ctx {
  store: PoolStore;
  fetch: typeof fetch;
  /** the next key of each service, kept in memory */
  counters: Map<KeyServiceId, number>;
  /** OpenRouter's speech models with their voices and formats, kept for a few minutes */
  openrouterSpeech?: { at: number; list: Promise<OpenRouterModel[]> };
  app: App;
}

type Attempt = (key: string, base: string, settings: ServiceSettings) => Promise<Response>;

const origin = (s: KeyServiceId, settings: ServiceSettings) => (settings.base_url || ORIGINS[s]).replace(/\/+$/, "");

function unusable(s: KeyServiceId, pool: StoredPool, now: number, model: string | undefined): AiError {
  const name = SERVICE_INFO[s].name;
  const untils = pool.keys.map((k) => usableAt(k, now, model)).filter((at) => at > now);
  if (!untils.length) return new AiError("auth", `No usable ${name} key is saved.`, 503, "no_keys");
  const retryAt = Math.min(...untils);
  const what = model ? `${name} key for ${model}` : `${name} key`;
  return new AiError("rate_limit", `Every ${what} is limited until ${new Date(retryAt).toLocaleTimeString()}.`, 429, "keys_limited", retryAt);
}

/**
 * runs a request for `model` with the usable keys of the service in round-robin order. It goes on to the next key on
 * the answers of the health table and returns the first answer that is not one of them, else the last vendor answer.
 * A limited answer carries the computed end of the limit as Retry-After.
 */
async function balance(ctx: Ctx, s: KeyServiceId, run: Attempt, signal?: AbortSignal, model?: string): Promise<Response> {
  const pool = ctx.store.load()[s] ?? emptyPool();
  const now = Date.now();
  const usable = pool.keys.filter((k) => usableKey(k, now, model));
  if (!usable.length) throw unusable(s, pool, now, model);
  const start = (ctx.counters.get(s) ?? 0) % usable.length;
  ctx.counters.set(s, start + 1);
  const base = origin(s, pool.settings);
  const health = new Map<string, Verdict>();
  let last: Response | null = null;
  let failure: unknown = null;
  try {
    for (const key of [...usable.slice(start), ...usable.slice(0, start)]) {
      let res: Response;
      try {
        res = await run(key.key, base, pool.settings);
      } catch (e) {
        if ((e as Error)?.name === "AbortError" || signal?.aborted) throw new AiError("aborted", "aborted");
        failure = e;
        continue;
      }
      if (res.ok) {
        health.set(key.id, { kind: "ok" });
        return res;
      }
      const body = await res.text().catch(() => "");
      const verdict = judge(res.status, res.headers, body, Date.now(), model);
      const headers = new Headers(res.headers);
      if (verdict.kind === "limited") headers.set("Retry-After", String(Math.max(0, Math.ceil((verdict.until - Date.now()) / 1000))));
      const copy = new Response(body, { status: res.status, statusText: res.statusText, headers });
      if (verdict.kind === "answer") return copy;
      health.set(key.id, verdict);
      last = copy;
    }
  } finally {
    ctx.store.record(s, health, model);
  }
  if (last) return last;
  throw new AiError("network", (failure as Error)?.message || "network error");
}

const fetchModels = (ctx: Ctx, s: KeyServiceId, key: string, base: string, signal?: AbortSignal, path = MODEL_PATHS[s]) => ctx.fetch(base + path, { headers: headers(s, key, ctx.app), signal });

/** a JSON post with the key of each attempt */
function post(ctx: Ctx, s: KeyServiceId, path: string, body: Record<string, unknown>, signal?: AbortSignal): Attempt {
  return (key, base) => ctx.fetch(base + path, { method: "POST", headers: { ...headers(s, key, ctx.app), "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
}

async function listModels(ctx: Ctx, s: KeyServiceId, use: ServiceUse, signal?: AbortSignal): Promise<AiModel[]> {
  if (s === "anthropic-claude-platform" && use !== "chat") return [];
  const res = await ok(await balance(ctx, s, (key, base) => fetchModels(ctx, s, key, base, signal, modelsPath(s, use)), signal));
  const answer: VendorModels = await res.json();
  return withDefaults(parseModels(s, use, answer), ctx.store.load()[s]?.settings ?? {}, use);
}

async function generateImage(ctx: Ctx, s: KeyServiceId, request: ImageRequest, signal?: AbortSignal): Promise<MediaContent> {
  if (s === "anthropic-claude-platform") throw new AiError("bad_request", `${SERVICE_INFO[s].name} cannot generate images`);
  const use = ctx.store.load()[s]?.settings.image;
  const req = { ...request, model: request.model || use?.model || "" };
  if (!req.model) throw new AiError("bad_request", "No image model is chosen.");
  if (s === "openai-platform") {
    const res = await ok(await balance(ctx, s, post(ctx, s, "/v1/images/generations", deepMerge(openaiImageBody(req), use?.body), signal), signal, req.model));
    return openaiImage(await res.json());
  }
  if (s === "openrouter") {
    const res = await ok(await balance(ctx, s, post(ctx, s, "/v1/images", deepMerge(openrouterImageBody(req), use?.body), signal), signal, req.model));
    return openrouterImage(await res.json());
  }
  const res = await ok(await balance(ctx, s, post(ctx, s, generateContent(req.model), deepMerge(geminiImageBody(req), use?.body), signal), signal, req.model));
  const answer: GeminiAnswer = await res.json();
  return geminiInline(answer, "image");
}

/**
 * OpenRouter's entry of a speech model from its public list, kept for five minutes. A `:free` variant reads the entry
 * of its base model. Undefined when the model is not listed or the list cannot be read.
 */
async function speechModel(ctx: Ctx, model: string, signal?: AbortSignal): Promise<OpenRouterModel | undefined> {
  const now = Date.now();
  if (!ctx.openrouterSpeech || now - ctx.openrouterSpeech.at > SPEECH_CATALOG_MS) {
    const list = (async () => {
      const res = await ok(await ctx.fetch(`${origin("openrouter", ctx.store.load().openrouter?.settings ?? {})}/v1/audio/speech/models`, { signal }));
      const answer: { data?: OpenRouterModel[] } = await res.json();
      return answer.data ?? [];
    })();
    ctx.openrouterSpeech = { at: now, list };
  }
  const base = model.replace(/:free$/, "");
  try {
    const list = await ctx.openrouterSpeech.list;
    return list.find((m) => m.id === model) ?? list.find((m) => m.id === base);
  } catch {
    // without the list the request goes out with the defaults, and the next one tries the list again
    ctx.openrouterSpeech = undefined;
    return undefined;
  }
}

async function synthesizeSpeech(ctx: Ctx, s: KeyServiceId, request: SpeechRequest, signal?: AbortSignal): Promise<MediaContent> {
  if (s === "anthropic-claude-platform") throw new AiError("bad_request", `${SERVICE_INFO[s].name} cannot synthesize speech`);
  const use = ctx.store.load()[s]?.settings.speech;
  const voice = request.voice || use?.voice;
  const req: SpeechRequest = { ...request, model: request.model || use?.model || "", ...(voice && { voice }) };
  if (!req.model) throw new AiError("bad_request", "No speech model is chosen.");
  if (s === "openai-platform") {
    const res = await ok(await balance(ctx, s, post(ctx, s, "/v1/audio/speech", deepMerge(openaiSpeechBody(req), use?.body), signal), signal, req.model));
    return { data: await base64(await res.blob()), mimeType: audioType(req.format) };
  }
  if (s === "openrouter") {
    const body = deepMerge(openrouterSpeechBody(req, openrouterSpeechOptions(await speechModel(ctx, req.model, signal))), use?.body);
    const res = await ok(await balance(ctx, s, post(ctx, s, "/v1/audio/speech", body, signal), signal, req.model));
    return playableAudio({ data: await base64(await res.blob()), mimeType: openrouterAudioType(body.response_format, res.headers.get("Content-Type"), req.model) });
  }
  const res = await ok(await balance(ctx, s, post(ctx, s, generateContent(req.model), deepMerge(geminiSpeechBody(req), use?.body), signal), signal, req.model));
  const answer: GeminiAnswer = await res.json();
  return playableAudio(geminiInline(answer, "audio"));
}

/** the chat request of one attempt. Settings fill a missing model and their body wins over the app's. */
function chatAttempt(ctx: Ctx, s: KeyServiceId, model: string, body: Record<string, unknown>, signal?: AbortSignal): Attempt {
  return (key, base, settings) => {
    const chosen = model || settings.chat?.model || "";
    const merged = deepMerge(chosen ? { ...body, model: chosen } : body, settings.chat?.body);
    // OpenRouter keeps no state and refuses requests that ask it to
    const { previous_response_id: _previous, ...stateless } = merged;
    const payload = s === "openrouter" ? { ...stateless, store: false } : merged;
    const init = (data: unknown): RequestInit => ({ method: "POST", headers: { ...headers(s, key, ctx.app), "Content-Type": "application/json", Accept: "text/event-stream" }, body: JSON.stringify(data), signal });
    if (s === "openai-platform" || s === "openrouter") return ctx.fetch(`${base}/v1/responses`, init(payload));
    if (s === "anthropic-claude-platform") return ctx.fetch(`${base}/v1/messages`, init(payload));
    const { model: geminiModel, ...rest } = payload;
    return ctx.fetch(`${base}/v1beta/models/${encodeURIComponent(String(geminiModel ?? ""))}:streamGenerateContent?alt=sse`, init(rest));
  };
}

/** a new key, stored when the vendor lists models with it or answers with a limit */
async function addKey(ctx: Ctx, s: KeyServiceId, secret: string, label: string): Promise<BrowserKey> {
  const key = secret.trim();
  if (!key) throw new AiError("bad_request", "The key is empty.");
  let res: Response;
  try {
    res = await fetchModels(ctx, s, key, origin(s, ctx.store.load()[s]?.settings ?? {}));
  } catch (e) {
    throw new AiError("network", (e as Error)?.message || "network error");
  }
  const body = res.ok ? "" : await res.text().catch(() => "");
  const verdict = judge(res.status, res.headers, body, Date.now());
  if (verdict.kind !== "ok" && verdict.kind !== "limited") throw toAiError(res.status, body, res.headers);
  const stored: StoredKey = { id: newId(), label: label.trim(), key, enabled: true, status: nextStatus({ state: "" }, verdict, undefined, Date.now()) };
  ctx.store.update((doc) => (doc[s] ??= emptyPool()).keys.push(stored));
  return { id: stored.id, label: stored.label, hint: mask(key), enabled: true, status: stored.status };
}

async function checkKeys(ctx: Ctx, s: KeyServiceId): Promise<BrowserPool> {
  const pool = ctx.store.load()[s] ?? emptyPool();
  const base = origin(s, pool.settings);
  const health = new Map<string, Verdict>();
  await Promise.all(
    pool.keys
      .filter((k) => k.enabled)
      .map(async (k) => {
        const res = await fetchModels(ctx, s, k.key, base).catch(() => null);
        if (res) health.set(k.id, judge(res.status, res.headers, res.ok ? "" : await res.text().catch(() => ""), Date.now()));
      }),
  );
  ctx.store.update((doc) => {
    const now = Date.now();
    for (const k of doc[s]?.keys ?? []) {
      const verdict = health.get(k.id);
      if (verdict) k.status = nextStatus(k.status, verdict, undefined, now);
    }
  });
  return masked(ctx.store.load()[s]);
}

/**
 * The user's own API keys in browser storage, several per key service. Requests balance over the usable keys of a
 * service and skip failing keys, recording why they failed.
 */
export function createBrowserKeys(options: BrowserKeysOptions = {}): BrowserKeys {
  const store = poolStore(options.prefix ?? "ai:", () => options.storage ?? globalThis.localStorage);
  const services = options.services ?? KEY_SERVICES;
  const app: App = { url: options.appUrl ?? globalThis.location?.origin, name: options.appName };
  const ctx: Ctx = { store, fetch: options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init)), counters: new Map(), app };

  function keyService(id: string): KeyServiceId {
    const s = services.find((x) => x === id);
    if (!s) throw new AiError("bad_request", `Unknown key service ${id}`);
    return s;
  }

  return {
    async connections(): Promise<AiConnection[]> {
      const doc = store.load();
      return services.map((s) => {
        const { name, dialect, keysUrl, docsUrl, usageUrl } = SERVICE_INFO[s];
        const connected = (doc[s]?.keys ?? []).some((k) => k.enabled && k.status.state !== "invalid");
        return { id: s, kind: "key", dialect, name, connected, enabled: true, keysUrl, docsUrl, usageUrl };
      });
    },
    async pools() {
      const doc = store.load();
      return Object.fromEntries(services.map((s) => [s, masked(doc[s])]));
    },
    addKey: (id, secret, label = "") => addKey(ctx, keyService(id), secret, label),
    async updateKey(id, keyId, patch) {
      const s = keyService(id);
      store.update((doc) => {
        const k = doc[s]?.keys.find((x) => x.id === keyId);
        if (!k) throw new AiError("bad_request", "The key is not saved.");
        if (patch.label !== undefined) k.label = patch.label.trim();
        if (patch.enabled !== undefined) {
          // switching a key back on gives an invalid key another chance
          if (patch.enabled && !k.enabled && k.status.state === "invalid") k.status = { state: "" };
          k.enabled = patch.enabled;
        }
      });
    },
    async removeKey(id, keyId) {
      const s = keyService(id);
      store.update((doc) => {
        const pool = doc[s];
        if (pool) pool.keys = pool.keys.filter((k) => k.id !== keyId);
      });
    },
    async saveSettings(id, settings) {
      const s = keyService(id);
      const fields = Object.keys(settingsErrors(settings));
      if (fields.length) throw new AiError("bad_request", `The settings are not valid: ${fields.join(", ") || "settings"}.`, 422, "validation");
      store.update((doc) => {
        (doc[s] ??= emptyPool()).settings = settings;
      });
    },
    checkKeys: async (id) => checkKeys(ctx, keyService(id)),
    async clearLimits(id, keyId, model) {
      const s = keyService(id);
      store.update((doc) => {
        const k = doc[s]?.keys.find((x) => x.id === keyId);
        if (!k) throw new AiError("bad_request", "The key is not saved.");
        k.status = clearedStatus(k.status, model);
      });
    },
    clearBrowserKeys: async () => store.clear(),
    models: (id, signal) => listModels(ctx, keyService(id), "chat", signal),
    imageModels: (id, signal) => listModels(ctx, keyService(id), "image", signal),
    speechModels: (id, signal) => listModels(ctx, keyService(id), "speech", signal),
    generateImage: (id, request, signal) => generateImage(ctx, keyService(id), request, signal),
    synthesizeSpeech: (id, request, signal) => synthesizeSpeech(ctx, keyService(id), request, signal),
    /** fails over on the HTTP status only, before any body streams */
    transport(id): ChatTransport {
      const s = keyService(id);
      return ({ model, body }, signal) => balance(ctx, s, chatAttempt(ctx, s, model, body, signal), signal, model || store.load()[s]?.settings.chat?.model || undefined);
    },
  };
}

/** the pool methods of a merged backend, each sent to the backend that lists the key service */
function mergePools(merged: AiBackend, backends: AiBackend[], owner: (id: string) => Promise<AiBackend>) {
  const lists = backends.flatMap((b) => (b.pools ? [b.pools.bind(b)] : []));
  if (!lists.length) return;
  async function pool(service: KeyServiceId): Promise<KeyPools> {
    const b = await owner(service);
    if (!hasKeyPools(b)) throw new AiError("bad_request", `${service} has no key pool`);
    return b;
  }
  // the first backend wins a service, like it wins a connection id
  merged.pools = async () => Object.assign({}, ...(await Promise.all(lists.map((list) => list()))).toReversed());
  merged.addKey = async (service, secret, label) => (await pool(service)).addKey(service, secret, label);
  merged.updateKey = async (service, id, patch) => (await pool(service)).updateKey(service, id, patch);
  merged.removeKey = async (service, id) => (await pool(service)).removeKey(service, id);
  merged.saveSettings = async (service, settings) => (await pool(service)).saveSettings(service, settings);
  merged.checkKeys = async (service) => (await pool(service)).checkKeys(service);
  merged.clearLimits = async (service, id, model) => (await pool(service)).clearLimits(service, id, model);
}

/** each id goes to the first backend that lists it. A backend that fails to list is skipped unless all fail. */
export function mergeBackends(...backends: AiBackend[]): AiBackend & MediaBackend {
  const owners = new Map<string, AiBackend>();
  async function owner(id: string): Promise<AiBackend> {
    if (!owners.has(id)) await merged.connections();
    const b = owners.get(id);
    if (!b) throw new AiError("bad_request", `Unknown connection ${id}`);
    return b;
  }
  const merged: AiBackend & MediaBackend = {
    async connections() {
      const settled = await Promise.allSettled(backends.map((b) => b.connections()));
      const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      const first = rejected[0];
      if (first && rejected.length === settled.length) throw first.reason;
      const out: AiConnection[] = [];
      owners.clear();
      settled.forEach((result, i) => {
        const backend = backends[i];
        if (result.status === "rejected" || !backend) return;
        for (const c of result.value) {
          if (owners.has(c.id)) continue;
          owners.set(c.id, backend);
          out.push(c);
        }
      });
      return out;
    },
    async startLogin(id) {
      const b = await owner(id);
      if (!b.startLogin) throw new AiError("bad_request", `${id} has no sign-in`);
      return b.startLogin(id);
    },
    async completeLogin(id, pasted) {
      const b = await owner(id);
      if (!b.completeLogin) throw new AiError("bad_request", `${id} has no sign-in`);
      return b.completeLogin(id, pasted);
    },
    async logout(id) {
      const b = await owner(id);
      if (!b.logout) throw new AiError("bad_request", `${id} cannot sign out`);
      return b.logout(id);
    },
    models: async (id, signal) => (await owner(id)).models(id, signal),
    imageModels: async (id, signal) => (await (await owner(id)).imageModels?.(id, signal)) ?? [],
    speechModels: async (id, signal) => (await (await owner(id)).speechModels?.(id, signal)) ?? [],
    async generateImage(id, request, signal) {
      const b = await owner(id);
      if (!b.generateImage) throw new AiError("bad_request", `${id} cannot generate images`);
      return b.generateImage(id, request, signal);
    },
    async synthesizeSpeech(id, request, signal) {
      const b = await owner(id);
      if (!b.synthesizeSpeech) throw new AiError("bad_request", `${id} cannot synthesize speech`);
      return b.synthesizeSpeech(id, request, signal);
    },
    transport(id) {
      return async (request, signal) => (await owner(id)).transport(id)(request, signal);
    },
  };
  mergePools(merged, backends, owner);
  const clears = backends.flatMap((b) => (b.clearBrowserKeys ? [b.clearBrowserKeys.bind(b)] : []));
  if (clears.length) merged.clearBrowserKeys = async () => {
    await Promise.all(clears.map((clear) => clear()));
  };
  return merged;
}
