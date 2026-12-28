import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readAuthFileCached: vi.fn(),
  invalidateAuthFileCache: vi.fn(),
}));

vi.mock("../src/lib/opencode-auth.js", () => ({
  readAuthFileCached: mocks.readAuthFileCached,
  invalidateAuthFileCache: mocks.invalidateAuthFileCache,
}));

import { hasOpenAIOAuthCached, queryOpenAIStatus, setOpenAIStatusSource } from "../src/lib/openai.js";
import { createV2OpenAIStatusSource } from "../src/lib/v2-openai-status-auth.js";

const HOUR = 3_600_000;

function usageResponse(usedPercent = 25): Response {
  return new Response(
    JSON.stringify({
      plan_type: "plus",
      rate_limit: {
        limit_reached: false,
        primary_window: { used_percent: usedPercent, limit_window_seconds: 18_000, reset_after_seconds: 60 },
        secondary_window: null,
      },
    }),
    { status: 200 },
  );
}

function jwt(payload: object): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode(payload)}.sig`;
}

function hostContext(credential: unknown, connection: unknown = { id: "c1" }) {
  return {
    integration: {
      connection: {
        active: vi.fn().mockResolvedValue(connection),
        resolve: vi.fn().mockResolvedValue(credential),
      },
    },
  };
}

function headersOf(fetchMock: ReturnType<typeof vi.fn>, call = 0): Record<string, string> {
  return (fetchMock.mock.calls[call]![1] as { headers: Record<string, string> }).headers;
}

describe("V2 OpenAI status source", () => {
  let restore: (() => void) | undefined;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock = vi.fn(async () => usageResponse());
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    restore?.();
    restore = undefined;
    vi.unstubAllGlobals();
  });

  it("reads usage with the active chatgpt-browser connection instead of the V1 auth file", async () => {
    const context = hostContext({
      type: "oauth", methodID: "chatgpt-browser", access: "v2-access", refresh: "v2-refresh",
      expires: Date.now() + HOUR, metadata: { accountID: "acct-meta" },
    });
    restore = setOpenAIStatusSource(createV2OpenAIStatusSource(context as never));

    const out = await queryOpenAIStatus();

    expect(out).toMatchObject({ success: true, label: "OpenAI (Plus)", windows: { hourly: { percentRemaining: 75 } } });
    expect(context.integration.connection.active).toHaveBeenCalledWith("openai");
    expect(context.integration.connection.resolve).toHaveBeenCalledWith({ id: "c1" });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(headersOf(fetchMock)).toMatchObject({ Authorization: "Bearer v2-access", "ChatGPT-Account-Id": "acct-meta" });
    await expect(hasOpenAIOAuthCached()).resolves.toBe(true);
    expect(mocks.readAuthFileCached).not.toHaveBeenCalled();
  });

  it("accepts chatgpt-headless and prefers the token account claim over metadata, as V1 does", async () => {
    const access = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-jwt" } });
    restore = setOpenAIStatusSource(createV2OpenAIStatusSource(hostContext({
      type: "oauth", methodID: "chatgpt-headless", access, refresh: "r",
      expires: Date.now() + HOUR, metadata: { accountID: "acct-meta" },
    }) as never));

    await expect(queryOpenAIStatus()).resolves.toMatchObject({ success: true });
    expect(headersOf(fetchMock)["ChatGPT-Account-Id"]).toBe("acct-jwt");
  });

  it("reports an expired token within 60 s of expiry without calling the API or the auth file", async () => {
    const now = 1_000_000;
    const context = hostContext({
      type: "oauth", methodID: "chatgpt-browser", access: "a", refresh: "r", expires: now + 59_000,
    });
    restore = setOpenAIStatusSource(createV2OpenAIStatusSource(context as never, () => now));

    await expect(queryOpenAIStatus()).resolves.toEqual({ success: false, error: "Token expired", retryable: true });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.readAuthFileCached).not.toHaveBeenCalled();
    expect(mocks.invalidateAuthFileCache).not.toHaveBeenCalled();
    await expect(hasOpenAIOAuthCached()).resolves.toBe(true);
  });

  it("does not send a token from another ChatGPT login method and says why", async () => {
    restore = setOpenAIStatusSource(createV2OpenAIStatusSource(hostContext({
      type: "oauth", methodID: "chatgpt-token-sharing", access: "a", refresh: "r", expires: Date.now() + HOUR,
    }) as never));

    await expect(queryOpenAIStatus()).resolves.toEqual({
      success: false,
      error: 'Unsupported OpenAI login method "chatgpt-token-sharing"; usage status needs a Codex login',
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.readAuthFileCached).not.toHaveBeenCalled();
    await expect(hasOpenAIOAuthCached()).resolves.toBe(true);
  });

  it("treats an API key connection as not configured, like a V1 API key entry", async () => {
    restore = setOpenAIStatusSource(createV2OpenAIStatusSource(hostContext({ type: "key", key: "sk-test" }) as never));

    await expect(queryOpenAIStatus()).resolves.toBeNull();
    await expect(hasOpenAIOAuthCached()).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.readAuthFileCached).not.toHaveBeenCalled();
  });

  it("falls back to the V1 auth file when no openai connection is active or the host read fails", async () => {
    mocks.readAuthFileCached.mockResolvedValue({
      openai: { type: "oauth", access: "v1-access", expires: Date.now() + HOUR },
    });
    restore = setOpenAIStatusSource(createV2OpenAIStatusSource(hostContext(undefined, null) as never));
    await expect(queryOpenAIStatus()).resolves.toMatchObject({ success: true });
    expect(headersOf(fetchMock).Authorization).toBe("Bearer v1-access");

    restore();
    const failing = hostContext(undefined);
    failing.integration.connection.active.mockRejectedValue(new Error("host unavailable"));
    restore = setOpenAIStatusSource(createV2OpenAIStatusSource(failing as never));
    await expect(queryOpenAIStatus()).resolves.toMatchObject({ success: true });
    expect(headersOf(fetchMock, 1).Authorization).toBe("Bearer v1-access");
  });

  it("re-reads the host connection after a 401 and retries with a token the host refreshed", async () => {
    const context = hostContext(undefined);
    context.integration.connection.resolve
      .mockResolvedValueOnce({ type: "oauth", methodID: "chatgpt-browser", access: "old", refresh: "r", expires: Date.now() + HOUR })
      .mockResolvedValueOnce({ type: "oauth", methodID: "chatgpt-browser", access: "new", refresh: "r", expires: Date.now() + HOUR });
    fetchMock.mockResolvedValueOnce(new Response("unauthorized", { status: 401 }));
    restore = setOpenAIStatusSource(createV2OpenAIStatusSource(context as never));

    await expect(queryOpenAIStatus()).resolves.toMatchObject({ success: true });
    expect(headersOf(fetchMock, 1).Authorization).toBe("Bearer new");
    expect(mocks.readAuthFileCached).not.toHaveBeenCalled();
    expect(mocks.invalidateAuthFileCache).not.toHaveBeenCalled();
  });

  it("keeps V1 auth file behavior when no source is installed or after restore", async () => {
    mocks.readAuthFileCached.mockResolvedValue({
      openai: { type: "oauth", access: "v1-access", expires: Date.now() + HOUR },
    });
    const context = hostContext({ type: "oauth", methodID: "chatgpt-browser", access: "v2", refresh: "r", expires: Date.now() + HOUR });
    setOpenAIStatusSource(createV2OpenAIStatusSource(context as never))();

    await expect(queryOpenAIStatus()).resolves.toMatchObject({ success: true });
    expect(headersOf(fetchMock).Authorization).toBe("Bearer v1-access");
    expect(context.integration.connection.active).not.toHaveBeenCalled();
    await expect(hasOpenAIOAuthCached()).resolves.toBe(true);
  });

  it("restore only clears the source it installed", async () => {
    const first = createV2OpenAIStatusSource(hostContext(undefined, null) as never);
    const secondContext = hostContext({ type: "oauth", methodID: "chatgpt-browser", access: "second", refresh: "r", expires: Date.now() + HOUR });
    const restoreFirst = setOpenAIStatusSource(first);
    restore = setOpenAIStatusSource(createV2OpenAIStatusSource(secondContext as never));
    restoreFirst();

    await expect(queryOpenAIStatus()).resolves.toMatchObject({ success: true });
    expect(headersOf(fetchMock).Authorization).toBe("Bearer second");
  });
});
