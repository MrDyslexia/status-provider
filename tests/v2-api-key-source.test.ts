import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRuntimePathsMockModule, resetProcessEnv } from "./helpers/trusted-config-test-harness.js";

const authMocks = vi.hoisted(() => ({
  readAuthFile: vi.fn(),
  readAuthFileCached: vi.fn(),
}));

vi.mock("../src/lib/opencode-runtime-paths.js", () => createRuntimePathsMockModule());
// No trusted OpenCode config files: only env vars, the auth file and the V2 connection apply.
vi.mock("fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("fs")>()),
  existsSync: vi.fn(() => false),
}));
vi.mock("../src/lib/opencode-auth.js", () => ({
  readAuthFile: authMocks.readAuthFile,
  readAuthFileCached: authMocks.readAuthFileCached,
  getAuthPaths: () => ["/tmp/auth.json"],
}));

import { createV2ApiKeySource, setV2ApiKeySource } from "../src/lib/v2-api-key-source.js";
import { resolveZaiAuthCached } from "../src/lib/zai-auth.js";
import { resolveZhipuAuthCached } from "../src/lib/zhipu-auth.js";
import { resolveNanoGptApiKey } from "../src/lib/nanogpt-config.js";
import { resolveMiniMaxAuthCached, resolveMiniMaxChinaAuthCached } from "../src/lib/minimax-auth.js";
import { resolveKimiAuthCached } from "../src/lib/kimi-auth.js";
import { resolveSyntheticApiKey } from "../src/lib/synthetic-config.js";
import { resolveChutesApiKey } from "../src/lib/chutes-config.js";
import { resolveAlibabaCodingPlanAuthCached } from "../src/lib/alibaba-auth.js";

type Host = ReturnType<typeof hostContext>;

/** Fake V2 host: `connections` maps an integration id to the credential its active connection resolves to. */
function hostContext(connections: Record<string, unknown>) {
  return {
    integration: {
      connection: {
        active: vi.fn(async (integrationID: string) =>
          Object.prototype.hasOwnProperty.call(connections, integrationID) ? { id: `conn-${integrationID}` } : undefined),
        resolve: vi.fn(async (connection: { id: string }) => connections[connection.id.slice("conn-".length)]),
        status: vi.fn(),
      },
    },
  };
}

const ENV_VARS = [
  "ZAI_API_KEY", "ZAI_CODING_PLAN_API_KEY", "ZHIPU_API_KEY", "ZHIPU_CODING_PLAN_API_KEY",
  "NANOGPT_API_KEY", "NANO_GPT_API_KEY", "MINIMAX_CODING_PLAN_API_KEY", "MINIMAX_API_KEY",
  "MINIMAX_CHINA_CODING_PLAN_API_KEY", "KIMI_API_KEY", "KIMI_CODE_API_KEY", "SYNTHETIC_API_KEY",
  "CHUTES_API_KEY", "ALIBABA_CODING_PLAN_API_KEY", "ALIBABA_API_KEY",
];

type Resolved = { key?: string; extra?: Record<string, unknown>; source?: string } | undefined;

const providers: Array<{
  name: string;
  integrationID: string;
  envVar: string;
  read: () => Promise<Resolved>;
}> = [
  {
    name: "Z.ai", integrationID: "zai-coding-plan", envVar: "ZAI_API_KEY",
    read: async () => {
      const auth = await resolveZaiAuthCached({ maxAgeMs: 0 });
      return auth.state === "configured" ? { key: auth.apiKey } : undefined;
    },
  },
  {
    name: "Zhipu", integrationID: "zhipuai-coding-plan", envVar: "ZHIPU_API_KEY",
    read: async () => {
      const auth = await resolveZhipuAuthCached({ maxAgeMs: 0 });
      return auth.state === "configured" ? { key: auth.apiKey } : undefined;
    },
  },
  {
    name: "NanoGPT", integrationID: "nano-gpt", envVar: "NANOGPT_API_KEY",
    read: async () => {
      const result = await resolveNanoGptApiKey();
      return result ? { key: result.key, source: result.source } : undefined;
    },
  },
  {
    name: "MiniMax", integrationID: "minimax-coding-plan", envVar: "MINIMAX_CODING_PLAN_API_KEY",
    read: async () => {
      const auth = await resolveMiniMaxAuthCached({ maxAgeMs: 0 });
      return auth.state === "configured" ? { key: auth.apiKey, extra: { endpoint: auth.endpoint } } : undefined;
    },
  },
  {
    name: "MiniMax China", integrationID: "minimax-cn-coding-plan", envVar: "MINIMAX_CHINA_CODING_PLAN_API_KEY",
    read: async () => {
      const auth = await resolveMiniMaxChinaAuthCached({ maxAgeMs: 0 });
      return auth.state === "configured" ? { key: auth.apiKey, extra: { endpoint: auth.endpoint } } : undefined;
    },
  },
  {
    name: "Kimi for Coding", integrationID: "kimi-for-coding", envVar: "KIMI_API_KEY",
    read: async () => {
      const auth = await resolveKimiAuthCached({ maxAgeMs: 0 });
      return auth.state === "configured" ? { key: auth.apiKey } : undefined;
    },
  },
  {
    name: "Synthetic", integrationID: "synthetic", envVar: "SYNTHETIC_API_KEY",
    read: async () => {
      const result = await resolveSyntheticApiKey();
      return result ? { key: result.key, source: result.source } : undefined;
    },
  },
  {
    name: "Chutes", integrationID: "chutes", envVar: "CHUTES_API_KEY",
    read: async () => {
      const result = await resolveChutesApiKey();
      return result ? { key: result.key, source: result.source } : undefined;
    },
  },
  {
    name: "Alibaba Coding Plan", integrationID: "alibaba-coding-plan", envVar: "ALIBABA_CODING_PLAN_API_KEY",
    read: async () => {
      const auth = await resolveAlibabaCodingPlanAuthCached({ maxAgeMs: 0, fallbackTier: "pro" });
      return auth.state === "configured" ? { key: auth.apiKey, extra: { tier: auth.tier } } : undefined;
    },
  },
];

const extras: Record<string, Record<string, unknown>> = {
  MiniMax: { endpoint: "international" },
  "MiniMax China": { endpoint: "china" },
  "Alibaba Coding Plan": { tier: "pro" },
};

describe("V2 API-key connections for API-key providers", () => {
  const originalEnv = process.env;
  let restore: (() => void) | undefined;

  function install(host: Host): void {
    restore = setV2ApiKeySource(createV2ApiKeySource(host));
  }

  beforeEach(() => {
    resetProcessEnv(originalEnv, ENV_VARS);
    authMocks.readAuthFile.mockReset().mockResolvedValue({});
    authMocks.readAuthFileCached.mockReset().mockResolvedValue({});
  });

  afterEach(() => {
    restore?.();
    restore = undefined;
    process.env = originalEnv;
  });

  describe.each(providers)("$name", ({ name, integrationID, envVar, read }) => {
    it(`uses the key of the active "${integrationID}" connection before env vars`, async () => {
      process.env[envVar] = "env-key";
      const host = hostContext({ [integrationID]: { type: "key", key: " v2-key " } });
      install(host);

      const result = await read();

      expect(result?.key).toBe("v2-key");
      if (extras[name]) expect(result?.extra).toEqual(extras[name]);
      if (result?.source !== undefined) expect(result.source).toBe("opencode-connection");
      expect(host.integration.connection.active).toHaveBeenCalledWith(integrationID);
      expect(host.integration.connection.status).not.toHaveBeenCalled();
    });

    it("keeps the V1 env var source when no V2 connection is active", async () => {
      process.env[envVar] = "env-key";
      install(hostContext({}));

      const result = await read();

      expect(result?.key).toBe("env-key");
      if (extras[name]) expect(result?.extra).toEqual(extras[name]);
      if (result?.source !== undefined) expect(result.source).toBe(`env:${envVar}`);
    });
  });

  it("keeps the V1 auth file source when no V2 connection is active", async () => {
    install(hostContext({}));
    const v1 = { "zai-coding-plan": { type: "api", key: "file-key" } };
    authMocks.readAuthFileCached.mockResolvedValue(v1);

    await expect(resolveZaiAuthCached({ maxAgeMs: 0 })).resolves.toEqual({ state: "configured", apiKey: "file-key" });
  });

  it("keeps V1 sources unchanged when no V2 source is installed", async () => {
    process.env.SYNTHETIC_API_KEY = "env-key";
    await expect(resolveSyntheticApiKey()).resolves.toEqual({ key: "env-key", source: "env:SYNTHETIC_API_KEY" });
  });

  it("falls back to V1 sources when the V2 read fails", async () => {
    process.env.CHUTES_API_KEY = "env-key";
    const host = hostContext({});
    host.integration.connection.active.mockRejectedValue(new Error("host unavailable"));
    install(host);

    await expect(resolveChutesApiKey()).resolves.toEqual({ key: "env-key", source: "env:CHUTES_API_KEY" });
  });

  it("accepts V1 auth-file ids migrated by OpenCode as V2 integration ids", async () => {
    const host = hostContext({ "zhipu-coding-plan": { type: "key", key: "migrated" } });
    install(host);

    await expect(resolveZhipuAuthCached({ maxAgeMs: 0 })).resolves.toEqual({ state: "configured", apiKey: "migrated" });
    expect(host.integration.connection.active).toHaveBeenCalledWith("zhipuai-coding-plan");
    expect(host.integration.connection.active).toHaveBeenCalledWith("zhipu-coding-plan");
  });

  it("does not use a global MiniMax connection for MiniMax China", async () => {
    process.env.MINIMAX_CHINA_CODING_PLAN_API_KEY = "cn-env";
    install(hostContext({ "minimax-coding-plan": { type: "key", key: "global-key" } }));

    await expect(resolveMiniMaxChinaAuthCached({ maxAgeMs: 0 })).resolves.toEqual({
      state: "configured", apiKey: "cn-env", endpoint: "china",
    });
    await expect(resolveMiniMaxAuthCached({ maxAgeMs: 0 })).resolves.toEqual({
      state: "configured", apiKey: "global-key", endpoint: "international",
    });
  });

  it("reports an active non-key connection instead of falling back to V1 sources", async () => {
    process.env.ZAI_API_KEY = "env-key";
    process.env.SYNTHETIC_API_KEY = "env-key";
    install(hostContext({
      "zai-coding-plan": { type: "oauth", methodID: "x", access: "secret-access", refresh: "r", expires: 0 },
      synthetic: { type: "key", key: "   " },
    }));

    const zai = await resolveZaiAuthCached({ maxAgeMs: 0 });
    expect(zai).toEqual({
      state: "invalid",
      error: 'Z.ai OpenCode connection uses an unsupported credential type: "oauth" (API key required)',
    });
    expect(JSON.stringify(zai)).not.toContain("secret-access");
    await expect(resolveSyntheticApiKey()).resolves.toBeNull();
  });

  it("never echoes an unexpected credential type", async () => {
    install(hostContext({ "zai-coding-plan": { type: "t sk-SECRET-123!", key: "sk-SECRET-123" } }));
    const zai = await resolveZaiAuthCached({ maxAgeMs: 0 });
    expect(zai).toEqual({
      state: "invalid",
      error: 'Z.ai OpenCode connection uses an unsupported credential type: "unknown" (API key required)',
    });
    expect(JSON.stringify(zai)).not.toContain("SECRET");
  });

  it("restores only its own source", async () => {
    const first = setV2ApiKeySource(createV2ApiKeySource(hostContext({ chutes: { type: "key", key: "first" } })));
    const second = setV2ApiKeySource(createV2ApiKeySource(hostContext({ chutes: { type: "key", key: "second" } })));
    first();
    await expect(resolveChutesApiKey()).resolves.toEqual({ key: "second", source: "opencode-connection" });
    second();
    await expect(resolveChutesApiKey()).resolves.toBeNull();
  });
});
