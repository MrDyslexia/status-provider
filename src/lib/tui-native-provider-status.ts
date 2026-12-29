function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object";
}

function isStatusApiLike(value: unknown): boolean {
  return Boolean(value) && (typeof value === "object" || typeof value === "function");
}

/**
 * Detect whether the OpenCode host shows provider usage natively.
 *
 * OpenCode V2 exposes provider usage limits as `client.experimental.usage.limits`
 * (2.6.x); the V1 `experimental.providerStatus` shapes no longer exist. This is
 * intentionally a no-fetch duck-typing guard for slot-registration decisions.
 */
export function hasNativeProviderStatusClient(client: unknown): boolean {
  if (!isRecord(client)) return false;

  const experimental = client.experimental;
  if (!isRecord(experimental)) return false;

  const usage = experimental.usage;
  return isRecord(usage) && isStatusApiLike(usage.limits);
}
