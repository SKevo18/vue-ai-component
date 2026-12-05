import { type ComputedRef } from "vue";
import type { AiBackend, AiConnection, AiModel, MediaContent } from "../backend/types";
import type { HarnessTool } from "../core/tools";
import type { Translate } from "../i18n";
import type { AiPreferences } from "../stores/preferences";
import type { AiState, GenerateImageOptions, MediaChoice, SynthesizeSpeechOptions } from "./types";
export declare const IMAGE_TOOL = "generate_image";
interface Dependencies {
    t: Translate;
    init(): Promise<void>;
    setPreferences(patch: Partial<AiPreferences>): Promise<void>;
}
/** the connection and model of one media kind, chosen in the settings and kept in the preferences */
export interface MediaSelection {
    connection: ComputedRef<AiConnection | null>;
    model: ComputedRef<string>;
    /** the chosen model's entry of its list, when listed */
    entry: ComputedRef<AiModel | undefined>;
    load(id: string, refresh?: boolean): Promise<void>;
    select(choice: MediaChoice | null): Promise<void>;
    target(): Promise<{
        connection: AiConnection;
        model: string;
    }>;
}
export interface Media {
    images: MediaSelection;
    speech: MediaSelection;
    /** the voices of the chosen speech model, the default first */
    voices: ComputedRef<string[]>;
    voice: ComputedRef<string>;
    selectVoice(voice: string): Promise<void>;
    generateImage(prompt: string, options?: GenerateImageOptions): Promise<{
        content: MediaContent;
        model: string;
    }>;
    synthesizeSpeech(text: string, options?: SynthesizeSpeechOptions): Promise<{
        content: MediaContent;
        model: string;
        voice: string;
    }>;
}
export declare function createMedia(state: AiState, backend: AiBackend, deps: Dependencies): Media;
/** the built-in image tool, offered while an image model is chosen */
export declare function imageTool(generate: Media["generateImage"]): HarnessTool;
export {};
