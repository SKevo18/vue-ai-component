type Fields = Map<string, unknown>;
/** the frontmatter of a markdown text, null when the text has none or it is not a list of keys */
export declare function parseFrontmatter(text: string): Fields | null;
/** whether the parsed frontmatter has exactly the fields of expected, with equal values */
export declare function sameFrontmatter(fields: Fields, expected: Record<string, unknown>): boolean;
export {};
