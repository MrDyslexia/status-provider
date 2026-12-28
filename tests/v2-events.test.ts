import { describe, expect, it, vi } from "vitest";
import { subscribeOpenCodeStatusEvents, subscribeStatusEvents, toLegacyStatusEvent } from "../src/lib/v2-events.js";

describe("OpenCode V2 status events", () => {
  it("maps idle and compaction events to the existing status triggers", () => {
    expect(toLegacyStatusEvent({ type: "session.idle", data: { sessionID: "s1" } })).toEqual({
      type: "session.idle",
      properties: { sessionID: "s1" },
    });
    expect(toLegacyStatusEvent({ type: "session.compaction.ended", data: { sessionID: "s2" } })).toEqual({
      type: "session.compacted",
      properties: { sessionID: "s2" },
    });
  });

  it("ignores unrelated events and events without a session", () => {
    expect(toLegacyStatusEvent({ type: "session.execution.failed", data: { sessionID: "s1" } })).toBeUndefined();
    expect(toLegacyStatusEvent({ type: "session.execution.succeeded", data: { sessionID: "s1" } })).toBeUndefined();
    expect(toLegacyStatusEvent({ type: "session.idle", data: {} })).toBeUndefined();
  });

  it("dispatches status events and aborts the subscription during cleanup", async () => {
    const handler = vi.fn();
    let signal: AbortSignal | undefined;
    let types: string[] | undefined;
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const cleanup = subscribeStatusEvents(
      ({ signal: suppliedSignal, types: suppliedTypes }) => {
        signal = suppliedSignal;
        types = suppliedTypes;
        return (async function* () {
          yield { type: "session.idle", data: { sessionID: "s1" } };
          await new Promise<void>((resolve) => suppliedSignal.addEventListener("abort", () => resolve()));
          finish();
        })();
      },
      handler,
      vi.fn(),
    );
    await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
    expect(types).toEqual(["session.idle", "session.compaction.ended"]);
    expect(handler).toHaveBeenCalledWith({ type: "session.idle", properties: { sessionID: "s1" } });
    cleanup();
    expect(signal?.aborted).toBe(true);
    await finished;
  });

  it("reports subscription failures without an unhandled rejection", async () => {
    const error = new Error("stream failed");
    const report = vi.fn();
    const cleanup = subscribeStatusEvents(
      () => (async function* () { throw error; })(),
      vi.fn(),
      report,
    );
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith(error));
    cleanup();
  });

  it("subscribes through the V2 event domain", async () => {
    const handler = vi.fn();
    const subscribe = vi.fn(() => (async function* () {
      yield { type: "session.compaction.ended", location: { directory: "/project" }, data: { sessionID: "s2" } };
    })());
    const cleanup = subscribeOpenCodeStatusEvents({ event: { subscribe }, location: { directory: "/project" } } as never, handler, vi.fn());
    await vi.waitFor(() => expect(handler).toHaveBeenCalledWith({
      type: "session.compacted",
      properties: { sessionID: "s2" },
    }));
    expect(subscribe).toHaveBeenCalledWith(expect.objectContaining({
      types: ["session.idle", "session.compaction.ended"],
    }));
    cleanup();
  });

  it("ignores events from other or unknown locations", async () => {
    const handler = vi.fn();
    let completed!: () => void;
    const done = new Promise<void>((resolve) => { completed = resolve; });
    const subscribe = () => (async function* () {
      yield { type: "session.idle", location: { directory: "/other", workspaceID: "w1" }, data: { sessionID: "s1" } };
      yield { type: "session.idle", data: { sessionID: "s2" } };
      yield { type: "session.idle", location: { directory: "/project", workspaceID: "w2" }, data: { sessionID: "s3" } };
      yield { type: "session.idle", location: { directory: "/project", workspaceID: "w1" }, data: { sessionID: "s4" } };
      completed();
    })();
    const cleanup = subscribeOpenCodeStatusEvents({
      event: { subscribe }, location: { directory: "/project", workspaceID: "w1" },
    } as never, handler, vi.fn());
    await done;
    expect(handler).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith({ type: "session.idle", properties: { sessionID: "s4" } });
    cleanup();
  });
});
