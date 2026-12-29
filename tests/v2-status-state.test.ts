import { describe, expect, it, vi } from "vitest";
import {
  createStatusSurfaceState,
  getHomeCompactText,
  getStatusCompactText,
  getStatusSidebarLines,
  getStatusSidebarView,
  parseCompactStatus,
  parseStatusSurfaces,
} from "../src/lib/v2-status-state.js";
import { SESSION_TOKEN_SECTION_HEADING } from "../src/lib/session-tokens-format.js";

const result = (text: string) => ({
  sidebar: { status: "ready" as const, lines: [text] },
  compact: { status: "ready" as const, text },
  showSessionTimer: false,
});

describe("V2 status surface state", () => {
  it("isolates sessions and ignores an older response for the same session", async () => {
    const pending: Array<(value: ReturnType<typeof result>) => void> = [];
    const load = vi.fn(() => new Promise<ReturnType<typeof result>>((resolve) => pending.push(resolve)));
    const changed = vi.fn();
    const state = createStatusSurfaceState(load, changed);
    const old = state.refresh("a");
    const next = state.refresh("a");
    const other = state.refresh("b");
    pending[1]!(result("new"));
    pending[2]!(result("other"));
    pending[0]!(result("old"));
    await Promise.all([old, next, other]);
    expect(state.get("a")?.sidebar.lines).toEqual(["new"]);
    expect(state.get("b")?.sidebar.lines).toEqual(["other"]);
    state.dispose();
  });

  it("does not update UI after disposal", async () => {
    let resolve!: (value: ReturnType<typeof result>) => void;
    const changed = vi.fn();
    const state = createStatusSurfaceState(() => new Promise((done) => { resolve = done; }), changed);
    const pending = state.refresh("a");
    state.dispose();
    const count = changed.mock.calls.length;
    resolve(result("late"));
    await pending;
    expect(changed).toHaveBeenCalledTimes(count);
    expect(state.get("a")).toBeUndefined();
  });

  it("records a load error and shows it instead of a permanent loading line", async () => {
    const changed = vi.fn();
    const load = vi.fn()
      .mockRejectedValueOnce(new Error("rpc unavailable\nstack"))
      .mockResolvedValueOnce(result("ok"));
    const state = createStatusSurfaceState(load, changed);
    await state.refresh("a");
    expect(changed).toHaveBeenCalledOnce();
    expect(state.error("a")).toBe("rpc unavailable stack");
    expect(getStatusSidebarLines(state.get("a"), state.error("a"))).toEqual(["Error: rpc unavailable stack"]);
    expect(getStatusCompactText(state.get("a"), state.error("a"))).toBe("Error: rpc unavailable stack");
    await state.refresh("a");
    expect(state.error("a")).toBeUndefined();
    expect(getStatusSidebarLines(state.get("a"), state.error("a"))).toEqual(["ok"]);
    expect(getStatusSidebarLines(undefined, undefined)).toEqual(["Loading…"]);
    state.dispose();
  });

  it("validates the status RPC output shape", () => {
    const valid = {
      sidebar: { status: "ready", lines: ["a"] },
      compact: { status: "ready", text: "t" },
      showSessionTimer: true,
    };
    expect(parseStatusSurfaces(valid)).toEqual(valid);
    expect(parseStatusSurfaces({ ...valid, compact: { status: "disabled" } }).compact).toEqual({ status: "disabled" });
    for (const invalid of [
      null,
      { ...valid, sidebar: { status: "bogus", lines: [] } },
      { ...valid, sidebar: { status: "ready", lines: [1] } },
      { ...valid, compact: { status: "ready" } },
      { ...valid, showSessionTimer: "yes" },
    ]) {
      expect(() => parseStatusSurfaces(invalid)).toThrow("Invalid status response");
    }
  });

  it("builds the V1 sidebar layout: bold Status header, right-aligned timer, per-line tones, blank lines kept", () => {
    const surfaces = {
      sidebar: { status: "ready" as const, lines: ["Claude 5h  ████  75%", "", SESSION_TOKEN_SECTION_HEADING, "45 in  4 out"] },
      compact: { status: "disabled" as const },
      showSessionTimer: true,
    };
    expect(getStatusSidebarView(surfaces, undefined, "12m 03s")).toEqual({
      visible: true,
      title: "Status",
      timer: "12m 03s",
      lines: [
        { text: "Claude 5h  ████  75%", tone: "muted" },
        { text: " ", tone: "muted" },
        { text: SESSION_TOKEN_SECTION_HEADING, tone: "text" },
        { text: "45 in  4 out", tone: "muted" },
      ],
    });
    expect(getStatusSidebarView(surfaces, undefined, "").timer).toBe("");
    expect(getStatusSidebarView({ ...surfaces, sidebar: { status: "disabled", lines: [] } }, undefined, "").visible).toBe(false);
    expect(getStatusSidebarView(undefined, "boom", "")).toEqual({
      visible: true, title: "Status", timer: "", lines: [{ text: "Error: boom", tone: "muted" }],
    });
    expect(getStatusSidebarView(undefined, undefined, "").lines).toEqual([{ text: "Loading…", tone: "muted" }]);
  });

  it("validates the home RPC output and renders the home line with load errors", () => {
    expect(parseCompactStatus({ status: "ready", text: "Claude 75%" })).toEqual({ status: "ready", text: "Claude 75%" });
    expect(parseCompactStatus({ status: "disabled" })).toEqual({ status: "disabled" });
    for (const invalid of [null, [], { status: "ready" }, { status: "bogus" }, { status: "loading", text: 1 }]) {
      expect(() => parseCompactStatus(invalid)).toThrow("Invalid home status response");
    }
    expect(getHomeCompactText({ status: "ready", text: "Claude 75%" }, undefined)).toBe("Claude 75%");
    expect(getHomeCompactText(undefined, undefined)).toBe("Status loading…");
    expect(getHomeCompactText(undefined, "rpc down")).toBe("Error: rpc down");
    expect(getHomeCompactText({ status: "disabled" }, "rpc down")).toBe("");
  });

  it("holds any surface shape (home line) with the same stale/error rules", async () => {
    const state = createStatusSurfaceState(
      async () => ({ status: "ready" as const, text: "home" }),
      vi.fn(),
    );
    await state.refresh("home");
    expect(state.get("home")).toEqual({ status: "ready", text: "home" });
    state.dispose();
  });

  it("records RPC failure objects that are not Error instances", async () => {
    const state = createStatusSurfaceState(
      () => Promise.reject({ type: "rpc.internal", message: "boom" }),
      vi.fn(),
    );
    await state.refresh("a");
    expect(state.error("a")).toBe("boom");
    state.dispose();
  });
});
