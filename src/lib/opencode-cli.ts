import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

/** Name of the OpenCode V2 executable the CLI delegates to. */
export const OPENCODE_COMMAND = "opencode";

export const OPENCODE_MISSING_MESSAGE =
  "OpenCode CLI (`opencode`) was not found on PATH. Install OpenCode V2 and try again.";

export type OpencodeRunResult =
  | { kind: "missing" }
  | { kind: "exited"; code: number; stdout: string; stderr: string };

export interface OpencodeRunOptions {
  /**
   * Inherit stdin/stdout/stderr so the user can answer `opencode` prompts (for example
   * `opencode auth login`). Nothing is captured: stdout/stderr come back empty.
   */
  interactive?: boolean;
}

/** Runs `opencode <args>` and captures its result; injectable for tests. */
export type OpencodeRunner = (
  args: readonly string[],
  options?: OpencodeRunOptions,
) => Promise<OpencodeRunResult>;

const SAFE_ARG = /^[A-Za-z0-9@/._:=-]+$/;

export function formatOpencodeCommand(args: readonly string[]): string {
  return [OPENCODE_COMMAND, ...args].join(" ");
}

/** Formats a failed run as message lines: the exit code first, then trimmed stderr lines. */
export function describeOpencodeFailure(args: readonly string[], code: number, stderr: string): string[] {
  const lines = [`\`${formatOpencodeCommand(args)}\` failed with exit code ${code}.`];
  const detail = stderr.trim();
  if (detail) lines.push(detail);
  return lines;
}

function getPathValue(env: NodeJS.ProcessEnv): string {
  return env.PATH ?? env.Path ?? env.path ?? "";
}

/** Windows lookup through PATH and PATHEXT, so a missing binary is detected without a shell. */
function resolveWindowsExecutable(env: NodeJS.ProcessEnv): string | undefined {
  const extensions = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((ext) => ext.trim())
    .filter(Boolean);
  for (const dir of getPathValue(env).split(delimiter)) {
    if (!dir) continue;
    for (const ext of extensions) {
      const candidate = join(dir, `${OPENCODE_COMMAND}${ext.toLowerCase()}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

export function createOpencodeRunner(
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): OpencodeRunner {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;

  return async (args, runOptions = {}) => {
    for (const arg of args) {
      if (!SAFE_ARG.test(arg)) throw new Error(`Unsafe opencode argument: ${arg}`);
    }

    let command = OPENCODE_COMMAND;
    let shell = false;
    if (platform === "win32") {
      const resolved = resolveWindowsExecutable(env);
      if (!resolved) return { kind: "missing" };
      // npm-style shims (.cmd/.bat) can only be started through the shell.
      shell = /\.(cmd|bat)$/i.test(resolved);
      command = shell ? `"${resolved}" ${args.join(" ")}` : resolved;
    }

    return await new Promise<OpencodeRunResult>((resolveResult) => {
      let stdout = "";
      let stderr = "";
      let settled = false;
      const finish = (result: OpencodeRunResult) => {
        if (settled) return;
        settled = true;
        resolveResult(result);
      };

      const stdio = runOptions.interactive
        ? ("inherit" as const)
        : (["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"]);
      const child = shell
        ? spawn(command, { env, shell: true, windowsHide: true, stdio })
        : spawn(command, [...args], { env, windowsHide: true, stdio });
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr?.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") {
          finish({ kind: "missing" });
          return;
        }
        finish({ kind: "exited", code: 1, stdout, stderr: `${stderr}${error.message}\n` });
      });
      child.on("close", (code) => {
        finish({ kind: "exited", code: code ?? 1, stdout, stderr });
      });
    });
  };
}
