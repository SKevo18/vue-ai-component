export interface AiPreferences {
  connection: string | null;
  models: Record<string, string>;
  autoApproveWrites: boolean;
  autoApproveExternal: boolean;
  conversation: string | null;
  /** the image connection. Null picks the first connected one that lists image models, `"none"` turns images off. */
  imageConnection: string | null;
  /** the image model by connection id */
  imageModels: Record<string, string>;
  /** the speech connection, chosen like imageConnection */
  speechConnection: string | null;
  speechModels: Record<string, string>;
  /** the speech voice by connection id */
  speechVoices: Record<string, string>;
}

export const DEFAULT_PREFERENCES: AiPreferences = {
  connection: null,
  models: {},
  autoApproveWrites: false,
  autoApproveExternal: false,
  conversation: null,
  imageConnection: null,
  imageModels: {},
  speechConnection: null,
  speechModels: {},
  speechVoices: {},
};

export interface PreferencesStore {
  load(): Promise<Partial<AiPreferences>>;
  save(preferences: AiPreferences): Promise<void>;
}

/** the connection ids before the service ids, and the services they became */
const OLD_IDS: Record<string, string> = {
  chatgpt: "openai-oauth",
  codex: "openai-codex",
  claude: "anthropic-claude-code",
  antigravity: "google-antigravity",
  openai: "openai-platform",
  anthropic: "anthropic-claude-platform",
  gemini: "google-studio",
};

/** the version of the stored connection ids, absent before the service ids */
const IDS_VERSION = 2;

const renamed = (id: unknown) => (typeof id === "string" && Object.hasOwn(OLD_IDS, id) ? OLD_IDS[id] : id);

/** stored preferences with the old connection ids replaced by the service ids */
function remapIds(stored: Record<string, unknown>): Record<string, unknown> {
  const out = { ...stored };
  for (const field of ["connection", "imageConnection", "speechConnection"] as const) if (field in out) out[field] = renamed(out[field]);
  for (const field of ["models", "imageModels", "speechModels", "speechVoices"] as const) {
    const map = out[field];
    if (map && typeof map === "object") out[field] = Object.fromEntries(Object.entries(map).map(([id, value]) => [renamed(id), value]));
  }
  return out;
}

/** one JSON value under `<prefix>preferences` */
export function createLocalPreferencesStore(options: { prefix?: string; storage?: Storage } = {}): PreferencesStore {
  const key = `${options.prefix ?? "ai:"}preferences`;
  const storage = () => options.storage ?? globalThis.localStorage;
  return {
    async load() {
      try {
        const raw = storage()?.getItem(key);
        const parsed: unknown = raw ? JSON.parse(raw) : null;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
        // parsed JSON of the store's own writes
        const { ids, ...rest } = parsed as Record<string, unknown>;
        if (ids === IDS_VERSION) return rest as Partial<AiPreferences>;
        const remapped = remapIds(rest);
        try {
          storage()?.setItem(key, JSON.stringify({ ...remapped, ids: IDS_VERSION }));
        } catch {
          // a refused write remaps again on the next load
        }
        return remapped as Partial<AiPreferences>;
      } catch {
        return {};
      }
    },
    async save(preferences) {
      try {
        storage()?.setItem(key, JSON.stringify({ ...preferences, ids: IDS_VERSION }));
      } catch {
        // a private mode quota keeps the preferences for this page only
      }
    },
  };
}
