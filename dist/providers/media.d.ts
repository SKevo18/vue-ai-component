import type { AiModel, ImageRequest, MediaContent, SpeechRequest } from "../backend/types";
export type ImageShape = "square" | "landscape" | "portrait";
/** the pixel size of each shape, sizes every image model accepts */
export declare const IMAGE_SIZES: Record<ImageShape, string>;
/** the Gemini aspect ratio nearest to a `WxH` size, undefined for `auto` or a malformed size */
export declare function aspectRatio(size: string): string | undefined;
/** the generateContent models of a kind, told apart by their ids. "" marks models the package has no use for. */
export declare function geminiKind(id: string): "chat" | "image" | "speech" | "";
/** orders a kind's models by rank, then by id with the newest version first */
export declare function geminiOrder(a: {
    id: string;
}, b: {
    id: string;
}): number;
export declare function openaiImageBody(request: ImageRequest): Record<string, unknown>;
/** the first image of an Images API answer, `{data: [{b64_json}], output_format}` */
export declare function openaiImage(answer: {
    data?: {
        b64_json?: string;
    }[];
    output_format?: string;
}): MediaContent;
export declare function geminiImageBody(request: ImageRequest): Record<string, unknown>;
export interface GeminiAnswer {
    candidates?: {
        content?: {
            parts?: {
                text?: string;
                inlineData?: {
                    mimeType?: string;
                    data?: string;
                };
            }[];
        };
        finishReason?: string;
    }[];
    promptFeedback?: {
        blockReason?: string;
    };
}
/** the first inline data part of a generateContent answer, or an error with the text the model wrote instead */
export declare function geminiInline(answer: GeminiAnswer, what: "image" | "audio"): MediaContent;
export declare const OPENAI_VOICES: string[];
export declare const GEMINI_VOICES: string[];
/** the tts models of an OpenAI model list, gpt-4o-mini-tts first, then tts-1-hd and tts-1, newest first within each */
export declare function openaiSpeechModels(list: {
    id: string;
    created?: number;
}[]): AiModel[];
export declare function openaiSpeechBody(request: SpeechRequest): Record<string, unknown>;
export declare const audioType: (format: SpeechRequest["format"]) => "audio/wav" | "audio/mpeg";
/**
 * Gemini 3.8 and later TTS models read the text verbatim, take the style as `speech_metadata` beside it and the voice
 * as `voiceConfig.voice`, a prebuilt name or a voice library id
 */
export declare function geminiVerbatim(model: string): boolean;
/** Earlier Gemini TTS models read no separate style, so the instructions lead the text as a line the model does not read aloud */
export declare function geminiSpeechBody(request: SpeechRequest): Record<string, unknown>;
/** a WAV file of 16-bit little-endian PCM */
export declare function pcmToWav(pcm: Uint8Array, rate?: number, channels?: number): Uint8Array<ArrayBuffer>;
/** raw PCM (`audio/L16;rate=24000` or `audio/pcm`) becomes WAV, other audio stays as it is */
export declare function playableAudio(audio: MediaContent): Promise<MediaContent>;
