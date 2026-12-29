import { describe, expect, it } from "vitest";
import {
  formatContextTokens,
  getContextPanelHeader,
  mixColor,
  nextContextView,
  renderContextPanel,
  topWithOthers,
} from "../src/lib/context-panel-format.js";
import type { ContextBreakdown } from "../src/lib/context-estimate.js";

const categories = [
  { id: "system", label: "System prompt", tokens: 12400 },
  { id: "tools", label: "Tools / MCPs", tokens: 9800 },
  { id: "skills", label: "Skills", tokens: 6100 },
  { id: "user", label: "Mensajes usuario", tokens: 2300 },
  { id: "responses", label: "Respuestas", tokens: 8700 },
  { id: "results", label: "Resultados tool", tokens: 31900 },
] as ContextBreakdown["categories"];

const tools = [
  { name: "bash", definition: 1100, results: 9800 },
  { name: "read", definition: 800, results: 14200 },
  { name: "context7", definition: 6400, results: 0 },
  { name: "grep", definition: 300, results: 4100 },
  { name: "edit", definition: 500, results: 2700 },
  { name: "glob", definition: 200, results: 0 },
  { name: "write", definition: 400, results: 100 },
];

const real: ContextBreakdown = { categories, tools, total: 71200, realTotal: 71200 };
const estimatedOnly: ContextBreakdown = { categories, tools, total: 71200 };
const text = (breakdown: ContextBreakdown, view: "cat" | "tool", collapsed = false, limit: number | undefined = 131072) =>
  renderContextPanel(breakdown, { view, collapsed, limit, width: 38 }).map((line) => line.text);

describe("token formatting", () => {
  it("uses compact k/M units", () => {
    expect(formatContextTokens(512)).toBe("512");
    expect(formatContextTokens(2300)).toBe("2.3k");
    expect(formatContextTokens(71200)).toBe("71.2k");
    expect(formatContextTokens(99960)).toBe("100k");
    expect(formatContextTokens(131072)).toBe("131k");
    expect(formatContextTokens(1_250_000)).toBe("1.3M");
  });
});

describe("category view", () => {
  it("renders header, real summary and top 5 rows plus Otros within 38 columns", () => {
    expect(text(real, "cat")).toEqual([
      "▼ Contexto de sesión        [Cat|Tool]",
      "  71.2k / 131k  █████░░░░░  54%",
      "  Resultados tool ████████ ~31.9k  45%",
      "  System prompt   ███░░░░░ ~12.4k  17%",
      "  Tools / MCPs    ██░░░░░░  ~9.8k  14%",
      "  Respuestas      ██░░░░░░  ~8.7k  12%",
      "  Skills          ██░░░░░░  ~6.1k   9%",
      "  Otros (1)                 ~2.3k   3%",
    ]);
    for (const line of text(real, "cat")) expect(line.length).toBeLessThanOrEqual(38);
  });

  it("prefixes ~ only on estimated numbers", () => {
    const [, summary, ...rows] = text(real, "cat");
    expect(summary).not.toContain("~");
    for (const row of rows) expect(row).toMatch(/ ~\d/);
    expect(text(estimatedOnly, "cat")[1]).toBe("  ~71.2k / 131k  █████░░░░░  54%");
  });

  it("shows the summary percent of the window and omits it without a limit", () => {
    expect(text({ ...real, total: 131072, realTotal: 131072 }, "cat")[1]).toBe("  131k / 131k  ██████████  100%");
    expect(renderContextPanel(real, { view: "cat", collapsed: false, width: 38 })[1]!.text).toBe("  71.2k");
  });

  it("weights rows by their share of the largest row", () => {
    const lines = renderContextPanel(real, { view: "cat", collapsed: false, limit: 131072, width: 38 });
    expect(lines[2]!.weight).toBe(1);
    expect(lines[3]!.weight).toBeCloseTo(12400 / 31900);
  });

  it("says when there is no data yet", () => {
    expect(text({ categories: categories.map((item) => ({ ...item, tokens: 0 })), tools: [], total: 0 }, "cat").slice(2))
      .toEqual(["  Sin datos todavía"]);
  });
});

describe("tool view", () => {
  it("groups each top-5 tool with nested definición/resultados lines and an Otros row", () => {
    const lines = text(real, "tool");
    expect(lines[0]).toBe("▼ Contexto de sesión        [Cat|Tool]");
    expect(lines.slice(2, 5)).toEqual([
      "  read                     ~15.0k  21%",
      "    definición █░░░░░░░░░░   ~800   1%",
      "    resultados ███████████ ~14.2k  20%",
    ]);
    const context7 = lines.indexOf("  context7                  ~6.4k   9%");
    expect(context7).toBeGreaterThan(4);
    expect(lines[context7 + 1]).toMatch(/^ {4}definición /);
    expect(lines[context7 + 2]).not.toMatch(/^ {4}resultados /);
    expect(lines.at(-1)).toBe("  Otros (2)                  ~700   1%");
    expect(lines.slice(2).filter((line) => /^ {2}\S/.test(line)).map((line) => line.trim().split(/\s+/)[0]))
      .toEqual(["read", "bash", "context7", "grep", "edit", "Otros"]);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(38);
  });
});

describe("collapsed panel", () => {
  it("shows the title and the summary line (used / window, bar, percent)", () => {
    expect(text(real, "cat", true)).toEqual([
      "▶ Contexto de sesión",
      "  71.2k / 131k  █████░░░░░  54%",
    ]);
    expect(text(estimatedOnly, "tool", true)).toEqual([
      "▶ Contexto de sesión",
      "  ~71.2k / 131k  █████░░░░░  54%",
    ]);
  });

  it("shows only the used total when the model window is unknown", () => {
    expect(renderContextPanel(real, { view: "cat", collapsed: true, width: 38 }).map((line) => line.text)).toEqual([
      "▶ Contexto de sesión",
      "  71.2k",
    ]);
  });
});

describe("view state helpers", () => {
  it("toggles views and exposes clickable header segments", () => {
    expect(nextContextView("cat")).toBe("tool");
    expect(nextContextView("tool")).toBe("cat");
    expect(getContextPanelHeader({ view: "tool", collapsed: true })).toEqual({
      arrow: "▶",
      title: "Contexto de sesión",
      segments: [
        { text: "[", active: false },
        { text: "Cat", view: "cat", active: false },
        { text: "|", active: false },
        { text: "Tool", view: "tool", active: true },
        { text: "]", active: false },
      ],
    });
  });

  it("keeps the top N and folds the rest", () => {
    expect(topWithOthers([{ v: 1 }, { v: 5 }, { v: 3 }], (item) => item.v, 2)).toEqual({
      top: [{ v: 5 }, { v: 3 }], others: { count: 1, value: 1 },
    });
    expect(topWithOthers([{ v: 1 }, { v: 0 }], (item) => item.v, 5)).toEqual({ top: [{ v: 1 }], others: undefined });
  });

  it("mixes colors channel by channel", () => {
    expect(mixColor({ r: 0, g: 0, b: 1, a: 1 }, { r: 1, g: 0.5, b: 0, a: 1 }, 0.5)).toEqual({ r: 0.5, g: 0.25, b: 0.5, a: 1 });
  });
});
