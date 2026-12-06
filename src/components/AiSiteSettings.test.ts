import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import { ServerFieldsError, type SiteAdmin, type SiteAdminClient, type SiteAdminInput } from "../backend/server";
import AiSiteSettings from "./AiSiteSettings.vue";

function site(): SiteAdmin {
  return {
    logins: { "google-antigravity": false, "anthropic-claude-code": false, "openai-codex": false, "openai-oauth": true },
    services: {
      "google-studio": {
        keys: [
          { id: "3f9a1c2b7d4e5f60", label: "School", hint: "AIz...9Qk", enabled: true, source: "admin", status: { state: "ok", at: new Date().toISOString(), models: { "gemini-otter-image": { until: new Date(Date.now() + 3 * 3_600_000).toISOString(), reason: "Quota exceeded for this model.", at: new Date().toISOString() }, "gemini-old": { until: new Date(Date.now() - 1000).toISOString(), at: new Date().toISOString() } } } },
          { id: "env-1a2b3c4d", label: "AI_KEYS_GOOGLE_STUDIO 1", hint: "AIz...x1Lm", enabled: true, source: "env", status: { state: "invalid", code: "API_KEY_INVALID", reason: "API key not valid." } },
        ],
        settings: { chat: { model: "gemini-otter" } },
      },
      "openai-platform": { keys: [], settings: {} },
      "anthropic-claude-platform": { keys: [], settings: {} },
      openrouter: { keys: [], settings: {} },
    },
    env: { "google-studio": "AI_KEYS_GOOGLE_STUDIO" },
  };
}

function admin(save: (input: SiteAdminInput) => Promise<SiteAdmin> = async () => site()): SiteAdminClient & { saved: SiteAdminInput[] } {
  const saved: SiteAdminInput[] = [];
  return {
    saved,
    load: async () => site(),
    save: vi.fn(async (input: SiteAdminInput) => {
      saved.push(JSON.parse(JSON.stringify(input)));
      return save(input);
    }),
    check: async () => site(),
    clearLimits: vi.fn(async () => {
      const doc = site();
      const school = doc.services["google-studio"].keys[0];
      if (school) school.status = { state: "ok", at: school.status.at };
      return doc;
    }),
    models: async () => [{ id: "gemini-otter" }],
  };
}

const studio = (w: ReturnType<typeof mount>) => w.findAll(".ai-site-service").find((c) => c.text().includes("Google AI Studio"));

describe("AiSiteSettings", () => {
  it("clears a model limit right away and keeps the unsaved edits", async () => {
    const client = admin();
    const w = mount(AiSiteSettings, { props: { admin: client } });
    await flushPromises();
    await w.findAll(".ai-site-logins input").at(1)?.setValue(true);
    await studio(w)?.get('.ai-key-limits button[aria-label="Clear limit"]').trigger("click");
    await flushPromises();
    expect(client.clearLimits).toHaveBeenCalledWith("google-studio", "3f9a1c2b7d4e5f60", "gemini-otter-image");
    expect(studio(w)?.find(".ai-key-limits").exists()).toBe(false);
    expect(w.get(".ai-site-state").text()).toBe("Unsaved changes");
    expect(client.save).not.toHaveBeenCalled();
    w.unmount();
  });

  it("lists the sign-ins in service order and shows the active model limits of a key", async () => {
    const w = mount(AiSiteSettings, { props: { admin: admin() } });
    await flushPromises();
    expect(w.findAll(".ai-site-logins .ai-switch-label").map((l) => l.text())).toEqual(["ChatGPT", "ChatGPT (Codex)", "Claude Code", "Google Antigravity"]);
    const limits = studio(w)?.findAll(".ai-key-limits li") ?? [];
    expect(limits.map((l) => l.findAll("span").map((s) => s.text()))).toEqual([["gemini-otter-image", "usable again in 3 hours"]]);
    w.unmount();
  });

  it("saves kept keys by id without secrets and new keys with theirs", async () => {
    const client = admin();
    const w = mount(AiSiteSettings, { props: { admin: client } });
    await flushPromises();
    const card = studio(w);
    expect(card?.findAll(".ai-key-label").map((l) => l.text())).toEqual(["School", "AI_KEYS_GOOGLE_STUDIO 1"]);
    expect(card?.find(".ai-key-env").attributes("aria-label")).toBe("Set on the server in AI_KEYS_GOOGLE_STUDIO. It cannot be removed here.");
    expect(card?.findAll('button[aria-label="Remove key"]')).toHaveLength(1);
    expect(w.get(".ai-site-bar .ai-primary").attributes("disabled")).toBeDefined();
    await card?.get('input[aria-label="Label"]').setValue("Heron");
    await card?.get('input[aria-label="Paste the API key"]').setValue("AIza-heron-secret-1");
    await card?.get("form.ai-key-add").trigger("submit");
    await card?.findAll('input[role="switch"]').at(1)?.setValue(false);
    await w.findAll(".ai-site-logins input").at(1)?.setValue(true);
    expect(w.get(".ai-site-state").text()).toBe("Unsaved changes");
    await w.get(".ai-site-bar .ai-primary").trigger("click");
    await flushPromises();
    expect(client.saved[0]?.logins).toEqual({ "openai-oauth": true, "openai-codex": true, "anthropic-claude-code": false, "google-antigravity": false });
    expect(client.saved[0]?.services["google-studio"]).toEqual({
      keys: [
        { id: "3f9a1c2b7d4e5f60", label: "School", enabled: true },
        { id: "env-1a2b3c4d", label: "AI_KEYS_GOOGLE_STUDIO 1", enabled: false },
        { label: "Heron", enabled: true, secret: "AIza-heron-secret-1" },
      ],
      settings: { chat: { model: "gemini-otter" } },
    });
    expect(w.get(".ai-site-state").text()).toBe("Saved");
    w.unmount();
  });

  it("shows the server's field errors at the key they name", async () => {
    const client = admin(async () => {
      throw new ServerFieldsError("Check the fields.", 422, "validation", { "services.google-studio.keys.2.secret": "This key is too long." });
    });
    const w = mount(AiSiteSettings, { props: { admin: client, locale: "sk" } });
    await flushPromises();
    const card = studio(w);
    await card?.get('input[aria-label="Vložte API kľúč"]').setValue("AIza-too-long");
    await card?.get("form.ai-key-add").trigger("submit");
    await w.get(".ai-site-bar .ai-primary").trigger("click");
    await flushPromises();
    const rows = studio(w)?.findAll(".ai-key") ?? [];
    expect(rows.at(2)?.get('[role="alert"]').text()).toBe("This key is too long.");
    expect(w.get(".ai-site-error").text()).toBe("Opravte označené polia.");
    expect(w.get(".ai-site-state").text()).toBe("Neuložené zmeny");
    w.unmount();
  });

  it("blocks saving while the JSON of a service is invalid", async () => {
    const w = mount(AiSiteSettings, { props: { admin: admin() } });
    await flushPromises();
    const json = studio(w)?.get(".ai-json-text");
    await json?.setValue('{"chat": {"model": "gemini-badger"}');
    expect(studio(w)?.get(".ai-json [role=alert]").text()).toContain("Invalid JSON");
    await json?.setValue('{"chat": {"model": "gemini-badger", "body": {"temperature": 0}}}');
    expect(w.get(".ai-site-bar .ai-primary").attributes("disabled")).toBeUndefined();
    await json?.setValue('{"base_url": "ftp://otter.example"}');
    expect(w.get(".ai-site-bar .ai-primary").attributes("disabled")).toBeDefined();
    w.unmount();
  });
});

describe("AiSiteSettings autofill", () => {
  it("renders no password field and keeps every input away from browser and password manager autofill", async () => {
    const w = mount(AiSiteSettings, { props: { admin: admin() } });
    await flushPromises();
    const fields = w.findAll("input, textarea, select");
    expect(fields.length).toBeGreaterThan(10);
    for (const f of fields) {
      expect(f.attributes("type")).not.toBe("password");
      expect(f.attributes()).toMatchObject({ autocomplete: "off", "data-1p-ignore": "", "data-lpignore": "true", "data-bwignore": "", "data-form-type": "other" });
    }
    w.unmount();
  });
});
