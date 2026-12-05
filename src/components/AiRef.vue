<script setup lang="ts">
import type { ResourceRef } from "../core/entries";
import { chipIcon } from "../ui/composables";
import { hasSize, sizeLabel } from "../ui/refs";
import { vTooltip } from "../ui/tooltip";

defineProps<{ item: ResourceRef }>();
</script>

<template>
  <button v-tooltip="item.uri" type="button" class="ai-chip ai-ref">
    <component :is="chipIcon(item.icon, item.uri)" aria-hidden="true" />
    <span class="ai-truncate">{{ item.label }}</span>
    <span v-if="hasSize(item.size)" class="ai-ref-size">{{ sizeLabel(item.size) }}</span>
  </button>
</template>

<style>
/* a reference among text, in the composer (made by ui/refs.ts) and in sent messages */
.ai-chip.ai-ref {
  gap: 4px;
  max-width: min(220px, 100%);
  height: 1.45em;
  margin: 0 1px;
  padding: 0 6px;
  border: 0;
  border-radius: 5px;
  font: inherit;
  font-size: 12px;
  line-height: 1;
  vertical-align: -0.35em;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  -webkit-user-select: none;
}
.ai-chip.ai-ref:hover {
  background: var(--vc-bg-active);
  color: var(--vc-fg-strong);
}
.ai-chip.ai-ref svg {
  width: 12px;
  height: 12px;
  flex: none;
  color: var(--vc-fg-muted);
}
.ai-ref-size {
  flex: none;
  color: var(--vc-fg-muted);
  font-size: 10px;
}
.ai-chip.ai-ref-pending {
  color: var(--vc-fg-muted);
  cursor: default;
}
.ai-ref-pending .ai-spinner {
  width: 10px;
  height: 10px;
}
</style>
