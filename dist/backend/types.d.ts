import type { Dialect, ImageContent } from "../core/types";
import type { KeyServiceId, KeyStatus, ServiceSettings, ServiceUse } from "./services";
export type ConnectionKind = "key" | "subscription" | "site";
export interface AiConnection {
    id: string;
    kind: ConnectionKind;
    dialect: Dialect;
    name: string;
    connected: boolean;
    account?: string;
    /** false prevents selection; connected settings cards stay visible so credentials can be removed */
    enabled: boolean;
    login?: "device" | "paste";
    keysUrl?: string;
    docsUrl?: string;
    usageUrl?: string;
    note?: string;
    description?: string;
    warning?: string;
    wire?: {
        toolNamespace?: string;
        reasoning?: boolean;
    };
    /** the uses whose model lists hold only the models an admin allows, so other ids are refused. Only site connections set it. */
    restricted?: Partial<Record<ServiceUse, boolean>>;
}
export interface AiModel {
    id: string;
    name?: string;
    /** the voices of a speech model, the default first */
    voices?: string[];
}
export type ImageQuality = "low" | "medium" | "high" | "auto";
export type ImageBackground = "transparent" | "opaque" | "auto";
export interface ImageRequest {
    model: string;
    prompt: string;
    /** width and height in pixels, for example `1536x1024` */
    size: string;
    quality?: ImageQuality;
    background?: ImageBackground;
}
export interface SpeechRequest {
    model: string;
    text: string;
    voice?: string;
    /** how to read the text, for example "calm and friendly". Models without style control ignore it. */
    instructions?: string;
    format?: "mp3" | "wav";
}
/** base64 media with its type, for example a PNG image or an MP3 or WAV recording */
export type MediaContent = ImageContent;
export type LoginStart = 
/** device code flow: the user opens `url` and enters `code`; the UI polls completeLogin every `interval` seconds */
{
    kind: "device";
    url: string;
    code: string;
    interval: number;
    expiresIn?: number;
} | {
    kind: "paste";
    url: string;
    hint?: string;
    expiresIn?: number;
};
export type LoginResult = "pending" | "connected";
export interface ChatTransportRequest {
    dialect: Dialect;
    model: string;
    body: Record<string, unknown>;
}
export type ChatTransport = (request: ChatTransportRequest, signal?: AbortSignal) => Promise<Response>;
/** one key of a browser pool, the secret masked */
export interface BrowserKey {
    id: string;
    label: string;
    /** the first 3 and last 4 characters of the secret */
    hint: string;
    enabled: boolean;
    status: KeyStatus;
}
export interface BrowserPool {
    keys: BrowserKey[];
    settings: ServiceSettings;
}
export interface AiBackend {
    connections(): Promise<AiConnection[]>;
    startLogin?(id: string): Promise<LoginStart>;
    completeLogin?(id: string, pasted?: string): Promise<LoginResult>;
    logout?(id: string): Promise<void>;
    /** the user's own key pools by key service */
    pools?(): Promise<Partial<Record<KeyServiceId, BrowserPool>>>;
    /** verifies the key by listing models and stores it, also when the vendor answers with a limit */
    addKey?(service: KeyServiceId, secret: string, label?: string): Promise<BrowserKey>;
    updateKey?(service: KeyServiceId, id: string, patch: {
        label?: string;
        enabled?: boolean;
    }): Promise<void>;
    removeKey?(service: KeyServiceId, id: string): Promise<void>;
    saveSettings?(service: KeyServiceId, settings: ServiceSettings): Promise<void>;
    /** lists models with every enabled key of the service and records their health */
    checkKeys?(service: KeyServiceId): Promise<BrowserPool>;
    /** removes a key's limit for `model`, or all its model limits and a limit of the whole key. An invalid key stays invalid. */
    clearLimits?(service: KeyServiceId, keyId: string, model?: string): Promise<void>;
    /** removes only browser-stored API keys, never site keys or subscription credentials */
    clearBrowserKeys?(): Promise<void>;
    models(id: string, signal?: AbortSignal): Promise<AiModel[]>;
    transport(id: string): ChatTransport;
    /** the image models of a connection, empty when it cannot make images */
    imageModels?(id: string, signal?: AbortSignal): Promise<AiModel[]>;
    generateImage?(id: string, request: ImageRequest, signal?: AbortSignal): Promise<MediaContent>;
    /** the speech models of a connection with their voices, empty when it cannot speak */
    speechModels?(id: string, signal?: AbortSignal): Promise<AiModel[]>;
    synthesizeSpeech?(id: string, request: SpeechRequest, signal?: AbortSignal): Promise<MediaContent>;
}
/** the media methods of a backend that always has them, such as the server, browser-key and merged backends */
export type MediaBackend = Required<Pick<AiBackend, "imageModels" | "generateImage" | "speechModels" | "synthesizeSpeech">>;
/** the methods of a backend with the user's own key pools, such as createBrowserKeys or a merge with it */
export type KeyPools = Required<Pick<AiBackend, "pools" | "addKey" | "updateKey" | "removeKey" | "saveSettings" | "checkKeys" | "clearLimits">>;
export declare function hasKeyPools(backend: AiBackend): backend is AiBackend & KeyPools;
