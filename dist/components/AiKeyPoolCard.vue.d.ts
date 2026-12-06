import type { Ai } from "../ai";
import type { AiConnection, BrowserPool, KeyPools } from "../backend/types";
type __VLS_Props = {
    connection: AiConnection;
    pool: BrowserPool;
    keys: KeyPools;
    ai: Ai;
};
declare const __VLS_export: import("vue").DefineComponent<__VLS_Props, {}, {}, {}, {}, import("vue").ComponentOptionsMixin, import("vue").ComponentOptionsMixin, {
    changed: () => any;
}, string, import("vue").PublicProps, Readonly<__VLS_Props> & Readonly<{
    onChanged?: (() => any) | undefined;
}>, {}, {}, {}, {}, string, import("vue").ComponentProvideOptions, false, {}, any>;
declare const _default: typeof __VLS_export;
export default _default;
