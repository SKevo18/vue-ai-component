import { AiError } from "../core/types";
import { type KeyServiceId, type KeyStatus, type LoginServiceId, type ServiceId, type ServiceSettings, type ServiceUse } from "./services";
import type { AiBackend, AiConnection, AiModel, MediaBackend } from "./types";
/** a login service's entry of `GET status` */
export interface ServerLoginStatus {
    kind: "login";
    /** the site toggle is on and the host allows the user */
    enabled: boolean;
    connected: boolean;
    email?: string;
    account_id?: string;
    expires_at?: string;
    /** false when the credential was sealed with another browser's key */
    key_match?: boolean;
}
/** a key service's entry of `GET status`, listed while the site has an enabled key for it */
export interface ServerSiteStatus {
    kind: "site";
    /** the host lets the user use the site keys */
    enabled: boolean;
    /** enabled and at least one key is not invalid */
    connected: boolean;
    /** the site's default models and voice */
    uses?: {
        chat?: string;
        image?: string;
        speech?: string;
        voice?: string;
    };
    /** the uses whose model lists hold only the admin's allowlist */
    restricted?: Partial<Record<ServiceUse, boolean>>;
}
export type ServerServiceStatus = ServerLoginStatus | ServerSiteStatus;
type Overrides = Partial<Omit<AiConnection, "id" | "kind" | "connected" | "enabled">> & {
    /** shown in the paste step of a sign-in */
    hint?: string;
};
/** a service id, or one with overrides of its default name, links and texts */
export type ServerService = ServiceId | ({
    id: ServiceId;
} & Overrides);
export interface ServerBackendOptions {
    /** where the aiserver handler is mounted, for example `/api/ai` */
    baseUrl: string;
    fetch?: typeof fetch;
    /** extra headers of every request, for example a browser key the server seals credentials with */
    headers?: HeadersInit | (() => HeadersInit);
    /** the listed kinds, default both. `site` lists the site key pools as `site:<service>`. */
    kinds?: ("login" | "site")[];
    /** the listed services in this order, default every service the server lists with sign-ins first */
    services?: ServerService[];
    /** user-facing text for an error code, default the server's message */
    message?: (code: string, fallback: string) => string;
    /** adjusts each listed connection, for example with a note when `key_match` is false */
    connection?: (connection: AiConnection, status: ServerServiceStatus) => AiConnection;
}
/** a server error with the field paths of a 422 validation answer */
export declare class ServerFieldsError extends AiError {
    /** messages by field path, for example `services.google-studio.keys.0.secret` */
    fields: Record<string, string>;
    constructor(message: string, status: number, code: string, fields: Record<string, string>);
}
interface ClientOptions {
    baseUrl: string;
    fetch?: typeof fetch;
    headers?: HeadersInit | (() => HeadersInit);
    message?: (code: string, fallback: string) => string;
}
/** the server backend, which always has the sign-in methods */
export type ServerBackend = AiBackend & MediaBackend & Required<Pick<AiBackend, "startLogin" | "completeLogin" | "logout">>;
/**
 * The backend of a server running the aiserver handler, with subscription sign-ins and the site's key pools behind the
 * server's proxy. Merge it with createBrowserKeys to offer the user's own keys next to them.
 */
export declare function createServerBackend(options: ServerBackendOptions): ServerBackend;
/** one key of the site document, the secret masked */
export interface SiteKey {
    id: string;
    label: string;
    hint: string;
    enabled: boolean;
    /** env keys come from the server's environment and take only `enabled` */
    source: "admin" | "env";
    status: KeyStatus;
}
export interface SiteService {
    keys: SiteKey[];
    settings: ServiceSettings;
}
/** the site document as `GET admin/site` answers it */
export interface SiteAdmin {
    /** the sign-in toggles of the login services the server offers */
    logins: Partial<Record<LoginServiceId, boolean>>;
    services: Record<KeyServiceId, SiteService>;
    /** the environment variable of each key service's env keys */
    env: Partial<Record<KeyServiceId, string>>;
}
/** a key to save. Without `id` it is new and needs `secret`. An existing key keeps its secret unless one is given. */
export interface SiteKeyInput {
    id?: string;
    label: string;
    enabled: boolean;
    secret?: string;
}
export interface SiteAdminInput {
    logins: Partial<Record<LoginServiceId, boolean>>;
    services: Partial<Record<KeyServiceId, {
        keys: SiteKeyInput[];
        settings: ServiceSettings;
    }>>;
}
export interface SiteAdminClient {
    load(): Promise<SiteAdmin>;
    /** a 422 answer throws ServerFieldsError with the field paths */
    save(input: SiteAdminInput): Promise<SiteAdmin>;
    /** verifies every enabled key of the service by listing models */
    check(service: KeyServiceId): Promise<SiteAdmin>;
    /** removes a site key's limit for `model`, or all its limits. An invalid key stays invalid. */
    clearLimits(service: KeyServiceId, keyId: string, model?: string): Promise<SiteAdmin>;
    /** the vendor's models through a usable site key, ignoring the allowlist */
    models(service: KeyServiceId, use: ServiceUse, signal?: AbortSignal): Promise<AiModel[]>;
}
export type SiteAdminOptions = ClientOptions;
/** the site administration routes of the aiserver handler */
export declare function createSiteAdmin(options: SiteAdminOptions): SiteAdminClient;
export {};
