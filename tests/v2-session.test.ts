import { describe, expect, it, vi } from "vitest";
import { createV2SessionAdapter } from "../src/lib/v2-session.js";

describe("V2 session adapter", () => {
  it("translates the V2 session result into the V1 session metadata shape", async () => {
    const get = vi.fn().mockResolvedValue({
      parentID: "parent",
      model: { id: "model", providerID: "provider" },
    });
    const adapter = createV2SessionAdapter({ session: { get } } as never);
    await expect(adapter.get({ path: { id: "session" } })).resolves.toEqual({
      data: { parentID: "parent", modelID: "model", providerID: "provider" },
    });
    expect(get).toHaveBeenCalledWith({ sessionID: "session" });
  });

  it("preserves missing model metadata and propagates failures", async () => {
    const error = new Error("session unavailable");
    const get = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(error);
    const adapter = createV2SessionAdapter({ session: { get } } as never);
    await expect(adapter.get({ path: { id: "session" } })).resolves.toEqual({
      data: { parentID: undefined, modelID: undefined, providerID: undefined },
    });
    await expect(adapter.get({ path: { id: "session" } })).rejects.toBe(error);
  });
});
