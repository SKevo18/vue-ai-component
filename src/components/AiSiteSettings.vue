<script setup lang="ts">
import { BookOpen, ChevronRight, ExternalLink, RefreshCw } from "@lucide/vue";
import { computed, inject, onMounted, reactive, ref, toRaw } from "vue";
import { AI_KEY, type Ai } from "../ai";
import { ServerFieldsError, type SiteAdmin, type SiteAdminClient, type SiteAdminInput } from "../backend/server";
import { KEY_SERVICES, LOGIN_SERVICES, SERVICE_INFO, type KeyServiceId, type LoginServiceId, type ServiceSettings } from "../backend/services";
import { errorText } from "../core/types";
import { createTranslator, type Translate } from "../i18n";
import { safeLink } from "../ui/links";
import { vTooltip } from "../ui/tooltip";
import AiKeyList, { type KeyRow } from "./AiKeyList.vue";
import AiServiceSettings from "./AiServiceSettings.vue";
import AiSwitch from "./AiSwitch.vue";

const props = defineProps<{
  /** the client of the site routes, from createSiteAdmin */
  admin: SiteAdminClient;
  /** gives the texts and refreshes its connections after a save */
  ai?: Ai;
  /** the language without `ai`, default English */
  locale?: string;
}>();
const emit = defineEmits<{ saved: [site: SiteAdmin] }>();

const ai = props.ai ?? inject(AI_KEY, null);
const t: Translate = ai ? ai.t : createTranslator(() => props.locale).t;
const locale = () => ai?.locale() ?? (props.locale === "sk" ? "sk" : "en");

interface DraftKey extends KeyRow {
  source: "admin" | "env";
  secret?: string;
}
interface Draft {
  logins: Partial<Record<LoginServiceId, boolean>>;
  services: Record<KeyServiceId, { keys: DraftKey[]; settings: ServiceSettings }>;
}

const baseline = ref<SiteAdmin | null>(null);
const draft = ref<Draft | null>(null);
const loadError = ref("");
const saving = ref(false);
const saveError = ref("");
const saved = ref(false);
const fields = ref<Record<string, string>>({});
const checking = ref<KeyServiceId | null>(null);
const checkError = reactive<Partial<Record<KeyServiceId, string>>>({});
const valid = reactive<Partial<Record<KeyServiceId, boolean>>>({});
let added = 0;

function toDraft(doc: SiteAdmin): Draft {
  const services = Object.fromEntries(
    KEY_SERVICES.map((s) => {
      const site = doc.services[s];
      const keys = (site?.keys ?? []).map((k): DraftKey => ({ id: k.id, label: k.label, hint: k.hint, enabled: k.enabled, status: k.status, source: k.source, env: k.source === "env" ? (doc.env[s] ?? k.label) : undefined }));
      return [s, { keys, settings: { ...site?.settings } }];
    }),
  ) as Draft["services"];
  return { logins: { ...doc.logins }, services };
}

/** the PUT body. Saved keys go by id without a secret, new keys carry theirs. */
function toInput(d: Draft): SiteAdminInput {
  const services = Object.fromEntries(
    KEY_SERVICES.map((s) => {
      const { keys, settings } = d.services[s];
      return [s, { keys: keys.map((k) => (k.pending ? { label: k.label, enabled: k.enabled, secret: k.secret } : { id: k.id, label: k.label, enabled: k.enabled })), settings: toRaw(settings) }];
    }),
  );
  return { logins: { ...d.logins }, services };
}

const dirty = computed(() => !!draft.value && !!baseline.value && JSON.stringify(toInput(draft.value)) !== JSON.stringify(toInput(toDraft(baseline.value))));
const blocked = computed(() => KEY_SERVICES.some((s) => valid[s] === false));
// the sign-in toggles in SERVICES order, whatever order the document lists them in
const loginIds = computed(() => LOGIN_SERVICES.filter((s) => !!draft.value && s in draft.value.logins));

function apply(doc: SiteAdmin) {
  baseline.value = doc;
  draft.value = toDraft(doc);
  fields.value = {};
}

async function load() {
  loadError.value = "";
  try {
    apply(await props.admin.load());
  } catch (e) {
    loadError.value = errorText(e);
  }
}

/** the server's field messages of one key, by the key's id in the list */
function keyErrors(s: KeyServiceId): Record<string, string> {
  const keys = draft.value?.services[s].keys ?? [];
  const out: Record<string, string> = {};
  const prefix = `services.${s}.keys.`;
  for (const [path, text] of Object.entries(fields.value)) {
    if (!path.startsWith(prefix)) continue;
    const key = keys[Number(path.slice(prefix.length).split(".")[0])];
    if (key) out[key.id] = out[key.id] ? `${out[key.id]} ${text}` : text;
  }
  return out;
}

function settingsFieldErrors(s: KeyServiceId): Record<string, string> {
  const prefix = `services.${s}.settings`;
  return Object.fromEntries(Object.entries(fields.value).flatMap(([path, text]) => (path === prefix || path.startsWith(`${prefix}.`) ? [[path.slice(prefix.length + 1), text]] : [])));
}

const loginError = (id: string) => fields.value[`logins.${id}`] ?? "";

function addKey(s: KeyServiceId) {
  return (secret: string, label: string) => {
    const hint = secret.length > 12 ? `${secret.slice(0, 3)}...${secret.slice(-4)}` : "...";
    draft.value?.services[s].keys.push({ id: `new-${++added}`, label, hint, enabled: true, status: { state: "" }, source: "admin", pending: true, secret });
  };
}

function toggle(s: KeyServiceId, id: string, enabled: boolean) {
  const key = draft.value?.services[s].keys.find((k) => k.id === id);
  if (key) key.enabled = enabled;
}

function remove(s: KeyServiceId, id: string) {
  const service = draft.value?.services[s];
  if (service) service.keys = service.keys.filter((k) => k.id !== id);
}

async function save() {
  if (!draft.value || saving.value || !dirty.value || blocked.value) return;
  saving.value = true;
  saveError.value = "";
  saved.value = false;
  try {
    const doc = await props.admin.save(toInput(draft.value));
    apply(doc);
    saved.value = true;
    emit("saved", doc);
    await ai?.refreshConnections();
  } catch (e) {
    if (e instanceof ServerFieldsError) {
      fields.value = e.fields;
      saveError.value = t("site.fixErrors");
    } else saveError.value = errorText(e);
  } finally {
    saving.value = false;
  }
}

async function check(s: KeyServiceId) {
  if (checking.value || dirty.value) return;
  checking.value = s;
  checkError[s] = "";
  try {
    apply(await props.admin.check(s));
  } catch (e) {
    checkError[s] = errorText(e);
  } finally {
    checking.value = null;
  }
}

/** clears a limit right away and takes the new health into the draft, keeping its unsaved edits */
function clearLimits(s: KeyServiceId) {
  return async (keyId: string, model?: string) => {
    const doc = await props.admin.clearLimits(s, keyId, model);
    baseline.value = doc;
    for (const service of KEY_SERVICES) {
      for (const key of draft.value?.services[service].keys ?? []) {
        const fresh = doc.services[service]?.keys.find((k) => k.id === key.id);
        if (fresh && !key.pending) key.status = fresh.status;
      }
    }
  };
}

function discard() {
  if (baseline.value) apply(baseline.value);
  saveError.value = "";
}

const links = (s: KeyServiceId) => {
  const info = SERVICE_INFO[s];
  return { keys: safeLink(info.keysUrl), docs: safeLink(info.docsUrl), usage: safeLink(info.usageUrl) };
};

onMounted(load);
</script>

<template>
  <div class="ai-root ai-settings ai-site-settings">
    <div v-if="!draft && !loadError" class="ai-settings-loading"><span class="ai-spinner" /></div>
    <div v-else-if="!draft" class="ai-model-row">
      <p class="ai-card-error" role="alert">{{ loadError }}</p>
      <button type="button" class="ai-btn ai-sm" @click="load">{{ t("retry") }}</button>
    </div>
    <template v-else>
      <section v-if="loginIds.length" class="ai-settings-section">
        <h3>{{ t("site.logins") }}</h3>
        <p class="ai-settings-hint">{{ t("site.loginsHint") }}</p>
        <div class="ai-cards">
          <div class="ai-card ai-site-logins">
            <template v-for="id in loginIds" :key="id">
              <AiSwitch :model-value="!!draft.logins[id]" :label="SERVICE_INFO[id].name" :disabled="saving" @update:model-value="draft.logins[id] = $event" />
              <p v-if="loginError(id)" class="ai-card-error" role="alert">{{ loginError(id) }}</p>
            </template>
          </div>
        </div>
      </section>

      <section class="ai-settings-section">
        <h3>{{ t("site.keys") }}</h3>
        <p class="ai-settings-hint">{{ t("site.keysHint") }}</p>
        <div class="ai-cards">
          <div v-for="s in KEY_SERVICES" :key="s" class="ai-card ai-site-service">
            <div class="ai-card-row">
              <div class="ai-card-name">
                <span class="ai-card-title">{{ SERVICE_INFO[s].name }}</span>
              </div>
              <button v-if="draft.services[s].keys.length" v-tooltip="dirty ? t('site.saveFirst') : t('keys.check')" :aria-label="t('keys.check')" type="button" class="ai-icon-btn" :disabled="!!checking || dirty || saving" @click="check(s)">
                <span v-if="checking === s" class="ai-spinner" /><RefreshCw v-else />
              </button>
              <a v-if="links(s).keys" v-tooltip="t('connections.getKey')" :aria-label="t('connections.getKey')" :href="links(s).keys" target="_blank" rel="noopener noreferrer" class="ai-icon-btn"><ExternalLink /></a>
              <a v-if="links(s).docs" v-tooltip="t('connections.docs')" :aria-label="t('connections.docs')" :href="links(s).docs" target="_blank" rel="noopener noreferrer" class="ai-icon-btn"><BookOpen /></a>
              <a v-if="links(s).usage" :href="links(s).usage" target="_blank" rel="noopener noreferrer" class="ai-btn ai-ghost ai-sm">{{ t("connections.usage") }}</a>
            </div>
            <p v-if="s === 'google-studio'" class="ai-card-desc ai-site-note">
              {{ t("site.noSignIn", { name: SERVICE_INFO[s].name }) }}
              <a v-if="links(s).keys" :href="links(s).keys" target="_blank" rel="noopener noreferrer">{{ t("site.openStudio") }}</a>
            </p>
            <AiKeyList
              :keys="draft.services[s].keys"
              :t="t"
              :locale="locale()"
              :busy="saving"
              :errors="keyErrors(s)"
              :add="addKey(s)"
              :clear="clearLimits(s)"
              @toggle="(id, enabled) => toggle(s, id, enabled)"
              @remove="(id) => remove(s, id)"
            />
            <p v-if="checkError[s]" class="ai-card-error" role="alert">{{ checkError[s] }}</p>
            <details class="ai-pool-settings" :open="Object.keys(settingsFieldErrors(s)).length > 0 || undefined">
              <summary>
                <ChevronRight class="ai-settings-chevron" :size="14" aria-hidden="true" />
                {{ t("serviceSettings.title") }}
              </summary>
              <AiServiceSettings
                v-model="draft.services[s].settings"
                :t="t"
                :id="`ai-site-${s}`"
                :uses="s === 'anthropic-claude-platform' ? ['chat'] : undefined"
                allowlist
                :docs-url="SERVICE_INFO[s].docsUrl"
                :errors="settingsFieldErrors(s)"
                :load-models="(use) => admin.models(s, use)"
                @valid="valid[s] = $event"
              />
            </details>
          </div>
        </div>
      </section>

      <div class="ai-site-bar">
        <span class="ai-site-state" role="status">{{ dirty ? t("site.unsaved") : saved ? t("site.saved") : "" }}</span>
        <button v-if="dirty" type="button" class="ai-btn ai-sm ai-ghost" :disabled="saving" @click="discard">{{ t("site.discard") }}</button>
        <button type="button" class="ai-btn ai-sm ai-primary" :disabled="!dirty || saving || blocked" @click="save">
          <span v-if="saving" class="ai-spinner" />{{ saving ? t("site.saving") : t("site.save") }}
        </button>
      </div>
      <p v-if="saveError" class="ai-card-error ai-site-error" role="alert">{{ saveError }}</p>
    </template>
  </div>
</template>

<style>
.ai-site-logins {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.ai-site-logins .ai-card-error {
  margin: -4px 0 0 36px;
}
.ai-site-note a {
  color: var(--vc-accent);
  white-space: nowrap;
}
.ai-site-service .ai-key-list {
  margin-top: 4px;
}
.ai-site-bar {
  position: sticky;
  bottom: 0;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  margin-top: -8px;
  padding: 10px 0;
  border-top: 1px solid var(--vc-border);
  background: var(--vc-bg);
}
.ai-site-state {
  flex: 1;
  min-width: 0;
  color: var(--vc-fg-muted);
  font-size: 12.5px;
}
.ai-site-error {
  margin-top: -14px;
}
</style>
