export declare const CHUNK_CHARS = 3000;
/**
 * the text in chunks of at most `max` characters for speech requests. Chunks end at a paragraph where one fits, else
 * at a sentence, else at a word.
 */
export declare function speechChunks(text: string, max?: number): string[];
export interface Narrator {
    /** the id of the message being read, or null */
    readonly playing: string | null;
    /** the first chunk is still being made */
    readonly loading: boolean;
    /** the failure of the last reading, with the end of a rate limit when the answer named one */
    readonly error: {
        id: string;
        message: string;
        retryAt?: number;
    } | null;
    /** starts reading the text as the message `id`, or stops when that message is playing */
    toggle(id: string, text: string): void;
    stop(): void;
}
export type Synthesize = (text: string, signal: AbortSignal) => Promise<Blob>;
export type Play = (audio: Blob, signal: AbortSignal) => Promise<void>;
/** plays a recording in an audio element until it ends or the signal aborts */
export declare function playBlob(audio: Blob, signal: AbortSignal): Promise<void>;
/** reads texts aloud chunk by chunk, making the next chunk while the current one plays */
export declare function createNarrator(synthesize: Synthesize, play?: Play): Narrator;
