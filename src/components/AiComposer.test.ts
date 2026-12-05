import "fake-indexeddb/auto";
import { Blob as NodeBlob, File as NodeFile } from "node:buffer";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { componentAi, memoryConversations } from "../../test/component-ai";
import AiComposer from "./AiComposer.vue";
import { PASTE_ATTACHMENT_THRESHOLD } from "../core/attachments";
import type { AiPreferences } from "../stores/preferences";
import { serialize } from "../ui/editor";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const field = (w: VueWrapper) => w.find(".ai-editor").element as HTMLElement;
/** the field as the user sees it, with each token as [label] */
const seen = (root: HTMLElement) => [...root.childNodes].map((n) => (n instanceof HTMLElement ? `[${n.querySelector(".ai-truncate")?.textContent}]` : n.textContent)).join("");

/** Puts the caret `offset` characters into the draft, counting a token as its URI. */
function caretAt(root: HTMLElement, offset: number) {
  const range = document.createRange();
  let left = offset;
  for (const node of root.childNodes) {
    const length = node.nodeType === Node.TEXT_NODE ? (node.nodeValue?.length ?? 0) : serialize(wrap(node)).length;
    if (node.nodeType === Node.TEXT_NODE && left <= length) {
      range.setStart(node, left);
      break;
    }
    left -= length;
    range.setStartAfter(node);
  }
  range.collapse(true);
  document.getSelection()?.removeAllRanges();
  document.getSelection()?.addRange(range);
}

function wrap(node: Node): Node {
  const holder = document.createElement("div");
  holder.append(node.cloneNode(true));
  return holder;
}

/** How many draft characters lie before the caret. */
function caretOffset(root: HTMLElement): number {
  const selection = document.getSelection();
  const range = document.createRange();
  range.setStart(root, 0);
  range.setEnd(selection?.anchorNode ?? root, selection?.anchorOffset ?? 0);
  const holder = document.createElement("div");
  holder.append(range.cloneContents());
  return serialize(holder).length;
}

describe("AiComposer", () => {
  it("lists tools allowed for the chat and resets them", async () => {
    const conversations = memoryConversations();
    const ai = componentAi({ conversations });
    await ai.init();
    ai.state.entries = [{ id: "u", role: "user", content: "Feed the otters" }];
    ai.state.allowedTools = ["feed_otter", "dig_burrow"];
    ai.state.toolTitles = { dig_burrow: "Dig a burrow" };
    const w = mount(AiComposer, { props: { ai } });
    await flushPromises();
    const notice = w.find(".ai-allowed");
    expect(notice.text()).toContain("Feed otter");
    expect(notice.text()).toContain("Dig a burrow");
    vi.useFakeTimers();
    await notice.find("button").trigger("click");
    expect(ai.state.allowedTools).toEqual([]);
    expect(w.find(".ai-allowed").exists()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(conversations.stored.get(ai.state.conversationId)?.allowedTools).toEqual([]);
  });

  it("inserts an @ at the caret from the mention button and removes it on Escape", async () => {
    const ai = componentAi();
    await ai.init();
    const w = mount(AiComposer, { props: { ai }, attachTo: document.body });
    await flushPromises();
    const root = field(w);
    ai.state.draft = "feed the otters";
    await flushPromises();
    root.focus();
    caretAt(root, 8);
    await w.find("button[aria-pressed]").trigger("click");
    await flushPromises();
    expect(ai.state.draft).toBe("feed the @ otters");
    expect(caretOffset(root)).toBe(10);
    expect(w.find("button[aria-pressed]").attributes("aria-pressed")).toBe("true");
    await w.find(".ai-editor").trigger("keydown", { key: "Escape" });
    await flushPromises();
    expect(ai.state.draft).toBe("feed the  otters");
    w.unmount();
  });

  it("does not add a space before the @ at the start of a word", async () => {
    const ai = componentAi();
    await ai.init();
    const w = mount(AiComposer, { props: { ai }, attachTo: document.body });
    await flushPromises();
    await w.find("button[aria-pressed]").trigger("click");
    await flushPromises();
    expect(ai.state.draft).toBe("@");
    w.unmount();
  });

  it("prefills the draft with compose, adds its resources as tokens and focuses the end", async () => {
    const ai = componentAi();
    await ai.init();
    const w = mount(AiComposer, { props: { ai }, attachTo: document.body });
    await flushPromises();
    ai.state.draft = "Badgers";
    await ai.compose("and otters", { resources: [{ uri: "den://1", label: "Den" }] });
    await flushPromises();
    const root = field(w);
    expect(ai.state.draft).toBe("Badgers and otters den://1 ");
    expect(seen(root)).toBe("Badgers and otters [Den] ");
    expect(document.activeElement).toBe(root);
    expect(caretOffset(root)).toBe(ai.state.draft.length);
    w.unmount();
  });

  it("sends a composed message with its resources", async () => {
    const ai = componentAi();
    await ai.init();
    await ai.compose("Count the otters", { resources: [{ uri: "river://2", label: "River" }], send: true });
    const first = ai.state.entries[0];
    expect(first?.role === "user" && first.content).toBe("Count the otters");
    expect(first?.role === "user" && first.resources).toEqual([{ uri: "river://2", label: "River" }]);
    expect(ai.state.draft).toBe("");
  });

  it("puts a picked resource as a token at the caret without losing surrounding text", async () => {
    const ai = componentAi({ context: [{ uri: "den://2", label: "Burrow" }] });
    await ai.init();
    const w = mount(AiComposer, { props: { ai }, attachTo: document.body });
    ai.state.draft = "Compare @ with otters";
    await flushPromises();
    const root = field(w);
    root.focus();
    caretAt(root, 9);
    await w.find(".ai-editor").trigger("input");
    await flushPromises();
    await w.find(".ai-editor").trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(ai.state.draft).toBe("Compare den://2 with otters");
    expect(seen(root)).toBe("Compare [Burrow] with otters");
    expect(caretOffset(root)).toBe("Compare den://2".length);
    expect(ai.state.attached.map((r) => r.uri)).toEqual(["den://2"]);
    expect(ai.state.entries).toEqual([]);
    w.unmount();
  });

  it("removes a whole token with Backspace or Delete, detaches it, and attaches it again when undo brings it back", async () => {
    const ai = componentAi();
    await ai.init();
    ai.attach({ uri: "note://1", label: "Otters", icon: "note" });
    ai.attach({ uri: "note://2", label: "Badgers" });
    ai.state.draft = "Read note://1 and note://2 now";
    const w = mount(AiComposer, { props: { ai }, attachTo: document.body });
    await flushPromises();
    const root = field(w);
    expect(seen(root)).toBe("Read [Otters] and [Badgers] now");
    root.focus();
    caretAt(root, "Read note://1".length);
    const token = root.querySelector('[data-uri="note://1"]');
    await w.find(".ai-editor").trigger("keydown", { key: "Backspace" });
    await flushPromises();
    expect(ai.state.draft).toBe("Read  and note://2 now");
    expect(ai.state.attached.map((r) => r.uri)).toEqual(["note://2"]);
    caretAt(root, "Read  and ".length);
    await w.find(".ai-editor").trigger("keydown", { key: "Delete" });
    await flushPromises();
    expect(ai.state.draft).toBe("Read  and  now");
    expect(ai.state.attached).toEqual([]);
    // what the browser's undo does to the field
    root.childNodes[0]?.after(token ?? "");
    await w.find(".ai-editor").trigger("input");
    await flushPromises();
    expect(ai.state.draft).toBe("Read note://1 and  now");
    expect(ai.state.attached).toEqual([{ uri: "note://1", label: "Otters", icon: "note" }]);
    w.unmount();
  });

  it("sends text and tokens in the order they stand in the field", async () => {
    const ai = componentAi({ context: [{ uri: "page://open", label: "Open page" }] });
    await ai.init();
    ai.attach({ uri: "den://1", label: "Den" });
    ai.attach({ uri: "den://2", label: "Burrow" });
    ai.state.draft = "Compare den://2\nwith den://1, please";
    const w = mount(AiComposer, { props: { ai }, attachTo: document.body });
    await flushPromises();
    expect(seen(field(w))).toBe("Compare [Burrow]\nwith [Den], please");
    expect(w.find(".ai-context").text()).toBe("Open page");
    await w.find(".ai-editor").trigger("keydown", { key: "Enter" });
    await flushPromises();
    const first = ai.state.entries[0];
    expect(first?.role === "user" && first.content).toBe("Compare den://2\nwith den://1, please");
    expect(first?.role === "user" && first.resources?.map((r) => r.uri)).toEqual(["page://open", "den://1", "den://2"]);
    expect(ai.state.draft).toBe("");
    expect(field(w).textContent).toBe("");
    w.unmount();
  });

  it("adds a resource the app attaches at the caret while the field has focus and at the end otherwise", async () => {
    const ai = componentAi();
    await ai.init();
    const w = mount(AiComposer, { props: { ai }, attachTo: document.body });
    ai.state.draft = "Hello there";
    await flushPromises();
    const root = field(w);
    root.focus();
    caretAt(root, 5);
    ai.attach({ uri: "note://5", label: "Otters" });
    await flushPromises();
    expect(ai.state.draft).toBe("Hello note://5 there");
    expect(caretOffset(root)).toBe("Hello note://5".length);
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    ai.attach({ uri: "note://6", label: "Badgers" });
    await flushPromises();
    expect(ai.state.draft).toBe("Hello note://5 there note://6 ");
    expect(seen(root)).toBe("Hello [Otters] there [Badgers] ");
    ai.detach("note://5");
    await flushPromises();
    expect(ai.state.draft).toBe("Hello there note://6 ");
    outside.remove();
    w.unmount();
  });

  it("opens a token's resource on click and dismisses context from the input row", async () => {
    const openResource = vi.fn();
    const ai = componentAi({ openResource, context: [{ uri: "page://open", label: "Open page" }] });
    await ai.init();
    ai.attach({ uri: "note://1", label: "Otters" });
    ai.state.draft = "Read note://1";
    const w = mount(AiComposer, { props: { ai }, attachTo: document.body });
    await flushPromises();
    await w.find(".ai-editor .ai-ref").trigger("click");
    expect(openResource).toHaveBeenCalledWith("note://1");
    await w.find(".ai-context-remove").trigger("click");
    expect(w.find(".ai-context").exists()).toBe(false);
    expect(ai.chips.map((c) => c.uri)).toEqual(["note://1"]);
    w.unmount();
  });

  it("shows a long paste as a placeholder while it is added, then as a token in place of the selection", async () => {
    vi.stubGlobal("Blob", NodeBlob);
    vi.stubGlobal("File", NodeFile);
    const ai = componentAi({ storagePrefix: "long-paste-regression:" });
    await ai.init();
    const w = mount(AiComposer, { props: { ai }, attachTo: document.body });
    ai.state.draft = "Read placeholder please";
    await flushPromises();
    const root = field(w);
    root.focus();
    const range = document.createRange();
    range.setStart(root.firstChild ?? root, 5);
    range.setEnd(root.firstChild ?? root, 16);
    document.getSelection()?.removeAllRanges();
    document.getSelection()?.addRange(range);
    const pasted = "otter ".repeat(Math.ceil(PASTE_ATTACHMENT_THRESHOLD / 6) + 1);
    await w.find(".ai-editor").trigger("paste", { clipboardData: { files: [], getData: () => pasted } });
    await w.vm.$nextTick();
    expect(seen(root)).toBe("Read [pasted-text.txt] please");
    expect(root.querySelector(".ai-ref-pending .ai-spinner")).not.toBeNull();
    expect(ai.state.draft).toBe("Read  please");
    await vi.waitFor(() => expect(ai.state.draft).toMatch(/^Read attachment:\/\/[\w-]+ please$/));
    expect(root.querySelector(".ai-ref-pending")).toBeNull();
    expect(w.find(".ai-paste-notice").exists()).toBe(true);
    const files = await ai.files();
    expect(files).toHaveLength(1);
    expect(await files[0]?.blob.text()).toBe(pasted);
    await ai.removeAllChats();
    w.unmount();
  });

  it("restores unsent text with its tokens in place after leaving before the autosave delay", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal("Blob", NodeBlob);
    vi.stubGlobal("File", NodeFile);
    const conversations = memoryConversations();
    let prefs: Partial<AiPreferences> = {};
    const preferences = { load: async () => prefs, save: async (value: AiPreferences) => { prefs = value; } };
    const create = () => componentAi({ conversations, preferences, storagePrefix: "pagehide-draft-regression:" });
    const ai = create();
    await ai.init();
    const w = mount(AiComposer, { props: { ai } });
    const ref = await ai.attachText("The otters counted three badgers.", "census.txt");
    const uri = ref?.uri ?? "";
    await flushPromises();
    expect(ai.state.draft).toBe(`${uri} `);
    ai.state.draft = `Compare ${uri} with last year.`;
    await flushPromises();
    window.dispatchEvent(new Event("pagehide"));
    await flushPromises();
    w.unmount();
    const restored = create();
    await restored.init();
    const again = mount(AiComposer, { props: { ai: restored } });
    await flushPromises();
    expect(restored.state.draft).toBe(`Compare ${uri} with last year.`);
    expect(seen(field(again))).toBe("Compare [census.txt] with last year.");
    expect(await (await restored.files())[0]?.blob.text()).toBe("The otters counted three badgers.");
    again.unmount();
    await ai.removeAllChats();
  });

  it("adds tokens at the end for attached resources a restored draft does not mention", async () => {
    const conversations = memoryConversations([{ id: "c1", title: "Otters", updatedAt: 1, entries: [], draft: "Count them", attached: [{ uri: "den://1", label: "Den" }] }]);
    const preferences = { load: async () => ({ conversation: "c1" }), save: async () => undefined };
    const ai = componentAi({ conversations, preferences });
    await ai.init();
    const w = mount(AiComposer, { props: { ai } });
    await flushPromises();
    expect(ai.state.draft).toBe("Count them den://1 ");
    expect(seen(field(w))).toBe("Count them [Den] ");
    w.unmount();
  });
});
