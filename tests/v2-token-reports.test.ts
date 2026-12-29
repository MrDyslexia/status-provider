import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createConfigModuleMock,
  createPluginTestClient,
  createPluginToolMockModule,
  createProvidersRegistryModuleMock,
  makeStatusProviderTestConfig,
} from "./helpers/plugin-test-harness.js";
import {
  assistantData,
  createBunSqliteModuleMock,
  createV2OpenCodeDb,
  type V2MessageFixture,
} from "./helpers/v2-opencode-db.js";

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  getProviders: vi.fn(),
  maybeRefreshPricingSnapshot: vi.fn(),
}));

vi.mock("@opencode-ai/plugin", () => createPluginToolMockModule());
vi.mock("../src/lib/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/config.js")>()),
  ...createConfigModuleMock(mocks.loadConfig),
}));
vi.mock("../src/providers/registry.js", () => createProvidersRegistryModuleMock(mocks.getProviders));
vi.mock("../src/lib/opencode-sqlite.js", () => createBunSqliteModuleMock());
vi.mock("../src/lib/modelsdev-pricing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/modelsdev-pricing.js")>()),
  maybeRefreshPricingSnapshot: mocks.maybeRefreshPricingSnapshot,
}));

// Local-time scenario: "now" is 2026-06-15 12:00 local.
const local = (month: number, day: number, hour: number) => new Date(2026, month - 1, day, hour).getTime();
const NOW = local(6, 15, 12);

const MODEL = { providerID: "anthropic", modelID: "claude-sonnet-4-5" };

function assistant(id: string, sessionID: string, at: number, input: number, output: number, cacheRead = 0): V2MessageFixture {
  return {
    id,
    sessionID,
    type: "assistant",
    timeCreated: at,
    data: assistantData({ ...MODEL, input, output, cacheRead, created: at }),
  };
}

function seed(dataHome: string): void {
  createV2OpenCodeDb(dataHome, {
    sessions: [
      { id: "ses_root", title: "Root session", timeCreated: local(6, 14, 19) },
      { id: "ses_child", title: "Child session", parentID: "ses_root", timeCreated: local(6, 15, 10) },
      { id: "ses_week", title: "Week session", timeCreated: local(6, 10, 9) },
      { id: "ses_old", title: "Old session", timeCreated: local(1, 10, 9) },
    ],
    messages: [
      { id: "msg_u1", sessionID: "ses_root", type: "user", timeCreated: local(6, 15, 9), data: { text: "hi", time: { created: local(6, 15, 9) } } },
      assistant("msg_m1", "ses_root", local(6, 15, 9) + 5, 10, 1, 3), // 14 tokens
      assistant("msg_m2", "ses_child", local(6, 15, 10), 20, 2), // 22
      {
        id: "msg_c1",
        sessionID: "ses_root",
        type: "compaction",
        timeCreated: local(6, 15, 11),
        data: {
          status: "completed",
          model: { id: MODEL.modelID, providerID: MODEL.providerID },
          tokens: { input: 5, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 0,
          time: { created: local(6, 15, 11) },
        },
      }, // 5
      { id: "msg_i1", sessionID: "ses_root", type: "idle", timeCreated: local(6, 15, 11) + 1, data: { outcome: "ok" } },
      assistant("msg_m3", "ses_root", local(6, 14, 20), 30, 3), // 33
      assistant("msg_m4", "ses_week", local(6, 10, 10), 40, 4), // 44
      assistant("msg_m5", "ses_old", local(5, 20, 10), 50, 5), // 55
      assistant("msg_m6", "ses_old", local(1, 10, 10), 60, 6), // 66
    ],
  });
}

/** Cells of the first table row after the summary header (e.g. "Messages"). */
function summaryRow(report: string, header: string): string[] {
  const lines = report.split("\n");
  const headerIndex = lines.findIndex((line) => line.includes(header) && line.includes("Tokens"));
  expect(headerIndex, report).toBeGreaterThanOrEqual(0);
  const row = lines.slice(headerIndex + 1).find((line) => /\d/.test(line) && !/^[\s|:-]+$/.test(line));
  expect(row, report).toBeDefined();
  return row!
    .split("|")
    .map((cell) => cell.trim())
    .filter((cell) => cell.length > 0);
}

describe("V2 token reports, session tokens and info stats read the V2 database", () => {
  let root: string;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    root = mkdtempSync(join(tmpdir(), "sp-v2-reports-"));
    vi.stubEnv("XDG_DATA_HOME", join(root, "data"));
    vi.stubEnv("XDG_CACHE_HOME", join(root, "cache"));
    vi.stubEnv("XDG_CONFIG_HOME", join(root, "config"));
    vi.stubEnv("XDG_STATE_HOME", join(root, "state"));
    vi.stubEnv("OPENCODE_CONFIG_DIR", join(root, "opencode-config"));
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    seed(join(root, "data"));
    mocks.loadConfig.mockResolvedValue(
      makeStatusProviderTestConfig({ enabled: true, enabledProviders: "auto", showSessionTokens: true }),
    );
    mocks.getProviders.mockReturnValue([]);
    mocks.maybeRefreshPricingSnapshot.mockResolvedValue({
      attempted: false,
      updated: false,
      state: { version: 1, updatedAt: NOW },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });

  async function report(command: string, args?: string): Promise<string> {
    const { createStatusProviderRuntime } = await import("../src/plugin.js");
    const runtime = await createStatusProviderRuntime({ client: createPluginTestClient() } as any);
    try {
      return (await runtime.runReport({ command, sessionID: "ses_root", arguments: args })) ?? "";
    } finally {
      runtime.dispose();
    }
  }

  // [window, messages, sessions, tokens]
  it.each([
    ["tokens_today", 3, 2, 41],
    ["tokens_daily", 4, 2, 74],
    ["tokens_weekly", 5, 3, 118],
    ["tokens_monthly", 6, 4, 173],
    ["tokens_all", 7, 4, 239],
  ])("%s aggregates assistant usage in its window", async (command, messages, sessions, tokens) => {
    const text = await report(command);
    const [, msgs, sess, toks, cost] = summaryRow(text, "Messages");
    expect([msgs, sess, toks]).toEqual([String(messages), String(sessions), String(tokens)]);
    expect(cost).toMatch(/^\$/);
    expect(text).not.toContain("Token report unavailable");
  }, 60_000);

  it("tokens_between aggregates the inclusive local date range", async () => {
    const text = await report("tokens_between", "2026-06-10 2026-06-14");
    const [, msgs, sess, toks] = summaryRow(text, "Messages");
    expect([msgs, sess, toks]).toEqual(["2", "2", "77"]);
  }, 60_000);

  it("tokens_session aggregates only the current session", async () => {
    const text = await report("tokens_session");
    const [msgs, toks] = summaryRow(text, "Messages");
    expect([msgs, toks]).toEqual(["3", "52"]);
    expect(text).not.toContain("Token report unavailable");
  }, 60_000);

  it("tokens_session_all aggregates the session tree from session_v2 parents", async () => {
    const text = await report("tokens_session_all");
    const [msgs, sess, toks] = summaryRow(text, "Messages");
    expect([msgs, sess, toks]).toEqual(["4", "2", "74"]);
    expect(text).toContain("Child session");
  }, 60_000);

  it("renders the sidebar session tokens section from session_message usage", async () => {
    // Session tokens render alongside at least one active provider (unchanged V1 rule).
    mocks.getProviders.mockReturnValue([
      {
        id: "anthropic",
        isAvailable: vi.fn().mockResolvedValue(true),
        matchesCurrentModel: () => true,
        fetch: vi.fn().mockResolvedValue({
          attempted: true,
          entries: [{ name: "Claude 5h", group: "Claude", label: "5h:", percentRemaining: 75 }],
          errors: [],
        }),
      },
    ]);
    const { createStatusProviderRuntime } = await import("../src/plugin.js");
    const runtime = await createStatusProviderRuntime({ client: createPluginTestClient() } as any);
    try {
      const surfaces = await runtime.loadStatusSurfaces("ses_root");
      const text = surfaces.sidebar.lines.join("\n");
      expect(text).toContain("Session input/output tokens");
      // ses_root: input 10+5+30 = 45 (3 cached), output 1+0+3 = 4
      expect(text).toMatch(/45 \(3\) in\s+4 out/);
    } finally {
      runtime.dispose();
    }
  }, 60_000);

  it("/status-provider-info storage stats count the V2 tables", async () => {
    const text = await report("status-provider-info");
    expect(text).toMatch(/sessions_in_db\W+4\b/);
    expect(text).toMatch(/messages_in_db\W+9\b/);
    expect(text).toMatch(/assistant_messages_in_db\W+7\b/);
  }, 60_000);
});
