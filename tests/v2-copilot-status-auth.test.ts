import { homedir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRuntimePathsMockModule } from "./helpers/trusted-config-test-harness.js";

const fsMocks = vi.hoisted(() => ({
  existsSync: vi.fn(() => false),
  readFileSync: vi.fn(),
}));
const authMocks = vi.hoisted(() => ({ readAuthFile: vi.fn() }));

vi.mock("fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("fs")>()),
  existsSync: fsMocks.existsSync,
  readFileSync: fsMocks.readFileSync,
}));
vi.mock("../src/lib/opencode-runtime-paths.js", () => createRuntimePathsMockModule());
vi.mock("../src/lib/opencode-auth.js", () => ({ readAuthFile: authMocks.readAuthFile }));

import {
  hasCopilotStatusRuntimeAvailable,
  queryCopilotStatus,
  setCopilotStatusSource,
} from "../src/lib/copilot.js";
import { createV2CopilotStatusSource } from "../src/lib/v2-copilot-status-auth.js";

const USER_URL = "https://api.github.com/copilot_internal/user";
const patPath = join(homedir(), ".config", "opencode", "copilot-status-token.json");

function hostContext(credential: unknown, connection: unknown = { id: "c1" }) {
  return {
    integration: {
      connection: {
        active: vi.fn(async () => connection),
        resolve: vi.fn(async () => credential),
        status: vi.fn(),
      },
    },
  };
}

/** Credential shape written by OpenCode 2.6.7 "Login with GitHub Copilot" (method `device`). */
function deviceCredential(overrides: Record<string, unknown> = {}) {
  return { type: "oauth", methodID: "device", refresh: "gho_v2", access: "gho_v2", expires: 0, ...overrides };
}

function userStatusFetch() {
  return vi.fn(async (url: unknown) => String(url) === USER_URL
    ? new Response(JSON.stringify({ status: { used: 12, limit: 300, reset_at: "2026-02-01T00:00:00.000Z" } }), { status: 200 })
    : new Response("not found", { status: 404 }));
}

describe("Copilot usage status from the V2 GitHub Copilot connection", () => {
  let restore: (() => void) | undefined;
  let fetchMock: ReturnType<typeof userStatusFetch>;

  function install(context: ReturnType<typeof hostContext>): void {
    restore = setCopilotStatusSource(createV2CopilotStatusSource(context));
  }

  beforeEach(() => {
    fsMocks.existsSync.mockReset().mockReturnValue(false);
    fsMocks.readFileSync.mockReset();
    authMocks.readAuthFile.mockReset().mockResolvedValue({
      "github-copilot": { type: "oauth", access: "gho_v1", refresh: "gho_v1" },
    });
    fetchMock = userStatusFetch();
    vi.stubGlobal("fetch", fetchMock as never);
  });

  afterEach(() => {
    restore?.();
    restore = undefined;
    vi.unstubAllGlobals();
  });

  it("sends the device-login token to /copilot_internal/user instead of the V1 auth file token", async () => {
    const host = hostContext(deviceCredential());
    install(host);

    await expect(queryCopilotStatus()).resolves.toMatchObject({
      success: true, mode: "user_status", used: 12, total: 300,
    });
    expect(host.integration.connection.active).toHaveBeenCalledWith("github-copilot");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]![1] as RequestInit | undefined;
    expect(String(fetchMock.mock.calls[0]![0])).toBe(USER_URL);
    expect(init?.headers).toMatchObject({ Authorization: "Bearer gho_v2" });
    expect(authMocks.readAuthFile).not.toHaveBeenCalled();
    expect(host.integration.connection.status).not.toHaveBeenCalled();
    await expect(hasCopilotStatusRuntimeAvailable()).resolves.toBe(true);
  });

  it("keeps the V1 auth file when no V2 connection is active", async () => {
    install(hostContext(undefined, null));

    await expect(queryCopilotStatus()).resolves.toMatchObject({ success: true, used: 12 });
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ headers: { Authorization: "Bearer gho_v1" } });
  });

  it("keeps the V1 auth file when the V2 read fails", async () => {
    const host = hostContext(undefined);
    host.integration.connection.active.mockRejectedValue(new Error("host unavailable"));
    install(host);

    await expect(queryCopilotStatus()).resolves.toMatchObject({ success: true, used: 12 });
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ headers: { Authorization: "Bearer gho_v1" } });
  });

  it.each([
    [
      "a GitHub Enterprise login",
      deviceCredential({ metadata: { enterpriseUrl: "company.ghe.com" } }),
      "GitHub Copilot Enterprise login (company.ghe.com) is not supported for usage status; configure copilot-status-token.json",
    ],
    [
      "another OAuth method",
      deviceCredential({ methodID: "other-plugin" }),
      'Unsupported GitHub Copilot login method "other-plugin"; usage status needs "Login with GitHub Copilot"',
    ],
    [
      "an API key or env connection",
      { type: "key", key: "ghp_secret" },
      'Unsupported GitHub Copilot credential type "key"; usage status needs "Login with GitHub Copilot"',
    ],
    [
      "an unexpected credential type",
      { type: "t ghp_SECRET!", access: "ghp_SECRET" },
      'Unsupported GitHub Copilot credential type "unknown"; usage status needs "Login with GitHub Copilot"',
    ],
  ])("reports %s as a visible error and never sends its token", async (_label, credential, message) => {
    install(hostContext(credential));

    await expect(queryCopilotStatus()).resolves.toEqual({ success: false, error: message });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(authMocks.readAuthFile).not.toHaveBeenCalled();
    await expect(hasCopilotStatusRuntimeAvailable()).resolves.toBe(true);
  });

  it("reports a device login without an access token like V1", async () => {
    install(hostContext(deviceCredential({ access: " " })));

    await expect(queryCopilotStatus()).resolves.toEqual({
      success: false,
      error: "Copilot OAuth auth is configured but missing an access token required for GitHub /copilot_internal/user.",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps PAT billing config ahead of the V2 connection", async () => {
    fsMocks.existsSync.mockImplementation((path: string) => path === patPath);
    fsMocks.readFileSync.mockReturnValue(JSON.stringify({ token: "github_pat_1", tier: "business" }));
    const host = hostContext(deviceCredential());
    install(host);

    await expect(queryCopilotStatus()).resolves.toEqual({
      success: false,
      error: expect.stringContaining("organization"),
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(host.integration.connection.active).not.toHaveBeenCalled();
  });
});
