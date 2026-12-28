import { readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Package roots of OpenCode V2 npm plugin installs, newest first:
 * `<cacheDir>/npm/<spec>/<timestamp>/node_modules/<packageName>`, where `<spec>` is the
 * package name optionally followed by `@<version-or-tag>`.
 */
export function getOpencodeNpmPackageRoots(cacheDirs: readonly string[], packageName: string): string[] {
  const installs: { root: string; stamp: number }[] = [];
  for (const cacheDir of cacheDirs) {
    const npmDir = join(cacheDir, "npm");
    for (const spec of listDirectories(npmDir)) {
      if (spec !== packageName && !spec.startsWith(`${packageName}@`)) continue;
      for (const stampDir of listDirectories(join(npmDir, spec))) {
        const stamp = Number(stampDir);
        installs.push({
          root: join(npmDir, spec, stampDir, "node_modules", packageName),
          stamp: Number.isFinite(stamp) ? stamp : -1,
        });
      }
    }
  }
  return installs.sort((a, b) => b.stamp - a.stamp).map((install) => install.root);
}

function listDirectories(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}
