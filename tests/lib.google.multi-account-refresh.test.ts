import { beforeEach, describe, expect, it, vi } from "vitest";

import { queryGoogleStatus } from "../src/lib/google.js";

const companionMocks = vi.hoisted(() => ({
  resolveAntigravityClientCredentials: vi.fn(),
}));

vi.mock("fs/promises", () => ({
  readFile: vi.fn(),
}));

vi.mock("fs", () => ({
  existsSync: vi.fn(() => true),
}));

vi.mock("../src/lib/google-token-cache.js", () => ({
  getCachedAccessToken: vi.fn(async () => null),
  makeAccountCacheKey: vi.fn(() => "key"),
  setCachedAccessToken: vi.fn(async () => undefined),
}));

vi.mock("../src/lib/google-antigravity-companion.js", () => ({
  resolveAntigravityClientCredentials: companionMocks.resolveAntigravityClientCredentials,
  inspectAntigravityCompanionPresence: vi.fn(async () => ({
    state: "present" as const,
    importSpecifier: "opencode-antigravity-auth/dist/src/constants.js",
    resolvedPath: "/plugins/opencode-antigravity-auth/dist/src/constants.js",
  })),
}));

vi.mock("../src/lib/opencode-runtime-paths.js", () => ({
  getOpencodeRuntimeDirCandidates: () => ({
    dataDirs: ["/home/test/.local/share/opencode"],
    configDirs: ["/home/test/.config/opencode"],
    cacheDirs: ["/home/test/.cache/opencode"],
    stateDirs: ["/home/test/.local/state/opencode"],
  }),
  getOpencodeRuntimeDirs: () => ({
    dataDir: "/home/test/.local/share/opencode",
    configDir: "/home/test/.config/opencode",
    cacheDir: "/home/test/.cache/opencode",
    stateDir: "/home/test/.local/state/opencode",
  }),
}));

describe("google antigravity multi-account refresh", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    companionMocks.resolveAntigravityClientCredentials.mockReset();
    companionMocks.resolveAntigravityClientCredentials.mockResolvedValue({
      state: "configured" as const,
      clientId: "client-id",
      clientSecret: "client-secret",
      resolvedPath: "/plugins/opencode-antigravity-auth/dist/src/constants.js",
    });
  });

  it("refreshes account access token on cache miss and fetches status", async () => {
    const { readFile } = await import("fs/promises");

    // antigravity-accounts.json exists with one account.
    (readFile as any).mockResolvedValueOnce(
      JSON.stringify({
        version: 1,
        accounts: [
          {
            email: "a@b.com",
            refreshToken: "rtok",
            projectId: "proj",
            addedAt: 0,
            lastUsed: 0,
          },
        ],
      }),
    );

    // First refresh token endpoint call, then status endpoint call.
    const fetchSpy = vi.fn();

    // First call: token refresh
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ access_token: "new_token", expires_in: 3600 }),
    });

    // Second call: status API
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          models: {
            "claude-opus-4-5-thinking": {
              statusInfo: { remainingFraction: 0.75, resetTime: "2026-01-01T01:00:00Z" },
            },
          },
        }),
    });

    vi.stubGlobal("fetch", fetchSpy as any);

    const out = await queryGoogleStatus(["CLAUDE"] as any);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[0][0]).toBe("https://oauth2.googleapis.com/token");

    expect(out).not.toBeNull();
    expect(out!.success).toBe(true);
    if (out!.success) {
      expect(out!.models.length).toBe(1);
      expect(out!.models[0].percentRemaining).toBe(75);
    }
  });

  it("calls fetchAvailableModels on the daily host with the Antigravity Hub User-Agent (2.1.2)", async () => {
    const { readFile } = await import("fs/promises");
    (readFile as any).mockResolvedValueOnce(
      JSON.stringify({
        version: 4,
        accounts: [{ email: "a@b.com", refreshToken: "rtok-ua", projectId: "proj", addedAt: 0, lastUsed: 0 }],
      }),
    );
    const fetchSpy = vi.fn();
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ access_token: "new_token", expires_in: 3600 }),
    });
    fetchSpy.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ models: {} }) });
    vi.stubGlobal("fetch", fetchSpy as any);

    await queryGoogleStatus(["CLAUDE"] as any);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[1][0]).toBe(
      "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
    );
    const init = fetchSpy.mock.calls[1][1];
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      Authorization: "Bearer new_token",
      "Content-Type": "application/json",
      "User-Agent": "antigravity/hub/2.24.0 (aidev_client; os_type=darwin; arch=arm64; cl=1000335682)",
    });
    expect(JSON.parse(init.body)).toEqual({ project: "proj" });
  });

  it("reads remaining quota from the upstream quotaInfo field", async () => {
    const { readFile } = await import("fs/promises");
    (readFile as any).mockResolvedValueOnce(
      JSON.stringify({
        version: 4,
        accounts: [{ email: "a@b.com", refreshToken: "rtok-q", projectId: "proj", addedAt: 0, lastUsed: 0 }],
      }),
    );
    const fetchSpy = vi.fn();
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ access_token: "new_token", expires_in: 3600 }),
    });
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          models: {
            "claude-opus-4-5-thinking": {
              quotaInfo: { remainingFraction: 0.4, resetTime: "2026-01-01T02:00:00Z" },
            },
          },
        }),
    });
    vi.stubGlobal("fetch", fetchSpy as any);

    const out = await queryGoogleStatus(["CLAUDE"] as any);

    expect(out).toMatchObject({
      success: true,
      models: [{ percentRemaining: 40, resetTimeIso: "2026-01-01T02:00:00Z" }],
    });
  });

  it("returns a deterministic error when the companion plugin is missing", async () => {
    const { readFile } = await import("fs/promises");
    (readFile as any).mockResolvedValueOnce(
      JSON.stringify({
        version: 1,
        accounts: [
          {
            email: "a@b.com",
            refreshToken: "rtok",
            projectId: "proj",
            addedAt: 0,
            lastUsed: 0,
          },
        ],
      }),
    );

    companionMocks.resolveAntigravityClientCredentials.mockResolvedValueOnce({
      state: "missing" as const,
      error: "Install opencode-antigravity-auth separately to enable Google Antigravity status",
    });

    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy as any);

    const out = await queryGoogleStatus(["CLAUDE"] as any);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(out).toEqual({
      success: false,
      error: "Google Antigravity requires the opencode-antigravity-auth plugin",
    });
  });
});
