import { describe, expect, it, vi } from "vitest";
import { createReportState } from "../src/lib/v2-report-state.js";

describe("private report state", () => {
  it("keeps reports separate per session and discards stale responses", async () => {
    const pending: Array<(text: string) => void> = [];
    const fetch = vi.fn(() => new Promise<string>((resolve) => pending.push(resolve)));
    const changed = vi.fn();
    const state = createReportState(fetch, changed);
    const first = state.load("session-a", "status", "");
    const newer = state.load("session-a", "tokens_today", "");
    const other = state.load("session-b", "status", "");
    pending[1]!("new");
    pending[2]!("other");
    pending[0]!("old");
    await Promise.all([first, newer, other]);
    expect(state.get("session-a")).toEqual({ status: "ready", text: "new" });
    expect(state.get("session-b")).toEqual({ status: "ready", text: "other" });
    state.dispose();
  });

  it("surfaces errors and ignores responses after disposal", async () => {
    let resolve!: (value: string) => void;
    const fetch = vi.fn()
      .mockRejectedValueOnce(new Error("not available"))
      .mockImplementationOnce(() => new Promise<string>((done) => { resolve = done; }));
    const changed = vi.fn();
    const state = createReportState(fetch, changed);
    await state.load("session-a", "status", "");
    expect(state.get("session-a")).toEqual({ status: "error", message: "not available" });
    const pending = state.load("session-b", "status", "");
    state.dispose();
    const calls = changed.mock.calls.length;
    resolve("late");
    await pending;
    expect(state.get("session-b")).toBeUndefined();
    expect(changed).toHaveBeenCalledTimes(calls);
  });

  it("shows a server-pushed report and lets it supersede a pending load", async () => {
    let resolve!: (value: string) => void;
    const changed = vi.fn();
    const state = createReportState(() => new Promise<string>((done) => { resolve = done; }), changed);
    const pending = state.load("session-a", "status", "");
    state.show("session-a", "tool report");
    expect(state.get("session-a")).toEqual({ status: "ready", text: "tool report" });
    resolve("stale");
    await pending;
    expect(state.get("session-a")).toEqual({ status: "ready", text: "tool report" });
    expect(state.get("session-b")).toBeUndefined();
    state.dispose();
    state.show("session-a", "late");
    expect(state.get("session-a")).toBeUndefined();
  });
});
