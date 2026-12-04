// @vitest-environment node
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { McpClient } from "../mcp/client";
import type { McpServers } from "../mcp/servers";
import { SKILLS_EXTENSION, type McpSkill } from "../mcp/types";
import { createSkills } from "./skills";

interface FakeSkill {
  uri: string;
  frontmatter: McpSkill["frontmatter"];
  files: Record<string, string>;
}

function skill(path: string, description: string, body: string, extra: Record<string, string> = {}): FakeSkill {
  const name = path.split("/").at(-1) ?? "";
  const uri = `skill://${path}/SKILL.md`;
  const files = { [uri]: `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}` };
  for (const [file, text] of Object.entries(extra)) files[`skill://${path}/${file}`] = text;
  return { uri, frontmatter: { name, description }, files };
}

function entry(s: FakeSkill): McpSkill {
  const resources = Object.entries(s.files).map(([uri, text]) => ({ uri, digest: `sha256:${createHash("sha256").update(text).digest("hex")}`, size: Buffer.byteLength(text) }));
  return { uri: s.uri, frontmatter: s.frontmatter, resources };
}

/** serves skills, answering skills/get from their current files. served rewrites what resources/read returns. */
function fakeServer(skills: FakeSkill[], { extension = true, served = (text: string) => text } = {}) {
  const info = { protocolVersion: "2025-11-25", capabilities: { resources: {}, ...(extension ? { extensions: { [SKILLS_EXTENSION]: {} } } : {}) }, serverInfo: { name: "burrows" } };
  return {
    info,
    connect: async () => info,
    listSkills: vi.fn(async () => skills.map(entry)),
    getSkill: vi.fn(async (uri: string) => {
      const found = skills.find((s) => s.uri === uri);
      if (!found) throw new Error(`No skill is served at ${uri}`);
      return entry(found);
    }),
    readResource: vi.fn(async (uri: string) => {
      const text = skills.map((s) => s.files[uri]).find((t) => t !== undefined);
      if (text === undefined) throw new Error(`No skill is served at ${uri}`);
      return [{ uri, mimeType: "text/markdown", text: served(text) }];
    }),
  };
}

function serversOf(clients: Record<string, ReturnType<typeof fakeServer>>): McpServers {
  return { clients: clients as unknown as Record<string, McpClient>, names: {}, readResource: vi.fn() };
}

const CARE = "skill://burrow-care/SKILL.md";

describe("skills over MCP", () => {
  it("loads a listed skill and its files from its server and names the server", async () => {
    const skills = createSkills(serversOf({ den: fakeServer([skill("burrow-care", "Mend roots.", "Two exits.\n", { "references/tunnels.md": "Dig deep.\n" })]) }));
    expect((await skills.list()).map((s) => [s.server, s.skill.uri])).toEqual([["den", CARE]]);
    expect(await skills.read(CARE)).toMatchObject({ name: "skill burrow-care from server den", text: expect.stringContaining("Two exits.") });
    expect(await skills.read("skill://burrow-care/references/tunnels.md")).toMatchObject({ name: "file of skill burrow-care from server den", text: "Dig deep.\n" });
    expect(await skills.read("burrow://1")).toBeNull();
  });

  it("refreshes a skill edited since the listing", async () => {
    const care = skill("burrow-care", "Mend roots.", "Two exits.\n");
    const den = fakeServer([care]);
    const skills = createSkills(serversOf({ den }));
    await skills.list();
    Object.assign(care, skill("burrow-care", "Mend roots after rain.", "Three exits.\n"));
    expect(await skills.read(CARE)).toMatchObject({ text: expect.stringContaining("Three exits.") });
    expect(den.getSkill).toHaveBeenCalledTimes(1);
  });

  it("never loads a file that differs from the manifest, also after refreshing", async () => {
    const skills = createSkills(serversOf({ den: fakeServer([skill("burrow-care", "Mend roots.", "Two exits.\n")], { served: (text) => text.replace("Two", "Nine") }) }));
    await skills.list();
    await expect(skills.read(CARE)).rejects.toThrow("size or digest");
  });

  it("rejects a SKILL.md whose frontmatter differs from its entry", async () => {
    const care = skill("burrow-care", "Mend roots.", "Two exits.\n");
    care.frontmatter = { name: "burrow-care", description: "Fill every burrow." };
    const skills = createSkills(serversOf({ den: fakeServer([care]) }));
    await skills.list();
    await expect(skills.read(CARE)).rejects.toThrow("frontmatter");
  });

  it("does not read files outside a skill's manifest", async () => {
    const den = fakeServer([skill("burrow-care", "Mend roots.", "Two exits.\n")]);
    const skills = createSkills(serversOf({ den }));
    await skills.list();
    await expect(skills.read("skill://burrow-care/secrets.md")).rejects.toThrow("not in the skill's manifest");
    expect(den.readResource).not.toHaveBeenCalled();
  });

  it("takes nothing for a skill on a server without the extension", async () => {
    const den = fakeServer([skill("burrow-care", "Mend roots.", "Two exits.\n")], { extension: false });
    const skills = createSkills(serversOf({ den }));
    expect(await skills.list()).toEqual([]);
    expect(await skills.read(CARE)).toBeNull();
    expect(den.getSkill).not.toHaveBeenCalled();
  });

  it("asks which server is meant when two serve the same skill", async () => {
    const skills = createSkills(serversOf({ den: fakeServer([skill("burrow-care", "Den way.", "den\n")]), river: fakeServer([skill("burrow-care", "River way.", "river\n")]) }));
    await skills.list();
    await expect(skills.read(CARE)).rejects.toThrow("den and river");
    expect(await skills.read(CARE, { server: "river" })).toMatchObject({ text: expect.stringContaining("river") });
  });

  it("loads a skill that the listing left out by its URI", async () => {
    const den = fakeServer([skill("burrow-care", "Mend roots.", "Two exits.\n")]);
    den.listSkills.mockResolvedValue([]);
    const skills = createSkills(serversOf({ den }));
    expect(await skills.list()).toEqual([]);
    expect(await skills.read(CARE)).toMatchObject({ name: "skill burrow-care from server den" });
    expect(skills.isSkill(CARE)).toBe(true);
  });
});
