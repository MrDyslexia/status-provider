import { existsSync } from "fs";
import { readFile } from "fs/promises";
import { join } from "path";

import {
  dedupeNonEmptyStrings,
  getConfigFileCandidatePaths,
  getPluginSpecFromEntry,
  isStatusNpmPluginSpec,
  type RuntimeContextRoots,
} from "./config-file-utils.js";
import { parseJsonOrJsonc } from "./jsonc.js";
import { getOpencodeRuntimeDirCandidates } from "./opencode-runtime-paths.js";

/**
 * OpenCode V2 loads plugins from one `plugins` array in opencode.json(c); a single
 * entry loads both the server and the TUI part (no tui.json / `plugin` key).
 */
export interface PluginConfigDiagnostics {
  workspaceRoot: string;
  configRoot: string;
  configured: boolean;
  presentPaths: string[];
  candidatePaths: string[];
  statusPluginConfigured: boolean;
  statusPluginConfigPaths: string[];
  statusPluginEntries: string[];
}

/** True for this package as an npm spec, a local clone path or a file URL. */
export function isStatusPluginsEntry(spec: string): boolean {
  const trimmed = spec.trim();
  if (!trimmed) return false;
  if (isStatusNpmPluginSpec(trimmed)) return true;
  const path = trimmed.replace(/^file:\/\//i, "").replace(/\\/g, "/").toLowerCase();
  return /(^|\/)status-provider(\/|$)/.test(path) && path.includes("/");
}

function getCandidatePaths(roots: RuntimeContextRoots): string[] {
  const { configDirs } = getOpencodeRuntimeDirCandidates();
  const envDir = process.env.OPENCODE_CONFIG_DIR?.trim();
  const searchRoots = dedupeNonEmptyStrings([
    ...configDirs,
    ...(envDir ? [envDir] : []),
    roots.workspaceRoot,
    join(roots.workspaceRoot, ".opencode"),
    roots.configRoot,
    join(roots.configRoot, ".opencode"),
  ]);
  return searchRoots.flatMap((dir) => getConfigFileCandidatePaths(dir, "opencode"));
}

async function readPluginsEntries(path: string): Promise<string[]> {
  try {
    const parsed = parseJsonOrJsonc(await readFile(path, "utf-8"), path.endsWith(".jsonc"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    const plugins = (parsed as Record<string, unknown>).plugins;
    if (!Array.isArray(plugins)) return [];
    return plugins.map(getPluginSpecFromEntry).filter((spec): spec is string => typeof spec === "string");
  } catch {
    return [];
  }
}

export async function inspectPluginConfig(params: { roots: RuntimeContextRoots }): Promise<PluginConfigDiagnostics> {
  const candidatePaths = getCandidatePaths(params.roots);
  const presentPaths = candidatePaths.filter((path) => existsSync(path));
  const statusPluginConfigPaths: string[] = [];
  const statusPluginEntries: string[] = [];
  for (const path of presentPaths) {
    const matches = (await readPluginsEntries(path)).filter(isStatusPluginsEntry);
    if (matches.length === 0) continue;
    statusPluginConfigPaths.push(path);
    statusPluginEntries.push(...matches);
  }
  return {
    workspaceRoot: params.roots.workspaceRoot,
    configRoot: params.roots.configRoot,
    configured: presentPaths.length > 0,
    presentPaths,
    candidatePaths,
    statusPluginConfigured: statusPluginConfigPaths.length > 0,
    statusPluginConfigPaths,
    statusPluginEntries: dedupeNonEmptyStrings(statusPluginEntries),
  };
}
