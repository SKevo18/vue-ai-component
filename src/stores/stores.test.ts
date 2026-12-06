import { beforeEach, describe, expect, it } from "vitest";
import { createLocalConversationStore } from "./conversations";
import { createLocalPreferencesStore, DEFAULT_PREFERENCES } from "./preferences";

beforeEach(() => localStorage.clear());

const conversation = (id: string, updatedAt: number) => ({ id, title: `burrow ${id}`, updatedAt, entries: [{ id: "u", role: "user" as const, content: "hi otter" }] });

describe("local conversation store", () => {
  it("lists newest first and drops the oldest bodies beyond the limit", async () => {
    const store = createLocalConversationStore({ prefix: "t:", max: 2 });
    await store.save(conversation("a", 1));
    await store.save(conversation("b", 3));
    await store.save(conversation("c", 2));
    expect((await store.list()).map((m) => m.id)).toEqual(["b", "c"]);
    expect(await store.load("a")).toBeNull();
    expect(localStorage.getItem("t:conversation:a")).toBeNull();
    expect((await store.load("c"))?.entries[0]).toMatchObject({ content: "hi otter" });
  });

  it("removes a conversation and its index entry", async () => {
    const store = createLocalConversationStore({ prefix: "t:" });
    await store.save(conversation("a", 1));
    await store.remove("a");
    expect(await store.list()).toEqual([]);
    expect(await store.load("a")).toBeNull();
  });
});

describe("local preferences store", () => {
  it("round-trips and survives corrupt values", async () => {
    const store = createLocalPreferencesStore({ prefix: "t:" });
    await store.save({ ...DEFAULT_PREFERENCES, connection: "otter-plan", models: { "otter-plan": "gpt-otter" }, autoApproveWrites: true });
    expect(await store.load()).toMatchObject({ connection: "otter-plan", models: { "otter-plan": "gpt-otter" } });
    localStorage.setItem("t:preferences", "{badger");
    expect(await store.load()).toEqual({});
  });

  it("renames the stored connection ids of the old providers to the service ids once", async () => {
    localStorage.setItem(
      "t:preferences",
      JSON.stringify({ connection: "codex", models: { codex: "gpt-otter", gemini: "gemini-otter", site: "site-otter" }, speechConnection: "openai", speechVoices: { openai: "marin" }, imageModels: { anthropic: "x" } }),
    );
    const store = createLocalPreferencesStore({ prefix: "t:" });
    expect(await store.load()).toEqual({
      connection: "openai-codex",
      models: { "openai-codex": "gpt-otter", "google-studio": "gemini-otter", site: "site-otter" },
      speechConnection: "openai-platform",
      speechVoices: { "openai-platform": "marin" },
      imageModels: { "anthropic-claude-platform": "x" },
    });
    await store.save({ ...DEFAULT_PREFERENCES, connection: "gemini" });
    expect((await store.load()).connection).toBe("gemini");
  });
});
