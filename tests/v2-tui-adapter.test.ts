import { describe, expect, it, vi } from "vitest";
import { createV2TuiReadAdapter, getV2SessionTimer } from "../src/lib/v2-tui-adapter.js";

describe("V2 TUI read adapter", () => {
  it("supplies location, provider and session state to the existing status renderer", async () => {
    const location = { directory: "/project" };
    const session = { model: { providerID: "provider", id: "model" } };
    const context = {
      location,
      options: { enabled: true },
      data: {
        location: { default: () => location, provider: { list: () => [{ id: "provider" }] } },
        session: { get: () => session, message: { list: () => [] } },
      },
    };
    const adapter = createV2TuiReadAdapter(context as never);
    expect(adapter.state.path.directory).toBe("/project");
    expect(adapter.state.provider).toEqual([{ id: "provider" }]);
    expect(adapter.state.session.get("s1")).toBe(session);
    expect(adapter.state.session.messages("s1")).toEqual([]);
    await expect(adapter.client.config.get()).resolves.toEqual({
      data: { experimental: { statusProvider: { enabled: true } } },
    });
  });

  it("falls back safely when provider or session data has not loaded", () => {
    const context = {
      location: undefined, options: {},
      data: {
        location: { default: () => ({ directory: "/fallback" }), provider: { list: vi.fn() } },
        session: { get: vi.fn(), message: { list: () => [] } },
      },
    };
    const adapter = createV2TuiReadAdapter(context as never);
    expect(adapter.state.path.directory).toBe("/fallback");
    expect(adapter.state.provider).toEqual([]);
    expect(adapter.state.session.get("missing")).toBeUndefined();
  });

  it("formats the session timer using the existing elapsed-time rules", () => {
    const adapter = {
      state: { session: { get: () => ({ time: { created: 1_000 } }), messages: () => [] } },
    };
    expect(getV2SessionTimer(adapter as never, "s1", 62_000)).toBe("00:01:01");
  });
});
