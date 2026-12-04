type Fields = Record<string, unknown>;
/** the YAML frontmatter mapping of a markdown text, null when the text has none or it is not a valid mapping */
export declare function parseFrontmatter(text: string): Promise<Fields | null>;
/** whether the parsed frontmatter and expected have the same keys with deeply equal values */
export declare function sameFrontmatter(a: unknown, b: unknown): boolean;
export {};
