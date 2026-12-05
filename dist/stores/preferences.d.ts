export interface AiPreferences {
    connection: string | null;
    models: Record<string, string>;
    autoApproveWrites: boolean;
    autoApproveExternal: boolean;
    conversation: string | null;
    /** the image connection. Null picks the first connected one that lists image models, `"none"` turns images off. */
    imageConnection: string | null;
    /** the image model by connection id */
    imageModels: Record<string, string>;
    /** the speech connection, chosen like imageConnection */
    speechConnection: string | null;
    speechModels: Record<string, string>;
    /** the speech voice by connection id */
    speechVoices: Record<string, string>;
}
export declare const DEFAULT_PREFERENCES: AiPreferences;
export interface PreferencesStore {
    load(): Promise<Partial<AiPreferences>>;
    save(preferences: AiPreferences): Promise<void>;
}
/** one JSON value under `<prefix>preferences` */
export declare function createLocalPreferencesStore(options?: {
    prefix?: string;
    storage?: Storage;
}): PreferencesStore;
