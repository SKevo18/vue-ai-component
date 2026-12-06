import type { AiModel, ImageRequest, MediaContent, SpeechRequest } from "../backend/types";
/** a model of an OpenRouter model list, as `/models`, `/images/models` and `/audio/speech/models` answer it */
export interface OpenRouterModel {
    id: string;
    name?: string;
    architecture?: {
        input_modalities?: string[];
        output_modalities?: string[];
    };
    supported_parameters?: string[];
    output_modalities?: {
        type?: string;
        supported_parameters?: Record<string, {
            type?: string;
            values?: string[];
        } | undefined>;
    }[];
}
/** the chat models of `/models` that write text and call tools */
export declare function openrouterChatModels(list: OpenRouterModel[]): AiModel[];
/** the models of `/images/models` that take a text prompt */
export declare function openrouterImageModels(list: OpenRouterModel[]): AiModel[];
/** what a speech model accepts, from its speech output modality */
export interface SpeechOptions {
    voices: string[];
    formats: string[];
    instructions: boolean;
}
export declare function openrouterSpeechOptions(model: OpenRouterModel | undefined): SpeechOptions;
/** the models of `/audio/speech/models` with their published voices */
export declare function openrouterSpeechModels(list: OpenRouterModel[]): AiModel[];
/** the voice as the list spells it when it names the same one in another case, else as given */
export declare function knownVoice(voices: readonly string[], voice: string | undefined): string;
/** the body of `/audio/speech`. Instructions go only to models that take them. */
export declare function openrouterSpeechBody(request: SpeechRequest, options: SpeechOptions): Record<string, unknown>;
/**
 * the type of a speech answer. PCM gets the sample rate the harness needs to wrap it as WAV, from the Content-Type when
 * it names one, else 44.1 kHz for HeyGen and 24 kHz for the others.
 */
export declare function openrouterAudioType(format: unknown, contentType: string | null, model: string): string;
export declare function openrouterImageBody(request: ImageRequest): Record<string, unknown>;
/** the first image of an `/images` answer */
export declare function openrouterImage(answer: {
    data?: {
        b64_json?: string;
        media_type?: string;
    }[];
}): MediaContent;
