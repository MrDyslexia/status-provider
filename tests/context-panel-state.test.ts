import { describe, expect, it, vi } from "vitest";
import { createContextPanelStore, createRefreshScheduler } from "../src/lib/context-panel-state.js";

describe("live refresh scheduler", () => {
  it("coalesces streaming events into one delayed refresh", () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const scheduler = createRefreshScheduler(500, run);
    scheduler.request("s1");
    vi.advanceTimersByTime(200);
    scheduler.request("s1");
    scheduler.request("s1");
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(run).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledWith("s1");
    // Continuous streaming keeps refreshing at the delay, not only at the end.
    scheduler.request("s1");
    vi.advanceTimersByTime(500);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("runs immediately after a completed response and cancels the pending refresh", () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const scheduler = createRefreshScheduler(500, run);
    scheduler.request("s1");
    scheduler.now("s1");
    expect(run).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1000);
    expect(run).toHaveBeenCalledOnce();
    scheduler.request("s1");
    scheduler.dispose();
    vi.advanceTimersByTime(1000);
    expect(run).toHaveBeenCalledOnce();
    scheduler.now("s1");
    expect(run).toHaveBeenCalledOnce();
  });
});

describe("context panel store", () => {
  it("keeps the latest result per session and ignores stale loads", async () => {
    let resolveFirst!: (value: unknown) => void;
    const load = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce({ status: "hidden" });
    const changed = vi.fn();
    const store = createContextPanelStore(load, changed);
    const first = store.refresh("s1");
    await store.refresh("s1");
    resolveFirst({ status: "ready" });
    await first;
    expect(store.get("s1")).toEqual({ status: "hidden" });
    expect(changed).toHaveBeenCalledOnce();
  });

  it("records a short error and clears it on success", async () => {
    const load = vi.fn()
      .mockRejectedValueOnce(new Error("rpc failed\nwith details"))
      .mockResolvedValueOnce({ status: "hidden" });
    const store = createContextPanelStore(load, vi.fn());
    await store.refresh("s1");
    expect(store.error("s1")).toBe("rpc failed with details");
    await store.refresh("s1");
    expect(store.error("s1")).toBeUndefined();
    store.dispose();
    expect(store.get("s1")).toBeUndefined();
  });
});
