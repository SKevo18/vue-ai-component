type Fields = Record<string, unknown>;

/** the YAML frontmatter mapping of a markdown text, null when the text has none or it is not a valid mapping */
export async function parseFrontmatter(text: string): Promise<Fields | null> {
  const m = /^---\r?\n([\s\S]*?)\r?\n?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return null;
  const { parse } = await import("yaml");
  let data: unknown;
  try {
    data = parse(m[1] ?? "", { schema: "core", uniqueKeys: true });
  } catch {
    return null;
  }
  return typeof data === "object" && data !== null && !Array.isArray(data) ? (data as Fields) : null;
}

/** whether the parsed frontmatter and expected have the same keys with deeply equal values */
export function sameFrontmatter(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  const keys = Object.keys(x);
  return keys.length === Object.keys(y).length && keys.every((k) => Object.hasOwn(y, k) && sameFrontmatter(x[k], y[k]));
}
