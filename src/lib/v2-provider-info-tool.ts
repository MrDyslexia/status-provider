import type { Plugin } from "@opencode/plugin";

type ProviderInfoArgs = { refreshGoogleTokens?: boolean; skewMs?: number; force?: boolean };

export type RunProviderInfoTool = (
  args: ProviderInfoArgs,
  context: { sessionID: string; metadata(input: { title?: string }): void },
  deliver: (sessionID: string, text: string) => Promise<void>,
) => Promise<string>;

/** Same wording as the V1 `tool()` definition in src/plugin.ts. */
export const PROVIDER_INFO_TOOL_DESCRIPTION =
  "Diagnostics for toast + TUI + pricing + local storage (includes unknown pricing report).";

/** JSON Schema equivalent of the V1 zod args (all optional; skewMs a non-negative integer). */
export const PROVIDER_INFO_TOOL_INPUT = {
  type: "object",
  properties: {
    refreshGoogleTokens: {
      type: "boolean",
      description: "If true, refresh Google Antigravity access tokens before reporting",
    },
    skewMs: {
      type: "integer",
      minimum: 0,
      description: "Refresh tokens expiring within this window (ms). Default: 120000",
    },
    force: { type: "boolean", description: "If true, refresh even if cached token looks valid" },
  },
} as const;

/** Keep only well-typed arguments, whatever the host validation did. */
function parseArgs(input: unknown): ProviderInfoArgs {
  const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const args: ProviderInfoArgs = {};
  if (typeof value.refreshGoogleTokens === "boolean") args.refreshGoogleTokens = value.refreshGoogleTokens;
  if (typeof value.skewMs === "number" && Number.isInteger(value.skewMs) && value.skewMs >= 0) args.skewMs = value.skewMs;
  if (typeof value.force === "boolean") args.force = value.force;
  return args;
}

/**
 * Register `status_provider_info` through `tool.transform`. The tool output stays the V1
 * empty string; the report itself is delivered privately (V2 report panel).
 */
export async function registerProviderInfoTool(
  context: Pick<Plugin.Context, "tool">,
  run: RunProviderInfoTool,
  deliver: (sessionID: string, text: string) => Promise<void>,
) {
  return await context.tool.transform((editor) => editor.add({
    name: "status_provider_info",
    description: PROVIDER_INFO_TOOL_DESCRIPTION,
    input: PROVIDER_INFO_TOOL_INPUT,
    async execute(input, toolContext) {
      let title: string | undefined;
      const content = await run(
        parseArgs(input),
        {
          sessionID: toolContext.sessionID,
          metadata(update) {
            if (typeof update.title === "string") title = update.title;
          },
        },
        deliver,
      );
      return { content, ...(title === undefined ? {} : { metadata: { title } }) };
    },
  }));
}
