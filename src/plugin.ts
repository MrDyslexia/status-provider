/**
 * OpenCode Status Toast Plugin
 *
 * Shows a minimal status status toast without LLM invocation.
 * Triggers on session.idle, session.compacted, and question tool completion.
 * Supports GitHub Copilot and Google (via opencode-antigravity-auth).
 */

import type { Plugin } from "@opencode-ai/plugin";
import type { StatusProviderConfig } from "./lib/types.js";
import { DEFAULT_CONFIG } from "./lib/types.js";
import { createLoadConfigMeta, type LoadConfigMeta } from "./lib/config.js";
import { clearCache, getOrFetchWithCacheControl } from "./lib/cache.js";
import { formatStatusRows } from "./lib/format.js";
import { formatStatusCommand } from "./lib/status-command-format.js";
import { runStatusConfigCommand } from "./lib/status-config-command.js";
import { getProviders } from "./providers/registry.js";
import {
  aggregateUsage,
  resolveSessionTree,
  SessionNotFoundError,
  type SessionTreeNode,
} from "./lib/status-stats.js";
import { formatStatusStatsReport } from "./lib/status-stats-format.js";
import { buildStatusStatusReport, type SessionTokenError } from "./lib/status-status.js";
import { inspectPluginConfig } from "./lib/plugin-config-diagnostics.js";
import {
  getPricingSnapshotMeta,
  getPricingSnapshotSource,
  getRuntimePricingRefreshStatePath,
  getRuntimePricingSnapshotPath,
  maybeRefreshPricingSnapshot,
  setPricingSnapshotAutoRefresh,
  setPricingSnapshotSelection,
  type PricingRefreshResult,
} from "./lib/modelsdev-pricing.js";
import { refreshGoogleTokensForAllAccounts } from "./lib/google.js";
import {
  DEFAULT_ALIBABA_AUTH_CACHE_MAX_AGE_MS,
  isAlibabaModelId,
  resolveAlibabaCodingPlanAuthCached,
} from "./lib/alibaba-auth.js";
import { isQwenCodeModelId, resolveQwenLocalPlanCached } from "./lib/qwen-auth.js";
import { recordAlibabaCodingPlanCompletion, recordQwenCompletion } from "./lib/qwen-local-status.js";
import { isCursorModelId, isCursorProviderId } from "./lib/cursor-pricing.js";
import {
  parseOptionalJsonArgs,
  parseStatusBetweenArgs,
  startOfLocalDayMs,
  startOfNextLocalDayMs,
  formatYmd,
  type Ymd,
} from "./lib/command-parsing.js";
import { handled, isCommandHandledError } from "./lib/command-handled.js";
import { renderCommandHeading } from "./lib/format-utils.js";
import { sanitizeDisplayText } from "./lib/display-sanitize.js";
import {
  ALL_WINDOWS_FORMAT_STYLE,
  SINGLE_WINDOW_PER_PROVIDER_FORMAT_STYLE,
  resolveStatusFormatStyle,
} from "./lib/status-format-style.js";
import {
  collectStatusRenderData,
  collectStatusStatusLiveProbes,
  matchesStatusProviderCurrentSelection,
  resolveStatusRenderSelection,
  type StatusRenderData as StatusCommandRenderData,
  type StatusStatusLiveProbe,
  type SessionModelMeta,
} from "./lib/status-render-data.js";
import {
  createStatusProviderRuntimeContext,
  createStatusRuntimeRequestContext,
  resolveStatusRuntimeContext,
  type StatusRuntimeContext,
} from "./lib/status-runtime-context.js";
import { findGitWorktreeRoot, getEffectiveConfigRoot } from "./lib/config-file-utils.js";
import {
  discoverCCSInstances,
  readClaudeCodeCredentials,
  refreshTokensSafe,
  refreshViaClaudeCli,
  isExpiringSoon,
  getCurrentRefreshToken,
  setCurrentRefreshToken,
  clearRefreshInFlight,
  resetRefreshState,
  ANTHROPIC_OAUTH_CLIENT_ID,
  ANTHROPIC_TOKEN_URL,
  buildAnthropicAuthorizeUrl,
  exchangeAnthropicAuthorizationCode,
  type OAuthTokens,
} from "./lib/anthropic-credentials.js";
import { createCustomFetch, type AuthState } from "./lib/anthropic-custom-fetch.js";
import { startIntro } from "./lib/anthropic-introspection.js";
import {
  buildHomeCompactStatus,
  buildSessionStatusSurfaces,
  shouldIncludeSessionMetaForSurfaces,
  type TuiSessionStatusSurfaces,
} from "./lib/tui-runtime.js";
import type { CompactStatusState } from "./lib/tui-panel-state.js";

// =============================================================================
// Types
// =============================================================================

/** Minimal client type for SDK compatibility */
interface OpencodeClient {
  config: {
    get: () => Promise<{
      data?: {
        model?: string;
        experimental?: {
          statusProvider?: Partial<StatusProviderConfig>;
        };
      };
    }>;
    providers: () => Promise<{
      data?: {
        providers: Array<{ id: string }>; // minimal shape
      };
    }>;
  };
  session: {
    get: (params: { path: { id: string } }) => Promise<{
      data?: {
        parentID?: string;
        modelID?: string;
        providerID?: string;
      };
    }>;
    prompt: (params: {
      path: { id: string };
      body: {
        noReply?: boolean;
        parts: Array<{ type: "text"; text: string; ignored?: boolean }>;
      };
    }) => Promise<unknown>;
  };
  tui: {
    showToast: (params: {
      body: {
        message: string;
        variant: "info" | "success" | "warning" | "error";
        duration?: number;
      };
    }) => Promise<unknown>;
  };
  app: {
    log: (params: {
      body: {
        service: string;
        level: "debug" | "info" | "warn" | "error";
        message: string;
        extra?: Record<string, unknown>;
      };
    }) => Promise<unknown>;
  };
}

/** Event type for plugin hooks */
interface PluginEvent {
  type: string;
  properties: {
    sessionID?: string;
    [key: string]: unknown;
  };
}

/** Tool execute hook input */
interface ToolExecuteAfterInput {
  tool: string;
  sessionID: string;
  callID: string;
}

/** Tool execute hook output */
interface ToolExecuteAfterOutput {
  title: string;
  output: string;
  metadata: unknown;
}

/** Slash-command execute hook input (e.g. /status_daily) */
interface CommandExecuteInput {
  command: string;
  arguments?: string;
  sessionID: string;
  deliver?: (sessionID: string, output?: string | null) => Promise<never>;
}

interface CommandExecuteOutput {
  parts: unknown[];
}

/** Config hook shape used to register built-in commands */
interface PluginConfigInput {
  command?: Record<string, { template: string; description: string }>;
  agent?: Record<string, unknown>;
  default_agent?: string;
}

// =============================================================================
// Deferred Status Refresh Specification
// =============================================================================

type DeferredStatusRefreshReason =
  | "config_load_failed"
  | "no_available_providers"
  | "provider_fetch_failed"
  | "no_reportable_data";

type DeferredStatusRefreshState = {
  sessionID: string;
  attempts: number;
  reason: DeferredStatusRefreshReason;
  queuedAtMs: number;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
};

type StatusMessageFetchResult = {
  message: string | null;
  cacheRenderedMessage: boolean;
  retryable: boolean;
  retryReason?: DeferredStatusRefreshReason;
  hasStatusRows: boolean;
};

const DEFERRED_STATUS_REFRESH_DELAYS_MS = [3_000, 15_000, 60_000, 300_000] as const;

// =============================================================================
// Token Report Command Specification
// =============================================================================

/** Token report command IDs */
type TokenReportCommandId =
  | "tokens_today"
  | "tokens_daily"
  | "tokens_weekly"
  | "tokens_monthly"
  | "tokens_all"
  | "tokens_session"
  | "tokens_session_all"
  | "tokens_between";

/** Specification for a token report command */
type TokenReportCommandSpec =
  | {
      id: Exclude<TokenReportCommandId, "tokens_between">;
      template: `/${string}`;
      description: string;
      title: string;
      metadataTitle: string;
      kind: "rolling" | "today" | "all" | "session" | "session_tree";
      windowMs?: number;
      topModels?: number;
      topSessions?: number;
    }
  | {
      id: "tokens_between";
      template: "/tokens_between";
      description: string;
      titleForRange: (startYmd: Ymd, endYmd: Ymd) => string;
      metadataTitle: string;
      kind: "between";
    };

/** All token report command specifications */
const TOKEN_REPORT_COMMANDS: readonly TokenReportCommandSpec[] = [
  {
    id: "tokens_today",
    template: "/tokens_today",
    description: "Token + deterministic cost summary for today (calendar day, local timezone).",
    title: "Tokens used (Today) (/tokens_today)",
    metadataTitle: "Tokens used (Today)",
    kind: "today",
  },
  {
    id: "tokens_daily",
    template: "/tokens_daily",
    description: "Token + deterministic cost summary for the last 24 hours (rolling).",
    title: "Tokens used (Last 24 Hours) (/tokens_daily)",
    metadataTitle: "Tokens used (Last 24 Hours)",
    kind: "rolling",
    windowMs: 24 * 60 * 60 * 1000,
  },
  {
    id: "tokens_weekly",
    template: "/tokens_weekly",
    description: "Token + deterministic cost summary for the last 7 days (rolling).",
    title: "Tokens used (Last 7 Days) (/tokens_weekly)",
    metadataTitle: "Tokens used (Last 7 Days)",
    kind: "rolling",
    windowMs: 7 * 24 * 60 * 60 * 1000,
  },
  {
    id: "tokens_monthly",
    template: "/tokens_monthly",
    description: "Token + deterministic cost summary for the last 30 days (rolling).",
    title: "Tokens used (Last 30 Days) (/tokens_monthly)",
    metadataTitle: "Tokens used (Last 30 Days)",
    kind: "rolling",
    windowMs: 30 * 24 * 60 * 60 * 1000,
  },
  {
    id: "tokens_all",
    template: "/tokens_all",
    description: "Token + deterministic cost summary for all locally saved OpenCode history.",
    title: "Tokens used (All Time) (/tokens_all)",
    metadataTitle: "Tokens used (All Time)",
    kind: "all",
    topModels: 12,
    topSessions: 12,
  },
  {
    id: "tokens_session",
    template: "/tokens_session",
    description: "Token + deterministic cost summary for current session only.",
    title: "Tokens used (Current Session) (/tokens_session)",
    metadataTitle: "Tokens used (Current Session)",
    kind: "session",
  },
  {
    id: "tokens_session_all",
    template: "/tokens_session_all",
    description:
      "Token + deterministic cost summary for current session and all descendant child/subagent sessions.",
    title: "Tokens used (Current Session Tree) (/tokens_session_all)",
    metadataTitle: "Tokens used (Current Session Tree)",
    kind: "session_tree",
  },
  {
    id: "tokens_between",
    template: "/tokens_between",
    description:
      "Token + deterministic cost report between two YYYY-MM-DD dates (local timezone, inclusive).",
    titleForRange: (startYmd: Ymd, endYmd: Ymd) => {
      return `Tokens used (${formatYmd(startYmd)} .. ${formatYmd(endYmd)}) (/tokens_between)`;
    },
    metadataTitle: "Tokens used (Date Range)",
    kind: "between",
  },
] as const;

/** Build a lookup map from command ID to spec */
const TOKEN_REPORT_COMMANDS_BY_ID: ReadonlyMap<TokenReportCommandId, TokenReportCommandSpec> =
  (() => {
    const map = new Map<TokenReportCommandId, TokenReportCommandSpec>();
    for (const spec of TOKEN_REPORT_COMMANDS) {
      map.set(spec.id, spec);
    }
    return map;
  })();

/** Check if a command is a token report command */
function isTokenReportCommand(cmd: string): cmd is TokenReportCommandId {
  return TOKEN_REPORT_COMMANDS_BY_ID.has(cmd as TokenReportCommandId);
}

// =============================================================================
// Plugin Implementation
// =============================================================================

/**
 * Main plugin export
 */
export const createStatusProviderRuntime = async (
  { client }: Pick<Parameters<Plugin>[0], "client">,
  runtimeOptions: {
    directory?: string;
    notify?: (sessionID: string, input: {
      message: string;
      variant: "info" | "success" | "warning" | "error";
      duration?: number;
    }) => void | Promise<void>;
  } = {},
) => {
  const typedClient = client as unknown as OpencodeClient;

  // ---------------------------------------------------------------------------
  // Anthropic OAuth auth provider (absorbs opencode-anthropic-login-via-cli)
  // ---------------------------------------------------------------------------

  // Start background CLI introspection (betaHeaders, userAgent) without blocking.
  startIntro();
  const ccsInstances = await discoverCCSInstances();
  const TOOL_FAILURE_STATUSES = new Set(["error", "failed", "failure", "cancelled", "canceled"]);
  const TOOL_SUCCESS_STATUSES = new Set(["success", "ok", "completed", "complete"]);

  /**
   * Inject tool output directly into the session without triggering an LLM response.
   * This prevents models from summarizing/rewriting our carefully formatted reports.
   */
  async function injectRawOutput(sessionID: string, output: string): Promise<void> {
    try {
      await typedClient.session.prompt({
        path: { id: sessionID },
        body: {
          noReply: true,
          // ignored=true keeps this out of future model context while still
          // showing it to the user in the transcript.
          parts: [{ type: "text", text: sanitizeDisplayText(output), ignored: true }],
        },
      });
    } catch (err) {
      // Log but don't fail - the tool output will still be returned
      await typedClient.app.log({
        body: {
          service: "status-provider",
          level: "warn",
          message: "Failed to inject raw output",
          extra: { error: err instanceof Error ? err.message : String(err) },
        },
      });
    }
  }

  // Keep init fast/non-blocking so TUI never hangs. We still want the first
  // toast trigger to work reliably, so we refresh config on-demand.
  let config: StatusProviderConfig = DEFAULT_CONFIG;
  let configLoaded = false;
  let configInFlight: Promise<void> | null = null;
  let configMeta: LoadConfigMeta = createLoadConfigMeta();
  let runtimeProviders = getProviders();

  // Track last session token error for /status-provider-info diagnostics
  let lastSessionTokenError: SessionTokenError | undefined;

  const deferredStatusRefreshes = new Map<string, DeferredStatusRefreshState>();
  let disposed = false;

  function getDeferredStatusRefreshDelayMs(attempts: number): number {
    const index = Math.min(Math.max(0, attempts), DEFERRED_STATUS_REFRESH_DELAYS_MS.length - 1);
    return DEFERRED_STATUS_REFRESH_DELAYS_MS[index]!;
  }

  function clearDeferredStatusRefresh(sessionID: string): void {
    const state = deferredStatusRefreshes.get(sessionID);
    if (state?.timer) {
      clearTimeout(state.timer);
    }
    deferredStatusRefreshes.delete(sessionID);
  }

  function clearDeferredStatusRefreshTimer(state: DeferredStatusRefreshState): void {
    if (!state.timer) return;
    clearTimeout(state.timer);
    state.timer = null;
  }

  function scheduleDeferredStatusRefresh(params: {
    sessionID: string;
    reason: DeferredStatusRefreshReason;
    incrementAttempts: boolean;
  }): void {
    let state = deferredStatusRefreshes.get(params.sessionID);
    if (!state) {
      state = {
        sessionID: params.sessionID,
        attempts: 0,
        reason: params.reason,
        queuedAtMs: Date.now(),
        timer: null,
        inFlight: false,
      };
      deferredStatusRefreshes.set(params.sessionID, state);
    } else {
      if (params.incrementAttempts) {
        state.attempts += 1;
      }
      state.reason = params.reason;
      clearDeferredStatusRefreshTimer(state);
    }

    const delayMs = getDeferredStatusRefreshDelayMs(state.attempts);
    state.timer = setTimeout(() => {
      void runDeferredStatusRefresh(params.sessionID);
    }, delayMs);
    state.timer.unref?.();

    void log("Deferred status refresh scheduled", {
      sessionID: params.sessionID,
      reason: params.reason,
      attempts: state.attempts,
      delayMs,
    });
  }

  async function runDeferredStatusRefresh(sessionID: string): Promise<void> {
    const state = deferredStatusRefreshes.get(sessionID);
    if (!state || state.inFlight) return;

    await showStatusProvider(sessionID, "deferred.retry", { deferredRetry: true });
  }

  function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  }

  function evaluateToolOutcome(candidate: Record<string, unknown>): boolean | null {
    if (typeof candidate.ok === "boolean") return candidate.ok;
    if (typeof candidate.success === "boolean") return candidate.success;

    const statusRaw = candidate.status;
    if (typeof statusRaw === "string") {
      const status = statusRaw.toLowerCase();
      if (TOOL_FAILURE_STATUSES.has(status)) return false;
      if (TOOL_SUCCESS_STATUSES.has(status)) return true;
    }

    if (candidate.error !== undefined && candidate.error !== null) return false;

    const exitCode = candidate.exitCode;
    if (typeof exitCode === "number" && Number.isFinite(exitCode)) {
      return exitCode === 0;
    }

    return null;
  }

  function isSuccessfulQuestionExecution(output: ToolExecuteAfterOutput): boolean {
    const metadata = asRecord(output.metadata);
    const metadataOutcome = metadata ? evaluateToolOutcome(metadata) : null;
    if (metadataOutcome !== null) return metadataOutcome;

    const result = metadata ? asRecord(metadata.result) : null;
    const resultOutcome = result ? evaluateToolOutcome(result) : null;
    if (resultOutcome !== null) return resultOutcome;

    // Fallback: keep behavior permissive if runtime omits explicit success state.
    const title = output.title.trim().toLowerCase();
    if (title.startsWith("error") || title.includes("failed")) return false;

    return true;
  }

  function isProviderEnabled(providerId: string): boolean {
    return config.enabledProviders === "auto" || config.enabledProviders.includes(providerId);
  }

  async function shouldBypassToastCacheForLiveLocalUsage(params: {
    trigger: string;
    sessionID: string;
    sessionMeta?: SessionModelMeta;
  }): Promise<boolean> {
    const { trigger, sessionID } = params;
    if (trigger !== "question") return false;

    const currentSession = params.sessionMeta ?? (await getSessionModelMeta(sessionID));
    const currentModel = currentSession.modelID;
    if (isQwenCodeModelId(currentModel)) {
      const plan = await resolveQwenLocalPlanCached();
      return plan.state === "qwen_free" && isProviderEnabled("qwen-code");
    }

    if (isAlibabaModelId(currentModel)) {
      const plan = await resolveAlibabaCodingPlanAuthCached({
        maxAgeMs: DEFAULT_ALIBABA_AUTH_CACHE_MAX_AGE_MS,
        fallbackTier: config.alibabaCodingPlanTier,
      });
      return plan.state === "configured" && isProviderEnabled("alibaba-coding-plan");
    }

    if (isCursorProviderId(currentSession.providerID) || isCursorModelId(currentModel)) {
      return isProviderEnabled("cursor");
    }

    return false;
  }

  function getPluginRuntimeRootHints() {
    const cwd = runtimeOptions.directory ?? process.cwd();
    const workspaceRoot = findGitWorktreeRoot(cwd) ?? cwd;
    const configRoot = getEffectiveConfigRoot(workspaceRoot);
    return {
      workspaceRoot,
      configRoot,
      fallbackDirectory: cwd,
    };
  }

  async function resolvePluginRuntimeContext(
    params: {
      sessionID?: string;
      sessionMeta?: SessionModelMeta;
      includeSessionMeta?: boolean | ((config: StatusProviderConfig) => boolean);
    } = {},
  ): Promise<StatusRuntimeContext> {
    if (!configLoaded) {
      await refreshConfig();
    }

    return resolveStatusRuntimeContext({
      client: typedClient,
      roots: getPluginRuntimeRootHints(),
      config,
      configMeta,
      providers: runtimeProviders,
      sessionID: params.sessionID,
      sessionMeta: params.sessionMeta,
      resolveSessionMeta: (sessionID) => getSessionModelMeta(sessionID),
      includeSessionMeta: params.includeSessionMeta,
    });
  }

  async function refreshConfig(): Promise<void> {
    if (configInFlight) return configInFlight;

    configInFlight = (async () => {
      try {
        const runtime = await resolveStatusRuntimeContext({
          client: typedClient,
          roots: getPluginRuntimeRootHints(),
        });
        configMeta = runtime.configMeta;
        config = runtime.config;
        runtimeProviders = runtime.providers;
        setPricingSnapshotAutoRefresh(config.pricingSnapshot.autoRefresh);
        setPricingSnapshotSelection(config.pricingSnapshot.source);
        configLoaded = true;
        onFirstConfigLoaded();
      } catch {
        // Leave configLoaded=false so we can retry on next trigger.
        config = DEFAULT_CONFIG;
        configMeta = createLoadConfigMeta();
        runtimeProviders = getProviders();
        setPricingSnapshotAutoRefresh(DEFAULT_CONFIG.pricingSnapshot.autoRefresh);
        setPricingSnapshotSelection(DEFAULT_CONFIG.pricingSnapshot.source);
      } finally {
        configInFlight = null;
      }
    })();

    return configInFlight;
  }

  async function kickPricingRefresh(params: {
    reason: "init" | "tokens" | "status";
    maxWaitMs?: number;
  }): Promise<void> {
    try {
      const refreshPromise = maybeRefreshPricingSnapshot({
        reason: params.reason,
        snapshotSelection: config.pricingSnapshot.source,
      });
      const guardedRefreshPromise = refreshPromise.catch(() => undefined);
      if (!params.maxWaitMs || params.maxWaitMs <= 0) {
        void guardedRefreshPromise;
        return;
      }

      await Promise.race([
        guardedRefreshPromise,
        new Promise<void>((resolve) => {
          setTimeout(resolve, params.maxWaitMs);
        }),
      ]);
    } catch (error) {
      await log("Pricing refresh failed", {
        reason: params.reason,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Deferred init: runs once after the first successful config load.
  // Avoids HTTP calls during plugin construction, which can interfere with
  // other plugins that are still being loaded (see #39).
  let initDone = false;
  function onFirstConfigLoaded(): void {
    if (initDone) return;
    initDone = true;

    if (config.enabled) {
      void kickPricingRefresh({ reason: "init" });
    }

    void typedClient.app
      .log({
        body: {
          service: "status-provider",
          level: "info",
          message: "plugin initialized",
          extra: {
            configLoaded,
            configSource: configMeta.source,
            configPaths: configMeta.paths,
            enabledProviders: config.enabledProviders,
            minIntervalMs: config.minIntervalMs,
            googleModels: config.googleModels,
            cursorPlan: config.cursorPlan,
            cursorIncludedApiUsd: config.cursorIncludedApiUsd,
            cursorBillingCycleStartDay: config.cursorBillingCycleStartDay,
            pricingSnapshotSource: config.pricingSnapshot.source,
            pricingSnapshotAutoRefresh: config.pricingSnapshot.autoRefresh,
            showOnIdle: config.showOnIdle,
            showOnQuestion: config.showOnQuestion,
            showOnCompact: config.showOnCompact,
            showOnBothFail: config.showOnBothFail,
          },
        },
      })
      .catch(() => {});
  }

  // If disabled in config, it'll be picked up on first trigger; we can't
  // reliably read config synchronously without risking TUI startup.

  /**
   * Log a message (debug level)
   */
  async function log(message: string, extra?: Record<string, unknown>): Promise<void> {
    try {
      await typedClient.app.log({
        body: {
          service: "status-provider",
          level: "debug",
          message,
          extra,
        },
      });
    } catch {
      // Ignore logging errors
    }
  }

  /**
   * Check if session is a subagent session
   */
  async function isSubagentSession(sessionID: string): Promise<boolean> {
    try {
      const response = await typedClient.session.get({ path: { id: sessionID } });
      // Subagent sessions have a parentID
      return !!response.data?.parentID;
    } catch {
      // If we can't determine, assume it's a primary session
      return false;
    }
  }

  /**
   * Get the current model metadata from the active session.
   *
   * Only uses session-scoped model lookup. Does NOT fall back to
   * client.config.get() because that returns the global/default model
   * which can be stale across sessions.
   */
  async function getSessionModelMeta(sessionID?: string): Promise<SessionModelMeta> {
    if (!sessionID) return {};
    try {
      const sessionResp = await typedClient.session.get({ path: { id: sessionID } });
      return {
        modelID: sessionResp.data?.modelID,
        providerID: sessionResp.data?.providerID,
      };
    } catch {
      return {};
    }
  }

  function formatDebugInfo(params: {
    trigger: string;
    reason: string;
    currentModel?: string;
    enabledProviders: string[] | "auto";
    availability?: Array<{ id: string; ok: boolean }>;
  }): string {
    const availability = params.availability
      ? params.availability.map((x) => `${x.id}=${x.ok ? "ok" : "no"}`).join(" ")
      : "unknown";

    const providers =
      params.enabledProviders === "auto"
        ? "(auto)"
        : params.enabledProviders.length > 0
          ? params.enabledProviders.join(",")
          : "(none)";

    const modelPart = params.currentModel ? ` model=${params.currentModel}` : "";

    const paths = configMeta.paths.length > 0 ? configMeta.paths.join(" | ") : "(none)";

    return [
      `Status Toast Debug (status-provider)`,
      `trigger=${params.trigger} reason=${params.reason}`,
      `configSource=${configMeta.source} paths=${paths}`,
      `enabled=${config.enabled} providers=${providers}${modelPart}`,
      `available=${availability}`,
    ].join("\n");
  }

  function describeStatusCommandCurrentSelection(params: {
    currentModel?: string;
    currentProviderID?: string;
  }): string {
    if (isCursorProviderId(params.currentProviderID)) {
      return `current provider: ${params.currentProviderID}`;
    }
    if (params.currentModel) {
      return `current model: ${params.currentModel}`;
    }
    return "current session";
  }

  async function buildStatusCommandUnavailableMessage(
    runtime: StatusRuntimeContext,
  ): Promise<string> {
    const selection = await resolveStatusRenderSelection({
      client: runtime.client,
      config: runtime.config,
      request: createStatusRuntimeRequestContext(runtime),
      providers: runtime.providers,
    });
    if (!selection) {
      return "Status unavailable\n\nNo enabled status providers are configured.\n\nRun /status-provider-info for diagnostics.";
    }

    if (selection.filteringByCurrentSelection && selection.filtered.length === 0) {
      const detail = describeStatusCommandCurrentSelection({
        currentModel: selection.currentModel,
        currentProviderID: selection.currentProviderID,
      });
      return `Status unavailable\n\nNo enabled status providers matched the ${detail}.\n\nRun /status-provider-info for diagnostics.`;
    }

    const avail = await Promise.all(
      selection.filtered.map(async (p) => {
        try {
          return { id: p.id, ok: await p.isAvailable(selection.ctx) };
        } catch {
          return { id: p.id, ok: false };
        }
      }),
    );
    const availableIds = avail.filter((x) => x.ok).map((x) => x.id);

    if (availableIds.length === 0) {
      const scopedDetail = selection.filteringByCurrentSelection
        ? ` for the ${describeStatusCommandCurrentSelection({
            currentModel: selection.currentModel,
            currentProviderID: selection.currentProviderID,
          })}`
        : "";
      return (
        `Status unavailable\n\nNo status providers detected${scopedDetail}. ` +
        "Make sure you are logged in to a supported provider (Copilot, OpenAI, etc.).\n\n" +
        "Run /status-provider-info for diagnostics."
      );
    }

    return (
      `Status unavailable\n\nProviders detected (${availableIds.join(", ")}) but returned no data. ` +
      "This may be a temporary API error.\n\n" +
      "Run /status-provider-info for diagnostics."
    );
  }

  function buildToastCacheKey(params: {
    sessionID: string;
    sessionMeta?: SessionModelMeta;
  }): string {
    const formatStyle = resolveStatusFormatStyle(config.formatStyle);
    const enabledProviders =
      config.enabledProviders === "auto" ? "auto" : config.enabledProviders.join(",");
    const googleModels = config.googleModels.join(",");
    const currentModel =
      config.onlyCurrentModel && params.sessionID ? (params.sessionMeta?.modelID ?? "") : "";
    const currentProviderID =
      config.onlyCurrentModel && params.sessionID ? (params.sessionMeta?.providerID ?? "") : "";

    return [
      `sessionID=${params.sessionID}`,
      `enabledProviders=${enabledProviders}`,
      `formatStyle=${formatStyle}`,
      `percentDisplayMode=${config.percentDisplayMode}`,
      `layout=${JSON.stringify(config.layout)}`,
      `showSessionTokens=${config.showSessionTokens ? "yes" : "no"}`,
      `onlyCurrentModel=${config.onlyCurrentModel ? "yes" : "no"}`,
      `currentModel=${currentModel}`,
      `currentProviderID=${currentProviderID}`,
      `anthropicBinaryPath=${config.anthropicBinaryPath}`,
      `googleModels=${googleModels}`,
      `alibabaTier=${config.alibabaCodingPlanTier}`,
      `cursorPlan=${config.cursorPlan}`,
      `cursorIncludedApiUsd=${config.cursorIncludedApiUsd ?? ""}`,
      `cursorBillingCycleStartDay=${config.cursorBillingCycleStartDay ?? ""}`,
    ].join("|");
  }

  function clearToastCacheForSession(params: {
    sessionID: string;
    sessionMeta?: SessionModelMeta;
  }): void {
    clearCache(buildToastCacheKey(params));
  }

  function isProviderFetchFailureOnly(errors: Array<{ message: string }>): boolean {
    return (
      errors.length > 0 && errors.every((error) => error.message === "Failed to read status data")
    );
  }

  async function fetchStatusMessageResult(params: {
    trigger: string;
    sessionID?: string;
    sessionMeta?: SessionModelMeta;
    bypassProviderCache?: boolean;
  }): Promise<StatusMessageFetchResult> {
    // Ensure we have loaded config at least once. If load fails, we keep trying
    // on subsequent triggers and queue a deferred retry for toast paths.
    if (!configLoaded) {
      await refreshConfig();
    }

    if (!configLoaded) {
      return {
        message: config.debug
          ? formatDebugInfo({
              trigger: params.trigger,
              reason: "config load failed",
              enabledProviders: config.enabledProviders,
            })
          : null,
        cacheRenderedMessage: false,
        retryable: true,
        retryReason: "config_load_failed",
        hasStatusRows: false,
      };
    }

    if (!config.enabled) {
      return {
        message: config.debug
          ? formatDebugInfo({ trigger: params.trigger, reason: "disabled", enabledProviders: [] })
          : null,
        cacheRenderedMessage: false,
        retryable: false,
        hasStatusRows: false,
      };
    }

    if (config.enabledProviders !== "auto" && config.enabledProviders.length === 0) {
      return {
        message: config.debug
          ? formatDebugInfo({
              trigger: params.trigger,
              reason: "enabledProviders empty",
              enabledProviders: [],
            })
          : null,
        cacheRenderedMessage: false,
        retryable: false,
        hasStatusRows: false,
      };
    }

    const runtime = await resolvePluginRuntimeContext({
      sessionID: params.sessionID,
      sessionMeta: params.sessionMeta,
      includeSessionMeta: (config) => config.onlyCurrentModel,
    });
    const runtimeConfig = runtime.config;
    const statusRequestContext = createStatusRuntimeRequestContext(runtime);
    const statusResult = await collectStatusRenderData({
      client: runtime.client,
      config: runtimeConfig,
      configMeta: runtime.configMeta,
      request: statusRequestContext,
      surfaceExplicitProviderIssues: true,
      formatStyle: resolveStatusFormatStyle(runtimeConfig.formatStyle),
      bypassProviderCache: params.bypassProviderCache,
      providers: runtime.providers,
    });
    const { selection, availability, active, attemptedAny, hasExplicitProviderIssues, data } =
      statusResult;

    if (runtimeConfig.showSessionTokens && params.sessionID) {
      lastSessionTokenError = statusResult.sessionTokenError;
    }

    const currentModel = selection?.currentModel;
    const errors = data?.errors ?? [];
    const hasProviderStatusRows = Boolean(data?.entries.length);
    const hasStatusRows = Boolean(hasProviderStatusRows || data?.sessionTokens);
    const providerFetchFailureOnly = attemptedAny && isProviderFetchFailureOnly(errors);
    const retryableAvailabilityFailure =
      active.length === 0 && availability.some((item) => !item.ok && item.error === true);

    if (active.length === 0 && !(hasExplicitProviderIssues && errors.length > 0)) {
      const message = runtimeConfig.debug
        ? formatDebugInfo({
            trigger: params.trigger,
            reason: "no enabled providers available",
            currentModel,
            enabledProviders: runtimeConfig.enabledProviders,
            availability: availability.map((item) => ({
              id: item.provider.id,
              ok: item.ok,
            })),
          })
        : null;
      const retryableNoProviders = selection?.isAutoMode === true || retryableAvailabilityFailure;
      return {
        message,
        cacheRenderedMessage: false,
        retryable: retryableNoProviders,
        retryReason: retryableNoProviders ? "no_available_providers" : undefined,
        hasStatusRows: false,
      };
    }

    if (hasStatusRows) {
      const formatted = formatStatusRows({
        version: "1.0.0",
        layout: runtimeConfig.layout,
        entries: data?.entries ?? [],
        errors: data?.errors ?? [],
        style: resolveStatusFormatStyle(runtimeConfig.formatStyle),
        percentDisplayMode: runtimeConfig.percentDisplayMode,
        sessionTokens: data?.sessionTokens,
        textVariant: runtimeConfig.toastTextVariant,
        providerNameVariant: runtimeConfig.toastProviderNameVariant,
        percentVariant: runtimeConfig.toastPercentVariant,
        colorVariant: runtimeConfig.toastColorVariant,
        alignmentVariant: runtimeConfig.toastAlignmentVariant,
      });

      const retryableMaskedProviderFailure = !hasProviderStatusRows && providerFetchFailureOnly;

      if (!runtimeConfig.debug) {
        return {
          message: formatted,
          cacheRenderedMessage: true,
          retryable: retryableMaskedProviderFailure,
          retryReason: retryableMaskedProviderFailure ? "provider_fetch_failed" : undefined,
          hasStatusRows: true,
        };
      }

      const debugFooter = `\n\n[debug] src=${configMeta.source} providers=${runtimeConfig.enabledProviders === "auto" ? "(auto)" : runtimeConfig.enabledProviders.join(",") || "(none)"} avail=${availability
        .map((item) => `${item.provider.id}:${item.ok ? "ok" : "no"}`)
        .join(" ")}`;

      return {
        message: formatted + debugFooter,
        cacheRenderedMessage: false,
        retryable: retryableMaskedProviderFailure,
        retryReason: retryableMaskedProviderFailure ? "provider_fetch_failed" : undefined,
        hasStatusRows: true,
      };
    }

    // Show errors even without entries when:
    // 1. showOnBothFail is enabled and at least one provider attempted (existing behavior)
    // 2. OR we're in explicit mode and have "Not configured"/"Unavailable" errors (new behavior)
    if (
      (runtimeConfig.showOnBothFail && attemptedAny && errors.length > 0) ||
      hasExplicitProviderIssues
    ) {
      const errorLines = errors.map((error) => `${error.label}: ${error.message}`).join("\n");
      const retryableFetchFailure = !hasExplicitProviderIssues && providerFetchFailureOnly;
      const retryableFailure = retryableFetchFailure || retryableAvailabilityFailure;
      const retryReason: DeferredStatusRefreshReason | undefined = retryableFetchFailure
        ? "provider_fetch_failed"
        : retryableAvailabilityFailure
          ? "no_available_providers"
          : undefined;
      const message = !runtimeConfig.debug
        ? errorLines || "Status unavailable"
        : (errorLines || "Status unavailable") +
          "\n\n" +
          formatDebugInfo({
            trigger: params.trigger,
            reason: hasExplicitProviderIssues
              ? "providers missing/unavailable"
              : "all providers failed",
            currentModel,
            enabledProviders: runtimeConfig.enabledProviders,
            availability: availability.map((item) => ({
              id: item.provider.id,
              ok: item.ok,
            })),
          });
      return {
        message,
        cacheRenderedMessage: false,
        retryable: retryableFailure,
        retryReason,
        hasStatusRows: false,
      };
    }

    const retryableNoData =
      providerFetchFailureOnly ||
      (selection?.isAutoMode === true && active.length > 0 && errors.length === 0);
    return {
      message: runtimeConfig.debug
        ? formatDebugInfo({
            trigger: params.trigger,
            reason: "no entries",
            currentModel,
            enabledProviders: runtimeConfig.enabledProviders,
            availability: availability.map((item) => ({
              id: item.provider.id,
              ok: item.ok,
            })),
          })
        : null,
      cacheRenderedMessage: false,
      retryable: retryableNoData,
      retryReason: providerFetchFailureOnly
        ? "provider_fetch_failed"
        : retryableNoData
          ? "no_reportable_data"
          : undefined,
      hasStatusRows: false,
    };
  }

  async function fetchStatusMessage(params: {
    trigger: string;
    sessionID?: string;
    sessionMeta?: SessionModelMeta;
    bypassProviderCache?: boolean;
  }): Promise<string | null> {
    const result = await fetchStatusMessageResult(params);
    return result.message;
  }

  async function reconcileDeferredStatusRefresh(params: {
    sessionID: string;
    result: StatusMessageFetchResult;
    consumedDeferredRetry: boolean;
    trigger: string;
  }): Promise<void> {
    const existing = deferredStatusRefreshes.get(params.sessionID);

    if (!params.result.retryable) {
      if (existing) {
        clearDeferredStatusRefresh(params.sessionID);
        await log("Deferred status refresh cleared", {
          sessionID: params.sessionID,
          trigger: params.trigger,
          reason: params.result.hasStatusRows ? "status_rows_available" : "not_retryable",
        });
      }
      return;
    }

    if (!params.result.retryReason) {
      return;
    }

    scheduleDeferredStatusRefresh({
      sessionID: params.sessionID,
      reason: params.result.retryReason,
      incrementAttempts: params.consumedDeferredRetry,
    });
  }

  /**
   * Show status toast for a session
   */
  async function showStatusProvider(
    sessionID: string,
    trigger: string,
    options: { deferredRetry?: boolean } = {},
  ): Promise<void> {
    if (!configLoaded) {
      await refreshConfig();
    }

    const pendingDeferred = deferredStatusRefreshes.get(sessionID);
    const consumedDeferredRetry = options.deferredRetry === true || Boolean(pendingDeferred);
    if (pendingDeferred) {
      if (pendingDeferred.inFlight && !options.deferredRetry) {
        await log("Skipping duplicate deferred status refresh", { sessionID, trigger });
        return;
      }
      pendingDeferred.inFlight = true;
      clearDeferredStatusRefreshTimer(pendingDeferred);
    }

    try {
      // Check if session is a subagent session
      if (await isSubagentSession(sessionID)) {
        if (consumedDeferredRetry) {
          clearDeferredStatusRefresh(sessionID);
        }
        await log("Skipping toast for subagent session", { sessionID, trigger });
        return;
      }

      // Get or fetch status (with caching/throttling)
      // If debug is enabled, bypass caching so the toast reflects current state.
      function shouldCacheToastMessage(msg: string): boolean {
        // Cache when we have any status row (which always includes a "NN%" token).
        // Do not cache when output is only error rows (rendered as "label: message").
        const lines = msg.split("\n");
        return lines.some((l) => /\b\d+%\b/.test(l) && !/:\s/.test(l));
      }

      const sessionMeta = await getSessionModelMeta(sessionID);
      const bypassForLiveLocalUsage = await shouldBypassToastCacheForLiveLocalUsage({
        trigger,
        sessionID,
        sessionMeta,
      });
      const bypassMessageCache = config.debug || consumedDeferredRetry || bypassForLiveLocalUsage;
      const bypassProviderCache = consumedDeferredRetry || bypassForLiveLocalUsage;
      const toastCacheKey = buildToastCacheKey({ sessionID, sessionMeta });

      let fetchResult: StatusMessageFetchResult | undefined;
      const fetchForToast = () =>
        fetchStatusMessageResult({
          trigger,
          sessionID,
          sessionMeta,
          bypassProviderCache,
        });

      const message = bypassMessageCache
        ? await (async () => {
            fetchResult = await fetchForToast();
            return fetchResult.message;
          })()
        : await (async () => {
            const fetched: { result?: StatusMessageFetchResult } = {};
            const cachedMessage = await getOrFetchWithCacheControl(
              toastCacheKey,
              async () => {
                const result = await fetchForToast();
                fetched.result = result;
                const cache = result.message
                  ? result.cacheRenderedMessage && shouldCacheToastMessage(result.message)
                  : result.cacheRenderedMessage;
                return { message: result.message, cache };
              },
              config.minIntervalMs,
            );
            fetchResult = fetched.result;
            return cachedMessage;
          })();

      if (fetchResult) {
        await reconcileDeferredStatusRefresh({
          sessionID,
          result: fetchResult,
          consumedDeferredRetry,
          trigger,
        });
      }

      if (options.deferredRetry && fetchResult && !fetchResult.hasStatusRows) {
        await log("Deferred status refresh did not produce reportable data", {
          sessionID,
          trigger,
          retryable: fetchResult.retryable,
          retryReason: fetchResult.retryReason,
        });
        return;
      }

      if (!message) {
        await log("No status message to display", { trigger });
        return;
      }

      if (!config.enableToast) {
        await log("Toast disabled (enableToast=false)", { trigger });
        return;
      }

      // Show toast
      try {
        const toast = {
          message: sanitizeDisplayText(message),
          variant: "info" as const,
          duration: config.toastDurationMs,
        };
        if (runtimeOptions.notify) {
          await runtimeOptions.notify(sessionID, toast);
        } else {
          await typedClient.tui.showToast({ body: toast });
        }
        await log("Displayed status toast", { message, trigger });
      } catch (err) {
        await log("Failed to show toast", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      const state = deferredStatusRefreshes.get(sessionID);
      if (state) {
        state.inFlight = false;
      }
    }
  }

  async function fetchStatusCommandData(
    runtime: StatusRuntimeContext,
  ): Promise<StatusCommandRenderData | null> {
    const request = createStatusRuntimeRequestContext(runtime);
    const statusResult = await collectStatusRenderData({
      client: runtime.client,
      config: runtime.config,
      configMeta: runtime.configMeta,
      request,
      surfaceExplicitProviderIssues: false,
      formatStyle: ALL_WINDOWS_FORMAT_STYLE,
      providers: runtime.providers,
    });

    if (runtime.config.showSessionTokens && request.sessionID) {
      lastSessionTokenError = statusResult.sessionTokenError;
    }

    return statusResult.data;
  }

  async function buildStatusStatsReport(params: {
    title: string;
    sinceMs?: number;
    untilMs?: number;
    sessionID: string;
    topModels?: number;
    topSessions?: number;
    filterSessionID?: string;
    filterSessionIDs?: string[];
    /** When true, hides Window/Sessions columns and Top Sessions section */
    sessionOnly?: boolean;
    reportKind?: "standard" | "session" | "session_tree";
    sessionTree?: {
      rootSessionID: string;
      nodes: SessionTreeNode[];
    };
    generatedAtMs: number;
  }): Promise<string> {
    const result = await aggregateUsage({
      sinceMs: params.sinceMs,
      untilMs: params.untilMs,
      sessionID: params.filterSessionID,
      sessionIDs: params.filterSessionIDs,
    });
    return formatStatusStatsReport({
      title: params.title,
      result,
      topModels: params.topModels,
      topSessions: params.topSessions,
      focusSessionID: params.sessionID,
      sessionOnly: params.sessionOnly,
      reportKind: params.reportKind,
      sessionTree: params.sessionTree,
      generatedAtMs: params.generatedAtMs,
    });
  }

  async function buildProviderInfoReport(params: {
    refreshGoogleTokens?: boolean;
    skewMs?: number;
    force?: boolean;
    sessionID?: string;
    generatedAtMs: number;
  }): Promise<string | null> {
    const runtime = await resolvePluginRuntimeContext({
      sessionID: params.sessionID,
      includeSessionMeta: true,
    });
    const runtimeConfig = runtime.config;
    if (!runtimeConfig.enabled) return null;
    await kickPricingRefresh({ reason: "status", maxWaitMs: 750 });

    const currentSession = runtime.session.sessionMeta ?? {};
    const currentModel = currentSession.modelID;
    const currentProviderID = currentSession.providerID;
    const sessionModelLookup: "ok" | "not_found" | "no_session" = !params.sessionID
      ? "no_session"
      : currentModel
        ? "ok"
        : "not_found";

    const isAutoMode = runtimeConfig.enabledProviders === "auto";

    const providers = runtime.providers;
    const providerContext = createStatusProviderRuntimeContext(runtime);
    const availability = await Promise.all(
      providers.map(async (p) => {
        let ok = false;
        try {
          ok = await p.isAvailable(providerContext);
        } catch {
          ok = false;
        }
        return {
          id: p.id,
          // In auto mode, a provider is effectively "enabled" if it's available.
          enabled: isAutoMode ? ok : runtimeConfig.enabledProviders.includes(p.id),
          available: ok,
          matchesCurrentModel:
            currentModel || isCursorProviderId(currentProviderID)
              ? matchesStatusProviderCurrentSelection({
                  provider: p,
                  currentModel,
                  currentProviderID,
                })
              : undefined,
        };
      }),
    );

    const providersById = new Map(providers.map((provider) => [provider.id, provider] as const));
    const liveProbeProviders = availability.flatMap((item) => {
      if (!item.enabled || !item.available) {
        return [];
      }
      const provider = providersById.get(item.id);
      return provider ? [provider] : [];
    });

    let providerLiveProbes: StatusStatusLiveProbe[] = [];
    if (liveProbeProviders.length > 0) {
      try {
        providerLiveProbes = await collectStatusStatusLiveProbes({
          client: runtime.client,
          config: runtimeConfig,
          configMeta: runtime.configMeta,
          request: createStatusRuntimeRequestContext(runtime),
          formatStyle: SINGLE_WINDOW_PER_PROVIDER_FORMAT_STYLE,
          providers: liveProbeProviders,
        });
      } catch (error) {
        await typedClient.app.log({
          body: {
            service: "status-provider",
            level: "warn",
            message: "Failed to collect /status-provider-info live probes",
            extra: {
              providers: liveProbeProviders.map((provider) => provider.id),
              error: error instanceof Error ? error.message : String(error),
            },
          },
        });
      }
    }

    const refresh = params.refreshGoogleTokens
      ? await refreshGoogleTokensForAllAccounts({ skewMs: params.skewMs, force: params.force })
      : null;

    const pluginDiagnostics = await inspectPluginConfig({ roots: runtime.roots });

    return await buildStatusStatusReport({
      pluginDiagnostics,
      configSource: runtime.configMeta.source,
      configPaths: runtime.configMeta.paths,
      globalConfigPaths: runtime.configMeta.globalConfigPaths,
      workspaceConfigPaths: runtime.configMeta.workspaceConfigPaths,
      settingSources: runtime.configMeta.settingSources,
      configIssues: runtime.configMeta.configIssues,
      enabledProviders: runtimeConfig.enabledProviders,
      anthropicBinaryPath: runtimeConfig.anthropicBinaryPath,
      alibabaCodingPlanTier: runtimeConfig.alibabaCodingPlanTier,
      cursorPlan: runtimeConfig.cursorPlan,
      cursorIncludedApiUsd: runtimeConfig.cursorIncludedApiUsd,
      cursorBillingCycleStartDay: runtimeConfig.cursorBillingCycleStartDay,
      opencodeGoWindows: runtimeConfig.opencodeGoWindows,
      pricingSnapshotSource: runtimeConfig.pricingSnapshot.source,
      onlyCurrentModel: runtimeConfig.onlyCurrentModel,
      currentModel,
      sessionModelLookup,
      providerAvailability: availability,
      providerLiveProbes,
      googleRefresh: refresh
        ? {
            attempted: true,
            total: refresh.total,
            successCount: refresh.successCount,
            failures: refresh.failures,
          }
        : { attempted: false },
      sessionTokenError: lastSessionTokenError,
      geminiCliClient: typedClient,
      generatedAtMs: params.generatedAtMs,
    });
  }

  function formatIsoTimestamp(timestampMs: number | undefined): string {
    return typeof timestampMs === "number" && Number.isFinite(timestampMs) && timestampMs > 0
      ? new Date(timestampMs).toISOString()
      : "(none)";
  }

  function buildPricingRefreshCommandOutput(params: {
    result: PricingRefreshResult;
    generatedAtMs: number;
  }): string {
    const meta = getPricingSnapshotMeta();
    const activeSource = getPricingSnapshotSource();
    const configuredSelection = config.pricingSnapshot.source;
    const resultLabel =
      params.result.reason ??
      params.result.state.lastResult ??
      (params.result.updated ? "success" : "unknown");

    const lines = [
      renderCommandHeading({
        title: "Pricing Refresh (/pricing_refresh)",
        generatedAtMs: params.generatedAtMs,
      }),
      "",
      "refresh:",
      `- attempted: ${params.result.attempted ? "true" : "false"}`,
      `- result: ${resultLabel}`,
      `- runtime_snapshot_persisted: ${params.result.updated ? "true" : "false"}`,
    ];

    if (params.result.error) {
      lines.push(`- error: ${params.result.error}`);
    }

    lines.push("");
    lines.push("pricing_snapshot:");
    lines.push(`- selection: configured=${configuredSelection} active=${activeSource}`);
    lines.push(
      `- active_snapshot: source=${meta.source} generated_at=${formatIsoTimestamp(meta.generatedAt)} units=${meta.units}`,
    );
    lines.push(
      `- runtime_paths: snapshot=${getRuntimePricingSnapshotPath()} refresh_state=${getRuntimePricingRefreshStatePath()}`,
    );
    if (configuredSelection === "bundled" && params.result.updated) {
      lines.push(
        "- selection_note: runtime snapshot refreshed locally, but active reports remain pinned to bundled pricing",
      );
    }

    return lines.join("\n");
  }

  function buildTokenReportUnavailableOutput(params: {
    command: `/${string}`;
    generatedAtMs: number;
    error: SessionNotFoundError;
  }): string {
    const lines = [
      renderCommandHeading({
        title: `Token report unavailable (${params.command})`,
        generatedAtMs: params.generatedAtMs,
      }),
      "",
      "session_lookup_error:",
      `- session_id: ${params.error.sessionID}`,
      `- error: ${params.error.message}`,
      `- checked_path: ${params.error.checkedPath}`,
    ];

    return lines.join("\n");
  }

  async function injectCommandOutputAndHandle(
    sessionID: string,
    output?: string | null,
  ): Promise<never> {
    if (output !== undefined && output !== null) {
      await injectRawOutput(sessionID, output);
    }
    handled();
  }

  async function handleStatusProviderToastSlashCommand(input: CommandExecuteInput): Promise<never> {
    const sessionID = input.sessionID;
    if (!configLoaded) {
      await refreshConfig();
    }
    // Force-fetch and force-show, bypassing the normal cache/interval throttling
    // so the popup toast appears immediately with fresh data.
    await showStatusProvider(sessionID, "manual.toast", { deferredRetry: true });
    return await (input.deliver ?? injectCommandOutputAndHandle)(sessionID);
  }

  async function handleStatusSlashCommand(input: CommandExecuteInput): Promise<never> {
    const deliver = input.deliver ?? injectCommandOutputAndHandle;
    const sessionID = input.sessionID;
    const generatedAtMs = Date.now();
    const sessionMeta = sessionID ? await getSessionModelMeta(sessionID) : undefined;
    const runtime = await resolvePluginRuntimeContext({
      sessionID,
      sessionMeta,
      includeSessionMeta: (config) => config.onlyCurrentModel,
    });
    const reportData = await fetchStatusCommandData(runtime);

    if (!reportData) {
      if (!configLoaded) {
        return await deliver(
          sessionID,
          "Status unavailable (config not loaded, try again)",
        );
      }
      if (!runtime.config.enabled) {
        return await deliver(
          sessionID,
          "Status disabled in config (enabled: false)",
        );
      }
      return await deliver(
        sessionID,
        await buildStatusCommandUnavailableMessage(runtime),
      );
    }

    return await deliver(
      sessionID,
      formatStatusCommand({
        ...reportData,
        generatedAtMs,
        percentDisplayMode: runtime.config.percentDisplayMode,
      }),
    );
  }

  async function handleStatusConfigSlashCommand(input: CommandExecuteInput): Promise<never> {
    const deliver = input.deliver ?? injectCommandOutputAndHandle;
    const sessionID = input.sessionID;
    const parsed = parseOptionalJsonArgs(input.arguments);
    if (!parsed.ok) {
      return await deliver(
        sessionID,
        `Invalid arguments for /status_config\n\n${parsed.error}\n\nExamples:\n/status_config\n/status_config {"enabledProviders":"auto"}\n/status_config {"enabledProviders":["copilot","openai"]}\n/status_config {"providerOrder":["openai","copilot","anthropic"]}`
      );
    }

    if (!configLoaded) {
      await refreshConfig();
    }

    const result = await runStatusConfigCommand({
      sessionID,
      config,
      configMeta,
      args: parsed.value,
    });

    if (result.saved) {
      configLoaded = false;
      await refreshConfig();
    }

    return await deliver(sessionID, result.output);
  }

  async function handlePricingRefreshSlashCommand(input: CommandExecuteInput): Promise<never> {
    const deliver = input.deliver ?? injectCommandOutputAndHandle;
    const sessionID = input.sessionID;
    const generatedAtMs = Date.now();
    if ((input.arguments ?? "").trim()) {
      return await deliver(
        sessionID,
        "Invalid arguments for /pricing_refresh\n\nThis command does not accept arguments.\n\nUsage:\n/pricing_refresh",
      );
    }

    const result = await maybeRefreshPricingSnapshot({
      reason: "manual",
      force: true,
      snapshotSelection: config.pricingSnapshot.source,
      allowRefreshWhenSelectionBundled: true,
    });
    return await deliver(
      sessionID,
      buildPricingRefreshCommandOutput({
        result,
        generatedAtMs,
      }),
    );
  }

  async function handleTokenReportSlashCommand(
    input: CommandExecuteInput,
    command: TokenReportCommandId,
  ): Promise<never> {
    const deliver = input.deliver ?? injectCommandOutputAndHandle;
    const sessionID = input.sessionID;
    const untilMs = Date.now();
    const generatedAtMs = Date.now();
    await kickPricingRefresh({ reason: "tokens", maxWaitMs: 750 });
    const spec = TOKEN_REPORT_COMMANDS_BY_ID.get(command)!;

    try {
      if (spec.kind === "between") {
        const parsed = parseStatusBetweenArgs(input.arguments);
        if (!parsed.ok) {
          return await deliver(
            sessionID,
            `Invalid arguments for /${spec.id}\n\n${parsed.error}\n\nExpected: /${spec.id} YYYY-MM-DD YYYY-MM-DD\nExample: /${spec.id} 2026-01-01 2026-01-15`,
          );
        }

        const sinceMs = startOfLocalDayMs(parsed.startYmd);
        const rangeUntilMs = startOfNextLocalDayMs(parsed.endYmd);
        return await deliver(
          sessionID,
          await buildStatusStatsReport({
            title: spec.titleForRange(parsed.startYmd, parsed.endYmd),
            sinceMs,
            untilMs: rangeUntilMs,
            sessionID,
            generatedAtMs,
          }),
        );
      }

      let sinceMs: number | undefined;
      let filterSessionID: string | undefined;
      let filterSessionIDs: string[] | undefined;
      let sessionOnly: boolean | undefined;
      let topModels: number | undefined;
      let topSessions: number | undefined;
      let reportKind: "standard" | "session" | "session_tree" | undefined;
      let sessionTree: { rootSessionID: string; nodes: SessionTreeNode[] } | undefined;

      switch (spec.kind) {
        case "rolling":
          sinceMs = untilMs - spec.windowMs!;
          break;
        case "today": {
          const now = new Date();
          const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
          sinceMs = startOfDay.getTime();
          break;
        }
        case "session":
          filterSessionID = sessionID;
          sessionOnly = true;
          reportKind = "session";
          break;
        case "session_tree": {
          const nodes = await resolveSessionTree(sessionID);
          filterSessionIDs = nodes.map((node) => node.sessionID);
          reportKind = "session_tree";
          sessionTree = { rootSessionID: sessionID, nodes };
          break;
        }
        case "all":
          topModels = spec.topModels;
          topSessions = spec.topSessions;
          break;
      }

      return await deliver(
        sessionID,
        await buildStatusStatsReport({
          title: spec.title,
          sinceMs,
          untilMs: spec.kind === "rolling" || spec.kind === "today" ? untilMs : undefined,
          sessionID,
          filterSessionID,
          filterSessionIDs,
          sessionOnly,
          reportKind,
          sessionTree,
          topModels,
          topSessions,
          generatedAtMs,
        }),
      );
    } catch (err) {
      if (err instanceof SessionNotFoundError) {
        return await deliver(
          sessionID,
          buildTokenReportUnavailableOutput({
            command: spec.template,
            generatedAtMs,
            error: err,
          }),
        );
      }
      throw err;
    }
  }

  async function handleStatusProviderInfoSlashCommand(input: CommandExecuteInput): Promise<never> {
    const deliver = input.deliver ?? injectCommandOutputAndHandle;
    const sessionID = input.sessionID;
    const generatedAtMs = Date.now();
    const parsed = parseOptionalJsonArgs(input.arguments);
    if (!parsed.ok) {
      return await deliver(
        sessionID,
        `Invalid arguments for /status-provider-info\n\n${parsed.error}\n\nExample:\n/status-provider-info {"refreshGoogleTokens": true}`,
      );
    }

    const out = await buildProviderInfoReport({
      refreshGoogleTokens: parsed.value["refreshGoogleTokens"] === true,
      skewMs:
        typeof parsed.value["skewMs"] === "number" ? (parsed.value["skewMs"] as number) : undefined,
      force: parsed.value["force"] === true,
      sessionID,
      generatedAtMs,
    });
    return await deliver(sessionID, out);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const anthropicAuthHook: any = {
      provider: "anthropic",

      async loader(
        getAuth: () => Promise<unknown>,
        provider: { models: Record<string, { cost?: unknown }> },
      ) {
        const rawAuth = await getAuth();
        const auth = rawAuth as AuthState;

        if (auth.type === "oauth") {
          // Sync refresh token state on account switches
          if (auth.refresh && auth.refresh !== getCurrentRefreshToken()) {
            clearRefreshInFlight();
            setCurrentRefreshToken(auth.refresh);
          }

          // Zero out model costs (Claude Pro/Max is a flat subscription)
          for (const model of Object.values(provider.models)) {
            model.cost = { input: 0, output: 0, cache: { read: 0, write: 0 } };
          }

          // OpenCode is the only writer for provider credentials. Direct
          // auth.json writes can clobber a token rotated by another provider.
          const setAuth = async (tokens: OAuthTokens): Promise<void> => {
            const typedClient2 = client as unknown as {
              auth: {
                set: (params: {
                  path: { id: string };
                  body: { type: string; access: string; refresh: string; expires: number };
                }) => Promise<unknown>;
              };
            };
            await typedClient2.auth.set({
              path: { id: "anthropic" },
              body: { type: "oauth", ...tokens },
            });
          };

          const binaryPath = config.anthropicBinaryPath;
          return {
            apiKey: "",
            fetch: createCustomFetch(
              () => getAuth() as Promise<AuthState>,
              setAuth,
              binaryPath,
            ),
          };
        }

        if (getCurrentRefreshToken()) {
          resetRefreshState();
        }
        return {};
      },

      methods: [
        {
          type: "oauth",
          label: "Claude Code (auto)",
          async authorize() {
            return {
              url: "https://claude.ai",
              instructions: "Detecting Claude Code credentials...",
              method: "auto" as const,
              async callback() {
                let tokens = await readClaudeCodeCredentials();
                if (!tokens) return { type: "failed" as const };
                if (!isExpiringSoon(tokens.expires)) return { type: "success" as const, ...tokens };
                try {
                  const refreshed = await refreshTokensSafe(tokens.refresh);
                  return { type: "success" as const, ...refreshed };
                } catch {
                  // fall through to CLI
                }
                const fresh = await refreshViaClaudeCli(config.anthropicBinaryPath);
                if (fresh && !isExpiringSoon(fresh.expires)) {
                  return { type: "success" as const, ...fresh };
                }
                return { type: "failed" as const };
              },
            };
          },
        },
        ...ccsInstances.map((instance: { name: string; credentialsPath: string }) => ({
          type: "oauth",
          label: `CCS (${instance.name})`,
          async authorize() {
            return {
              url: "https://claude.ai",
              instructions: `Detecting credentials for CCS instance "${instance.name}"...`,
              method: "auto" as const,
              async callback() {
                const { readFile } = await import("fs/promises");
                let raw: string | null = null;
                try {
                  raw = await readFile(instance.credentialsPath, "utf-8");
                } catch {
                  return { type: "failed" as const };
                }
                if (!raw) return { type: "failed" as const };
                let tokens: OAuthTokens | null = null;
                try {
                  const creds = JSON.parse(raw) as {
                    claudeAiOauth?: {
                      accessToken?: string;
                      refreshToken?: string;
                      expiresAt?: number;
                    };
                  };
                  const oauth = creds.claudeAiOauth;
                  if (oauth?.accessToken && oauth.refreshToken) {
                    tokens = {
                      access: oauth.accessToken,
                      refresh: oauth.refreshToken,
                      expires: oauth.expiresAt ?? 0,
                    };
                  }
                } catch {
                  return { type: "failed" as const };
                }
                if (!tokens) return { type: "failed" as const };
                if (!isExpiringSoon(tokens.expires)) return { type: "success" as const, ...tokens };
                try {
                  const refreshed = await refreshTokensSafe(tokens.refresh);
                  return { type: "success" as const, ...refreshed };
                } catch {
                  return { type: "failed" as const };
                }
              },
            };
          },
        })),
        {
          type: "oauth",
          label: "Claude Pro/Max (browser)",
          async authorize() {
            const { createHash, randomBytes } = await import("crypto");
            const base64url = (buf: Buffer) =>
              buf.toString("base64url").replace(/=+$/, "");
            const verifier = base64url(randomBytes(32));
            const challenge = base64url(createHash("sha256").update(verifier).digest());
            // Separate from the verifier: the state travels in the URL, the verifier must not.
            const state = base64url(randomBytes(32));
            return {
              url: buildAnthropicAuthorizeUrl({ challenge, state }),
              instructions:
                "Open the link above to authenticate with your Claude account. After authorizing, paste the code below.",
              method: "code" as const,
              async callback(rawCode: string) {
                try {
                  const tokens = await exchangeAnthropicAuthorizationCode({
                    rawCode,
                    verifier,
                    state,
                  });
                  return { type: "success" as const, ...tokens };
                } catch (error) {
                  console.error(
                    `[status-provider] Anthropic OAuth token exchange failed: ${
                      error instanceof Error ? error.message : String(error)
                    }`,
                  );
                  return { type: "failed" as const };
                }
              },
            };
          },
        },
        {
          type: "api" as const,
          label: "API Key (manual)",
          provider: "anthropic",
        },
      ],
  };

  // Return hook implementations
  const hooks = {
    auth: anthropicAuthHook,

    // -------------------------------------------------------------------------
    // Register built-in slash commands (in addition to /tool status_*)
    config: async (input: unknown) => {
      const cfg = input as PluginConfigInput;
      cfg.command ??= {};
      // Non-token commands (status toast and diagnostics)
      cfg.command["status-provider"] = {
        template: "/status-provider",
        description: "Show status toast output in chat.",
      };
      cfg.command["status_config"] = {
        template: "/status_config",
        description: "Interactive wizard to configure enabled providers and display order.",
      };
      cfg.command["pricing_refresh"] = {
        template: "/pricing_refresh",
        description: "Refresh the local runtime pricing snapshot from models.dev.",
      };

      // Register token report commands (/tokens_*)
      for (const spec of TOKEN_REPORT_COMMANDS) {
        cfg.command[spec.id] = {
          template: spec.template,
          description: spec.description,
        };
      }

      // Fix zero-width space mismatch between default_agent and agent keys.
      // Some plugins remap agent keys with invisible Unicode prefixes for sort
      // ordering but set default_agent without them, causing OpenCode to crash
      // with "default agent not found". See #39.
      if (cfg.default_agent && cfg.agent && !(cfg.default_agent in cfg.agent)) {
        const stripped = (s: string) => s.replace(/[\u200B\u200C\u200D\uFEFF]/g, "");
        const target = stripped(cfg.default_agent);
        const matches = Object.keys(cfg.agent).filter((k) => stripped(k) === target);
        if (matches.length === 1) {
          cfg.default_agent = matches[0];
        }
      }
    },

    "command.execute.before": async (input: CommandExecuteInput, output?: CommandExecuteOutput) => {
      try {
        const cmd = input.command;
        const isHandledSlashCommand =
          cmd === "status-provider" ||
          cmd === "status" ||
          cmd === "status-provider-toast" ||
          cmd === "status-provider-info" ||
          cmd === "status_config" ||
          cmd === "pricing_refresh" ||
          isTokenReportCommand(cmd);

        if (isHandledSlashCommand && !configLoaded) {
          await refreshConfig();
        }
        if (isHandledSlashCommand && !config.enabled) {
          handled();
        }

        if (cmd === "status-provider" || cmd === "status") {
          return await handleStatusSlashCommand(input);
        }

        if (cmd === "status-provider-toast") {
          return await handleStatusProviderToastSlashCommand(input);
        }

        if (cmd === "status_config") {
          return await handleStatusConfigSlashCommand(input);
        }

        if (cmd === "pricing_refresh") {
          return await handlePricingRefreshSlashCommand(input);
        }

        // Handle token report commands (/tokens_*)
        if (isTokenReportCommand(cmd)) {
          return await handleTokenReportSlashCommand(input, cmd);
        }

        // Handle /status-provider-info (diagnostics - not a token report)
        if (cmd === "status-provider-info") {
          return await handleStatusProviderInfoSlashCommand(input);
        }
      } catch (err) {
        if (isCommandHandledError(err) && output?.parts) {
          // OpenCode now surfaces thrown AbortError values from command hooks.
          // We already injected no-reply output above, so clear the command
          // prompt parts and resolve cleanly to avoid a visible error.
          output.parts.splice(0, output.parts.length);
          return;
        }
        throw err;
      }
    },

    // Event hook for session.idle and session.compacted
    event: async ({ event }: { event: PluginEvent }) => {
      const sessionID = event.properties.sessionID;
      if (!sessionID) return;

      if (event.type !== "session.idle" && event.type !== "session.compacted") {
        return;
      }

      if (!configLoaded) {
        await refreshConfig();
      }

      if (!config.enabled) {
        clearDeferredStatusRefresh(sessionID);
        return;
      }

      if (event.type === "session.idle" && config.showOnIdle) {
        await showStatusProvider(sessionID, "session.idle");
      } else if (event.type === "session.compacted" && config.showOnCompact) {
        await showStatusProvider(sessionID, "session.compacted");
      }
    },

    // Tool execute hook for question tool
    "tool.execute.after": async (input: ToolExecuteAfterInput, output: ToolExecuteAfterOutput) => {
      if (input.tool !== "question") return;

      if (!configLoaded) {
        await refreshConfig();
      }

      if (!config.enabled) {
        clearDeferredStatusRefresh(input.sessionID);
        return;
      }

      if (isSuccessfulQuestionExecution(output)) {
        const sessionMeta = await getSessionModelMeta(input.sessionID);
        const model = sessionMeta.modelID;
        try {
          if (isQwenCodeModelId(model)) {
            const plan = await resolveQwenLocalPlanCached();
            if (plan.state === "qwen_free") {
              await recordQwenCompletion();
              clearToastCacheForSession({ sessionID: input.sessionID, sessionMeta });
            }
          } else if (isAlibabaModelId(model)) {
            const plan = await resolveAlibabaCodingPlanAuthCached({
              maxAgeMs: DEFAULT_ALIBABA_AUTH_CACHE_MAX_AGE_MS,
              fallbackTier: config.alibabaCodingPlanTier,
            });
            if (plan.state === "configured") {
              await recordAlibabaCodingPlanCompletion();
              clearToastCacheForSession({ sessionID: input.sessionID, sessionMeta });
            }
          } else if (isCursorProviderId(sessionMeta.providerID) || isCursorModelId(model)) {
            clearToastCacheForSession({ sessionID: input.sessionID, sessionMeta });
          }
        } catch (err) {
          await log("Failed to record local request-plan status completion", {
            error: err instanceof Error ? err.message : String(err),
            model,
            providerID: sessionMeta.providerID,
          });
        }
      }

      if (config.showOnQuestion) {
        await showStatusProvider(input.sessionID, "question");
      }
    },
  };

  async function runReport(input: Omit<CommandExecuteInput, "deliver">): Promise<string | undefined> {
    if (disposed) throw new Error("Status Provider runtime is disposed");
    let output: string | undefined;
    await hooks["command.execute.before"](
      {
        ...input,
        deliver: async (_sessionID, value) => {
          output = value == null ? undefined : sanitizeDisplayText(value);
          handled();
        },
      },
      { parts: [] },
    );
    return output;
  }

  /** Build the sidebar/compact status surfaces for a session (V2 TUI reads them over RPC). */
  async function loadStatusSurfaces(sessionID: string): Promise<TuiSessionStatusSurfaces> {
    if (disposed) throw new Error("Status Provider runtime is disposed");
    const runtime = await resolvePluginRuntimeContext({
      sessionID,
      includeSessionMeta: shouldIncludeSessionMetaForSurfaces,
    });
    return buildSessionStatusSurfaces(runtime);
  }

  /** Build the home compact line (no session); the V2 TUI reads it over the `home` RPC. */
  async function loadHomeStatus(): Promise<CompactStatusState> {
    if (disposed) throw new Error("Status Provider runtime is disposed");
    return buildHomeCompactStatus(await resolvePluginRuntimeContext());
  }

  function dispose(): void {
    disposed = true;
    for (const sessionID of deferredStatusRefreshes.keys()) {
      clearDeferredStatusRefresh(sessionID);
    }
  }

  /**
   * Execute the `status_provider_info` tool. The report goes to the user, not the model:
   * V1 injects it as an ignored message; V2 passes `deliver` (private report panel).
   */
  async function runProviderInfoTool(
    args: { refreshGoogleTokens?: boolean; skewMs?: number; force?: boolean },
    context: { sessionID: string; metadata(input: { title?: string }): void },
    deliver?: (sessionID: string, text: string) => Promise<void>,
  ): Promise<string> {
    const out = await buildProviderInfoReport({
      refreshGoogleTokens: args.refreshGoogleTokens,
      skewMs: args.skewMs,
      force: args.force,
      sessionID: context.sessionID,
      generatedAtMs: Date.now(),
    });
    if (!out) return "";
    context.metadata({ title: "Status Provider Info" });
    if (deliver) {
      try {
        await deliver(context.sessionID, sanitizeDisplayText(out));
      } catch {
        // Like V1 injection failures: the tool still completes with its empty output.
      }
    } else {
      await injectRawOutput(context.sessionID, out);
    }
    return ""; // Empty return - output already delivered to the user
  }

  return { hooks, runReport, loadStatusSurfaces, loadHomeStatus, runProviderInfoTool, dispose };
};

/**
 * V1 entrypoint. The V1 SDK `tool` helper is loaded lazily here so the V2 server
 * (which shares `createStatusProviderRuntime`) never imports `@opencode-ai/plugin`
 * at runtime and the published package needs no V1 peer.
 */
export const StatusProviderPlugin: Plugin = async (input) => {
  const runtime = await createStatusProviderRuntime(input);
  const { tool } = await import("@opencode-ai/plugin");
  return {
    ...runtime.hooks,
    tool: {
      status_provider_info: tool({
        description:
          "Diagnostics for toast + TUI + pricing + local storage (includes unknown pricing report).",
        args: {
          refreshGoogleTokens: tool.schema
            .boolean()
            .optional()
            .describe("If true, refresh Google Antigravity access tokens before reporting"),
          skewMs: tool.schema
            .number()
            .int()
            .min(0)
            .optional()
            .describe("Refresh tokens expiring within this window (ms). Default: 120000"),
          force: tool.schema
            .boolean()
            .optional()
            .describe("If true, refresh even if cached token looks valid"),
        },
        execute: (args, context) => runtime.runProviderInfoTool(args, context),
      }),
    },
  };
};
