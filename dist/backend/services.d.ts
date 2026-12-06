import type { Dialect } from "../core/types";
export type KeyServiceId = "openai-platform" | "anthropic-claude-platform" | "google-studio" | "openrouter";
export type LoginServiceId = "openai-oauth" | "openai-codex" | "anthropic-claude-code" | "google-antigravity";
export type ServiceId = KeyServiceId | LoginServiceId;
export interface ServiceInfo {
    id: ServiceId;
    /** key services take API keys, login services are the subscription sign-ins */
    kind: "key" | "login";
    name: string;
    dialect: Dialect;
    keysUrl?: string;
    docsUrl?: string;
    usageUrl?: string;
}
export declare const SERVICES: readonly ServiceInfo[];
export declare const KEY_SERVICES: KeyServiceId[];
export declare const LOGIN_SERVICES: LoginServiceId[];
export declare const SERVICE_INFO: Record<ServiceId, ServiceInfo>;
export declare function service(id: string): ServiceInfo | undefined;
export declare function isKeyService(id: string): id is KeyServiceId;
/** the health of one key. An empty state means the key was never used. */
export interface KeyStatus {
    state: "" | "ok" | "invalid" | "limited";
    code?: string;
    reason?: string;
    /** RFC 3339 */
    at?: string;
    /** RFC 3339, the end of a limit of the whole key */
    until?: string;
    /** the limits of single models by model id, `until` and `at` in RFC 3339 */
    models?: Record<string, {
        until: string;
        code?: string;
        reason?: string;
        at: string;
    }>;
}
export type ServiceUse = "chat" | "image" | "speech";
export interface UseSettings {
    /** the default model of the use */
    model?: string;
    /** the models users may pick from site keys. The browser ignores it. */
    models?: string[];
    /** the default voice of speech */
    voice?: string;
    /** deep-merged into every request body of the use. Settings win over the app's request. */
    body?: Record<string, unknown>;
}
export interface ServiceSettings {
    /** replaces the vendor origin, empty for the vendor default */
    base_url?: string;
    chat?: UseSettings;
    image?: UseSettings;
    speech?: UseSettings;
}
export declare const SERVICE_USES: readonly ServiceUse[];
/** a copy of `base` with `patch` merged in. Nested objects merge and any other value replaces. */
export declare function deepMerge(base: Record<string, unknown>, patch: Record<string, unknown> | undefined): Record<string, unknown>;
export declare const MAX_SETTINGS_BYTES: number;
/**
 * the problems of a settings document by field path (`base_url`, `chat.body`, ...), empty when it is valid. The paths
 * match the server's 422 fields under `services.<id>.settings.`.
 */
export declare function settingsErrors(value: unknown): Record<string, string>;
/**
 * whether a request for `model` may use the key now. Disabled and invalid keys are skipped, and so are keys still
 * limited as a whole or for the model. Without a model, as for model lists, model limits do not count.
 */
export declare function usableKey(key: {
    enabled: boolean;
    status: KeyStatus;
}, now: number, model?: string): boolean;
/** when the key is usable for `model` again, or 0 when it is usable now or never will be */
export declare function usableAt(key: {
    enabled: boolean;
    status: KeyStatus;
}, now: number, model?: string): number;
/** what one vendor answer does to the key that made the request */
export type Verdict = {
    kind: "ok";
} | {
    kind: "invalid";
    code?: string;
    reason?: string;
}
/** a 429. With `model` the limit holds for that model only, else for the whole key. */
 | {
    kind: "limited";
    until: number;
    model?: string;
    code?: string;
    reason?: string;
}
/** 5xx or a network error. The state stays and the next key tries. */
 | {
    kind: "next";
}
/** another 4xx. The state stays and the answer goes back unchanged. */
 | {
    kind: "answer";
};
/** the code and message of a vendor error body in the shapes the vendors use */
export declare function vendorError(body: string): {
    code?: string;
    reason?: string;
};
/**
 * applies the key health table to a vendor answer for a request of `model`. A 429 limits the model when the request
 * named one, and the whole key without a model or for OpenAI `insufficient_quota`. The limit ends at Retry-After, else
 * at Google's RetryInfo delay, else after ten minutes. A 402 (no credits for the model) limits the same way for an hour.
 */
export declare function judge(status: number, headers: Headers, body: string, now: number, model?: string): Verdict;
/** the key's status after a verdict on a request for `model`. Ended model limits are dropped. */
export declare function nextStatus(status: KeyStatus, verdict: Verdict, model: string | undefined, now: number): KeyStatus;
/**
 * the key's status with its limit for `model` removed, or without a model with every model limit and a limit of the
 * whole key removed. An invalid key stays invalid.
 */
export declare function clearedStatus(status: KeyStatus, model?: string): KeyStatus;
