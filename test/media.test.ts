// @vitest-environment node
import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import type { ImageRequest, MediaContent, SpeechRequest } from "../src/backend/types";
import type { HarnessTool } from "../src/core/tools";
import { componentAi } from "./component-ai";
import { scriptedTransport, toolOutputs, type ResponsesInputItem } from "./fake-provider";

// a 1x1 PNG
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function imageBackend() {
  const generateImage = vi.fn<(id: string, request: ImageRequest) => Promise<MediaContent>>(async () => ({ data: PNG, mimeType: "image/png" }));
  return { imageModels: async () => [{ id: "picture-1" }], generateImage };
}

const listFiles: HarnessTool = {
  name: "list_files",
  description: "Lists the chat's files.",
  parameters: { type: "object", properties: {} },
  approval: "auto",
  readOnly: true,
  run: async (_, ctx) => ({ text: (await ctx.files()).map((f) => `${f.uri} ${f.mimeType}`).join(",") || "none" }),
};

describe("image generation", () => {
  it("offers generate_image, saves the image as a chat attachment and hands its URI to the model and to other tools", async () => {
    const backend = imageBackend();
    const transport = scriptedTransport((input: ResponsesInputItem[]) => {
      const outputs = toolOutputs(input);
      if (!outputs.length) return { calls: [{ name: "generate_image", args: { prompt: "an otter on a raft", size: "landscape" } }] };
      if (outputs.length === 1) return { calls: [{ name: "list_files", args: {} }] };
      return { text: "done" };
    });
    const ai = componentAi({ tools: [listFiles], storagePrefix: "media-tool:" }, { ...backend, transport: () => transport });
    await ai.init();
    await vi.waitFor(() => expect(ai.imagesReady).toBe(true));
    expect((await ai.tools()).map((t) => t.name)).toContain("generate_image");

    await ai.send("draw an otter");
    expect(backend.generateImage).toHaveBeenCalledWith("otter", { model: "picture-1", prompt: "an otter on a raft", size: "1536x1024" }, expect.any(AbortSignal));
    const [generated, listed] = ai.state.entries.filter((e) => e.role === "tool");
    const uri = generated?.role === "tool" ? generated.images?.[0]?.uri : undefined;
    expect(uri).toMatch(/^attachment:\/\/[\w-]+$/);
    expect(generated).toMatchObject({ status: "done", name: "generate_image" });
    expect(generated?.role === "tool" && generated.content).toContain(`Saved the image as ${uri}`);
    expect(listed).toMatchObject({ content: `${uri} image/png` });
    const file = (await ai.files()).find((f) => f.uri === uri);
    expect(file?.blob.size).toBe(atob(PNG).length);
  });

  it("maps shapes to sizes and returns the image as a blob", async () => {
    const backend = imageBackend();
    const ai = componentAi({ storagePrefix: "media-api:" }, backend);
    const portrait = await ai.generateImage("an otter", { size: "portrait", background: "transparent", quality: "low" });
    await ai.generateImage("an otter");
    await ai.generateImage("an otter", { size: "landscape" });
    expect(backend.generateImage.mock.calls.map(([, request]) => request)).toEqual([
      { model: "picture-1", prompt: "an otter", size: "1024x1536", background: "transparent", quality: "low" },
      { model: "picture-1", prompt: "an otter", size: "1024x1024" },
      { model: "picture-1", prompt: "an otter", size: "1536x1024" },
    ]);
    expect(portrait).toMatchObject({ mimeType: "image/png", model: "picture-1" });
    expect(portrait.blob.type).toBe("image/png");
  });

  it("is not ready and offers no tool without an image connection or when turned off", async () => {
    const plain = componentAi({ storagePrefix: "media-none:" });
    await plain.init();
    expect(plain.imagesReady).toBe(false);
    expect(plain.speechReady).toBe(false);
    expect((await plain.tools()).map((t) => t.name)).not.toContain("generate_image");
    await expect(plain.generateImage("an otter")).rejects.toThrow("No image model is chosen");

    const empty = componentAi({ storagePrefix: "media-empty:" }, { imageModels: async () => [], generateImage: vi.fn() });
    await empty.init();
    await empty.loadMediaModels("otter");
    expect(empty.imagesReady).toBe(false);

    const off = componentAi({ storagePrefix: "media-off:" }, imageBackend());
    await off.init();
    await vi.waitFor(() => expect(off.imagesReady).toBe(true));
    await off.selectImageModel(null);
    expect(off.imagesReady).toBe(false);
    expect((await off.tools()).map((t) => t.name)).not.toContain("generate_image");
  });
});

describe("speech synthesis", () => {
  it("uses the chosen voice, defaults to the model's first and turns raw PCM into WAV", async () => {
    const synthesizeSpeech = vi.fn<(id: string, request: SpeechRequest) => Promise<MediaContent>>(async () => ({ data: btoa("\x01\x02\x03\x04"), mimeType: "audio/L16;codec=pcm;rate=24000" }));
    const ai = componentAi({ storagePrefix: "media-speech:" }, { speechModels: async () => [{ id: "voice-1", voices: ["Kore", "Puck"] }], synthesizeSpeech });
    await ai.init();
    await vi.waitFor(() => expect(ai.speechReady).toBe(true));
    expect(ai.speechVoices).toEqual(["Kore", "Puck"]);
    expect(ai.speechVoice).toBe("Kore");

    const first = await ai.synthesizeSpeech("Ahoj", { instructions: "calmly" });
    expect(first).toMatchObject({ mimeType: "audio/wav", model: "voice-1", voice: "Kore" });
    expect(first.blob.size).toBe(48);
    await ai.selectSpeechVoice("Puck");
    expect((await ai.synthesizeSpeech("Ahoj")).voice).toBe("Puck");
    expect(synthesizeSpeech.mock.calls.map(([, request]) => request)).toEqual([
      { model: "voice-1", text: "Ahoj", voice: "Kore", instructions: "calmly" },
      { model: "voice-1", text: "Ahoj", voice: "Puck" },
    ]);
  });

  it("speaks with a connection and model the caller names, without the settings' voice", async () => {
    const synthesizeSpeech = vi.fn<(id: string, request: SpeechRequest) => Promise<MediaContent>>(async () => ({ data: btoa("RIFF"), mimeType: "audio/wav" }));
    const connections = [
      { id: "otter", kind: "key" as const, dialect: "responses" as const, name: "Otter", connected: true, enabled: true },
      { id: "badger", kind: "key" as const, dialect: "responses" as const, name: "Badger", connected: true, enabled: true },
      { id: "mole", kind: "key" as const, dialect: "responses" as const, name: "Mole", connected: false, enabled: true },
    ];
    const ai = componentAi({ storagePrefix: "media-exact:" }, { speechModels: async () => [{ id: "voice-1", voices: ["Kore", "Puck"] }], synthesizeSpeech }, connections);
    await ai.init();
    await vi.waitFor(() => expect(ai.speechReady).toBe(true));

    expect(await ai.synthesizeSpeech("Zorp", { connection: "badger", model: "wibble-tts" })).toMatchObject({ model: "wibble-tts", voice: "" });
    await ai.synthesizeSpeech("Zorp", { connection: "badger", model: "wibble-tts", voice: "Glorp" });
    expect(synthesizeSpeech.mock.calls).toEqual([
      ["badger", { model: "wibble-tts", text: "Zorp" }, undefined],
      ["badger", { model: "wibble-tts", text: "Zorp", voice: "Glorp" }, undefined],
    ]);
    await expect(ai.synthesizeSpeech("Zorp", { connection: "mole", model: "wibble-tts" })).rejects.toThrow();
    await expect(ai.synthesizeSpeech("Zorp", { connection: "badger" })).rejects.toThrow();
  });
});
