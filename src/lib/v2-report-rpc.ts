import type { Plugin } from "@opencode/plugin";
import { reportCommands, StatusProviderRpc } from "../rpc.js";
import type { TuiSessionStatusSurfaces } from "./tui-runtime.js";
import type { ContextEstimateResponse } from "./v2-context-hook.js";

const noContext = (): ContextEstimateResponse => ({ available: false, system: 0, skills: 0, tools: [] });

function parseSessionInput(input: unknown, message: string): string {
  if (
    !input || typeof input !== "object" || Array.isArray(input) ||
    typeof (input as Record<string, unknown>).sessionID !== "string" ||
    !(input as Record<string, string>).sessionID ||
    Object.keys(input).some((key) => key !== "sessionID")
  ) throw new Error(message);
  return (input as { sessionID: string }).sessionID;
}

type ReportInput = { sessionID: string; command: string; arguments?: string };

function parseReportInput(input: unknown): ReportInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Invalid report request");
  }
  const value = input as Record<string, unknown>;
  if (
    typeof value.sessionID !== "string" ||
    value.sessionID.length === 0 ||
    typeof value.command !== "string" ||
    !reportCommands.some((command) => command === value.command) ||
    (value.arguments !== undefined && typeof value.arguments !== "string") ||
    Object.keys(value).some((key) => !["sessionID", "command", "arguments"].includes(key))
  ) {
    throw new Error("Invalid report request");
  }
  return {
    sessionID: value.sessionID,
    command: value.command,
    ...(value.arguments === undefined ? {} : { arguments: value.arguments }),
  };
}

export async function registerReportRpc(
  context: Pick<Plugin.Context, "rpc" | "session" | "location">,
  runReport: (input: ReportInput) => Promise<string | undefined>,
  loadStatus: (sessionID: string) => Promise<TuiSessionStatusSurfaces>,
  loadContext: (sessionID: string) => ContextEstimateResponse | Promise<ContextEstimateResponse> = noContext,
) {
  async function assertLocation(sessionID: string): Promise<void> {
    const session = await context.session.get({ sessionID });
    if (session.location.directory !== context.location.directory) {
      throw new Error("Session belongs to another location");
    }
  }

  return context.rpc.register(StatusProviderRpc, {
    async status(input) {
      if (
        !input || typeof input !== "object" || Array.isArray(input) ||
        typeof (input as Record<string, unknown>).sessionID !== "string" ||
        !(input as Record<string, string>).sessionID ||
        Object.keys(input).some((key) => key !== "sessionID")
      ) throw new Error("Invalid status request");
      const { sessionID } = input as { sessionID: string };
      await assertLocation(sessionID);
      return await loadStatus(sessionID);
    },
    async context(input) {
      const sessionID = parseSessionInput(input, "Invalid context request");
      await assertLocation(sessionID);
      const estimate = await loadContext(sessionID);
      return { ...estimate, tools: estimate.tools.map((tool) => ({ name: tool.name, tokens: tool.tokens })) };
    },
    async toast(input) {
      if (
        !input || typeof input !== "object" || Array.isArray(input) ||
        typeof (input as Record<string, unknown>).sessionID !== "string" ||
        !(input as Record<string, string>).sessionID ||
        Object.keys(input).some((key) => key !== "sessionID")
      ) throw new Error("Invalid toast request");
      const { sessionID } = input as { sessionID: string };
      await assertLocation(sessionID);
      await runReport({ sessionID, command: "status-provider-toast" });
      return {};
    },
    async report(input) {
      const request = parseReportInput(input);
      await assertLocation(request.sessionID);
      return { text: (await runReport(request)) ?? "" };
    },
  });
}
