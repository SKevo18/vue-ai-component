<script setup lang="ts">
import { ChevronRight, ExternalLink, RefreshCw } from "@lucide/vue";
import { computed, ref, watch } from "vue";
import type { Ai } from "../ai";
import type { KeyServiceId, ServiceSettings, ServiceUse } from "../backend/services";
import type { AiConnection, AiModel, BrowserPool, KeyPools } from "../backend/types";
import { errorText } from "../core/types";
import { safeLink } from "../ui/links";
import { vTooltip } from "../ui/tooltip";
import AiKeyList from "./AiKeyList.vue";
import AiServiceSettings from "./AiServiceSettings.vue";

const props = defineProps<{ connection: AiConnection; pool: BrowserPool; keys: KeyPools; ai: Ai }>();
/** the pool changed in storage */
const emit = defineEmits<{ changed: [] }>();
const t = props.ai.t;
const service = computed(() => props.connection.id as KeyServiceId);
const busy = ref(false);
const checking = ref(false);
const error = ref("");
const keysUrl = computed(() => safeLink(props.connection.keysUrl));
const usageUrl = computed(() => safeLink(props.connection.usageUrl));
const uses = computed(() => (service.value === "anthropic-claude-platform" ? (["chat"] as const) : undefined));

/** the pool's own model list of a use, which suggests models and voices in the settings */
async function loadModels(use: ServiceUse): Promise<AiModel[]> {
  const id = props.connection.id;
  if (use === "chat") await props.ai.loadModels(id);
  else await props.ai.loadMediaModels(id);
  const lists = use === "chat" ? props.ai.state.models : use === "image" ? props.ai.state.imageModels : props.ai.state.speechModels;
  return lists[id]?.items ?? [];
}

const draft = ref<ServiceSettings>({ ...props.pool.settings });
const valid = ref(true);
const saved = ref(false);
const dirty = computed(() => JSON.stringify(draft.value) !== JSON.stringify(props.pool.settings));
watch(
  () => props.pool.settings,
  (settings) => {
    draft.value = { ...settings };
  },
);
watch(draft, () => (saved.value = false));

async function act(work: () => Promise<unknown>) {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    await work();
    emit("changed");
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

async function add(secret: string, label: string) {
  await props.keys.addKey(service.value, secret, label);
  emit("changed");
}

async function clear(keyId: string, model?: string) {
  await props.keys.clearLimits(service.value, keyId, model);
  emit("changed");
}

const check = () =>
  act(async () => {
    checking.value = true;
    try {
      await props.keys.checkKeys(service.value);
    } finally {
      checking.value = false;
    }
  });

const saveSettings = () =>
  act(async () => {
    await props.keys.saveSettings(service.value, draft.value);
    saved.value = true;
  });
</script>

<template>
  <div class="ai-card ai-pool">
    <div class="ai-card-row">
      <div class="ai-card-name">
        <span class="ai-card-title">{{ connection.name }}</span>
        <span class="ai-card-status ai-truncate" :class="{ 'ai-on': connection.connected }">{{ connection.connected ? t("connections.connected") : connection.note || t("connections.notConnected") }}</span>
      </div>
      <button v-if="pool.keys.length" v-tooltip="t('keys.check')" :aria-label="t('keys.check')" type="button" class="ai-icon-btn" :disabled="busy" @click="check">
        <span v-if="checking" class="ai-spinner" /><RefreshCw v-else />
      </button>
      <a v-if="keysUrl" v-tooltip="t('connections.getKey')" :aria-label="t('connections.getKey')" :href="keysUrl" target="_blank" rel="noopener noreferrer" class="ai-icon-btn"><ExternalLink /></a>
      <a v-if="usageUrl && pool.keys.length" v-tooltip="t('connections.usage')" :aria-label="t('connections.usage')" :href="usageUrl" target="_blank" rel="noopener noreferrer" class="ai-btn ai-ghost ai-sm">{{ t("connections.usage") }}</a>
    </div>
    <p v-if="connection.description" class="ai-card-desc">{{ connection.description }}</p>
    <p v-if="connection.warning" class="ai-card-warning" role="note">{{ connection.warning }}</p>
    <AiKeyList
      :keys="pool.keys"
      :t="t"
      :locale="ai.locale()"
      :busy="busy"
      :add="add"
      :clear="clear"
      @toggle="(id, enabled) => act(() => keys.updateKey(service, id, { enabled }))"
      @remove="(id) => act(() => keys.removeKey(service, id))"
    />
    <details class="ai-pool-settings">
      <summary>
        <ChevronRight class="ai-settings-chevron" :size="14" aria-hidden="true" />
        {{ t("serviceSettings.title") }}
      </summary>
      <AiServiceSettings v-model="draft" :t="t" :id="`ai-pool-${connection.id}`" :uses="uses" :docs-url="connection.docsUrl" :load-models="loadModels" @valid="valid = $event" />
      <div class="ai-model-row ai-pool-save">
        <button type="button" class="ai-btn ai-sm ai-primary" :disabled="busy || !dirty || !valid" @click="saveSettings">{{ t("connections.save") }}</button>
        <span v-if="saved && !dirty" class="ai-settings-hint" role="status">{{ t("serviceSettings.saved") }}</span>
      </div>
    </details>
    <p v-if="error" class="ai-card-error" role="alert">{{ error }}</p>
  </div>
</template>

<style>
.ai-pool .ai-key-list {
  margin-top: 4px;
}
.ai-pool-save {
  margin-top: 10px;
}
.ai-pool-save .ai-settings-hint {
  margin: 0;
}
</style>
