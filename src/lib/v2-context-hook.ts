import type { Plugin } from "@opencode/plugin";
import { estimateRequestContext, type ServerContextEstimate } from "./context-estimate.js";

/** RPC payload: the latest server-side estimate for a session (`available: false` before any request). */
export interface ContextEstimateResponse extends ServerContextEstimate {
  readonly available: boolean;
}

const UNAVAILABLE: ContextEstimateResponse = { available: false, system: 0, skills: 0, tools: [] };

/** Per-session estimates kept in memory, bounded by evicting the least recently updated session. */
export function createContextEstimateStore(maxSessions = 100) {
  const values = new Map<string, ServerContextEstimate>();
  return {
    set(sessionID: string, estimate: ServerContextEstimate): void {
      values.delete(sessionID);
      values.set(sessionID, estimate);
      while (values.size > maxSessions) values.delete(values.keys().next().value as string);
    },
    get(sessionID: string): ContextEstimateResponse {
      const value = values.get(sessionID);
      return value ? { available: true, ...value, tools: [...value.tools] } : UNAVAILABLE;
    },
  };
}

export type ContextEstimateStore = ReturnType<typeof createContextEstimateStore>;

/**
 * Observe every outgoing model request through V2 `session.hook("context")` (system parts and
 * tool definitions) and keep only token counts per session. The request is read, never changed,
 * and no text is stored or logged.
 */
export async function registerContextEstimateHook(
  context: Pick<Plugin.Context, "session">,
  store: ContextEstimateStore,
): Promise<() => Promise<void>> {
  const registration = await context.session.hook("context", (event) => {
    const input = event as unknown as { sessionID?: unknown; system?: unknown; tools?: unknown };
    if (typeof input.sessionID !== "string" || !Array.isArray(input.system)) return;
    if (!input.tools || typeof input.tools !== "object" || Array.isArray(input.tools)) return;
    const system = input.system.filter((part): part is { text: string } =>
      !!part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string");
    const tools: Record<string, { description: string; input: unknown }> = {};
    for (const [name, value] of Object.entries(input.tools as Record<string, unknown>)) {
      const tool = value as { description?: unknown; input?: unknown } | null;
      tools[name] = { description: typeof tool?.description === "string" ? tool.description : "", input: tool?.input ?? {} };
    }
    store.set(input.sessionID, estimateRequestContext({ system, tools }));
  });
  return () => registration.dispose();
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Validate a `context` RPC response before it reaches the panel. */
export function parseContextEstimate(value: unknown): ContextEstimateResponse {
  const invalid = () => new Error("Invalid context response");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const { available, system, skills, tools } = value as Record<string, unknown>;
  if (typeof available !== "boolean" || !isCount(system) || !isCount(skills) || !Array.isArray(tools)) throw invalid();
  const parsed = tools.map((tool) => {
    const item = tool as { name?: unknown; tokens?: unknown } | null;
    if (!item || typeof item.name !== "string" || !item.name || !isCount(item.tokens)) throw invalid();
    return { name: item.name, tokens: item.tokens };
  });
  return { available, system, skills, tools: parsed };
}
