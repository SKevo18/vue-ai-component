// Skill frontmatter uses a YAML subset of top-level keys with plain, quoted or JSON flow values. A value written as
// an indented block can't be read without a full YAML parser, so it only has to be present.
const BLOCK = Symbol("block");

type Fields = Map<string, unknown>;

/** the frontmatter of a markdown text, null when the text has none or it is not a list of keys */
export function parseFrontmatter(text: string): Fields | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n?(?:---|\.\.\.)(?:\r?\n|$)/.exec(text);
  if (!m) return null;
  const fields: Fields = new Map();
  let last: string | null = null;
  for (const line of (m[1] ?? "").split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    if (/^\s|^- /.test(line)) {
      if (last === null) return null;
      fields.set(last, BLOCK);
      continue;
    }
    const kv = /^("[^"]*"|'[^']*'|[^\s:#][^:]*?)\s*:(?:\s+(.*))?$/.exec(line);
    if (!kv) return null;
    const [, key = "", value = ""] = kv;
    last = key.replace(/^(["'])(.*)\1$/, "$2");
    fields.set(last, scalar(value));
  }
  return fields;
}

function scalar(raw: string): unknown {
  const v = raw.trim();
  if (v === "" || v === "~" || v === "null") return null;
  if (/^["[{]/.test(v)) {
    try {
      return JSON.parse(v);
    } catch {
      return BLOCK;
    }
  }
  if (v.startsWith("'")) return v.length > 1 && v.endsWith("'") ? v.slice(1, -1).replaceAll("''", "'") : BLOCK;
  if (v === "true" || v === "false") return v === "true";
  if (/^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(v)) return Number(v);
  return v.replace(/\s+#.*$/, "");
}

/** whether the parsed frontmatter has exactly the fields of expected, with equal values */
export function sameFrontmatter(fields: Fields, expected: Record<string, unknown>): boolean {
  const keys = Object.keys(expected);
  return fields.size === keys.length && keys.every((k) => fields.has(k) && (fields.get(k) === BLOCK || equal(fields.get(k), expected[k])));
}

function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  const keys = Object.keys(x);
  return keys.length === Object.keys(y).length && keys.every((k) => Object.hasOwn(y, k) && equal(x[k], y[k]));
}
