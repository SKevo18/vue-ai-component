import { describe, expect, it } from "vitest";
import { aspectRatio, geminiKind, geminiOrder, geminiSpeechBody, pcmToWav, playableAudio } from "./media";
import { openrouterSpeechBody } from "./openrouter";

describe("pcmToWav", () => {
  it("writes a mono 16-bit RIFF header with the rate and the sample length", () => {
    const pcm = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const wav = pcmToWav(pcm, 24000);
    const view = new DataView(wav.buffer);
    const text = (from: number, to: number) => String.fromCharCode(...wav.subarray(from, to));
    expect(wav.length).toBe(44 + pcm.length);
    expect([text(0, 4), text(8, 12), text(12, 16), text(36, 40)]).toEqual(["RIFF", "WAVE", "fmt ", "data"]);
    expect(view.getUint32(4, true)).toBe(36 + pcm.length);
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(24000);
    expect(view.getUint32(28, true)).toBe(48000);
    expect(view.getUint16(32, true)).toBe(2);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(pcm.length);
    expect([...wav.subarray(44)]).toEqual([...pcm]);
  });

  it("wraps Gemini's L16 answer with the rate it names and leaves other audio alone", async () => {
    const wav = await playableAudio({ data: btoa("\x01\x02\x03\x04"), mimeType: "audio/L16;codec=pcm;rate=16000" });
    const bytes = Uint8Array.from(atob(wav.data), (c) => c.charCodeAt(0));
    expect(wav.mimeType).toBe("audio/wav");
    expect(new DataView(bytes.buffer).getUint32(24, true)).toBe(16000);
    expect(bytes.length).toBe(48);
    const mp3 = { data: "bXAz", mimeType: "audio/mpeg" };
    expect(await playableAudio(mp3)).toBe(mp3);
  });
});

describe("aspectRatio", () => {
  it("picks the nearest Gemini ratio", () => {
    expect([aspectRatio("1024x1024"), aspectRatio("1536x1024"), aspectRatio("1024x1536"), aspectRatio("1920x1080"), aspectRatio("auto")]).toEqual(["1:1", "3:2", "2:3", "16:9", undefined]);
  });
});

describe("gemini model lists", () => {
  const ids = ["nano-banana-zorp-preview", "lyria-9", "gemma-9-it", "gemini-flash-latest", "gemini-9.1-transcribe", "gemini-9.2-pro", "gemini-9.10-flash", "gemini-9.9-flash", "gemini-9.10-flash-preview", "gemini-9.1-flash-image", "gemini-9.1-flash-tts"];

  it("offers each model for one use at most", () => {
    expect(ids.map(geminiKind)).toEqual(["image", "", "", "chat", "", "chat", "chat", "chat", "chat", "image", "speech"]);
  });

  it("puts the newest stable Flash model first and previews last", () => {
    const chat = ids.filter((id) => geminiKind(id) === "chat").map((id) => ({ id }));
    expect(chat.toSorted(geminiOrder).map((m) => m.id)).toEqual(["gemini-9.10-flash", "gemini-9.9-flash", "gemini-9.2-pro", "gemini-flash-latest", "gemini-9.10-flash-preview"]);
  });
});

describe("openrouterSpeechBody", () => {
  it("sends a voice in the catalog's spelling when it differs only in case", () => {
    const options = { voices: ["Zorp", "Charon"], formats: ["wav"], instructions: false };
    expect(openrouterSpeechBody({ model: "otter/tts", text: "Blip.", voice: "charon" }, options)).toMatchObject({ voice: "Charon", response_format: "wav" });
    expect(openrouterSpeechBody({ model: "otter/tts", text: "Blip.", voice: "glorp" }, options)).toMatchObject({ voice: "glorp" });
  });
});

describe("geminiSpeechBody", () => {
  const style = "Read it like a sleepy otter";
  type Body = { contents: { parts: unknown[] }[]; generationConfig: { speechConfig: { voiceConfig: unknown } } };
  const body = (model: string) => geminiSpeechBody({ model, text: "Zorp blip.", instructions: style, voice: "Glorp" }) as Body;

  it("keeps the style out of the spoken text of models that read it verbatim and names their voice directly", () => {
    for (const model of ["gemini-3.8-flash-tts", "gemini-4.0-flash-lite-tts"]) {
      expect(body(model).contents[0]?.parts).toEqual([{ text: "Zorp blip.", speech_metadata: { style } }]);
      expect(body(model).generationConfig.speechConfig.voiceConfig).toEqual({ voice: "Glorp" });
    }
  });

  it("leads the text with the style for earlier models and names a prebuilt voice", () => {
    for (const model of ["gemini-2.5-flash-preview-tts", "gemini-3.1-flash-tts-preview"]) {
      expect(body(model).contents[0]?.parts).toEqual([{ text: `${style}: Zorp blip.` }]);
      expect(body(model).generationConfig.speechConfig.voiceConfig).toEqual({ prebuiltVoiceConfig: { voiceName: "Glorp" } });
    }
  });
});
