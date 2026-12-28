/**
 * OpenAI (ChatGPT) status fetcher
 *
 * Uses an installed status source (the V2 host's openai connection) when it reports one,
 * else OpenCode's auth.json native OpenCode OAuth entries, and queries:
 * https://chatgpt.com/backend-api/wham/usage
 */

import type { AuthData, OpenAIOAuthData, StatusError } from "./types.js";
import { sanitizeDisplaySnippet, sanitizeDisplayText } from "./display-sanitize.js";
import { fetchWithTimeout } from "./http.js";
import { invalidateAuthFileCache, readAuthFileCached } from "./opencode-auth.js";
import { clampPercent } from "./format-utils.js";

interface RateLimitWindow {
  used_percent: number;
  limit_window_seconds: number;
  reset_after_seconds: number;
  reset_at?: number;
}

interface OpenAIUsageResponse {
  plan_type: string;
  rate_limit: {
    limit_reached: boolean;
    primary_window: unknown;
    secondary_window: unknown;
  } | null;
  code_review_rate_limit?: {
    primary_window: RateLimitWindow | null;
  } | null;
  credits?: {
    has_credits: boolean;
    unlimited: boolean;
    balance: string | null;
  } | null;
}

interface JwtPayload {
  "https://api.openai.com/profile"?: {
    email?: string;
  };
  "https://api.openai.com/auth"?: {
    chatgpt_account_id?: string;
  };
}

function base64UrlDecode(input: string): string {
  const base64 = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (base64.length % 4)) % 4;
  const padded = base64 + "=".repeat(padLen);
  return Buffer.from(padded, "base64").toString("utf8");
}

function parseJwt(token: string): JwtPayload | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    return JSON.parse(base64UrlDecode(parts[1])) as JwtPayload;
  } catch {
    return null;
  }
}

function getEmailFromJwt(token: string): string | null {
  return parseJwt(token)?.["https://api.openai.com/profile"]?.email ?? null;
}

function getAccountIdFromJwt(token: string): string | null {
  return parseJwt(token)?.["https://api.openai.com/auth"]?.chatgpt_account_id ?? null;
}

function remainingPercent(window: RateLimitWindow): number {
  return clampPercent(100 - window.used_percent);
}

type OpenAIWindowKind = "hourly" | "weekly" | "monthly";

type OpenAIWindowValue = {
  percentRemaining: number;
  resetTimeIso?: string;
};

function classifyWindowDuration(seconds: number): OpenAIWindowKind | null {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds <= 24 * 60 * 60) return "hourly";
  if (seconds >= 2 * 24 * 60 * 60 && seconds <= 14 * 24 * 60 * 60) return "weekly";
  if (seconds >= 21 * 24 * 60 * 60 && seconds <= 35 * 24 * 60 * 60) return "monthly";
  return null;
}

function parseRateLimitWindow(
  value: unknown,
): { kind: OpenAIWindowKind; value: OpenAIWindowValue } | null {
  if (!value || typeof value !== "object") return null;
  const window = value as Partial<RateLimitWindow>;
  if (
    typeof window.used_percent !== "number" ||
    !Number.isFinite(window.used_percent) ||
    typeof window.limit_window_seconds !== "number"
  ) {
    return null;
  }
  const kind = classifyWindowDuration(window.limit_window_seconds);
  if (!kind) return null;

  return {
    kind,
    value: {
      percentRemaining: remainingPercent(window as RateLimitWindow),
      resetTimeIso:
        resetIsoFromResetAt(window.reset_at) ??
        resetIsoFromNowSeconds(window.reset_after_seconds ?? 0),
    },
  };
}

function resetIsoFromNowSeconds(seconds: number): string | undefined {
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  return new Date(Date.now() + Math.round(seconds * 1000)).toISOString();
}

function resetIsoFromResetAt(resetAt?: number): string | undefined {
  if (!Number.isFinite(resetAt) || !resetAt) return undefined;
  const ms = Math.round(resetAt * 1000);
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return new Date(ms).toISOString();
}

function derivePlanLabel(planType: string | undefined): string {
  const raw = (planType ?? "").toLowerCase();
  if (raw.includes("pro")) return "OpenAI (Pro)";
  if (raw.includes("plus")) return "OpenAI (Plus)";
  if (planType) return `OpenAI (${planType})`;
  return "OpenAI";
}

const OPENAI_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
export const DEFAULT_OPENAI_AUTH_CACHE_MAX_AGE_MS = 5_000;
export const OPENAI_AUTH_SOURCE_KEYS = ["openai", "codex", "chatgpt", "opencode"] as const;

export type OpenAIAuthSourceKey = (typeof OPENAI_AUTH_SOURCE_KEYS)[number];

export type OpenAIResult =
  | {
      success: true;
      label: string;
      email?: string;
      windows: {
        hourly?: OpenAIWindowValue;
        weekly?: OpenAIWindowValue;
        monthly?: OpenAIWindowValue;
        codeReview?: OpenAIWindowValue;
      };
      credits?: {
        hasCredits: boolean;
        unlimited: boolean;
        balance: string | null;
      };
    }
  | StatusError
  | null;

export type ResolvedOpenAIOAuth =
  | { state: "none" }
  | {
      state: "configured";
      sourceKey: OpenAIAuthSourceKey;
      accessToken: string;
      refreshToken?: string;
      expiresAt?: number;
      email?: string;
      accountId?: string;
    };

function getOpenAIOAuthEntry(
  auth: AuthData | null | undefined,
): { sourceKey: OpenAIAuthSourceKey; entry: OpenAIOAuthData; accessToken: string } | null {
  for (const sourceKey of OPENAI_AUTH_SOURCE_KEYS) {
    const entry = auth?.[sourceKey];
    if (!entry || entry.type !== "oauth") {
      continue;
    }

    const accessToken = typeof entry.access === "string" ? entry.access.trim() : "";
    if (accessToken) {
      return { sourceKey, entry, accessToken };
    }
  }

  return null;
}

export function resolveOpenAIOAuth(auth: AuthData | null | undefined): ResolvedOpenAIOAuth {
  const resolved = getOpenAIOAuthEntry(auth);
  if (!resolved) {
    return { state: "none" };
  }

  const email = getEmailFromJwt(resolved.accessToken) ?? undefined;
  const accountId =
    getAccountIdFromJwt(resolved.accessToken) ?? resolved.entry.accountId ?? undefined;

  return {
    state: "configured",
    sourceKey: resolved.sourceKey,
    accessToken: resolved.accessToken,
    refreshToken:
      typeof resolved.entry.refresh === "string" && resolved.entry.refresh.trim()
        ? resolved.entry.refresh
        : undefined,
    expiresAt: typeof resolved.entry.expires === "number" ? resolved.entry.expires : undefined,
    email,
    accountId,
  };
}

export function hasOpenAIOAuth(auth: AuthData | null | undefined): boolean {
  return resolveOpenAIOAuth(auth).state === "configured";
}

/**
 * Auth override from another store (for example the V2 host connection): a usable ChatGPT
 * OAuth entry, an expired one, a ChatGPT login method usage status cannot use, or an explicit
 * "not configured".
 */
export type OpenAIAuthOverride =
  | { state: "account"; entry: OpenAIOAuthData }
  | { state: "expired" }
  | { state: "unsupported-method"; methodID: string }
  | { state: "not-configured" };

/**
 * Optional credential source consulted before the V1 auth file. `readAuth` returning
 * `undefined` (or throwing) falls back to the auth file unchanged. Sources never refresh or
 * persist host credentials.
 */
export type OpenAIStatusSource = {
  readAuth(): Promise<OpenAIAuthOverride | undefined>;
};

let statusSource: OpenAIStatusSource | undefined;

/** Install (or clear) the source. The returned restore only clears it while still installed. */
export function setOpenAIStatusSource(source: OpenAIStatusSource | undefined): () => void {
  statusSource = source;
  return () => {
    if (statusSource === source) statusSource = undefined;
  };
}

type OpenAIAuthRead =
  | { kind: "auth"; auth: AuthData | null }
  | { kind: "expired" }
  | { kind: "unsupported-method"; methodID: string };

async function readOpenAIAuth(params: { maxAgeMs: number; bypassCache?: boolean }): Promise<OpenAIAuthRead> {
  let override: OpenAIAuthOverride | undefined;
  try {
    override = await statusSource?.readAuth();
  } catch {
    override = undefined;
  }
  if (override?.state === "not-configured") return { kind: "auth", auth: null };
  if (override?.state === "account") return { kind: "auth", auth: { openai: override.entry } };
  if (override?.state === "expired") return { kind: "expired" };
  if (override?.state === "unsupported-method") {
    return { kind: "unsupported-method", methodID: override.methodID };
  }
  if (params.bypassCache) invalidateAuthFileCache();
  return { kind: "auth", auth: await readAuthFileCached({ maxAgeMs: params.maxAgeMs }) };
}

export async function hasOpenAIOAuthCached(params?: { maxAgeMs?: number }): Promise<boolean> {
  const read = await readOpenAIAuth({
    maxAgeMs: Math.max(0, params?.maxAgeMs ?? DEFAULT_OPENAI_AUTH_CACHE_MAX_AGE_MS),
  });
  // Expired or unsupported host logins are still shown, so the status line explains them.
  return read.kind !== "auth" || hasOpenAIOAuth(read.auth);
}

type ConfiguredOpenAIOAuth = Extract<ResolvedOpenAIOAuth, { state: "configured" }>;

type OpenAIUsageFetchOutcome =
  | { kind: "success"; result: Extract<OpenAIResult, { success: true }> }
  | { kind: "no-data" }
  | { kind: "auth-error"; status: number; text: string }
  | { kind: "http-error"; status: number; text: string }
  | { kind: "network-error"; message: string };

async function fetchOpenAIUsage(
  resolvedAuth: ConfiguredOpenAIOAuth,
  requestTimeoutMs?: number,
): Promise<OpenAIUsageFetchOutcome> {
  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${resolvedAuth.accessToken}`,
      "User-Agent": "OpenCode-Status-Toast/1.0",
    };

    const accountId = resolvedAuth.accountId;
    if (accountId) {
      headers["ChatGPT-Account-Id"] = accountId;
    }

    const resp = await fetchWithTimeout(OPENAI_USAGE_URL, { headers }, requestTimeoutMs);
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      if (resp.status === 401 || resp.status === 403) {
        return { kind: "auth-error", status: resp.status, text };
      }
      return { kind: "http-error", status: resp.status, text };
    }

    const data = (await resp.json()) as OpenAIUsageResponse;
    const primary = parseRateLimitWindow(data.rate_limit?.primary_window);
    const secondary = parseRateLimitWindow(data.rate_limit?.secondary_window);
    const codeReview = data.code_review_rate_limit?.primary_window ?? null;
    const credits = data.credits ?? null;

    const codeReviewRemain = codeReview ? remainingPercent(codeReview) : undefined;
    const codeReviewResetIso = codeReview
      ? (resetIsoFromResetAt(codeReview.reset_at) ??
        resetIsoFromNowSeconds(codeReview.reset_after_seconds))
      : undefined;

    const windows: Extract<OpenAIResult, { success: true }>["windows"] = {};
    for (const parsed of [primary, secondary]) {
      if (parsed && !windows[parsed.kind]) windows[parsed.kind] = parsed.value;
    }
    if (Object.keys(windows).length === 0 && codeReviewRemain === undefined) {
      return { kind: "no-data" };
    }
    if (codeReviewRemain !== undefined) {
      windows.codeReview = {
        percentRemaining: clampPercent(codeReviewRemain),
        resetTimeIso: codeReviewResetIso,
      };
    }

    return {
      kind: "success",
      result: {
        success: true,
        label: derivePlanLabel(data.plan_type),
        email: resolvedAuth.email,
        windows,
        credits: credits
          ? {
              hasCredits: Boolean(credits.has_credits),
              unlimited: Boolean(credits.unlimited),
              balance: credits.balance ?? null,
            }
          : undefined,
      },
    };
  } catch (err) {
    return {
      kind: "network-error",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Re-read auth.json once, bypassing the short-lived cache, to pick up a
 * token that may have already been rotated on disk by OpenCode itself (or
 * another process) without us seeing it yet. status-fork does not own the
 * OpenAI/ChatGPT OAuth refresh flow — unlike Anthropic, there is no
 * refresh_token exchange implemented here — so an opportunistic re-read is
 * the safe way to recover instead of reporting a hard failure for a token
 * that may already be fresh on disk.
 */
async function reReadOpenAIOAuth(): Promise<ConfiguredOpenAIOAuth | null> {
  const fresh = await readOpenAIAuth({ maxAgeMs: 0, bypassCache: true });
  if (fresh.kind !== "auth") return null;
  const freshResolved = resolveOpenAIOAuth(fresh.auth);
  if (
    freshResolved.state === "configured" &&
    (!freshResolved.expiresAt || freshResolved.expiresAt >= Date.now())
  ) {
    return freshResolved;
  }
  return null;
}

export async function queryOpenAIStatus(
  options: { requestTimeoutMs?: number } = {},
): Promise<OpenAIResult> {
  const read = await readOpenAIAuth({ maxAgeMs: DEFAULT_OPENAI_AUTH_CACHE_MAX_AGE_MS });
  if (read.kind === "expired") {
    // Host-owned credential: the host refreshes it on its next use; nothing to re-read here.
    return { success: false, error: "Token expired", retryable: true };
  }
  if (read.kind === "unsupported-method") {
    return {
      success: false,
      error: `Unsupported OpenAI login method "${sanitizeDisplayText(read.methodID)}"; usage status needs a Codex login`,
    };
  }
  let resolvedAuth = resolveOpenAIOAuth(read.auth);
  if (resolvedAuth.state !== "configured") return null;

  if (resolvedAuth.expiresAt && resolvedAuth.expiresAt < Date.now()) {
    const fresh = await reReadOpenAIOAuth();
    if (!fresh) {
      // Locally expired and nothing fresher on disk yet — this is expected
      // to self-heal once OpenCode's own ChatGPT login rotates the token,
      // so mark it retryable instead of a hard failure.
      return { success: false, error: "Token expired", retryable: true };
    }
    resolvedAuth = fresh;
  }

  const outcome = await fetchOpenAIUsage(resolvedAuth, options.requestTimeoutMs);

  if (outcome.kind === "success") {
    return outcome.result;
  }

  if (outcome.kind === "no-data") {
    return { success: false, error: "No status data" };
  }

  if (outcome.kind === "network-error") {
    return { success: false, error: sanitizeDisplayText(outcome.message) };
  }

  if (outcome.kind === "auth-error") {
    // Mirrors the Anthropic provider's opportunistic-retry pattern: a
    // locally valid-looking token can still be rejected remotely. Re-check
    // auth.json once for a rotated token before giving up.
    const fresh = await reReadOpenAIOAuth();
    if (fresh && fresh.accessToken !== resolvedAuth.accessToken) {
      const retryOutcome = await fetchOpenAIUsage(fresh, options.requestTimeoutMs);
      if (retryOutcome.kind === "success") {
        return retryOutcome.result;
      }
    }

    return {
      success: false,
      error: `OpenAI API error ${outcome.status}: ${sanitizeDisplaySnippet(outcome.text, 120)}`,
      retryable: true,
    };
  }

  // Generic (non-auth) HTTP error — not treated as a self-healing auth state.
  return {
    success: false,
    error: `OpenAI API error ${outcome.status}: ${sanitizeDisplaySnippet(outcome.text, 120)}`,
  };
}
