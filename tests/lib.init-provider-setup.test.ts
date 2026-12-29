import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runInitInstaller } from "../src/lib/init-installer.js";
import type { OpencodeRunner, OpencodeRunResult } from "../src/lib/opencode-cli.js";

const CANCEL = Symbol.for("cancel");
const CONNECT_MESSAGE = "Connect providers now? (opencode auth login)";
const COMPANION_MESSAGE = "Install companion plugins now? (opencode plugin add)";
const FAILED_CONTINUE_MESSAGE =
  "Some setup commands failed. Write status-provider/config.json anyway?";

type Answers = Record<string, unknown[]>;

function createPrompts(params: { manualProviders?: string[]; mode?: "auto" | "manual"; answers?: Answers }) {
  const mode = params.mode ?? "manual";
  const answers: Answers = {
    "Install scope": ["project"],
    "Status UI": [["sidebar"]],
    "Provider mode": [mode],
    "Manual providers": [params.manualProviders ?? []],
    "Status reset periods": ["singleWindow"],
    "Status percentage meaning": ["remaining"],
    "Session token details": ["no"],
    "Apply these changes?": [true],
    ...params.answers,
  };
  const calls: { kind: string; message: string; options?: unknown[]; required?: boolean }[] = [];
  const info: string[] = [];
  const success: string[] = [];
  const error: string[] = [];
  const outro: string[] = [];
  const answer = (message: string) => {
    const queue = answers[message];
    if (!queue || queue.length === 0) throw new Error(`Unexpected prompt: ${message}`);
    return queue.shift();
  };

  return {
    intro: () => {},
    outro: (message: string) => {
      outro.push(message);
    },
    select: async (options: { message: string; options: unknown[] }) => {
      calls.push({ kind: "select", ...options });
      return answer(options.message);
    },
    multiselect: async (options: { message: string; required?: boolean; options: unknown[] }) => {
      calls.push({ kind: "multiselect", ...options });
      return answer(options.message);
    },
    confirm: async (options: { message: string }) => {
      calls.push({ kind: "confirm", message: options.message });
      return answer(options.message);
    },
    isCancel: (value: unknown) => value === CANCEL,
    log: {
      info: (message: string) => {
        info.push(message);
      },
      success: (message: string) => {
        success.push(message);
      },
      error: (message: string) => {
        error.push(message);
      },
    },
    calls,
    info,
    success,
    error,
    outroCalls: outro,
  };
}

function authList(connected: string[]): string {
  return JSON.stringify(
    connected.map((id, index) => ({
      id,
      name: id,
      connections: [{ type: "credential", id: `cred_secret_${index}`, label: id, method: "oauth" }],
    })),
  );
}

const PLUGIN_LIST_HEADER = "ID                VERSION  SOURCE\n";

function createRunner(params: {
  connected?: string[];
  authList?: OpencodeRunResult;
  pluginList?: string;
  results?: Record<string, OpencodeRunResult>;
}) {
  return vi.fn<OpencodeRunner>(async (args) => {
    const key = args.join(" ");
    if (params.results?.[key]) return params.results[key]!;
    if (key === "auth list --format json") {
      return (
        params.authList ?? {
          kind: "exited",
          code: 0,
          stdout: authList(params.connected ?? []),
          stderr: "",
        }
      );
    }
    if (key === "plugin list") {
      return { kind: "exited", code: 0, stdout: params.pluginList ?? PLUGIN_LIST_HEADER, stderr: "" };
    }
    return { kind: "exited", code: 0, stdout: "", stderr: "" };
  });
}

function commandsRun(runner: ReturnType<typeof createRunner>) {
  return runner.mock.calls.map((call) => [call[0].join(" "), call[1]?.interactive === true]);
}

function allOutput(prompts: ReturnType<typeof createPrompts>): string {
  return [...prompts.info, ...prompts.success, ...prompts.error, ...prompts.outroCalls].join("\n");
}

describe("init provider setup (OpenCode V2)", () => {
  let tempDir: string;
  let configPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "status-provider-init-setup-"));
    configPath = join(tempDir, "status-provider", "config.json");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("shows connection state per selected provider and runs the chosen opencode auth login commands interactively", async () => {
    const prompts = createPrompts({
      manualProviders: ["anthropic", "zai", "copilot", "crof"],
      answers: { [CONNECT_MESSAGE]: [["zai", "copilot"]] },
    });
    const runOpencode = createRunner({ connected: ["anthropic", "claude-agent"] });

    const code = await runInitInstaller({ cwd: tempDir, prompts: prompts as any, runOpencode });

    expect(code).toBe(0);
    expect(prompts.info).toEqual(
      expect.arrayContaining([
        "Provider connections (opencode auth list):",
        "  Anthropic: connected (anthropic)",
        "  Z.ai: not connected (zai-coding-plan)",
        "  Copilot: not connected (github-copilot)",
        "  Crof: not applicable (environment variable or config)",
      ]),
    );
    const connectCall = prompts.calls.find((call) => call.message === CONNECT_MESSAGE);
    expect(connectCall).toMatchObject({ kind: "multiselect", required: false });
    expect(connectCall?.options).toEqual([
      { label: "Z.ai", value: "zai", hint: "opencode auth login zai-coding-plan — enter your API key" },
      {
        label: "Copilot",
        value: "copilot",
        hint: 'opencode auth login github-copilot — choose "Login with GitHub Copilot", then GitHub.com',
      },
    ]);
    expect(prompts.info).toEqual(
      expect.arrayContaining([
        "run: opencode plugin add status-provider (registers the plugin in the global OpenCode config)",
        "run: opencode auth login zai-coding-plan (connect Z.ai: enter your API key)",
        'run: opencode auth login github-copilot (connect Copilot: choose "Login with GitHub Copilot", then GitHub.com)',
      ]),
    );
    expect(commandsRun(runOpencode)).toEqual([
      ["auth list --format json", false],
      ["plugin add status-provider", false],
      ["auth login zai-coding-plan", true],
      ["auth login github-copilot", true],
    ]);
    expect(prompts.success).toEqual(
      expect.arrayContaining([
        "`opencode auth login zai-coding-plan` finished with exit code 0.",
        "`opencode auth login github-copilot` finished with exit code 0.",
        `Wrote ${configPath}`,
      ]),
    );
    expect(prompts.error).toEqual([]);
    // Anthropic is already connected, so no quick-setup reminder is left for it.
    expect(allOutput(prompts)).not.toContain("anthropic-quick-setup");
    expect(allOutput(prompts)).not.toContain("cred_secret");
    expect(JSON.parse(readFileSync(configPath, "utf8")).enabledProviders).toEqual([
      "anthropic",
      "zai",
      "copilot",
      "crof",
    ]);
  });

  it("recommends the login method for Anthropic and OpenAI", async () => {
    const prompts = createPrompts({
      manualProviders: ["anthropic", "openai"],
      answers: { [CONNECT_MESSAGE]: [[]] },
    });
    const runOpencode = createRunner({ connected: [] });

    await runInitInstaller({ cwd: tempDir, prompts: prompts as any, runOpencode });

    const connectCall = prompts.calls.find((call) => call.message === CONNECT_MESSAGE);
    expect(connectCall?.options).toEqual([
      {
        label: "Anthropic",
        value: "anthropic",
        hint: 'opencode auth login anthropic — choose "Claude Pro/Max (browser)"',
      },
      {
        label: "OpenAI",
        value: "openai",
        hint: 'opencode auth login openai — choose a Codex login ("Codex browser (legacy)" or "Codex device code (legacy)"); "Sign in with ChatGPT" shows no usage',
      },
    ]);
    expect(commandsRun(runOpencode)).toEqual([
      ["auth list --format json", false],
      ["plugin add status-provider", false],
    ]);
  });

  it("matches any of the provider's integration ids as connected", async () => {
    const prompts = createPrompts({
      manualProviders: ["zhipu", "kimi-for-coding", "minimax-china-coding-plan"],
      answers: { [CONNECT_MESSAGE]: [[]] },
    });
    const runOpencode = createRunner({ connected: ["zhipu-coding-plan", "kimi", "minimax-coding-plan"] });

    const code = await runInitInstaller({ cwd: tempDir, prompts: prompts as any, runOpencode });

    expect(code).toBe(0);
    expect(prompts.info).toEqual(
      expect.arrayContaining([
        "  Zhipu: connected (zhipu-coding-plan)",
        "  Kimi Code: connected (kimi)",
        "  MiniMax Coding Plan (CN): not connected (minimax-cn-coding-plan)",
      ]),
    );
  });

  it("reports a failed login, still writes the config after confirmation, and surfaces the exit code", async () => {
    const prompts = createPrompts({
      manualProviders: ["zai"],
      answers: { [CONNECT_MESSAGE]: [["zai"]], [FAILED_CONTINUE_MESSAGE]: [true] },
    });
    const runOpencode = createRunner({
      results: { "auth login zai-coding-plan": { kind: "exited", code: 2, stdout: "", stderr: "" } },
    });

    const code = await runInitInstaller({ cwd: tempDir, prompts: prompts as any, runOpencode });

    expect(code).toBe(0);
    expect(prompts.error).toEqual(["`opencode auth login zai-coding-plan` failed with exit code 2."]);
    expect(existsSync(configPath)).toBe(true);
  });

  it("writes nothing when the user cancels after a failed setup command", async () => {
    const prompts = createPrompts({
      manualProviders: ["zai"],
      answers: { [CONNECT_MESSAGE]: [["zai"]], [FAILED_CONTINUE_MESSAGE]: [false] },
    });
    const runOpencode = createRunner({
      results: { "auth login zai-coding-plan": { kind: "exited", code: 1, stdout: "", stderr: "" } },
    });

    const code = await runInitInstaller({ cwd: tempDir, prompts: prompts as any, runOpencode });

    expect(code).toBe(0);
    expect(prompts.outroCalls).toEqual(["Cancelled"]);
    expect(existsSync(configPath)).toBe(false);
  });

  it("detects companion plugins and installs the chosen ones before logging in", async () => {
    const prompts = createPrompts({
      manualProviders: ["google-gemini-cli", "google-antigravity", "cursor", "qwen-code"],
      answers: {
        [COMPANION_MESSAGE]: [["google-antigravity", "cursor"]],
        [CONNECT_MESSAGE]: [["google-antigravity"]],
        [FAILED_CONTINUE_MESSAGE]: [true],
      },
    });
    const runOpencode = createRunner({
      connected: ["google"],
      pluginList: `${PLUGIN_LIST_HEADER}-                 2.0.1    opencode-gemini-auth@2.0.1\n`,
      results: {
        "plugin add @playwo/opencode-cursor-oauth": {
          kind: "exited",
          code: 1,
          stdout: "",
          stderr: "package not found\n",
        },
      },
    });

    const code = await runInitInstaller({
      cwd: tempDir,
      prompts: prompts as any,
      runOpencode,
      hasAntigravityAccounts: async () => false,
    });

    expect(code).toBe(0);
    expect(prompts.info).toEqual(
      expect.arrayContaining([
        "  Gemini CLI: connected (google)",
        "  Google: not connected (google; no Antigravity accounts in antigravity-accounts.json)",
        "  Cursor: not applicable (companion plugin)",
        "  Qwen: not applicable (companion plugin)",
        "Companion plugins (opencode plugin list):",
        "  Gemini CLI: opencode-gemini-auth installed",
        "  Google: opencode-antigravity-auth not installed",
        "  Cursor: @playwo/opencode-cursor-oauth not installed",
        "  Qwen: opencode-qwencode-auth not installed",
        "run: opencode plugin add opencode-antigravity-auth (companion plugin for Google)",
        "run: opencode plugin add @playwo/opencode-cursor-oauth (companion plugin for Cursor)",
        "run: opencode auth login google (connect Google: choose the Antigravity method from opencode-antigravity-auth)",
      ]),
    );
    const companionCall = prompts.calls.find((call) => call.message === COMPANION_MESSAGE);
    expect(companionCall).toMatchObject({ kind: "multiselect", required: false });
    expect(companionCall?.options).toEqual([
      { label: "Google", value: "google-antigravity", hint: "opencode plugin add opencode-antigravity-auth" },
      { label: "Cursor", value: "cursor", hint: "opencode plugin add @playwo/opencode-cursor-oauth" },
      { label: "Qwen", value: "qwen-code", hint: "opencode plugin add opencode-qwencode-auth" },
    ]);
    expect(commandsRun(runOpencode)).toEqual([
      ["auth list --format json", false],
      ["plugin list", false],
      ["plugin add status-provider", false],
      ["plugin add opencode-antigravity-auth", false],
      ["plugin add @playwo/opencode-cursor-oauth", false],
      ["auth login google", true],
    ]);
    expect(prompts.success).toContain(
      "Installed opencode-antigravity-auth with `opencode plugin add opencode-antigravity-auth`",
    );
    expect(prompts.error).toEqual([
      "`opencode plugin add @playwo/opencode-cursor-oauth` failed with exit code 1.",
      "package not found",
    ]);
    expect(existsSync(configPath)).toBe(true);
  });

  it("logs into a shared integration once when two providers use it", async () => {
    const prompts = createPrompts({
      manualProviders: ["google-gemini-cli", "google-antigravity"],
      answers: {
        [COMPANION_MESSAGE]: [[]],
        [CONNECT_MESSAGE]: [["google-gemini-cli", "google-antigravity"]],
      },
    });
    const runOpencode = createRunner({
      connected: [],
      pluginList: `${PLUGIN_LIST_HEADER}-  2.0.1  opencode-gemini-auth\n-  2.1.2  opencode-antigravity-auth\n`,
    });

    await runInitInstaller({
      cwd: tempDir,
      prompts: prompts as any,
      runOpencode,
      hasAntigravityAccounts: async () => false,
    });

    expect(prompts.calls.some((call) => call.message === COMPANION_MESSAGE)).toBe(false);
    expect(commandsRun(runOpencode).filter(([command]) => command.startsWith("auth login"))).toEqual([
      ["auth login google", true],
    ]);
  });

  it("prints the commands that would run in dry-run mode without running or writing anything", async () => {
    const prompts = createPrompts({
      manualProviders: ["zai", "google-gemini-cli"],
      answers: {
        [COMPANION_MESSAGE]: [["google-gemini-cli"]],
        [CONNECT_MESSAGE]: [["zai"]],
        "Apply these changes?": [],
      },
    });
    const runOpencode = createRunner({ connected: [] });

    const code = await runInitInstaller({ cwd: tempDir, prompts: prompts as any, runOpencode, dryRun: true });

    expect(code).toBe(0);
    expect(prompts.info).toEqual(
      expect.arrayContaining([
        "run: opencode plugin add status-provider (registers the plugin in the global OpenCode config)",
        "run: opencode plugin add opencode-gemini-auth (companion plugin for Gemini CLI)",
        "run: opencode auth login zai-coding-plan (connect Z.ai: enter your API key)",
        `create: ${configPath}`,
        "Dry run: nothing was run or written.",
      ]),
    );
    expect(prompts.outroCalls).toEqual(["Dry run complete"]);
    expect(commandsRun(runOpencode)).toEqual([
      ["auth list --format json", false],
      ["plugin list", false],
    ]);
    expect(prompts.calls.some((call) => call.kind === "confirm")).toBe(false);
    expect(existsSync(configPath)).toBe(false);
  });

  it.each([CONNECT_MESSAGE, COMPANION_MESSAGE])(
    "cancelling at %s leaves nothing run or written",
    async (message) => {
      const prompts = createPrompts({
        manualProviders: ["zai", "qwen-code"],
        answers: { [COMPANION_MESSAGE]: [[]], [CONNECT_MESSAGE]: [[]], [message]: [CANCEL] },
      });
      const runOpencode = createRunner({ connected: [] });

      const code = await runInitInstaller({ cwd: tempDir, prompts: prompts as any, runOpencode });

      expect(code).toBe(0);
      expect(prompts.outroCalls).toEqual(["Cancelled"]);
      expect(commandsRun(runOpencode).map(([command]) => command)).toEqual([
        "auth list --format json",
        "plugin list",
      ]);
      expect(existsSync(configPath)).toBe(false);
    },
  );

  it("checks every provider with a V2 integration in auto mode", async () => {
    const prompts = createPrompts({
      mode: "auto",
      answers: { [COMPANION_MESSAGE]: [[]], [CONNECT_MESSAGE]: [[]] },
    });
    const runOpencode = createRunner({ connected: ["openai"] });

    const code = await runInitInstaller({
      cwd: tempDir,
      prompts: prompts as any,
      runOpencode,
      hasAntigravityAccounts: async () => false,
    });

    expect(code).toBe(0);
    expect(prompts.info).toEqual(
      expect.arrayContaining(["  OpenAI: connected (openai)", "  Synthetic: not connected (synthetic)"]),
    );
    expect(prompts.info.some((line) => line.startsWith("  Crof:"))).toBe(false);
    const connectCall = prompts.calls.find((call) => call.message === CONNECT_MESSAGE);
    const values = (connectCall?.options as { value: string }[]).map((option) => option.value);
    expect(values).not.toContain("openai");
    expect(values).toEqual(expect.arrayContaining(["anthropic", "copilot", "zai", "alibaba-coding-plan"]));
    expect(commandsRun(runOpencode).filter(([command]) => command.startsWith("auth login"))).toEqual([]);
  });

  it("continues without the connection step when opencode auth list fails", async () => {
    const prompts = createPrompts({ manualProviders: ["zai"] });
    const runOpencode = createRunner({
      authList: { kind: "exited", code: 4, stdout: "", stderr: "service down\n" },
    });

    const code = await runInitInstaller({ cwd: tempDir, prompts: prompts as any, runOpencode });

    expect(code).toBe(0);
    expect(prompts.info).toEqual(
      expect.arrayContaining([
        "Could not check OpenCode connections: `opencode auth list --format json` failed with exit code 4. service down",
      ]),
    );
    expect(prompts.calls.some((call) => call.message === CONNECT_MESSAGE)).toBe(false);
    expect(existsSync(configPath)).toBe(true);
  });
});
