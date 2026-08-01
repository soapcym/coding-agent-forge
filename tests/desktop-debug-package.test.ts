import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const root = process.cwd();

describe("desktop debug package delivery", () => {
  it("uses a fixed clean-worktree package command and the offline entry", () => {
    const manifest = JSON.parse(
      readFileSync(join(root, "package.json"), "utf8"),
    ) as { scripts: Record<string, string> };
    const packager = readFileSync(
      join(root, "scripts", "package-desktop-debug.mjs"),
      "utf8",
    );

    expect(manifest.scripts["package:desktop:debug"]).toBe(
      "node scripts/package-desktop-debug.mjs",
    );
    expect(manifest.scripts["verify:desktop:debug"]).toBe(
      "node scripts/verify-desktop-debug-package.mjs",
    );
    expect(packager).toContain('"artifacts"');
    expect(packager).toContain('"studyAI-debug.app"');
    expect(packager).toContain(
      'main: "dist-electron/electron/runtime-debug-main.js"',
    );
    expect(packager).toContain('channel: "debug"');
    expect(packager).toContain("assertCleanWorktree(\"before packaging\")");
    expect(packager).toContain(
      'assertCleanWorktree("after building and signing")',
    );
    expect(packager).toContain(
      'assertCleanWorktree("after publishing the fixed artifact")',
    );
    expect(packager).toContain('"--timestamp=none"');
    expect(packager).toContain('"--strict"');
    expect(packager).toContain('"runtime-main.js"');
    expect(packager).not.toContain("@anthropic-ai/sdk");
    expect(packager).not.toContain('join(root, ".env")');
  });

  it("verifies exact metadata, minimal payload, pinned runtime, and credential exclusion", () => {
    const verifier = readFileSync(
      join(root, "scripts", "verify-desktop-debug-package.mjs"),
      "utf8",
    );

    expect(verifier).toContain('const expectedElectronVersion = "43.2.0"');
    expect(verifier).toContain('metadata.channel === "debug"');
    expect(verifier).toContain("metadata.commitSha === currentCommit");
    expect(verifier).toContain("runtimeVersion === expectedElectronVersion");
    expect(verifier).toContain('lower === ".env"');
    expect(verifier).toContain('lower.startsWith(".env.")');
    expect(verifier).toContain('lower.endsWith(".env")');
    expect(verifier).toContain('mode: "offline_fake"');
    expect(verifier).toContain('!debugEntry.includes("live.env")');
    expect(verifier).toContain(
      "The production live entry must not be present in the debug package.",
    );
    expect(verifier).toContain('"--strict"');
    expect(verifier).not.toContain("DEEPSEEK_API_KEY");
  });

  it("keeps production live configuration external and Host-owned", () => {
    const productionEntry = readFileSync(
      join(root, "src", "electron", "runtime-main.ts"),
      "utf8",
    );
    const debugEntry = readFileSync(
      join(root, "src", "electron", "runtime-debug-main.ts"),
      "utf8",
    );
    const view = readFileSync(
      join(root, "src", "gui-prototype", "core-view.ts"),
      "utf8",
    );

    expect(productionEntry).toContain('.getPath("appData")');
    expect(productionEntry).toContain(
      'join(applicationSupportDirectory, "studyAI", "live.env")',
    );
    expect(productionEntry).not.toContain("ELECTRON_REPOSITORY_ROOT");
    expect(productionEntry).not.toContain('join(repositoryRoot, ".env")');
    expect(debugEntry).toContain('mode: "offline_fake"');
    expect(debugEntry).not.toContain("live.env");
    expect(view).toContain(
      "~/Library/Application Support/studyAI/live.env",
    );
  });
});
