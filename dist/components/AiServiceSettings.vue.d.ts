import { type ServiceSettings, type ServiceUse } from "../backend/services";
import type { AiModel } from "../backend/types";
import type { Translate } from "../i18n";
type __VLS_Props = {
    t: Translate;
    /** unique per page, for the ids of the inputs */
    id: string;
    /** the uses the service has, default all */
    uses?: readonly ServiceUse[];
    /** offers the site's model allowlist */
    allowlist?: boolean;
    docsUrl?: string;
    /** server messages by settings path, for example `chat.body` */
    errors?: Record<string, string>;
    /** suggestions for the model inputs */
    loadModels?: (use: ServiceUse) => Promise<AiModel[]>;
};
type __VLS_ModelProps = {
    modelValue: ServiceSettings;
};
type __VLS_PublicProps = __VLS_Props & __VLS_ModelProps;
declare const __VLS_export: import("vue").DefineComponent<__VLS_PublicProps, {}, {}, {}, {}, import("vue").ComponentOptionsMixin, import("vue").ComponentOptionsMixin, {
    "update:modelValue": (value: ServiceSettings) => any;
    valid: (valid: boolean) => any;
}, string, import("vue").PublicProps, Readonly<__VLS_PublicProps> & Readonly<{
    "onUpdate:modelValue"?: ((value: ServiceSettings) => any) | undefined;
    onValid?: ((valid: boolean) => any) | undefined;
}>, {
    docsUrl: string;
    loadModels: (use: ServiceUse) => Promise<AiModel[]>;
    errors: Record<string, string>;
    uses: readonly ServiceUse[];
    allowlist: boolean;
}, {}, {}, {}, string, import("vue").ComponentProvideOptions, false, {}, any>;
declare const _default: typeof __VLS_export;
export default _default;
