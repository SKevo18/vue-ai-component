import type { AiModel } from "../backend/types";

/** a suggestion of an input, the value it fills in with an optional label */
export type InputSuggestion = string | { value: string; label?: string };

const suggestionValue = (s: InputSuggestion) => (typeof s === "string" ? s : s.value);

/**
 * the first suggestion that starts with `value`, ignoring case, for Tab completion. Null when there is nothing to
 * complete: an empty value, no match, or a value that already is the suggestion.
 */
export function completeSuggestion(value: string, suggestions: readonly InputSuggestion[]): string | null {
  const typed = value.trim().toLowerCase();
  if (!typed) return null;
  for (const s of suggestions) {
    const candidate = suggestionValue(s);
    if (candidate.toLowerCase().startsWith(typed)) return candidate === value ? null : candidate;
  }
  return null;
}

/** the voices a provider published for `model` in a model list, empty when it published none */
export function speechVoices(models: readonly AiModel[] | undefined, model: string): string[] {
  return models?.find((m) => m.id === model)?.voices ?? [];
}
