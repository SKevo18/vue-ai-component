import { type NamespaceContent } from "../core/namespaces";
import type { McpServers } from "../mcp/servers";
import { type McpSkill } from "../mcp/types";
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
export declare function createSkills(servers: McpServers): Skills;
