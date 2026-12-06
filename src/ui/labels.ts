import { PLAN_TOOL } from "../core/plan";
import { READ_TOOL } from "../core/pruning";
import type { Usage } from "../core/types";
import { IMAGE_TOOL } from "../harness/media";
import type { Translate } from "../i18n";

export function toolLabel(name: string, t: Translate, title?: string): string {
  if (name === READ_TOOL) return t("tool.read");
  if (name === PLAN_TOOL) return t("tool.plan");
  if (name === IMAGE_TOOL) return t("tool.image");
  if (title) return title;
  const words = name.replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** empty strings and nulls are shown, since a call may clear a field with them */
export function argRows(args: Record<string, unknown>): { key: string; value: string; long: boolean }[] {
  return Object.entries(args)
    .filter(([, v]) => v !== undefined)
    .map(([key, v]) => {
      const value = typeof v === "string" && v !== "" ? v : JSON.stringify(v, null, 2);
      return { key, value, long: value.length > 80 || value.includes("\n") };
    });
}

export function compactNumber(n: number, locale: string): string {
  return new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }).format(n);
}

/** input and output token counts, each its own label */
export function usageParts(usage: Usage, t: Translate, locale: string): [string, string] {
  const input = compactNumber(usage.input, locale);
  const inPart = usage.cached ? t("usageInCached", { input, cached: compactNumber(usage.cached, locale) }) : t("usageIn", { input });
  return [inPart, t("usageOut", { output: compactNumber(usage.output, locale) })];
}

/** one line for plain-text places such as tooltips, "1.2K in and 48 out" */
export function usageText(usage: Usage, t: Translate, locale: string): string {
  return new Intl.ListFormat(locale, { type: "conjunction" }).format(usageParts(usage, t, locale));
}

export function toolList(names: string[], t: Translate, locale: string, titles: Record<string, string> = {}): string {
  return new Intl.ListFormat(locale, { type: "conjunction" }).format(names.map((n) => toolLabel(n, t, titles[n])));
}

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
  ["second", 1000],
];

/** an instant relative to now, for example "5 minutes ago" or "in 2 hours" */
export function relativeTime(iso: string, locale: string, now = Date.now()): string {
  const diff = Date.parse(iso) - now;
  if (Number.isNaN(diff)) return "";
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  for (const [unit, ms] of UNITS) if (Math.abs(diff) >= ms || unit === "second") return format.format(Math.round(diff / ms), unit);
  return "";
}
