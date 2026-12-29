import type { Plugin } from "@opencode/plugin";
import type { CopilotAuthOverride, CopilotStatusSource } from "./copilot.js";
import type { CopilotAuthData } from "./types.js";

const integrationID = "github-copilot";
/**
 * OpenCode 2.6.7 "Login with GitHub Copilot" (device flow, also the method V1 auth-file
 * `github-copilot` OAuth entries migrate to). It stores the GitHub OAuth token as both `access`
 * and `refresh` with `expires: 0`, the same token V1 sent to `/copilot_internal/user`.
 */
const deviceMethodID = "device";
const loginHint = 'usage status needs "Login with GitHub Copilot"';

/**
 * Copilot personal usage source backed by the V2 host's active `github-copilot` connection.
 * No active connection falls back to the V1 auth file. Enterprise logins, other methods and
 * API-key/env credentials are reported, never sent. Never refreshes or persists tokens.
 */
export function createV2CopilotStatusSource(
  context: Pick<Plugin.Context, "integration">,
): CopilotStatusSource {
  return {
    async readAuth() {
      const connection = await context.integration.connection.active(integrationID);
      if (!connection) return undefined;
      const credential = await context.integration.connection.resolve(connection);
      return mapV2CopilotCredential(credential);
    },
  };
}

// Only echo the known schema types; anything else is reported as "unknown" so host data never leaks.
function knownCredentialType(value: unknown): string {
  return value === "oauth" || value === "key" || value === "external" ? value : "unknown";
}

function safeLabel(value: unknown): string {
  return typeof value === "string" ? value.replace(/[^\w.:/-]/g, "").slice(0, 80) : "unknown";
}

function mapV2CopilotCredential(credential: unknown): CopilotAuthOverride {
  if (!credential || typeof credential !== "object") return { state: "not-configured" };
  const value = credential as {
    type?: unknown;
    methodID?: unknown;
    access?: unknown;
    refresh?: unknown;
    expires?: unknown;
    metadata?: { enterpriseUrl?: unknown };
  };
  if (value.type !== "oauth") {
    return {
      state: "unsupported",
      message: `Unsupported GitHub Copilot credential type "${knownCredentialType(value.type)}"; ${loginHint}`,
    };
  }
  if (value.methodID !== deviceMethodID) {
    return {
      state: "unsupported",
      message: `Unsupported GitHub Copilot login method "${safeLabel(value.methodID)}"; ${loginHint}`,
    };
  }
  const enterpriseUrl = value.metadata?.enterpriseUrl;
  if (typeof enterpriseUrl === "string" && enterpriseUrl.trim()) {
    // The personal endpoint lives on api.github.com; an Enterprise token is never sent there.
    return {
      state: "unsupported",
      message:
        `GitHub Copilot Enterprise login (${safeLabel(enterpriseUrl.trim())}) is not supported for usage status; ` +
        "configure copilot-status-token.json",
    };
  }
  const entry: CopilotAuthData = { type: "oauth" };
  if (typeof value.access === "string") entry.access = value.access.trim();
  if (typeof value.refresh === "string" && value.refresh.trim()) entry.refresh = value.refresh;
  if (typeof value.expires === "number") entry.expires = value.expires;
  // Keep V1 selection semantics: an entry without any token is not a login.
  if (!entry.access && !entry.refresh) return { state: "not-configured" };
  return { state: "account", entry };
}
