import { describe, expect, it, vi } from "vitest";
import { registerReportRpc } from "../src/lib/v2-report-rpc.js";

describe("private report RPC", () => {
  it("returns a report for the requested session without creating a session message", async () => {
    let handler!: (input: unknown) => Promise<unknown>;
    const registration = { dispose: vi.fn(), events: { emit: vi.fn() } };
    const register = vi.fn(async (_contract, handlers) => {
      handler = handlers.report;
      return registration;
    });
    const get = vi.fn().mockResolvedValue({ location: { directory: "/project" } });
    const runReport = vi.fn().mockResolvedValue("private report");
    const result = await registerReportRpc({
      rpc: { register }, session: { get }, location: { directory: "/project" },
    } as never, runReport);
    await expect(handler({ sessionID: "s1", command: "tokens_today", arguments: "" })).resolves.toEqual({
      text: "private report",
    });
    expect(runReport).toHaveBeenCalledWith({ sessionID: "s1", command: "tokens_today", arguments: "" });
    expect(result).toBe(registration);
  });

  it("rejects sessions in another location and invalid commands before generating reports", async () => {
    let handler!: (input: unknown) => Promise<unknown>;
    const register = vi.fn(async (_contract, handlers) => {
      handler = handlers.report;
      return { dispose: vi.fn(), events: { emit: vi.fn() } };
    });
    const get = vi.fn().mockResolvedValue({ location: { directory: "/other" } });
    const runReport = vi.fn();
    await registerReportRpc({
      rpc: { register }, session: { get }, location: { directory: "/project" },
    } as never, runReport);
    await expect(handler({ sessionID: "s1", command: "tokens_today" })).rejects.toThrow();
    await expect(handler({ sessionID: "s1", command: "not-a-command" })).rejects.toThrow();
    expect(runReport).not.toHaveBeenCalled();
  });

  it("requests a toast for a session in the same location", async () => {
    let toast!: (input: unknown) => Promise<unknown>;
    const register = vi.fn(async (_contract, handlers) => {
      toast = handlers.toast;
      return { dispose: vi.fn(), events: { emit: vi.fn() } };
    });
    const runReport = vi.fn().mockResolvedValue(undefined);
    await registerReportRpc({
      rpc: { register },
      session: { get: vi.fn().mockResolvedValue({ location: { directory: "/project" } }) },
      location: { directory: "/project" },
    } as never, runReport);
    await expect(toast({ sessionID: "s1" })).resolves.toEqual({});
    expect(runReport).toHaveBeenCalledWith({ sessionID: "s1", command: "status-provider-toast" });
  });

  it("serves status surfaces for a session in the same location", async () => {
    let status!: (input: unknown) => Promise<unknown>;
    const register = vi.fn(async (_contract, handlers) => {
      status = handlers.status;
      return { dispose: vi.fn(), events: { emit: vi.fn() } };
    });
    const surfaces = {
      sidebar: { status: "ready", lines: ["Claude 5h 75%"] },
      compact: { status: "disabled" },
      showSessionTimer: true,
    };
    const loadStatus = vi.fn().mockResolvedValue(surfaces);
    await registerReportRpc({
      rpc: { register },
      session: { get: vi.fn().mockResolvedValue({ location: { directory: "/project" } }) },
      location: { directory: "/project" },
    } as never, vi.fn(), loadStatus);
    await expect(status({ sessionID: "s1" })).resolves.toEqual(surfaces);
    expect(loadStatus).toHaveBeenCalledWith("s1");
  });

  it("rejects invalid status requests and sessions in another location", async () => {
    let status!: (input: unknown) => Promise<unknown>;
    const register = vi.fn(async (_contract, handlers) => {
      status = handlers.status;
      return { dispose: vi.fn(), events: { emit: vi.fn() } };
    });
    const loadStatus = vi.fn();
    await registerReportRpc({
      rpc: { register },
      session: { get: vi.fn().mockResolvedValue({ location: { directory: "/other" } }) },
      location: { directory: "/project" },
    } as never, vi.fn(), loadStatus);
    await expect(status({ sessionID: "s1" })).rejects.toThrow("Session belongs to another location");
    await expect(status({ sessionID: "" })).rejects.toThrow("Invalid status request");
    await expect(status({ sessionID: "s1", extra: 1 })).rejects.toThrow("Invalid status request");
    await expect(status(null)).rejects.toThrow("Invalid status request");
    expect(loadStatus).not.toHaveBeenCalled();
  });
});
