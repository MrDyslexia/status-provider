import { apportion, type ContextBreakdown } from "./context-estimate.js";
import { padLeft, padRight } from "./format-utils.js";

/**
 * Pure layout of the "Contexto de sesión" sidebar panel (about 38 columns, no wrapping).
 * Estimated numbers carry a `~` prefix; the real total never does.
 */

export type ContextView = "cat" | "tool";

export interface ContextPanelLine {
  readonly text: string;
  readonly kind: "header" | "summary" | "row" | "group" | "nested" | "others" | "stacked" | "empty";
  /** 0..1 share of the largest value in the view; drives color intensity. */
  readonly weight: number;
}

export interface ContextPanelOptions {
  readonly view: ContextView;
  readonly collapsed: boolean;
  /** Model context window; the summary omits the ratio without it. */
  readonly limit?: number;
  readonly width?: number;
}

const TITLE = "Contexto de sesión";
const TOP = 5;
const SUMMARY_BAR = 10;
const NUMBER_WIDTH = 6;
const PERCENT_WIDTH = 4;
const STACK_CHARS = ["▓", "▒", "░"] as const;

export function formatContextTokens(count: number): string {
  const n = Math.max(0, Math.round(count));
  if (n < 1000) return String(n);
  if (n < 1_000_000) {
    const k = n / 1000;
    if (k < 99.95) return `${k.toFixed(1)}k`;
    const rounded = Math.round(k);
    return rounded >= 1000 ? "1.0M" : `${rounded}k`;
  }
  return `${(n / 1_000_000).toFixed(1)}M`;
}

const estimate = (count: number) => `~${formatContextTokens(count)}`;

/** Panel total: the real total without `~`, or the raw estimate with `~` when nothing was measured. */
export function formatContextTotal(breakdown: Pick<ContextBreakdown, "total" | "realTotal">): string {
  return breakdown.realTotal === undefined ? estimate(breakdown.total) : formatContextTokens(breakdown.realTotal);
}

export function nextContextView(view: ContextView): ContextView {
  return view === "cat" ? "tool" : "cat";
}

export interface ContextHeaderSegment {
  readonly text: string;
  readonly view?: ContextView;
  readonly active: boolean;
}

/** Header parts: the arrow/title toggles collapse; `Cat`/`Tool` segments select the view. */
export function getContextPanelHeader(state: { view: ContextView; collapsed: boolean }) {
  const segments: ContextHeaderSegment[] = [
    { text: "[", active: false },
    { text: "Cat", view: "cat", active: state.view === "cat" },
    { text: "|", active: false },
    { text: "Tool", view: "tool", active: state.view === "tool" },
    { text: "]", active: false },
  ];
  return { arrow: state.collapsed ? "▶" : "▼", title: TITLE, segments };
}

/** Keep the largest `n` non-zero items and fold the rest into one "Otros" entry. */
export function topWithOthers<T>(items: readonly T[], value: (item: T) => number, n: number) {
  const sorted = items.filter((item) => value(item) > 0).sort((a, b) => value(b) - value(a));
  const rest = sorted.slice(n);
  return {
    top: sorted.slice(0, n),
    others: rest.length ? { count: rest.length, value: rest.reduce((sum, item) => sum + value(item), 0) } : undefined,
  };
}

/** One bar that splits `width` cells between the values, alternating shades per segment. */
export function stackedBar(values: readonly number[], width: number): string {
  const cells = apportion(values, width);
  if (cells.every((cell) => cell === 0)) return "░".repeat(width);
  return cells.filter((cell) => cell > 0).map((cell, index) => STACK_CHARS[index % STACK_CHARS.length]!.repeat(cell)).join("");
}

export interface Rgba { r: number; g: number; b: number; a: number }

/** Linear mix from `from` (t = 0) to `to` (t = 1), used for the single-color intensity scale. */
export function mixColor(from: Rgba, to: Rgba, t: number): Rgba {
  const k = Math.min(1, Math.max(0, t));
  const mix = (a: number, b: number) => a + (b - a) * k;
  return { r: mix(from.r, to.r), g: mix(from.g, to.g), b: mix(from.b, to.b), a: mix(from.a, to.a) };
}

const fillBar = (value: number, max: number, width: number) => {
  const filled = max > 0 ? Math.min(width, Math.max(0, Math.round((value / max) * width))) : 0;
  return "█".repeat(filled) + "░".repeat(width - filled);
};

const fit = (text: string, width: number) => (text.length > width ? `${text.slice(0, width - 1)}…` : padRight(text, width));

export function renderContextPanel(breakdown: ContextBreakdown, options: ContextPanelOptions): ContextPanelLine[] {
  const width = options.width ?? 38;
  const header = getContextPanelHeader(options);
  const headLeft = `${header.arrow} ${header.title}`;
  const used = breakdown.realTotal ?? breakdown.total;
  const usedText = formatContextTotal(breakdown);

  if (options.collapsed) {
    return [
      { kind: "header", weight: 1, text: `${headLeft}${padLeft(usedText, Math.max(1, width - headLeft.length))}` },
      { kind: "stacked", weight: 1, text: `  ${stackedBar(breakdown.categories.map((item) => item.tokens), width - 2)}` },
    ];
  }

  const switchText = header.segments.map((segment) => segment.text).join("");
  const lines: ContextPanelLine[] = [
    { kind: "header", weight: 1, text: `${padRight(headLeft, Math.max(headLeft.length + 1, width - switchText.length))}${switchText}` },
  ];
  if (options.limit && options.limit > 0) {
    const percent = Math.round((used / options.limit) * 100);
    lines.push({
      kind: "summary", weight: 1,
      text: `  ${usedText} / ${formatContextTokens(options.limit)}  ${fillBar(Math.min(used, options.limit), options.limit, SUMMARY_BAR)}  ${percent}%`,
    });
  } else {
    lines.push({ kind: "summary", weight: 1, text: `  ${usedText}` });
  }

  const denominator = breakdown.total > 0 ? breakdown.total : 1;
  const tail = (value: number) =>
    `${padLeft(estimate(value), NUMBER_WIDTH)} ${padLeft(`${Math.round((value / denominator) * 100)}%`, PERCENT_WIDTH)}`;
  const barWidth = (labelWidth: number) => Math.max(1, width - (2 + labelWidth + 1 + 1 + NUMBER_WIDTH + 1 + PERCENT_WIDTH));

  if (options.view === "cat") {
    const { top, others } = topWithOthers(breakdown.categories, (item) => item.tokens, TOP);
    if (!top.length) return [...lines, { kind: "empty", weight: 0, text: "  Sin datos todavía" }];
    const othersLabel = others ? `Otros (${others.count})` : "";
    const labelWidth = Math.min(16, Math.max(othersLabel.length, ...top.map((item) => item.label.length)));
    const bars = barWidth(labelWidth);
    const max = top[0]!.tokens;
    for (const item of top) {
      lines.push({
        kind: "row", weight: item.tokens / max,
        text: `  ${fit(item.label, labelWidth)} ${fillBar(item.tokens, max, bars)} ${tail(item.tokens)}`,
      });
    }
    if (others) {
      lines.push({
        kind: "others", weight: others.value / max,
        text: `  ${fit(othersLabel, labelWidth)} ${" ".repeat(bars)} ${tail(others.value)}`,
      });
    }
    return lines;
  }

  const groupTotal = (tool: ContextBreakdown["tools"][number]) => tool.definition + tool.results;
  const { top, others } = topWithOthers(breakdown.tools, groupTotal, TOP);
  if (!top.length) return [...lines, { kind: "empty", weight: 0, text: "  Sin herramientas todavía" }];
  const othersLabel = others ? `Otros (${others.count})` : "";
  const labelWidth = Math.min(16, Math.max(12, othersLabel.length, ...top.map((tool) => tool.name.length)));
  const bars = barWidth(labelWidth);
  const maxGroup = groupTotal(top[0]!);
  const maxNested = Math.max(...top.flatMap((tool) => [tool.definition, tool.results]));
  for (const tool of top) {
    lines.push({
      kind: "group", weight: groupTotal(tool) / maxGroup,
      text: `  ${fit(tool.name, labelWidth)} ${" ".repeat(bars)} ${tail(groupTotal(tool))}`,
    });
    for (const [label, value] of [["definición", tool.definition], ["resultados", tool.results]] as const) {
      if (value <= 0) continue;
      lines.push({
        kind: "nested", weight: value / maxNested,
        text: `    ${fit(label, labelWidth - 2)} ${fillBar(value, maxNested, bars)} ${tail(value)}`,
      });
    }
  }
  if (others) {
    lines.push({
      kind: "others", weight: others.value / maxGroup,
      text: `  ${fit(othersLabel, labelWidth)} ${" ".repeat(bars)} ${tail(others.value)}`,
    });
  }
  return lines;
}
