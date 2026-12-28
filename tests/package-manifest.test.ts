import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";

const pkg = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
) as {
  main?: string;
  types?: string;
  bin?: Record<string, string>;
  exports?: Record<string, { default?: string; types?: string }>;
  "oc-plugin"?: string[];
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  engines?: Record<string, string>;
  packageManager?: string;
};

const pnpmWorkspace = await readFile(new URL("../pnpm-workspace.yaml", import.meta.url), "utf8");

describe("package manifest compatibility", () => {
  it("pins bun development tooling without raising runtime Node support", () => {
    // This fork uses bun-only (no npm/pnpm) per the maintainer's local
    // setup. Upstream pnpm-specific settings live in `pnpm-workspace.yaml`
    // and are not enforced here.
    expect(pkg.packageManager).toMatch(/^bun@/);
    expect(pkg.engines?.node).toBe(">=18.0.0");
  });

  it("hardens pnpm dependency resolution against fresh-package supply-chain attacks", () => {
    expect(pnpmWorkspace).toContain("minimumReleaseAge: 1440");
    expect(pnpmWorkspace).toContain("minimumReleaseAgeStrict: true");
    expect(pnpmWorkspace).toContain("minimumReleaseAgeIgnoreMissingTime: false");
    expect(pnpmWorkspace).toContain("blockExoticSubdeps: true");
    expect(pnpmWorkspace).toContain("allowBuilds:");
    expect(pnpmWorkspace).toContain("esbuild: true");
    expect(pnpmWorkspace).toContain("msgpackr-extract: true");
  });

  it("ships the OpenCode V2 server and tui entrypoints plus the init bin", () => {
    expect(pkg.main).toBe("./dist/server-v2.js");
    expect(pkg.types).toBe("./dist/server-v2.d.ts");
    expect(pkg.bin).toMatchObject({
      "status-provider": "./dist/bin/status-provider.js",
    });
    expect(pkg["oc-plugin"]).toEqual(["server", "tui"]);
    expect(pkg.dependencies?.["@clack/prompts"]).toBeTruthy();
    expect(pkg.exports?.["."]).toEqual({
      default: "./dist/server-v2.js",
      types: "./dist/server-v2.d.ts",
    });
    expect(pkg.exports?.["./server"]).toEqual({
      default: "./dist/server-v2.js",
      types: "./dist/server-v2.d.ts",
    });
    expect(pkg.exports?.["./tui"]).toEqual({
      default: "./dist/tui-v2.js",
      types: "./dist/tui-v2.d.ts",
    });
  });

  it("declares the OpenCode V2 plugin SDK as a peer matching the development pin", () => {
    expect(pkg.peerDependencies?.["@opencode/plugin"]).toBe("2.6.7");
    expect(pkg.devDependencies?.["@opencode/plugin"]).toBe("2.6.7");
  });

  it("keeps the V1 SDK peer because the V2 server runtime still imports its tool helper", () => {
    expect(pkg.peerDependencies?.["@opencode-ai/plugin"]).toBe("1.17.15");
  });
});
