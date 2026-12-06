import type { AiModel, ImageRequest, MediaContent, SpeechRequest } from "../backend/types";
import { AiError } from "../core/types";
import { aspectRatio } from "./media";

/** a model of an OpenRouter model list, as `/models`, `/images/models` and `/audio/speech/models` answer it */
export interface OpenRouterModel {
  id: string;
  name?: string;
  architecture?: { input_modalities?: string[]; output_modalities?: string[] };
  supported_parameters?: string[];
  output_modalities?: { type?: string; supported_parameters?: Record<string, { type?: string; values?: string[] } | undefined> }[];
}

/** the chat models of `/models` that write text and call tools */
export function openrouterChatModels(list: OpenRouterModel[]): AiModel[] {
  return list.filter((m) => m.architecture?.output_modalities?.includes("text") && m.supported_parameters?.includes("tools")).map((m) => ({ id: m.id, name: m.name }));
}

/** the models of `/images/models` that take a text prompt */
export function openrouterImageModels(list: OpenRouterModel[]): AiModel[] {
  return list.filter((m) => m.architecture?.input_modalities?.includes("text") ?? true).map((m) => ({ id: m.id, name: m.name }));
}

/** what a speech model accepts, from its speech output modality */
export interface SpeechOptions {
  voices: string[];
  formats: string[];
  instructions: boolean;
}

export function openrouterSpeechOptions(model: OpenRouterModel | undefined): SpeechOptions {
  const params = model?.output_modalities?.find((o) => o.type === "speech")?.supported_parameters ?? {};
  return { voices: params.voice?.values ?? [], formats: params.response_format?.values ?? [], instructions: !!params.instructions };
}

/** the models of `/audio/speech/models` with their published voices */
export function openrouterSpeechModels(list: OpenRouterModel[]): AiModel[] {
  return list.map((m) => ({ id: m.id, name: m.name, voices: openrouterSpeechOptions(m).voices }));
}

/** mp3 when the model has it, else wav, else pcm, which a model missing from the catalog gets too. A requested format wins when the model has it. */
function speechFormat(options: SpeechOptions, wanted: SpeechRequest["format"]): "mp3" | "wav" | "pcm" {
  if (!options.formats.length) return "pcm";
  if (wanted && options.formats.includes(wanted)) return wanted;
  if (options.formats.includes("mp3")) return "mp3";
  return options.formats.includes("wav") ? "wav" : "pcm";
}

/** the voice as the list spells it when it names the same one in another case, else as given */
export function knownVoice(voices: readonly string[], voice: string | undefined): string {
  if (!voice) return "";
  return voices.find((v) => v === voice) ?? voices.find((v) => v.toLowerCase() === voice.toLowerCase()) ?? voice;
}

/** the body of `/audio/speech`. Instructions go only to models that take them. */
export function openrouterSpeechBody(request: SpeechRequest, options: SpeechOptions): Record<string, unknown> {
  const voice = knownVoice(options.voices, request.voice) || options.voices[0];
  const instructions = options.instructions ? request.instructions?.trim() : undefined;
  return { model: request.model, input: request.text, ...(voice && { voice }), response_format: speechFormat(options, request.format), ...(instructions && { instructions }) };
}

/**
 * the type of a speech answer. PCM gets the sample rate the harness needs to wrap it as WAV, from the Content-Type when
 * it names one, else 44.1 kHz for HeyGen and 24 kHz for the others.
 */
export function openrouterAudioType(format: unknown, contentType: string | null, model: string): string {
  if (format === "mp3") return "audio/mpeg";
  if (format === "wav") return "audio/wav";
  const named = contentType && /rate=\d+/.test(contentType) ? contentType : "";
  return named || `audio/pcm;rate=${model.startsWith("heygen/") ? 44100 : 24000}`;
}

export function openrouterImageBody(request: ImageRequest): Record<string, unknown> {
  const ratio = aspectRatio(request.size);
  const { model, prompt, quality, background } = request;
  return { model, prompt, n: 1, ...(ratio && { aspect_ratio: ratio }), ...(quality && { quality }), ...(background && { background }) };
}

/** the first image of an `/images` answer */
export function openrouterImage(answer: { data?: { b64_json?: string; media_type?: string }[] }): MediaContent {
  const first = answer.data?.[0];
  if (!first?.b64_json) throw new AiError("server", "The image service returned no image.");
  return { data: first.b64_json, mimeType: first.media_type ?? "image/png" };
}
