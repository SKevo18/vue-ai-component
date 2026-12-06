<script setup lang="ts">
import { NO_AUTOFILL } from "../ui/autofill";

defineProps<{ label?: string; disabled?: boolean; ariaLabel?: string }>();
const model = defineModel<boolean>({ required: true });
</script>

<template>
  <label class="ai-switch" :class="{ 'ai-disabled': disabled }">
    <input v-model="model" type="checkbox" role="switch" :disabled="disabled" :aria-checked="model" :aria-label="ariaLabel" v-bind="NO_AUTOFILL" />
    <span class="ai-switch-track" aria-hidden="true" />
    <span v-if="label || $slots.default" class="ai-switch-label"><slot>{{ label }}</slot></span>
  </label>
</template>
