import type { Plugin } from "@opencode/plugin";
import type { GeminiCliAuthOverride, GeminiCliStatusSource } from "./google-gemini-cli.js";
import type { GeminiCliOAuthAuthData } from "./types.js";

/** opencode-gemini-auth 2.0.1 registers its OAuth method on the "google" integration. */
const integrationID = "google";
const geminiMethodID = "gemini-cli";

type ProviderGetInput = Parameters<Plugin.Context["provider"]["get"]>[0];

/**
 * Gemini CLI status source backed by the V2 host. Only the active google connection's
 * `gemini-cli` OAuth credential is mapped; another active method (for example Antigravity)
 * means Gemini CLI is not configured. No active connection falls back to the V1 auth file.
 * Never refreshes or persists host credentials.
 */
export function createV2GeminiCliStatusSource(
  context: Pick<Plugin.Context, "integration" | "provider">,
): GeminiCliStatusSource {
  return {
    async readAuth() {
      const connection = await context.integration.connection.active(integrationID);
      if (!connection) return undefined;
      const credential = await context.integration.connection.resolve(connection);
      return mapV2GeminiCredential(credential);
    },
    async readProjectId() {
      const provider = await context.provider.get({ providerID: integrationID } as ProviderGetInput);
      const settings = (provider?.data as { settings?: { projectId?: unknown } } | undefined)?.settings;
      return typeof settings?.projectId === "string" ? settings.projectId.trim() || undefined : undefined;
    },
  };
}

function mapV2GeminiCredential(credential: unknown): GeminiCliAuthOverride {
  if (!credential || typeof credential !== "object") return { state: "not-configured" };
  const value = credential as {
    type?: unknown;
    methodID?: unknown;
    access?: unknown;
    refresh?: unknown;
    expires?: unknown;
    metadata?: { email?: unknown };
  };
  if (value.type !== "oauth" || value.methodID !== geminiMethodID || typeof value.refresh !== "string") {
    return { state: "not-configured" };
  }
  const entry: GeminiCliOAuthAuthData = { type: "oauth", refresh: value.refresh };
  if (typeof value.access === "string") entry.access = value.access;
  if (typeof value.expires === "number") entry.expires = value.expires;
  if (typeof value.metadata?.email === "string") entry.email = value.metadata.email;
  return { state: "account", entry };
}
