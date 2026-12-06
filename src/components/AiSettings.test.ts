import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import { createAi } from "../ai";
import { createBrowserKeys, mergeBackends } from "../backend/browser-keys";
import type { AiBackend, AiConnection } from "../backend/types";
import AiSettings from "./AiSettings.vue";

const connection = (over: Partial<AiConnection>): AiConnection => ({ id: "x", kind: "key", dialect: "responses", name: "X", connected: false, enabled: true, ...over });

function settings(backend: AiBackend) {
  return createAi({
    backend,
    conversations: { list: async () => [], load: async () => null, save: async () => undefined, remove: async () => undefined },
    preferences: { load: async () => ({}), save: async () => undefined },
  });
}

const plain = (connections: AiConnection[], over: Partial<AiBackend> = {}): AiBackend => ({ connections: async () => connections.map((c) => ({ ...c })), models: async () => [{ id: "model-1" }], transport: () => async () => new Response(""), ...over });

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

describe("AiSettings", () => {
  it("shows sign-ins, then own keys, then the site services with their descriptions and warnings", async () => {
    const ai = settings(
      plain([
        connection({ id: "site:burrow", kind: "site", name: "Otter school", connected: true, description: "The school pays for otter questions." }),
        connection({ id: "site:den", kind: "site", name: "Badger den", enabled: false }),
        connection({ id: "otter-plan", kind: "subscription", login: "paste", name: "Otter plan", connected: true, account: "ollie@river.example", description: "Tokens are sealed with a key only this browser has.", warning: "The vendor's terms may forbid this outside their apps." }),
        connection({ id: "own-heron", name: "Heron keys", warning: "Keys are billed per badger." }),
      ]),
    );
    const wrapper = mount(AiSettings, { props: { ai } });
    await flushPromises();
    expect(wrapper.findAll(".ai-settings-section > h3, .ai-settings-section summary h3").map((h) => h.text())).toEqual(["Subscriptions", "Own API keys", "Provided by the app", "Assistant"]);
    expect(wrapper.findAll(".ai-card-desc").map((p) => p.text())).toEqual(["Tokens are sealed with a key only this browser has.", "The school pays for otter questions."]);
    expect(wrapper.findAll(".ai-card-warning").map((p) => p.text())).toEqual(["The vendor's terms may forbid this outside their apps.", "Keys are billed per badger."]);
    const site = wrapper.findAll(".ai-card").filter((c) => c.text().includes("Otter school") || c.text().includes("Badger den"));
    expect(site.map((c) => c.get(".ai-card-status").text())).toEqual(["Available", "Not available to you"]);
    expect(wrapper.findAll('[role="radio"]').map((node) => node.text())).toEqual(["Otter plan", "Otter school"]);
    wrapper.unmount();
  });

  it("adds, switches off and removes own keys and shows why a key failed", async () => {
    const storage = memoryStorage();
    storage.setItem(
      "ai:services",
      JSON.stringify({ "openai-platform": { keys: [{ id: "a", label: "Den", key: "sk-otter-revoked", enabled: true, status: { state: "invalid", code: "invalid_api_key", reason: "Incorrect API key provided.", at: new Date().toISOString() } }], settings: {} } }),
    );
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ data: [{ id: "gpt-otter" }] }), { headers: { "Content-Type": "application/json" } }));
    const ai = settings(mergeBackends(plain([]), createBrowserKeys({ storage, services: ["openai-platform"], fetch })));
    const wrapper = mount(AiSettings, { props: { ai } });
    await flushPromises();
    const pool = () => wrapper.get(".ai-pool");
    expect(pool().get(".ai-health").text()).toBe("Invalid");
    expect(pool().get(".ai-key-reason").text()).toBe("Incorrect API key provided.");
    await pool().get('input[aria-label="Label"]').setValue("Burrow");
    await pool().get('input[aria-label="Paste the API key"]').setValue("sk-otter-fresh");
    await pool().get("form.ai-key-add").trigger("submit");
    await flushPromises();
    expect(pool().findAll(".ai-key-label").map((l) => l.text())).toEqual(["Den", "Burrow"]);
    expect(pool().findAll(".ai-health").map((h) => h.text())).toEqual(["Invalid", "Works"]);
    expect(pool().get('input[aria-label="Paste the API key"]').element).toHaveProperty("value", "");
    expect(ai.connection?.id).toBe("openai-platform");
    await pool().findAll('input[role="switch"]').at(1)?.setValue(false);
    await flushPromises();
    expect(JSON.parse(String(storage.getItem("ai:services")))["openai-platform"].keys[1].enabled).toBe(false);
    expect(ai.connection).toBeNull();
    await pool().get('button[aria-label="Remove key"]').trigger("click");
    await flushPromises();
    expect(pool().findAll(".ai-key-label").map((l) => l.text())).toEqual(["Burrow"]);
    wrapper.unmount();
  });

  it("keeps a disabled connected sign-in removable but leaves it out of the selection", async () => {
    const connections = [connection({ id: "disabled-login", kind: "subscription", name: "Disabled login", connected: true, enabled: false }), connection({ id: "available", name: "Available provider", connected: true })];
    const logout = vi.fn(async (id: string) => {
      for (const c of connections) if (c.id === id) c.connected = false;
    });
    const ai = settings(plain(connections, { logout, connections: async () => connections.map((c) => ({ ...c })) }));
    const wrapper = mount(AiSettings, { props: { ai } });
    await flushPromises();
    expect(wrapper.findAll('[role="radio"]').map((node) => node.text())).toEqual(["Available provider"]);
    const loginCard = wrapper.get(".ai-card");
    await loginCard.get("button").trigger("click");
    await loginCard.get("button.ai-danger").trigger("click");
    await flushPromises();
    expect(logout).toHaveBeenCalledWith("disabled-login");
    expect(wrapper.text()).not.toContain("Disabled login");
    wrapper.unmount();
  });

  it("requires explicit browser-key confirmation, supports cancellation, then refreshes cards", async () => {
    let connected = true;
    const clearBrowserKeys = vi.fn(async () => {
      connected = false;
    });
    const ai = settings({ ...plain([]), connections: async () => [connection({ connected })], clearBrowserKeys });
    const wrapper = mount(AiSettings, { props: { ai } });
    await flushPromises();
    const clear = wrapper.get(".ai-browser-keys-clear");
    await clear.get("button").trigger("click");
    expect(clearBrowserKeys).not.toHaveBeenCalled();
    expect(clear.text()).toContain("Site keys and signed-in accounts will not be changed.");
    await clear.get("button:not(.ai-danger)").trigger("click");
    expect(clearBrowserKeys).not.toHaveBeenCalled();
    await clear.get("button").trigger("click");
    await clear.get("button.ai-danger").trigger("click");
    await flushPromises();
    expect(clearBrowserKeys).toHaveBeenCalledTimes(1);
    expect(wrapper.find(".ai-card-status").text()).toBe("Not connected");
    expect(wrapper.find('[role="radio"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("reports browser-key clearing failures without claiming the keys were removed", async () => {
    const ai = settings({ ...plain([connection({ connected: true })]), clearBrowserKeys: async () => { throw new Error("Storage denied"); } });
    const wrapper = mount(AiSettings, { props: { ai } });
    await flushPromises();
    await wrapper.get(".ai-browser-keys-clear button").trigger("click");
    await wrapper.get(".ai-browser-keys-clear button.ai-danger").trigger("click");
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe("Storage denied");
    expect(wrapper.get(".ai-card-status").text()).toBe("Connected");
    wrapper.unmount();
  });

  it("keeps own keys collapsed unless there is no sign-in", async () => {
    const both = mount(AiSettings, { props: { ai: settings(plain([connection({ id: "own", name: "Own" }), connection({ id: "otter-plan", kind: "subscription", login: "paste", name: "Otter plan" })])) } });
    await flushPromises();
    expect(both.get<HTMLDetailsElement>("details.ai-settings-keys").element.open).toBe(false);
    both.unmount();
    const keysOnly = mount(AiSettings, { props: { ai: settings(plain([connection({ id: "own", name: "Own" })])) } });
    await flushPromises();
    expect(keysOnly.get<HTMLDetailsElement>("details.ai-settings-keys").element.open).toBe(true);
    keysOnly.unmount();
  });
});

describe("AiSettings rate limits", () => {
  it("clears a key's model limit in the browser pool", async () => {
    const storage = memoryStorage();
    const until = new Date(Date.now() + 3_600_000).toISOString();
    storage.setItem("ai:services", JSON.stringify({ "openai-platform": { keys: [{ id: "a", label: "Den", key: "sk-otter-1234567890", enabled: true, status: { state: "ok", models: { "gpt-otter": { until, at: until } } } }], settings: {} } }));
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ data: [] }), { headers: { "Content-Type": "application/json" } }));
    const keys = createBrowserKeys({ storage, fetch, services: ["openai-platform"] });
    const clearLimits = vi.spyOn(keys, "clearLimits");
    const wrapper = mount(AiSettings, { props: { ai: settings(keys) } });
    await flushPromises();
    await wrapper.get('.ai-key-limits button[aria-label="Clear limit"]').trigger("click");
    await flushPromises();
    expect(clearLimits).toHaveBeenCalledWith("openai-platform", "a", "gpt-otter");
    expect(wrapper.find(".ai-key-limits").exists()).toBe(false);
    wrapper.unmount();
  });
});

describe("AiSettings autofill", () => {
  it("renders no password field and keeps every input away from browser and password manager autofill", async () => {
    const storage = memoryStorage();
    storage.setItem("ai:services", JSON.stringify({ "openai-platform": { keys: [{ id: "a", label: "Den", key: "sk-otter-1234567890", enabled: true, status: { state: "ok" } }], settings: {} } }));
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ data: [{ id: "gpt-otter" }] }), { headers: { "Content-Type": "application/json" } }));
    const ai = settings(mergeBackends(plain([connection({ id: "otter-plan", kind: "subscription", login: "paste", name: "Otter plan" })]), createBrowserKeys({ storage, fetch })));
    const wrapper = mount(AiSettings, { props: { ai } });
    await flushPromises();
    const secret = wrapper.get('input[aria-label="Paste the API key"]');
    await secret.setValue("sk-otter-typed");
    expect(secret.classes()).toContain("ai-masked");
    await wrapper.get('button[aria-label="Show key"]').trigger("click");
    expect(secret.classes()).not.toContain("ai-masked");
    const fields = wrapper.findAll("input, textarea, select");
    expect(fields.length).toBeGreaterThan(10);
    for (const f of fields) {
      expect(f.attributes("type")).not.toBe("password");
      expect(f.attributes()).toMatchObject({ autocomplete: "off", "data-1p-ignore": "", "data-lpignore": "true", "data-bwignore": "", "data-form-type": "other" });
    }
    wrapper.unmount();
  });
});
