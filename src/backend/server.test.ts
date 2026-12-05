import { describe, expect, it, vi } from "vitest";
import { AiError } from "../core/types";
import { createServerBackend } from "./server";

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

function server(route: (method: string, path: string, body: unknown) => Response) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const path = String(input).replace("/api/ai", "");
    const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined;
    calls.push({ method: init?.method ?? "GET", path, body });
    if (path === "/status") return json({ providers: { codex: { kind: "oauth", enabled: true, connected: true }, claude: { kind: "oauth", enabled: true, connected: true }, openai: { kind: "key", enabled: true, connected: true } } });
    return route(init?.method ?? "GET", path, body);
  });
  return { backend: createServerBackend({ baseUrl: "/api/ai/", fetch }), calls };
}

describe("server backend media", () => {
  it("lists image and speech models from their routes", async () => {
    const { backend, calls } = server((_, path) =>
      path === "/openai/speech-models" ? json({ models: [{ id: "tts-1", name: "tts-1", voices: ["alloy"] }] }) : json({ models: [{ id: "gpt-image-2", name: "gpt-image-2" }] }),
    );
    expect(await backend.imageModels("codex")).toEqual([{ id: "gpt-image-2", name: "gpt-image-2" }]);
    expect(await backend.speechModels("openai")).toEqual([{ id: "tts-1", name: "tts-1", voices: ["alloy"] }]);
    expect(calls.filter((c) => c.path !== "/status").map((c) => `${c.method} ${c.path}`)).toEqual(["GET /codex/image-models", "GET /openai/speech-models"]);
  });

  it("lists no models for a provider the server answers not_supported", async () => {
    const { backend } = server(() => json({ error: { code: "not_supported", message: "This provider does not offer that." } }, 404));
    expect(await backend.imageModels("claude")).toEqual([]);
    expect(await backend.speechModels("claude")).toEqual([]);
  });

  it("posts image and speech requests and reads the first media item", async () => {
    const { backend, calls } = server((_, path) => json({ data: [{ b64_json: "AQID", mime_type: path.endsWith("/speech") ? "audio/wav" : "image/png" }] }));
    const request = { model: "gpt-image-2", prompt: "an otter", size: "1536x1024", background: "transparent" as const };
    expect(await backend.generateImage("codex", request)).toEqual({ data: "AQID", mimeType: "image/png" });
    expect(await backend.synthesizeSpeech("openai", { model: "tts-1", text: "Ahoj", voice: "alloy" })).toEqual({ data: "AQID", mimeType: "audio/wav" });
    expect(calls.filter((c) => c.path !== "/status")).toEqual([
      { method: "POST", path: "/codex/images", body: request },
      { method: "POST", path: "/openai/speech", body: { model: "tts-1", text: "Ahoj", voice: "alloy" } },
    ]);
  });

  it("turns a refused prompt and a rate limit into errors of their kind", async () => {
    const { backend } = server((_, path) =>
      path === "/codex/images" ? json({ error: { code: "moderation_blocked", message: "The prompt was blocked." } }, 400) : json({ error: { code: "rate_limit_exceeded", message: "Slow down." } }, 429),
    );
    const blocked = await backend.generateImage("codex", { model: "gpt-image-2", prompt: "x", size: "1024x1024" }).catch((e: unknown) => e);
    expect(blocked).toBeInstanceOf(AiError);
    expect(blocked).toMatchObject({ kind: "bad_request", code: "moderation_blocked", message: "The prompt was blocked." });
    await expect(backend.synthesizeSpeech("openai", { model: "tts-1", text: "x" })).rejects.toMatchObject({ kind: "rate_limit" });
  });
});
