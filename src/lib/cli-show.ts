import { sanitizeSingleLineDisplayText } from "./display-sanitize.js";
import {
  createOpencodeRunner,
  describeOpencodeFailure,
  OPENCODE_MISSING_MESSAGE,
  type OpencodeRunner,
} from "./opencode-cli.js";

export interface RunCliShowCommandOptions {
  argv?: string[];
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
  runOpencode?: OpencodeRunner;
}

type ParsedShowArgs =
  | { ok: true; providerId?: string; help: boolean }
  | { ok: false; error: string };

interface AuthConnection {
  label?: string;
  type?: string;
  method?: string;
}

export interface AuthIntegration {
  id: string;
  name?: string;
  connections: AuthConnection[];
}

export const AUTH_LIST_ARGS = ["auth", "list", "--format", "json"] as const;

const SHOW_USAGE = [
  "Usage:",
  "  npx status-provider show [--provider <integration-id>]",
  "",
  "Prints which OpenCode integrations are connected (from `opencode auth list`).",
  "",
  "Options:",
  "  --provider <integration-id>  Show one integration only",
  "  --help, -h                   Show help",
].join("\n");

function parseShowArgs(argv: string[]): ParsedShowArgs {
  let providerId: string | undefined;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];

    if (arg === "--help" || arg === "-h") {
      return { ok: true, help: true };
    }

    if (arg === "--provider") {
      const value = argv[index + 1];
      if (!value || value.startsWith("-")) {
        return { ok: false, error: "Missing value for --provider." };
      }
      if (providerId) {
        return { ok: false, error: "Specify --provider only once." };
      }
      providerId = value;
      index += 1;
      continue;
    }

    if (arg.startsWith("--provider=")) {
      const value = arg.slice("--provider=".length).trim();
      if (!value) {
        return { ok: false, error: "Missing value for --provider." };
      }
      if (providerId) {
        return { ok: false, error: "Specify --provider only once." };
      }
      providerId = value;
      continue;
    }

    if (arg.startsWith("-")) {
      return { ok: false, error: `Unknown option: ${arg}` };
    }

    return { ok: false, error: `Unexpected argument: ${arg}` };
  }

  return { ok: true, providerId, help: false };
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Parses the `opencode auth list --format json` list; returns undefined for any other shape. */
export function parseAuthList(raw: string): AuthIntegration[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;

  const integrations: AuthIntegration[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") return undefined;
    const record = item as Record<string, unknown>;
    const id = optionalString(record.id);
    if (!id) return undefined;
    const connections = Array.isArray(record.connections) ? record.connections : [];
    integrations.push({
      id,
      name: optionalString(record.name),
      connections: connections
        .filter((connection): connection is Record<string, unknown> =>
          Boolean(connection) && typeof connection === "object",
        )
        .map((connection) => ({
          label: optionalString(connection.label),
          type: optionalString(connection.type),
          method: optionalString(connection.method),
        })),
    });
  }
  return integrations;
}

function formatIntegration(integration: AuthIntegration): string[] {
  const id = sanitizeSingleLineDisplayText(integration.id);
  const name = integration.name ? sanitizeSingleLineDisplayText(integration.name) : undefined;
  const lines = [`  ${name && name !== id ? `${name} (${id})` : id}`];
  for (const connection of integration.connections) {
    const label = connection.label ? sanitizeSingleLineDisplayText(connection.label) : "(unnamed)";
    const kinds = [connection.type, connection.method]
      .filter((value): value is string => Boolean(value))
      .map((value) => sanitizeSingleLineDisplayText(value));
    lines.push(`    - ${label}${kinds.length > 0 ? ` [${kinds.join(", ")}]` : ""}`);
  }
  return lines;
}

function writeLine(stream: Pick<NodeJS.WriteStream, "write">, message: string): void {
  stream.write(message.endsWith("\n") ? message : `${message}\n`);
}

export async function runCliShowCommand(options: RunCliShowCommandOptions = {}): Promise<number> {
  const argv = options.argv ?? process.argv.slice(3);
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;

  const parsed = parseShowArgs(argv);
  if (!parsed.ok) {
    writeLine(stderr, parsed.error);
    writeLine(stderr, SHOW_USAGE);
    return 1;
  }

  if (parsed.help) {
    writeLine(stdout, SHOW_USAGE);
    return 0;
  }

  try {
    const run = options.runOpencode ?? createOpencodeRunner();
    const result = await run(AUTH_LIST_ARGS);
    if (result.kind === "missing") {
      writeLine(stderr, OPENCODE_MISSING_MESSAGE);
      return 1;
    }
    if (result.code !== 0) {
      for (const line of describeOpencodeFailure(AUTH_LIST_ARGS, result.code, result.stderr)) {
        writeLine(stderr, line);
      }
      return 1;
    }

    const integrations = parseAuthList(result.stdout);
    if (!integrations) {
      writeLine(
        stderr,
        "`opencode auth list --format json` returned output that is not the expected JSON list.",
      );
      return 1;
    }

    const connected = integrations.filter((integration) => integration.connections.length > 0);
    if (connected.length === 0) {
      writeLine(
        stderr,
        "No OpenCode integrations are connected. Connect one with `opencode auth login`.",
      );
      return 1;
    }

    let selected = connected;
    if (parsed.providerId) {
      const wanted = parsed.providerId.toLowerCase();
      selected = connected.filter((integration) => integration.id.toLowerCase() === wanted);
      if (selected.length === 0) {
        const ids = connected.map((integration) => sanitizeSingleLineDisplayText(integration.id));
        writeLine(
          stderr,
          `Integration "${sanitizeSingleLineDisplayText(parsed.providerId)}" is not connected. Connected: ${ids.join(", ")}.`,
        );
        return 1;
      }
    }

    writeLine(
      stdout,
      ["Connected OpenCode integrations:", ...selected.flatMap(formatIntegration)].join("\n"),
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeLine(stderr, `Failed to show status: ${message}`);
    return 1;
  }
}
