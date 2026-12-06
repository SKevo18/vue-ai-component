import { flushPromises } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import { markdownText } from "./markdown";
import { createNarrator, speechChunks } from "./narrate";

describe("speech chunks", () => {
  it("packs paragraphs, splits long ones at sentences and keeps the order", () => {
    const first = "Otters hold hands while they sleep.";
    const long = Array.from({ length: 12 }, (_, i) => `Badger sentence number ${i} digs a little deeper.`).join(" ");
    const chunks = speechChunks(`${first}\n\n${long}\n\nHerons wait.`, 120);
    expect(chunks.every((c) => c.length <= 120)).toBe(true);
    expect(chunks[0]?.startsWith(first)).toBe(true);
    expect(chunks.join(" ").replaceAll(/\s+/g, " ")).toBe(`${first} ${long} Herons wait.`);
    expect(chunks.filter((c) => /number \d+ digs a little deeper\.$/.test(c) || c.endsWith("Herons wait.")).length).toBe(chunks.length - 1);
  });

  it("cuts a sentence without an end at a word", () => {
    const chunks = speechChunks("otter ".repeat(40).trim(), 50);
    expect(chunks.every((c) => c.length <= 50 && !c.startsWith(" ") && /^(otter ?)+$/.test(c))).toBe(true);
    expect(chunks.join(" ").split(" ")).toHaveLength(40);
  });

  it("reads markdown as plain text without code blocks", () => {
    expect(markdownText("# Burrow\n\nOtters **swim** and `dig`.\n\n- one\n- two\n\n```js\nbadger()\n```\n\n[Den](note://7)")).toBe("Burrow\n\nOtters swim and dig.\n\none\n\ntwo\n\nDen");
  });
});

describe("narrator", () => {
  it("plays the chunks in order, makes the next one while the current plays and stops on a second click", async () => {
    const events: string[] = [];
    const plays: { resolve: () => void }[] = [];
    const narrator = createNarrator(
      async (text) => {
        events.push(`make ${text}`);
        return new Blob([text]);
      },
      async (audio) => {
        events.push(`play ${await audio.text()}`);
        const { promise, resolve } = Promise.withResolvers<void>();
        plays.push({ resolve });
        return promise;
      },
    );
    const text = Array.from({ length: 3 }, (_, i) => `Otter paragraph ${i}. ${"swims ".repeat(400)}`.trim()).join("\n\n");
    narrator.toggle("m1", text);
    await flushPromises();
    expect(narrator.playing).toBe("m1");
    expect(events.map((e) => e.slice(0, 22))).toEqual(["make Otter paragraph 0", "make Otter paragraph 1", "play Otter paragraph 0"]);
    plays[0]?.resolve();
    await flushPromises();
    expect(events.slice(3).map((e) => e.slice(0, 22))).toEqual(["make Otter paragraph 2", "play Otter paragraph 1"]);
    narrator.toggle("m1", text);
    expect(narrator.playing).toBeNull();
    plays[1]?.resolve();
    await flushPromises();
    expect(events.some((e) => e.startsWith("play Otter paragraph 2"))).toBe(false);
  });

  it("shows a failed chunk as the message's error", async () => {
    const narrator = createNarrator(
      async () => {
        throw new Error("no speech today");
      },
      async () => undefined,
    );
    narrator.toggle("m2", "Hello otter.");
    await flushPromises();
    expect(narrator.playing).toBeNull();
    expect(narrator.error).toEqual({ id: "m2", message: "No speech today" });
  });
});
