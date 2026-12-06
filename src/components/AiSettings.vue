<script setup lang="ts">
import { ChevronRight } from "@lucide/vue";
import { computed, onMounted, ref, watch } from "vue";
import type { Ai, MediaChoice, ModelList } from "../ai";
import type { KeyServiceId } from "../backend/services";
import { hasKeyPools, type BrowserPool } from "../backend/types";
import { errorText } from "../core/types";
import { usableConnections } from "../harness/connections";
import { NO_AUTOFILL } from "../ui/autofill";
import { useAiInstance } from "../ui/composables";
import AiKeyPoolCard from "./AiKeyPoolCard.vue";
import AiLoginCard from "./AiLoginCard.vue";
import AiSuggestInput from "./AiSuggestInput.vue";
import AiSwitch from "./AiSwitch.vue";

const props = defineProps<{ ai?: Ai }>();
const ai = useAiInstance(props);
const t = ai.t;
const state = ai.state;
const backend = ai.options.backend;
const keyPools = hasKeyPools(backend) ? backend : null;

const visible = computed(() => state.connections.filter((c) => c.enabled || c.connected));
const subscriptions = computed(() => visible.value.filter((c) => c.kind === "subscription"));
const keys = computed(() => visible.value.filter((c) => c.kind === "key"));
const keyCards = computed(() => keys.value.map((c) => ({ c, pool: keyPools ? pools.value[c.id as KeyServiceId] : undefined })));
// site services show whether the user may use them, allowed or not
const sites = computed(() => state.connections.filter((c) => c.kind === "site"));
const usable = computed(() => usableConnections(state.connections));
const models = computed(() => (ai.connection ? state.models[ai.connection.id] : undefined));
const pools = ref<Partial<Record<KeyServiceId, BrowserPool>>>({});
const poolsError = ref("");
const customModel = ref("");
/** the typed voice, saved as it changes. A voice the model's list does not name is allowed. */
const voiceDraft = ref(ai.speechVoice);
watch(
  () => ai.speechVoice,
  (v) => (voiceDraft.value = v),
);
watch(voiceDraft, (v) => {
  const voice = v.trim();
  if (voice && voice !== ai.speechVoice) void ai.selectSpeechVoice(voice);
});
const confirmingClear = ref(false);
const clearing = ref(false);
const clearError = ref("");
// API keys are the secondary option, collapsed unless there is no sign-in to offer
const keysOpen = ref(false);
watch(
  () => state.connectionsLoaded && !subscriptions.value.length,
  (open) => {
    if (open) keysOpen.value = true;
  },
  { immediate: true },
);

async function loadPools() {
  if (!keyPools) return;
  try {
    pools.value = await keyPools.pools();
    poolsError.value = "";
  } catch (e) {
    poolsError.value = errorText(e);
  }
}

async function poolChanged() {
  await ai.refreshConnections();
  await loadPools();
}

// requests record key health, so the pools reload with the connections
watch(() => state.connections, loadPools);

async function clearBrowserKeys() {
  if (!backend.clearBrowserKeys || clearing.value) return;
  clearing.value = true;
  clearError.value = "";
  try {
    await backend.clearBrowserKeys();
    await poolChanged();
    confirmingClear.value = false;
  } catch (e) {
    clearError.value = errorText(e);
  } finally {
    clearing.value = false;
  }
}

const autoWrites = computed({ get: () => state.preferences.autoApproveWrites, set: (v: boolean) => void ai.setPreferences({ autoApproveWrites: v }) });
const autoExternal = computed({ get: () => state.preferences.autoApproveExternal, set: (v: boolean) => void ai.setPreferences({ autoApproveExternal: v }) });

function pickModel(e: Event) {
  const value = (e.target as HTMLSelectElement).value;
  if (ai.connection && value) void ai.select(ai.connection.id, value);
}

function useCustom() {
  const m = customModel.value.trim();
  if (ai.connection && m) void ai.select(ai.connection.id, m);
  customModel.value = "";
}

// one select value per connection and model, empty for off
const choiceKey = (connection: string, model: string) => `${connection}\n${model}`;

function mediaGroups(lists: Record<string, ModelList>) {
  return usable.value.flatMap((connection) => {
    const items = lists[connection.id]?.items ?? [];
    return items.length ? [{ connection, items }] : [];
  });
}

const imageGroups = computed(() => mediaGroups(state.imageModels));
const speechGroups = computed(() => mediaGroups(state.speechModels));
const imageValue = computed(() => (ai.imageConnection && ai.imageModel ? choiceKey(ai.imageConnection.id, ai.imageModel) : ""));
const speechValue = computed(() => (ai.speechConnection && ai.speechModel ? choiceKey(ai.speechConnection.id, ai.speechModel) : ""));

function pickMedia(e: Event, select: (choice: MediaChoice | null) => Promise<void>) {
  const [connection = "", model = ""] = (e.target as HTMLSelectElement).value.split("\n");
  void select(connection && model ? { connection, model } : null);
}

watch(
  () => ai.connection?.id,
  (id) => id && void ai.loadModels(id),
  { immediate: true },
);
onMounted(() => void ai.init().then(() => ai.refreshConnections()));
</script>

<template>
  <div class="ai-root ai-settings">
    <slot name="before" />
    <div v-if="!state.connectionsLoaded" class="ai-settings-loading"><span class="ai-spinner" /></div>
    <template v-else>
      <p v-if="state.connectionsError" class="ai-card-error">{{ state.connectionsError }}</p>
      <p v-else-if="!visible.length && !sites.length" class="ai-settings-hint">{{ t("connections.noConnections") }}</p>

      <section v-if="subscriptions.length" class="ai-settings-section">
        <h3>{{ t("connections.subscriptions") }}</h3>
        <p class="ai-settings-hint">{{ t("connections.subscriptionsHint") }}</p>
        <div class="ai-cards">
          <AiLoginCard v-for="c in subscriptions" :key="c.id" :connection="c" :ai="ai" />
        </div>
      </section>

      <details v-if="keys.length || backend.clearBrowserKeys" class="ai-settings-section ai-settings-keys" :open="keysOpen" @toggle="keysOpen = ($event.target as HTMLDetailsElement).open">
        <summary :title="t('connections.keysHint')">
          <ChevronRight class="ai-settings-chevron" :size="14" aria-hidden="true" />
          <h3>{{ t("connections.keys") }}</h3>
        </summary>
        <p v-if="poolsError" class="ai-card-error" role="alert">{{ poolsError }}</p>
        <div v-if="keys.length" class="ai-cards">
          <template v-for="{ c, pool } in keyCards" :key="c.id">
            <AiKeyPoolCard v-if="keyPools && pool" :connection="c" :pool="pool" :keys="keyPools" :ai="ai" @changed="poolChanged" />
            <div v-else class="ai-card">
              <div class="ai-card-row">
                <div class="ai-card-name">
                  <span class="ai-card-title">{{ c.name }}</span>
                  <span class="ai-card-status ai-truncate" :class="{ 'ai-on': c.connected }">{{ c.connected ? c.account || t("connections.connected") : c.note || t("connections.notConnected") }}</span>
                </div>
              </div>
              <p v-if="c.description" class="ai-card-desc">{{ c.description }}</p>
              <p v-if="c.warning" class="ai-card-warning" role="note">{{ c.warning }}</p>
            </div>
          </template>
        </div>
        <div v-if="backend.clearBrowserKeys" class="ai-browser-keys-clear">
          <template v-if="confirmingClear">
            <p class="ai-settings-hint">{{ t("connections.clearBrowserKeysConfirm") }}</p>
            <div class="ai-model-row">
              <button type="button" class="ai-btn ai-sm ai-danger" :disabled="clearing" @click="clearBrowserKeys">
                <span v-if="clearing" class="ai-spinner" />{{ t("connections.clearBrowserKeys") }}
              </button>
              <button type="button" class="ai-btn ai-sm" :disabled="clearing" @click="confirmingClear = false">{{ t("connections.cancel") }}</button>
            </div>
          </template>
          <button v-else type="button" class="ai-btn ai-ghost ai-sm ai-danger" @click="confirmingClear = true">{{ t("connections.clearBrowserKeys") }}</button>
          <p v-if="clearError" class="ai-card-error" role="alert">{{ clearError }}</p>
        </div>
      </details>

      <section v-if="sites.length" class="ai-settings-section">
        <h3>{{ t("connections.site") }}</h3>
        <div class="ai-cards">
          <div v-for="c in sites" :key="c.id" class="ai-card">
            <div class="ai-card-row">
              <div class="ai-card-name">
                <span class="ai-card-title">{{ c.name }}</span>
                <span class="ai-card-status ai-truncate" :class="{ 'ai-on': c.enabled && c.connected }">{{ c.note || (!c.enabled ? t("connections.siteDenied") : c.connected ? t("connections.siteAllowed") : t("connections.notConnected")) }}</span>
              </div>
            </div>
            <p v-if="c.description" class="ai-card-desc">{{ c.description }}</p>
            <p v-if="c.warning" class="ai-card-warning" role="note">{{ c.warning }}</p>
          </div>
        </div>
      </section>

      <section v-if="usable.length" class="ai-settings-section">
        <h3>{{ t("connections.assistant") }}</h3>
        <div class="ai-field">
          <span class="ai-field-label">{{ t("connections.provider") }}</span>
          <div class="ai-segments" role="radiogroup" :aria-label="t('connections.provider')">
            <button v-for="c in usable" :key="c.id" type="button" role="radio" class="ai-segment" :aria-checked="c.id === ai.connection?.id" @click="ai.select(c.id)">{{ c.name }}</button>
          </div>
        </div>
        <div v-if="ai.connection" class="ai-field">
          <label class="ai-field-label" for="ai-settings-model">{{ t("connections.model") }}</label>
          <div class="ai-model-row">
            <select id="ai-settings-model" class="ai-input" :value="ai.model" v-bind="NO_AUTOFILL" @change="pickModel">
              <option v-if="!models?.items.some((m) => m.id === ai.model)" :value="ai.model">{{ ai.model || t("model.choose") }}</option>
              <option v-for="m in models?.items ?? []" :key="m.id" :value="m.id">{{ m.name || m.id }}</option>
            </select>
            <span v-if="models?.loading" class="ai-spinner" />
          </div>
          <form class="ai-model-row" @submit.prevent="useCustom">
            <AiSuggestInput v-model="customModel" :suggestions="(models?.items ?? []).map((m) => ({ value: m.id, label: m.name }))" :placeholder="t('model.customPlaceholder')" :aria-label="t('model.customPlaceholder')" />
            <button type="submit" class="ai-btn ai-sm" :disabled="!customModel.trim()">{{ t("connections.save") }}</button>
          </form>
          <p v-if="models?.error" class="ai-card-error">{{ models.error }}</p>
        </div>
        <div v-if="imageGroups.length" class="ai-field">
          <label class="ai-field-label" for="ai-settings-image">{{ t("media.images") }}</label>
          <select id="ai-settings-image" class="ai-input" :value="imageValue" v-bind="NO_AUTOFILL" @change="pickMedia($event, ai.selectImageModel)">
            <option value="">{{ t("media.off") }}</option>
            <optgroup v-for="g in imageGroups" :key="g.connection.id" :label="g.connection.name">
              <option v-for="m in g.items" :key="m.id" :value="choiceKey(g.connection.id, m.id)">{{ m.name || m.id }}</option>
            </optgroup>
          </select>
        </div>
        <div v-if="speechGroups.length" class="ai-field">
          <label class="ai-field-label" for="ai-settings-speech">{{ t("media.speech") }}</label>
          <div class="ai-model-row">
            <select id="ai-settings-speech" class="ai-input" :value="speechValue" v-bind="NO_AUTOFILL" @change="pickMedia($event, ai.selectSpeechModel)">
              <option value="">{{ t("media.off") }}</option>
              <optgroup v-for="g in speechGroups" :key="g.connection.id" :label="g.connection.name">
                <option v-for="m in g.items" :key="m.id" :value="choiceKey(g.connection.id, m.id)">{{ m.name || m.id }}</option>
              </optgroup>
            </select>
            <AiSuggestInput v-if="ai.speechReady" v-model="voiceDraft" :suggestions="ai.speechVoices" :placeholder="t('media.voice')" :aria-label="t('media.voice')" />
          </div>
        </div>
        <div class="ai-field ai-switches">
          <AiSwitch v-model="autoWrites" :label="t('connections.autoWrites')" />
          <AiSwitch v-model="autoExternal" :label="t('connections.autoExternal')" />
        </div>
      </section>
    </template>
    <slot name="after" />
  </div>
</template>

<style>
.ai-settings {
  display: flex;
  flex-direction: column;
  gap: 20px;
}
.ai-settings-loading {
  display: flex;
  justify-content: center;
  padding: 32px;
}
.ai-settings-keys > summary {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-bottom: 8px;
  cursor: pointer;
  list-style: none;
}
.ai-settings-keys > summary::-webkit-details-marker {
  display: none;
}
.ai-settings-keys > summary h3 {
  margin: 0;
}
.ai-settings-keys:not([open]) > summary {
  margin-bottom: 0;
}
.ai-settings-keys[open] > summary .ai-settings-chevron {
  transform: rotate(90deg);
}
.ai-settings-keys > .ai-card-error {
  margin: 0 0 8px;
}
.ai-browser-keys-clear {
  margin-top: 8px;
}
.ai-segments {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.ai-segment {
  height: 32px;
  padding: 0 12px;
  border: 1px solid var(--vc-border-strong);
  border-radius: var(--vc-radius-sm);
  background: var(--vc-bg);
  color: var(--vc-fg);
  font: inherit;
  cursor: pointer;
}
.ai-segment[aria-checked="true"] {
  border-color: var(--vc-accent);
  background: var(--vc-accent-soft);
  color: var(--vc-fg-strong);
  font-weight: 550;
}
.ai-switches {
  gap: 10px;
  margin-top: 14px;
}
.ai-switches .ai-switch {
  align-items: flex-start;
}
.ai-switches .ai-switch-track {
  margin-top: 2px;
}
</style>
