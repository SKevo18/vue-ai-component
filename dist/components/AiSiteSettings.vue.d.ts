import { type Ai } from "../ai";
import { type SiteAdmin, type SiteAdminClient } from "../backend/server";
type __VLS_Props = {
    /** the client of the site routes, from createSiteAdmin */
    admin: SiteAdminClient;
    /** gives the texts and refreshes its connections after a save */
    ai?: Ai;
    /** the language without `ai`, default English */
    locale?: string;
};
declare const __VLS_export: import("vue").DefineComponent<__VLS_Props, {}, {}, {}, {}, import("vue").ComponentOptionsMixin, import("vue").ComponentOptionsMixin, {
    saved: (site: SiteAdmin) => any;
}, string, import("vue").PublicProps, Readonly<__VLS_Props> & Readonly<{
    onSaved?: ((site: SiteAdmin) => any) | undefined;
}>, {}, {}, {}, {}, string, import("vue").ComponentProvideOptions, false, {}, any>;
declare const _default: typeof __VLS_export;
export default _default;
