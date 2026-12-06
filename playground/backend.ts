import { createBrowserKeys, mergeBackends, type AiBackend, type AiConnection, type KeyServiceId, type LoginResult, type SiteAdmin, type SiteAdminClient, type SiteAdminInput, type SiteKey } from "../src";
import { scriptedTransport } from "../test/fake-provider";
import { playgroundScript } from "./script";

export function playgroundBackend(): AiBackend {
  const signedIn = new Set<string>(["scripted"]);
  let polls = 0;
  const scripted = scriptedTransport(playgroundScript, 12);
  const server: AiBackend = {
    async connections(): Promise<AiConnection[]> {
      return [
        { id: "scripted", kind: "site", dialect: "responses", name: "Badger AI", connected: true, enabled: true, note: "Scripted model, no network" },
        { id: "otter-plan", kind: "subscription", dialect: "responses", name: "Otter plan", login: "device", connected: signedIn.has("otter-plan"), account: "ollie@river.example", enabled: true, wire: { reasoning: true } },
        { id: "badger-plan", kind: "subscription", dialect: "responses", name: "Badger plan", login: "paste", connected: signedIn.has("badger-plan"), account: "bea@sett.example", enabled: true },
      ];
    },
    async startLogin(id) {
      polls = 0;
      if (id === "otter-plan") return { kind: "device", url: `${location.origin}/oauth-mock.html?device=1`, code: "OTTR-4821", interval: 1, expiresIn: 120 };
      return { kind: "paste", url: `${location.origin}/oauth-mock.html` };
    },
    async completeLogin(id, pasted): Promise<LoginResult> {
      if (id === "otter-plan") {
        if (++polls < 3) return "pending";
      } else if (!pasted?.startsWith("badger-code-")) throw new Error("That code is not valid. Copy the whole code.");
      signedIn.add(id);
      return "connected";
    },
    async logout(id) {
      signedIn.delete(id);
    },
    async models(id) {
      if (id === "scripted") return [{ id: "scripted-1", name: "Scripted badger" }, { id: "scripted-2", name: "Scripted otter with a very long model name for truncation" }];
      return [{ id: `${id}-otter`, name: `${id} otter` }, { id: `${id}-badger` }];
    },
    transport: () => scripted,
  };
  return mergeBackends(server, createBrowserKeys({ prefix: "playground:" }));
}

/** an in-memory site document, so the admin settings can be tried without the Go server */
export function playgroundSiteAdmin(): SiteAdminClient {
  let site: SiteAdmin = {
    logins: { "openai-oauth": true, "openai-codex": false, "anthropic-claude-code": false, "google-antigravity": false },
    services: {
      "openai-platform": { keys: [], settings: {} },
      openrouter: { keys: [], settings: {} },
      "anthropic-claude-platform": {
        keys: [{ id: "env-1a2b3c4d", label: "AI_KEYS_ANTHROPIC_CLAUDE_PLATFORM 1", hint: "sk-...x1Lm", enabled: true, source: "env", status: { state: "limited", reason: "Rate limit reached.", until: new Date(Date.now() + 5 * 60_000).toISOString() } }],
        settings: {},
      },
      "google-studio": {
        keys: [
          { id: "3f9a1c2b7d4e5f60", label: "School", hint: "AIz...9Qk1", enabled: true, source: "admin", status: { state: "ok", at: new Date(Date.now() - 3 * 60_000).toISOString() } },
          { id: "8c1d2e3f4a5b6c7d", label: "Old badger key", hint: "AIz...dead", enabled: false, source: "admin", status: { state: "invalid", code: "API_KEY_INVALID", reason: "API key not valid. Please pass a valid API key.", at: new Date(Date.now() - 86_400_000).toISOString() } },
        ],
        settings: { chat: { model: "gemini-3.5-flash" }, speech: { model: "gemini-3.8-flash-tts", voice: "Charon" } },
      },
    },
    env: { "openai-platform": "AI_KEYS_OPENAI_PLATFORM", "anthropic-claude-platform": "AI_KEYS_ANTHROPIC_CLAUDE_PLATFORM", "google-studio": "AI_KEYS_GOOGLE_STUDIO", openrouter: "AI_KEYS_OPENROUTER" },
  };
  const copy = () => structuredClone(site);
  return {
    load: async () => copy(),
    async save(input) {
      const services = { ...site.services };
      for (const [s, given] of Object.entries(input.services) as [KeyServiceId, NonNullable<SiteAdminInput["services"][KeyServiceId]>][]) {
        const old = site.services[s].keys;
        const keys = given.keys.map((k, i): SiteKey => {
          const kept = old.find((o) => o.id === k.id);
          if (kept) return { ...kept, label: kept.source === "env" ? kept.label : k.label, enabled: k.enabled };
          const secret = k.secret ?? "";
          return { id: `new${Date.now().toString(16)}${i}`, label: k.label, hint: `${secret.slice(0, 3)}...${secret.slice(-4)}`, enabled: k.enabled, source: "admin", status: { state: "" } };
        });
        services[s] = { keys, settings: given.settings };
      }
      site = { ...site, logins: { ...site.logins, ...input.logins }, services };
      return copy();
    },
    async check(s) {
      for (const k of site.services[s].keys) if (k.enabled) k.status = { state: "ok", at: new Date().toISOString() };
      return copy();
    },
    async clearLimits(s, keyId, model) {
      const key = site.services[s].keys.find((k) => k.id === keyId);
      if (key) {
        const { models = {}, ...rest } = key.status;
        const left = model ? Object.fromEntries(Object.entries(models).filter(([id]) => id !== model)) : {};
        key.status = !model && rest.state === "limited" ? { state: "" } : { ...rest, ...(Object.keys(left).length && { models: left }) };
      }
      return copy();
    },
    models: async (s, use) => (s === "google-studio" ? [{ id: use === "speech" ? "gemini-3.8-flash-tts" : use === "image" ? "gemini-3-pro-image" : "gemini-3.5-flash" }] : [{ id: "gpt-5" }]),
  };
}
