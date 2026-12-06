import { afterEach, describe, expect, it, vi } from "vitest";
import { createBrowserKeys, mergeBackends, type BrowserKeys } from "./browser-keys";
import type { KeyServiceId, ServiceSettings } from "./services";
import type { AiBackend } from "./types";

function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() { return items.size; },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => { items.set(key, value); },
    removeItem: (key) => { items.delete(key); },
    key: (index) => [...items.keys()][index] ?? null,
  };
}

const json = (value: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json", ...headers } });

/** a storage with pools of made-up keys, `keys` by service as [id, secret] pairs */
function seeded(keys: Partial<Record<KeyServiceId, [string, string][]>>, settings: Partial<Record<KeyServiceId, ServiceSettings>> = {}, prefix = "ai:") {
  const storage = memoryStorage();
  const doc = Object.fromEntries(
    Object.entries(keys).map(([s, list]) => [s, { keys: list.map(([id, key]) => ({ id, label: id, key, enabled: true, status: { state: "" } })), settings: settings[s as KeyServiceId] ?? {} }]),
  );
  storage.setItem(`${prefix}services`, JSON.stringify(doc));
  return storage;
}

/** the key a vendor request carried */
function keyOf(init: RequestInit | undefined): string {
  const h = new Headers(init?.headers);
  return (h.get("Authorization")?.replace("Bearer ", "") ?? h.get("x-api-key") ?? h.get("x-goog-api-key")) || "";
}

/** a fake vendor that answers per key */
function vendor(answer: (key: string, url: string, init: RequestInit | undefined) => Response) {
  const calls: { url: string; key: string; body: unknown }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const key = keyOf(init);
    calls.push({ url: String(input), key, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return answer(key, String(input), init);
  });
  return { fetch, calls };
}

const chat = { dialect: "responses" as const, model: "gpt-otter", body: { model: "gpt-otter", input: [] } };

async function statuses(keys: BrowserKeys, s: KeyServiceId) {
  return Object.fromEntries(((await keys.pools())[s]?.keys ?? []).map((k) => [k.id, k.status]));
}

afterEach(() => vi.useRealTimers());

describe("browser key pools", () => {
  it("spreads requests round robin across the usable keys", async () => {
    const { fetch, calls } = vendor(() => new Response("data: {}\n\n"));
    const keys = createBrowserKeys({ storage: seeded({ "openai-platform": [["a", "sk-otter-1"], ["b", "sk-otter-2"]] }), fetch });
    for (let i = 0; i < 4; i++) await keys.transport("openai-platform")(chat);
    expect(calls.map((c) => c.key)).toEqual(["sk-otter-1", "sk-otter-2", "sk-otter-1", "sk-otter-2"]);
    expect((await statuses(keys, "openai-platform")).a).toMatchObject({ state: "ok" });
  });

  it("marks a key invalid on 401 with the vendor's reason and answers from the next key", async () => {
    const { fetch, calls } = vendor((key) => (key === "sk-otter-1" ? json({ error: { code: "invalid_api_key", message: "Incorrect API key provided." } }, 401) : new Response("data: otter\n\n")));
    const keys = createBrowserKeys({ storage: seeded({ "openai-platform": [["a", "sk-otter-1"], ["b", "sk-otter-2"]] }), fetch });
    const res = await keys.transport("openai-platform")(chat);
    expect(await res.text()).toBe("data: otter\n\n");
    expect(await statuses(keys, "openai-platform")).toMatchObject({ a: { state: "invalid", code: "invalid_api_key", reason: "Incorrect API key provided." }, b: { state: "ok" } });
    await keys.transport("openai-platform")(chat);
    expect(calls.map((c) => c.key)).toEqual(["sk-otter-1", "sk-otter-2", "sk-otter-2"]);
    expect((await keys.connections()).find((c) => c.id === "openai-platform")?.connected).toBe(true);
  });

  it("skips a key limited for the model until Retry-After passes, then uses it again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-06T10:00:00Z"));
    let limited = true;
    const { fetch, calls } = vendor((key) => (key === "sk-otter-1" && limited ? json({ error: { message: "slow down, otter" } }, 429, { "Retry-After": "120" }) : new Response("ok")));
    const keys = createBrowserKeys({ storage: seeded({ "openai-platform": [["a", "sk-otter-1"], ["b", "sk-otter-2"]] }), fetch });
    await keys.transport("openai-platform")(chat);
    expect((await statuses(keys, "openai-platform")).a).toMatchObject({ state: "", models: { "gpt-otter": { until: "2026-12-06T10:02:00.000Z", reason: "slow down, otter" } } });
    limited = false;
    await keys.transport("openai-platform")(chat);
    await keys.transport("openai-platform")(chat);
    expect(calls.map((c) => c.key)).toEqual(["sk-otter-1", "sk-otter-2", "sk-otter-2", "sk-otter-2"]);
    vi.setSystemTime(new Date("2026-12-06T10:02:01Z"));
    calls.length = 0;
    await keys.transport("openai-platform")(chat);
    await keys.transport("openai-platform")(chat);
    expect(calls.map((c) => c.key).sort()).toEqual(["sk-otter-1", "sk-otter-2"]);
    expect((await statuses(keys, "openai-platform")).a).toEqual({ state: "ok", at: "2026-12-06T10:02:01.000Z" });
  });

  it("limits a key for one model only and keeps serving the others", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-06T10:00:00Z"));
    const exhausted = {
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        message: "You exceeded your current quota.",
        details: [
          { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaDimensions: { model: "gemini-otter-image" } }] },
          { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "5201s" },
        ],
      },
    };
    const { fetch, calls } = vendor((_, url) =>
      url.includes("gemini-otter-image")
        ? json(exhausted, 429)
        : url.includes("/v1beta/models?")
          ? json({ models: [{ name: "models/gemini-otter", supportedGenerationMethods: ["generateContent"] }] })
          : json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/wav", data: "AQID" } }] } }] }),
    );
    const keys = createBrowserKeys({ storage: seeded({ "google-studio": [["a", "AIza-otter-1"]] }), fetch });
    const image = { model: "gemini-otter-image", prompt: "an otter", size: "1024x1024" };
    const until = Date.parse("2026-12-06T10:00:00Z") + 5201_000;
    await expect(keys.generateImage("google-studio", image)).rejects.toMatchObject({ kind: "rate_limit", retryAt: until });
    expect((await statuses(keys, "google-studio")).a).toEqual({ state: "", models: { "gemini-otter-image": { until: new Date(until).toISOString(), code: "RESOURCE_EXHAUSTED", reason: "You exceeded your current quota.", at: "2026-12-06T10:00:00.000Z" } } });
    await expect(keys.generateImage("google-studio", image)).rejects.toMatchObject({ kind: "rate_limit", code: "keys_limited", retryAt: until });
    expect(calls).toHaveLength(1);
    expect((await keys.synthesizeSpeech("google-studio", { model: "gemini-otter-tts", text: "Ahoj" })).data).toBeTruthy();
    expect((await keys.models("google-studio")).map((m) => m.id)).toEqual(["gemini-otter"]);
    expect((await statuses(keys, "google-studio")).a).toMatchObject({ state: "ok", models: { "gemini-otter-image": { until: new Date(until).toISOString() } } });
    vi.setSystemTime(until + 1000);
    await keys.synthesizeSpeech("google-studio", { model: "gemini-otter-tts", text: "Ahoj" });
    expect((await statuses(keys, "google-studio")).a).toEqual({ state: "ok", at: new Date(until + 1000).toISOString() });
  });

  it("answers keys_limited when every usable key is limited and no_keys without any", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-06T10:00:00Z"));
    const { fetch } = vendor(() => json({ error: { code: "insufficient_quota", message: "Out of otter credits." } }, 429));
    const keys = createBrowserKeys({ storage: seeded({ "openai-platform": [["a", "sk-otter-1"]] }), fetch });
    expect((await keys.transport("openai-platform")(chat)).status).toBe(429);
    expect((await statuses(keys, "openai-platform")).a).toEqual({ state: "limited", code: "insufficient_quota", reason: "Out of otter credits.", at: "2026-12-06T10:00:00.000Z", until: "2026-12-06T10:10:00.000Z" });
    await expect(keys.models("openai-platform")).rejects.toMatchObject({ code: "keys_limited", retryAt: Date.parse("2026-12-06T10:10:00Z") });
    await expect(keys.transport("openai-platform")(chat)).rejects.toMatchObject({ kind: "rate_limit", code: "keys_limited", status: 429 });
    await expect(keys.models("google-studio")).rejects.toMatchObject({ kind: "auth", code: "no_keys", status: 503 });
  });

  it("treats a Gemini 400 API_KEY_INVALID as an invalid key", async () => {
    const invalid = { error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" }] } };
    const { fetch } = vendor((key) => (key === "AIza-otter-1" ? json(invalid, 400) : json({ models: [{ name: "models/gemini-otter", supportedGenerationMethods: ["generateContent"] }] })));
    const keys = createBrowserKeys({ storage: seeded({ "google-studio": [["a", "AIza-otter-1"], ["b", "AIza-otter-2"]] }), fetch });
    expect((await keys.models("google-studio")).map((m) => m.id)).toEqual(["gemini-otter"]);
    expect((await statuses(keys, "google-studio")).a).toMatchObject({ state: "invalid", code: "API_KEY_INVALID", reason: "API key not valid. Please pass a valid API key." });
  });

  it("tries the next key on a 5xx without marking the key", async () => {
    const { fetch, calls } = vendor((key) => (key === "sk-otter-1" ? json({ error: { message: "badger in the server room" } }, 503) : new Response("ok")));
    const keys = createBrowserKeys({ storage: seeded({ "openai-platform": [["a", "sk-otter-1"], ["b", "sk-otter-2"]] }), fetch });
    expect(await (await keys.transport("openai-platform")(chat)).text()).toBe("ok");
    expect(calls.map((c) => c.key)).toEqual(["sk-otter-1", "sk-otter-2"]);
    expect((await statuses(keys, "openai-platform")).a).toEqual({ state: "" });
  });

  it("answers another 4xx unchanged without trying the next key", async () => {
    const { fetch, calls } = vendor(() => json({ error: { message: "The otter field is required." } }, 400));
    const keys = createBrowserKeys({ storage: seeded({ "openai-platform": [["a", "sk-otter-1"], ["b", "sk-otter-2"]] }), fetch });
    const res = await keys.transport("openai-platform")(chat);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: { message: "The otter field is required." } });
    expect(calls).toHaveLength(1);
    expect(await statuses(keys, "openai-platform")).toEqual({ a: { state: "" }, b: { state: "" } });
  });

  it("puts the settings' base URL, default models and merged bodies into the requests", async () => {
    const settings: ServiceSettings = {
      base_url: "https://gateway.example/otter/",
      chat: { model: "gemini-default", body: { generationConfig: { temperature: 0.2 }, safetySettings: [] } },
      image: { model: "gemini-otter-image", body: { generationConfig: { candidateCount: 1 } } },
      speech: { model: "gemini-otter-tts", voice: "Charon", body: { generationConfig: { speechConfig: { languageCode: "sk-SK" } } } },
    };
    const { fetch, calls } = vendor((_, url) =>
      url.includes(":generateContent") && url.includes("tts")
        ? json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/wav", data: "AQID" } }] } }] })
        : url.includes(":generateContent")
          ? json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: "cG5n" } }] } }] })
          : url.includes("/v1beta/models?")
            ? json({ models: [{ name: "models/gemini-zeta", supportedGenerationMethods: ["generateContent"] }, { name: "models/gemini-default", supportedGenerationMethods: ["generateContent"] }] })
            : new Response("ok"),
    );
    const keys = createBrowserKeys({ storage: seeded({ "google-studio": [["a", "AIza-otter-1"]] }, { "google-studio": settings }), fetch });
    await keys.transport("google-studio")({ dialect: "generate", model: "", body: { contents: [], generationConfig: { temperature: 1, maxOutputTokens: 99 }, safetySettings: [{ category: "otter" }] } });
    expect(calls[0]?.url).toBe("https://gateway.example/otter/v1beta/models/gemini-default:streamGenerateContent?alt=sse");
    expect(calls[0]?.body).toEqual({ contents: [], generationConfig: { temperature: 0.2, maxOutputTokens: 99 }, safetySettings: [] });
    await keys.generateImage("google-studio", { model: "", prompt: "an otter", size: "1024x1024" });
    expect(calls[1]?.url).toBe("https://gateway.example/otter/v1beta/models/gemini-otter-image:generateContent");
    expect(calls[1]?.body).toMatchObject({ generationConfig: { responseModalities: ["IMAGE"], candidateCount: 1 } });
    await keys.synthesizeSpeech("google-studio", { model: "", text: "Ahoj" });
    expect(calls[2]?.url).toBe("https://gateway.example/otter/v1beta/models/gemini-otter-tts:generateContent");
    expect(calls[2]?.body).toMatchObject({ generationConfig: { speechConfig: { languageCode: "sk-SK", voiceConfig: { prebuiltVoiceConfig: { voiceName: "Charon" } } } } });
    expect((await keys.models("google-studio")).map((m) => m.id)).toEqual(["gemini-default", "gemini-zeta"]);
  });

  it("moves the old single keys into the pools once and removes them", async () => {
    const storage = memoryStorage();
    storage.setItem("app:key:openai", "sk-otter-key-old");
    storage.setItem("app:key:gemini", " AIza-badger-old ");
    storage.setItem("other:key:openai", "sk-other-app");
    const keys = createBrowserKeys({ storage, prefix: "app:" });
    const pools = await keys.pools();
    expect(pools["openai-platform"]?.keys).toMatchObject([{ hint: "sk-...-old", enabled: true, status: { state: "" } }]);
    expect(pools["google-studio"]?.keys).toMatchObject([{ hint: "AIz...-old" }]);
    expect(pools["anthropic-claude-platform"]?.keys).toEqual([]);
    expect(storage.getItem("app:key:openai")).toBeNull();
    expect(storage.getItem("app:key:gemini")).toBeNull();
    expect(storage.getItem("other:key:openai")).toBe("sk-other-app");
    expect(JSON.parse(String(storage.getItem("app:services")))["openai-platform"].keys[0].key).toBe("sk-otter-key-old");
    expect((await keys.connections()).filter((c) => c.connected).map((c) => c.id)).toEqual(["openai-platform", "google-studio"]);
  });

  it("stores a new key when the vendor lists models or limits it, and refuses a rejected one", async () => {
    const { fetch } = vendor((key) => (key === "sk-otter-good" ? json({ data: [] }) : key === "sk-otter-busy" ? json({ error: { message: "slow" } }, 429) : json({ error: { message: "invalid x-api-key" } }, 401)));
    const storage = memoryStorage();
    const keys = createBrowserKeys({ storage, fetch });
    expect(await keys.addKey("openai-platform", " sk-otter-good ", "Den")).toMatchObject({ label: "Den", hint: "sk-...good", status: { state: "ok" } });
    expect(await keys.addKey("openai-platform", "sk-otter-busy")).toMatchObject({ status: { state: "limited" } });
    await expect(keys.addKey("openai-platform", "sk-otter-wrong")).rejects.toMatchObject({ kind: "auth" });
    expect((await keys.pools())["openai-platform"]?.keys.map((k) => k.hint)).toEqual(["sk-...good", "sk-...busy"]);
  });

  it("clears one model limit, or every limit, and leaves an invalid key invalid", async () => {
    const later = new Date(Date.now() + 3_600_000).toISOString();
    const limit = { until: later, at: later };
    const storage = memoryStorage();
    storage.setItem(
      "ai:services",
      JSON.stringify({
        "google-studio": {
          keys: [
            { id: "a", label: "", key: "AIza-otter-1", enabled: true, status: { state: "limited", until: later, models: { "gemini-otter": limit, "gemini-badger": limit } } },
            { id: "b", label: "", key: "AIza-otter-2", enabled: true, status: { state: "invalid", reason: "revoked", models: { "gemini-otter": limit } } },
          ],
          settings: {},
        },
      }),
    );
    const keys = createBrowserKeys({ storage });
    await keys.clearLimits("google-studio", "a", "gemini-otter");
    expect((await statuses(keys, "google-studio")).a).toEqual({ state: "limited", until: later, models: { "gemini-badger": limit } });
    await keys.clearLimits("google-studio", "a");
    expect((await statuses(keys, "google-studio")).a).toEqual({ state: "" });
    await keys.clearLimits("google-studio", "b");
    expect((await statuses(keys, "google-studio")).b).toEqual({ state: "invalid", reason: "revoked" });
  });

  it("gives an invalid key another chance when it is switched back on or checked", async () => {
    let valid = false;
    const { fetch } = vendor(() => (valid ? json({ data: [] }) : json({ error: { message: "revoked" } }, 401)));
    const keys = createBrowserKeys({ storage: seeded({ "openai-platform": [["a", "sk-otter-1"]] }), fetch });
    expect((await keys.checkKeys("openai-platform")).keys[0]?.status).toMatchObject({ state: "invalid", reason: "revoked" });
    await keys.updateKey("openai-platform", "a", { enabled: false });
    await keys.updateKey("openai-platform", "a", { enabled: true });
    expect((await statuses(keys, "openai-platform")).a).toEqual({ state: "" });
    valid = true;
    await keys.transport("openai-platform")(chat).catch(() => undefined);
    expect((await keys.checkKeys("openai-platform")).keys[0]?.status).toMatchObject({ state: "ok" });
  });

  it("refuses settings with a base URL that is not a web address", async () => {
    const keys = createBrowserKeys({ storage: memoryStorage() });
    await expect(keys.saveSettings("openai-platform", { base_url: "ftp://otter.example" })).rejects.toMatchObject({ code: "validation" });
    await keys.saveSettings("openai-platform", { base_url: "https://otter.example", chat: { body: { store: false } } });
    expect((await keys.pools())["openai-platform"]?.settings).toEqual({ base_url: "https://otter.example", chat: { body: { store: false } } });
  });

  it("clears only the keys of its namespace and keeps the settings", async () => {
    const storage = seeded({ "openai-platform": [["a", "sk-otter-1"]], "google-studio": [["b", "AIza-otter-1"]] }, { "openai-platform": { chat: { model: "gpt-otter" } } }, "app:ai:");
    storage.setItem("app:ai:key:anthropic", "sk-ant-otter");
    storage.setItem("other:ai:services", "other-app");
    storage.setItem("app:ai:preferences", "preferences");
    const fetch = vi.fn<typeof globalThis.fetch>();
    const keys = createBrowserKeys({ storage, prefix: "app:ai:", services: ["openai-platform"], fetch });
    await keys.clearBrowserKeys();
    expect(JSON.parse(String(storage.getItem("app:ai:services")))).toEqual({ "openai-platform": { keys: [], settings: { chat: { model: "gpt-otter" } } } });
    expect(storage.getItem("app:ai:key:anthropic")).toBeNull();
    expect(storage.getItem("other:ai:services")).toBe("other-app");
    expect(storage.getItem("app:ai:preferences")).toBe("preferences");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("surfaces storage failures instead of claiming keys were removed", async () => {
    const storage = seeded({ "openai-platform": [["a", "sk-otter-1"]] });
    storage.removeItem = () => { throw new Error("Storage denied"); };
    const keys = createBrowserKeys({ storage });
    await expect(keys.clearBrowserKeys()).rejects.toThrow("This browser cannot remove the keys.");
    expect((await keys.pools())["openai-platform"]?.keys).toHaveLength(1);
  });
});

describe("mergeBackends", () => {
  const server = (over: Partial<AiBackend> = {}): AiBackend => ({
    connections: async () => [{ id: "site:openai-platform", name: "Site OpenAI", kind: "site", dialect: "responses", connected: true, enabled: true }],
    logout: vi.fn(async () => undefined),
    models: async () => [],
    transport: () => async () => new Response(""),
    ...over,
  });

  it("sends pool changes to the browser keys and clears only browser keys", async () => {
    const storage = seeded({ "openai-platform": [["a", "sk-otter-1"]] });
    const site = server();
    const backend = mergeBackends(site, createBrowserKeys({ storage, services: ["openai-platform"] }));
    await backend.updateKey?.("openai-platform", "a", { label: "Burrow" });
    expect((await backend.pools?.())?.["openai-platform"]?.keys[0]?.label).toBe("Burrow");
    await backend.clearBrowserKeys?.();
    expect((await backend.pools?.())?.["openai-platform"]?.keys).toEqual([]);
    expect(site.logout).not.toHaveBeenCalled();
    expect((await backend.connections()).map((c) => [c.id, c.connected])).toEqual([["site:openai-platform", true], ["openai-platform", false]]);
  });

  it("forwards clearing through nested merges to each browser namespace", async () => {
    const one = seeded({ "openai-platform": [["a", "sk-otter-1"]] }, {}, "one:");
    const two = seeded({ "openai-platform": [["b", "sk-otter-2"]] }, {}, "two:");
    const backend = mergeBackends(mergeBackends(createBrowserKeys({ storage: one, prefix: "one:" })), createBrowserKeys({ storage: two, prefix: "two:" }));
    await backend.clearBrowserKeys?.();
    expect(one.getItem("one:services")).toBeNull();
    expect(two.getItem("two:services")).toBeNull();
  });

  it("omits the pool and clearing methods when no backend has them", () => {
    const merged = mergeBackends(server());
    expect(merged.clearBrowserKeys).toBeUndefined();
    expect(merged.pools).toBeUndefined();
  });

  it("keeps the other backends usable when one cannot list its connections", async () => {
    const down = server({ connections: async () => { throw new Error("Server down"); } });
    const { fetch } = vendor(() => json({ data: [{ id: "gpt-otter" }] }));
    const backend = mergeBackends(down, createBrowserKeys({ storage: seeded({ "openai-platform": [["a", "sk-otter-1"]] }), services: ["openai-platform"], fetch }));
    expect((await backend.connections()).map((c) => [c.id, c.connected])).toEqual([["openai-platform", true]]);
    expect(await backend.models("openai-platform")).toEqual([{ id: "gpt-otter" }]);
  });

  it("fails when every backend fails", async () => {
    const down = server({ connections: async () => { throw new Error("Server down"); } });
    await expect(mergeBackends(down, down).connections()).rejects.toThrow("Server down");
  });

  it("merges a backend without media as one that lists no media models", async () => {
    const merged = mergeBackends(server());
    expect(await merged.imageModels("site:openai-platform")).toEqual([]);
    await expect(merged.generateImage("site:openai-platform", { model: "x", prompt: "y", size: "1024x1024" })).rejects.toThrow("cannot generate images");
  });
});

describe("browser key media", () => {
  function keysWith(answer: (url: string) => Response) {
    const storage = seeded({ "openai-platform": [["o", "key-openai"]], "anthropic-claude-platform": [["a", "key-anthropic"]], "google-studio": [["g", "key-gemini"]] });
    const calls: { url: string; init: RequestInit }[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return answer(String(input));
    });
    return { keys: createBrowserKeys({ storage, fetch }), calls };
  }
  const sent = (call: { init: RequestInit } | undefined) => JSON.parse(String(call?.init.body)) as Record<string, unknown>;

  it("lists OpenAI image and speech models apart from the chat models", async () => {
    const catalog = [
      { id: "gpt-5", created: 50 },
      { id: "gpt-image-1", created: 10 },
      { id: "gpt-image-1.5", created: 20 },
      { id: "tts-1", created: 30 },
      { id: "gpt-4o-mini-tts", created: 5 },
      { id: "tts-1-hd", created: 25 },
    ];
    const { keys } = keysWith(() => json({ data: catalog }));
    expect(await keys.models("openai-platform")).toEqual([{ id: "gpt-5" }]);
    expect(await keys.imageModels("openai-platform")).toEqual([{ id: "gpt-image-1.5" }, { id: "gpt-image-1" }]);
    const speech = await keys.speechModels("openai-platform");
    expect(speech.map((m) => [m.id, m.voices?.[0]])).toEqual([["gpt-4o-mini-tts", "marin"], ["tts-1-hd", "alloy"], ["tts-1", "alloy"]]);
  });

  it("sends an OpenAI image request and decodes the first image", async () => {
    const { keys, calls } = keysWith(() => json({ data: [{ b64_json: "cG5n" }], output_format: "png" }));
    const image = await keys.generateImage("openai-platform", { model: "gpt-image-1", prompt: "an otter", size: "1536x1024", quality: "high" });
    expect(image).toEqual({ data: "cG5n", mimeType: "image/png" });
    expect(calls[0]?.url).toBe("https://api.openai.com/v1/images/generations");
    expect(new Headers(calls[0]?.init.headers).get("Authorization")).toBe("Bearer key-openai");
    expect(sent(calls[0])).toEqual({ model: "gpt-image-1", prompt: "an otter", size: "1536x1024", n: 1, quality: "high" });
  });

  it("sends OpenAI speech requests with instructions only for the gpt-4o voices", async () => {
    const { keys, calls } = keysWith(() => new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "audio/mpeg" } }));
    expect(await keys.synthesizeSpeech("openai-platform", { model: "tts-1", text: "Ahoj", instructions: "calm" })).toEqual({ data: "AQID", mimeType: "audio/mpeg" });
    expect(calls[0]?.url).toBe("https://api.openai.com/v1/audio/speech");
    expect(sent(calls[0])).toEqual({ model: "tts-1", input: "Ahoj", voice: "alloy", response_format: "mp3" });
    await keys.synthesizeSpeech("openai-platform", { model: "gpt-4o-mini-tts", text: "Ahoj", instructions: "calm", voice: "coral", format: "wav" });
    expect(sent(calls[1])).toEqual({ model: "gpt-4o-mini-tts", input: "Ahoj", voice: "coral", response_format: "wav", instructions: "calm" });
  });

  it("sorts Gemini models into chat, image and speech models", async () => {
    const models = ["gemini-3-pro", "gemini-2.5-flash-image", "gemini-2.5-flash-preview-tts"].map((id) => ({ name: `models/${id}`, supportedGenerationMethods: ["generateContent"] }));
    const { keys } = keysWith(() => json({ models }));
    expect((await keys.models("google-studio")).map((m) => m.id)).toEqual(["gemini-3-pro"]);
    expect((await keys.imageModels("google-studio")).map((m) => m.id)).toEqual(["gemini-2.5-flash-image"]);
    const speech = await keys.speechModels("google-studio");
    expect(speech.map((m) => [m.id, m.voices?.[0]])).toEqual([["gemini-2.5-flash-preview-tts", "Kore"]]);
  });

  it("asks Gemini for an image in the nearest aspect ratio and decodes the inline data", async () => {
    const { keys, calls } = keysWith(() => json({ candidates: [{ content: { parts: [{ text: "Here." }, { inlineData: { mimeType: "image/png", data: "cG5n" } }] } }] }));
    expect(await keys.generateImage("google-studio", { model: "gemini-2.5-flash-image", prompt: "an otter", size: "1024x1536" })).toEqual({ data: "cG5n", mimeType: "image/png" });
    expect(calls[0]?.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent");
    expect(new Headers(calls[0]?.init.headers).get("x-goog-api-key")).toBe("key-gemini");
    expect(sent(calls[0])).toEqual({ contents: [{ role: "user", parts: [{ text: "an otter" }] }], generationConfig: { responseModalities: ["IMAGE"], imageConfig: { aspectRatio: "2:3" } } });
  });

  it("reports the text Gemini wrote instead of an image", async () => {
    const { keys } = keysWith(() => json({ candidates: [{ content: { parts: [{ text: "I cannot draw otters." }] }, finishReason: "STOP" }] }));
    await expect(keys.generateImage("google-studio", { model: "gemini-2.5-flash-image", prompt: "an otter", size: "1024x1024" })).rejects.toThrow("I cannot draw otters.");
  });

  it("puts Gemini speech instructions before the text and returns the PCM as WAV", async () => {
    const { keys, calls } = keysWith(() => json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16;codec=pcm;rate=24000", data: btoa("\x01\x02\x03\x04") } }] } }] }));
    const audio = await keys.synthesizeSpeech("google-studio", { model: "gemini-2.5-flash-preview-tts", text: "Ahoj", instructions: "Read calmly:" });
    expect(sent(calls[0])).toEqual({
      contents: [{ role: "user", parts: [{ text: "Read calmly: Ahoj" }] }],
      generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } } },
    });
    expect(audio.mimeType).toBe("audio/wav");
    expect(atob(audio.data).length).toBe(48);
    expect(atob(audio.data).slice(0, 4)).toBe("RIFF");
  });

  it("gives Claude Platform no media models without a request", async () => {
    const { keys, calls } = keysWith(() => json({}));
    expect(await keys.imageModels("anthropic-claude-platform")).toEqual([]);
    expect(await keys.speechModels("anthropic-claude-platform")).toEqual([]);
    await expect(keys.generateImage("anthropic-claude-platform", { model: "x", prompt: "y", size: "1024x1024" })).rejects.toThrow("cannot generate images");
    expect(calls).toEqual([]);
  });
});

describe("OpenRouter keys", () => {
  const speechCatalog = {
    data: [
      { id: "otter/tts-mp3", name: "Otter TTS", output_modalities: [{ type: "speech", supported_parameters: { voice: { type: "enum", values: ["ollie", "bea"] }, response_format: { type: "enum", values: ["mp3", "pcm"] }, instructions: {} } }] },
      { id: "heygen/badger-voice", output_modalities: [{ type: "speech", supported_parameters: { voice: { type: "enum", values: ["nadine"] }, response_format: { type: "enum", values: ["pcm"] } } }] },
    ],
  };
  function openrouter(answer: (url: string) => Response) {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return answer(String(input));
    });
    return { keys: createBrowserKeys({ storage: seeded({ openrouter: [["a", "sk-or-otter-1"]] }), fetch }), calls };
  }
  const sent = (call: { init: RequestInit } | undefined) => JSON.parse(String(call?.init.body)) as Record<string, unknown>;

  it("checks a new key by listing the account's models", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => json({ error: { code: 401, message: "User not found." } }, 401));
    const keys = createBrowserKeys({ storage: memoryStorage(), fetch });
    await expect(keys.addKey("openrouter", "sk-or-otter-wrong")).rejects.toMatchObject({ kind: "auth" });
    expect(String(fetch.mock.calls[0]?.[0])).toBe("https://openrouter.ai/api/v1/models/user");
  });

  it("streams stateless chat through the Responses API with attribution and lists tool-calling text models", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return String(input).endsWith("/v1/models/user")
        ? json({ data: [{ id: "otter/chat", name: "Otter", architecture: { output_modalities: ["text"] }, supported_parameters: ["tools"] }, { id: "otter/no-tools", architecture: { output_modalities: ["text"] }, supported_parameters: [] }, { id: "otter/painter", architecture: { output_modalities: ["image"] }, supported_parameters: ["tools"] }] })
        : new Response(": OPENROUTER PROCESSING\n\ndata: {}\n\n");
    });
    const keys = createBrowserKeys({ storage: seeded({ openrouter: [["a", "sk-or-otter-1"]] }), fetch, appUrl: "https://burrow.example", appName: "Burrow" });
    expect(await keys.models("openrouter")).toEqual([{ id: "otter/chat", name: "Otter" }]);
    await keys.transport("openrouter")({ dialect: "responses", model: "otter/chat", body: { model: "otter/chat", input: [], store: true, previous_response_id: "resp_otter" } });
    expect(calls.at(-1)?.url).toBe("https://openrouter.ai/api/v1/responses");
    expect(sent(calls.at(-1))).toEqual({ model: "otter/chat", input: [], store: false });
    const h = new Headers(calls.at(-1)?.init.headers);
    expect([h.get("Authorization"), h.get("HTTP-Referer"), h.get("X-OpenRouter-Title")]).toEqual(["Bearer sk-or-otter-1", "https://burrow.example", "Burrow"]);
  });

  it("limits a key without credits for the requested model for an hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-06T10:00:00Z"));
    const { keys } = openrouter(() => json({ error: { code: 402, message: "Insufficient credits." } }, 402));
    expect((await keys.transport("openrouter")(chat)).status).toBe(402);
    expect((await statuses(keys, "openrouter")).a).toEqual({ state: "", models: { "gpt-otter": { until: "2026-12-06T11:00:00.000Z", reason: "Insufficient credits.", at: "2026-12-06T10:00:00.000Z" } } });
  });

  it("asks for mp3 with instructions where the model takes them, and wraps PCM as WAV at HeyGen's rate", async () => {
    const { keys, calls } = openrouter((url) => (url.endsWith("/speech/models") ? json(speechCatalog) : new Response(new Uint8Array([1, 2, 3, 4]), { headers: { "Content-Type": url.includes("speech") ? "audio/mpeg" : "audio/pcm" } })));
    expect((await keys.speechModels("openrouter")).map((m) => [m.id, m.voices])).toEqual([["otter/tts-mp3", ["ollie", "bea"]], ["heygen/badger-voice", ["nadine"]]]);
    expect(await keys.synthesizeSpeech("openrouter", { model: "otter/tts-mp3", text: "Ahoj", instructions: "calm" })).toEqual({ data: "AQIDBA==", mimeType: "audio/mpeg" });
    const mp3 = calls.find((c) => c.url.endsWith("/v1/audio/speech"));
    expect(sent(mp3)).toEqual({ model: "otter/tts-mp3", input: "Ahoj", voice: "ollie", response_format: "mp3", instructions: "calm" });
    const audio = await keys.synthesizeSpeech("openrouter", { model: "heygen/badger-voice", text: "Ahoj", instructions: "calm" });
    expect(sent(calls.filter((c) => c.url.endsWith("/v1/audio/speech")).at(-1))).toEqual({ model: "heygen/badger-voice", input: "Ahoj", voice: "nadine", response_format: "pcm" });
    expect(audio.mimeType).toBe("audio/wav");
    const wav = Uint8Array.from(atob(audio.data), (c) => c.charCodeAt(0));
    expect(new DataView(wav.buffer).getUint32(24, true)).toBe(44100);
    expect(calls.filter((c) => c.url.endsWith("/speech/models"))).toHaveLength(2);
  });

  it("makes images through the Images API in the nearest aspect ratio", async () => {
    const { keys, calls } = openrouter((url) => (url.endsWith("/v1/images/models") ? json({ data: [{ id: "otter/painter", name: "Painter", architecture: { input_modalities: ["text"] } }, { id: "otter/upscaler", architecture: { input_modalities: ["image"] } }] }) : json({ data: [{ b64_json: "cG5n", media_type: "image/webp" }] })));
    expect(await keys.imageModels("openrouter")).toEqual([{ id: "otter/painter", name: "Painter" }]);
    expect(await keys.generateImage("openrouter", { model: "otter/painter", prompt: "an otter", size: "1536x1024", background: "transparent" })).toEqual({ data: "cG5n", mimeType: "image/webp" });
    expect(calls.at(-1)?.url).toBe("https://openrouter.ai/api/v1/images");
    expect(sent(calls.at(-1))).toEqual({ model: "otter/painter", prompt: "an otter", n: 1, aspect_ratio: "3:2", background: "transparent" });
  });
});
