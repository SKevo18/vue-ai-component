import type { ResourceRef } from "../core/entries";
/** Plain text, or a resource whose URI stands at that place in the text. */
export type RefPart = string | ResourceRef;
/** Splits `text` into plain text and the resources of `refs` whose URIs stand in it, in text order. */
export declare function splitRefs(text: string, refs: readonly ResourceRef[]): RefPart[];
export declare function hasSize(size: number | undefined): size is number;
export declare function sizeLabel(size: number): string;
/** The atomic token of a reference in the composer. It carries the whole ResourceRef, so undo can attach it again. */
export declare function refElement(ref: ResourceRef): HTMLSpanElement;
/** The token of a file that is still being added. It stands in the text and adds nothing to the draft. */
export declare function pendingElement(name: string, title: string): HTMLSpanElement;
/** The ResourceRef a composer token was made from. */
export declare function refOf(el: HTMLElement): ResourceRef | null;
