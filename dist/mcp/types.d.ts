import type { JsonSchema } from "../core/types";
export declare const MCP_PROTOCOL_VERSION = "2025-11-25";
export interface McpToolAnnotations {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
}
export interface McpTool {
    name: string;
    title?: string;
    description?: string;
    inputSchema: JsonSchema;
    outputSchema?: JsonSchema;
    annotations?: McpToolAnnotations;
    _meta?: Record<string, unknown>;
}
export interface McpResource {
    uri: string;
    name: string;
    title?: string;
    description?: string;
    mimeType?: string;
    size?: number;
    _meta?: Record<string, unknown>;
}
export interface McpResourceTemplate {
    uriTemplate: string;
    name: string;
    title?: string;
    description?: string;
    mimeType?: string;
    _meta?: Record<string, unknown>;
}
export type McpResourceContents = {
    uri: string;
    mimeType?: string;
    text: string;
} | {
    uri: string;
    mimeType?: string;
    blob: string;
};
/** the Skills extension (SEP-2640). Servers that declare it serve skills/list and skills/get. */
export declare const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";
export interface McpSkillFile {
    uri: string;
    /** `sha256:` and the lowercase hex digest of the file's bytes */
    digest: string;
    size: number;
}
export interface McpSkill {
    /** the skill's SKILL.md */
    uri: string;
    frontmatter: {
        name: string;
        description: string;
        [key: string]: unknown;
    };
    /** every file of the skill, or "dynamic" for generated content without digests */
    resources: McpSkillFile[] | "dynamic";
    _meta?: Record<string, unknown>;
}
export type McpContent = {
    type: "text";
    text: string;
} | {
    type: "image";
    data: string;
    mimeType: string;
} | {
    type: "audio";
    data: string;
    mimeType: string;
} | {
    type: "resource_link";
    uri: string;
    name?: string;
    title?: string;
    description?: string;
    mimeType?: string;
} | {
    type: "resource";
    resource: McpResourceContents;
};
export interface McpToolResult {
    content: McpContent[];
    structuredContent?: unknown;
    isError?: boolean;
}
export interface McpServerInfo {
    protocolVersion: string;
    serverInfo: {
        name: string;
        title?: string;
        version: string;
    };
    capabilities: Record<string, unknown>;
    instructions?: string;
}
export declare function declaresSkills(info: McpServerInfo | null | undefined): boolean;
export type McpErrorKind = "rpc" | "http" | "network" | "aborted" | "protocol";
export declare class McpError extends Error {
    readonly kind: McpErrorKind;
    readonly code?: number;
    readonly status?: number;
    readonly data?: unknown;
    constructor(kind: McpErrorKind, message: string, details?: {
        code?: number;
        status?: number;
        data?: unknown;
    });
}
