import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  assistantData,
  createBunSqliteModuleMock,
  createV2OpenCodeDb,
} from "./helpers/v2-opencode-db.js";

vi.mock("../src/lib/opencode-sqlite.js", () => createBunSqliteModuleMock());

const T0 = Date.UTC(2026, 5, 15, 12, 0, 0);

function seedDb(dataHome: string): string {
  return createV2OpenCodeDb(dataHome, {
    sessions: [
      { id: "ses_root", title: "Root session", timeCreated: T0 - 3_000 },
      { id: "ses_child", title: "Child", parentID: "ses_root", timeCreated: T0 - 2_000, timeUpdated: T0 + 9 },
      { id: "ses_untitled", title: "  ", timeCreated: T0 - 1_000 },
    ],
    messages: [
      { id: "msg_u1", sessionID: "ses_root", type: "user", timeCreated: T0, data: { text: "x", time: { created: T0 } } },
      {
        id: "msg_a1",
        sessionID: "ses_root",
        type: "assistant",
        timeCreated: T0 + 1_000,
        data: assistantData({
          providerID: "anthropic",
          modelID: "claude-sonnet-4-5",
          input: 10,
          output: 2,
          reasoning: 1,
          cacheRead: 3,
          cacheWrite: 4,
          cost: 0.5,
          created: T0 + 1_000,
        }),
      },
      { id: "msg_i1", sessionID: "ses_root", type: "idle", timeCreated: T0 + 1_500, data: { outcome: "ok", time: { created: T0 + 1_500 } } },
      {
        id: "msg_c1",
        sessionID: "ses_root",
        type: "compaction",
        timeCreated: T0 + 2_000,
        data: {
          status: "completed",
          model: { id: "gpt-5", providerID: "openai" },
          tokens: { input: 7, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 0,
          time: { created: T0 + 2_000 },
        },
      },
      {
        id: "msg_c2",
        sessionID: "ses_root",
        type: "compaction",
        timeCreated: T0 + 2_500,
        data: { status: "pending", time: { created: T0 + 2_500 } },
      },
      {
        id: "msg_a2",
        sessionID: "ses_child",
        type: "assistant",
        timeCreated: T0 + 3_000,
        data: assistantData({ providerID: "openai", modelID: "gpt-5", input: 20, output: 5, created: T0 + 3_000 }),
      },
      {
        id: "msg_a3",
        sessionID: "ses_child",
        type: "assistant",
        timeCreated: T0 + 9_000,
        data: assistantData({ providerID: "openai", modelID: "gpt-5", input: 30, output: 6, created: T0 + 9_000 }),
      },
    ],
  });
}

describe("opencode storage on the OpenCode V2 database", () => {
  let dataHome: string;
  let dbPath: string;

  beforeEach(() => {
    vi.resetModules();
    dataHome = mkdtempSync(join(tmpdir(), "sp-v2-storage-"));
    vi.stubEnv("XDG_DATA_HOME", dataHome);
    dbPath = seedDb(dataHome);
  });

  afterEach(() => {
    rmSync(dataHome, { recursive: true, force: true });
  });

  it("reads assistant usage (assistant and completed compaction rows) from session_message within a window", async () => {
    const { iterAssistantMessages } = await import("../src/lib/opencode-storage.js");

    const messages = await iterAssistantMessages({ sinceMs: T0, untilMs: T0 + 5_000 });

    expect(messages).toEqual([
      {
        id: "msg_a1",
        sessionID: "ses_root",
        role: "assistant",
        providerID: "anthropic",
        modelID: "claude-sonnet-4-5",
        tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 3, write: 4 } },
        cost: 0.5,
        time: { created: T0 + 1_000, completed: T0 + 2_000 },
        agent: "build",
        mode: undefined,
      },
      {
        id: "msg_c1",
        sessionID: "ses_root",
        role: "assistant",
        providerID: "openai",
        modelID: "gpt-5",
        tokens: { input: 7, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
        time: { created: T0 + 2_000, completed: undefined },
        agent: undefined,
        mode: "compaction",
      },
      expect.objectContaining({ id: "msg_a2", sessionID: "ses_child", modelID: "gpt-5" }),
    ]);
  }, 30_000);

  it("reads session titles, parents and times from session_v2", async () => {
    const { readAllSessionsIndex } = await import("../src/lib/opencode-storage.js");

    const index = await readAllSessionsIndex();

    expect(index).toEqual({
      ses_root: { id: "ses_root", title: "Root session", parentID: undefined, time: { created: T0 - 3_000, updated: T0 - 3_000 } },
      ses_child: { id: "ses_child", title: "Child", parentID: "ses_root", time: { created: T0 - 2_000, updated: T0 + 9 } },
      ses_untitled: { id: "ses_untitled", title: undefined, parentID: undefined, time: { created: T0 - 1_000, updated: T0 - 1_000 } },
    });
  }, 30_000);

  it("scopes session reads to session_v2 sessions and rejects unknown sessions", async () => {
    const storage = await import("../src/lib/opencode-storage.js");

    const root = await storage.iterAssistantMessagesForSession({ sessionID: "ses_root" });
    expect(root.map((m) => m.id)).toEqual(["msg_a1", "msg_c1"]);

    const many = await storage.iterAssistantMessagesForSessions({
      sessionIDs: ["ses_child", "ses_root"],
      untilMs: T0 + 5_000,
    });
    expect(many.map((m) => m.id)).toEqual(["msg_a1", "msg_c1", "msg_a2"]);

    const missing = storage.iterAssistantMessagesForSession({ sessionID: "ses_missing" });
    await expect(missing).rejects.toBeInstanceOf(storage.SessionNotFoundError);
    await expect(missing).rejects.toMatchObject({ sessionID: "ses_missing", checkedPath: dbPath });
  }, 30_000);

  it("counts sessions, messages and assistant usage rows from the V2 tables", async () => {
    const { getOpenCodeDbStats } = await import("../src/lib/opencode-storage.js");

    await expect(getOpenCodeDbStats()).resolves.toEqual({
      dbPath,
      sessionCount: 3,
      messageCount: 7,
      assistantMessageCount: 4,
    });
  }, 30_000);
});
