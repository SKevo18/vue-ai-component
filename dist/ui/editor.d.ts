/** DOM helpers of the composer's editable field, where references are atomic tokens among plain text. */
export declare function isToken(node: Node | null | undefined): node is HTMLElement;
export declare function tokens(root: HTMLElement): HTMLElement[];
export declare function pendingTokens(root: HTMLElement): HTMLElement[];
/** The draft of the field. Text stays as typed and each reference becomes its URI. Files still being added add nothing. */
export declare function serialize(root: Node): string;
/** Replaces the field's content with `parts`, text and tokens in order. */
export declare function fill(root: HTMLElement, parts: (string | HTMLElement)[]): void;
/** The selection when it lies in `root`. */
export declare function rangeIn(root: HTMLElement): Range | null;
/** A caret at the end of the field, before a closing line break. */
export declare function endRange(root: HTMLElement): Range;
export declare function select(range: Range): void;
export declare function caretAfter(node: Node): Range;
/** The node next to a collapsed caret, skipping empty text, or null when text is there. */
export declare function besideCaret(range: Range, backwards: boolean): Node | null;
/** The character next to the caret: "" at an edge of the field, "\n" at a line break, "\ufffc" at a token. */
export declare function charBeside(range: Range, backwards: boolean): string;
/** The text typed right before the caret. A token before it shows as "\ufffc", so a word after it starts no mention. */
export declare function textBefore(range: Range): string;
/** The range of the `count` characters right before the caret, within the text run. */
export declare function rangeBack(range: Range, count: number): Range;
/** Puts `nodes` in place of `range`. With `caret`, the caret follows them. */
export declare function insertNodes(range: Range, nodes: Node[], caret: boolean): void;
/** Types `text` over `range`, undoable where the browser supports it, and leaves the caret after it. */
export declare function insertText(range: Range, text: string): void;
/** Deletes `range` the way the user would, so the browser can undo it. */
export declare function deleteRange(range: Range): void;
/** Removes a token the app or a send took away, with the space typed after it. */
export declare function dropToken(el: HTMLElement): void;
/** Puts token `next` in place of token `el`. A caret right after `el` ends up after `next`, where the DOM would put it before. */
export declare function replaceToken(el: HTMLElement, next: HTMLElement): void;
/** The caret at a viewport point, for drops. */
export declare function rangeAtPoint(root: HTMLElement, x: number, y: number): Range | null;
