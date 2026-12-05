/** DOM helpers of the composer's editable field, where references are atomic tokens among plain text. */

const BLOCKS: Record<string, true> = { DIV: true, P: true, LI: true };

export function isToken(node: Node | null | undefined): node is HTMLElement {
  return node instanceof HTMLElement && node.classList.contains("ai-ref");
}

export function tokens(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(".ai-ref[data-uri]")];
}

export function pendingTokens(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(".ai-ref-pending")];
}

function emptyText(node: Node | null): boolean {
  return node?.nodeType === Node.TEXT_NODE && !node.nodeValue;
}

/** whether a line break ends its block, where browsers keep it only so the empty last line shows */
function closingBreak(node: Node): boolean {
  let next = node.nextSibling;
  while (emptyText(next)) next = next?.nextSibling ?? null;
  return next === null;
}

/** The draft of the field. Text stays as typed and each reference becomes its URI. Files still being added add nothing. */
export function serialize(root: Node): string {
  let out = "";
  const walk = (parent: Node) => {
    for (const node of parent.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) out += node.nodeValue ?? "";
      else if (isToken(node)) out += node.dataset.uri ?? "";
      else if (node.nodeName === "BR") out += closingBreak(node) ? "" : "\n";
      else if (node instanceof HTMLElement) {
        if (BLOCKS[node.nodeName] && out && !out.endsWith("\n")) out += "\n";
        walk(node);
      }
    }
  };
  walk(root);
  return out.replaceAll("\u00a0", " ");
}

/** Replaces the field's content with `parts`, text and tokens in order. */
export function fill(root: HTMLElement, parts: (string | HTMLElement)[]) {
  const nodes: Node[] = parts.map((p) => (typeof p === "string" ? document.createTextNode(p) : p));
  const last = parts.at(-1);
  // a trailing newline shows as an empty line only with a break after it
  if (typeof last === "string" && last.endsWith("\n")) nodes.push(document.createElement("br"));
  root.replaceChildren(...nodes);
}

/** The selection when it lies in `root`. */
export function rangeIn(root: HTMLElement): Range | null {
  const selection = document.getSelection();
  if (!selection?.rangeCount) return null;
  const range = selection.getRangeAt(0);
  return root.contains(range.startContainer) && root.contains(range.endContainer) ? range : null;
}

/** A caret at the end of the field, before a closing line break. */
export function endRange(root: HTMLElement): Range {
  const range = document.createRange();
  const last = root.lastChild;
  if (last?.nodeName === "BR") range.setStartBefore(last);
  else range.setStart(root, root.childNodes.length);
  range.collapse(true);
  return range;
}

export function select(range: Range) {
  const selection = document.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

export function caretAfter(node: Node): Range {
  const range = document.createRange();
  range.setStartAfter(node);
  range.collapse(true);
  return range;
}

/** The node next to a collapsed caret, skipping empty text, or null when text is there. */
export function besideCaret(range: Range, backwards: boolean): Node | null {
  const { startContainer: container, startOffset: offset } = range;
  let node: Node | null;
  if (container.nodeType === Node.TEXT_NODE) {
    const length = container.nodeValue?.length ?? 0;
    if (backwards ? offset > 0 : offset < length) return null;
    node = backwards ? container.previousSibling : container.nextSibling;
  } else node = container.childNodes[backwards ? offset - 1 : offset] ?? null;
  while (emptyText(node)) node = (backwards ? node?.previousSibling : node?.nextSibling) ?? null;
  return node;
}

/** The character next to the caret: "" at an edge of the field, "\n" at a line break, "\ufffc" at a token. */
export function charBeside(range: Range, backwards: boolean): string {
  const { startContainer: container, startOffset: offset } = range;
  if (container.nodeType === Node.TEXT_NODE) {
    const text = container.nodeValue ?? "";
    const char = backwards ? text.charAt(offset - 1) : text.charAt(offset);
    if (char) return char;
  }
  const node = besideCaret(range, backwards);
  if (!node) return "";
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.nodeValue ?? "";
    return backwards ? text.charAt(text.length - 1) : text.charAt(0);
  }
  return isToken(node) ? "\ufffc" : "\n";
}

/** the text nodes that run back from the caret to the previous token or line break, with the length used of each */
function runBefore(range: Range): { node: Node; end: number }[] {
  const { startContainer: container, startOffset: offset } = range;
  const run: { node: Node; end: number }[] = [];
  let node: Node | null;
  if (container.nodeType === Node.TEXT_NODE) {
    run.push({ node: container, end: offset });
    node = container.previousSibling;
  } else node = container.childNodes[offset - 1] ?? null;
  for (; node?.nodeType === Node.TEXT_NODE; node = node.previousSibling) run.push({ node, end: node.nodeValue?.length ?? 0 });
  return run;
}

/** The text typed right before the caret. A token before it shows as "\ufffc", so a word after it starts no mention. */
export function textBefore(range: Range): string {
  const run = runBefore(range);
  const text = run.map(({ node, end }) => (node.nodeValue ?? "").slice(0, end)).reverse().join("");
  const first = run.at(-1)?.node ?? null;
  const before = first ? first.previousSibling : range.startContainer.childNodes[range.startOffset - 1];
  return isToken(before) ? `\ufffc${text}` : text;
}

/** The range of the `count` characters right before the caret, within the text run. */
export function rangeBack(range: Range, count: number): Range {
  const out = document.createRange();
  out.setStart(range.startContainer, range.startOffset);
  out.collapse(true);
  let left = count;
  for (const { node, end } of runBefore(range)) {
    out.setStart(node, Math.max(0, end - left));
    left -= end;
    if (left <= 0) break;
  }
  return out;
}

/** Runs an editing command on `range`, so the browser can undo it. False where browsers lack the command. */
function command(range: Range, name: string, value?: string): boolean {
  if (typeof document.execCommand !== "function") return false;
  select(range);
  return document.execCommand(name, false, value);
}

/** Puts `nodes` in place of `range`. With `caret`, the caret follows them. */
export function insertNodes(range: Range, nodes: Node[], caret: boolean) {
  range.deleteContents();
  const fragment = document.createDocumentFragment();
  fragment.append(...nodes);
  const last = nodes.at(-1);
  range.insertNode(fragment);
  if (caret && last) select(caretAfter(last));
}

/** Types `text` over `range`, undoable where the browser supports it, and leaves the caret after it. */
export function insertText(range: Range, text: string) {
  if (!command(range, "insertText", text)) insertNodes(range, [document.createTextNode(text)], true);
}

/** Deletes `range` the way the user would, so the browser can undo it. */
export function deleteRange(range: Range) {
  if (command(range, "delete")) return;
  range.deleteContents();
  range.collapse(true);
  select(range);
}

/** Removes a token the app or a send took away, with the space typed after it. */
export function dropToken(el: HTMLElement) {
  const before = el.previousSibling;
  const after = el.nextSibling;
  const lineStart = !before || before.nodeName === "BR" || (before.nodeType === Node.TEXT_NODE && /(?:^|\s)$/.test(before.nodeValue ?? ""));
  if (lineStart && after?.nodeType === Node.TEXT_NODE && after.nodeValue?.startsWith(" ")) (after as Text).deleteData(0, 1);
  el.remove();
}

/** Puts token `next` in place of token `el`. A caret right after `el` ends up after `next`, where the DOM would put it before. */
export function replaceToken(el: HTMLElement, next: HTMLElement) {
  const root = el.parentElement;
  const caret = root && rangeIn(root);
  const follows = !!caret?.collapsed && besideCaret(caret, true) === el;
  el.replaceWith(next);
  if (follows) select(caretAfter(next));
}

/** The caret at a viewport point, for drops. */
export function rangeAtPoint(root: HTMLElement, x: number, y: number): Range | null {
  const position = document.caretPositionFromPoint?.(x, y);
  let range: Range | null = null;
  if (position) {
    range = document.createRange();
    range.setStart(position.offsetNode, position.offset);
  } else range = document.caretRangeFromPoint?.(x, y) ?? null;
  return range && root.contains(range.startContainer) ? range : null;
}
