import { describe, expect, it, vi } from "vitest";
import { createV2ClientAdapter } from "../src/lib/v2-client.js";

describe("V2 client adapter", () => {
  it("translates provider and session metadata for existing report generators", async () => {
    const get = vi.fn().mockResolvedValue({
      parentID: "p1", model: { id: "m1", providerID: "provider" },
    });
    const list = vi.fn().mockResolvedValue({ data: [{ id: "provider" }] });
    const client = createV2ClientAdapter({
      session: { get }, provider: { list },
    } as never);
    await expect(client.config.providers()).resolves.toEqual({
      data: { providers: [{ id: "provider" }] },
    });
    await expect(client.session.get({ path: { id: "s1" } })).resolves.toEqual({
      data: { parentID: "p1", modelID: "m1", providerID: "provider" },
    });
    expect(get).toHaveBeenCalledWith({ sessionID: "s1" });
  });

  it("never substitutes model-visible synthetic messages for private output", async () => {
    const synthetic = vi.fn();
    const client = createV2ClientAdapter({
      session: { get: vi.fn(), synthetic }, provider: { list: vi.fn() },
    } as never);
    await expect(client.session.prompt()).rejects.toThrow("Private report output must use the panel");
    expect(synthetic).not.toHaveBeenCalled();
  });

  it("fails explicitly when legacy toast delivery is unavailable", async () => {
    const client = createV2ClientAdapter({
      session: { get: vi.fn() }, provider: { list: vi.fn() },
    } as never);
    await expect(client.tui.showToast()).rejects.toThrow("V2 toast delivery is not connected");
  });

  it("provides V2 plugin options through the existing configuration loader", async () => {
    const client = createV2ClientAdapter({
      session: { get: vi.fn() }, provider: { list: vi.fn() },
      options: { enabled: false, showOnIdle: true },
    } as never);
    await expect(client.config.get()).resolves.toEqual({
      data: { experimental: { statusProvider: { enabled: false, showOnIdle: true } } },
    });
  });
});
