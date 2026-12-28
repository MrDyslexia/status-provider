import type { Plugin } from "@opencode/plugin";
import type { OpenAIAuthOverride, OpenAIStatusSource } from "./openai.js";
import type { OpenAIOAuthData } from "./types.js";

const integrationID = "openai";
/**
 * OpenCode 2.6.7 ChatGPT/Codex OAuth methods whose access token targets the ChatGPT backend
 * (the usage endpoint lives there). V1 `openai` OAuth entries migrate to `chatgpt-browser`.
 * "Sign in with ChatGPT" (`chatgpt-token-sharing`) issues tokens for api.openai.com instead,
 * so its token is never sent to the usage endpoint.
 */
const codexMethodIDs: ReadonlySet<string> = new Set(["chatgpt-browser", "chatgpt-headless"]);
/** Same skew margin as the Anthropic V2 reader: a token this close to expiry is not used. */
const EXPIRY_MARGIN_MS = 60_000;

/**
 * OpenAI usage status source backed by the V2 host's active `openai` connection. No active
 * connection falls back to the V1 auth file. Never refreshes or persists tokens: the host owns
 * refresh.
 */
export function createV2OpenAIStatusSource(
  context: Pick<Plugin.Context, "integration">,
  now: () => number = Date.now,
): OpenAIStatusSource {
  return {
    async readAuth() {
      const connection = await context.integration.connection.active(integrationID);
      if (!connection) return undefined;
      const credential = await context.integration.connection.resolve(connection);
      return mapV2OpenAICredential(credential, now());
    },
  };
}

function mapV2OpenAICredential(credential: unknown, now: number): OpenAIAuthOverride {
  if (!credential || typeof credential !== "object") return { state: "not-configured" };
  const value = credential as {
    type?: unknown;
    methodID?: unknown;
    access?: unknown;
    refresh?: unknown;
    expires?: unknown;
    metadata?: { accountID?: unknown };
  };
  // API keys and external credentials: V1 also ignores non-OAuth entries for usage status.
  if (value.type !== "oauth") return { state: "not-configured" };
  const methodID = typeof value.methodID === "string" ? value.methodID : "";
  if (!codexMethodIDs.has(methodID)) return { state: "unsupported-method", methodID };
  const access = typeof value.access === "string" ? value.access.trim() : "";
  if (!access) return { state: "not-configured" };
  const expires = typeof value.expires === "number" ? value.expires : undefined;
  if (expires !== undefined && expires <= now + EXPIRY_MARGIN_MS) return { state: "expired" };
  const entry: OpenAIOAuthData = { type: "oauth", access };
  if (typeof value.refresh === "string" && value.refresh.trim()) entry.refresh = value.refresh;
  if (expires !== undefined) entry.expires = expires;
  if (typeof value.metadata?.accountID === "string" && value.metadata.accountID.trim()) {
    entry.accountId = value.metadata.accountID.trim();
  }
  return { state: "account", entry };
}
