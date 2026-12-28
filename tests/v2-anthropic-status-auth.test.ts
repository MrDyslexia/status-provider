import { afterEach, describe, expect, it, vi } from "vitest";

import { execFile } from "child_process";

import { fetchWithTimeout } from "../src/lib/http.js";
import {
  clearAnthropicDiagnosticsCacheForTests,
  getAnthropicDiagnostics,
  hasAnthropicCredentialsConfigured,
  setAnthropicAuthStateReader,
} from "../src/lib/anthropic.js";
import { readAuthFileCached } from "../src/lib/opencode-auth.js";
import { createV2AnthropicAuthStateReader } from "../src/lib/v2-anthropic-status-auth.js";

vi.mock("child_process", () => ({ execFile: vi.fn() }));
vi.mock("fs/promises", () => ({
  readFile: vi.fn().mockRejectedValue(new Error("ENOENT: not found")),
  stat: vi.fn().mockRejectedValue(new Error("ENOENT: not found")),
}));
vi.mock("../src/lib/http.js", () => ({ fetchWithTimeout: vi.fn() }));
vi.mock("../src/lib/opencode-auth.js", () => ({
  readAuthFileCached: vi.fn().mockResolvedValue(null),
  clearReadAuthFileCacheForTests: vi.fn(),
  invalidateAuthFileCache: vi.fn(),
  getAuthPath: vi.fn().mockReturnValue("/nonexistent/auth.json"),
  getAuthPaths: vi.fn().mockReturnValue([]),
}));

const NOW = 1_800_000_000_000;
const usage = {
  five_hour: { utilization: 25, resets_at: "2026-03-25T18:00:00.000Z" },
  seven_day: { utilization: 40, resets_at: "2026-04-01T00:00:00.000Z" },
};

function response(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    json: vi.fn().mockResolvedValue(body),
    text: vi.fn().mockResolvedValue(JSON.stringify(body)),
  } as unknown as Response;
}

function claudeCliMissing(): void {
  vi.mocked(execFile).mockImplementation((_file, _args, _options, callback) => {
    (callback as (error: Error, stdout: string, stderr: string) => void)(
      Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" }), "", "",
    );
    return {} as never;
  });
}

function v2Context(credential: unknown, connection: unknown = { id: "c1" }) {
  return {
    integration: {
      connection: {
        active: vi.fn().mockResolvedValue(connection),
        resolve: vi.fn().mockResolvedValue(credential),
      },
    },
  };
}

const own = (overrides: Record<string, unknown> = {}) => ({
  type: "oauth", methodID: "status-provider-browser", access: "v2-access", refresh: "v2-refresh",
  expires: NOW + 60 * 60 * 1000, ...overrides,
});

afterEach(() => {
  setAnthropicAuthStateReader(undefined);
  clearAnthropicDiagnosticsCacheForTests();
  vi.mocked(execFile).mockReset();
  vi.mocked(fetchWithTimeout).mockReset();
  vi.mocked(readAuthFileCached).mockReset();
  vi.mocked(readAuthFileCached).mockResolvedValue(null);
});

describe("V2 Anthropic auth state reader", () => {
  it("maps the plugin's own V2 OAuth credential and ignores other connections", async () => {
    const read = (credential: unknown, connection?: unknown) =>
      createV2AnthropicAuthStateReader(v2Context(credential, connection) as never, () => NOW)();
    await expect(read(own())).resolves.toEqual({
      state: "ok", accessToken: "v2-access", refreshToken: "v2-refresh", expires: NOW + 60 * 60 * 1000,
    });
    await expect(read(own({ access: "" }))).resolves.toEqual({ state: "no-access-token" });
    await expect(read(own({ refresh: "" }))).resolves.toEqual({
      state: "no-refresh-token", accessToken: "v2-access", expires: NOW + 60 * 60 * 1000,
    });
    await expect(read(own({ expires: NOW + 60_000 }))).resolves.toEqual({
      state: "auth-expired", expires: NOW + 60_000, mtimeMs: null,
    });
    await expect(read(own({ expires: NOW + 60_001 }))).resolves.toMatchObject({ state: "ok" });
    await expect(read(own({ methodID: "other-plugin" }))).resolves.toBeUndefined();
    await expect(read({ type: "api", key: "sk" })).resolves.toBeUndefined();
    await expect(read(own(), null)).resolves.toBeUndefined();
  });

  it("serves usage from the V2 credential without reading auth.json", async () => {
    claudeCliMissing();
    vi.mocked(fetchWithTimeout).mockResolvedValue(response(usage));
    setAnthropicAuthStateReader(createV2AnthropicAuthStateReader(v2Context(own()) as never));
    await expect(hasAnthropicCredentialsConfigured()).resolves.toBe(true);
    const diagnostics = await getAnthropicDiagnostics();
    expect(diagnostics.statusSource).toBe("claude-credentials-oauth-api");
    expect(diagnostics.status?.five_hour.percentRemaining).toBe(75);
    expect(vi.mocked(fetchWithTimeout).mock.calls[0]![1]).toMatchObject({
      headers: { Authorization: "Bearer v2-access" },
    });
    expect(readAuthFileCached).not.toHaveBeenCalled();
  });

  it("falls back to auth.json when there is no own V2 OAuth connection", async () => {
    claudeCliMissing();
    vi.mocked(readAuthFileCached).mockResolvedValue({
      anthropic: { type: "oauth", access: "v1-access", refresh: "v1-refresh", expires: Date.now() + 3_600_000 },
    });
    vi.mocked(fetchWithTimeout).mockResolvedValue(response(usage));
    setAnthropicAuthStateReader(createV2AnthropicAuthStateReader(v2Context({ type: "api", key: "sk" }) as never));
    const diagnostics = await getAnthropicDiagnostics();
    expect(diagnostics.statusSupported).toBe(true);
    expect(vi.mocked(fetchWithTimeout).mock.calls[0]![1]).toMatchObject({
      headers: { Authorization: "Bearer v1-access" },
    });
  });

  it("reports an expired V2 credential without calling the usage API", async () => {
    claudeCliMissing();
    setAnthropicAuthStateReader(createV2AnthropicAuthStateReader(
      v2Context(own({ expires: Date.now() + 30_000 })) as never,
    ));
    const diagnostics = await getAnthropicDiagnostics();
    expect(diagnostics.statusSource).toBe("auth-expired");
    expect(fetchWithTimeout).not.toHaveBeenCalled();
  });

  it("re-reads the V2 reader, not auth.json, after a 401", async () => {
    claudeCliMissing();
    const reader = vi.fn()
      .mockResolvedValueOnce({ state: "ok", accessToken: "old", refreshToken: "r" })
      .mockResolvedValueOnce({ state: "ok", accessToken: "old", refreshToken: "r" })
      .mockResolvedValue({ state: "ok", accessToken: "rotated", refreshToken: "r", expires: Date.now() + 3_600_000 });
    setAnthropicAuthStateReader(reader);
    vi.mocked(fetchWithTimeout)
      .mockResolvedValueOnce(response({ error: "unauthorized" }, 401))
      .mockResolvedValueOnce(response(usage));
    const diagnostics = await getAnthropicDiagnostics();
    expect(diagnostics.statusSupported).toBe(true);
    expect(vi.mocked(fetchWithTimeout).mock.calls[1]![1]).toMatchObject({
      headers: { Authorization: "Bearer rotated" },
    });
    expect(readAuthFileCached).not.toHaveBeenCalled();
  });

  it("keeps the V1 auth.json behavior when no reader is set", async () => {
    claudeCliMissing();
    vi.mocked(readAuthFileCached).mockResolvedValue({
      anthropic: { type: "oauth", access: "v1-access", refresh: "v1-refresh", expires: Date.now() + 3_600_000 },
    });
    vi.mocked(fetchWithTimeout).mockResolvedValue(response(usage));
    const diagnostics = await getAnthropicDiagnostics();
    expect(diagnostics.status?.seven_day.percentRemaining).toBe(60);
    expect(vi.mocked(fetchWithTimeout).mock.calls[0]![1]).toMatchObject({
      headers: { Authorization: "Bearer v1-access" },
    });
  });
});
