import { type ComputedRef } from "vue";
import type { AiBackend, AiConnection } from "../backend/types";
import type { Translate } from "../i18n";
import type { AiPreferences } from "../stores/preferences";
import type { AiState } from "./types";
/** the usable connections, sign-ins first, then own keys, then the site's. The order within a kind stays. */
export declare function usableConnections(connections: AiConnection[]): AiConnection[];
export interface Target {
    connection: AiConnection;
    model: string;
}
export interface Connections {
    connection: ComputedRef<AiConnection | null>;
    model: ComputedRef<string>;
    refreshConnections(): Promise<void>;
    loadModels(id: string, refresh?: boolean): Promise<void>;
    select(id: string, model?: string): Promise<void>;
    /** the chosen connection and model, or a usable connection and model the caller names. A model alone applies to the chosen connection. */
    target(over?: {
        connection?: string;
        model?: string;
    }): Promise<Target>;
}
interface Dependencies {
    t: Translate;
    init(): Promise<void>;
    setPreferences(patch: Partial<AiPreferences>): Promise<void>;
}
export declare function createConnections(state: AiState, backend: AiBackend, { t, init, setPreferences }: Dependencies): Connections;
export {};
