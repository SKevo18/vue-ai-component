<script setup lang="ts">
import { ArrowUp, AtSign, Paperclip, ShieldCheck, Square, X } from "@lucide/vue";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { Ai } from "../ai";
import { PASTE_ATTACHMENT_THRESHOLD } from "../core/attachments";
import type { ResourceRef } from "../core/entries";
import { openSteps } from "../core/plan";
import { useAiInstance } from "../ui/composables";
import { besideCaret, charBeside, deleteRange, dropToken, endRange, fill, insertNodes, insertText, isToken, pendingTokens, rangeAtPoint, rangeBack, rangeIn, replaceToken, select, serialize, textBefore, tokens } from "../ui/editor";
import { compactNumber, toolList, usageText } from "../ui/labels";
import { pendingElement, refElement, refOf, splitRefs } from "../ui/refs";
import { hideTooltip, showTooltip, vTooltip } from "../ui/tooltip";
import AiPlan from "./AiPlan.vue";
import AiRef from "./AiRef.vue";
import AiResourcePicker from "./AiResourcePicker.vue";
import AiSwitch from "./AiSwitch.vue";

const props = defineProps<{
  ai?: Ai;
  boundary?: HTMLElement | null;
  autofocus?: boolean;
}>();
const emit = defineEmits<{ escape: [] }>();
const ai = useAiInstance(props);
const t = ai.t;
const state = ai.state;

const form = ref<HTMLFormElement | null>(null);
const editor = ref<HTMLDivElement | null>(null);
const box = ref<HTMLElement | null>(null);
const files = ref<HTMLInputElement | null>(null);
const picker = ref<InstanceType<typeof AiResourcePicker> | null>(null);
const pickerOpen = ref(false);
const query = ref("");
/** the draft the field shows */
let shown = "";
/** the caret when the field last looked for a mention, for picks made with the pointer */
let caret: Range | null = null;
/** how many characters before the caret the mention takes, or null without one */
let mention: number | null = null;
let inserted = false;

const plan = computed(() => (ai.plan && openSteps(ai.plan).length ? ai.plan : null));
const canSend = computed(() => ai.ready && !state.running && !!state.draft.trim() && !state.adding.length);
const placeholder = computed(() => (ai.ready ? t("placeholder") : t("placeholderOff")));
const empty = computed(() => !state.draft && !state.adding.length);
/** what the app has open, which goes with the next message without standing in its text */
const context = computed(() => ai.chips.filter((c) => !state.attached.some((r) => r.uri === c.uri)));
const chatAuto = computed({ get: () => state.chatAutoApprove || state.preferences.autoApproveWrites, set: (v: boolean) => ai.setChatAutoApprove(v) });
const allowedTools = computed(() => (state.allowedTools.length ? toolList(state.allowedTools, t, ai.locale(), state.toolTitles) : ""));
const tokenUsage = computed(() => state.entries.reduce((total, entry) => {
  if (entry.role === "assistant" && entry.usage) {
    total.input += entry.usage.input;
    total.output += entry.usage.output;
    total.cached += entry.usage.cached ?? 0;
  }
  return total;
}, { input: 0, output: 0, cached: 0 }));
const tokenTotal = computed(() => tokenUsage.value.input + tokenUsage.value.output);
const pasteNotice = ref(false);
let pasteTimer: ReturnType<typeof setTimeout> | undefined;
function flush() {
  void ai.flush();
}
onBeforeUnmount(() => {
  clearTimeout(pasteTimer);
  window.removeEventListener("pagehide", flush);
  flush();
});

function commit(root: HTMLElement) {
  shown = serialize(root);
  state.draft = shown;
}

/** After an edit by the user, the attached resources follow the tokens. Removed ones detach and ones undo brought back attach again. */
function edited() {
  const root = editor.value;
  if (!root) return;
  commit(root);
  const present = tokens(root);
  const uris = new Set(present.map((el) => el.dataset.uri));
  for (const r of [...state.attached]) if (!uris.has(r.uri)) ai.detach(r.uri);
  for (const el of present) {
    const restored = refOf(el);
    if (restored && !state.attached.some((r) => r.uri === restored.uri)) ai.attach(restored);
  }
  detectMention();
}

/** Puts a token in place of `range`, with a space on each side where text would touch it. */
function place(range: Range, el: HTMLElement, moveCaret: boolean) {
  const end = range.cloneRange();
  end.collapse(false);
  const before = charBeside(range, true);
  const nodes: Node[] = [el];
  if (before && !/\s/.test(before)) nodes.unshift(document.createTextNode(" "));
  if (!/\s/.test(charBeside(end, false))) nodes.push(document.createTextNode(" "));
  insertNodes(range, nodes, moveCaret);
}

/** Adds a token from outside the field at the caret while the composer has focus, else at the end. */
function placeOutside(root: HTMLElement, el: HTMLElement, atEnd: boolean) {
  const active = document.activeElement;
  const range = atEnd || !active || !form.value?.contains(active) ? null : rangeIn(root);
  place(range ?? endRange(root), el, range !== null);
}

function dropDetached(root: HTMLElement): boolean {
  let changed = false;
  for (const el of tokens(root)) {
    if (state.attached.some((r) => r.uri === el.dataset.uri)) continue;
    dropToken(el);
    changed = true;
  }
  return changed;
}

/** Adds a token for each attached resource the field lacks, in place of the placeholder of its upload when it has one. */
function addAttached(root: HTMLElement, atEnd: boolean): boolean {
  const present = new Set(tokens(root).map((el) => el.dataset.uri));
  let changed = false;
  for (const r of state.attached) {
    if (present.has(r.uri)) continue;
    present.add(r.uri);
    changed = true;
    // an upload leaves `adding` in the same update that attaches it, so its placeholder is one too many
    const placeholders = pendingTokens(root).filter((el) => el.dataset.name === r.label);
    const finished = placeholders.length > state.adding.filter((name) => name === r.label).length ? placeholders[0] : undefined;
    if (finished) replaceToken(finished, refElement(r));
    else placeOutside(root, refElement(r), atEnd);
  }
  return changed;
}

/** Shows a placeholder for each file being added and drops those of files that failed. */
function matchAdding(root: HTMLElement, atEnd: boolean): boolean {
  const wanted = [...state.adding];
  let changed = false;
  for (const el of pendingTokens(root)) {
    const i = wanted.indexOf(el.dataset.name ?? "");
    if (i >= 0) wanted.splice(i, 1);
    else {
      dropToken(el);
      changed = true;
    }
  }
  for (const name of wanted) {
    placeOutside(root, pendingElement(name, t("attachments.adding", { name })), atEnd);
    changed = true;
  }
  return changed;
}

/** Brings the field in line with the draft, the attached resources and the files being added after changes from outside it. */
function sync() {
  const root = editor.value;
  if (!root) return;
  const rendered = state.draft !== shown;
  if (rendered) {
    fill(root, splitRefs(state.draft, state.attached).map((part) => (typeof part === "string" ? part : refElement(part))));
    shown = state.draft;
  }
  let changed = dropDetached(root);
  changed = addAttached(root, rendered) || changed;
  changed = matchAdding(root, rendered) || changed;
  if (changed) commit(root);
  if (rendered && document.activeElement === root) select(endRange(root));
}

function detectMention() {
  const root = editor.value;
  const range = root && rangeIn(root);
  if (range) caret = range.cloneRange();
  const before = range?.collapsed ? textBefore(range) : "";
  const at = /(?:^|\s)@([^\s@]*)$/.exec(before)?.[1];
  const uri = /(?:^|\s)([a-z][a-z0-9+.-]*:\/\/\S*)$/i.exec(before)?.[1];
  if (at !== undefined) {
    mention = at.length + 1;
    query.value = at;
    pickerOpen.value = true;
  } else if (uri !== undefined && !/^https?:/i.test(uri)) {
    mention = uri.length;
    query.value = uri;
    pickerOpen.value = true;
  } else if (mention !== null) {
    pickerOpen.value = false;
    mention = null;
  }
}

function pick(item: ResourceRef) {
  const root = editor.value;
  // rendering a token's icon flushes pending watchers, so the token exists before anything attaches
  const el = root && mention !== null ? refElement(item) : null;
  const at = root && (rangeIn(root) ?? caret);
  if (root && el && at && mention !== null) {
    root.focus();
    place(rangeBack(at, mention), el, true);
    edited();
  } else ai.attach(item);
  mention = null;
}

function openPicker() {
  const root = editor.value;
  if (!root) return;
  if (pickerOpen.value) {
    pickerOpen.value = false;
    root.focus();
    return;
  }
  const range = (rangeIn(root) ?? endRange(root)).cloneRange();
  const before = charBeside(range, true);
  root.focus();
  insertText(range, before && !/\s/.test(before) ? " @" : "@");
  inserted = true;
  edited();
}

watch(pickerOpen, (open) => {
  if (open || !inserted) return;
  inserted = false;
  const root = editor.value;
  const range = root && (rangeIn(root) ?? caret);
  const length = mention;
  mention = null;
  if (!range || length === null || !textBefore(range).endsWith(`@${query.value}`)) return;
  deleteRange(rangeBack(range, length));
  edited();
});

function send() {
  if (!canSend.value) return;
  inserted = false;
  mention = null;
  pickerOpen.value = false;
  void ai.send();
}

function focusEnd(options?: FocusOptions) {
  const root = editor.value;
  if (!root) return;
  root.focus(options);
  select(endRange(root));
}
watch(
  () => state.focusRequest,
  () => nextTick(focusEnd),
);

/** Deletes the token next to the caret as a whole, as one step the browser can undo. */
function removeToken(backwards: boolean): boolean {
  const root = editor.value;
  const range = root && rangeIn(root);
  if (!range?.collapsed) return false;
  const node = besideCaret(range, backwards);
  if (!isToken(node)) return false;
  const whole = document.createRange();
  whole.selectNode(node);
  deleteRange(whole);
  edited();
  return true;
}

function onKey(e: KeyboardEvent) {
  if (e.isComposing) return;
  if (picker.value?.key(e)) {
    e.preventDefault();
    return;
  }
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    send();
  } else if (e.key === "Escape") {
    if (state.running) {
      e.preventDefault();
      ai.stop();
    } else if (!state.draft) emit("escape");
  } else if ((e.key === "Backspace" || e.key === "Delete") && removeToken(e.key === "Backspace")) e.preventDefault();
}

function onBeforeInput(e: InputEvent) {
  // the field holds plain text, so bold and the like do nothing
  if (e.inputType.startsWith("format")) e.preventDefault();
  else if (e.inputType === "insertParagraph" && !e.isComposing) {
    // keyboards that send no Enter key still send the message
    e.preventDefault();
    send();
  }
}

function pasteLong(range: Range, text: string) {
  if (!range.collapsed) {
    deleteRange(range);
    edited();
  }
  void ai.attachText(text, "pasted-text.txt").then((attached) => {
    if (!attached) return;
    pasteNotice.value = true;
    clearTimeout(pasteTimer);
    pasteTimer = setTimeout(() => {
      pasteNotice.value = false;
    }, 5000);
  });
}

function onPaste(e: ClipboardEvent) {
  e.preventDefault();
  const data = e.clipboardData;
  const root = editor.value;
  if (!data || !root) return;
  const list = [...data.files];
  if (list.length) {
    void ai.attachFiles(list);
    return;
  }
  const text = data.getData("text/plain");
  const range = (rangeIn(root) ?? endRange(root)).cloneRange();
  if (text.length > PASTE_ATTACHMENT_THRESHOLD) pasteLong(range, text);
  else if (text) {
    insertText(range, text.replaceAll("\r\n", "\n"));
    edited();
  }
}

/** Copies the selection as the draft would have it, with the URIs of its tokens. */
function onCopy(e: ClipboardEvent, cut: boolean) {
  const root = editor.value;
  const range = root && rangeIn(root);
  if (!range || range.collapsed || !e.clipboardData) return;
  const holder = document.createElement("div");
  holder.append(range.cloneContents());
  e.clipboardData.setData("text/plain", serialize(holder));
  e.preventDefault();
  if (!cut) return;
  deleteRange(range.cloneRange());
  edited();
}

function onFiles() {
  const list = [...(files.value?.files ?? [])];
  if (files.value) files.value.value = "";
  if (list.length) void ai.attachFiles(list);
}

function onDrop(e: DragEvent) {
  const list = [...(e.dataTransfer?.files ?? [])];
  if (list.length) {
    e.preventDefault();
    e.stopPropagation();
    void ai.attachFiles(list);
    return;
  }
  const root = editor.value;
  const text = e.dataTransfer?.getData("text/plain");
  if (!root || !text || !(e.target instanceof Node) || !root.contains(e.target)) return;
  // dropped text arrives as plain text, never as markup
  e.preventDefault();
  const range = rangeAtPoint(root, e.clientX, e.clientY) ?? endRange(root);
  root.focus();
  insertText(range, text.replaceAll("\r\n", "\n"));
  edited();
}

function tokenAt(target: EventTarget | null): HTMLElement | null {
  const el = target instanceof Element ? target.closest<HTMLElement>(".ai-ref[data-uri]") : null;
  return el && editor.value?.contains(el) ? el : null;
}

function onClick(e: MouseEvent) {
  const uri = tokenAt(e.target)?.dataset.uri;
  if (!uri) {
    detectMention();
    return;
  }
  hideTooltip();
  ai.openResource(uri);
}

function onPointerOver(e: PointerEvent) {
  const el = tokenAt(e.target);
  if (el?.dataset.uri && e.pointerType !== "touch" && tokenAt(e.relatedTarget) !== el) showTooltip(el, el.dataset.uri);
}

function onPointerOut(e: PointerEvent) {
  const el = tokenAt(e.target);
  if (el && tokenAt(e.relatedTarget) !== el) hideTooltip();
}

watch([() => state.draft, () => state.attached.map((r) => r.uri).join("\n"), () => state.adding.join("\n")], sync);
onMounted(() => {
  sync();
  window.addEventListener("pagehide", flush);
  if (props.autofocus) focusEnd({ preventScroll: true });
});

defineExpose({ focus: focusEnd, openPicker });
</script>

<template>
  <form ref="form" class="ai-composer" @submit.prevent="send" @dragover.prevent @drop="onDrop">
    <div v-if="allowedTools" class="ai-allowed" role="note">
      <ShieldCheck class="ai-allowed-icon" />
      <span class="ai-allowed-text">{{ t("allowedTools", { tools: allowedTools }) }}</span>
      <button type="button" class="ai-btn ai-ghost ai-sm" @click="ai.resetAllowedTools()">{{ t("resetAllowedTools") }}</button>
    </div>
    <div v-if="plan || state.attachError || pasteNotice" class="ai-composer-top">
      <AiPlan v-if="plan" :plan="plan" :t="t" />
      <div v-if="state.attachError" class="ai-attach-error">{{ state.attachError }}</div>
      <div v-if="pasteNotice" class="ai-paste-notice" role="status">{{ t("pastedNotice") }}</div>
    </div>
    <div ref="box" class="ai-input-box" @click.self="focusEnd()">
      <div
        ref="editor"
        class="ai-textarea ai-editor"
        :class="{ 'ai-editor-empty': empty }"
        role="textbox"
        aria-multiline="true"
        :aria-label="t('placeholder')"
        :aria-placeholder="placeholder"
        :aria-disabled="ai.ready ? undefined : 'true'"
        :data-placeholder="placeholder"
        :contenteditable="ai.ready ? 'true' : 'false'"
        enterkeyhint="send"
        @beforeinput="onBeforeInput"
        @input="edited"
        @keydown="onKey"
        @click="onClick"
        @mousedown="tokenAt($event.target) && $event.preventDefault()"
        @paste="onPaste"
        @copy="onCopy($event, false)"
        @cut="onCopy($event, true)"
        @dragstart.prevent
        @pointerover="onPointerOver"
        @pointerout="onPointerOut"
      />
      <div class="ai-input-row">
        <button v-tooltip="t('attach')" type="button" class="ai-icon-btn ai-sm" :disabled="!ai.ready" @click="files?.click()"><Paperclip /></button>
        <button v-tooltip="t('mention')" type="button" class="ai-icon-btn ai-sm" :aria-pressed="pickerOpen" :disabled="!ai.ready" @click="openPicker"><AtSign /></button>
        <span v-for="c in context" :key="c.uri" class="ai-context">
          <AiRef :item="c" @click="ai.openResource(c.uri)" />
          <button v-tooltip="t('remove')" type="button" class="ai-context-remove" @click="ai.detach(c.uri)"><X /></button>
        </span>
        <span v-if="tokenTotal" v-tooltip="usageText(tokenUsage, t, ai.locale())" class="ai-token-total">{{ t("tokenTotal", { count: compactNumber(tokenTotal, ai.locale()) }) }}</span>
        <span class="ai-spacer" />
        <AiSwitch v-model="chatAuto" v-tooltip="t('autoApproveHint')" class="ai-auto" :disabled="state.preferences.autoApproveWrites">
          <span class="ai-truncate">{{ t("autoApprove") }}</span>
        </AiSwitch>
        <button v-if="state.running" v-tooltip="{ text: t('stop'), keys: 'Esc' }" type="button" class="ai-send ai-stop" @click="ai.stop()"><Square /></button>
        <button v-else v-tooltip="{ text: t('sendHint'), keys: 'Enter' }" :aria-label="t('send')" type="submit" class="ai-send" :disabled="!canSend"><ArrowUp /></button>
      </div>
    </div>
    <input ref="files" type="file" multiple hidden @change="onFiles" />
    <AiResourcePicker ref="picker" v-model:open="pickerOpen" :ai="ai" :anchor="box" :boundary="boundary" :query="query" @pick="pick" />
  </form>
</template>

<style>
.ai-composer {
  display: flex;
  flex: none;
  flex-direction: column;
  gap: 6px;
  max-height: 60%;
  padding: 6px 10px 10px;
}
.ai-composer-top {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.ai-attach-error {
  color: var(--vc-danger);
  font-size: 12px;
}
.ai-paste-notice,
.ai-token-total {
  color: var(--vc-fg-faint);
  font-size: 11px;
}
.ai-token-total {
  white-space: nowrap;
  margin-left: 4px;
}
.ai-allowed {
  display: flex;
  flex: none;
  align-items: center;
  gap: 6px;
  padding: 3px 4px 3px 8px;
  border-radius: var(--vc-radius-sm);
  background: var(--vc-warning-soft);
  color: var(--vc-fg-strong);
  font-size: 12px;
}
.ai-allowed-icon {
  width: 14px;
  height: 14px;
  flex: none;
  color: var(--vc-warning);
}
.ai-allowed-text {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
.ai-allowed .ai-btn {
  flex: none;
}
.ai-input-box {
  display: flex;
  flex: none;
  flex-direction: column;
  border: 1px solid var(--vc-border-strong);
  border-radius: var(--vc-radius);
  background: var(--vc-bg);
  cursor: text;
  transition: border-color 0.12s, box-shadow 0.12s;
}
.ai-input-box:focus-within {
  border-color: var(--vc-accent);
  box-shadow: var(--vc-ring);
}
.ai-textarea {
  display: block;
  width: 100%;
  min-height: 38px;
  max-height: min(200px, calc(var(--ai-vh, 100vh) * 0.3));
  padding: 9px 11px 2px;
  border: 0;
  background: transparent;
  color: var(--vc-fg-strong);
  font: inherit;
  font-size: 13.5px;
  line-height: 1.45;
  resize: none;
  outline: none;
  overflow-y: auto;
}
.ai-editor {
  position: relative;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  user-select: text;
  -webkit-user-select: text;
}
.ai-editor[contenteditable="false"] {
  cursor: default;
}
.ai-editor-empty::before {
  content: attr(data-placeholder);
  position: absolute;
  max-width: calc(100% - 22px);
  overflow: hidden;
  color: var(--vc-fg-faint);
  text-overflow: ellipsis;
  white-space: nowrap;
  pointer-events: none;
}
.ai-input-row {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
  padding: 2px 5px 5px;
  cursor: default;
}
.ai-context {
  display: inline-flex;
  flex: 0 1 auto;
  align-items: center;
  min-width: 0;
  max-width: 45%;
  margin-left: 2px;
}
.ai-context .ai-chip.ai-ref {
  min-width: 0;
  max-width: 100%;
  border-radius: 5px 0 0 5px;
  margin: 0;
}
.ai-context-remove {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 1.45em;
  padding: 0;
  border: 0;
  border-radius: 0 5px 5px 0;
  background: var(--vc-bg-muted);
  color: var(--vc-fg-muted);
  font-size: 12px;
  cursor: pointer;
}
.ai-context-remove:hover {
  background: var(--vc-bg-active);
  color: var(--vc-fg-strong);
}
.ai-context-remove svg {
  width: 11px;
  height: 11px;
}
.ai-spacer {
  flex: 1;
}
.ai-auto {
  flex: 0 1 auto;
  margin-right: 6px;
  color: var(--vc-fg-muted);
  font-size: 12px;
}
.ai-auto .ai-switch-label {
  min-width: 0;
  overflow: hidden;
}
.ai-send {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border: 0;
  border-radius: 8px;
  background: var(--vc-accent);
  color: var(--vc-accent-fg);
  cursor: pointer;
}
.ai-send:disabled {
  background: var(--vc-bg-muted);
  color: var(--vc-fg-faint);
  cursor: default;
}
.ai-send svg {
  width: 16px;
  height: 16px;
}
.ai-stop {
  background: var(--vc-bg-active);
  color: var(--vc-fg-strong);
}
.ai-stop svg {
  width: 12px;
  height: 12px;
  fill: currentColor;
}
@media (pointer: coarse), (hover: none) {
  .ai-textarea {
    font-size: 16px;
  }
  .ai-send {
    width: 36px;
    height: 36px;
  }
}
</style>
