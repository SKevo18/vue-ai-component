// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createServerBackend, createSiteAdmin, ServerFieldsError, type ServerBackendOptions } from "../src/backend/server";
import { send } from "../src/core/sse";
import { AiError } from "../src/core/types";
import { hasGo, startAiFixture, type Fixture } from "./fixture-server";

const go = hasGo();
if (!go) console.warn("skipping aiserver integration tests: `go` is not installed, so the fixture server cannot be built");

describe.skipIf(!go)("createServerBackend against the Go aiserver handler", () => {
  let fixture: Fixture;
  const backend = (user: string, options: Partial<ServerBackendOptions> = {}) =>
    createServerBackend({ baseUrl: `${fixture.url}/api/ai/`, headers: { "X-User": user }, ...options });
  const admin = () => createSiteAdmin({ baseUrl: `${fixture.url}/api/ai`, headers: { "X-User": "admin" } });
  const steer = (state: { approved?: boolean; challenge?: string }) =>
    fetch(`${fixture.url}/fake/vendors`, { method: "POST", body: JSON.stringify(state) });
  const failure = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as AiError);

  beforeAll(async () => {
    fixture = await startAiFixture();
  });
  afterEach(() => fetch(`${fixture.url}/fake/site/reset`, { method: "POST" }));
  afterAll(() => fixture?.stop());

  it("lists sign-ins before the site pools with the server's gate", async () => {
    const list = await backend("ollie").connections();
    expect(list.map((c) => [c.id, c.kind, c.name, c.enabled, c.connected])).toEqual([
      ["openai-oauth", "subscription", "ChatGPT", true, false],
      ["openai-codex", "subscription", "ChatGPT (Codex)", true, false],
      ["anthropic-claude-code", "subscription", "Claude Code", true, false],
      ["google-antigravity", "subscription", "Google Antigravity", false, false],
      ["site:openai-platform", "site", "OpenAI Platform", true, true],
      ["site:anthropic-claude-platform", "site", "Claude Platform", true, true],
      ["site:google-studio", "site", "Google AI Studio", true, true],
      ["site:openrouter", "site", "OpenRouter", true, true],
    ]);
    expect(list.find((c) => c.id === "openai-codex")).toMatchObject({ login: "device", dialect: "responses" });
    const named = await backend("ollie", { services: [{ id: "openai-codex", name: "ChatGPT" }, "google-studio"] }).connections();
    expect(named.map((c) => [c.id, c.name])).toEqual([["openai-codex", "ChatGPT"], ["site:google-studio", "Google AI Studio"]]);
  });

  it("signs in with the Codex device code, lists models and streams a chat", async () => {
    const b = backend("badger");
    await b.connections();
    const start = await b.startLogin("openai-codex");
    expect(start).toMatchObject({ kind: "device", code: "ABCD-1234", interval: 1 });
    expect(await b.completeLogin("openai-codex")).toBe("pending");
    await steer({ approved: true });
    // the Go server throttles device polls to the vendor's interval on its own clock, in another process
    await new Promise((r) => setTimeout(r, 1100));
    expect(await b.completeLogin("openai-codex")).toBe("connected");
    expect((await b.connections()).find((c) => c.id === "openai-codex")).toMatchObject({ connected: true, account: "al@example.com" });
    expect(await b.models("openai-codex")).toEqual([{ id: "gpt-codex", name: "GPT Codex" }]);
    const res = await send(() => b.transport("openai-codex")({ dialect: "responses", model: "gpt-codex", body: { model: "gpt-codex", input: [] } }));
    expect(await res.text()).toContain("response.output_text.delta");
    await b.logout("openai-codex");
    expect((await b.connections()).find((c) => c.id === "openai-codex")?.connected).toBe(false);
    await steer({ approved: false });
  });

  it("signs in with a pasted Claude Code code and maps server errors to messages", async () => {
    const b = backend("heron", { message: (code, fallback) => (code === "validation" ? "Paste the whole code." : fallback) });
    await b.connections();
    const start = await b.startLogin("anthropic-claude-code");
    expect(start.kind).toBe("paste");
    const url = new URL(start.url);
    await steer({ challenge: url.searchParams.get("code_challenge") ?? "" });
    const empty = await failure(b.completeLogin("anthropic-claude-code", "   "));
    expect(empty).toMatchObject({ kind: "bad_request", code: "validation", message: "Paste the whole code.", status: 422 });
    expect(await b.completeLogin("anthropic-claude-code", `claude-code#${url.searchParams.get("state")}`)).toBe("connected");
    expect((await b.connections()).find((c) => c.id === "anthropic-claude-code")).toMatchObject({ connected: true, account: "c@example.com" });
    const turnedOff = await failure(b.startLogin("google-antigravity"));
    expect(turnedOff).toMatchObject({ kind: "auth", code: "oauth_disabled", status: 403 });
  });

  it("shows another browser's sign-in as not connected and asks it to sign in again", async () => {
    const owner = backend("otter", { headers: { "X-User": "otter", "X-Test-Key": "browser-1" } });
    await owner.connections();
    const start = await owner.startLogin("anthropic-claude-code");
    const url = new URL(start.url);
    await steer({ challenge: url.searchParams.get("code_challenge") ?? "" });
    expect(await owner.completeLogin("anthropic-claude-code", `claude-code#${url.searchParams.get("state")}`)).toBe("connected");

    const other = backend("otter", {
      headers: () => ({ "X-User": "otter", "X-Test-Key": "browser-2" }),
      connection: (c, st) => (st.kind === "login" && st.key_match === false ? { ...c, note: "Signed in in another browser." } : c),
    });
    expect((await other.connections()).find((c) => c.id === "anthropic-claude-code")).toMatchObject({ connected: false, account: undefined, note: "Signed in in another browser." });
    const res = await other.transport("anthropic-claude-code")({ dialect: "messages", model: "claude-x", body: { model: "claude-x", messages: [] } });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: "oauth_key_mismatch" } });
    const models = await failure(other.models("anthropic-claude-code"));
    expect(models).toMatchObject({ kind: "auth", code: "oauth_key_mismatch" });
  });

  it("answers through the site pool, skipping a rejected key and recording why", async () => {
    const b = backend("stoat");
    expect((await b.models("site:openai-platform")).map((m) => m.id)).toEqual(["gpt-5", "o3", "gpt-4o"]);
    await b.models("site:openai-platform");
    const res = await send(() => b.transport("site:openai-platform")({ dialect: "responses", model: "gpt-5", body: { model: "gpt-5", input: [] } }));
    expect(res.ok).toBe(true);
    const keys = (await admin().load()).services["openai-platform"].keys;
    expect(keys.map((k) => [k.label, k.source, k.status.state])).toEqual([["Otter", "admin", "ok"], ["Badger", "admin", "invalid"]]);
    expect((await admin().load()).services["anthropic-claude-platform"].keys).toMatchObject([{ id: expect.stringMatching(/^env-[0-9a-f]{8}$/), source: "env" }]);
  });

  it("refuses the site pools to a user the host does not allow and passes the host's limit error", async () => {
    expect((await backend("mole").connections()).find((c) => c.id === "site:google-studio")).toMatchObject({ enabled: false, connected: false });
    expect(await failure(backend("mole").models("site:google-studio"))).toMatchObject({ kind: "auth", code: "service_forbidden", status: 403 });
    const res = await backend("vole").transport("site:google-studio")({ dialect: "generate", model: "gemini-3-pro", body: { model: "gemini-3-pro", contents: [] } });
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ error: { code: "daily_limit" } });
  });

  it("saves the site document, keeping secrets of kept keys and naming invalid fields", async () => {
    const a = admin();
    const doc = await a.load();
    expect(doc.env).toMatchObject({ "anthropic-claude-platform": "AI_KEYS_ANTHROPIC_CLAUDE_PLATFORM" });
    const services = Object.fromEntries(Object.entries(doc.services).map(([s, v]) => [s, { keys: v.keys.map((k) => ({ id: k.id, label: k.label, enabled: k.enabled })), settings: v.settings }]));
    const missing = await failure(a.save({ logins: doc.logins, services: { ...services, "google-studio": { keys: [{ label: "No secret", enabled: true }], settings: {} } } }));
    expect(missing).toBeInstanceOf(ServerFieldsError);
    expect((missing as ServerFieldsError).fields).toHaveProperty(["services.google-studio.keys.0.secret"]);
    const saved = await a.save({ logins: { ...doc.logins, "openai-codex": false }, services: { ...services, "google-studio": { keys: [...(services["google-studio"]?.keys ?? []), { label: "Heron 2", enabled: true, secret: "good" }], settings: { chat: { model: "gemini-2.5-flash" } } } } });
    expect(saved.logins["openai-codex"]).toBe(false);
    expect(saved.services["google-studio"].keys.map((k) => k.label)).toEqual(["Heron", "Heron 2"]);
    expect(await backend("ollie").models("site:google-studio")).toEqual([expect.objectContaining({ id: "gemini-2.5-flash" })]);
    expect((await a.check("google-studio")).services["google-studio"].keys.every((k) => k.status.state === "ok")).toBe(true);
  });
});
