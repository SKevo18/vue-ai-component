import { h, render, type Component } from "vue";
import type { ResourceRef } from "../core/entries";
import { chipIcon } from "./composables";

/** Plain text, or a resource whose URI stands at that place in the text. */
export type RefPart = string | ResourceRef;

const OPENERS = /[\s([{'"]/;
const CLOSERS = /[\s.,;:!?)\]}'"]/;

/** whether the URI at `at` is a word of its own, not part of a longer URI or word */
function standsAlone(text: string, at: number, length: number): boolean {
  const before = text.charAt(at - 1);
  const after = text.charAt(at + length);
  return (!before || OPENERS.test(before)) && (!after || CLOSERS.test(after));
}

/** Splits `text` into plain text and the resources of `refs` whose URIs stand in it, in text order. */
export function splitRefs(text: string, refs: readonly ResourceRef[]): RefPart[] {
  const hits: { at: number; ref: ResourceRef }[] = [];
  for (const ref of refs) {
    if (!ref.uri) continue;
    for (let at = text.indexOf(ref.uri); at >= 0; at = text.indexOf(ref.uri, at + 1)) {
      if (standsAlone(text, at, ref.uri.length)) hits.push({ at, ref });
    }
  }
  if (!hits.length) return text ? [text] : [];
  hits.sort((a, b) => a.at - b.at || b.ref.uri.length - a.ref.uri.length);
  const parts: RefPart[] = [];
  let done = 0;
  for (const { at, ref } of hits) {
    if (at < done) continue;
    if (at > done) parts.push(text.slice(done, at));
    parts.push(ref);
    done = at + ref.uri.length;
  }
  if (done < text.length) parts.push(text.slice(done));
  return parts;
}

export function hasSize(size: number | undefined): size is number {
  return size !== undefined && Number.isFinite(size) && size >= 0;
}

export function sizeLabel(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Number((size / 1024).toFixed(1))} KiB`;
  return `${Number((size / (1024 * 1024)).toFixed(1))} MiB`;
}

function token(className: string): HTMLSpanElement {
  const el = document.createElement("span");
  el.className = `ai-chip ai-ref ${className}`.trim();
  el.setAttribute("contenteditable", "false");
  el.setAttribute("draggable", "false");
  return el;
}

function icon(component: Component): Element {
  const holder = document.createElement("span");
  render(h(component, { "aria-hidden": "true" }), holder);
  return holder.firstElementChild ?? holder;
}

function text(className: string, value: string): HTMLSpanElement {
  const el = document.createElement("span");
  el.className = className;
  el.textContent = value;
  return el;
}

/** The atomic token of a reference in the composer. It carries the whole ResourceRef, so undo can attach it again. */
export function refElement(ref: ResourceRef): HTMLSpanElement {
  const el = token("");
  el.dataset.uri = ref.uri;
  el.dataset.label = ref.label;
  if (ref.icon) el.dataset.icon = ref.icon;
  el.append(icon(chipIcon(ref.icon, ref.uri)), text("ai-truncate", ref.label));
  if (hasSize(ref.size)) {
    el.dataset.size = String(ref.size);
    el.append(text("ai-ref-size", sizeLabel(ref.size)));
  }
  return el;
}

/** The token of a file that is still being added. It stands in the text and adds nothing to the draft. */
export function pendingElement(name: string, title: string): HTMLSpanElement {
  const el = token("ai-ref-pending");
  el.dataset.name = name;
  el.title = title;
  el.append(text("ai-spinner", ""), text("ai-truncate", name));
  return el;
}

/** The ResourceRef a composer token was made from. */
export function refOf(el: HTMLElement): ResourceRef | null {
  const { uri, label, icon: name, size } = el.dataset;
  if (!uri) return null;
  return { uri, label: label ?? uri, ...(name ? { icon: name } : {}), ...(size ? { size: Number(size) } : {}) };
}
