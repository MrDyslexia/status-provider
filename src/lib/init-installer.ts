import { existsSync } from "fs";
import { readFile } from "fs/promises";
import { basename } from "path";

import { writeJsonAtomic } from "./atomic-json.js";
import { dedupeNonEmptyStrings, findGitWorktreeRoot } from "./config-file-utils.js";
import { parseJsonOrJsonc } from "./jsonc.js";
import {
  createOpencodeRunner,
  describeOpencodeFailure,
  formatOpencodeCommand,
  OPENCODE_MISSING_MESSAGE,
  type OpencodeRunner,
} from "./opencode-cli.js";
import { AUTH_LIST_ARGS, parseAuthList } from "./cli-show.js";
import { getOpencodeRuntimeDirCandidates } from "./opencode-runtime-paths.js";
import { getProviderIntegration, PROVIDER_INTEGRATIONS, type ProviderIntegration } from "./provider-integrations.js";
import {
  STATUS_PROVIDER_SHAPES,
  getStatusProviderDisplayLabel,
  normalizeStatusProviderId,
} from "./provider-metadata.js";
import {
  getStatusFormatStyleLabel,
  isStatusFormatStyle,
  resolveStatusFormatStyle,
  type CanonicalStatusFormatStyle,
} from "./status-format-style.js";
import { getStatusProviderConfigPath, STATUS_PROVIDER_CONFIG_RELATIVE_PATH } from "./config.js";
import type { StatusProviderConfig } from "./types.js";

const STATUS_PLUGIN_SPEC = "status-provider";
/** OpenCode V2 registers plugins globally through its own CLI instead of config edits. */
const PLUGIN_ADD_ARGS = ["plugin", "add", STATUS_PLUGIN_SPEC] as const;
const PLUGIN_LIST_ARGS = ["plugin", "list"] as const;
const CONNECT_PROMPT_MESSAGE = "Connect providers now? (opencode auth login)";
const COMPANION_PROMPT_MESSAGE = "Install companion plugins now? (opencode plugin add)";
const FAILED_SETUP_CONTINUE_MESSAGE =
  "Some setup commands failed. Write status-provider/config.json anyway?";
const GITHUB_REPO_URL = "https://github.com/MrDyslexia/status-provider";
const GITHUB_STAR_NOTE = `if this helps, stars are appreciated: ${GITHUB_REPO_URL}`;

export type InitInstallerScope = "project" | "global";
export type InitStatusUiChoice = "toast" | "sidebar" | "compact_status" | "none";
export type InitStatusUi = readonly InitStatusUiChoice[];
export type InitProviderMode = "auto" | "manual";
type InitTuiCompactStatusMode = "off" | "home_bottom" | "home_bottom_session_prompt";

type LegacyInitStatusUi = "toast" | "sidebar" | "toast_sidebar" | "none";
type LegacyInitInstallerSelectionsInput = Omit<InitInstallerSelections, "statusUi"> & {
  statusUi?: InitStatusUi | LegacyInitStatusUi;
  tuiCompactStatus?: InitTuiCompactStatusMode;
};

export interface InitInstallerSelections {
  scope: InitInstallerScope;
  statusUi: InitStatusUi;
  providerMode: InitProviderMode;
  manualProviders: string[];
  formatStyle: CanonicalStatusFormatStyle;
  percentDisplayMode: StatusProviderConfig["percentDisplayMode"];
  showSessionTokens: boolean;
}

/** Provider setup chosen during `init` (OpenCode V2 connections and companion plugins). */
export interface InitProviderSetup {
  /** Companion plugins to install with `opencode plugin add <package>`. */
  companionPlugins: { providerId: string; package: string }[];
  /** Integrations to connect with `opencode auth login <integration>`. */
  logins: { integrationID: string; providerIds: string[]; hint?: string }[];
  /** Providers already connected (and with their companion plugin installed). */
  readyProviderIds: string[];
}

export interface InitInstallerCommand {
  args: string[];
  providerIds: string[];
  hint?: string;
}

export interface InitInstallerQuickSetupNote {
  providerId: string;
  label: string;
  anchor: string;
}

export interface PlannedConfigEdit {
  kind: "status";
  path: string;
  existed: boolean;
  changed: boolean;
  addedKeys: string[];
  updatedKeys: string[];
  skippedValues: string[];
  warnings: string[];
  nextData?: Record<string, unknown>;
  plannedData?: Record<string, unknown>;
}

export interface InitInstallerPlan {
  selections: InitInstallerSelections;
  baseDir: string;
  /** Arguments for `opencode` that register the plugin (OpenCode V2). */
  pluginCommand: string[];
  /** `opencode plugin add <package>` for companion plugins, run after `pluginCommand`. */
  companionCommands: InitInstallerCommand[];
  /** `opencode auth login <integration>` commands, run interactively after the plugins. */
  loginCommands: InitInstallerCommand[];
  edits: PlannedConfigEdit[];
  warnings: string[];
  quickSetupNotes: InitInstallerQuickSetupNote[];
  summaryLines: string[];
}

export interface ApplyInitInstallerPlanResult {
  writtenPaths: string[];
  unchangedPaths: string[];
}

export class InitInstallerError extends Error {
  constructor(
    message: string,
    readonly details?: {
      path?: string;
      writtenPaths?: string[];
    },
  ) {
    super(message);
    this.name = "InitInstallerError";
  }
}

type JsonObject = Record<string, unknown>;

type PromptOption = {
  label: string;
  value: string;
  hint?: string;
};

type NormalizedStatusUiIntent = {
  choices: InitStatusUiChoice[];
  enableToast: boolean;
  enableSidebarPanel: boolean;
  enableCompactStatus: boolean;
};

type PromptAdapter = {
  intro: (message: string) => void;
  outro: (message: string) => void;
  select: (options: { message: string; options: PromptOption[] }) => Promise<unknown>;
  multiselect: (options: {
    message: string;
    required?: boolean;
    options: PromptOption[];
  }) => Promise<unknown>;
  confirm: (options: { message: string; initialValue?: boolean }) => Promise<unknown>;
  isCancel: (value: unknown) => boolean;
  log: {
    info: (message: string) => void;
    success: (message: string) => void;
    error: (message: string) => void;
  };
};

function isPlainObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOwnKey<T extends object>(value: T, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function jsonEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

const STATUS_UI_CHOICE_ORDER: InitStatusUiChoice[] = [
  "toast",
  "sidebar",
  "compact_status",
  "none",
];

function normalizeStatusUiIntent(selections: InitInstallerSelections): NormalizedStatusUiIntent {
  const legacySelections = selections as LegacyInitInstallerSelectionsInput;
  const statusUi = legacySelections.statusUi ?? [];
  const rawChoices = Array.isArray(statusUi)
    ? statusUi
    : statusUi === "toast_sidebar"
      ? ["toast", "sidebar"]
      : [statusUi];
  const seen = new Set<InitStatusUiChoice>();

  for (const rawChoice of rawChoices) {
    if (typeof rawChoice !== "string" || !STATUS_UI_CHOICE_ORDER.includes(rawChoice as InitStatusUiChoice)) {
      throw new InitInstallerError(`Unknown Status UI option: ${String(rawChoice)}`);
    }
    seen.add(rawChoice as InitStatusUiChoice);
  }

  const legacyCompactMode = legacySelections.tuiCompactStatus;
  if (legacyCompactMode !== undefined && legacyCompactMode !== "off") {
    if (legacyCompactMode !== "home_bottom" && legacyCompactMode !== "home_bottom_session_prompt") {
      throw new InitInstallerError(`Unknown Compact TUI status: ${String(legacyCompactMode)}`);
    }
    seen.delete("none");
    seen.add("compact_status");
  }

  let choices = STATUS_UI_CHOICE_ORDER.filter((choice) => seen.has(choice));
  if (choices.length === 0) {
    choices = ["none"];
  } else if (choices.length > 1 && choices.includes("none")) {
    choices = choices.filter((choice) => choice !== "none");
  }

  const enableSidebarPanel = choices.includes("sidebar");
  const enableCompactStatus = choices.includes("compact_status");

  return {
    choices,
    enableToast: choices.includes("toast"),
    enableSidebarPanel,
    enableCompactStatus,
  };
}

function getUiLabel(choices: readonly InitStatusUiChoice[]): string {
  const labels = choices.map((choice) => {
    if (choice === "toast") return "Toast";
    if (choice === "sidebar") return "Sidebar";
    if (choice === "compact_status") return "Compact status";
    return "None";
  });
  return labels.join(" + ");
}

function getProviderModeLabel(mode: InitProviderMode): string {
  return mode === "manual" ? "Manual" : "Auto-detect";
}

function getPercentDisplayModeLabel(mode: StatusProviderConfig["percentDisplayMode"]): string {
  return mode === "used" ? "Used" : "Remaining";
}

function getTuiCompactStatusLabel(mode: InitTuiCompactStatusMode): string {
  if (mode === "home_bottom") return "Home bottom only";
  if (mode === "home_bottom_session_prompt") return "Home bottom + session prompt";
  return "Off";
}

function resolveRequestedProviders(selections: InitInstallerSelections): string[] | "auto" {
  if (selections.providerMode === "auto") {
    return "auto";
  }

  const normalized = dedupeNonEmptyStrings(
    selections.manualProviders
      .map((providerId) => normalizeStatusProviderId(providerId))
      .filter((providerId) => STATUS_PROVIDER_SHAPES.some((shape) => shape.id === providerId)),
  );

  if (normalized.length === 0) {
    throw new InitInstallerError("Manual provider mode requires at least one supported provider.");
  }

  return normalized;
}

function pickFormatStyleToWrite(params: {
  statusProvider: JsonObject;
  selectedFormatStyle: CanonicalStatusFormatStyle;
}): CanonicalStatusFormatStyle {
  if (isStatusFormatStyle(params.statusProvider.toastStyle)) {
    return resolveStatusFormatStyle(params.statusProvider.toastStyle);
  }

  return params.selectedFormatStyle;
}

function pushSkippedIfChanged(
  edit: PlannedConfigEdit,
  pathLabel: string,
  existingValue: unknown,
  desiredValue: unknown,
): void {
  if (!jsonEqual(existingValue, desiredValue)) {
    edit.skippedValues.push(`${pathLabel} preserved existing value`);
  }
}

function addSettingIfMissing(
  target: JsonObject,
  key: string,
  value: unknown,
  pathLabel: string,
  edit: PlannedConfigEdit,
): void {
  if (!hasOwnKey(target, key)) {
    target[key] = value;
    edit.changed = true;
    edit.addedKeys.push(pathLabel);
    return;
  }

  pushSkippedIfChanged(edit, pathLabel, target[key], value);
}

function setInstallerOwnedSetting(
  target: JsonObject,
  key: string,
  value: unknown,
  pathLabel: string,
  edit: PlannedConfigEdit,
): void {
  if (!hasOwnKey(target, key)) {
    target[key] = value;
    edit.changed = true;
    edit.addedKeys.push(pathLabel);
    return;
  }

  if (!jsonEqual(target[key], value)) {
    target[key] = value;
    edit.changed = true;
    edit.updatedKeys.push(pathLabel);
  }
}

function planTuiSidebarPanelConfig(params: {
  statusProvider: JsonObject;
  statusUiIntent: NormalizedStatusUiIntent;
  edit: PlannedConfigEdit;
}): void {
  const pathLabel = "statusProvider.tuiSidebarPanel";
  let tuiSidebarPanel: JsonObject;
  if (!hasOwnKey(params.statusProvider, "tuiSidebarPanel")) {
    tuiSidebarPanel = {};
    params.statusProvider.tuiSidebarPanel = tuiSidebarPanel;
  } else if (isPlainObject(params.statusProvider.tuiSidebarPanel)) {
    tuiSidebarPanel = params.statusProvider.tuiSidebarPanel;
  } else {
    params.edit.warnings.push(`${pathLabel} is not an object; preserved existing value.`);
    return;
  }

  setInstallerOwnedSetting(
    tuiSidebarPanel,
    "enabled",
    params.statusUiIntent.enableSidebarPanel,
    `${pathLabel}.enabled`,
    params.edit,
  );
}

function planTuiCompactStatusConfig(params: {
  statusProvider: JsonObject;
  statusUiIntent: NormalizedStatusUiIntent;
  edit: PlannedConfigEdit;
}): void {
  const hasExistingCompactStatus = hasOwnKey(params.statusProvider, "tuiCompactStatus");
  if (!params.statusUiIntent.enableCompactStatus && !hasExistingCompactStatus) {
    return;
  }

  const pathLabel = "statusProvider.tuiCompactStatus";
  let tuiCompactStatus: JsonObject;
  if (!hasExistingCompactStatus) {
    tuiCompactStatus = {};
    params.statusProvider.tuiCompactStatus = tuiCompactStatus;
  } else if (isPlainObject(params.statusProvider.tuiCompactStatus)) {
    tuiCompactStatus = params.statusProvider.tuiCompactStatus;
  } else {
    params.edit.warnings.push(`${pathLabel} is not an object; preserved existing value.`);
    return;
  }

  setInstallerOwnedSetting(
    tuiCompactStatus,
    "enabled",
    params.statusUiIntent.enableCompactStatus,
    `${pathLabel}.enabled`,
    params.edit,
  );

  if (!params.statusUiIntent.enableCompactStatus) {
    return;
  }

  setInstallerOwnedSetting(tuiCompactStatus, "homeBottom", true, `${pathLabel}.homeBottom`, params.edit);
  setInstallerOwnedSetting(
    tuiCompactStatus,
    "sessionPrompt",
    true,
    `${pathLabel}.sessionPrompt`,
    params.edit,
  );
  setInstallerOwnedSetting(
    tuiCompactStatus,
    "suppressWhenNativeProviderStatus",
    true,
    `${pathLabel}.suppressWhenNativeProviderStatus`,
    params.edit,
  );
}

async function readExistingConfig(params: { path: string }): Promise<JsonObject> {
  try {
    const content = await readFile(params.path, "utf-8");
    const parsed = parseJsonOrJsonc(content, false);
    if (!isPlainObject(parsed)) {
      throw new InitInstallerError("Existing config root must be a JSON object.", {
        path: params.path,
      });
    }

    return parsed as JsonObject;
  } catch (error) {
    if (error instanceof InitInstallerError) {
      throw error;
    }

    throw new InitInstallerError(`Failed to parse ${basename(params.path)}.`, {
      path: params.path,
    });
  }
}

function buildQuickSetupNotes(
  selections: InitInstallerSelections,
  readyProviderIds: readonly string[] = [],
): InitInstallerQuickSetupNote[] {
  if (selections.providerMode !== "manual") {
    return [];
  }

  const requestedProviders = resolveRequestedProviders(selections);
  if (requestedProviders === "auto") {
    return [];
  }

  return requestedProviders
    .map((providerId) => STATUS_PROVIDER_SHAPES.find((shape) => shape.id === providerId))
    .filter((shape): shape is (typeof STATUS_PROVIDER_SHAPES)[number] =>
      Boolean(
        shape?.quickSetupAnchor &&
          shape.autoSetup === "needs_quick_setup" &&
          !readyProviderIds.includes(shape.id),
      ),
    )
    .map((shape) => ({
      providerId: shape.id,
      label: getStatusProviderDisplayLabel(shape.id),
      anchor: shape.quickSetupAnchor!,
    }));
}

async function planStatusConfigEdit(params: {
  selections: InitInstallerSelections;
  statusUiIntent: NormalizedStatusUiIntent;
  baseDir: string;
}): Promise<PlannedConfigEdit> {
  const path = getStatusProviderConfigPath(params.baseDir);
  const existed = existsSync(path);
  const edit: PlannedConfigEdit = {
    kind: "status",
    path,
    existed,
    changed: false,
    addedKeys: [],
    updatedKeys: [],
    skippedValues: [],
    warnings: [],
  };

  const statusProvider = existed ? await readExistingConfig({ path }) : {};

  if (!existed) {
    edit.changed = true;
    edit.addedKeys.push(STATUS_PROVIDER_CONFIG_RELATIVE_PATH);
  }

  setInstallerOwnedSetting(
    statusProvider,
    "enableToast",
    params.statusUiIntent.enableToast,
    "statusProvider.enableToast",
    edit,
  );
  addSettingIfMissing(
    statusProvider,
    "showSessionTokens",
    params.selections.showSessionTokens,
    "statusProvider.showSessionTokens",
    edit,
  );
  addSettingIfMissing(
    statusProvider,
    "enabledProviders",
    resolveRequestedProviders(params.selections),
    "statusProvider.enabledProviders",
    edit,
  );
  addSettingIfMissing(
    statusProvider,
    "formatStyle",
    pickFormatStyleToWrite({
      statusProvider,
      selectedFormatStyle: params.selections.formatStyle,
    }),
    "statusProvider.formatStyle",
    edit,
  );
  addSettingIfMissing(
    statusProvider,
    "percentDisplayMode",
    params.selections.percentDisplayMode,
    "statusProvider.percentDisplayMode",
    edit,
  );
  planTuiSidebarPanelConfig({
    statusProvider,
    statusUiIntent: params.statusUiIntent,
    edit,
  });
  planTuiCompactStatusConfig({
    statusProvider,
    statusUiIntent: params.statusUiIntent,
    edit,
  });

  edit.plannedData = statusProvider;
  if (edit.changed) {
    edit.nextData = statusProvider;
  }

  return edit;
}

function buildPlanSummary(plan: InitInstallerPlan): string[] {
  const statusUiIntent = normalizeStatusUiIntent(plan.selections);
  const lines: string[] = [
    `Scope: ${plan.selections.scope} (${plan.baseDir})`,
    `Status UI: ${getUiLabel(statusUiIntent.choices)}`,
    `Provider mode: ${getProviderModeLabel(plan.selections.providerMode)}`,
    `Status reset periods: ${getStatusFormatStyleLabel(plan.selections.formatStyle)}`,
    `Status percentage meaning: ${getPercentDisplayModeLabel(plan.selections.percentDisplayMode)}`,
    `Session token details: ${plan.selections.showSessionTokens ? "Show" : "Hide"}`,
  ];

  if (statusUiIntent.enableCompactStatus) {
    lines.push(`Compact status mode: ${getTuiCompactStatusLabel("home_bottom_session_prompt")}`);
  }

  const requestedProviders = resolveRequestedProviders(plan.selections);
  if (requestedProviders !== "auto") {
    lines.push(
      `Manual providers: ${requestedProviders.map((providerId) => getStatusProviderDisplayLabel(providerId)).join(", ")}`,
    );
  }

  lines.push(
    `run: ${formatOpencodeCommand(plan.pluginCommand)} (registers the plugin in the global OpenCode config)`,
  );
  for (const command of plan.companionCommands) {
    lines.push(
      `run: ${formatOpencodeCommand(command.args)} (companion plugin for ${formatProviderLabels(command.providerIds)})`,
    );
  }
  for (const command of plan.loginCommands) {
    lines.push(
      `run: ${formatOpencodeCommand(command.args)} (connect ${formatProviderLabels(command.providerIds)}${command.hint ? `: ${command.hint}` : ""})`,
    );
  }

  for (const edit of plan.edits) {
    const mode = !edit.existed ? "create" : edit.changed ? "update" : "unchanged";
    lines.push(`${mode}: ${edit.path}`);

    for (const key of edit.addedKeys) {
      lines.push(`  + ${key}`);
    }
    for (const key of edit.updatedKeys) {
      lines.push(`  ~ ${key}`);
    }
    for (const skipped of edit.skippedValues) {
      lines.push(`  = ${skipped}`);
    }
    for (const warning of edit.warnings) {
      lines.push(`  ! ${warning}`);
    }
  }

  if (plan.quickSetupNotes.length > 0) {
    lines.push("Quick setup reminders:");
    for (const note of plan.quickSetupNotes) {
      lines.push(`  - ${note.label}: README.md#${note.anchor}`);
    }
  }

  if (plan.warnings.length > 0) {
    lines.push("Warnings:");
    for (const warning of plan.warnings) {
      lines.push(`  ! ${warning}`);
    }
  }

  return lines;
}

export function getInstallerProviderPromptOptions(): PromptOption[] {
  return STATUS_PROVIDER_SHAPES.map((shape) => ({
    label:
      shape.autoSetup === "needs_quick_setup"
        ? `${getStatusProviderDisplayLabel(shape.id)} (quick setup)`
        : getStatusProviderDisplayLabel(shape.id),
    value: shape.id,
  }));
}

export function resolveInitInstallerBaseDir(params: {
  scope: InitInstallerScope;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): string {
  if (params.scope === "global") {
    const candidates = getOpencodeRuntimeDirCandidates({
      env: params.env,
      homeDir: params.homeDir,
    });
    return candidates.configDirs[0]!;
  }

  const cwd = params.cwd ?? process.cwd();
  return findGitWorktreeRoot(cwd) ?? cwd;
}

function formatProviderLabels(providerIds: readonly string[]): string {
  return providerIds.map((providerId) => getStatusProviderDisplayLabel(providerId)).join(", ");
}

export async function planInitInstaller(params: {
  selections: InitInstallerSelections;
  providerSetup?: InitProviderSetup;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): Promise<InitInstallerPlan> {
  const statusUiIntent = normalizeStatusUiIntent(params.selections);
  const selections: InitInstallerSelections = {
    ...params.selections,
    statusUi: statusUiIntent.choices,
    manualProviders:
      params.selections.providerMode === "manual"
        ? (resolveRequestedProviders(params.selections) as string[])
        : [],
  };
  const baseDir = resolveInitInstallerBaseDir({
    scope: selections.scope,
    cwd: params.cwd,
    env: params.env,
    homeDir: params.homeDir,
  });
  const edits = [await planStatusConfigEdit({ selections, statusUiIntent, baseDir })];

  const setup = params.providerSetup;
  const quickSetupNotes = buildQuickSetupNotes(selections, setup?.readyProviderIds);
  const warnings = edits.flatMap((edit) => edit.warnings);

  const plan: InitInstallerPlan = {
    selections,
    baseDir,
    pluginCommand: [...PLUGIN_ADD_ARGS],
    companionCommands: (setup?.companionPlugins ?? []).map((companion) => ({
      args: ["plugin", "add", companion.package],
      providerIds: [companion.providerId],
    })),
    loginCommands: (setup?.logins ?? []).map((login) => ({
      args: ["auth", "login", login.integrationID],
      providerIds: [...login.providerIds],
      ...(login.hint ? { hint: login.hint } : {}),
    })),
    edits,
    warnings,
    quickSetupNotes,
    summaryLines: [],
  };
  plan.summaryLines = buildPlanSummary(plan);
  return plan;
}

export async function applyInitInstallerPlan(
  plan: InitInstallerPlan,
): Promise<ApplyInitInstallerPlanResult> {
  const writtenPaths: string[] = [];
  const unchangedPaths: string[] = [];

  for (const edit of plan.edits) {
    if (!edit.changed || !edit.nextData) {
      unchangedPaths.push(edit.path);
      continue;
    }

    try {
      await writeJsonAtomic(edit.path, edit.nextData, { trailingNewline: true });
      writtenPaths.push(edit.path);
    } catch (error) {
      throw new InitInstallerError(`Failed writing ${edit.path}.`, {
        path: edit.path,
        writtenPaths,
      });
    }
  }

  return {
    writtenPaths,
    unchangedPaths,
  };
}

async function promptForSelections(
  prompts: PromptAdapter,
): Promise<InitInstallerSelections | null> {
  const scope = await prompts.select({
    message: "Install scope",
    options: [
      { label: "Project config", value: "project", hint: "status-provider/config.json for this repo/worktree" },
      { label: "Global OpenCode config", value: "global", hint: "status-provider/config.json in your global OpenCode config dir" },
    ],
  });
  if (prompts.isCancel(scope)) return null;

  const statusUi = await prompts.multiselect({
    message: "Status UI",
    required: true,
    options: [
      { label: "Toast", value: "toast", hint: "popup status summaries after idle/question/compact events" },
      { label: "Sidebar panel", value: "sidebar", hint: "full Status panel in the OpenCode session sidebar" },
      { label: "Compact status line", value: "compact_status", hint: "short status summary in the TUI status area" },
      { label: "Terminal/slash commands only", value: "none", hint: "no toast, sidebar, or compact status UI" },
    ],
  });
  if (prompts.isCancel(statusUi)) return null;
  if (!Array.isArray(statusUi)) {
    throw new InitInstallerError("Status UI requires selected options.");
  }

  const providerMode = await prompts.select({
    message: "Provider mode",
    options: [
      { label: "Auto-detect providers", value: "auto", hint: "recommended; use providers found in your OpenCode/auth setup" },
      { label: "Choose providers manually", value: "manual", hint: "only track the providers you select" },
    ],
  });
  if (prompts.isCancel(providerMode)) return null;

  let manualProviders: string[] = [];
  if (providerMode === "manual") {
    const selected = await prompts.multiselect({
      message: "Manual providers",
      required: true,
      options: getInstallerProviderPromptOptions(),
    });
    if (prompts.isCancel(selected)) return null;
    if (!Array.isArray(selected) || selected.length === 0) {
      throw new InitInstallerError("Manual provider mode requires at least one selected provider.");
    }
    manualProviders = selected.filter((value): value is string => typeof value === "string");
  }

  const formatStyle = await prompts.select({
    message: "Status reset periods",
    options: [
      {
        label: "All reset periods per provider (all windows; compare every tracked reset period)",
        value: "allWindows",
      },
      {
        label: "One reset period per provider (single window; best for quick status checks)",
        value: "singleWindow",
      },
    ],
  });
  if (prompts.isCancel(formatStyle)) return null;

  const percentDisplayMode = await prompts.select({
    message: "Status percentage meaning",
    options: [
      { label: "Remaining status", value: "remaining", hint: "show how much status is left" },
      { label: "Used status", value: "used", hint: "show how much status has been consumed" },
    ],
  });
  if (prompts.isCancel(percentDisplayMode)) return null;

  const showSessionTokens = await prompts.select({
    message: "Session token details",
    options: [
      { label: "Hide session tokens", value: "no", hint: "keep status output shorter" },
      { label: "Show session tokens", value: "yes", hint: "include current session input/output token counts when available" },
    ],
  });
  if (prompts.isCancel(showSessionTokens)) return null;

  return {
    scope: scope as InitInstallerScope,
    statusUi: statusUi.filter((value): value is InitStatusUiChoice => typeof value === "string"),
    providerMode: providerMode as InitProviderMode,
    manualProviders,
    formatStyle: formatStyle as CanonicalStatusFormatStyle,
    percentDisplayMode: percentDisplayMode as StatusProviderConfig["percentDisplayMode"],
    showSessionTokens: showSessionTokens === "yes",
  };
}

function getSetupCandidates(selections: InitInstallerSelections): ProviderIntegration[] {
  if (selections.providerMode === "manual") {
    return selections.manualProviders
      .map((providerId) => getProviderIntegration(providerId))
      .filter((entry): entry is ProviderIntegration => Boolean(entry));
  }
  return PROVIDER_INTEGRATIONS.filter((entry) => entry.integrationIDs || entry.companion);
}

function toStringSelection(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function isPackageListed(pluginList: string, matches: readonly string[]): boolean {
  const normalized = pluginList.replace(/\\/g, "/").toLowerCase();
  return matches.some((match) => normalized.includes(match.toLowerCase()));
}

type ProviderSetupResult =
  | { kind: "ok"; setup: InitProviderSetup }
  | { kind: "cancelled" }
  | { kind: "missing" };

/**
 * Checks provider connections (`opencode auth list`) and companion plugins
 * (`opencode plugin list`), then asks which ones to set up. Only read-only commands run
 * here; the chosen commands run after the final confirmation. Never reads credentials.
 */
async function collectProviderSetup(params: {
  prompts: PromptAdapter;
  run: OpencodeRunner;
  selections: InitInstallerSelections;
  hasAntigravityAccounts: () => Promise<boolean>;
}): Promise<ProviderSetupResult> {
  const { prompts, run, selections } = params;
  const manual = selections.providerMode === "manual";
  const candidates = getSetupCandidates(selections);
  const label = (providerId: string) => getStatusProviderDisplayLabel(providerId);

  // Connection state per provider (undefined when it could not be checked).
  const connectedProviders = new Set<string>();
  const loginOffers: ProviderIntegration[] = [];
  let connectionsKnown = false;
  if (candidates.some((entry) => entry.integrationIDs)) {
    const result = await run(AUTH_LIST_ARGS);
    if (result.kind === "missing") return { kind: "missing" };
    const integrations = result.code === 0 ? parseAuthList(result.stdout) : undefined;
    if (result.code !== 0) {
      prompts.log.info(
        `Could not check OpenCode connections: ${describeOpencodeFailure(AUTH_LIST_ARGS, result.code, result.stderr).join(" ")}`,
      );
    } else if (!integrations) {
      prompts.log.info(
        "Could not check OpenCode connections: `opencode auth list --format json` returned output that is not the expected JSON list.",
      );
    } else {
      connectionsKnown = true;
      const connectedIds = new Set(
        integrations
          .filter((integration) => integration.connections.length > 0)
          .map((integration) => integration.id.toLowerCase()),
      );
      const lines = ["Provider connections (opencode auth list):"];
      for (const entry of candidates) {
        if (!entry.integrationIDs) {
          if (manual) lines.push(`  ${label(entry.providerId)}: not applicable (${entry.notApplicableReason})`);
          continue;
        }
        const connectedId = entry.integrationIDs.find((id) => connectedIds.has(id));
        if (entry.requiresAntigravityAccounts) {
          if (await params.hasAntigravityAccounts()) {
            connectedProviders.add(entry.providerId);
            lines.push(`  ${label(entry.providerId)}: connected (antigravity-accounts.json)`);
          } else {
            loginOffers.push(entry);
            lines.push(
              `  ${label(entry.providerId)}: not connected (${entry.integrationIDs[0]}; no Antigravity accounts in antigravity-accounts.json)`,
            );
          }
          continue;
        }
        if (connectedId) {
          connectedProviders.add(entry.providerId);
          lines.push(`  ${label(entry.providerId)}: connected (${connectedId})`);
        } else {
          loginOffers.push(entry);
          lines.push(`  ${label(entry.providerId)}: not connected (${entry.integrationIDs[0]})`);
        }
      }
      for (const line of lines) prompts.log.info(line);
    }
  }

  // Companion plugins.
  const installedCompanions = new Set<string>();
  const companionOffers: ProviderIntegration[] = [];
  const companionCandidates = candidates.filter((entry) => entry.companion);
  if (companionCandidates.length > 0) {
    const result = await run(PLUGIN_LIST_ARGS);
    if (result.kind === "missing") return { kind: "missing" };
    const listed = result.code === 0 ? result.stdout : undefined;
    if (listed === undefined) {
      prompts.log.info(
        `Could not check companion plugins: ${describeOpencodeFailure(PLUGIN_LIST_ARGS, result.code, result.stderr).join(" ")}`,
      );
    }
    const lines = ["Companion plugins (opencode plugin list):"];
    for (const entry of companionCandidates) {
      const companion = entry.companion!;
      if (listed !== undefined && isPackageListed(listed, companion.matches)) {
        installedCompanions.add(entry.providerId);
        lines.push(`  ${label(entry.providerId)}: ${companion.install} installed`);
      } else {
        companionOffers.push(entry);
        lines.push(
          `  ${label(entry.providerId)}: ${companion.install} ${listed === undefined ? "status unknown" : "not installed"}`,
        );
      }
    }
    for (const line of lines) prompts.log.info(line);
  }

  let chosenCompanions: string[] = [];
  if (companionOffers.length > 0) {
    const selected = await prompts.multiselect({
      message: COMPANION_PROMPT_MESSAGE,
      required: false,
      options: companionOffers.map((entry) => ({
        label: label(entry.providerId),
        value: entry.providerId,
        hint: formatOpencodeCommand(["plugin", "add", entry.companion!.install]),
      })),
    });
    if (prompts.isCancel(selected)) return { kind: "cancelled" };
    chosenCompanions = toStringSelection(selected);
  }

  let chosenLogins: string[] = [];
  if (connectionsKnown && loginOffers.length > 0) {
    const selected = await prompts.multiselect({
      message: CONNECT_PROMPT_MESSAGE,
      required: false,
      options: loginOffers.map((entry) => ({
        label: label(entry.providerId),
        value: entry.providerId,
        hint: `${formatOpencodeCommand(["auth", "login", entry.integrationIDs![0]!])}${entry.loginHint ? ` — ${entry.loginHint}` : ""}`,
      })),
    });
    if (prompts.isCancel(selected)) return { kind: "cancelled" };
    chosenLogins = toStringSelection(selected);
  }

  const logins: InitProviderSetup["logins"] = [];
  for (const entry of loginOffers.filter((offer) => chosenLogins.includes(offer.providerId))) {
    const integrationID = entry.integrationIDs![0]!;
    const existing = logins.find((login) => login.integrationID === integrationID);
    if (existing) {
      existing.providerIds.push(entry.providerId);
      if (entry.loginHint) existing.hint = existing.hint ? `${existing.hint}; ${entry.loginHint}` : entry.loginHint;
      continue;
    }
    logins.push({
      integrationID,
      providerIds: [entry.providerId],
      ...(entry.loginHint ? { hint: entry.loginHint } : {}),
    });
  }

  return {
    kind: "ok",
    setup: {
      companionPlugins: companionOffers
        .filter((entry) => chosenCompanions.includes(entry.providerId))
        .map((entry) => ({ providerId: entry.providerId, package: entry.companion!.install })),
      logins,
      readyProviderIds: [...connectedProviders].filter((providerId) => {
        const entry = getProviderIntegration(providerId);
        return !entry?.companion || installedCompanions.has(providerId);
      }),
    },
  };
}

async function defaultHasAntigravityAccounts(): Promise<boolean> {
  const { hasAntigravityAccountsConfigured } = await import("./google.js");
  return await hasAntigravityAccountsConfigured();
}

/** Runs the companion plugin and login commands; failures are reported, never thrown. */
async function runProviderSetupCommands(
  plan: InitInstallerPlan,
  run: OpencodeRunner,
  prompts: PromptAdapter,
): Promise<boolean> {
  let failed = false;
  const reportFailure = (args: readonly string[], result: Awaited<ReturnType<OpencodeRunner>>) => {
    failed = true;
    if (result.kind === "missing") {
      prompts.log.error(OPENCODE_MISSING_MESSAGE);
      return;
    }
    for (const line of describeOpencodeFailure(args, result.code, result.stderr)) {
      prompts.log.error(line);
    }
  };

  for (const command of plan.companionCommands) {
    const result = await run(command.args);
    if (result.kind === "exited" && result.code === 0) {
      prompts.log.success(
        `Installed ${command.args[command.args.length - 1]} with \`${formatOpencodeCommand(command.args)}\``,
      );
    } else {
      reportFailure(command.args, result);
    }
  }

  for (const command of plan.loginCommands) {
    prompts.log.info(
      `Running \`${formatOpencodeCommand(command.args)}\`${command.hint ? ` — ${command.hint}` : ""}`,
    );
    const result = await run(command.args, { interactive: true });
    if (result.kind === "exited" && result.code === 0) {
      prompts.log.success(`\`${formatOpencodeCommand(command.args)}\` finished with exit code 0.`);
    } else {
      reportFailure(command.args, result);
    }
  }

  return !failed;
}

export async function runInitInstaller(params?: {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  prompts?: PromptAdapter;
  runOpencode?: OpencodeRunner;
  /** Print the commands and config changes without running or writing anything. */
  dryRun?: boolean;
  /** Antigravity status reads its accounts file; injectable for tests. */
  hasAntigravityAccounts?: () => Promise<boolean>;
}): Promise<number> {
  const prompts = params?.prompts ?? ((await import("@clack/prompts")) as unknown as PromptAdapter);

  prompts.intro("Configure status-provider");

  try {
    const selections = await promptForSelections(prompts);
    if (!selections) {
      prompts.outro("Cancelled");
      return 0;
    }

    const planParams = {
      selections,
      cwd: params?.cwd,
      env: params?.env,
      homeDir: params?.homeDir,
    };
    // Validates the selections and the existing config before any opencode command runs.
    const basePlan = await planInitInstaller(planParams);

    const run = params?.runOpencode ?? createOpencodeRunner();
    const setup = await collectProviderSetup({
      prompts,
      run,
      selections: basePlan.selections,
      hasAntigravityAccounts: params?.hasAntigravityAccounts ?? defaultHasAntigravityAccounts,
    });
    if (setup.kind === "missing") {
      prompts.log.error(OPENCODE_MISSING_MESSAGE);
      prompts.outro("Status init failed");
      return 1;
    }
    if (setup.kind === "cancelled") {
      prompts.outro("Cancelled");
      return 0;
    }

    const plan = await planInitInstaller({ ...planParams, providerSetup: setup.setup });

    for (const line of plan.summaryLines) {
      prompts.log.info(line);
    }

    if (params?.dryRun) {
      prompts.log.info("Dry run: nothing was run or written.");
      prompts.outro("Dry run complete");
      return 0;
    }

    const confirmed = await prompts.confirm({
      message: "Apply these changes?",
      initialValue: true,
    });
    if (prompts.isCancel(confirmed) || !confirmed) {
      prompts.outro("Cancelled");
      return 0;
    }

    const registration = await run(plan.pluginCommand);
    if (registration.kind === "missing") {
      prompts.log.error(OPENCODE_MISSING_MESSAGE);
      prompts.outro("Status init failed");
      return 1;
    }
    if (registration.code !== 0) {
      for (const line of describeOpencodeFailure(
        plan.pluginCommand,
        registration.code,
        registration.stderr,
      )) {
        prompts.log.error(line);
      }
      prompts.outro("Status init failed");
      return 1;
    }
    prompts.log.success(
      `Registered ${STATUS_PLUGIN_SPEC} with \`${formatOpencodeCommand(plan.pluginCommand)}\``,
    );

    const setupSucceeded = await runProviderSetupCommands(plan, run, prompts);
    if (!setupSucceeded) {
      const proceed = await prompts.confirm({
        message: FAILED_SETUP_CONTINUE_MESSAGE,
        initialValue: true,
      });
      if (prompts.isCancel(proceed) || !proceed) {
        prompts.outro("Cancelled");
        return 0;
      }
    }

    const result = await applyInitInstallerPlan(plan);
    for (const path of result.writtenPaths) {
      prompts.log.success(`Wrote ${path}`);
    }
    for (const path of result.unchangedPaths) {
      prompts.log.info(`Unchanged ${path}`);
    }

    if (plan.quickSetupNotes.length > 0) {
      prompts.log.info("Manual quick-setup still needed:");
      for (const note of plan.quickSetupNotes) {
        prompts.log.info(`- ${note.label}: README.md#${note.anchor}`);
      }
    }

    prompts.outro(`Status init complete — ${GITHUB_STAR_NOTE}`);
    return 0;
  } catch (error) {
    if (error instanceof InitInstallerError) {
      prompts.log.error(error.message);
      if (error.details?.writtenPaths?.length) {
        prompts.log.info(`Already written: ${error.details.writtenPaths.join(", ")}`);
      }
    } else {
      prompts.log.error(error instanceof Error ? error.message : String(error));
    }
    prompts.outro("Status init failed");
    return 1;
  }
}
