import type { AiModel, ImageRequest, MediaContent, SpeechRequest } from "../backend/types";
import { base64, fromBase64 } from "../core/attachments";
import { AiError } from "../core/types";

export type ImageShape = "square" | "landscape" | "portrait";

/** the pixel size of each shape, sizes every image model accepts */
export const IMAGE_SIZES: Record<ImageShape, string> = { square: "1024x1024", landscape: "1536x1024", portrait: "1024x1536" };

const ASPECT_RATIOS = ["1:1", "16:9", "9:16", "3:2", "2:3"];

/** the Gemini aspect ratio nearest to a `WxH` size, undefined for `auto` or a malformed size */
export function aspectRatio(size: string): string | undefined {
  const match = /^(\d+)x(\d+)$/.exec(size);
  const target = match ? Math.log(Number(match[1]) / Number(match[2])) : Number.NaN;
  if (!Number.isFinite(target)) return undefined;
  let best: string | undefined;
  let distance = Number.POSITIVE_INFINITY;
  for (const ratio of ASPECT_RATIOS) {
    const [w, h] = ratio.split(":").map(Number) as [number, number];
    const d = Math.abs(Math.log(w / h) - target);
    if (d < distance) [best, distance] = [ratio, d];
  }
  return best;
}

/** the generateContent models of a kind, told apart by their ids. "" marks models the package has no use for. */
export function geminiKind(id: string): "chat" | "image" | "speech" | "" {
  if (/tts/.test(id)) return "speech";
  if (/image|nano-banana/.test(id)) return "image";
  if (!id.startsWith("gemini-") || /transcribe|robotics|computer-use|embedding|native-audio|-live|aqa/.test(id)) return "";
  return "chat";
}

/** stable Flash models first and previews and aliases last */
function geminiRank(id: string): number {
  if (/^gemini-\d+(\.\d+)*-flash$/.test(id)) return 0;
  return /preview|latest|exp/.test(id) ? 2 : 1;
}

/** orders a kind's models by rank, then by id with the newest version first */
export function geminiOrder(a: { id: string }, b: { id: string }): number {
  return geminiRank(a.id) - geminiRank(b.id) || b.id.localeCompare(a.id, "en", { numeric: true });
}

export function openaiImageBody(request: ImageRequest): Record<string, unknown> {
  const { model, prompt, size, quality, background } = request;
  return { model, prompt, size, n: 1, ...(quality && { quality }), ...(background && { background }) };
}

/** the first image of an Images API answer, `{data: [{b64_json}], output_format}` */
export function openaiImage(answer: { data?: { b64_json?: string }[]; output_format?: string }): MediaContent {
  const data = answer.data?.[0]?.b64_json;
  if (!data) throw new AiError("server", "The image service returned no image.");
  return { data, mimeType: `image/${answer.output_format ?? "png"}` };
}

export function geminiImageBody(request: ImageRequest): Record<string, unknown> {
  const ratio = aspectRatio(request.size);
  return {
    contents: [{ role: "user", parts: [{ text: request.prompt }] }],
    generationConfig: { responseModalities: ["IMAGE"], ...(ratio && { imageConfig: { aspectRatio: ratio } }) },
  };
}

export interface GeminiAnswer {
  candidates?: { content?: { parts?: { text?: string; inlineData?: { mimeType?: string; data?: string } }[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
}

/** the first inline data part of a generateContent answer, or an error with the text the model wrote instead */
export function geminiInline(answer: GeminiAnswer, what: "image" | "audio"): MediaContent {
  const candidate = answer.candidates?.[0];
  const parts = candidate?.content?.parts ?? [];
  const inline = parts.find((p) => p.inlineData?.data)?.inlineData;
  if (inline?.data) return { data: inline.data, mimeType: inline.mimeType ?? (what === "image" ? "image/png" : "audio/L16;codec=pcm;rate=24000") };
  const said = parts.map((p) => p.text ?? "").join("").trim();
  const reason = answer.promptFeedback?.blockReason ?? candidate?.finishReason;
  throw new AiError("bad_request", said || `The model returned no ${what}${reason ? ` (${reason})` : ""}.`);
}

export const OPENAI_VOICES = ["marin", "alloy", "ash", "ballad", "cedar", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse"];
/** tts-1 and tts-1-hd know only the older voices */
const OPENAI_TTS1_VOICES = ["alloy", "ash", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer"];

export const GEMINI_VOICES = [
  "Kore", "Zephyr", "Puck", "Charon", "Fenrir", "Leda", "Orus", "Aoede", "Callirrhoe", "Autonoe", "Enceladus", "Iapetus", "Umbriel", "Algieba", "Despina",
  "Erinome", "Algenib", "Rasalgethi", "Laomedeia", "Achernar", "Alnilam", "Schedar", "Gacrux", "Pulcherrima", "Achird", "Zubenelgenubi", "Vindemiatrix",
  "Sadachbia", "Sadaltager", "Sulafat",
];

const isTts1 = (model: string) => /^tts-1/.test(model);

/** the tts models of an OpenAI model list, gpt-4o-mini-tts first, then tts-1-hd and tts-1, newest first within each */
export function openaiSpeechModels(list: { id: string; created?: number }[]): AiModel[] {
  const rank = (id: string) => (!isTts1(id) ? 0 : /^tts-1-hd/.test(id) ? 1 : 2);
  return list
    .filter((m) => /tts/.test(m.id))
    .toSorted((a, b) => rank(a.id) - rank(b.id) || (b.created ?? 0) - (a.created ?? 0))
    .map((m) => ({ id: m.id, voices: isTts1(m.id) ? OPENAI_TTS1_VOICES : OPENAI_VOICES }));
}

export function openaiSpeechBody(request: SpeechRequest): Record<string, unknown> {
  const { model, text, instructions } = request;
  const voices = isTts1(model) ? OPENAI_TTS1_VOICES : OPENAI_VOICES;
  return { model, input: text, voice: request.voice || voices[0], response_format: request.format ?? "mp3", ...(instructions && !isTts1(model) && { instructions }) };
}

export const audioType = (format: SpeechRequest["format"]) => (format === "wav" ? "audio/wav" : "audio/mpeg");

/**
 * Gemini 3.8 and later TTS models read the text verbatim, take the style as `speech_metadata` beside it and the voice
 * as `voiceConfig.voice`, a prebuilt name or a voice library id
 */
export function geminiVerbatim(model: string): boolean {
  const version = /gemini-(\d+)\.(\d+)/.exec(model);
  if (!version) return false;
  const [major, minor] = [Number(version[1]), Number(version[2])];
  return major > 3 || (major === 3 && minor >= 8);
}

/** Earlier Gemini TTS models read no separate style, so the instructions lead the text as a line the model does not read aloud */
export function geminiSpeechBody(request: SpeechRequest): Record<string, unknown> {
  const style = request.instructions?.trim().replace(/[\s:]+$/, "");
  const verbatim = geminiVerbatim(request.model);
  const voice = request.voice || GEMINI_VOICES[0];
  const part = !style ? { text: request.text } : verbatim ? { text: request.text, speech_metadata: { style } } : { text: `${style}: ${request.text}` };
  return {
    contents: [{ role: "user", parts: [part] }],
    generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: verbatim ? { voice } : { prebuiltVoiceConfig: { voiceName: voice } } } },
  };
}

/** a WAV file of 16-bit little-endian PCM */
export function pcmToWav(pcm: Uint8Array, rate = 24000, channels = 1): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(44 + pcm.length);
  const view = new DataView(out.buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) out[offset + i] = text.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + pcm.length, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, pcm.length, true);
  out.set(pcm, 44);
  return out;
}

/** raw PCM (`audio/L16;rate=24000` or `audio/pcm`) becomes WAV, other audio stays as it is */
export async function playableAudio(audio: MediaContent): Promise<MediaContent> {
  const type = audio.mimeType.toLowerCase();
  if (!type.startsWith("audio/l16") && !type.startsWith("audio/pcm")) return audio;
  const rate = Number(/rate=(\d+)/.exec(type)?.[1] ?? 24000);
  const channels = Number(/channels=(\d+)/.exec(type)?.[1] ?? 1);
  const pcm = new Uint8Array(await fromBase64(audio.data, audio.mimeType).arrayBuffer());
  return { data: await base64(new Blob([pcmToWav(pcm, rate, channels)])), mimeType: "audio/wav" };
}
