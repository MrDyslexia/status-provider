/**
 * Provider → OpenCode V2 setup mapping used by `status-provider init`: which V2
 * integration a provider reads (ids match the V2 readers: anthropic, openai,
 * v2-copilot-status-auth, v2-google-status-auth, v2-api-key-source callers), how to
 * connect it, and which companion plugin it needs.
 */
import type { CanonicalStatusProviderId } from "./provider-metadata.js";

export interface ProviderCompanionPlugin {
  /** Package passed to `opencode plugin add`. */
  install: string;
  /** Plugin specs/sources that count as installed (substring match, lower case). */
  matches: readonly string[];
}

export interface ProviderIntegration {
  providerId: CanonicalStatusProviderId;
  /** V2 integration ids in lookup order; the first one is the `opencode auth login` target. */
  integrationIDs?: readonly string[];
  /** Antigravity status reads `antigravity-accounts.json`, not the V2 connection. */
  requiresAntigravityAccounts?: boolean;
  /** Which login method to pick in `opencode auth login` (never a credential). */
  loginHint?: string;
  companion?: ProviderCompanionPlugin;
  /** Why `opencode auth login` does not apply (no integration id). */
  notApplicableReason?: string;
}

const API_KEY_HINT = "enter your API key";

export const GEMINI_CLI_COMPANION: ProviderCompanionPlugin = {
  install: "opencode-gemini-auth",
  matches: ["opencode-gemini-auth"],
};
export const ANTIGRAVITY_COMPANION: ProviderCompanionPlugin = {
  install: "opencode-antigravity-auth",
  matches: ["opencode-antigravity-auth"],
};
export const QWEN_COMPANION: ProviderCompanionPlugin = {
  install: "opencode-qwencode-auth",
  matches: ["opencode-qwencode-auth"],
};
/** Same canonical package as cursor-detection.ts `CURSOR_CANONICAL_PLUGIN_PACKAGE`. */
export const CURSOR_COMPANION: ProviderCompanionPlugin = {
  install: "@playwo/opencode-cursor-oauth",
  matches: [
    "@playwo/opencode-cursor-oauth",
    "opencode-cursor-oauth",
    "opencode-cursor",
    "open-cursor",
    "@rama_nigg/open-cursor",
  ],
};

export const PROVIDER_INTEGRATIONS: readonly ProviderIntegration[] = [
  { providerId: "anthropic", integrationIDs: ["anthropic"], loginHint: 'choose "Claude Pro/Max (browser)"' },
  {
    providerId: "openai",
    integrationIDs: ["openai"],
    loginHint:
      'choose a Codex login ("Codex browser (legacy)" or "Codex device code (legacy)"); "Sign in with ChatGPT" shows no usage',
  },
  {
    providerId: "copilot",
    integrationIDs: ["github-copilot"],
    loginHint: 'choose "Login with GitHub Copilot", then GitHub.com',
  },
  {
    providerId: "google-gemini-cli",
    integrationIDs: ["google"],
    loginHint: "choose the Gemini CLI method from opencode-gemini-auth",
    companion: GEMINI_CLI_COMPANION,
  },
  {
    providerId: "google-antigravity",
    integrationIDs: ["google"],
    requiresAntigravityAccounts: true,
    loginHint: "choose the Antigravity method from opencode-antigravity-auth",
    companion: ANTIGRAVITY_COMPANION,
  },
  { providerId: "zai", integrationIDs: ["zai-coding-plan"], loginHint: API_KEY_HINT },
  { providerId: "zhipu", integrationIDs: ["zhipuai-coding-plan", "zhipu-coding-plan"], loginHint: API_KEY_HINT },
  { providerId: "nanogpt", integrationIDs: ["nano-gpt", "nanogpt"], loginHint: API_KEY_HINT },
  { providerId: "minimax-coding-plan", integrationIDs: ["minimax-coding-plan"], loginHint: API_KEY_HINT },
  {
    providerId: "minimax-china-coding-plan",
    integrationIDs: ["minimax-cn-coding-plan", "minimax-china-coding-plan"],
    loginHint: API_KEY_HINT,
  },
  {
    providerId: "kimi-for-coding",
    integrationIDs: ["kimi-for-coding", "kimi-code", "kimi"],
    loginHint: API_KEY_HINT,
  },
  { providerId: "synthetic", integrationIDs: ["synthetic"], loginHint: API_KEY_HINT },
  { providerId: "chutes", integrationIDs: ["chutes"], loginHint: API_KEY_HINT },
  {
    providerId: "alibaba-coding-plan",
    integrationIDs: ["alibaba-coding-plan", "alibaba"],
    loginHint: API_KEY_HINT,
  },
  { providerId: "cursor", companion: CURSOR_COMPANION, notApplicableReason: "companion plugin" },
  { providerId: "qwen-code", companion: QWEN_COMPANION, notApplicableReason: "companion plugin" },
  { providerId: "crof", notApplicableReason: "environment variable or config" },
  { providerId: "opencode-go", notApplicableReason: "environment variable or config file" },
];

export function getProviderIntegration(providerId: string): ProviderIntegration | undefined {
  return PROVIDER_INTEGRATIONS.find((entry) => entry.providerId === providerId);
}
