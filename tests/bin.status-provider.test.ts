import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeEach, describe, expect, it, vi } from "vitest";

const commandMocks = vi.hoisted(() => ({
  runInitInstaller: vi.fn(),
  runCliShowCommand: vi.fn(),
  runCliUpdateCommand: vi.fn(),
}));

vi.mock("../src/lib/init-installer.js", () => ({
  runInitInstaller: commandMocks.runInitInstaller,
}));

vi.mock("../src/lib/cli-show.js", () => ({
  runCliShowCommand: commandMocks.runCliShowCommand,
}));

vi.mock("../src/lib/cli-update.js", () => ({
  runCliUpdateCommand: commandMocks.runCliUpdateCommand,
}));

describe("status-provider bin", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    commandMocks.runInitInstaller.mockResolvedValue(0);
    commandMocks.runCliShowCommand.mockResolvedValue(0);
    commandMocks.runCliUpdateCommand.mockResolvedValue(0);
  });

  it("dispatches init to the interactive installer", async () => {
    const { main } = await import("../src/bin/status-provider.js");

    const code = await main(["init"]);

    expect(code).toBe(0);
    expect(commandMocks.runInitInstaller).toHaveBeenCalledOnce();
    expect(commandMocks.runCliShowCommand).not.toHaveBeenCalled();
  });

  it("accepts removed legacy-sync flag without error", async () => {
    const { main } = await import("../src/bin/status-provider.js");

    const code = await main(["init", "--removed-legacy-sync"]);

    expect(code).toBe(0);
    expect(commandMocks.runInitInstaller).toHaveBeenCalledOnce();
    expect(commandMocks.runCliShowCommand).not.toHaveBeenCalled();
  });

  it("dispatches init --dry-run as a preview run of the installer", async () => {
    const { main } = await import("../src/bin/status-provider.js");

    expect(await main(["init", "--dry-run"])).toBe(0);
    expect(await main(["init", "-n"])).toBe(0);

    expect(commandMocks.runInitInstaller.mock.calls).toEqual([[{ dryRun: true }], [{ dryRun: true }]]);
  });

  it("rejects unknown init options with usage", async () => {
    const { main } = await import("../src/bin/status-provider.js");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const code = await main(["init", "--bogus"]);

    expect(code).toBe(1);
    expect(commandMocks.runInitInstaller).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("dispatches show to the status CLI command", async () => {
    const { main } = await import("../src/bin/status-provider.js");

    const code = await main(["show"]);

    expect(code).toBe(0);
    expect(commandMocks.runCliShowCommand).toHaveBeenCalledWith({ argv: [] });
    expect(commandMocks.runInitInstaller).not.toHaveBeenCalled();
  });

  it("passes show provider args through to the status CLI command", async () => {
    const { main } = await import("../src/bin/status-provider.js");

    const code = await main(["show", "--provider", "copilot"]);

    expect(code).toBe(0);
    expect(commandMocks.runCliShowCommand).toHaveBeenCalledWith({
      argv: ["--provider", "copilot"],
    });
  });

  it("dispatches update args to the update command", async () => {
    const { main } = await import("../src/bin/status-provider.js");

    const code = await main(["update", "--global", "--dry-run"]);

    expect(code).toBe(0);
    expect(commandMocks.runCliUpdateCommand).toHaveBeenCalledWith({
      argv: ["--global", "--dry-run"],
    });
  });

  it("prints help and exits zero for --help", async () => {
    const { main } = await import("../src/bin/status-provider.js");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const code = await main(["--help"]);

    expect(code).toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Usage:"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("status-provider show"));
    log.mockRestore();
  });

  it("describes the OpenCode V2 delegation in --help", async () => {
    const { main } = await import("../src/bin/status-provider.js");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const code = await main(["--help"]);

    expect(code).toBe(0);
    const help = String(log.mock.calls[0]?.[0]);
    expect(help).toContain("npx status-provider update [--dry-run]");
    expect(help).toContain("opencode plugin add status-provider");
    expect(help).toContain("opencode plugin update status-provider");
    expect(help).toContain("opencode auth list");
    expect(help).toContain("npx status-provider init [--dry-run]");
    expect(help).toContain("opencode auth login");
    expect(help).not.toContain("--global|--project");
    log.mockRestore();
  });

  it("prints usage and exits non-zero for no args", async () => {
    const { main } = await import("../src/bin/status-provider.js");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const code = await main([]);

    expect(code).toBe(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Usage:"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("status-provider show"));
    log.mockRestore();
  });

  it("prints usage and exits non-zero for unknown commands", async () => {
    const { main } = await import("../src/bin/status-provider.js");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const code = await main(["wat"]);

    expect(code).toBe(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Usage:"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("status-provider show"));
    log.mockRestore();
  });

  it("treats symlinked bin paths as direct CLI execution", async () => {
    const { cliShouldRunMain } = await import("../src/bin/status-provider.js");

    const modulePath = fileURLToPath(new URL("../src/bin/status-provider.ts", import.meta.url));
    const tempDir = mkdtempSync(join(tmpdir(), "status-provider-bin-"));
    const symlinkPath = join(tempDir, "status-provider");

    try {
      symlinkSync(modulePath, symlinkPath);

      expect(cliShouldRunMain(symlinkPath, modulePath)).toBe(true);
      expect(cliShouldRunMain(join(tempDir, "other.js"), modulePath)).toBe(false);
      expect(cliShouldRunMain(undefined, modulePath)).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
