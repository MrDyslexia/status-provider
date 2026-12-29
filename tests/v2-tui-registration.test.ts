import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveV2SurfaceRegistration } from "../src/lib/v2-tui-registration.js";

describe("V2 TUI surface registration (V1 tui-runtime toggles)", () => {
  let tempDir: string;
  let workspace: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "status-provider-v2-reg-"));
    workspace = join(tempDir, "workspace");
    mkdirSync(join(workspace, "status-provider"), { recursive: true });
    vi.stubEnv("HOME", tempDir);
    vi.stubEnv("USERPROFILE", tempDir);
    vi.stubEnv("APPDATA", join(tempDir, "appdata"));
    vi.stubEnv("LOCALAPPDATA", join(tempDir, "localappdata"));
    vi.stubEnv("XDG_CONFIG_HOME", join(tempDir, "xdg-config"));
    vi.stubEnv("XDG_DATA_HOME", join(tempDir, "xdg-data"));
    vi.stubEnv("XDG_CACHE_HOME", join(tempDir, "xdg-cache"));
    vi.stubEnv("XDG_STATE_HOME", join(tempDir, "xdg-state"));
    // OPENCODE_CONFIG_DIR would replace the workspace config root.
    vi.stubEnv("OPENCODE_CONFIG_DIR", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function writeConfig(config: unknown): void {
    writeFileSync(join(workspace, "status-provider", "config.json"), JSON.stringify(config), "utf8");
  }

  function context(client: unknown = {}) {
    const location = { directory: workspace };
    return {
      location,
      options: {},
      client,
      data: { location: { default: () => location, provider: { list: () => [] } } },
    };
  }

  it("uses the V1 defaults: sidebar on, compact off", async () => {
    await expect(resolveV2SurfaceRegistration(context() as never)).resolves.toEqual({
      sidebar: { enabled: true },
      compact: {
        enabled: false, homeBottom: false, sessionPrompt: false,
        hasNativeProviderStatus: false, suppressedByNativeProviderStatus: false,
      },
    });
  });

  it("gates the sidebar on tuiSidebarPanel.enabled and the global enabled flag", async () => {
    writeConfig({ tuiSidebarPanel: { enabled: false } });
    expect((await resolveV2SurfaceRegistration(context() as never)).sidebar).toEqual({ enabled: false });
    writeConfig({ enabled: false, tuiCompactStatus: { enabled: true } });
    const registration = await resolveV2SurfaceRegistration(context() as never);
    expect(registration.sidebar).toEqual({ enabled: false });
    expect(registration.compact.enabled).toBe(false);
  });

  it("gates the prompt and home lines on tuiCompactStatus.enabled/sessionPrompt/homeBottom", async () => {
    writeConfig({ tuiCompactStatus: { enabled: true, homeBottom: false, sessionPrompt: true } });
    expect((await resolveV2SurfaceRegistration(context() as never)).compact).toMatchObject({
      enabled: true, homeBottom: false, sessionPrompt: true,
    });
    writeConfig({ tuiCompactStatus: { enabled: true, homeBottom: true, sessionPrompt: false } });
    expect((await resolveV2SurfaceRegistration(context() as never)).compact).toMatchObject({
      enabled: true, homeBottom: true, sessionPrompt: false,
    });
  });

  it("suppresses the compact line when the V2 host has usage limits and suppression is on", async () => {
    const client = { experimental: { usage: { limits: vi.fn() } } };
    writeConfig({ tuiCompactStatus: { enabled: true } });
    expect(await resolveV2SurfaceRegistration(context(client) as never)).toEqual({
      sidebar: { enabled: true },
      compact: {
        enabled: false, homeBottom: false, sessionPrompt: false,
        hasNativeProviderStatus: true, suppressedByNativeProviderStatus: true,
      },
    });
    expect(client.experimental.usage.limits).not.toHaveBeenCalled();
    writeConfig({ tuiCompactStatus: { enabled: true, suppressWhenNativeProviderStatus: false } });
    expect((await resolveV2SurfaceRegistration(context(client) as never)).compact).toEqual({
      enabled: true, homeBottom: true, sessionPrompt: true,
      hasNativeProviderStatus: true, suppressedByNativeProviderStatus: false,
    });
  });
});
