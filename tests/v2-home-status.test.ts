import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createConfigModuleMock,
  createPluginTestClient,
  createPluginToolMockModule,
  createProvidersRegistryModuleMock,
  makeStatusProviderTestConfig,
} from "./helpers/plugin-test-harness.js";

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  getProviders: vi.fn(),
  maybeRefreshPricingSnapshot: vi.fn(),
}));

vi.mock("@opencode-ai/plugin", () => createPluginToolMockModule());
vi.mock("../src/lib/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/config.js")>()),
  ...createConfigModuleMock(mocks.loadConfig),
}));
vi.mock("../src/providers/registry.js", () => createProvidersRegistryModuleMock(mocks.getProviders));
// Keep the user's real OpenCode config dirs out of the diagnostics scan.
vi.mock("../src/lib/opencode-runtime-paths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/opencode-runtime-paths.js")>();
  return {
    ...actual,
    getOpencodeRuntimeDirCandidates: () => {
      const dirs = actual.getOpencodeRuntimeDirs();
      return { dataDirs: [dirs.dataDir], configDirs: [dirs.configDir], cacheDirs: [dirs.cacheDir], stateDirs: [dirs.stateDir] };
    },
  };
});
vi.mock("../src/lib/modelsdev-pricing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/modelsdev-pricing.js")>()),
  maybeRefreshPricingSnapshot: mocks.maybeRefreshPricingSnapshot,
}));

const anthropic = () => ({
  id: "anthropic",
  isAvailable: vi.fn().mockResolvedValue(true),
  matchesCurrentModel: () => true,
  fetch: vi.fn().mockResolvedValue({
    attempted: true,
    entries: [{ name: "Claude 5h", group: "Claude", label: "5h:", percentRemaining: 75 }],
    errors: [],
  }),
});

describe("V2 runtime: home compact line and status_provider_info delivery", () => {
  let root: string;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    root = mkdtempSync(join(tmpdir(), "sp-v2-home-"));
    vi.stubEnv("XDG_DATA_HOME", join(root, "data"));
    vi.stubEnv("XDG_CACHE_HOME", join(root, "cache"));
    vi.stubEnv("XDG_CONFIG_HOME", join(root, "config"));
    vi.stubEnv("XDG_STATE_HOME", join(root, "state"));
    vi.stubEnv("OPENCODE_CONFIG_DIR", join(root, "opencode-config"));
    mocks.getProviders.mockReturnValue([anthropic()]);
    mocks.maybeRefreshPricingSnapshot.mockResolvedValue({
      attempted: false,
      updated: false,
      state: { version: 1, updatedAt: Date.now() },
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  async function withRuntime<T>(run: (runtime: any) => Promise<T>, client = createPluginTestClient()): Promise<T> {
    const { createStatusProviderRuntime } = await import("../src/plugin.js");
    const runtime = await createStatusProviderRuntime({ client } as any, { directory: root });
    try {
      return await run(runtime);
    } finally {
      runtime.dispose();
    }
  }

  it("serves the home compact line from the server runtime when homeBottom is on", async () => {
    mocks.loadConfig.mockResolvedValue(makeStatusProviderTestConfig({
      enabled: true,
      enabledProviders: ["anthropic"],
      onlyCurrentModel: true,
      tuiCompactStatus: { ...makeStatusProviderTestConfig().tuiCompactStatus, enabled: true, homeBottom: true },
    }));
    const compact = await withRuntime((runtime) => runtime.loadHomeStatus());
    expect(compact.status).toBe("ready");
    expect(compact.text).toContain("75%");
  }, 60_000);

  it("reports the home line disabled with the default config (compact off)", async () => {
    mocks.loadConfig.mockResolvedValue(makeStatusProviderTestConfig({ enabled: true, enabledProviders: ["anthropic"] }));
    await expect(withRuntime((runtime) => runtime.loadHomeStatus())).resolves.toEqual({ status: "disabled" });
  }, 60_000);

  it("reports the home line disabled when homeBottom is off", async () => {
    mocks.loadConfig.mockResolvedValue(makeStatusProviderTestConfig({
      enabled: true,
      tuiCompactStatus: { ...makeStatusProviderTestConfig().tuiCompactStatus, enabled: true, homeBottom: false },
    }));
    await expect(withRuntime((runtime) => runtime.loadHomeStatus())).resolves.toEqual({ status: "disabled" });
  }, 60_000);

  it("delivers the status_provider_info report privately and returns the V1 empty output", async () => {
    mocks.loadConfig.mockResolvedValue(makeStatusProviderTestConfig({ enabled: true, enabledProviders: ["anthropic"] }));
    const client = createPluginTestClient();
    const deliver = vi.fn(async () => {});
    const metadata = vi.fn();
    const output = await withRuntime(
      (runtime) => runtime.runProviderInfoTool({}, { sessionID: "ses_1", metadata }, deliver),
      client,
    );
    expect(output).toBe("");
    expect(metadata).toHaveBeenCalledWith({ title: "Status Provider Info" });
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenCalledWith("ses_1", expect.stringContaining("# Status Provider Info"));
    expect(client.session.prompt).not.toHaveBeenCalled();
  }, 60_000);

  it("diagnostics report the V2 `plugins` entry and V2 tables instead of tui.json", async () => {
    mocks.loadConfig.mockResolvedValue(makeStatusProviderTestConfig({ enabled: true, enabledProviders: ["anthropic"] }));
    const configDir = join(root, "opencode-config");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "opencode.json"), JSON.stringify({ plugins: ["/home/me/src/status-provider"] }));
    writeFileSync(join(configDir, "tui.json"), JSON.stringify({ plugin: ["status-provider"] }));
    const text = await withRuntime(async (runtime) =>
      (await runtime.runReport({ command: "status-provider-info", sessionID: "ses_1" })) ?? "");
    expect(text).toContain("plugins:");
    expect(text).toContain("- status_plugin_configured: true");
    expect(text).toContain(`- status_plugin_paths: ${join(configDir, "opencode.json")}`);
    expect(text).toContain("- status_plugin_entries: /home/me/src/status-provider");
    expect(text).toContain("- storage_tables: session_v2, session_message");
    expect(text).not.toContain("tui:");
    expect(text).not.toContain("tui.json");
  }, 60_000);
});
