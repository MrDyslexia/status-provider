import { readAuthFileCached } from "./opencode-auth.js";
import { fetchWithTimeout } from "./http.js";
import {
  getCachedAccessToken,
  makeAccountCacheKey,
  setCachedAccessToken,
} from "./google-token-cache.js";
import {
  clearGeminiCliCompanionCacheForTests as clearGeminiCliCompanionResolutionCacheForTests,
  inspectGeminiCliCompanionPresence,
  resolveGeminiCliClientCredentials,
  type GeminiCliConfiguredCredentials,
} from "./google-gemini-cli-companion.js";
import type {
  AuthData,
  GeminiCliAuthSourceKey,
  GeminiCliOAuthAuthData,
  GeminiCliStatusBucket,
  GeminiCliResult,
  GoogleAccountError,
} from "./types.js";

export const DEFAULT_GEMINI_CLI_AUTH_CACHE_MAX_AGE_MS = 5_000;

const GEMINI_CLI_AUTH_KEYS = [
  "google-gemini-cli",
  "gemini-cli",
  "opencode-gemini-auth",
  "gemini",
  "google",
] as const satisfies readonly GeminiCliAuthSourceKey[];

const GEMINI_TOKEN_REFRESH_URL = "https://oauth2.googleapis.com/token";
// Same endpoint, body and headers as opencode-gemini-auth 2.0.1 `retrieveUserQuota`.
const GEMINI_STATUS_API_URL = "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota";
const GEMINI_TOKEN_TIMEOUT_MS = 8_000;
const GEMINI_STATUS_TIMEOUT_MS = 6_000;
const GEMINI_ACCOUNTS_CONCURRENCY = 3;
const GEMINI_CLI_VERSION = "0.44.0-nightly.20260521.g57c42a5c4";
const GEMINI_CLI_DEFAULT_MODEL = "gemini-code-assist";
const GEMINI_CLI_DEFAULT_SURFACE = "terminal";

/**
 * Shown when Google rejects a freshly refreshed token: since 2026-06-18 Gemini Code Assist
 * serves only Standard/Enterprise subscriptions (opencode-gemini-auth 2.0.1 README).
 */
export const GEMINI_CLI_UNSUPPORTED_TIER_ERROR =
  "Unsupported account tier (Gemini Code Assist Standard/Enterprise required)";

function buildGeminiCliUserAgent(): string {
  const version = normalizeString(process.env.OPENCODE_GEMINI_CLI_VERSION) ?? GEMINI_CLI_VERSION;
  const surface =
    normalizeString(process.env.GEMINI_CLI_SURFACE) ??
    normalizeString(process.env.SURFACE) ??
    GEMINI_CLI_DEFAULT_SURFACE;
  return `GeminiCLI/${version}/${GEMINI_CLI_DEFAULT_MODEL} (${process.platform}; ${process.arch}; ${surface})`;
}

function createGeminiActivityRequestId(): string {
  return Math.random().toString(36).substring(7);
}

/** Auth override result: an account from another auth store, or an explicit "not configured". */
export type GeminiCliAuthOverride =
  | { state: "account"; entry: GeminiCliOAuthAuthData }
  | { state: "not-configured" };

/**
 * Optional credential/project source consulted before the V1 auth file and config (for example
 * the V2 host connection). `readAuth` returning `undefined` falls back to the auth file unchanged.
 * Sources never refresh or persist host credentials.
 */
export type GeminiCliStatusSource = {
  readAuth(): Promise<GeminiCliAuthOverride | undefined>;
  readProjectId(): Promise<string | undefined>;
};

let statusSource: GeminiCliStatusSource | undefined;

/** Install (or clear) the source. The returned restore only clears it while still installed. */
export function setGeminiCliStatusSource(source: GeminiCliStatusSource | undefined): () => void {
  statusSource = source;
  return () => {
    if (statusSource === source) statusSource = undefined;
  };
}

async function readGeminiCliAuth(): Promise<AuthData | null> {
  let override: GeminiCliAuthOverride | undefined;
  try {
    override = await statusSource?.readAuth();
  } catch {
    override = undefined;
  }
  if (override?.state === "not-configured") return null;
  if (override?.state === "account") return { google: override.entry } as AuthData;
  return readAuthFileCached({ maxAgeMs: DEFAULT_GEMINI_CLI_AUTH_CACHE_MAX_AGE_MS });
}

type RefreshParts = {
  refreshToken: string;
  projectId?: string;
  managedProjectId?: string;
};

export type GeminiCliAccount = {
  sourceKey: GeminiCliAuthSourceKey;
  refreshToken: string;
  projectId: string;
  email?: string;
  accessToken?: string;
  expiresAt?: number;
};

export type GeminiCliAuthPresence =
  | {
      state: "missing";
      sourceKey?: undefined;
      accountCount: 0;
      validAccountCount: 0;
    }
  | {
      state: "present";
      sourceKey: GeminiCliAuthSourceKey;
      accountCount: number;
      validAccountCount: number;
    }
  | {
      state: "invalid";
      sourceKey?: GeminiCliAuthSourceKey;
      accountCount: number;
      validAccountCount: number;
      error: string;
    };

type RetrieveUserStatusBucket = {
  remainingAmount?: string;
  remainingFraction?: number;
  resetTime?: string;
  tokenType?: string;
  modelId?: string;
};

type RetrieveUserStatusResponse = {
  buckets?: RetrieveUserStatusBucket[];
};

type ConfigClient = {
  config?: {
    get?: () => Promise<{ data?: unknown }>;
  };
};

function normalizeString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

export function parseGeminiCliRefreshParts(refresh: string | undefined): RefreshParts {
  const [refreshToken = "", projectId = "", managedProjectId = ""] = (refresh ?? "").split("|");
  return {
    refreshToken: refreshToken.trim(),
    ...(normalizeString(projectId) ? { projectId: projectId.trim() } : {}),
    ...(normalizeString(managedProjectId) ? { managedProjectId: managedProjectId.trim() } : {}),
  };
}

function getAuthEntry(auth: AuthData, sourceKey: GeminiCliAuthSourceKey): GeminiCliOAuthAuthData | undefined {
  return auth[sourceKey] as GeminiCliOAuthAuthData | undefined;
}

function resolveEmail(entry: GeminiCliOAuthAuthData): string | undefined {
  return (
    normalizeString(entry.email) ??
    normalizeString(entry.accountEmail) ??
    normalizeString(entry.login)
  );
}

function resolveProjectId(
  entry: GeminiCliOAuthAuthData,
  parts: RefreshParts,
  configuredProjectId?: string,
): string | undefined {
  return (
    normalizeString(entry.projectId) ??
    normalizeString(entry.projectID) ??
    normalizeString(entry.managedProjectId) ??
    normalizeString(entry.statusProjectId) ??
    parts.projectId ??
    parts.managedProjectId ??
    normalizeString(configuredProjectId)
  );
}

export function resolveGeminiCliAccounts(
  auth: AuthData | null | undefined,
  configuredProjectId?: string,
): GeminiCliAccount[] {
  if (!auth) {
    return [];
  }

  const accounts: GeminiCliAccount[] = [];
  const seen = new Set<string>();

  for (const sourceKey of GEMINI_CLI_AUTH_KEYS) {
    const entry = getAuthEntry(auth, sourceKey);
    if (!entry || entry.type !== "oauth") {
      continue;
    }

    const parts = parseGeminiCliRefreshParts(entry.refresh);
    if (!parts.refreshToken) {
      continue;
    }

    const projectId = resolveProjectId(entry, parts, configuredProjectId);
    if (!projectId) {
      continue;
    }

    const email = resolveEmail(entry);
    const key = `${parts.refreshToken}\n${projectId}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);

    accounts.push({
      sourceKey,
      refreshToken: parts.refreshToken,
      projectId,
      ...(email ? { email } : {}),
      ...(normalizeString(entry.access) ? { accessToken: entry.access!.trim() } : {}),
      ...(typeof entry.expires === "number" ? { expiresAt: entry.expires } : {}),
    });
  }

  return accounts;
}

function countGeminiCliAuthEntries(auth: AuthData | null | undefined): number {
  if (!auth) {
    return 0;
  }

  return GEMINI_CLI_AUTH_KEYS.reduce((count, sourceKey) => {
    const entry = getAuthEntry(auth, sourceKey);
    return entry && entry.type === "oauth" ? count + 1 : count;
  }, 0);
}

function firstGeminiCliAuthKey(auth: AuthData | null | undefined): GeminiCliAuthSourceKey | undefined {
  if (!auth) {
    return undefined;
  }
  return GEMINI_CLI_AUTH_KEYS.find((sourceKey) => getAuthEntry(auth, sourceKey)?.type === "oauth");
}

function getCompanionStatusError(state: "missing" | "invalid"): string {
  return state === "missing"
    ? "Gemini CLI requires the opencode-gemini-auth plugin"
    : "Installed opencode-gemini-auth package is incompatible";
}

export async function resolveGeminiCliConfiguredProjectId(
  client?: ConfigClient,
): Promise<string | undefined> {
  const explicitEnvProjectId = normalizeString(process.env.OPENCODE_GEMINI_PROJECT_ID);
  if (explicitEnvProjectId) {
    return explicitEnvProjectId;
  }

  if (statusSource) {
    try {
      const sourceProjectId = normalizeString(await statusSource.readProjectId());
      if (sourceProjectId) {
        return sourceProjectId;
      }
    } catch {
      // ignore and fall back to the V1 config path below
    }
  }

  if (client?.config?.get) {
    try {
      const result = await client.config.get();
      const data = result?.data as { provider?: Record<string, { options?: Record<string, unknown> }> };
      const configProjectId = normalizeString(data?.provider?.google?.options?.projectId);
      if (configProjectId) {
        return configProjectId;
      }
    } catch {
      // ignore and fall back to generic Google project env vars below
    }
  }

  return (
    normalizeString(process.env.GOOGLE_CLOUD_PROJECT) ??
    normalizeString(process.env.GOOGLE_CLOUD_PROJECT_ID)
  );
}

export async function inspectGeminiCliAuthPresence(client?: ConfigClient): Promise<GeminiCliAuthPresence> {
  const [auth, configuredProjectId] = await Promise.all([
    readGeminiCliAuth(),
    resolveGeminiCliConfiguredProjectId(client),
  ]);
  const accountCount = countGeminiCliAuthEntries(auth);
  if (accountCount === 0) {
    return { state: "missing", accountCount: 0, validAccountCount: 0 };
  }

  const accounts = resolveGeminiCliAccounts(auth, configuredProjectId);
  const sourceKey = accounts[0]?.sourceKey ?? firstGeminiCliAuthKey(auth);
  if (accounts.length === 0) {
    return {
      state: "invalid",
      ...(sourceKey ? { sourceKey } : {}),
      accountCount,
      validAccountCount: 0,
      error: "Gemini CLI OAuth auth is missing a refresh token or project id",
    };
  }

  return {
    state: "present",
    sourceKey: accounts[0]!.sourceKey,
    accountCount,
    validAccountCount: accounts.length,
  };
}

export async function hasGeminiCliStatusRuntimeAvailable(client?: ConfigClient): Promise<boolean> {
  const [authPresence, companionPresence] = await Promise.all([
    inspectGeminiCliAuthPresence(client),
    inspectGeminiCliCompanionPresence(),
  ]);

  return (
    authPresence.state === "present" &&
    authPresence.validAccountCount > 0 &&
    companionPresence.state === "present"
  );
}

async function mapWithConcurrency<T, R>(params: {
  items: T[];
  concurrency: number;
  fn: (item: T, index: number) => Promise<R>;
}): Promise<R[]> {
  const n = Math.max(1, Math.trunc(params.concurrency));
  const results = new Array<R>(params.items.length);
  let nextIndex = 0;

  const workers = Array.from({ length: Math.min(n, params.items.length) }, async () => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= params.items.length) return;
      results[idx] = await params.fn(params.items[idx]!, idx);
    }
  });

  await Promise.all(workers);
  return results;
}

async function refreshAccessToken(params: {
  refreshToken: string;
  clientId: string;
  clientSecret: string;
  timeoutMs?: number;
}): Promise<{ accessToken: string; expiresIn: number } | { error: string }> {
  try {
    const response = await fetchWithTimeout(
      GEMINI_TOKEN_REFRESH_URL,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: params.clientId,
          client_secret: params.clientSecret,
          refresh_token: params.refreshToken,
          grant_type: "refresh_token",
        }),
      },
      params.timeoutMs ?? GEMINI_TOKEN_TIMEOUT_MS,
    );

    if (!response.ok) {
      try {
        const errorData = (await response.json()) as {
          error?: string;
          error_description?: string;
        };
        if (errorData.error === "invalid_grant") {
          return { error: "Token revoked" };
        }
        return { error: errorData.error_description || `HTTP ${response.status}` };
      } catch {
        return { error: `HTTP ${response.status}` };
      }
    }

    const data = (await response.json()) as {
      access_token: string;
      expires_in: number;
    };

    return {
      accessToken: data.access_token,
      expiresIn: data.expires_in,
    };
  } catch (err) {
    if (err instanceof Error && err.message.includes("timeout")) {
      return { error: "Token refresh timeout" };
    }
    return { error: "Token refresh failed" };
  }
}

async function refreshGeminiCliAccessTokenWithCache(params: {
  account: GeminiCliAccount;
  credentials: GeminiCliConfiguredCredentials;
  skewMs?: number;
  force?: boolean;
  timeoutMs?: number;
}): Promise<{ accessToken: string } | { error: string }> {
  const skewMs = params.skewMs ?? 2 * 60_000;
  const key = makeAccountCacheKey({
    refreshToken: params.account.refreshToken,
    projectId: params.account.projectId,
    email: params.account.email,
  });

  if (!params.force) {
    const cached = await getCachedAccessToken({ key, skewMs });
    if (cached) return { accessToken: cached.accessToken };

    if (
      params.account.accessToken &&
      typeof params.account.expiresAt === "number" &&
      params.account.expiresAt > Date.now() + skewMs
    ) {
      return { accessToken: params.account.accessToken };
    }
  }

  const refreshed = await refreshAccessToken({
    refreshToken: params.account.refreshToken,
    clientId: params.credentials.clientId,
    clientSecret: params.credentials.clientSecret,
    timeoutMs: params.timeoutMs,
  });
  if ("error" in refreshed) return refreshed;

  await setCachedAccessToken({
    key,
    entry: {
      accessToken: refreshed.accessToken,
      expiresAt: Date.now() + Math.max(1, refreshed.expiresIn) * 1000,
      projectId: params.account.projectId,
      email: params.account.email,
    },
  });

  return { accessToken: refreshed.accessToken };
}

async function retrieveGeminiCliStatus(
  accessToken: string,
  projectId: string,
  timeoutMs: number = GEMINI_STATUS_TIMEOUT_MS,
): Promise<RetrieveUserStatusResponse> {
  const response = await fetchWithTimeout(
    GEMINI_STATUS_API_URL,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
        "User-Agent": buildGeminiCliUserAgent(),
        "x-activity-request-id": createGeminiActivityRequestId(),
      },
      body: JSON.stringify({ project: projectId }),
    },
    timeoutMs,
  );

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error(`Gemini CLI status auth error: ${response.status}`);
    }
    throw new Error(`Gemini CLI status API error: ${response.status}`);
  }

  return response.json() as Promise<RetrieveUserStatusResponse>;
}

function formatDisplayName(modelId: string): string {
  const cleaned = modelId.replace(/_/g, "-").trim();
  if (!cleaned) {
    return "Gemini";
  }

  const words = cleaned
    .replace(/^gemini-/i, "")
    .split("-")
    .filter(Boolean)
    .map((part) => {
      if (/^[0-9]+(?:\.[0-9]+)*$/.test(part)) return part;
      return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
    });

  return words.length > 0 ? `Gemini ${words.join(" ")}` : "Gemini";
}

type GeminiCliQualityTierKey = "pro" | "flash" | "flashLite";

type GeminiCliQualityTierDefinition = {
  key: GeminiCliQualityTierKey;
  displayName: string;
  order: number;
};

const GEMINI_CLI_QUALITY_TIERS = [
  { key: "pro", displayName: "Gemini Pro", order: 0 },
  { key: "flash", displayName: "Gemini Flash", order: 1 },
  { key: "flashLite", displayName: "Gemini Flash Lite", order: 2 },
] as const satisfies readonly GeminiCliQualityTierDefinition[];

function getGeminiCliQualityTier(modelId: string): GeminiCliQualityTierDefinition | undefined {
  const normalized = modelId.toLowerCase().replace(/_/g, "-");
  const tokens = normalized.split(/[^a-z0-9]+/).filter(Boolean);

  if (normalized.includes("flash-lite") || (tokens.includes("flash") && tokens.includes("lite"))) {
    return GEMINI_CLI_QUALITY_TIERS[2];
  }
  if (tokens.includes("pro")) {
    return GEMINI_CLI_QUALITY_TIERS[0];
  }
  if (tokens.includes("flash")) {
    return GEMINI_CLI_QUALITY_TIERS[1];
  }
  return undefined;
}

function aggregateGeminiCliQualityTiers(
  buckets: GeminiCliStatusBucket[],
): GeminiCliStatusBucket[] {
  const groupedBuckets = new Map<GeminiCliQualityTierKey, GeminiCliStatusBucket>();
  const unknownBuckets: GeminiCliStatusBucket[] = [];

  for (const bucket of buckets) {
    const tier = getGeminiCliQualityTier(bucket.modelId);
    if (!tier) {
      unknownBuckets.push(bucket);
      continue;
    }

    const candidate = { ...bucket, displayName: tier.displayName };
    const existing = groupedBuckets.get(tier.key);
    if (!existing || candidate.percentRemaining < existing.percentRemaining) {
      groupedBuckets.set(tier.key, candidate);
    }
  }

  return [
    ...GEMINI_CLI_QUALITY_TIERS.flatMap((tier) => {
      const bucket = groupedBuckets.get(tier.key);
      return bucket ? [bucket] : [];
    }),
    ...unknownBuckets,
  ];
}

function mapStatusBuckets(
  buckets: RetrieveUserStatusBucket[] | undefined,
  account: GeminiCliAccount,
): GeminiCliStatusBucket[] {
  if (!buckets) {
    return [];
  }

  const normalizedBuckets = buckets
    .filter((bucket) => normalizeString(bucket.modelId))
    .map((bucket) => {
      const modelId = normalizeString(bucket.modelId)!;
      const remainingFraction = bucket.remainingFraction;
      const percentRemaining =
        typeof remainingFraction === "number" && Number.isFinite(remainingFraction)
          ? Math.round(remainingFraction * 100)
          : 0;
      return {
        modelId,
        displayName: formatDisplayName(modelId),
        percentRemaining,
        ...(normalizeString(bucket.resetTime) ? { resetTimeIso: bucket.resetTime!.trim() } : {}),
        ...(normalizeString(bucket.remainingAmount)
          ? { remainingAmount: bucket.remainingAmount!.trim() }
          : {}),
        ...(normalizeString(bucket.tokenType) ? { tokenType: bucket.tokenType!.trim() } : {}),
        ...(account.email ? { accountEmail: account.email } : {}),
        sourceKey: account.sourceKey,
      };
    });

  return aggregateGeminiCliQualityTiers(normalizedBuckets);
}

async function fetchAccountStatus(params: {
  account: GeminiCliAccount;
  credentials: GeminiCliConfiguredCredentials;
  timeoutMs?: number;
}): Promise<{
  success: boolean;
  buckets?: GeminiCliStatusBucket[];
  error?: string;
  accountEmail?: string;
}> {
  const accountEmail = params.account.email || params.account.sourceKey;

  try {
    const tokenResult = await refreshGeminiCliAccessTokenWithCache({
      account: params.account,
      credentials: params.credentials,
      timeoutMs: params.timeoutMs,
    });
    if ("error" in tokenResult) {
      return { success: false, error: tokenResult.error, accountEmail };
    }

    let status: RetrieveUserStatusResponse;
    try {
      status = await retrieveGeminiCliStatus(
        tokenResult.accessToken,
        params.account.projectId,
        params.timeoutMs,
      );
    } catch (err) {
      if (err instanceof Error && err.message.includes("auth error")) {
        const retryToken = await refreshGeminiCliAccessTokenWithCache({
          account: params.account,
          credentials: params.credentials,
          force: true,
          timeoutMs: params.timeoutMs,
        });
        if ("error" in retryToken) {
          return { success: false, error: retryToken.error, accountEmail };
        }
        try {
          status = await retrieveGeminiCliStatus(
            retryToken.accessToken,
            params.account.projectId,
            params.timeoutMs,
          );
        } catch (retryErr) {
          // A fresh token that is still forbidden means Google refuses this account tier.
          if (retryErr instanceof Error && retryErr.message.endsWith("auth error: 403")) {
            return { success: false, error: GEMINI_CLI_UNSUPPORTED_TIER_ERROR, accountEmail };
          }
          throw retryErr;
        }
      } else {
        throw err;
      }
    }

    return {
      success: true,
      buckets: mapStatusBuckets(status.buckets, params.account),
      accountEmail,
    };
  } catch (err) {
    if (err instanceof Error && err.message.includes("timeout")) {
      return { success: false, error: "API timeout", accountEmail };
    }
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
      accountEmail,
    };
  }
}

export async function queryGeminiCliStatus(
  client?: ConfigClient,
  options: { requestTimeoutMs?: number } = {},
): Promise<GeminiCliResult> {
  const [auth, configuredProjectId] = await Promise.all([
    readGeminiCliAuth(),
    resolveGeminiCliConfiguredProjectId(client),
  ]);
  const accounts = resolveGeminiCliAccounts(auth, configuredProjectId);
  if (accounts.length === 0) {
    return null;
  }

  const credentials = await resolveGeminiCliClientCredentials();
  if (credentials.state !== "configured") {
    return {
      success: false,
      error: getCompanionStatusError(credentials.state),
    };
  }

  const results = await mapWithConcurrency({
    items: accounts,
    concurrency: GEMINI_ACCOUNTS_CONCURRENCY,
    fn: async (account) =>
      fetchAccountStatus({ account, credentials, timeoutMs: options.requestTimeoutMs }),
  });

  const allBuckets: GeminiCliStatusBucket[] = [];
  const errors: GoogleAccountError[] = [];

  for (const result of results) {
    if (result.success && result.buckets && result.buckets.length > 0) {
      allBuckets.push(...result.buckets);
    } else if (!result.success && result.error && result.accountEmail) {
      errors.push({ email: result.accountEmail, error: result.error });
    }
  }

  if (allBuckets.length === 0 && errors.length === 0) {
    return {
      success: false,
      error: "No Gemini CLI status data available",
    };
  }

  return {
    success: true,
    buckets: allBuckets,
    errors: errors.length > 0 ? errors : undefined,
  };
}

export function clearGeminiCliRuntimeCacheForTests(): void {
  clearGeminiCliCompanionResolutionCacheForTests();
}
