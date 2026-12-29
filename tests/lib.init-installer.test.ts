import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJsonOrJsonc } from "../src/lib/jsonc.js";

import {
  applyInitInstallerPlan,
  planInitInstaller,
  runInitInstaller,
} from "../src/lib/init-installer.js";
import type { OpencodeRunner } from "../src/lib/opencode-cli.js";

function readJson(path: string): any {
  const content = readFileSync(path, "utf8");
  return parseJsonOrJsonc(content, path.endsWith(".jsonc"));
}

function createPromptStub(params: {
  selectValues?: unknown[];
  multiselectValues?: unknown[];
  confirmValues?: unknown[];
}) {
  const selectValues = [...(params.selectValues ?? [])];
  const multiselectValues = [...(params.multiselectValues ?? [])];
  const confirmValues = [...(params.confirmValues ?? [])];
  const selectCalls: { message: string; options: unknown[] }[] = [];
  const multiselectCalls: { message: string; required?: boolean; options: unknown[] }[] = [];
  const outroCalls: string[] = [];
  const infoCalls: string[] = [];
  const successCalls: string[] = [];
  const errorCalls: string[] = [];

  return {
    intro: () => {},
    outro: (message: string) => {
      outroCalls.push(message);
    },
    select: async (options: { message: string; options: unknown[] }) => {
      selectCalls.push(options);
      return selectValues.shift();
    },
    multiselect: async (options: { message: string; required?: boolean; options: unknown[] }) => {
      multiselectCalls.push(options);
      return multiselectValues.shift();
    },
    confirm: async () => confirmValues.shift(),
    isCancel: (value: unknown) => value === Symbol.for("cancel"),
    log: {
      info: (message: string) => {
        infoCalls.push(message);
      },
      success: (message: string) => {
        successCalls.push(message);
      },
      error: (message: string) => {
        errorCalls.push(message);
      },
    },
    selectCalls,
    multiselectCalls,
    outroCalls,
    infoCalls,
    successCalls,
    errorCalls,
  };
}

function okRunner() {
  return vi
    .fn<OpencodeRunner>()
    .mockResolvedValue({ kind: "exited", code: 0, stdout: "Installed status-provider\n", stderr: "" });
}

const TOAST_PROMPTS = {
  selectValues: ["project", "auto", "singleWindow", "remaining", "yes"],
  multiselectValues: [["toast"]],
};

describe("init installer planning and merge behavior", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "status-provider-init-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("plans only the plugin's own config at the worktree root and never edits opencode.json or tui.json", async () => {
    const projectDir = join(tempDir, "project");
    const nestedDir = join(projectDir, "packages", "feature");
    mkdirSync(join(projectDir, ".git"), { recursive: true });
    mkdirSync(nestedDir, { recursive: true });

    const plan = await planInitInstaller({
      cwd: nestedDir,
      selections: {
        scope: "project",
        statusUi: ["toast", "sidebar"],
        providerMode: "manual",
        manualProviders: ["openai", "anthropic"],
        formatStyle: "allWindows",
        percentDisplayMode: "used",
        showSessionTokens: false,
      },
    });

    expect(plan.baseDir).toBe(projectDir);
    expect(plan.edits.map((edit) => edit.kind)).toEqual(["status"]);
    expect(plan.pluginCommand).toEqual(["plugin", "add", "status-provider"]);
    expect(plan.summaryLines).toContain(
      "run: opencode plugin add status-provider (registers the plugin in the global OpenCode config)",
    );
    expect(plan.quickSetupNotes).toEqual([
      {
        providerId: "anthropic",
        label: "Anthropic",
        anchor: "anthropic-quick-setup",
      },
    ]);

    const result = await applyInitInstallerPlan(plan);
    expect(result.writtenPaths).toEqual([join(projectDir, "status-provider", "config.json")]);
    expect(existsSync(join(projectDir, "opencode.json"))).toBe(false);
    expect(existsSync(join(projectDir, "tui.json"))).toBe(false);

    const statusConfig = readJson(join(projectDir, "status-provider", "config.json"));
    expect(statusConfig).toMatchObject({
      enableToast: true,
      enabledProviders: ["openai", "anthropic"],
      formatStyle: "allWindows",
      percentDisplayMode: "used",
      showSessionTokens: false,
      tuiSidebarPanel: { enabled: true },
    });
  });

  it("leaves existing opencode.json and tui.json untouched", async () => {
    const projectDir = join(tempDir, "project");
    mkdirSync(projectDir, { recursive: true });
    const opencodeRaw = JSON.stringify({ plugin: { bad: true } });
    const tuiRaw = JSON.stringify({ plugin: ["status-provider"] });
    writeFileSync(join(projectDir, "opencode.json"), opencodeRaw, "utf8");
    writeFileSync(join(projectDir, "tui.json"), tuiRaw, "utf8");

    const plan = await planInitInstaller({
      cwd: projectDir,
      selections: {
        scope: "project",
        statusUi: ["sidebar"],
        providerMode: "auto",
        manualProviders: [],
        formatStyle: "singleWindow",
        percentDisplayMode: "remaining",
        showSessionTokens: true,
      },
    });
    await applyInitInstallerPlan(plan);

    expect(readFileSync(join(projectDir, "opencode.json"), "utf8")).toBe(opencodeRaw);
    expect(readFileSync(join(projectDir, "tui.json"), "utf8")).toBe(tuiRaw);
  });

  it("adds the plugin-owned status config keys for a fresh sidebar install", async () => {
    const projectDir = join(tempDir, "project");
    mkdirSync(projectDir, { recursive: true });

    const plan = await planInitInstaller({
      cwd: projectDir,
      selections: {
        scope: "project",
        statusUi: ["sidebar"],
        providerMode: "manual",
        manualProviders: ["cursor", "opencode-go"],
        formatStyle: "singleWindow",
        percentDisplayMode: "remaining",
        showSessionTokens: false,
      },
    });

    const statusEdit = plan.edits.find((edit) => edit.kind === "status");
    expect(statusEdit?.addedKeys).toEqual(
      expect.arrayContaining([
        "status-provider/config.json",
        "statusProvider.enableToast",
        "statusProvider.showSessionTokens",
        "statusProvider.enabledProviders",
        "statusProvider.formatStyle",
        "statusProvider.percentDisplayMode",
        "statusProvider.tuiSidebarPanel.enabled",
      ]),
    );
    expect(statusEdit?.updatedKeys).toEqual([]);
    expect(statusEdit?.skippedValues).toEqual([]);
    expect(plan.summaryLines).not.toContain("Compact status mode: Home bottom + session prompt");

    await applyInitInstallerPlan(plan);

    const statusConfig = readJson(join(projectDir, "status-provider", "config.json"));
    expect(statusConfig).toMatchObject({
      formatStyle: "singleWindow",
      percentDisplayMode: "remaining",
      enableToast: false,
      showSessionTokens: false,
      enabledProviders: ["cursor", "opencode-go"],
      tuiSidebarPanel: { enabled: true },
    });
    expect(statusConfig.tuiCompactStatus).toBeUndefined();
  });

  it("writes compact TUI config when compact status is selected", async () => {
    const projectDir = join(tempDir, "project");
    mkdirSync(projectDir, { recursive: true });

    const plan = await planInitInstaller({
      cwd: projectDir,
      selections: {
        scope: "project",
        statusUi: ["sidebar", "compact_status"],
        providerMode: "auto",
        manualProviders: [],
        formatStyle: "singleWindow",
        percentDisplayMode: "remaining",
        showSessionTokens: true,
      },
    });

    expect(plan.summaryLines).toContain("Status UI: Sidebar + Compact status");
    expect(plan.summaryLines).toContain("Compact status mode: Home bottom + session prompt");

    await applyInitInstallerPlan(plan);

    const statusConfig = readJson(join(projectDir, "status-provider", "config.json"));
    expect(statusConfig.tuiSidebarPanel).toEqual({ enabled: true });
    expect(statusConfig.tuiCompactStatus).toEqual({
      enabled: true,
      homeBottom: true,
      sessionPrompt: true,
      suppressWhenNativeProviderStatus: true,
    });
  });

  it("keeps compact-only selection independent from sidebar", async () => {
    const projectDir = join(tempDir, "project");
    mkdirSync(projectDir, { recursive: true });

    const plan = await planInitInstaller({
      cwd: projectDir,
      selections: {
        scope: "project",
        statusUi: ["compact_status"],
        providerMode: "auto",
        manualProviders: [],
        formatStyle: "singleWindow",
        percentDisplayMode: "remaining",
        showSessionTokens: true,
      },
    });

    expect(plan.selections.statusUi).toEqual(["compact_status"]);
    expect(plan.summaryLines).toContain("Status UI: Compact status");

    await applyInitInstallerPlan(plan);

    const statusConfig = readJson(join(projectDir, "status-provider", "config.json"));
    expect(statusConfig.enableToast).toBe(false);
    expect(statusConfig.tuiSidebarPanel).toEqual({ enabled: false });
    expect(statusConfig.tuiCompactStatus).toEqual({
      enabled: true,
      homeBottom: true,
      sessionPrompt: true,
      suppressWhenNativeProviderStatus: true,
    });
  });

  it("updates existing sidebar enabled value for compact-only selection", async () => {
    const projectDir = join(tempDir, "project");
    mkdirSync(join(projectDir, "status-provider"), { recursive: true });
    writeFileSync(
      join(projectDir, "status-provider", "config.json"),
      JSON.stringify({
        enableToast: false,
        enabledProviders: "auto",
        formatStyle: "singleWindow",
        percentDisplayMode: "remaining",
        showSessionTokens: true,
        tuiSidebarPanel: {
          enabled: true,
        },
      }),
      "utf8",
    );

    const plan = await planInitInstaller({
      cwd: projectDir,
      selections: {
        scope: "project",
        statusUi: ["compact_status"],
        providerMode: "auto",
        manualProviders: [],
        formatStyle: "singleWindow",
        percentDisplayMode: "remaining",
        showSessionTokens: true,
      },
    });

    const statusEdit = plan.edits.find((edit) => edit.kind === "status");
    expect(statusEdit?.updatedKeys).toContain("statusProvider.tuiSidebarPanel.enabled");
    expect(statusEdit?.skippedValues).not.toContain(
      "statusProvider.tuiSidebarPanel.enabled preserved existing value",
    );

    await applyInitInstallerPlan(plan);

    const statusConfig = readJson(join(projectDir, "status-provider", "config.json"));
    expect(statusConfig.tuiSidebarPanel).toEqual({ enabled: false });
    expect(statusConfig.tuiCompactStatus).toMatchObject({ enabled: true });
  });

  it("normalizes empty and mixed none status UI choices defensively", async () => {
    const emptyPlan = await planInitInstaller({
      cwd: tempDir,
      selections: {
        scope: "project",
        statusUi: [],
        providerMode: "auto",
        manualProviders: [],
        formatStyle: "singleWindow",
        percentDisplayMode: "remaining",
        showSessionTokens: true,
      },
    });
    expect(emptyPlan.selections.statusUi).toEqual(["none"]);
    expect(emptyPlan.edits.map((edit) => edit.kind)).toEqual(["status"]);

    const mixedNonePlan = await planInitInstaller({
      cwd: tempDir,
      selections: {
        scope: "project",
        statusUi: ["none", "toast", "sidebar"],
        providerMode: "auto",
        manualProviders: [],
        formatStyle: "singleWindow",
        percentDisplayMode: "remaining",
        showSessionTokens: true,
      },
    });
    expect(mixedNonePlan.selections.statusUi).toEqual(["toast", "sidebar"]);
    expect(mixedNonePlan.summaryLines).toContain("Status UI: Toast + Sidebar");
  });

  it("normalizes legacy status UI strings defensively", async () => {
    const projectDir = join(tempDir, "project");
    mkdirSync(projectDir, { recursive: true });

    const plan = await planInitInstaller({
      cwd: projectDir,
      selections: {
        scope: "project",
        statusUi: "toast_sidebar",
        providerMode: "auto",
        manualProviders: [],
        formatStyle: "singleWindow",
        percentDisplayMode: "remaining",
        showSessionTokens: true,
      } as any,
    });

    expect(plan.selections.statusUi).toEqual(["toast", "sidebar"]);

    await applyInitInstallerPlan(plan);

    const statusConfig = readJson(join(projectDir, "status-provider", "config.json"));
    expect(statusConfig.enableToast).toBe(true);
  });

  it("maps legacy compact session-prompt selection to plugin-owned compact config", async () => {
    const projectDir = join(tempDir, "project");
    mkdirSync(projectDir, { recursive: true });

    const plan = await planInitInstaller({
      cwd: projectDir,
      selections: {
        scope: "project",
        statusUi: ["toast", "sidebar"],
        providerMode: "auto",
        manualProviders: [],
        formatStyle: "singleWindow",
        percentDisplayMode: "remaining",
        showSessionTokens: true,
        tuiCompactStatus: "home_bottom_session_prompt",
      } as any,
    });

    expect(plan.summaryLines).toContain("Compact status mode: Home bottom + session prompt");

    await applyInitInstallerPlan(plan);

    const statusConfig = readJson(join(projectDir, "status-provider", "config.json"));
    expect(statusConfig.tuiCompactStatus.sessionPrompt).toBe(true);
  });

  it("updates installer-owned compact config values and preserves custom fields", async () => {
    const projectDir = join(tempDir, "project");
    mkdirSync(join(projectDir, "status-provider"), { recursive: true });
    writeFileSync(
      join(projectDir, "status-provider", "config.json"),
      JSON.stringify({
        enableToast: false,
        enabledProviders: "auto",
        formatStyle: "singleWindow",
        percentDisplayMode: "remaining",
        showSessionTokens: true,
        tuiSidebarPanel: {
          enabled: false,
        },
        tuiCompactStatus: {
          enabled: false,
          sessionPrompt: false,
          maxWidth: 40,
        },
      }),
      "utf8",
    );

    const plan = await planInitInstaller({
      cwd: projectDir,
      selections: {
        scope: "project",
        statusUi: ["toast", "sidebar", "compact_status"],
        providerMode: "auto",
        manualProviders: [],
        formatStyle: "singleWindow",
        percentDisplayMode: "remaining",
        showSessionTokens: true,
      },
    });

    const statusEdit = plan.edits.find((edit) => edit.kind === "status");
    expect(statusEdit?.addedKeys).toEqual(
      expect.arrayContaining([
        "statusProvider.tuiCompactStatus.homeBottom",
        "statusProvider.tuiCompactStatus.suppressWhenNativeProviderStatus",
      ]),
    );
    expect(statusEdit?.updatedKeys).toEqual(
      expect.arrayContaining([
        "statusProvider.enableToast",
        "statusProvider.tuiSidebarPanel.enabled",
        "statusProvider.tuiCompactStatus.enabled",
        "statusProvider.tuiCompactStatus.sessionPrompt",
      ]),
    );

    await applyInitInstallerPlan(plan);

    const statusConfig = readJson(join(projectDir, "status-provider", "config.json"));
    expect(statusConfig.enableToast).toBe(true);
    expect(statusConfig.tuiSidebarPanel).toEqual({ enabled: true });
    expect(statusConfig.tuiCompactStatus).toEqual({
      enabled: true,
      sessionPrompt: true,
      maxWidth: 40,
      homeBottom: true,
      suppressWhenNativeProviderStatus: true,
    });
  });

  it("disables deselected existing UI surfaces without adding compact safety fields", async () => {
    const projectDir = join(tempDir, "project");
    mkdirSync(join(projectDir, "status-provider"), { recursive: true });
    writeFileSync(
      join(projectDir, "status-provider", "config.json"),
      JSON.stringify({
        enableToast: true,
        enabledProviders: "auto",
        formatStyle: "singleWindow",
        percentDisplayMode: "remaining",
        showSessionTokens: true,
        tuiSidebarPanel: {
          enabled: true,
        },
        tuiCompactStatus: {
          enabled: true,
          sessionPrompt: true,
        },
      }),
      "utf8",
    );

    const plan = await planInitInstaller({
      cwd: projectDir,
      selections: {
        scope: "project",
        statusUi: ["none"],
        providerMode: "auto",
        manualProviders: [],
        formatStyle: "singleWindow",
        percentDisplayMode: "remaining",
        showSessionTokens: true,
      },
    });

    await applyInitInstallerPlan(plan);

    const statusConfig = readJson(join(projectDir, "status-provider", "config.json"));
    expect(statusConfig.enableToast).toBe(false);
    expect(statusConfig.tuiSidebarPanel).toEqual({ enabled: false });
    expect(statusConfig.tuiCompactStatus).toEqual({
      enabled: false,
      sessionPrompt: true,
    });
  });

  it("tolerates legacy compact status without adding sidebar intent", async () => {
    const projectDir = join(tempDir, "project");
    mkdirSync(projectDir, { recursive: true });

    const plan = await planInitInstaller({
      cwd: projectDir,
      selections: {
        scope: "project",
        statusUi: ["toast"],
        providerMode: "auto",
        manualProviders: [],
        formatStyle: "singleWindow",
        percentDisplayMode: "remaining",
        showSessionTokens: true,
        tuiCompactStatus: "home_bottom",
      } as any,
    });

    expect(plan.selections.statusUi).toEqual(["toast", "compact_status"]);
    expect(plan.edits.map((edit) => edit.kind)).toEqual(["status"]);
  });

  it("registers the plugin via opencode plugin add and writes the status config", async () => {
    const prompts = createPromptStub({
      selectValues: ["project", "auto", "singleWindow", "remaining", "yes"],
      multiselectValues: [["sidebar", "compact_status"]],
      confirmValues: [true],
    });
    const runOpencode = okRunner();

    const code = await runInitInstaller({
      cwd: tempDir,
      prompts: prompts as any,
      runOpencode,
    });

    expect(code).toBe(0);
    // Read-only checks (auth list, plugin list) run before the confirmation; the only
    // mutating command for an auto-mode run with nothing chosen is the plugin registration.
    expect(runOpencode.mock.calls.map((call) => call[0])).toEqual([
      ["auth", "list", "--format", "json"],
      ["plugin", "list"],
      ["plugin", "add", "status-provider"],
    ]);
    expect(prompts.successCalls).toContain(
      "Registered status-provider with `opencode plugin add status-provider`",
    );
    expect(prompts.successCalls).toContain(
      `Wrote ${join(tempDir, "status-provider", "config.json")}`,
    );
    expect(prompts.outroCalls).toContain(
      "Status init complete — if this helps, stars are appreciated: https://github.com/MrDyslexia/status-provider",
    );
    expect(existsSync(join(tempDir, "opencode.json"))).toBe(false);
    expect(existsSync(join(tempDir, "tui.json"))).toBe(false);
    expect(prompts.multiselectCalls[0]).toMatchObject({
      message: "Status UI",
      required: true,
    });
    expect(prompts.multiselectCalls[0]?.options).toEqual([
      { label: "Toast", value: "toast", hint: "popup status summaries after idle/question/compact events" },
      { label: "Sidebar panel", value: "sidebar", hint: "full Status panel in the OpenCode session sidebar" },
      { label: "Compact status line", value: "compact_status", hint: "short status summary in the TUI status area" },
      { label: "Terminal/slash commands only", value: "none", hint: "no toast, sidebar, or compact status UI" },
    ]);
    const sessionTokenCall = prompts.selectCalls.find((call) => call.message === "Session token details");
    expect(sessionTokenCall?.options).toEqual([
      { label: "Hide session tokens", value: "no", hint: "keep status output shorter" },
      { label: "Show session tokens", value: "yes", hint: "include current session input/output token counts when available" },
    ]);
    const statusConfig = readJson(join(tempDir, "status-provider", "config.json"));
    expect(statusConfig.tuiSidebarPanel).toEqual({ enabled: true });
    expect(statusConfig.tuiCompactStatus).toMatchObject({
      enabled: true,
      homeBottom: true,
      sessionPrompt: true,
      suppressWhenNativeProviderStatus: true,
    });
  });

  it("fails clearly without writing anything when opencode is missing", async () => {
    const prompts = createPromptStub({ ...TOAST_PROMPTS, confirmValues: [true] });
    const runOpencode = vi.fn<OpencodeRunner>().mockResolvedValue({ kind: "missing" });

    const code = await runInitInstaller({ cwd: tempDir, prompts: prompts as any, runOpencode });

    expect(code).toBe(1);
    expect(prompts.errorCalls).toEqual([
      "OpenCode CLI (`opencode`) was not found on PATH. Install OpenCode V2 and try again.",
    ]);
    expect(prompts.outroCalls).toEqual(["Status init failed"]);
    expect(existsSync(join(tempDir, "status-provider", "config.json"))).toBe(false);
  });

  it("surfaces the exit code and stderr of a failing opencode plugin add without writing", async () => {
    const prompts = createPromptStub({ ...TOAST_PROMPTS, confirmValues: [true] });
    const runOpencode = vi
      .fn<OpencodeRunner>()
      .mockResolvedValue({ kind: "exited", code: 5, stdout: "", stderr: "registry unreachable\n" });

    const code = await runInitInstaller({ cwd: tempDir, prompts: prompts as any, runOpencode });

    expect(code).toBe(1);
    expect(prompts.errorCalls).toEqual([
      "`opencode plugin add status-provider` failed with exit code 5.",
      "registry unreachable",
    ]);
    expect(prompts.outroCalls).toEqual(["Status init failed"]);
    expect(existsSync(join(tempDir, "status-provider", "config.json"))).toBe(false);
  });

  it("returns zero without changing OpenCode when the user cancels before applying changes", async () => {
    const prompts = createPromptStub({ ...TOAST_PROMPTS, confirmValues: [false] });
    const runOpencode = okRunner();

    const code = await runInitInstaller({ cwd: tempDir, prompts: prompts as any, runOpencode });

    expect(code).toBe(0);
    expect(runOpencode.mock.calls.map((call) => call[0])).toEqual([
      ["auth", "list", "--format", "json"],
      ["plugin", "list"],
    ]);
    expect(existsSync(join(tempDir, "status-provider", "config.json"))).toBe(false);
  });

  it("returns one when planning fails after prompt collection", async () => {
    const projectDir = join(tempDir, "project");
    mkdirSync(join(projectDir, "status-provider"), { recursive: true });
    writeFileSync(join(projectDir, "status-provider", "config.json"), "[1, 2]", "utf8");
    const prompts = createPromptStub(TOAST_PROMPTS);
    const runOpencode = okRunner();

    const code = await runInitInstaller({ cwd: projectDir, prompts: prompts as any, runOpencode });

    expect(code).toBe(1);
    expect(prompts.errorCalls).toEqual(["Existing config root must be a JSON object."]);
    expect(runOpencode).not.toHaveBeenCalled();
  });
});
