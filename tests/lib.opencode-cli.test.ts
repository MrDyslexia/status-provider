import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createOpencodeRunner, OPENCODE_MISSING_MESSAGE } from "../src/lib/opencode-cli.js";

describe("opencode CLI runner", () => {
  let tempDir = "";

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    tempDir = "";
  });

  it("reports a missing opencode executable instead of throwing", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "status-provider-opencode-missing-"));
    const run = createOpencodeRunner({ env: { PATH: tempDir, Path: tempDir } });

    await expect(run(["auth", "list", "--format", "json"])).resolves.toEqual({ kind: "missing" });
    expect(OPENCODE_MISSING_MESSAGE).toContain("`opencode`");
  });

  it("runs the opencode executable found on PATH and captures exit code, stdout and stderr", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "status-provider-opencode-fake-"));
    if (process.platform === "win32") {
      writeFileSync(
        join(tempDir, "opencode.cmd"),
        "@echo off\r\necho args:%*\r\necho boom 1>&2\r\nexit /b 3\r\n",
        "utf8",
      );
    } else {
      const script = join(tempDir, "opencode");
      writeFileSync(script, '#!/bin/sh\necho "args:$*"\necho boom 1>&2\nexit 3\n', "utf8");
      chmodSync(script, 0o755);
    }
    const run = createOpencodeRunner({
      env: { ...process.env, PATH: tempDir, Path: tempDir },
    });

    const result = await run(["plugin", "add", "status-provider"]);

    expect(result.kind).toBe("exited");
    if (result.kind !== "exited") return;
    expect(result.code).toBe(3);
    expect(result.stdout.trim()).toBe("args:plugin add status-provider");
    expect(result.stderr.trim()).toBe("boom");
  });

  it("inherits stdio for interactive runs and still reports the exit code", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "status-provider-opencode-interactive-"));
    if (process.platform === "win32") {
      writeFileSync(join(tempDir, "opencode.cmd"), "@echo off\r\necho interactive-run\r\nexit /b 4\r\n", "utf8");
    } else {
      const script = join(tempDir, "opencode");
      writeFileSync(script, "#!/bin/sh\necho interactive-run\nexit 4\n", "utf8");
      chmodSync(script, 0o755);
    }
    const run = createOpencodeRunner({
      env: { ...process.env, PATH: tempDir, Path: tempDir },
    });

    const result = await run(["auth", "login", "zai-coding-plan"], { interactive: true });

    expect(result).toEqual({ kind: "exited", code: 4, stdout: "", stderr: "" });
  });
});
