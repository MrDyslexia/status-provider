import { describe, expect, it, vi } from "vitest";

import { runCliUpdateCommand } from "../src/lib/cli-update.js";
import type { OpencodeRunner } from "../src/lib/opencode-cli.js";

function outputBuffer(): { stream: { write: (chunk: string) => boolean }; text: () => string } {
  let value = "";
  return {
    stream: {
      write(chunk: string) {
        value += chunk;
        return true;
      },
    },
    text: () => value,
  };
}

async function update(argv: string[], runOpencode: OpencodeRunner) {
  const stdout = outputBuffer();
  const stderr = outputBuffer();
  const code = await runCliUpdateCommand({
    argv,
    stdout: stdout.stream as any,
    stderr: stderr.stream as any,
    runOpencode,
  });
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

describe("status-provider update (OpenCode V2)", () => {
  it("delegates to opencode plugin update status-provider and forwards its output", async () => {
    const run = vi
      .fn<OpencodeRunner>()
      .mockResolvedValue({ kind: "exited", code: 0, stdout: "updated status-provider\n", stderr: "" });

    const result = await update([], run);

    expect(run).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledWith(["plugin", "update", "status-provider"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      [
        "Running: opencode plugin update status-provider",
        "updated status-provider",
        "Restart OpenCode to load the updated plugin.",
        "",
      ].join("\n"),
    );
    expect(result.stderr).toBe("");
  });

  it("surfaces the exit code and stderr when opencode plugin update fails", async () => {
    const run = vi
      .fn<OpencodeRunner>()
      .mockResolvedValue({ kind: "exited", code: 4, stdout: "", stderr: "plugin not configured\n" });

    const result = await update([], run);

    expect(result.code).toBe(4);
    expect(result.stderr).toBe(
      "`opencode plugin update status-provider` failed with exit code 4.\nplugin not configured\n",
    );
    expect(result.stdout).not.toContain("Restart OpenCode");
  });

  it("fails clearly when opencode is missing", async () => {
    const run = vi.fn<OpencodeRunner>().mockResolvedValue({ kind: "missing" });

    const result = await update([], run);

    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      "OpenCode CLI (`opencode`) was not found on PATH. Install OpenCode V2 and try again.\n",
    );
  });

  it("prints the command without running it for --dry-run", async () => {
    const run = vi.fn<OpencodeRunner>();

    const result = await update(["--dry-run"], run);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe("Dry run: would run opencode plugin update status-provider\n");
    expect(run).not.toHaveBeenCalled();
  });

  it("rejects the removed V1 scope flags without running opencode", async () => {
    const run = vi.fn<OpencodeRunner>();

    const result = await update(["--global"], run);

    expect(result.code).toBe(1);
    expect(result.stderr).toBe("status-provider update failed: Unknown update argument: --global\n");
    expect(run).not.toHaveBeenCalled();
  });
});
