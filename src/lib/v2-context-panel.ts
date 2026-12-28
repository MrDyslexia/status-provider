import { buildContextBreakdown, estimateTranscript, resolveRealContextTotal, type ContextBreakdown, type ContextUsageLike } from "./context-estimate.js";
import { resolveSelectedLocalModel, type ModelLike, type ModelSelection, type ProviderLike } from "./context-local-model.js";
import type { ContextEstimateResponse } from "./v2-context-hook.js";

export type ContextPanelData =
  | { readonly status: "hidden" }
  | { readonly status: "ready"; readonly breakdown: ContextBreakdown; readonly limit?: number };

/** Reads the TUI side needs; each is injected so the loader stays testable. */
export interface ContextPanelSources {
  selection(sessionID: string): ModelSelection | undefined;
  providers(): Promise<readonly ProviderLike[]>;
  models(): Promise<readonly ModelLike[]>;
  messages(sessionID: string): readonly unknown[];
  /** V2 `client.experimental.session.contextUsage`; optional, failures fall back to message usage. */
  usage(sessionID: string): Promise<ContextUsageLike | undefined>;
  /** Server estimate over the private RPC; failures leave system/skills/definitions out. */
  server(sessionID: string): Promise<ContextEstimateResponse>;
}

/** Hidden unless the selected model is local; otherwise the calibrated breakdown for this session only. */
export async function loadContextPanel(sources: ContextPanelSources, sessionID: string): Promise<ContextPanelData> {
  const [providers, models] = await Promise.all([sources.providers(), sources.models()]);
  const local = resolveSelectedLocalModel(sources.selection(sessionID), providers, models);
  if (!local) return { status: "hidden" };
  const [usage, server] = await Promise.all([
    sources.usage(sessionID).catch(() => undefined),
    sources.server(sessionID).catch(() => undefined),
  ]);
  const messages = sources.messages(sessionID);
  const real = resolveRealContextTotal({ usage, messages, ...(local.limit ? { modelLimit: local.limit } : {}) });
  const breakdown = buildContextBreakdown({
    transcript: estimateTranscript(messages),
    ...(server?.available ? { server } : {}),
    ...(real.total ? { realTotal: real.total } : {}),
  });
  return { status: "ready", breakdown, ...(real.limit ? { limit: real.limit } : {}) };
}

const STREAM_EVENTS = new Set([
  "session.text.delta", "session.reasoning.delta", "session.tool.input.delta", "session.tool.progress",
  "session.text.ended", "session.reasoning.ended", "session.tool.called", "session.tool.success",
  "session.tool.failed", "session.message.content.updated", "session.synthetic", "session.skill.activated",
  "session.shell.ended", "session.usage.updated", "session.inbox.delivered",
]);
const COMPLETE_EVENTS = new Set([
  "session.step.ended", "session.idle", "session.compaction.ended", "session.model.selected",
  "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted",
  "provider.updated",
]);

/** Live updates: streaming events refresh debounced; completed responses refresh at once. */
export function classifyContextEvent(type: string): "stream" | "complete" | undefined {
  if (COMPLETE_EVENTS.has(type)) return "complete";
  if (STREAM_EVENTS.has(type)) return "stream";
  return undefined;
}
