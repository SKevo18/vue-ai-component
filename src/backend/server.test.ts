import { describe, expect, it, vi } from "vitest";
import { send } from "../core/sse";
import { AiError } from "../core/types";
import { createServerBackend, createSiteAdmin, ServerFieldsError, type ServerBackendOptions } from "./server";

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

const STATUS = {
  services: {
    "openai-codex": { kind: "login", enabled: true, connected: true, email: "ollie@river.example" },
    "anthropic-claude-code": { kind: "login", enabled: true, connected: false },
    "google-antigravity": { kind: "login", enabled: false, connected: false },
    "google-studio": { kind: "site", enabled: true, connected: true, uses: { chat: "gemini-otter" }, restricted: { chat: true, speech: true } },
    "openai-platform": { kind: "site", enabled: false, connected: false },
  },
};

function server(route: (method: string, path: string, body: unknown) => Response = () => json({})) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const path = String(input).replace("/api/ai", "");
    const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined;
    calls.push({ method: init?.method ?? "GET", path, body });
    if (path === "/status") return json(STATUS);
    return route(init?.method ?? "GET", path, body);
  });
  const backend = (options: Partial<ServerBackendOptions> = {}) => createServerBackend({ baseUrl: "/api/ai/", fetch, ...options });
  return { backend, calls, fetch };
}

const routed = (calls: { method: string; path: string }[]) => calls.filter((c) => c.path !== "/status").map((c) => `${c.method} ${c.path}`);

describe("server backend connections", () => {
  it("lists sign-ins before the site pools and names the pools site:<service>", async () => {
    const { backend } = server();
    const list = await backend().connections();
    expect(list.map((c) => [c.id, c.kind, c.enabled, c.connected])).toEqual([
      ["openai-codex", "subscription", true, true],
      ["anthropic-claude-code", "subscription", true, false],
      ["google-antigravity", "subscription", false, false],
      ["site:openai-platform", "site", false, false],
      ["site:google-studio", "site", true, true],
    ]);
    expect(list[0]).toMatchObject({ account: "ollie@river.example", login: "device" });
    expect(list.map((c) => [c.id, c.restricted])).toEqual([
      ["openai-codex", undefined],
      ["anthropic-claude-code", undefined],
      ["google-antigravity", undefined],
      ["site:openai-platform", undefined],
      ["site:google-studio", { chat: true, speech: true }],
    ]);
  });

  it("filters by kind and orders and renames by service id", async () => {
    const { backend } = server();
    expect((await backend({ kinds: ["site"] }).connections()).map((c) => c.id)).toEqual(["site:openai-platform", "site:google-studio"]);
    const named = await backend({ services: [{ id: "google-studio", name: "School Gemini" }, "openai-codex"] }).connections();
    expect(named.map((c) => [c.id, c.name])).toEqual([["site:google-studio", "School Gemini"], ["openai-codex", "ChatGPT (Codex)"]]);
  });

  it("sends a site connection to the routes of its service", async () => {
    const { backend, calls, fetch } = server((_, path) => (path.endsWith("models") ? json({ models: [{ id: "gemini-otter" }] }) : new Response("data: {}\n\n")));
    const b = backend();
    expect(await b.models("site:google-studio")).toEqual([{ id: "gemini-otter" }]);
    await b.transport("site:google-studio")({ dialect: "generate", model: "gemini-otter", body: { model: "gemini-otter", contents: [] } });
    expect(String(fetch.mock.calls.at(-1)?.[0])).toBe("/api/ai/google-studio/chat");
    await b.speechModels("site:google-studio");
    expect(routed(calls)).toEqual(["GET /google-studio/models", "POST /google-studio/chat", "GET /google-studio/speech-models"]);
    await expect(b.startLogin("site:google-studio")).rejects.toThrow(/Unknown connection/);
    await expect(b.models("google-studio")).rejects.toThrow(/Unknown connection/);
  });

  it("starts and completes a sign-in under the login service's id", async () => {
    const { backend, calls } = server((_, path) =>
      path.endsWith("/start") ? json({ flow: "code", login_id: "den-1", authorize_url: "https://otters.example/authorize", expires_in: 600 }) : json({}),
    );
    const b = backend();
    expect(await b.startLogin("anthropic-claude-code")).toMatchObject({ kind: "paste", url: "https://otters.example/authorize" });
    expect(await b.completeLogin("anthropic-claude-code", " code#state ")).toBe("connected");
    await b.logout("openai-codex");
    expect(calls.filter((c) => c.path !== "/status")).toEqual([
      { method: "POST", path: "/oauth/anthropic-claude-code/start", body: undefined },
      { method: "POST", path: "/oauth/anthropic-claude-code/complete", body: { login_id: "den-1", code: "code#state" } },
      { method: "DELETE", path: "/oauth/openai-codex", body: undefined },
    ]);
  });
});

describe("server backend media", () => {
  it("lists no models for a service the server answers not_supported", async () => {
    const { backend } = server(() => json({ error: { code: "not_supported", message: "This service does not offer that." } }, 404));
    expect(await backend().imageModels("anthropic-claude-code")).toEqual([]);
  });

  it("posts image and speech requests and reads the first media item", async () => {
    const { backend, calls } = server((_, path) => json({ data: [{ b64_json: "AQID", mime_type: path.endsWith("/speech") ? "audio/wav" : "image/png" }] }));
    const request = { model: "gpt-image-2", prompt: "an otter", size: "1536x1024", background: "transparent" as const };
    const b = backend();
    expect(await b.generateImage("openai-codex", request)).toEqual({ data: "AQID", mimeType: "image/png" });
    expect(await b.synthesizeSpeech("site:google-studio", { model: "", text: "Ahoj" })).toEqual({ data: "AQID", mimeType: "audio/wav" });
    expect(calls.filter((c) => c.path !== "/status")).toEqual([
      { method: "POST", path: "/openai-codex/images", body: request },
      { method: "POST", path: "/google-studio/speech", body: { model: "", text: "Ahoj" } },
    ]);
  });

  it("turns a refused prompt and a used-up site into errors of their kind", async () => {
    const { backend } = server((_, path) =>
      path === "/openai-codex/images" ? json({ error: { code: "moderation_blocked", message: "The prompt was blocked." } }, 400) : json({ error: { code: "keys_limited", message: "Every key is limited." } }, 429),
    );
    const b = backend();
    const blocked = await b.generateImage("openai-codex", { model: "gpt-image-2", prompt: "x", size: "1024x1024" }).catch((e: unknown) => e);
    expect(blocked).toBeInstanceOf(AiError);
    expect(blocked).toMatchObject({ kind: "bad_request", code: "moderation_blocked", message: "The prompt was blocked." });
    await expect(b.synthesizeSpeech("site:google-studio", { model: "tts", text: "x" })).rejects.toMatchObject({ kind: "rate_limit", code: "keys_limited" });
  });

  it("reads the end of a server limit from Retry-After on media and chat answers", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-06T10:00:00Z"));
    const limited = (body: unknown) => new Response(JSON.stringify(body), { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "30" } });
    const { backend } = server((_, path) => (path.endsWith("/chat") ? limited({ error: "daily_limit", message: "Come back tomorrow, otter." }) : limited({ error: { code: "keys_limited", message: "Every key is limited." } })));
    const b = backend();
    const retryAt = Date.parse("2026-12-06T10:00:30Z");
    await expect(b.synthesizeSpeech("site:google-studio", { model: "tts", text: "x" })).rejects.toMatchObject({ kind: "rate_limit", code: "keys_limited", retryAt });
    const chat = () => b.transport("site:google-studio")({ dialect: "generate", model: "gemini-otter", body: {} });
    await expect(send(chat)).rejects.toMatchObject({ kind: "rate_limit", code: "daily_limit", message: "Come back tomorrow, otter.", retryAt });
    vi.useRealTimers();
  });
});

describe("site admin limits", () => {
  it("clears one model's limit or all limits of a site key", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      calls.push({ path: String(input).replace("/api/ai", ""), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return json({ logins: {}, services: {}, env: {} });
    });
    const admin = createSiteAdmin({ baseUrl: "/api/ai", fetch });
    await admin.clearLimits("google-studio", "key/1", "gemini-otter:free");
    await admin.clearLimits("google-studio", "key/1");
    expect(calls).toEqual([
      { path: "/admin/site/google-studio/keys/key%2F1/clear", body: { model: "gemini-otter:free" } },
      { path: "/admin/site/google-studio/keys/key%2F1/clear", body: undefined },
    ]);
  });
});

describe("site admin client", () => {
  it("calls the admin routes and reads the field paths of a validation error", async () => {
    const site = { logins: { "openai-oauth": true }, services: {}, env: {} };
    const calls: string[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const path = String(input).replace("/api/ai", "");
      calls.push(`${init?.method ?? "GET"} ${path}`);
      if (init?.method === "PUT") return json({ error: { code: "validation", message: "Check the fields.", fields: { "services.google-studio.keys.0.secret": "A new key needs its secret." } } }, 422);
      if (path.includes("/models")) return json({ models: [{ id: "gemini-otter" }] });
      return json(site);
    });
    const admin = createSiteAdmin({ baseUrl: "/api/ai", fetch });
    expect(await admin.load()).toEqual(site);
    expect(await admin.check("google-studio")).toEqual(site);
    expect(await admin.models("google-studio", "speech")).toEqual([{ id: "gemini-otter" }]);
    const failure = await admin.save({ logins: {}, services: { "google-studio": { keys: [{ label: "Den", enabled: true }], settings: {} } } }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ServerFieldsError);
    expect(failure).toMatchObject({ status: 422, code: "validation", fields: { "services.google-studio.keys.0.secret": "A new key needs its secret." } });
    expect(calls).toEqual(["GET /admin/site", "POST /admin/site/google-studio/check", "GET /admin/site/google-studio/models?use=speech", "PUT /admin/site"]);
  });
});
