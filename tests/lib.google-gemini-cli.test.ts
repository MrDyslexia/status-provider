import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readAuthFileCached: vi.fn(),
  fetchWithTimeout: vi.fn(),
  getCachedAccessToken: vi.fn(),
  makeAccountCacheKey: vi.fn(),
  setCachedAccessToken: vi.fn(),
  inspectGeminiCliCompanionPresence: vi.fn(),
  resolveGeminiCliClientCredentials: vi.fn(),
  clearGeminiCliCompanionCacheForTests: vi.fn(),
}));

vi.mock("../src/lib/opencode-auth.js", () => ({
  readAuthFileCached: mocks.readAuthFileCached,
}));

vi.mock("../src/lib/http.js", () => ({
  fetchWithTimeout: mocks.fetchWithTimeout,
}));

vi.mock("../src/lib/google-token-cache.js", () => ({
  getCachedAccessToken: mocks.getCachedAccessToken,
  makeAccountCacheKey: mocks.makeAccountCacheKey,
  setCachedAccessToken: mocks.setCachedAccessToken,
}));

vi.mock("../src/lib/google-gemini-cli-companion.js", () => ({
  inspectGeminiCliCompanionPresence: mocks.inspectGeminiCliCompanionPresence,
  resolveGeminiCliClientCredentials: mocks.resolveGeminiCliClientCredentials,
  clearGeminiCliCompanionCacheForTests: mocks.clearGeminiCliCompanionCacheForTests,
}));

import {
  GEMINI_CLI_UNSUPPORTED_TIER_ERROR,
  setGeminiCliStatusSource,
  DEFAULT_GEMINI_CLI_AUTH_CACHE_MAX_AGE_MS,
  inspectGeminiCliAuthPresence,
  parseGeminiCliRefreshParts,
  queryGeminiCliStatus,
  resolveGeminiCliAccounts,
  resolveGeminiCliConfiguredProjectId,
} from "../src/lib/google-gemini-cli.js";
import { createV2GeminiCliStatusSource } from "../src/lib/v2-google-status-auth.js";

function mockJsonResponse(data: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  };
}

describe("gemini cli auth resolution", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readAuthFileCached.mockResolvedValue(null);
    mocks.fetchWithTimeout.mockResolvedValue(mockJsonResponse({ buckets: [] }));
    mocks.getCachedAccessToken.mockResolvedValue({ accessToken: "cached-access-token" });
    mocks.makeAccountCacheKey.mockReturnValue("test-cache-key");
    mocks.resolveGeminiCliClientCredentials.mockResolvedValue({
      state: "configured",
      clientId: "client-id",
      clientSecret: "client-secret",
    });
    delete process.env.OPENCODE_GEMINI_PROJECT_ID;
    delete process.env.GOOGLE_CLOUD_PROJECT;
    delete process.env.GOOGLE_CLOUD_PROJECT_ID;
  });

  it("parses opencode-gemini-auth packed refresh strings", () => {
    expect(parseGeminiCliRefreshParts("refresh-token|project-1|managed-project")).toEqual({
      refreshToken: "refresh-token",
      projectId: "project-1",
      managedProjectId: "managed-project",
    });
  });

  it("resolves the canonical Gemini CLI auth entry before compatibility keys", () => {
    expect(
      resolveGeminiCliAccounts({
        "google-gemini-cli": {
          type: "oauth",
          refresh: "canonical-refresh|canonical-project|",
          email: "alice@example.com",
        },
        google: {
          type: "oauth",
          refresh: "google-refresh|google-project|",
          email: "bob@example.com",
        },
      })[0],
    ).toEqual({
      sourceKey: "google-gemini-cli",
      refreshToken: "canonical-refresh",
      projectId: "canonical-project",
      email: "alice@example.com",
    });
  });

  it("supports the upstream opencode-gemini-auth google auth key", () => {
    expect(
      resolveGeminiCliAccounts({
        google: {
          type: "oauth",
          refresh: "refresh-token|project-1|managed-project",
          email: "user@example.com",
          access: "access-token",
          expires: 123,
        },
      }),
    ).toEqual([
      {
        sourceKey: "google",
        refreshToken: "refresh-token",
        projectId: "project-1",
        email: "user@example.com",
        accessToken: "access-token",
        expiresAt: 123,
      },
    ]);
  });

  it("deduplicates identical credentials stored under compatibility keys", () => {
    expect(
      resolveGeminiCliAccounts({
        "gemini-cli": { type: "oauth", refresh: "refresh-token|project-1|", email: "a@example.com" },
        google: { type: "oauth", refresh: "refresh-token|project-1|", email: "a@example.com" },
      }),
    ).toEqual([
      {
        sourceKey: "gemini-cli",
        refreshToken: "refresh-token",
        projectId: "project-1",
        email: "a@example.com",
      },
    ]);
  });

  it("uses configured project id fallback when auth refresh has only a token", () => {
    expect(
      resolveGeminiCliAccounts(
        {
          "gemini-cli": { type: "oauth", refresh: "refresh-token" },
        },
        "configured-project",
      ),
    ).toEqual([
      {
        sourceKey: "gemini-cli",
        refreshToken: "refresh-token",
        projectId: "configured-project",
      },
    ]);
  });

  it("prefers explicit OpenCode provider config over generic Google project env vars", async () => {
    process.env.GOOGLE_CLOUD_PROJECT = "generic-shell-project";

    await expect(
      resolveGeminiCliConfiguredProjectId({
        config: {
          get: async () => ({
            data: {
              provider: {
                google: { options: { projectId: "configured-opencode-project" } },
              },
            },
          }),
        },
      }),
    ).resolves.toBe("configured-opencode-project");
  });

  it("keeps OPENCODE_GEMINI_PROJECT_ID as the highest-priority project override", async () => {
    process.env.OPENCODE_GEMINI_PROJECT_ID = "explicit-gemini-project";
    process.env.GOOGLE_CLOUD_PROJECT = "generic-shell-project";

    await expect(
      resolveGeminiCliConfiguredProjectId({
        config: {
          get: async () => ({
            data: {
              provider: {
                google: { options: { projectId: "configured-opencode-project" } },
              },
            },
          }),
        },
      }),
    ).resolves.toBe("explicit-gemini-project");
  });

  it("reports invalid auth when OAuth exists but no project id can be resolved", async () => {
    mocks.readAuthFileCached.mockResolvedValueOnce({
      google: { type: "oauth", refresh: "refresh-token" },
    });

    await expect(inspectGeminiCliAuthPresence()).resolves.toMatchObject({
      state: "invalid",
      sourceKey: "google",
      accountCount: 1,
      validAccountCount: 0,
    });
    expect(mocks.readAuthFileCached).toHaveBeenCalledWith({
      maxAgeMs: DEFAULT_GEMINI_CLI_AUTH_CACHE_MAX_AGE_MS,
    });
  });

  it("aggregates known Gemini CLI buckets by quality tier and keeps unknown models", async () => {
    mocks.readAuthFileCached.mockResolvedValueOnce({
      google: {
        type: "oauth",
        refresh: "refresh-token|project-1|",
        email: "alice@example.com",
      },
    });
    mocks.fetchWithTimeout.mockResolvedValueOnce(
      mockJsonResponse({
        buckets: [
          {
            modelId: "gemini-3.1-pro-preview",
            remainingFraction: 0.8,
            resetTime: "2026-01-01T10:00:00.000Z",
            remainingAmount: "100",
            tokenType: "REQUESTS",
          },
          {
            modelId: "gemini-2.5-pro",
            remainingFraction: 0.2,
            resetTime: "2026-01-01T12:00:00.000Z",
            remainingAmount: "50",
            tokenType: "TOKENS",
          },
          {
            modelId: "gemini-2.5-flash",
            remainingFraction: 0.5,
            resetTime: "2026-01-01T08:00:00.000Z",
            remainingAmount: "1000",
            tokenType: "REQUESTS",
          },
          {
            modelId: "gemini_2_5_flash_lite",
            remainingFraction: 0.1,
            remainingAmount: "25",
          },
          {
            modelId: "gemini-experimental-foo",
            remainingFraction: 0.7,
          },
          {
            remainingFraction: 0.01,
          },
        ],
      }),
    );

    const result = await queryGeminiCliStatus();

    expect(result).toMatchObject({ success: true });
    if (!result || !result.success) {
      throw new Error("expected successful Gemini CLI status result");
    }
    expect(result.buckets).toEqual([
      {
        modelId: "gemini-2.5-pro",
        displayName: "Gemini Pro",
        percentRemaining: 20,
        resetTimeIso: "2026-01-01T12:00:00.000Z",
        remainingAmount: "50",
        tokenType: "TOKENS",
        accountEmail: "alice@example.com",
        sourceKey: "google",
      },
      {
        modelId: "gemini-2.5-flash",
        displayName: "Gemini Flash",
        percentRemaining: 50,
        resetTimeIso: "2026-01-01T08:00:00.000Z",
        remainingAmount: "1000",
        tokenType: "REQUESTS",
        accountEmail: "alice@example.com",
        sourceKey: "google",
      },
      {
        modelId: "gemini_2_5_flash_lite",
        displayName: "Gemini Flash Lite",
        percentRemaining: 10,
        remainingAmount: "25",
        accountEmail: "alice@example.com",
        sourceKey: "google",
      },
      {
        modelId: "gemini-experimental-foo",
        displayName: "Gemini Experimental Foo",
        percentRemaining: 70,
        accountEmail: "alice@example.com",
        sourceKey: "google",
      },
    ]);
  });

  it("calls retrieveUserQuota exactly like opencode-gemini-auth 2.0.1", async () => {
    mocks.readAuthFileCached.mockResolvedValueOnce({
      google: { type: "oauth", refresh: "refresh-token|project-1|", email: "alice@example.com" },
    });

    await queryGeminiCliStatus();

    expect(mocks.fetchWithTimeout).toHaveBeenCalledTimes(1);
    const [url, init] = mocks.fetchWithTimeout.mock.calls[0]!;
    expect(url).toBe("https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ project: "project-1" });
    expect(init.headers).toMatchObject({
      "Content-Type": "application/json",
      Authorization: "Bearer cached-access-token",
      "User-Agent": `GeminiCLI/0.44.0-nightly.20260521.g57c42a5c4/gemini-code-assist (${process.platform}; ${process.arch}; terminal)`,
    });
    expect(init.headers["x-activity-request-id"]).toMatch(/^[a-z0-9]+$/);
  });

  it("reports an unsupported account tier when Google still rejects a fresh token", async () => {
    mocks.readAuthFileCached.mockResolvedValueOnce({
      google: { type: "oauth", refresh: "refresh-token|project-1|", email: "alice@example.com" },
    });
    mocks.fetchWithTimeout
      .mockResolvedValueOnce(mockJsonResponse({ error: { status: "PERMISSION_DENIED" } }, 403))
      .mockResolvedValueOnce(mockJsonResponse({ access_token: "fresh-token", expires_in: 3600 }))
      .mockResolvedValueOnce(mockJsonResponse({ error: { status: "PERMISSION_DENIED" } }, 403));

    await expect(queryGeminiCliStatus()).resolves.toEqual({
      success: true,
      buckets: [],
      errors: [{ email: "alice@example.com", error: GEMINI_CLI_UNSUPPORTED_TIER_ERROR }],
    });
    expect(GEMINI_CLI_UNSUPPORTED_TIER_ERROR).toBe(
      "Unsupported account tier (Gemini Code Assist Standard/Enterprise required)",
    );
  });

  it("does not merge Gemini CLI tier buckets across accounts", async () => {
    mocks.readAuthFileCached.mockResolvedValueOnce({
      "google-gemini-cli": {
        type: "oauth",
        refresh: "refresh-a|project-a|",
        email: "alice@example.com",
      },
      google: {
        type: "oauth",
        refresh: "refresh-b|project-b|",
        email: "bob@example.com",
      },
    });
    mocks.fetchWithTimeout.mockImplementation(async (_url: string, options: { body?: unknown }) => {
      const body = JSON.parse(String(options.body)) as { project: string };
      return mockJsonResponse({
        buckets: [
          {
            modelId: "gemini-2.5-pro",
            remainingFraction: body.project === "project-a" ? 0.9 : 0.1,
          },
        ],
      });
    });

    const result = await queryGeminiCliStatus();

    expect(result).toMatchObject({ success: true });
    if (!result || !result.success) {
      throw new Error("expected successful Gemini CLI status result");
    }
    expect(result.buckets).toEqual([
      {
        modelId: "gemini-2.5-pro",
        displayName: "Gemini Pro",
        percentRemaining: 90,
        accountEmail: "alice@example.com",
        sourceKey: "google-gemini-cli",
      },
      {
        modelId: "gemini-2.5-pro",
        displayName: "Gemini Pro",
        percentRemaining: 10,
        accountEmail: "bob@example.com",
        sourceKey: "google",
      },
    ]);
  });
});

describe("gemini cli V2 connection source", () => {
  const NOW = Date.now();
  const geminiCredential = (overrides: Record<string, unknown> = {}) => ({
    type: "oauth",
    methodID: "gemini-cli",
    refresh: "v2-refresh|v2-project|",
    access: "v2-access",
    expires: NOW + 3_600_000,
    metadata: { email: "v2@example.com" },
    ...overrides,
  });
  function v2Context(credential: unknown, options: { connection?: unknown; settings?: unknown } = {}) {
    return {
      integration: {
        connection: {
          active: vi.fn().mockResolvedValue("connection" in options ? options.connection : { id: "c1" }),
          resolve: vi.fn().mockResolvedValue(credential),
        },
      },
      provider: {
        get: vi.fn().mockResolvedValue({ data: { id: "google", settings: options.settings ?? {} } }),
      },
    };
  }
  let restore: (() => void) | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readAuthFileCached.mockResolvedValue({
      google: { type: "oauth", refresh: "v1-refresh|v1-project|", email: "v1@example.com" },
    });
    mocks.fetchWithTimeout.mockResolvedValue(
      mockJsonResponse({ buckets: [{ modelId: "gemini-2.5-pro", remainingFraction: 0.5 }] }),
    );
    mocks.getCachedAccessToken.mockResolvedValue(null);
    mocks.makeAccountCacheKey.mockReturnValue("test-cache-key");
    mocks.inspectGeminiCliCompanionPresence.mockResolvedValue({ state: "present" });
    mocks.resolveGeminiCliClientCredentials.mockResolvedValue({
      state: "configured",
      clientId: "client-id",
      clientSecret: "client-secret",
    });
    delete process.env.OPENCODE_GEMINI_PROJECT_ID;
    delete process.env.GOOGLE_CLOUD_PROJECT;
    delete process.env.GOOGLE_CLOUD_PROJECT_ID;
  });

  afterEach(() => {
    restore?.();
    restore = undefined;
    delete process.env.OPENCODE_GEMINI_PROJECT_ID;
  });

  it("reads the active gemini-cli OAuth connection instead of the V1 auth file", async () => {
    const context = v2Context(geminiCredential());
    restore = setGeminiCliStatusSource(createV2GeminiCliStatusSource(context as never));

    const result = await queryGeminiCliStatus();

    expect(context.integration.connection.active).toHaveBeenCalledWith("google");
    expect(mocks.readAuthFileCached).not.toHaveBeenCalled();
    expect(mocks.fetchWithTimeout).toHaveBeenCalledTimes(1);
    const [, init] = mocks.fetchWithTimeout.mock.calls[0]!;
    expect(init.headers.Authorization).toBe("Bearer v2-access");
    expect(JSON.parse(String(init.body))).toEqual({ project: "v2-project" });
    expect(result).toMatchObject({
      success: true,
      buckets: [{ percentRemaining: 50, accountEmail: "v2@example.com", sourceKey: "google" }],
    });
  });

  it("reports not configured when the active google connection belongs to another method", async () => {
    const context = v2Context(geminiCredential({ methodID: "antigravity" }));
    restore = setGeminiCliStatusSource(createV2GeminiCliStatusSource(context as never));

    await expect(inspectGeminiCliAuthPresence()).resolves.toEqual({
      state: "missing",
      accountCount: 0,
      validAccountCount: 0,
    });
    await expect(queryGeminiCliStatus()).resolves.toBeNull();
    expect(mocks.readAuthFileCached).not.toHaveBeenCalled();
    expect(mocks.fetchWithTimeout).not.toHaveBeenCalled();
  });

  it("falls back to the V1 auth file when there is no active google connection", async () => {
    const context = v2Context(undefined, { connection: undefined });
    restore = setGeminiCliStatusSource(createV2GeminiCliStatusSource(context as never));
    mocks.getCachedAccessToken.mockResolvedValue({ accessToken: "v1-cached" });

    const result = await queryGeminiCliStatus();

    expect(mocks.readAuthFileCached).toHaveBeenCalled();
    expect(result).toMatchObject({ success: true, buckets: [{ accountEmail: "v1@example.com" }] });
  });

  it("uses providers.google.settings.projectId with the OPENCODE_GEMINI_PROJECT_ID override", async () => {
    const context = v2Context(geminiCredential({ refresh: "v2-refresh" }), {
      settings: { projectId: "settings-project" },
    });
    restore = setGeminiCliStatusSource(createV2GeminiCliStatusSource(context as never));

    await expect(resolveGeminiCliConfiguredProjectId()).resolves.toBe("settings-project");
    expect(context.provider.get).toHaveBeenCalledWith({ providerID: "google" });
    await queryGeminiCliStatus();
    expect(JSON.parse(String(mocks.fetchWithTimeout.mock.calls[0]![1].body))).toEqual({
      project: "settings-project",
    });

    process.env.OPENCODE_GEMINI_PROJECT_ID = "env-project";
    await expect(resolveGeminiCliConfiguredProjectId()).resolves.toBe("env-project");
  });
});
