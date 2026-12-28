import { describe, expect, it, vi } from "vitest";

import { runCliShowCommand } from "../src/lib/cli-show.js";
import type { OpencodeRunner } from "../src/lib/opencode-cli.js";

// Shape observed from `opencode auth list --format json` on OpenCode 2.6.7
// (ids and labels replaced with fixtures; the command prints no secrets).
const AUTH_LIST_FIXTURE = [
  {
    id: "anthropic",
    name: "Anthropic",
    connections: [
      { type: "credential", id: "cred_anthropic_1", label: "Claude Pro", method: "oauth" },
    ],
  },
  {
    id: "claude-agent",
    name: "Claude Agent",
    connections: [
      { type: "credential", id: "cred_agent_1", label: "Agent work", method: "external" },
      { type: "credential", id: "cred_agent_2", label: "Agent home", method: "external" },
    ],
  },
  { id: "google", name: "Google", connections: [] },
  {
    id: "openai",
    name: "OpenAI",
    connections: [{ type: "credential", id: "cred_openai_1", label: "ChatGPT", method: "oauth" }],
  },
];

function capture() {
  let output = "";
  return {
    stream: {
      write: (chunk: string | Uint8Array) => {
        output += String(chunk);
        return true;
      },
    },
    get output() {
      return output;
    },
  };
}

function runnerReturning(result: Awaited<ReturnType<OpencodeRunner>>) {
  return vi.fn<OpencodeRunner>().mockResolvedValue(result);
}

async function show(argv: string[], runOpencode: OpencodeRunner) {
  const stdout = capture();
  const stderr = capture();
  const code = await runCliShowCommand({
    argv,
    stdout: stdout.stream,
    stderr: stderr.stream,
    runOpencode,
  });
  return { code, stdout: stdout.output, stderr: stderr.output };
}

describe("status-provider show (OpenCode V2 connection state)", () => {
  it("lists connected integrations with connection labels and types from opencode auth list", async () => {
    const run = runnerReturning({
      kind: "exited",
      code: 0,
      stdout: JSON.stringify(AUTH_LIST_FIXTURE),
      stderr: "",
    });

    const result = await show([], run);

    expect(run).toHaveBeenCalledWith(["auth", "list", "--format", "json"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(
      [
        "Connected OpenCode integrations:",
        "  Anthropic (anthropic)",
        "    - Claude Pro [credential, oauth]",
        "  Claude Agent (claude-agent)",
        "    - Agent work [credential, external]",
        "    - Agent home [credential, external]",
        "  OpenAI (openai)",
        "    - ChatGPT [credential, oauth]",
        "",
      ].join("\n"),
    );
    expect(result.stdout).not.toContain("cred_");
  });

  it("filters to one integration with --provider", async () => {
    const run = runnerReturning({
      kind: "exited",
      code: 0,
      stdout: JSON.stringify(AUTH_LIST_FIXTURE),
      stderr: "",
    });

    const result = await show(["--provider", "openai"], run);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      ["Connected OpenCode integrations:", "  OpenAI (openai)", "    - ChatGPT [credential, oauth]", ""].join(
        "\n",
      ),
    );
  });

  it("returns non-zero when the --provider integration is not connected", async () => {
    const run = runnerReturning({
      kind: "exited",
      code: 0,
      stdout: JSON.stringify(AUTH_LIST_FIXTURE),
      stderr: "",
    });

    const result = await show(["--provider=google"], run);

    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      'Integration "google" is not connected. Connected: anthropic, claude-agent, openai.\n',
    );
  });

  it("prints a clear message when nothing is connected", async () => {
    const run = runnerReturning({
      kind: "exited",
      code: 0,
      stdout: JSON.stringify([{ id: "google", name: "Google", connections: [] }]),
      stderr: "",
    });

    const result = await show([], run);

    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "No OpenCode integrations are connected. Connect one with `opencode auth login`.\n",
    );
    expect(result.stderr).not.toContain("No status data available.");
  });

  it("prints a clear message when opencode is unavailable", async () => {
    const result = await show([], runnerReturning({ kind: "missing" }));

    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "OpenCode CLI (`opencode`) was not found on PATH. Install OpenCode V2 and try again.\n",
    );
  });

  it("surfaces the exit code and stderr when opencode auth list fails", async () => {
    const result = await show(
      [],
      runnerReturning({ kind: "exited", code: 2, stdout: "", stderr: "service unavailable\n" }),
    );

    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "`opencode auth list --format json` failed with exit code 2.\nservice unavailable\n",
    );
  });

  it("rejects output that is not the expected JSON list", async () => {
    const result = await show(
      [],
      runnerReturning({ kind: "exited", code: 0, stdout: "not json", stderr: "" }),
    );

    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      "`opencode auth list --format json` returned output that is not the expected JSON list.\n",
    );
  });

  it("rejects missing provider values without running opencode", async () => {
    const run = runnerReturning({ kind: "missing" });

    const result = await show(["--provider"], run);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Missing value for --provider.");
    expect(result.stderr).toContain("Usage:");
    expect(run).not.toHaveBeenCalled();
  });

  it("prints show help without running opencode", async () => {
    const run = runnerReturning({ kind: "missing" });

    const result = await show(["--help"], run);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("npx status-provider show [--provider <integration-id>]");
    expect(result.stdout).toContain("opencode auth list");
    expect(run).not.toHaveBeenCalled();
  });
});
