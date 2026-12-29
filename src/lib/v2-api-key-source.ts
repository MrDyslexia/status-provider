import type { Plugin } from "@opencode/plugin";

/** Key-source label reported when an API key comes from an OpenCode V2 connection. */
export const V2_CONNECTION_KEY_SOURCE = "opencode-connection";

/**
 * Result of reading the first active V2 connection among a provider's integration ids.
 * `invalid` means a connection is active but carries no usable API key; callers must not fall
 * back to V1 sources then, and its `reason` never contains credential values.
 */
export type V2ApiKeyRead =
  | { state: "key"; integrationID: string; key: string }
  | { state: "invalid"; integrationID: string; reason: string };

export interface V2ApiKeySource {
  /** `undefined`: no connection is active for any of the ids (callers use their V1 sources). */
  readKey(integrationIDs: readonly string[]): Promise<V2ApiKeyRead | undefined>;
}

let installedSource: V2ApiKeySource | undefined;

/**
 * Install the process-wide V2 API-key source consulted before each provider's V1 sources.
 * Returns an owner-checked restore: it only clears the source it installed.
 */
export function setV2ApiKeySource(source: V2ApiKeySource | undefined): () => void {
  installedSource = source;
  return () => {
    if (installedSource === source) installedSource = undefined;
  };
}

/** Read a provider's API key from the V2 host; a missing source or a failed read yields `undefined`. */
export async function readV2ApiKey(integrationIDs: readonly string[]): Promise<V2ApiKeyRead | undefined> {
  const source = installedSource;
  if (!source) return undefined;
  try {
    return await source.readKey(integrationIDs);
  } catch {
    return undefined;
  }
}

/**
 * API-key source backed by the V2 host. For each integration id in order, the first active
 * connection decides: a `key` credential (also what env connections and V1 `api` entries
 * migrated by OpenCode resolve to) yields its trimmed key; anything else is `invalid`.
 * Never refreshes, persists or reports connection status.
 */
export function createV2ApiKeySource(context: Pick<Plugin.Context, "integration">): V2ApiKeySource {
  return {
    async readKey(integrationIDs) {
      for (const integrationID of integrationIDs) {
        const connection = await context.integration.connection.active(integrationID);
        if (!connection) continue;
        const credential = await context.integration.connection.resolve(connection);
        return mapV2KeyCredential(integrationID, credential);
      }
      return undefined;
    },
  };
}

function mapV2KeyCredential(integrationID: string, credential: unknown): V2ApiKeyRead {
  if (!credential || typeof credential !== "object") {
    return { state: "invalid", integrationID, reason: "has no credential" };
  }
  const value = credential as { type?: unknown; key?: unknown };
  if (value.type !== "key") {
    // Only echo the known schema types; anything else is reported as "unknown" so host data never leaks.
    const type = value.type === "oauth" || value.type === "external" ? value.type : "unknown";
    return { state: "invalid", integrationID, reason: `uses an unsupported credential type: "${type}" (API key required)` };
  }
  const key = typeof value.key === "string" ? value.key.trim() : "";
  if (!key) return { state: "invalid", integrationID, reason: "has an empty API key" };
  return { state: "key", integrationID, key };
}
