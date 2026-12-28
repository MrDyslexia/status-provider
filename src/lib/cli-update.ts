import {
  createOpencodeRunner,
  describeOpencodeFailure,
  formatOpencodeCommand,
  OPENCODE_MISSING_MESSAGE,
  type OpencodeRunner,
} from "./opencode-cli.js";

const PLUGIN_UPDATE_ARGS = ["plugin", "update", "status-provider"] as const;

export interface RunCliUpdateCommandOptions {
  argv?: string[];
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
  runOpencode?: OpencodeRunner;
}

function parseArgs(argv: string[]): { dryRun: boolean } {
  let dryRun = false;
  for (const arg of argv) {
    if (arg === "--dry-run" || arg === "-n") {
      dryRun = true;
      continue;
    }
    throw new Error(`Unknown update argument: ${arg}`);
  }
  return { dryRun };
}

function withNewline(text: string): string {
  return text.endsWith("\n") ? text : `${text}\n`;
}

/** Updates the plugin by delegating to `opencode plugin update status-provider` (OpenCode V2). */
export async function runCliUpdateCommand(
  options: RunCliUpdateCommandOptions = {},
): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const command = formatOpencodeCommand(PLUGIN_UPDATE_ARGS);

  try {
    const args = parseArgs(options.argv ?? process.argv.slice(3));
    if (args.dryRun) {
      stdout.write(`Dry run: would run ${command}\n`);
      return 0;
    }

    stdout.write(`Running: ${command}\n`);
    const run = options.runOpencode ?? createOpencodeRunner();
    const result = await run(PLUGIN_UPDATE_ARGS);
    if (result.kind === "missing") {
      stderr.write(`${OPENCODE_MISSING_MESSAGE}\n`);
      return 1;
    }
    if (result.stdout.trim()) stdout.write(withNewline(result.stdout));
    if (result.code !== 0) {
      for (const line of describeOpencodeFailure(PLUGIN_UPDATE_ARGS, result.code, result.stderr)) {
        stderr.write(`${line}\n`);
      }
      return result.code;
    }
    if (result.stderr.trim()) stderr.write(withNewline(result.stderr));

    stdout.write("Restart OpenCode to load the updated plugin.\n");
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`status-provider update failed: ${message}\n`);
    return 1;
  }
}
