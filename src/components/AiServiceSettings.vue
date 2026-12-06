<script setup lang="ts">
import { BookOpen, Braces, ChevronRight } from "@lucide/vue";
import { computed, reactive, ref, watch } from "vue";
import { SERVICE_USES, settingsErrors, type ServiceSettings, type ServiceUse, type UseSettings } from "../backend/services";
import type { AiModel } from "../backend/types";
import type { Translate } from "../i18n";
import { NO_AUTOFILL } from "../ui/autofill";
import { safeLink } from "../ui/links";
import { vTooltip } from "../ui/tooltip";

const props = withDefaults(
  defineProps<{
    t: Translate;
    /** unique per page, for the ids of the inputs */
    id: string;
    /** the uses the service has, default all */
    uses?: readonly ServiceUse[];
    /** offers the site's model allowlist */
    allowlist?: boolean;
    docsUrl?: string;
    /** server messages by settings path, for example `chat.body` */
    errors?: Record<string, string>;
    /** suggestions for the model inputs */
    loadModels?: (use: ServiceUse) => Promise<AiModel[]>;
  }>(),
  { uses: () => SERVICE_USES, allowlist: false, docsUrl: undefined, errors: () => ({}), loadModels: undefined },
);
const settings = defineModel<ServiceSettings>({ required: true });
const emit = defineEmits<{ valid: [valid: boolean] }>();
const t = props.t;

const format = (value: ServiceSettings) => JSON.stringify(value, null, 2);
const text = ref(format(settings.value));
const jsonError = ref("");
const docs = computed(() => safeLink(props.docsUrl));
const suggestions = reactive<Partial<Record<ServiceUse, AiModel[]>>>({});

// the JSON text follows outside changes unless it already says the same, so typing keeps its formatting
watch(
  settings,
  (value) => {
    try {
      if (JSON.stringify(JSON.parse(text.value)) === JSON.stringify(value)) return;
    } catch {
      // invalid text is replaced by the new value
    }
    text.value = format(value);
    jsonError.value = "";
  },
  { deep: true },
);

const problems = computed(() => settingsErrors(settings.value));
const message = (path: string) => props.errors[path] || (problems.value[path] ? t(`serviceSettings.errors.${problems.value[path]}`) : "");
watch(
  () => !jsonError.value && !Object.keys(problems.value).length,
  (valid) => emit("valid", valid),
  { immediate: true },
);

/** the settings with one field of a use changed, empty values left out */
function setUse(use: ServiceUse, field: keyof UseSettings, value: string | string[]) {
  const next: UseSettings = { ...settings.value[use] };
  const empty = Array.isArray(value) ? !value.length : !value;
  if (empty) delete next[field];
  else Object.assign(next, { [field]: value });
  const out: ServiceSettings = { ...settings.value };
  if (Object.keys(next).length) out[use] = next;
  else delete out[use];
  settings.value = out;
}

function setBase(value: string) {
  const out: ServiceSettings = { ...settings.value };
  if (value.trim()) out.base_url = value.trim();
  else delete out.base_url;
  settings.value = out;
}

const modelList = (value: string) =>
  value
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);

function onJson(value: string) {
  text.value = value;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (e) {
    jsonError.value = t("serviceSettings.jsonInvalid", { message: (e as Error).message });
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    jsonError.value = t("serviceSettings.errors.object");
    return;
  }
  jsonError.value = "";
  settings.value = parsed as ServiceSettings;
}

async function suggest(use: ServiceUse) {
  if (!props.loadModels || suggestions[use]) return;
  suggestions[use] = [];
  try {
    suggestions[use] = await props.loadModels(use);
  } catch {
    // the suggestions are optional, a typed model id works without them
    suggestions[use] = undefined;
  }
}
</script>

<template>
  <div class="ai-service-settings">
    <div class="ai-field">
      <label class="ai-field-label" :for="`${id}-base`">{{ t("serviceSettings.baseUrl") }}</label>
      <input :id="`${id}-base`" class="ai-input" type="url" inputmode="url" spellcheck="false" maxlength="300" :value="settings.base_url ?? ''" :placeholder="t('serviceSettings.baseUrlPlaceholder')" :aria-invalid="!!message('base_url')" v-bind="NO_AUTOFILL" @change="setBase(($event.target as HTMLInputElement).value)" />
      <p v-if="message('base_url')" class="ai-card-error">{{ message("base_url") }}</p>
    </div>
    <div v-for="use in uses" :key="use" class="ai-use">
      <span class="ai-use-title">{{ t(`serviceSettings.${use}`) }}</span>
      <div class="ai-use-fields">
        <label class="ai-use-field">
          <span>{{ t("serviceSettings.model") }}</span>
          <input class="ai-input" type="text" spellcheck="false" :list="loadModels ? `${id}-${use}-models` : undefined" :value="settings[use]?.model ?? ''" :placeholder="t('serviceSettings.modelPlaceholder')" v-bind="NO_AUTOFILL" @focus="suggest(use)" @input="setUse(use, 'model', ($event.target as HTMLInputElement).value.trim())" />
          <datalist v-if="loadModels" :id="`${id}-${use}-models`">
            <option v-for="m in suggestions[use] ?? []" :key="m.id" :value="m.id">{{ m.name || m.id }}</option>
          </datalist>
        </label>
        <label v-if="use === 'speech'" class="ai-use-field">
          <span>{{ t("serviceSettings.voice") }}</span>
          <input class="ai-input" type="text" spellcheck="false" :value="settings.speech?.voice ?? ''" :placeholder="t('serviceSettings.modelPlaceholder')" v-bind="NO_AUTOFILL" @input="setUse('speech', 'voice', ($event.target as HTMLInputElement).value.trim())" />
        </label>
        <label v-if="allowlist" v-tooltip="t('serviceSettings.modelsHint')" class="ai-use-field ai-use-wide">
          <span>{{ t("serviceSettings.models") }}</span>
          <input class="ai-input" type="text" spellcheck="false" :value="(settings[use]?.models ?? []).join(', ')" :placeholder="t('serviceSettings.modelsPlaceholder')" v-bind="NO_AUTOFILL" @change="setUse(use, 'models', modelList(($event.target as HTMLInputElement).value))" />
        </label>
      </div>
      <template v-for="field in ['', '.model', '.voice', '.models', '.body']" :key="field">
        <p v-if="message(use + field)" class="ai-card-error">{{ message(use + field) }}</p>
      </template>
    </div>
    <details class="ai-json" :open="!!jsonError || undefined">
      <summary>
        <ChevronRight class="ai-settings-chevron" :size="14" aria-hidden="true" />
        <Braces :size="14" aria-hidden="true" />
        <span v-tooltip="t('serviceSettings.jsonHint')">{{ t("serviceSettings.json") }}</span>
        <a v-if="docs" v-tooltip="t('connections.docs')" :aria-label="t('connections.docs')" :href="docs" target="_blank" rel="noopener noreferrer" class="ai-icon-btn ai-sm" @click.stop><BookOpen /></a>
      </summary>
      <textarea class="ai-input ai-mono ai-json-text" spellcheck="false" rows="10" :value="text" :aria-label="t('serviceSettings.json')" :aria-invalid="!!jsonError" v-bind="NO_AUTOFILL" @input="onJson(($event.target as HTMLTextAreaElement).value)" />
      <p v-if="jsonError" class="ai-card-error" role="alert">{{ jsonError }}</p>
      <p v-else-if="message('')" class="ai-card-error" role="alert">{{ message("") }}</p>
    </details>
  </div>
</template>

<style>
.ai-service-settings {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.ai-service-settings .ai-field {
  margin-top: 0;
}
.ai-use-title {
  display: block;
  margin-bottom: 4px;
  color: var(--vc-fg-strong);
  font-size: 12.5px;
  font-weight: 550;
}
.ai-use-fields {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.ai-use-field {
  display: flex;
  flex: 1 1 160px;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  color: var(--vc-fg-muted);
  font-size: 12px;
}
.ai-use-wide {
  flex-basis: 100%;
}
.ai-json > summary {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 28px;
  color: var(--vc-fg-strong);
  font-size: 12.5px;
  font-weight: 550;
  cursor: pointer;
  list-style: none;
}
.ai-json > summary::-webkit-details-marker {
  display: none;
}
.ai-json[open] > summary .ai-settings-chevron {
  transform: rotate(90deg);
}
.ai-json-text {
  height: auto;
  min-height: 160px;
  margin-top: 6px;
  padding: 8px 10px;
  line-height: 1.45;
  resize: vertical;
  white-space: pre;
}
.ai-input[aria-invalid="true"] {
  border-color: var(--vc-danger);
}
</style>
