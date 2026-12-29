import { Rpc } from "@opencode/plugin/rpc";

export const reportCommands = [
  "status-provider", "status", "status-provider-info", "status_config", "pricing_refresh",
  "tokens_today", "tokens_daily", "tokens_weekly", "tokens_monthly", "tokens_all",
  "tokens_session", "tokens_session_all", "tokens_between",
] as const;

const surfaceStatus = { type: "string", enum: ["loading", "disabled", "ready"] } as const;

export const StatusProviderRpc = Rpc.define({
  id: "status-provider",
  methods: {
    status: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string", minLength: 1 } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          sidebar: {
            type: "object",
            properties: { status: surfaceStatus, lines: { type: "array", items: { type: "string" } } },
            required: ["status", "lines"],
            additionalProperties: false,
          },
          compact: {
            type: "object",
            properties: { status: surfaceStatus, text: { type: "string" } },
            required: ["status"],
            additionalProperties: false,
          },
          showSessionTimer: { type: "boolean" },
        },
        required: ["sidebar", "compact", "showSessionTimer"],
        additionalProperties: false,
      },
    },
    // Home compact line (all providers, no session) computed by the server, which can read V2 connections.
    home: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: { status: surfaceStatus, text: { type: "string" } },
        required: ["status"],
        additionalProperties: false,
      },
    },
    // Per-session server estimate (system prompt, skills listing, tool definitions) for the context panel.
    context: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string", minLength: 1 } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          available: { type: "boolean" },
          system: { type: "number", minimum: 0 },
          skills: { type: "number", minimum: 0 },
          tools: {
            type: "array",
            items: {
              type: "object",
              properties: { name: { type: "string", minLength: 1 }, tokens: { type: "number", minimum: 0 } },
              required: ["name", "tokens"],
              additionalProperties: false,
            },
          },
        },
        required: ["available", "system", "skills", "tools"],
        additionalProperties: false,
      },
    },
    toast: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string", minLength: 1 } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: { type: "object", additionalProperties: false },
    },
    report: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string", minLength: 1 },
          command: { type: "string", enum: [...reportCommands] },
          arguments: { type: "string" },
        },
        required: ["sessionID", "command"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
    },
  },
  events: {
    toast: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          workspaceID: { type: "string" },
          message: { type: "string" },
          variant: { type: "string", enum: ["info", "success", "warning", "error"] },
          duration: { type: "number" },
        },
        required: ["sessionID", "message", "variant"],
        additionalProperties: false,
      },
    },
    // `status_provider_info` tool output, shown in the private report panel (not in the model context).
    report: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          workspaceID: { type: "string" },
          title: { type: "string" },
          text: { type: "string" },
        },
        required: ["sessionID", "title", "text"],
        additionalProperties: false,
      },
    },
  },
});
