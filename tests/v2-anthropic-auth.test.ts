import { describe, expect, it, vi } from "vitest";
import { registerAnthropicBrowserAuth } from "../src/lib/v2-anthropic-auth.js";

describe("V2 Anthropic browser authentication", () => {
  it("verifies returned state before exchanging the authorization code", async () => {
    let method: any;
    const registration = { dispose: vi.fn() };
    const context = {
      integration: {
        transform: vi.fn(async (edit) => {
          edit({ method: { update: (value: unknown) => { method = value; } } });
          return registration;
        }),
      },
    };
    const exchange = vi.fn().mockResolvedValue({ access: "a", refresh: "r", expires: 123 });
    const result = await registerAnthropicBrowserAuth(context as never, exchange);
    const authorization = await method.authorize({});
    const state = new URL(authorization.url).searchParams.get("state");
    expect(state).toBeTruthy();
    await expect(authorization.callback("code#incorrect")).rejects.toThrow("Invalid OAuth response");
    expect(exchange).not.toHaveBeenCalled();
    await expect(authorization.callback(`code#${state}`)).resolves.toMatchObject({
      type: "oauth", access: "a", refresh: "r", expires: 123,
    });
    expect(exchange).toHaveBeenCalledWith(expect.objectContaining({ rawCode: "code", state }));
    expect(result).toBe(registration);
  });

  it("deduplicates refresh per token without mixing accounts", async () => {
    let method: any;
    const context = { integration: { transform: async (edit: any) => {
      edit({ method: { update: (value: unknown) => { method = value; } } });
      return { dispose: vi.fn() };
    } } };
    const resolvers = new Map<string, (value: { access: string; refresh: string; expires: number }) => void>();
    const refresh = vi.fn((token: string) => new Promise<{ access: string; refresh: string; expires: number }>(
      (resolve) => resolvers.set(token, resolve),
    ));
    await registerAnthropicBrowserAuth(context as never, vi.fn() as never, refresh);
    const base = { type: "oauth", methodID: "browser", access: "old", expires: 1 };
    const a1 = method.refresh({ ...base, refresh: "a" });
    const a2 = method.refresh({ ...base, refresh: "a" });
    const b = method.refresh({ ...base, refresh: "b" });
    expect(refresh).toHaveBeenCalledTimes(2);
    resolvers.get("a")!({ access: "new-a", refresh: "next-a", expires: 2 });
    resolvers.get("b")!({ access: "new-b", refresh: "next-b", expires: 2 });
    expect((await a1).access).toBe("new-a");
    expect((await a2).access).toBe("new-a");
    expect((await b).access).toBe("new-b");
  });

  it("shares a refresh failure and permits a later retry", async () => {
    let method: any;
    const context = { integration: { transform: async (edit: any) => {
      edit({ method: { update: (value: unknown) => { method = value; } } });
      return { dispose: vi.fn() };
    } } };
    let reject!: (error: Error) => void;
    const refresh = vi.fn()
      .mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }))
      .mockResolvedValueOnce({ access: "new", refresh: "next", expires: 2 });
    await registerAnthropicBrowserAuth(context as never, vi.fn() as never, refresh);
    const credential = { type: "oauth", methodID: "id", access: "old", refresh: "same", expires: 1 };
    const first = method.refresh(credential);
    const second = method.refresh(credential);
    const results = Promise.allSettled([first, second]);
    reject(new Error("failed"));
    expect((await results).map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect((await method.refresh(credential)).access).toBe("new");
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});
