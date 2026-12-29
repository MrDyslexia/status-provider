import { readAuthFile } from "./opencode-auth.js";
import {
  createProviderApiKeyResolver,
  getGlobalOpencodeConfigCandidatePaths,
} from "./api-key-resolver.js";
import { V2_CONNECTION_KEY_SOURCE } from "./v2-api-key-source.js";

export interface SyntheticApiKeyResult {
  key: string;
  source: SyntheticKeySource;
}

const ALLOWED_SYNTHETIC_ENV_VARS = ["SYNTHETIC_API_KEY"] as const;
const SYNTHETIC_PROVIDER_KEYS = ["synthetic"] as const;

export type SyntheticKeySource =
  | "env:SYNTHETIC_API_KEY"
  | "opencode.json"
  | "opencode.jsonc"
  | "auth.json"
  | typeof V2_CONNECTION_KEY_SOURCE;

export { getGlobalOpencodeConfigCandidatePaths as getOpencodeConfigCandidatePaths } from "./api-key-resolver.js";

const syntheticApiKeyResolver = createProviderApiKeyResolver<SyntheticKeySource>({
  envVars: [{ name: "SYNTHETIC_API_KEY", source: "env:SYNTHETIC_API_KEY" }],
  providerKeys: SYNTHETIC_PROVIDER_KEYS,
  allowedEnvVars: ALLOWED_SYNTHETIC_ENV_VARS,
  configJsonSource: "opencode.json",
  configJsoncSource: "opencode.jsonc",
  getConfigCandidates: getGlobalOpencodeConfigCandidatePaths,
  // OpenCode V2 connection first (models.dev id, then the V1 auth-file key OpenCode migrates).
  v2: { integrationIDs: ["synthetic"], source: V2_CONNECTION_KEY_SOURCE },
  auth: {
    readAuth: readAuthFile,
    authSource: "auth.json",
  },
});

export async function resolveSyntheticApiKey(): Promise<SyntheticApiKeyResult | null> {
  return syntheticApiKeyResolver.resolve();
}

export async function hasSyntheticApiKey(): Promise<boolean> {
  return syntheticApiKeyResolver.has();
}

export async function getSyntheticKeyDiagnostics(): Promise<{
  configured: boolean;
  source: SyntheticKeySource | null;
  checkedPaths: string[];
}> {
  return syntheticApiKeyResolver.diagnostics();
}
