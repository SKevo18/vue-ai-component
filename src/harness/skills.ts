import { parseFrontmatter, sameFrontmatter } from "../core/frontmatter";
import { TEXT_TYPES, type NamespaceContent } from "../core/namespaces";
import type { McpServers } from "../mcp/servers";
import { declaresSkills, type McpResourceContents, type McpSkill } from "../mcp/types";

/** a skill with the id of the server it came from. The pair identifies the skill. */
export interface ServedSkill {
  server: string;
  skill: McpSkill;
}

export interface SkillReadOptions {
  /** the server id, needed only when two servers serve the URI */
  server?: string;
  signal?: AbortSignal;
}

/**
 * The skills of the MCP servers that declare the Skills extension (SEP-2640). Every file of a skill is read through
 * the skill's own server and checked against the skill's manifest before the model sees it.
 */
export interface Skills {
  /** refresh asks the servers again instead of reusing their last listing */
  list(refresh?: boolean): Promise<ServedSkill[]>;
  /** whether uri is the SKILL.md of a listed skill */
  isSkill(uri: string): boolean;
  /** resolves to null when uri is no skill's file */
  read(uri: string, options?: SkillReadOptions): Promise<NamespaceContent | null>;
}

type Held = Map<string, McpSkill[]>;

const SKILL_MD = "/SKILL.md";

/** Hosts load an entry only if its SKILL.md sits in a directory named like the skill and it has a manifest. */
function valid(skill: McpSkill): boolean {
  const { uri, frontmatter, resources } = skill ?? {};
  return (
    typeof uri === "string" &&
    typeof frontmatter?.name === "string" &&
    typeof frontmatter.description === "string" &&
    uri.endsWith(`/${frontmatter.name}${SKILL_MD}`) &&
    (resources === "dynamic" || (Array.isArray(resources) && resources.some((r) => r.uri === uri)))
  );
}

function listed(skill: McpSkill, uri: string): boolean {
  return skill.resources === "dynamic" || skill.resources.some((r) => r.uri === uri);
}

async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return `sha256:${Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function bytesOf(c: McpResourceContents): Uint8Array<ArrayBuffer> {
  return "text" in c ? new TextEncoder().encode(c.text) : Uint8Array.from(atob(c.blob), (ch) => ch.charCodeAt(0));
}

function ambiguous(uri: string, ids: string[]): Error {
  return new Error(`${uri} belongs to skills of the servers ${ids.join(" and ")}. Read it again with server set to one of them.`);
}

/** the held skill that owns uri. A nested skill's files belong to the deepest skill whose manifest lists them. */
function locate(held: Held, uri: string, server?: string): ServedSkill | null {
  const owners: ServedSkill[] = [];
  for (const [id, skills] of held) {
    if (server && id !== server) continue;
    for (const skill of skills) if (uri === skill.uri || uri.startsWith(`${skill.uri.slice(0, -SKILL_MD.length)}/`)) owners.push({ server: id, skill });
  }
  const ids = [...new Set(owners.map((o) => o.server))];
  if (ids.length > 1) throw ambiguous(uri, ids);
  const deepest = owners.toSorted((a, b) => b.skill.uri.length - a.skill.uri.length);
  return deepest.find((o) => listed(o.skill, uri)) ?? deepest[0] ?? null;
}

/** null when the file matches the skill's manifest, else what differs */
async function mismatch(skill: McpSkill, uri: string, c: McpResourceContents): Promise<string | null> {
  if (skill.resources !== "dynamic") {
    const file = skill.resources.find((r) => r.uri === uri);
    const bytes = bytesOf(c);
    if (bytes.length !== file?.size || (await digest(bytes)) !== file.digest.toLowerCase()) return "its size or digest differs from the manifest";
  }
  if (uri !== skill.uri) return null;
  const fields = "text" in c ? await parseFrontmatter(c.text) : null;
  return fields && sameFrontmatter(fields, skill.frontmatter) ? null : "its frontmatter differs from the listing";
}

async function fetchFile(servers: McpServers, match: ServedSkill, uri: string, signal?: AbortSignal): Promise<McpResourceContents> {
  const client = servers.clients[match.server];
  if (!client) throw new Error(`No MCP server ${match.server}.`);
  const contents = await client.readResource(uri, { signal });
  const c = contents.find((x) => x.uri === uri) ?? contents[0];
  if (!c) throw new Error(`${uri} is empty.`);
  return c;
}

/** the file if it matches the skill's manifest, else what differs. A file outside the manifest is never read. */
async function load(servers: McpServers, match: ServedSkill, uri: string, signal?: AbortSignal): Promise<McpResourceContents | string> {
  if (!listed(match.skill, uri)) return "it is not in the skill's manifest";
  const c = await fetchFile(servers, match, uri, signal);
  return (await mismatch(match.skill, uri, c)) ?? c;
}

/** the file for the model, labelled with its skill and server */
function content(match: ServedSkill, uri: string, c: McpResourceContents): NamespaceContent {
  const { name } = match.skill.frontmatter;
  const label = uri === match.skill.uri ? `skill ${name} from server ${match.server}` : `file of skill ${name} from server ${match.server}`;
  if ("text" in c) return { name: label, mimeType: c.mimeType, text: c.text };
  if (c.mimeType && TEXT_TYPES.test(c.mimeType)) return { name: label, mimeType: c.mimeType, text: new TextDecoder().decode(bytesOf(c)) };
  return { name: label, mimeType: c.mimeType, text: `[Binary content${c.mimeType ? ` (${c.mimeType})` : ""}, ${bytesOf(c).length} bytes, cannot be shown as text.]` };
}

export function createSkills(servers: McpServers): Skills {
  const held: Held = new Map();

  function hold(server: string, skill: McpSkill) {
    held.set(server, [...(held.get(server) ?? []).filter((s) => s.uri !== skill.uri), skill]);
  }

  /** A skill named only by its URI is asked for at every server that declares the extension. */
  async function lookup(uri: string, server: string | undefined, signal?: AbortSignal): Promise<ServedSkill | null> {
    const asked = Object.entries(servers.clients).filter(([id, client]) => (!server || id === server) && declaresSkills(client.info));
    const found = (
      await Promise.all(asked.map(([id, client]) => client.getSkill(uri, { signal }).then((skill) => (valid(skill) && skill.uri === uri ? [{ server: id, skill }] : []), () => [])))
    ).flat();
    if (found.length > 1) throw ambiguous(uri, found.map((f) => f.server));
    const [match] = found;
    if (match) hold(match.server, match.skill);
    return match ?? null;
  }

  async function refresh(match: ServedSkill, signal?: AbortSignal): Promise<ServedSkill> {
    const client = servers.clients[match.server];
    if (!client) throw new Error(`No MCP server ${match.server}.`);
    const skill = await client.getSkill(match.skill.uri, { signal }).catch((e: unknown) => {
      held.set(match.server, (held.get(match.server) ?? []).filter((s) => s.uri !== match.skill.uri));
      throw new Error(`The server ${match.server} no longer serves the skill ${match.skill.frontmatter.name}.`, { cause: e });
    });
    if (!valid(skill) || skill.uri !== match.skill.uri) throw new Error(`The server ${match.server} sent an invalid entry for ${match.skill.uri}.`);
    hold(match.server, skill);
    return { server: match.server, skill };
  }

  return {
    async list(again = false) {
      await Promise.all(
        Object.entries(servers.clients).map(async ([id, client]) => {
          try {
            if (!declaresSkills(await client.connect())) held.delete(id);
            else held.set(id, (await client.listSkills({ refresh: again })).filter(valid));
          } catch {
            // The tools notice names a failing server. Its last listing stays.
          }
        }),
      );
      return [...held].flatMap(([server, skills]) => skills.map((skill) => ({ server, skill })));
    },
    isSkill(uri) {
      for (const skills of held.values()) if (skills.some((s) => s.uri === uri)) return true;
      return false;
    },
    async read(uri, { server, signal } = {}) {
      let match = locate(held, uri, server) ?? (uri.endsWith(SKILL_MD) ? await lookup(uri, server, signal) : null);
      if (!match) return null;
      let loaded = await load(servers, match, uri, signal);
      if (typeof loaded === "string") {
        // The entry is stale when the skill changed since it was listed.
        match = await refresh(match, signal);
        loaded = await load(servers, match, uri, signal);
        if (typeof loaded === "string") throw new Error(`${uri} was not loaded because ${loaded}, also after refreshing the skill ${match.skill.frontmatter.name} from server ${match.server}.`);
      }
      return content(match, uri, loaded);
    },
  };
}
