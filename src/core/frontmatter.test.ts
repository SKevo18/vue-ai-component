import { describe, expect, it } from "vitest";
import { parseFrontmatter, sameFrontmatter } from "./frontmatter";

const same = (text: string, expected: Record<string, unknown>) => {
  const fields = parseFrontmatter(text);
  return fields !== null && sameFrontmatter(fields, expected);
};

describe("skill frontmatter", () => {
  it("reads quoted, plain and flow values like YAML does", () => {
    expect(same('---\nname: den\ndescription: "say \\"hi\\"\\n<b> & co"\n---\nbody', { name: "den", description: 'say "hi"\n<b> & co' })).toBe(true);
    expect(same("---\nname: den\ndescription: 'it''s: fine'\n---\n", { name: "den", description: "it's: fine" })).toBe(true);
    expect(same('---\nname: den\nversion: 2\nbeta: true\ntags: ["a", "b"]\n---\n', { name: "den", version: 2, beta: true, tags: ["a", "b"] })).toBe(true);
    expect(same('---\nname: den\nversion: "2"\n---\n', { name: "den", version: 2 })).toBe(false);
  });

  it("needs exactly the entry's fields, and a block value only has to be there", () => {
    expect(same("---\nname: den\nmetadata:\n  team: otters\n---\n", { name: "den", metadata: { team: "badgers" } })).toBe(true);
    expect(same("---\nname: den\nmetadata:\n  team: otters\n---\n", { name: "den" })).toBe(false);
    expect(same("---\nname: den\n---\n", { name: "den", description: "Mend roots." })).toBe(false);
    expect(parseFrontmatter("# no frontmatter\n")).toBeNull();
  });
});
