import { type KeyServiceId } from "./services";
import { type AiBackend, type KeyPools, type MediaBackend } from "./types";
export interface BrowserKeysOptions {
    /** default `ai:`. The pools live under `<prefix>services`. */
    prefix?: string;
    storage?: Storage;
    /** the offered key services in this order, default all of them */
    services?: KeyServiceId[];
    fetch?: typeof fetch;
    /** the app's address, sent to OpenRouter as HTTP-Referer for attribution. Default the page's origin. */
    appUrl?: string;
    /** the app's name, sent to OpenRouter as X-OpenRouter-Title for attribution */
    appName?: string;
}
export type BrowserKeys = AiBackend & MediaBackend & KeyPools & Required<Pick<AiBackend, "clearBrowserKeys">>;
/**
 * The user's own API keys in browser storage, several per key service. Requests balance over the usable keys of a
 * service and skip failing keys, recording why they failed.
 */
export declare function createBrowserKeys(options?: BrowserKeysOptions): BrowserKeys;
/** each id goes to the first backend that lists it. A backend that fails to list is skipped unless all fail. */
export declare function mergeBackends(...backends: AiBackend[]): AiBackend & MediaBackend;
