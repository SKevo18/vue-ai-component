import type { KeyStatus } from "../backend/services";
import type { Translate } from "../i18n";
/** one key of a list, the secret masked */
export interface KeyRow {
    id: string;
    label: string;
    hint: string;
    enabled: boolean;
    status: KeyStatus;
    /** the environment variable of a read-only server key */
    env?: string;
    /** added here and not saved yet */
    pending?: boolean;
}
type __VLS_Props = {
    keys: KeyRow[];
    t: Translate;
    locale: string;
    busy?: boolean;
    /** a message by key id */
    errors?: Record<string, string>;
    /** adds a key. A rejection shows its message and keeps the form filled. */
    add?: (secret: string, label: string) => Promise<void> | void;
    /** clears a key's limit for `model`, or all its limits without one. A rejection shows its message at the key. */
    clear?: (id: string, model?: string) => Promise<void>;
};
declare const __VLS_export: import("vue").DefineComponent<__VLS_Props, {}, {}, {}, {}, import("vue").ComponentOptionsMixin, import("vue").ComponentOptionsMixin, {
    toggle: (id: string, enabled: boolean) => any;
    remove: (id: string) => any;
}, string, import("vue").PublicProps, Readonly<__VLS_Props> & Readonly<{
    onToggle?: ((id: string, enabled: boolean) => any) | undefined;
    onRemove?: ((id: string) => any) | undefined;
}>, {}, {}, {}, {}, string, import("vue").ComponentProvideOptions, false, {}, any>;
declare const _default: typeof __VLS_export;
export default _default;
