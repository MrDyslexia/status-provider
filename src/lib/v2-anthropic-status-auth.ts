import type { Plugin } from "@opencode/plugin";
import type { AnthropicAuthState, AnthropicAuthStateReader } from "./anthropic.js";
import { methodID } from "./v2-anthropic-auth.js";

const integrationID = "anthropic";
/** Same skew margin as the V2 HTTP hook: a token this close to expiry is not used. */
const EXPIRY_MARGIN_MS = 60_000;

/**
 * Read Anthropic usage auth from the V2 host's active connection. Only this plugin's own
 * browser OAuth credential is mapped; anything else yields `undefined` so the caller falls
 * back to the V1 readers. Never refreshes or persists tokens: the host owns refresh.
 */
export function createV2AnthropicAuthStateReader(
  context: Pick<Plugin.Context, "integration">,
  now: () => number = Date.now,
): AnthropicAuthStateReader {
  return async () => {
    const connection = await context.integration.connection.active(integrationID);
    if (!connection) return undefined;
    const credential = await context.integration.connection.resolve(connection);
    return mapV2AnthropicCredential(credential, now());
  };
}

function mapV2AnthropicCredential(credential: unknown, now: number): AnthropicAuthState | undefined {
  if (!credential || typeof credential !== "object") return undefined;
  const value = credential as { type?: unknown; methodID?: unknown; access?: unknown; refresh?: unknown; expires?: unknown };
  if (value.type !== "oauth" || value.methodID !== methodID) return undefined;
  const accessToken = typeof value.access === "string" ? value.access.trim() : "";
  const refreshToken = typeof value.refresh === "string" ? value.refresh.trim() : "";
  const expires = typeof value.expires === "number" ? value.expires : undefined;
  if (!accessToken) return { state: "no-access-token" };
  if (!refreshToken) return { state: "no-refresh-token", accessToken, expires };
  if (expires !== undefined && expires <= now + EXPIRY_MARGIN_MS) {
    return { state: "auth-expired", expires, mtimeMs: null };
  }
  return { state: "ok", accessToken, refreshToken, expires };
}
