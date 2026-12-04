import { describe, expect, it } from "vitest";
import { parseFrontmatter, sameFrontmatter } from "./frontmatter";

const same = async (text: string, expected: Record<string, unknown>) => {
  const fields = await parseFrontmatter(text);
  return fields !== null && sameFrontmatter(fields, expected);
};

describe("skill frontmatter", () => {
  it("reads quoted, plain and flow values like YAML does", async () => {
    expect(await same('---\nname: den\ndescription: "say \\"hi\\"\\n<b> & co"\n---\nbody', { name: "den", description: 'say "hi"\n<b> & co' })).toBe(true);
    expect(await same("---\nname: den\ndescription: 'it''s: fine'\n---\n", { name: "den", description: "it's: fine" })).toBe(true);
    expect(await same('---\nname: den\nversion: 2\nbeta: true\ntags: ["a", "b"]\n---\n', { name: "den", version: 2, beta: true, tags: ["a", "b"] })).toBe(true);
    expect(await same("---\nname: den\ntags: [a, b]\n---\n", { name: "den", tags: ["a", "b"] })).toBe(true);
    expect(await same('---\nname: den\nversion: "2"\n---\n', { name: "den", version: 2 })).toBe(false);
  });

  it("compares nested values instead of accepting them by presence", async () => {
    const text = "---\nname: den\nmetadata:\n  team: otters\n---\n";
    expect(await same(text, { name: "den", metadata: { team: "otters" } })).toBe(true);
    expect(await same(text, { name: "den", metadata: { team: "badgers" } })).toBe(false);
    expect(await same(text, { name: "den" })).toBe(false);
    expect(await same("---\nname: den\n---\n", { name: "den", description: "Mend roots." })).toBe(false);
  });

  it("rejects a flow value that differs from the entry", async () => {
    const text = "---\nname: burrow\ndescription: [wrong]\n---\n";
    expect(await same(text, { name: "burrow", description: "wrong" })).toBe(false);
    expect(await same(text, { name: "burrow", description: "Dig tunnels." })).toBe(false);
  });

  it("has no frontmatter when it is missing, broken or not a mapping", async () => {
    expect(await parseFrontmatter("# no frontmatter\n")).toBeNull();
    expect(await parseFrontmatter('---\nname: burrow\ndescription: "unclosed\n---\n')).toBeNull();
    expect(await parseFrontmatter("---\n- otter\n- badger\n---\n")).toBeNull();
  });
});
