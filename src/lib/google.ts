/**
 * Google Antigravity status fetcher
 *
 * Uses OpenCode's antigravity-accounts.json at ~/.config/opencode/antigravity-accounts.json.
 * Requires the user to have opencode-antigravity-auth installed and logged in.
 */

import { readFile } from "fs/promises";
import { join } from "path";
import { existsSync } from "fs";

import { getOpencodeRuntimeDirCandidates } from "./opencode-runtime-paths.js";
import {
  inspectAntigravityCompanionPresence,
  resolveAntigravityClientCredentials,
  type GoogleAntigravityConfiguredCredentials,
} from "./google-antigravity-companion.js";

// NOTE: Google Antigravity auth differs intentionally from Qwen:
// - Qwen reads OpenCode auth.json key "qwen-code" first, then falls back to
//   legacy key "opencode-qwencode-auth", and uses local status state.
// - Google refresh flow requires upstream OAuth client credentials from
//   opencode-antigravity-auth to match that plugin's runtime behavior.

import type {
  AntigravityAccount,
  AntigravityAccountsFile,
  GoogleStatusResponse,
  GoogleStatusResult,
  GoogleModelStatus,
  GoogleModelId,
  GoogleAccountError,
  GoogleResult,
} from "./types.js";
import { GOOGLE_MODEL_KEYS } from "./types.js";
import { fetchWithTimeout } from "./http.js";
import {
  getCachedAccessToken,
  makeAccountCacheKey,
  setCachedAccessToken,
} from "./google-token-cache.js";

// =============================================================================
// Constants
// =============================================================================

// Same host and Hub User-Agent as opencode-antigravity-auth 2.1.2 quota.js/constants.js
// (ANTIGRAVITY_ENDPOINT_DAILY, getAntigravityUserAgent() at ANTIGRAVITY_VERSION_FALLBACK).
const GOOGLE_STATUS_API_URL =
  "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels";
const USER_AGENT =
  "antigravity/hub/2.24.0 (aidev_client; os_type=darwin; arch=arm64; cl=1000335682)";

const GOOGLE_TOKEN_REFRESH_URL = "https://oauth2.googleapis.com/token";

// Network timeouts tuned for reliability.
const GOOGLE_TOKEN_TIMEOUT_MS = 8000;
const GOOGLE_STATUS_TIMEOUT_MS = 6000;

// Multi-account fetching concurrency (reliability > speed).
const GOOGLE_ACCOUNTS_CONCURRENCY = 3;

function getCompanionStatusError(state: "missing" | "invalid"): string {
  return state === "missing"
    ? "Google Antigravity requires the opencode-antigravity-auth plugin"
    : "Installed opencode-antigravity-auth package is incompatible";
}

// =============================================================================
// Helpers
// =============================================================================

export interface GoogleAntigravityAuthPresence {
  state: "missing" | "present" | "invalid";
  selectedPath?: string;
  presentPaths: string[];
  candidatePaths: string[];
  accountCount: number;
  validAccountCount: number;
  error?: string;
}

type AntigravityAccountsReadResult =
  | {
      state: "present";
      path: string;
      file: AntigravityAccountsFile;
      validAccounts: AntigravityAccount[];
    }
  | {
      state: "invalid";
      path: string;
      error: string;
    };

export function getAntigravityAccountsCandidatePaths(): string[] {
  // Prefer OpenCode runtime dirs (xdg-basedir semantics), but include both
  // config and data as candidates for compatibility with older variants.
  const { configDirs, dataDirs } = getOpencodeRuntimeDirCandidates();
  // opencode-antigravity-auth 2.1.2 stores accounts in OPENCODE_CONFIG_DIR when it is set.
  const explicitConfigDir = process.env.OPENCODE_CONFIG_DIR?.trim();

  const candidates = [
    ...(explicitConfigDir ? [join(explicitConfigDir, "antigravity-accounts.json")] : []),
    ...configDirs.map((d) => join(d, "antigravity-accounts.json")),
    ...dataDirs.map((d) => join(d, "antigravity-accounts.json")),
  ];

  // Unique + stable order.
  return Array.from(new Set(candidates));
}

export function pickAntigravityAccountsPath(): string {
  for (const p of getAntigravityAccountsCandidatePaths()) {
    if (existsSync(p)) return p;
  }
  // Default to the first candidate for error/debug messaging.
  return getAntigravityAccountsCandidatePaths()[0]!;
}

async function readAntigravityAccountsFile(path: string): Promise<AntigravityAccountsReadResult> {
  try {
    const content = await readFile(path, "utf-8");
    const file = JSON.parse(content) as AntigravityAccountsFile;

    if (!Array.isArray(file.accounts)) {
      return {
        state: "invalid",
        path,
        error: "accounts file is missing an accounts array",
      };
    }

    // Disabled accounts (v4 `enabled: false`) are skipped like the upstream account pool does.
    const validAccounts = file.accounts.filter(
      (account) =>
        account.enabled !== false &&
        typeof account.refreshToken === "string" &&
        account.refreshToken.trim().length > 0,
    );

    return {
      state: "present",
      path,
      file,
      validAccounts,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      state: "invalid",
      path,
      error: message,
    };
  }
}

/**
 * Read Antigravity accounts from storage
 */
export async function readAntigravityAccounts(): Promise<AntigravityAccount[] | null> {
  for (const path of getAntigravityAccountsCandidatePaths()) {
    if (!existsSync(path)) {
      continue;
    }

    const result = await readAntigravityAccountsFile(path);
    if (result.state === "invalid") {
      continue;
    }

    if (result.file.accounts.length === 0) {
      continue;
    }

    return result.validAccounts.length > 0 ? result.validAccounts : null;
  }

  return null;
}

export async function inspectAntigravityAccountsPresence(): Promise<GoogleAntigravityAuthPresence> {
  const candidatePaths = getAntigravityAccountsCandidatePaths();
  const presentPaths = candidatePaths.filter((path) => existsSync(path));

  if (presentPaths.length === 0) {
    return {
      state: "missing",
      presentPaths,
      candidatePaths,
      accountCount: 0,
      validAccountCount: 0,
    };
  }

  let firstInvalid: { path: string; error: string } | null = null;

  for (const path of presentPaths) {
    const result = await readAntigravityAccountsFile(path);
    if (result.state === "invalid") {
      if (!firstInvalid) {
        firstInvalid = { path: result.path, error: result.error };
      }
      continue;
    }

    if (result.file.accounts.length === 0) {
      continue;
    }

    return {
      state: "present",
      selectedPath: result.path,
      presentPaths,
      candidatePaths,
      accountCount: result.file.accounts.length,
      validAccountCount: result.validAccounts.length,
    };
  }

  return {
    state: "invalid",
    selectedPath: firstInvalid?.path,
    presentPaths,
    candidatePaths,
    accountCount: 0,
    validAccountCount: 0,
    error: firstInvalid?.error,
  };
}

export async function hasAntigravityAccountsConfigured(): Promise<boolean> {
  const presence = await inspectAntigravityAccountsPresence();
  return presence.state === "present" && presence.validAccountCount > 0;
}

export async function hasAntigravityStatusRuntimeAvailable(): Promise<boolean> {
  const [authPresence, companionPresence] = await Promise.all([
    inspectAntigravityAccountsPresence(),
    inspectAntigravityCompanionPresence(),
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

/**
 * Refresh Google access token
 */
async function refreshAccessToken(
  params: {
    refreshToken: string;
    clientId: string;
    clientSecret: string;
    timeoutMs?: number;
  },
): Promise<{ accessToken: string; expiresIn: number } | { error: string }> {
  try {
    const body = new URLSearchParams({
      client_id: params.clientId,
      client_secret: params.clientSecret,
      refresh_token: params.refreshToken,
      grant_type: "refresh_token",
    });

    const response = await fetchWithTimeout(
      GOOGLE_TOKEN_REFRESH_URL,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      },
      params.timeoutMs ?? GOOGLE_TOKEN_TIMEOUT_MS,
    );

    if (!response.ok) {
      // Try to extract error code from response
      try {
        const errorData = (await response.json()) as {
          error?: string;
          error_description?: string;
        };
        if (errorData.error === "invalid_grant") {
          return { error: "Token revoked" };
        }
        return {
          error: errorData.error_description || `HTTP ${response.status}`,
        };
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

async function refreshAccessTokenWithCache(params: {
  refreshToken: string;
  projectId: string;
  email?: string;
  skewMs?: number;
  force?: boolean;
  timeoutMs?: number;
  credentials: GoogleAntigravityConfiguredCredentials;
}): Promise<{ accessToken: string } | { error: string }> {
  const skewMs = params.skewMs ?? 2 * 60_000;
  const key = makeAccountCacheKey({
    refreshToken: params.refreshToken,
    projectId: params.projectId,
    email: params.email,
  });

  if (!params.force) {
    const cached = await getCachedAccessToken({ key, skewMs });
    if (cached) return { accessToken: cached.accessToken };
  }

  const refreshed = await refreshAccessToken({
    refreshToken: params.refreshToken,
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
      projectId: params.projectId,
      email: params.email,
    },
  });

  return { accessToken: refreshed.accessToken };
}

export async function refreshGoogleTokensForAllAccounts(params?: {
  skewMs?: number;
  force?: boolean;
}): Promise<null | {
  total: number;
  successCount: number;
  failures: Array<{ email?: string; error: string }>;
}> {
  const accounts = await readAntigravityAccounts();
  if (!accounts || accounts.length === 0) return null;

  const valid = accounts.filter((a) => !!a.refreshToken);
  if (valid.length === 0) return null;

  const credentials = await resolveAntigravityClientCredentials();
  if (credentials.state !== "configured") {
    const error = getCompanionStatusError(credentials.state);
    return {
      total: valid.length,
      successCount: 0,
      failures: valid.map((account) => ({
        email: account.email,
        error,
      })),
    };
  }

  const results = await mapWithConcurrency({
    items: valid,
    concurrency: GOOGLE_ACCOUNTS_CONCURRENCY,
    fn: async (account) => {
      const email = account.email;
      const projectId = getProjectId(account);
      if (!projectId) return { ok: false as const, email, error: "No projectId" };

      const token = await refreshAccessTokenWithCache({
        refreshToken: account.refreshToken,
        projectId,
        email,
        skewMs: params?.skewMs,
        force: params?.force,
        credentials,
      });
      if ("error" in token) return { ok: false as const, email, error: token.error };
      return { ok: true as const, email };
    },
  });

  const failures = results.filter((r) => !r.ok).map((r) => ({ email: r.email, error: r.error }));
  const successCount = results.filter((r) => r.ok).length;

  return {
    total: valid.length,
    successCount,
    failures,
  };
}

/**
 * Fetch status from Google API
 */
async function fetchGoogleStatus(
  accessToken: string,
  projectId: string,
  timeoutMs: number = GOOGLE_STATUS_TIMEOUT_MS,
): Promise<GoogleStatusResponse> {
  const response = await fetchWithTimeout(
    GOOGLE_STATUS_API_URL,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
        "User-Agent": USER_AGENT,
      },
      body: JSON.stringify({ project: projectId }),
    },
    timeoutMs,
  );

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error(`Google API auth error: ${response.status}`);
    }
    throw new Error(`Google API error: ${response.status}`);
  }

  return response.json() as Promise<GoogleStatusResponse>;
}

/**
 * Extract model statuss from API response
 */
function extractModelStatuss(
  data: GoogleStatusResponse,
  modelIds: GoogleModelId[],
  accountEmail?: string,
): GoogleModelStatus[] {
  const statuss: GoogleModelStatus[] = [];

  for (const modelId of modelIds) {
    const modelConfig = GOOGLE_MODEL_KEYS[modelId];
    if (!modelConfig) continue;

    let modelInfo = data.models[modelConfig.key];

    // Try alternate keys (pipe-separated) if primary not found
    if (!modelInfo && modelConfig.altKey) {
      const altKeys = modelConfig.altKey.split("|");
      for (const altKey of altKeys) {
        modelInfo = data.models[altKey.trim()];
        if (modelInfo) break;
      }
    }

    if (modelInfo) {
      // The API field is `quotaInfo`; `statusInfo` is kept for compatibility with older fixtures.
      const info = modelInfo.quotaInfo ?? modelInfo.statusInfo;
      const remainingFraction = info?.remainingFraction ?? 0;
      statuss.push({
        modelId,
        displayName: modelConfig.display,
        percentRemaining: Math.round(remainingFraction * 100),
        resetTimeIso: info?.resetTime,
        accountEmail,
      });
    }
  }

  return statuss;
}

/**
 * Fetch status for a single account
 */
function getProjectId(account: AntigravityAccount): string | undefined {
  return account.projectId || account.projectID || account.managedProjectId;
}

// NOTE: This plugin treats Google Antigravity as truly multi-account.
// Each account gets its own access token derived from its refresh token.

async function fetchAccountStatusWithAntigravityRefresh(params: {
  account: AntigravityAccount;
  modelIds: GoogleModelId[];
  credentials: GoogleAntigravityConfiguredCredentials;
  timeoutMs?: number;
}): Promise<{
  success: boolean;
  models?: GoogleModelStatus[];
  error?: string;
  accountEmail?: string;
}> {
  const email = params.account.email || "Unknown";
  const projectId = getProjectId(params.account);

  if (!projectId) {
    return { success: false, error: "No projectId", accountEmail: email };
  }

  try {
    const tokenResult = await refreshAccessTokenWithCache({
      refreshToken: params.account.refreshToken,
      projectId,
      email,
      credentials: params.credentials,
      timeoutMs: params.timeoutMs,
    });

    if ("error" in tokenResult)
      return { success: false, error: tokenResult.error, accountEmail: email };

    let data: GoogleStatusResponse;
    try {
      data = await fetchGoogleStatus(tokenResult.accessToken, projectId, params.timeoutMs);
    } catch (err) {
      // One auth retry: refresh token then retry status call.
      if (err instanceof Error && err.message.includes("auth error")) {
        const retryToken = await refreshAccessToken({
          refreshToken: params.account.refreshToken,
          clientId: params.credentials.clientId,
          clientSecret: params.credentials.clientSecret,
          timeoutMs: params.timeoutMs,
        });
        if ("error" in retryToken) {
          return { success: false, error: retryToken.error, accountEmail: email };
        }
        await setCachedAccessToken({
          key: makeAccountCacheKey({ refreshToken: params.account.refreshToken, projectId, email }),
          entry: {
            accessToken: retryToken.accessToken,
            expiresAt: Date.now() + Math.max(1, retryToken.expiresIn) * 1000,
            projectId,
            email,
          },
        });
        data = await fetchGoogleStatus(retryToken.accessToken, projectId, params.timeoutMs);
      } else {
        throw err;
      }
    }
    const models = extractModelStatuss(data, params.modelIds, email);

    return { success: true, models, accountEmail: email };
  } catch (err) {
    if (err instanceof Error && err.message.includes("timeout")) {
      return { success: false, error: "API timeout", accountEmail: email };
    }
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
      accountEmail: email,
    };
  }
}

// =============================================================================
// Export
// =============================================================================

/**
 * Query Google Antigravity status for ALL accounts
 *
 * Reads accounts from ~/.config/opencode/antigravity-accounts.json.
 * Refreshes access tokens and fetches status for all accounts in parallel.
 *
 * @param modelIds - Model IDs to fetch status for
 * @returns Status result with all models and any errors, or null if not configured
 */
export async function queryGoogleStatus(
  modelIds: GoogleModelId[],
  options: { requestTimeoutMs?: number } = {},
): Promise<GoogleResult> {
  const accounts = await readAntigravityAccounts();
  if (!accounts || accounts.length === 0) {
    return null;
  }

  const credentials = await resolveAntigravityClientCredentials();
  if (credentials.state !== "configured") {
    return {
      success: false,
      error: getCompanionStatusError(credentials.state),
    };
  }

  // Query accounts with bounded concurrency (reliability > speed).
  const results = await mapWithConcurrency({
    items: accounts,
    concurrency: GOOGLE_ACCOUNTS_CONCURRENCY,
    fn: async (account) =>
      fetchAccountStatusWithAntigravityRefresh({
        account,
        modelIds,
        credentials,
        timeoutMs: options.requestTimeoutMs,
      }),
  });

  // Collect all successful models and errors
  const allModels: GoogleModelStatus[] = [];
  const errors: GoogleAccountError[] = [];

  for (const result of results) {
    if (result.success && result.models && result.models.length > 0) {
      allModels.push(...result.models);
    } else if (!result.success && result.error && result.accountEmail) {
      errors.push({ email: result.accountEmail, error: result.error });
    }
  }

  // Return combined result
  if (allModels.length === 0 && errors.length === 0) {
    return {
      success: false,
      error: "No status data available",
    };
  }

  return {
    success: true,
    models: allModels,
    errors: errors.length > 0 ? errors : undefined,
  } as GoogleStatusResult;
}

/**
 * Format Google status for toast display
 *
 * @param result - Google status result
 * @returns Formatted string like "G3Pro 100% * G3Flash 100% * Claude 0%" or null
 */
export function formatGoogleStatus(result: GoogleResult): string | null {
  if (!result) {
    return null;
  }

  if (!result.success) {
    return null;
  }

  if (result.models.length === 0) {
    return null;
  }

  return result.models.map((m) => `${m.displayName} ${m.percentRemaining}%`).join(" \u2022 ");
}
