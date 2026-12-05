import { describe, expect, it, vi } from "vitest";
import { createBrowserKeys, mergeBackends } from "./browser-keys";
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

describe("browser keys", () => {
  it("lists vendor usage links for all supported key providers", async () => {
    const keys = createBrowserKeys({ storage: memoryStorage() });
    const connections = await keys.connections();
    expect(connections.map((c) => [c.id, c.usageUrl])).toEqual([
      ["openai", "https://platform.openai.com/usage"],
      ["anthropic", "https://console.anthropic.com/settings/usage"],
      ["gemini", "https://aistudio.google.com/usage"],
    ]);
  });

  it("clears only provider keys in its namespace, including providers currently disabled in configuration", async () => {
    const storage = memoryStorage();
    for (const provider of ["openai", "anthropic", "gemini"]) storage.setItem(`app:ai:key:${provider}`, `secret-${provider}`);
    storage.setItem("other:ai:key:openai", "other-app-secret");
    storage.setItem("app:ai:preferences", "preferences");
    storage.setItem("app:ai:server-token", "server-secret");
    storage.setItem("unrelated", "keep");
    const fetch = vi.fn<typeof globalThis.fetch>();
    const keys = createBrowserKeys({ storage, prefix: "app:ai:", providers: ["openai"], fetch });
    expect((await keys.connections())[0]!.connected).toBe(true);
    await keys.clearBrowserKeys();
    expect((await keys.connections())[0]!.connected).toBe(false);
    expect(storage.getItem("app:ai:key:openai")).toBeNull();
    expect(storage.getItem("app:ai:key:anthropic")).toBeNull();
    expect(storage.getItem("app:ai:key:gemini")).toBeNull();
    expect(storage.getItem("other:ai:key:openai")).toBe("other-app-secret");
    expect(storage.getItem("app:ai:preferences")).toBe("preferences");
    expect(storage.getItem("app:ai:server-token")).toBe("server-secret");
    expect(storage.getItem("unrelated")).toBe("keep");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("surfaces storage failures instead of claiming keys were removed", async () => {
    const storage = memoryStorage();
    storage.setItem("ai:key:openai", "secret");
    storage.removeItem = () => { throw new Error("Storage denied"); };
    const keys = createBrowserKeys({ storage });
    await expect(keys.clearBrowserKeys()).rejects.toThrow("This browser cannot remove the keys.");
    expect(storage.getItem("ai:key:openai")).toBe("secret");
  });
});

describe("mergeBackends browser key clearing", () => {
  it("routes normal disconnect to the owning server but clears only browser keys even when ids collide", async () => {
    const storage = memoryStorage();
    storage.setItem("ai:key:openai", "browser-secret");
    const browser = createBrowserKeys({ storage, providers: ["openai"] });
    const server: AiBackend = {
      connections: async () => [{ id: "openai", name: "Server OpenAI", kind: "key", dialect: "responses", connected: true, enabled: true }],
      saveKey: vi.fn(async () => undefined),
      logout: vi.fn(async () => undefined),
      models: async () => [],
      transport: () => async () => new Response(""),
    };
    const backend = mergeBackends(server, browser);
    expect((await backend.connections()).map((c) => c.name)).toEqual(["Server OpenAI"]);
    await backend.saveKey!("openai", null);
    expect(server.saveKey).toHaveBeenCalledWith("openai", null);
    vi.mocked(server.saveKey!).mockClear();
    await backend.clearBrowserKeys!();
    expect(storage.getItem("ai:key:openai")).toBeNull();
    expect(server.saveKey).not.toHaveBeenCalled();
    expect(server.logout).not.toHaveBeenCalled();
    expect((await backend.connections())[0]!.connected).toBe(true);
  });

  it("forwards clearing through nested merges to each browser namespace", async () => {
    const storage = memoryStorage();
    storage.setItem("one:key:openai", "first");
    storage.setItem("two:key:openai", "second");
    const one = createBrowserKeys({ storage, prefix: "one:" });
    const two = createBrowserKeys({ storage, prefix: "two:" });
    const backend = mergeBackends(mergeBackends(one), two);
    await backend.clearBrowserKeys!();
    expect(storage.getItem("one:key:openai")).toBeNull();
    expect(storage.getItem("two:key:openai")).toBeNull();
  });

  it("omits the destructive action when no browser backend provides it", () => {
    const server: AiBackend = { connections: async () => [], models: async () => [], transport: () => async () => new Response("") };
    expect(mergeBackends(server).clearBrowserKeys).toBeUndefined();
  });
});

describe("mergeBackends failures", () => {
  it("keeps the other backends usable when one cannot list its connections", async () => {
    const storage = memoryStorage();
    storage.setItem("ai:key:openai", "browser-secret");
    const server: AiBackend = { connections: async () => { throw new Error("Server down"); }, models: async () => [], transport: () => async () => new Response("") };
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ data: [{ id: "gpt-otter" }] })));
    const backend = mergeBackends(server, createBrowserKeys({ storage, providers: ["openai"], fetch }));
    expect((await backend.connections()).map((c) => [c.id, c.connected])).toEqual([["openai", true]]);
    expect(await backend.models("openai")).toEqual([{ id: "gpt-otter" }]);
  });

  it("fails when every backend fails", async () => {
    const down: AiBackend = { connections: async () => { throw new Error("Server down"); }, models: async () => [], transport: () => async () => new Response("") };
    await expect(mergeBackends(down, down).connections()).rejects.toThrow("Server down");
  });
});

describe("browser key media", () => {
  function keysWith(answer: (url: string) => Response) {
    const storage = memoryStorage();
    for (const p of ["openai", "anthropic", "gemini"]) storage.setItem(`ai:key:${p}`, `key-${p}`);
    const calls: { url: string; init: RequestInit }[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return answer(String(input));
    });
    return { keys: createBrowserKeys({ storage, fetch }), calls };
  }
  const sent = (call: { init: RequestInit } | undefined) => JSON.parse(String(call?.init.body)) as Record<string, unknown>;
  const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });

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
    expect(await keys.models("openai")).toEqual([{ id: "gpt-5" }]);
    expect(await keys.imageModels("openai")).toEqual([{ id: "gpt-image-1.5" }, { id: "gpt-image-1" }]);
    const speech = await keys.speechModels("openai");
    expect(speech.map((m) => [m.id, m.voices?.[0]])).toEqual([["gpt-4o-mini-tts", "marin"], ["tts-1-hd", "alloy"], ["tts-1", "alloy"]]);
  });

  it("sends an OpenAI image request and decodes the first image", async () => {
    const { keys, calls } = keysWith(() => json({ data: [{ b64_json: "cG5n" }], output_format: "png" }));
    const image = await keys.generateImage("openai", { model: "gpt-image-1", prompt: "an otter", size: "1536x1024", quality: "high" });
    expect(image).toEqual({ data: "cG5n", mimeType: "image/png" });
    expect(calls[0]?.url).toBe("https://api.openai.com/v1/images/generations");
    expect(new Headers(calls[0]?.init.headers).get("Authorization")).toBe("Bearer key-openai");
    expect(sent(calls[0])).toEqual({ model: "gpt-image-1", prompt: "an otter", size: "1536x1024", n: 1, quality: "high" });
  });

  it("sends OpenAI speech requests with instructions only for the gpt-4o voices", async () => {
    const { keys, calls } = keysWith(() => new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "audio/mpeg" } }));
    expect(await keys.synthesizeSpeech("openai", { model: "tts-1", text: "Ahoj", instructions: "calm" })).toEqual({ data: "AQID", mimeType: "audio/mpeg" });
    expect(calls[0]?.url).toBe("https://api.openai.com/v1/audio/speech");
    expect(sent(calls[0])).toEqual({ model: "tts-1", input: "Ahoj", voice: "alloy", response_format: "mp3" });
    await keys.synthesizeSpeech("openai", { model: "gpt-4o-mini-tts", text: "Ahoj", instructions: "calm", voice: "coral", format: "wav" });
    expect(sent(calls[1])).toEqual({ model: "gpt-4o-mini-tts", input: "Ahoj", voice: "coral", response_format: "wav", instructions: "calm" });
  });

  it("sorts Gemini models into chat, image and speech models", async () => {
    const models = ["gemini-3-pro", "gemini-2.5-flash-image", "gemini-2.5-flash-preview-tts"].map((id) => ({ name: `models/${id}`, supportedGenerationMethods: ["generateContent"] }));
    const { keys } = keysWith(() => json({ models }));
    expect((await keys.models("gemini")).map((m) => m.id)).toEqual(["gemini-3-pro"]);
    expect((await keys.imageModels("gemini")).map((m) => m.id)).toEqual(["gemini-2.5-flash-image"]);
    const speech = await keys.speechModels("gemini");
    expect(speech.map((m) => [m.id, m.voices?.[0]])).toEqual([["gemini-2.5-flash-preview-tts", "Kore"]]);
  });

  it("asks Gemini for an image in the nearest aspect ratio and decodes the inline data", async () => {
    const { keys, calls } = keysWith(() => json({ candidates: [{ content: { parts: [{ text: "Here." }, { inlineData: { mimeType: "image/png", data: "cG5n" } }] } }] }));
    expect(await keys.generateImage("gemini", { model: "gemini-2.5-flash-image", prompt: "an otter", size: "1024x1536" })).toEqual({ data: "cG5n", mimeType: "image/png" });
    expect(calls[0]?.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent");
    expect(new Headers(calls[0]?.init.headers).get("x-goog-api-key")).toBe("key-gemini");
    expect(sent(calls[0])).toEqual({ contents: [{ role: "user", parts: [{ text: "an otter" }] }], generationConfig: { responseModalities: ["IMAGE"], imageConfig: { aspectRatio: "2:3" } } });
  });

  it("reports the text Gemini wrote instead of an image", async () => {
    const { keys } = keysWith(() => json({ candidates: [{ content: { parts: [{ text: "I cannot draw otters." }] }, finishReason: "STOP" }] }));
    await expect(keys.generateImage("gemini", { model: "gemini-2.5-flash-image", prompt: "an otter", size: "1024x1024" })).rejects.toThrow("I cannot draw otters.");
  });

  it("puts Gemini speech instructions before the text and returns the PCM as WAV", async () => {
    const { keys, calls } = keysWith(() => json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16;codec=pcm;rate=24000", data: btoa("\x01\x02\x03\x04") } }] } }] }));
    const audio = await keys.synthesizeSpeech("gemini", { model: "gemini-2.5-flash-preview-tts", text: "Ahoj", instructions: "Read calmly:" });
    expect(sent(calls[0])).toEqual({
      contents: [{ role: "user", parts: [{ text: "Read calmly: Ahoj" }] }],
      generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } } },
    });
    expect(audio.mimeType).toBe("audio/wav");
    expect(atob(audio.data).length).toBe(48);
    expect(atob(audio.data).slice(0, 4)).toBe("RIFF");
  });

  it("gives Anthropic no media models without a request", async () => {
    const { keys, calls } = keysWith(() => json({}));
    expect(await keys.imageModels("anthropic")).toEqual([]);
    expect(await keys.speechModels("anthropic")).toEqual([]);
    await expect(keys.generateImage("anthropic", { model: "x", prompt: "y", size: "1024x1024" })).rejects.toThrow("cannot generate images");
    expect(calls).toEqual([]);
  });

  it("merges a backend without media as one that lists no media models", async () => {
    const plain: AiBackend = { connections: async () => [{ id: "site", name: "Site", kind: "site", dialect: "responses", connected: true, enabled: true }], models: async () => [], transport: () => async () => new Response("") };
    const merged = mergeBackends(plain);
    expect(await merged.imageModels("site")).toEqual([]);
    expect(await merged.speechModels("site")).toEqual([]);
    await expect(merged.generateImage("site", { model: "x", prompt: "y", size: "1024x1024" })).rejects.toThrow("site cannot generate images");
  });
});
