<script setup lang="ts">
import { Eye, EyeOff, Server, Trash2, X } from "@lucide/vue";
import { reactive, ref } from "vue";
import type { KeyStatus } from "../backend/services";
import { errorText } from "../core/types";
import type { Translate } from "../i18n";
import { NO_AUTOFILL } from "../ui/autofill";
import { relativeTime } from "../ui/labels";
import { vTooltip } from "../ui/tooltip";
import AiSwitch from "./AiSwitch.vue";

/** one key of a list, the secret masked */
export interface KeyRow {
  id: string;
  label: string;
  hint: string;
  enabled: boolean;
  status: KeyStatus;
  /** the environment variable of a read-only server key */
  env?: string;
  /** added here and not saved yet */
  pending?: boolean;
}

const props = defineProps<{
  keys: KeyRow[];
  t: Translate;
  locale: string;
  busy?: boolean;
  /** a message by key id */
  errors?: Record<string, string>;
  /** adds a key. A rejection shows its message and keeps the form filled. */
  add?: (secret: string, label: string) => Promise<void> | void;
  /** clears a key's limit for `model`, or all its limits without one. A rejection shows its message at the key. */
  clear?: (id: string, model?: string) => Promise<void>;
}>();
const emit = defineEmits<{ toggle: [id: string, enabled: boolean]; remove: [id: string] }>();

/** the limit being cleared, as `id` or `id model` */
const clearing = ref("");
const clearErrors = reactive<Record<string, string>>({});

async function clearLimit(id: string, model?: string) {
  if (!props.clear || clearing.value) return;
  clearing.value = model ? `${id} ${model}` : id;
  clearErrors[id] = "";
  try {
    await props.clear(id, model);
  } catch (e) {
    clearErrors[id] = errorText(e);
  } finally {
    clearing.value = "";
  }
}

const label = ref("");
const secret = ref("");
const visible = ref(false);
const adding = ref(false);
const addError = ref("");

function health(k: KeyRow, now = Date.now()): { tone: string; text: string; time: string } {
  const { state, at, until } = k.status;
  const time = at ? relativeTime(at, props.locale, now) : "";
  if (state === "ok") return { tone: "ok", text: props.t("keys.ok"), time };
  if (state === "invalid") return { tone: "bad", text: props.t("keys.invalid"), time };
  if (state === "limited") {
    if (until && Date.parse(until) > now) return { tone: "warn", text: props.t("keys.limited", { time: relativeTime(until, props.locale, now) }), time: "" };
    return { tone: "ok", text: props.t("keys.limitEnded"), time };
  }
  return { tone: "idle", text: props.t("keys.unused"), time: "" };
}

const detail = (k: KeyRow) => [k.status.code, k.status.reason].filter(Boolean).join(": ");

/** the model limits of a key that still hold, the soonest first */
function limits(k: KeyRow, now = Date.now()) {
  return Object.entries(k.status.models ?? {})
    .filter(([, limit]) => Date.parse(limit.until) > now)
    .toSorted(([, a], [, b]) => Date.parse(a.until) - Date.parse(b.until))
    .map(([model, limit]) => ({ model, time: relativeTime(limit.until, props.locale, now), detail: [limit.code, limit.reason].filter(Boolean).join(": ") }));
}

async function submit() {
  if (!props.add || adding.value || !secret.value.trim()) return;
  adding.value = true;
  addError.value = "";
  try {
    await props.add(secret.value.trim(), label.value.trim());
    secret.value = "";
    label.value = "";
    visible.value = false;
  } catch (e) {
    addError.value = props.t("errors.rejectedKey", { message: errorText(e) });
  } finally {
    adding.value = false;
  }
}
</script>

<template>
  <div class="ai-key-list">
    <ul v-if="keys.length" class="ai-keys">
      <li v-for="k in keys" :key="k.id" class="ai-key" :class="{ 'ai-key-off': !k.enabled }">
        <div class="ai-key-main">
          <div class="ai-key-head">
            <span class="ai-key-label ai-truncate">{{ k.label || k.hint }}</span>
            <span v-if="k.label" class="ai-key-hint ai-mono">{{ k.hint }}</span>
          </div>
          <div class="ai-key-meta">
            <span v-if="k.pending" class="ai-health ai-health-idle">{{ t("keys.pending") }}</span>
            <template v-else>
              <span v-tooltip="detail(k) || null" class="ai-health" :class="`ai-health-${health(k).tone}`" :tabindex="detail(k) ? 0 : undefined">{{ health(k).text }}</span>
              <button v-if="clear && health(k).tone === 'warn'" v-tooltip="t('keys.clearLimit')" :aria-label="t('keys.clearLimit')" type="button" class="ai-icon-btn ai-sm ai-clear-limit" :disabled="busy || !!clearing" @click="clearLimit(k.id)">
                <span v-if="clearing === k.id" class="ai-spinner" /><X v-else />
              </button>
              <span v-if="health(k).time" class="ai-key-time">{{ health(k).time }}</span>
            </template>
            <span v-if="k.env" v-tooltip="t('keys.env', { name: k.env })" :aria-label="t('keys.env', { name: k.env })" role="img" class="ai-key-env" tabindex="0"><Server :size="13" aria-hidden="true" /></span>
          </div>
          <ul v-if="!k.pending && limits(k).length" class="ai-key-limits">
            <li v-for="l in limits(k)" :key="l.model" v-tooltip="l.detail || null" :tabindex="l.detail ? 0 : undefined">
              <span class="ai-key-limit-model ai-mono ai-truncate">{{ l.model }}</span>
              <span class="ai-key-limit-time">{{ t("keys.modelLimited", { time: l.time }) }}</span>
              <button v-if="clear" v-tooltip="t('keys.clearLimit')" :aria-label="t('keys.clearLimit')" type="button" class="ai-icon-btn ai-sm ai-clear-limit" :disabled="busy || !!clearing" @click="clearLimit(k.id, l.model)">
                <span v-if="clearing === `${k.id} ${l.model}`" class="ai-spinner" /><X v-else />
              </button>
            </li>
          </ul>
          <p v-if="k.status.state === 'invalid' && k.status.reason" class="ai-key-reason">{{ k.status.reason }}</p>
          <p v-if="errors?.[k.id]" class="ai-card-error" role="alert">{{ errors[k.id] }}</p>
          <p v-if="clearErrors[k.id]" class="ai-card-error" role="alert">{{ clearErrors[k.id] }}</p>
        </div>
        <AiSwitch :model-value="k.enabled" :aria-label="t('keys.enabled')" :disabled="busy" @update:model-value="emit('toggle', k.id, $event)" />
        <button v-if="!k.env" v-tooltip="t('keys.remove')" :aria-label="t('keys.remove')" type="button" class="ai-icon-btn" :disabled="busy" @click="emit('remove', k.id)"><Trash2 /></button>
      </li>
    </ul>
    <p v-else class="ai-settings-hint ai-keys-empty">{{ t("keys.none") }}</p>
    <form v-if="add" class="ai-key-add" v-bind="NO_AUTOFILL" @submit.prevent="submit">
      <input v-model="label" type="text" class="ai-input ai-key-add-label" maxlength="80" :placeholder="t('keys.labelPlaceholder')" :aria-label="t('keys.label')" :disabled="adding || busy" v-bind="NO_AUTOFILL" />
      <div class="ai-paste ai-key-add-secret">
        <!-- a text input masked by CSS, so browsers do not take it for a password field -->
        <input
          v-model="secret"
          type="text"
          class="ai-input ai-mono"
          :class="{ 'ai-masked': !visible && secret }"
          maxlength="512"
          :placeholder="t('keys.secretPlaceholder')"
          :aria-label="t('keys.secretPlaceholder')"
          spellcheck="false"
          autocapitalize="off"
          :disabled="adding || busy"
          v-bind="NO_AUTOFILL"
        />
        <button v-tooltip="visible ? t('connections.hideKey') : t('connections.showKey')" type="button" class="ai-icon-btn" :aria-label="visible ? t('connections.hideKey') : t('connections.showKey')" :aria-pressed="visible" @click="visible = !visible">
          <EyeOff v-if="visible" /><Eye v-else />
        </button>
        <button type="submit" class="ai-btn ai-sm" :disabled="adding || busy || !secret.trim()">
          <span v-if="adding" class="ai-spinner" />{{ adding ? t("keys.adding") : t("keys.add") }}
        </button>
      </div>
      <p v-if="addError" class="ai-card-error" role="alert">{{ addError }}</p>
    </form>
  </div>
</template>

<style>
.ai-keys {
  display: flex;
  flex-direction: column;
  margin: 0;
  padding: 0;
  list-style: none;
}
.ai-key {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 8px 0;
}
.ai-key + .ai-key {
  border-top: 1px solid var(--vc-border);
}
.ai-key-main {
  flex: 1;
  min-width: 0;
}
.ai-key-off .ai-key-head {
  opacity: 0.6;
}
.ai-key-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 8px;
  min-width: 0;
}
.ai-key-label {
  color: var(--vc-fg-strong);
  font-weight: 550;
}
.ai-key-hint {
  color: var(--vc-fg-muted);
  font-size: 12px;
}
.ai-key-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  margin-top: 3px;
  font-size: 12px;
}
.ai-health {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 7px;
  border-radius: 999px;
  font-weight: 550;
}
.ai-health-ok {
  background: color-mix(in srgb, var(--vc-success) 14%, transparent);
  color: var(--vc-success);
}
.ai-health-bad {
  background: var(--vc-danger-soft);
  color: var(--vc-danger);
}
.ai-health-warn {
  background: var(--vc-warning-soft);
  color: var(--vc-warning);
}
.ai-health-idle {
  background: var(--vc-bg-muted);
  color: var(--vc-fg-muted);
}
.ai-key-time {
  color: var(--vc-fg-faint);
}
.ai-key-env {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border-radius: 4px;
  color: var(--vc-fg-muted);
  font-family: var(--vc-font-mono);
  font-size: 11.5px;
  overflow-wrap: anywhere;
}
.ai-key-limits {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 5px 0 0;
  padding: 0;
  list-style: none;
  font-size: 12px;
}
.ai-key-limits li {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0 8px;
  width: fit-content;
  max-width: 100%;
  border-radius: 4px;
}
.ai-key-limit-model {
  max-width: 100%;
  color: var(--vc-fg-strong);
  font-size: 11.5px;
}
.ai-key-limit-time {
  color: var(--vc-warning);
}
.ai-icon-btn.ai-clear-limit {
  width: 20px;
  height: 20px;
  align-self: center;
}
.ai-icon-btn.ai-clear-limit svg,
.ai-clear-limit .ai-spinner {
  width: 12px;
  height: 12px;
}
.ai-key-reason {
  margin: 4px 0 0;
  color: var(--vc-danger);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.ai-keys-empty {
  margin: 4px 0 0;
}
.ai-key-add {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.ai-key-add-label {
  flex: 1 1 140px;
}
.ai-key-add-secret {
  flex: 3 1 260px;
  margin-top: 0;
  min-width: 0;
}
.ai-key-add .ai-card-error {
  flex-basis: 100%;
  margin-top: 0;
}
</style>
