import { describe, expect, it, vi } from "vitest";
import {
  createContextEstimateStore,
  parseContextEstimate,
  registerContextEstimateHook,
} from "../src/lib/v2-context-hook.js";

describe("server context estimate hook", () => {
  it("stores a per-session estimate from the outgoing request without changing it", async () => {
    let callback!: (input: unknown) => Promise<void> | void;
    const dispose = vi.fn(async () => {});
    const hook = vi.fn(async (_name: string, cb: typeof callback) => {
      callback = cb;
      return { dispose };
    });
    const store = createContextEstimateStore();
    const stop = await registerContextEstimateHook({ session: { hook } } as never, store);
    expect(hook).toHaveBeenCalledWith("context", expect.any(Function));
    const request = {
      sessionID: "s1",
      system: [{ type: "text", text: "x".repeat(400) }],
      tools: { read: { description: "D".repeat(79), input: { type: "object" } } },
      messages: [],
    };
    const before = JSON.stringify(request);
    await callback(request);
    expect(JSON.stringify(request)).toBe(before);
    expect(store.get("s1")).toEqual({ available: true, system: 100, skills: 0, tools: [{ name: "read", tokens: 25 }] });
    expect(store.get("other")).toEqual({ available: false, system: 0, skills: 0, tools: [] });
    await callback({ sessionID: "s2", system: "bad", tools: null });
    expect(store.get("s2").available).toBe(false);
    await stop();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("evicts the oldest sessions beyond its bound", () => {
    const store = createContextEstimateStore(2);
    store.set("a", { system: 1, skills: 0, tools: [] });
    store.set("b", { system: 2, skills: 0, tools: [] });
    store.set("c", { system: 3, skills: 0, tools: [] });
    expect(store.get("a").available).toBe(false);
    expect(store.get("c").system).toBe(3);
  });

  it("validates estimates received over RPC", () => {
    const valid = { available: true, system: 1, skills: 2, tools: [{ name: "read", tokens: 3 }] };
    expect(parseContextEstimate(valid)).toEqual(valid);
    for (const value of [
      null, {}, { ...valid, system: -1 }, { ...valid, skills: Number.NaN }, { ...valid, available: "yes" },
      { ...valid, tools: [{ name: "", tokens: 1 }] }, { ...valid, tools: [{ name: "x", tokens: -2 }] }, { ...valid, tools: {} },
    ]) {
      expect(() => parseContextEstimate(value)).toThrow("Invalid context response");
    }
  });
});
