import { Plugin } from "@opencode/plugin";
import type { Plugin as V1Plugin } from "@opencode-ai/plugin";
import { createV2ClientAdapter } from "./lib/v2-client.js";
import { registerAnthropicBrowserAuth } from "./lib/v2-anthropic-auth.js";
import { registerAnthropicHttpHooks } from "./lib/v2-anthropic-http.js";
import { subscribeOpenCodeStatusEvents } from "./lib/v2-events.js";
import { registerReportRpc } from "./lib/v2-report-rpc.js";
import { createStatusProviderRuntime } from "./plugin.js";
import { setAnthropicAuthStateReader } from "./lib/anthropic.js";
import { createV2AnthropicAuthStateReader } from "./lib/v2-anthropic-status-auth.js";
import { setGeminiCliStatusSource } from "./lib/google-gemini-cli.js";
import { createV2GeminiCliStatusSource } from "./lib/v2-google-status-auth.js";
import { setOpenAIStatusSource } from "./lib/openai.js";
import { createV2OpenAIStatusSource } from "./lib/v2-openai-status-auth.js";
import { createV2ApiKeySource, setV2ApiKeySource } from "./lib/v2-api-key-source.js";
import { setCopilotStatusSource } from "./lib/copilot.js";
import { createV2CopilotStatusSource } from "./lib/v2-copilot-status-auth.js";
import { createContextEstimateStore, registerContextEstimateHook } from "./lib/v2-context-hook.js";
import { registerProviderInfoTool } from "./lib/v2-provider-info-tool.js";

/** V2 report server; not exported as the package entrypoint until migration is complete. */
export default Plugin.define({
  id: "status-provider",
  async setup(context) {
    const client = createV2ClientAdapter(context);
    let registration: Awaited<ReturnType<typeof registerReportRpc>> | undefined;
    let stopEvents: (() => void) | undefined;
    let authRegistration: Awaited<ReturnType<typeof registerAnthropicBrowserAuth>> | undefined;
    let stopHttp: (() => Promise<void>) | undefined;
    let restoreAuthReader: (() => void) | undefined;
    let restoreGeminiSource: (() => void) | undefined;
    let restoreOpenAISource: (() => void) | undefined;
    let restoreApiKeySource: (() => void) | undefined;
    let restoreCopilotSource: (() => void) | undefined;
    let stopContextHook: (() => Promise<void>) | undefined;
    let infoTool: { dispose: () => Promise<void> } | undefined;
    let toolHook: { dispose: () => Promise<void> } | undefined;
    // Server half of the "Contexto de sesión" panel: per-session request estimates served over RPC.
    const contextEstimates = createContextEstimateStore();
    const runtime = await createStatusProviderRuntime(
      { client: client as unknown as Parameters<V1Plugin>[0]["client"] },
      {
        directory: context.location.directory,
        async notify(sessionID, toast) {
          if (!registration) throw new Error("Status Provider RPC is not ready");
          await registration.events.emit("toast", {
            sessionID,
            ...(context.location.workspaceID === undefined ? {} : { workspaceID: context.location.workspaceID }),
            message: toast.message,
            variant: toast.variant,
            ...(toast.duration === undefined ? {} : { duration: toast.duration }),
          });
        },
      },
    );
    try {
      // Usage status reads the V2 connection's own OAuth credential, else falls back to V1 auth.json.
      restoreAuthReader = setAnthropicAuthStateReader(createV2AnthropicAuthStateReader(context));
      // Gemini CLI status reads the active google `gemini-cli` connection, else V1 auth.json.
      restoreGeminiSource = setGeminiCliStatusSource(createV2GeminiCliStatusSource(context));
      // OpenAI status reads the active openai Codex OAuth connection, else V1 auth.json.
      restoreOpenAISource = setOpenAIStatusSource(createV2OpenAIStatusSource(context));
      // API-key providers (Z.ai, Zhipu, NanoGPT, MiniMax, Kimi, Synthetic, Chutes, Alibaba) read
      // their V2 key connection first, else their V1 env/config/auth-file sources.
      restoreApiKeySource = setV2ApiKeySource(createV2ApiKeySource(context));
      // Copilot personal usage reads the github-copilot device login, else V1 auth.json; PAT config still wins.
      restoreCopilotSource = setCopilotStatusSource(createV2CopilotStatusSource(context));
      registration = await registerReportRpc(
        context, runtime.runReport, runtime.loadStatusSurfaces, (sessionID) => contextEstimates.get(sessionID),
        runtime.loadHomeStatus,
      );
      authRegistration = await registerAnthropicBrowserAuth(context);
      stopHttp = await registerAnthropicHttpHooks(context);
      stopContextHook = await registerContextEstimateHook(context, contextEstimates);
      // V1 `status_provider_info` model tool; its report goes to the TUI report panel, not the model.
      infoTool = await registerProviderInfoTool(context, runtime.runProviderInfoTool, async (sessionID, text) => {
        if (!registration) throw new Error("Status Provider RPC is not ready");
        await registration.events.emit("report", {
          sessionID,
          ...(context.location.workspaceID === undefined ? {} : { workspaceID: context.location.workspaceID }),
          title: "Status Provider Info",
          text,
        });
      });
      stopEvents = subscribeOpenCodeStatusEvents(
        context,
        (event) => runtime.hooks.event({ event }),
        () => console.error("[status-provider] Event subscription failed"),
      );
      toolHook = await context.tool.hook("execute.after", async (event) => {
        if (event.tool !== "question") return;
        const metadata = event.status === "completed"
          ? { status: "completed", ...event.result.metadata }
          : { status: "error" };
        await runtime.hooks["tool.execute.after"](
          { tool: event.tool, sessionID: event.sessionID, callID: event.id },
          {
            title: event.status === "completed" ? "question" : "error",
            output: event.status === "completed" && typeof event.result.content === "string"
              ? event.result.content : "",
            metadata,
          },
        );
      });
      return async () => {
        stopEvents?.();
        runtime.dispose();
        await toolHook?.dispose();
        await infoTool?.dispose();
        await stopContextHook?.();
        await stopHttp?.();
        await authRegistration?.dispose();
        await registration?.dispose();
        restoreAuthReader?.();
        restoreGeminiSource?.();
        restoreOpenAISource?.();
        restoreApiKeySource?.();
        restoreCopilotSource?.();
      };
    } catch (error) {
      stopEvents?.();
      runtime.dispose();
      await toolHook?.dispose();
      await infoTool?.dispose();
      await stopContextHook?.();
      await stopHttp?.();
      await authRegistration?.dispose();
      await registration?.dispose();
      restoreAuthReader?.();
      restoreGeminiSource?.();
      restoreOpenAISource?.();
      restoreApiKeySource?.();
      restoreCopilotSource?.();
      throw error;
    }
  },
});
