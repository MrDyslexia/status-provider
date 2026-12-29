import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const runtimeMocks = vi.hoisted(() => ({
  getOpencodeRuntimeDirCandidates: vi.fn(),
}));

vi.mock("../src/lib/opencode-runtime-paths.js", () => ({
  getOpencodeRuntimeDirCandidates: runtimeMocks.getOpencodeRuntimeDirCandidates,
}));

import { inspectPluginConfig, isStatusPluginsEntry } from "../src/lib/plugin-config-diagnostics.js";

describe("isStatusPluginsEntry (V2 `plugins` entries)", () => {
  it("matches npm specs, local clone paths and file URLs of this package", () => {
    for (const spec of [
      "status-provider",
      "status-provider@0.4.0",
      "@mrdyslexia/status-provider",
      "C:/Users/pc/Documents/Proyectos/status-provider",
      "C:\\Users\\pc\\Documents\\Proyectos\\status-provider\\",
      "/home/me/src/status-provider/dist/server-v2.js",
      "file:///home/me/src/status-provider",
    ]) expect(isStatusPluginsEntry(spec), spec).toBe(true);
  });

  it("does not match other packages or look-alike folders", () => {
    for (const spec of ["opencode-gemini-auth", "/home/me/status-provider-fork", "status-providers", ""]) {
      expect(isStatusPluginsEntry(spec), spec).toBe(false);
    }
  });
});

describe("inspectPluginConfig", () => {
  let tempDir: string;
  let projectDir: string;
  let globalDir: string;
  let envDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "status-provider-plugins-diag-"));
    projectDir = join(tempDir, "project");
    globalDir = join(tempDir, "global", "opencode");
    envDir = join(tempDir, "env-config");
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(globalDir, { recursive: true });
    mkdirSync(envDir, { recursive: true });
    runtimeMocks.getOpencodeRuntimeDirCandidates.mockReturnValue({ configDirs: [globalDir] });
    vi.stubEnv("OPENCODE_CONFIG_DIR", envDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(tempDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  const roots = () => ({ workspaceRoot: projectDir, configRoot: projectDir });

  it("finds the `plugins` entry in opencode.json(c) across global, OPENCODE_CONFIG_DIR and workspace dirs", async () => {
    writeFileSync(join(globalDir, "opencode.json"), JSON.stringify({ plugins: ["opencode-gemini-auth"] }));
    writeFileSync(join(envDir, "opencode.jsonc"), `{
      // local clone
      "plugins": ["/home/me/src/status-provider"],
    }`);
    writeFileSync(join(projectDir, "opencode.json"), JSON.stringify({ plugins: [["status-provider@0.4.0", { a: 1 }]] }));

    const diagnostics = await inspectPluginConfig({ roots: roots() });
    expect(diagnostics.candidatePaths).toEqual([
      join(globalDir, "opencode.json"), join(globalDir, "opencode.jsonc"),
      join(envDir, "opencode.json"), join(envDir, "opencode.jsonc"),
      join(projectDir, "opencode.json"), join(projectDir, "opencode.jsonc"),
      join(projectDir, ".opencode", "opencode.json"), join(projectDir, ".opencode", "opencode.jsonc"),
    ]);
    expect(diagnostics.presentPaths).toEqual([
      join(globalDir, "opencode.json"), join(envDir, "opencode.jsonc"), join(projectDir, "opencode.json"),
    ]);
    expect(diagnostics.statusPluginConfigured).toBe(true);
    expect(diagnostics.statusPluginConfigPaths).toEqual([join(envDir, "opencode.jsonc"), join(projectDir, "opencode.json")]);
    expect(diagnostics.statusPluginEntries).toEqual(["/home/me/src/status-provider", "status-provider@0.4.0"]);
  });

  it("ignores the V1 `plugin` key and tui.json", async () => {
    writeFileSync(join(projectDir, "opencode.json"), JSON.stringify({ plugin: ["status-provider"] }));
    writeFileSync(join(projectDir, "tui.json"), JSON.stringify({ plugin: ["status-provider"] }));
    const diagnostics = await inspectPluginConfig({ roots: roots() });
    expect(diagnostics.presentPaths).toEqual([join(projectDir, "opencode.json")]);
    expect(diagnostics.statusPluginConfigured).toBe(false);
    expect(diagnostics.statusPluginConfigPaths).toEqual([]);
    expect(diagnostics.statusPluginEntries).toEqual([]);
  });

  it("survives unreadable or malformed config files", async () => {
    writeFileSync(join(projectDir, "opencode.json"), "{ not json");
    const diagnostics = await inspectPluginConfig({ roots: roots() });
    expect(diagnostics.statusPluginConfigured).toBe(false);
  });
});
