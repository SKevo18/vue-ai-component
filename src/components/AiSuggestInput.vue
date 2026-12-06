<script setup lang="ts">
import { computed, useId } from "vue";
import { NO_AUTOFILL } from "../ui/autofill";
import { completeSuggestion, type InputSuggestion } from "../ui/suggest";

defineOptions({ inheritAttrs: false });

const props = withDefaults(defineProps<{ suggestions?: readonly InputSuggestion[]; placeholder?: string; id?: string; disabled?: boolean }>(), {
  suggestions: () => [],
  placeholder: undefined,
  id: undefined,
  disabled: false,
});
const model = defineModel<string>({ default: "" });
const listId = `ai-suggest-${useId()}`;
const options = computed(() => props.suggestions.map((s) => (typeof s === "string" ? { value: s, label: "" } : { value: s.value, label: s.label && s.label !== s.value ? s.label : "" })));

/** Tab completes a partial value to the first suggestion and keeps focus. With nothing to complete it moves on. */
function onKeydown(e: KeyboardEvent) {
  if (e.key !== "Tab" || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
  const done = completeSuggestion(model.value, props.suggestions);
  if (done === null) return;
  e.preventDefault();
  model.value = done;
}
</script>

<template>
  <input
    v-bind="{ ...$attrs, ...NO_AUTOFILL }"
    :id="id"
    :value="model"
    type="text"
    class="ai-input"
    spellcheck="false"
    autocapitalize="off"
    :placeholder="placeholder"
    :disabled="disabled"
    :list="options.length ? listId : undefined"
    @input="model = ($event.target as HTMLInputElement).value"
    @keydown="onKeydown"
  />
  <datalist v-if="options.length" :id="listId">
    <option v-for="o in options" :key="o.value" :value="o.value">{{ o.label }}</option>
  </datalist>
</template>
