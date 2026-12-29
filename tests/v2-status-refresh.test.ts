import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  STATUS_EVENT_REFRESH_DELAYS_MS,
  STATUS_MOUNT_RECOVERY_DELAYS_MS,
  classifyStatusRefreshEvent,
  createStatusRefreshController,
  routeStatusRefreshEvent,
} from "../src/lib/v2-status-refresh.js";

describe("V2 status refresh triggers", () => {
  it("keeps the V1 delays: event refresh at 150/600 ms and mount recovery at 500/1500/4000 ms", () => {
    expect([...STATUS_EVENT_REFRESH_DELAYS_MS]).toEqual([150, 600]);
    expect([...STATUS_MOUNT_RECOVERY_DELAYS_MS]).toEqual([500, 1_500, 4_000]);
  });

  it("keeps the existing immediate triggers", () => {
    for (const type of [
      "session.idle", "session.compaction.ended", "session.model.selected", "provider.updated", "integration.updated",
    ]) expect(classifyStatusRefreshEvent(type)).toBe("immediate");
  });

  it("maps the V1 message/session events to debounced V2 equivalents", () => {
    // message.updated, message.removed, session.updated, tui.session.select
    for (const type of [
      "session.step.ended", "session.usage.recorded", "session.execution.started", "session.synthetic",
      "session.revert.committed", "session.revert.cleared",
      "session.agent.selected", "session.metadata.updated", "session.execution.failed", "session.execution.interrupted",
      "session.viewed",
    ]) expect(classifyStatusRefreshEvent(type)).toBe("debounced");
  });

  it("ignores streaming deltas and unrelated events", () => {
    for (const type of ["session.text.delta", "session.tool.input.delta", "session.reasoning.delta", "session.created", "x"]) {
      expect(classifyStatusRefreshEvent(type)).toBeUndefined();
    }
  });

  it("routes events to the open session in the same location only", () => {
    const route = { type: "session" as const, sessionID: "s1" };
    const location = { directory: "/project" };
    expect(routeStatusRefreshEvent({ type: "session.step.ended", location, data: { sessionID: "s1" } }, route, "/project"))
      .toEqual({ key: "s1", kind: "session", mode: "debounced" });
    expect(routeStatusRefreshEvent({ type: "session.idle", location, data: { sessionID: "s1" } }, route, "/project"))
      .toEqual({ key: "s1", kind: "session", mode: "immediate" });
    expect(routeStatusRefreshEvent({ type: "provider.updated", location, data: {} }, route, "/project"))
      .toEqual({ key: "s1", kind: "session", mode: "immediate" });
    expect(routeStatusRefreshEvent({ type: "session.step.ended", location, data: { sessionID: "s2" } }, route, "/project"))
      .toBeUndefined();
    expect(routeStatusRefreshEvent({ type: "session.step.ended", location: { directory: "/other" }, data: { sessionID: "s1" } }, route, "/project"))
      .toBeUndefined();
    expect(routeStatusRefreshEvent({ type: "session.step.ended", data: { sessionID: "s1" } }, route, "/project"))
      .toBeUndefined();
    expect(routeStatusRefreshEvent({ type: "session.text.delta", location, data: { sessionID: "s1" } }, route, "/project"))
      .toBeUndefined();
  });

  it("routes location events to the home line like V1 (any session in the location)", () => {
    const home = { type: "home" as const };
    const location = { directory: "/project" };
    expect(routeStatusRefreshEvent({ type: "session.step.ended", location, data: { sessionID: "s9" } }, home, "/project"))
      .toEqual({ key: "home", kind: "home", mode: "debounced" });
    expect(routeStatusRefreshEvent({ type: "integration.updated", location, data: {} }, home, "/project"))
      .toEqual({ key: "home", kind: "home", mode: "immediate" });
    expect(routeStatusRefreshEvent({ type: "integration.updated", location: { directory: "/other" }, data: {} }, home, "/project"))
      .toBeUndefined();
    expect(routeStatusRefreshEvent({ type: "integration.updated", location, data: {} }, { type: "plugin" }, "/project"))
      .toBeUndefined();
  });
});

describe("status refresh controller", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("loads on first mount and retries after mount at 500/1500/4000 ms", () => {
    const refresh = vi.fn();
    const controller = createStatusRefreshController(refresh);
    controller.show("s1");
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(499);
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(refresh).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1_000);
    expect(refresh).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(2_500);
    expect(refresh).toHaveBeenCalledTimes(4);
    expect(refresh.mock.calls.every(([key]) => key === "s1")).toBe(true);
    controller.dispose();
  });

  it("does not re-trigger while the same session stays shown (sidebar and prompt share it)", () => {
    const refresh = vi.fn();
    const controller = createStatusRefreshController(refresh);
    controller.show("s1");
    controller.show("s1");
    vi.advanceTimersByTime(10_000);
    expect(refresh).toHaveBeenCalledTimes(4);
    controller.dispose();
  });

  it("refreshes a re-selected session at 150/600 ms like V1 tui.session.select", () => {
    const refresh = vi.fn();
    const controller = createStatusRefreshController(refresh);
    controller.show("s1");
    controller.show("s2");
    vi.advanceTimersByTime(10_000);
    refresh.mockClear();
    controller.show("s1");
    expect(refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(150);
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(450);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenCalledWith("s1");
    controller.dispose();
  });

  it("debounces bursts of events per key and refreshes immediate events at once", () => {
    const refresh = vi.fn();
    const controller = createStatusRefreshController(refresh);
    controller.event({ key: "s1", mode: "debounced" });
    vi.advanceTimersByTime(100);
    controller.event({ key: "s1", mode: "debounced" });
    controller.event({ key: "s1", mode: "debounced" });
    vi.advanceTimersByTime(149);
    expect(refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(450);
    expect(refresh).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(5_000);
    expect(refresh).toHaveBeenCalledTimes(2);
    controller.event({ key: "home", mode: "immediate" });
    expect(refresh).toHaveBeenLastCalledWith("home");
    expect(refresh).toHaveBeenCalledTimes(3);
    controller.dispose();
  });

  it("cancels pending refreshes on dispose and ignores later triggers", () => {
    const refresh = vi.fn();
    const controller = createStatusRefreshController(refresh);
    controller.event({ key: "s1", mode: "debounced" });
    controller.dispose();
    controller.show("s2");
    controller.event({ key: "s1", mode: "immediate" });
    vi.advanceTimersByTime(10_000);
    expect(refresh).not.toHaveBeenCalled();
  });
});
