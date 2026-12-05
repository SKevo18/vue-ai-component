import type { Directive } from "vue";
export type TooltipValue = string | {
    text: string;
    keys?: string;
} | null | undefined;
declare function hide(): void;
declare function show(el: HTMLElement, value: TooltipValue): void;
/** For elements Vue does not render, such as the tokens of the composer. */
export { show as showTooltip, hide as hideTooltip };
export declare const vTooltip: Directive<HTMLElement, TooltipValue>;
