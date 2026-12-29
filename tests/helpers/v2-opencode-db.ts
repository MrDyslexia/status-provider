/**
 * OpenCode V2 SQLite fixtures for storage/report tests.
 *
 * Vitest runs on Node, where `bun:sqlite` (used by src/lib/opencode-sqlite.ts)
 * is unavailable and `node:sqlite` is missing on older Node versions. Every
 * SQLite operation therefore runs in a short-lived `bun` subprocess, which is
 * available wherever the test suite runs (`bun run test`, CI setup-bun).
 */
import { execFileSync } from "child_process";
import { mkdirSync } from "fs";
import { join } from "path";

// Column lists mirror OpenCode 2.6.7's `session_v2` and `session_message` tables.
const SCHEMA = [
  `CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, workspace_id TEXT, parent_id TEXT,
    fork_session_id TEXT, fork_boundary TEXT, slug TEXT, directory TEXT, path TEXT, title TEXT,
    version TEXT, share_url TEXT, summary_additions INTEGER, summary_deletions INTEGER,
    summary_files INTEGER, summary_diffs TEXT, metadata TEXT, cost REAL, tokens_input INTEGER,
    tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER,
    tokens_cache_write INTEGER, revert TEXT, permission TEXT, agent TEXT, model TEXT,
    time_created INTEGER, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER,
    time_viewed INTEGER, idle_outcome TEXT, time_compacting INTEGER, time_archived INTEGER,
    time_suspended INTEGER, resume_attempts INTEGER, doorbell INTEGER)`,
  `CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
    seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`,
  `CREATE INDEX session_message_session_seq_idx ON session_message (session_id, seq)`,
];

export type V2SessionFixture = {
  id: string;
  title?: string | null;
  parentID?: string | null;
  timeCreated: number;
  timeUpdated?: number;
};

export type V2MessageFixture = {
  id: string;
  sessionID: string;
  type: string;
  timeCreated: number;
  data: Record<string, unknown>;
};

const RUNNER = `
const { Database } = require("bun:sqlite");
const input = JSON.parse(await Bun.stdin.text());
const db = new Database(input.dbPath, input.write ? { create: true } : { readonly: true });
try {
  if (input.write) {
    for (const stmt of input.statements) db.query(stmt.sql).run(...(stmt.params ?? []));
    process.stdout.write("null");
  } else {
    const q = db.query(input.sql);
    const p = input.params ?? [];
    const out = input.mode === "get" ? (q.get(...p) ?? null) : q.all(...p);
    process.stdout.write(JSON.stringify(out));
  }
} finally {
  db.close();
}
`;

function runBun(payload: unknown): unknown {
  const out = execFileSync(process.env.STATUS_PROVIDER_TEST_BUN ?? "bun", ["-e", RUNNER], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    windowsHide: true,
  });
  return JSON.parse(out) as unknown;
}

/** Create `<dataHome>/opencode/opencode.db` with the V2 schema and the given rows. */
export function createV2OpenCodeDb(
  dataHome: string,
  fixture: { sessions: V2SessionFixture[]; messages: V2MessageFixture[] },
): string {
  const dir = join(dataHome, "opencode");
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "opencode.db");
  const statements: Array<{ sql: string; params?: unknown[] }> = SCHEMA.map((sql) => ({ sql }));
  for (const s of fixture.sessions) {
    statements.push({
      sql: `INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, title, version, tokens_input, tokens_output, cost, time_created, time_updated) VALUES (?, 'prj_test', ?, ?, '/project', ?, '2.6.7', 0, 0, 0, ?, ?)`,
      params: [s.id, s.parentID ?? null, s.id, s.title ?? null, s.timeCreated, s.timeUpdated ?? s.timeCreated],
    });
  }
  fixture.messages.forEach((m, index) => {
    statements.push({
      sql: `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      params: [m.id, m.sessionID, m.type, index, m.timeCreated, m.timeCreated, JSON.stringify(m.data)],
    });
  });
  runBun({ dbPath, write: true, statements });
  return dbPath;
}

/** Module mock for src/lib/opencode-sqlite.js backed by read-only bun subprocess queries. */
export function createBunSqliteModuleMock() {
  return {
    async openOpenCodeSqliteReadOnly(dbPath: string) {
      return {
        all<T = unknown>(sql: string, params?: unknown[]): T[] {
          return runBun({ dbPath, sql, params, mode: "all" }) as T[];
        },
        get<T = unknown>(sql: string, params?: unknown[]): T | null {
          return (runBun({ dbPath, sql, params, mode: "get" }) as T | null) ?? null;
        },
        close(): void {},
      };
    },
  };
}

/** Assistant `session_message.data` as written by OpenCode 2.6.7. */
export function assistantData(params: {
  providerID: string;
  modelID: string;
  input: number;
  output: number;
  reasoning?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: number;
  created: number;
}): Record<string, unknown> {
  return {
    agent: "build",
    model: { id: params.modelID, providerID: params.providerID, variant: "default" },
    tokens: {
      input: params.input,
      output: params.output,
      reasoning: params.reasoning ?? 0,
      cache: { read: params.cacheRead ?? 0, write: params.cacheWrite ?? 0 },
    },
    cost: params.cost ?? 0,
    finish: "stop",
    time: { created: params.created, completed: params.created + 1000 },
  };
}
