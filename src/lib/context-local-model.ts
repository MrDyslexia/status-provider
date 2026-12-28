/**
 * Local-model detection for the "Contexto de sesión" panel: the panel is shown only when the
 * selected model is served from a loopback base URL (localhost, 127.0.0.0/8 or ::1).
 */

const IPV4_LOOPBACK = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export function isLoopbackHost(host: string): boolean {
  let value = host.trim().toLowerCase();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  if (value.endsWith(".")) value = value.slice(0, -1);
  if (value === "localhost") return true;
  if (value === "::1" || value === "0:0:0:0:0:0:0:1") return true;
  if (value.startsWith("::ffff:")) value = value.slice("::ffff:".length);
  const match = IPV4_LOOPBACK.exec(value);
  return !!match && match.slice(1).every((octet) => Number(octet) <= 255);
}

export function isLocalBaseURL(url: string | undefined): boolean {
  if (typeof url !== "string" || !url) return false;
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

export interface ModelSelection {
  readonly providerID: string;
  readonly modelID: string;
}

/** Minimal V2 `ProviderInfo` shape: OpenCode maps V1 `options.baseURL` to `settings.baseURL`. */
export interface ProviderLike {
  readonly id: string;
  readonly settings?: { readonly baseURL?: unknown } & Record<string, unknown>;
}

/** Minimal V2 `ModelInfo` shape. */
export interface ModelLike {
  readonly id: string;
  readonly modelID?: string;
  readonly providerID: string;
  readonly settings?: { readonly baseURL?: unknown } & Record<string, unknown>;
  readonly limit?: { readonly context?: number };
}

export interface LocalModel extends ModelSelection {
  readonly limit?: number;
}

const baseURLOf = (settings: { readonly baseURL?: unknown } | undefined) =>
  typeof settings?.baseURL === "string" ? settings.baseURL : undefined;

/**
 * Resolve the selected model when it is local; `undefined` hides the panel. A model-level
 * `settings.baseURL` overrides the provider's.
 */
export function resolveSelectedLocalModel(
  selection: ModelSelection | undefined,
  providers: readonly ProviderLike[],
  models: readonly ModelLike[],
): LocalModel | undefined {
  if (!selection) return undefined;
  const provider = providers.find((item) => item.id === selection.providerID);
  if (!provider) return undefined;
  const model = models.find((item) =>
    item.providerID === selection.providerID && (item.id === selection.modelID || item.modelID === selection.modelID));
  const baseURL = baseURLOf(model?.settings) ?? baseURLOf(provider.settings);
  if (!isLocalBaseURL(baseURL)) return undefined;
  const limit = model?.limit?.context;
  return {
    providerID: selection.providerID,
    modelID: selection.modelID,
    ...(typeof limit === "number" && limit > 0 ? { limit } : {}),
  };
}
