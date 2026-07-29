import { mkdtemp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  buildRepoMap,
  RepoMapCache,
  REPO_MAP_SCHEMA_VERSION,
  selectRepoContext,
  type RepoMapFileNode,
} from "../src/context/repo-map.js";

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "repo-map-"));
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "ignored"), { recursive: true });
  await mkdir(join(root, "nested", "excluded"), { recursive: true });
  await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
  await mkdir(join(root, "reports", "generated"), { recursive: true });
  await writeFile(
    join(root, ".gitignore"),
    "ignored/\n*.generated.ts\n",
    "utf8",
  );
  await writeFile(
    join(root, "README.md"),
    "# Fixture\nRepo map fixture.\n",
    "utf8",
  );
  await writeFile(
    join(root, "src", "agent.ts"),
    [
      'import { Tool } from "./tool.js";',
      "export interface AgentState { ready: boolean }",
      "export function runAgent(): AgentState { return { ready: true }; }",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    join(root, "src", "tool.ts"),
    "export class Tool {}\n",
    "utf8",
  );
  await writeFile(join(root, "ignored", "secret.ts"), "export const leak = 1;\n");
  await writeFile(
    join(root, "src", "skip.generated.ts"),
    "export const generated = true;\n",
  );
  await writeFile(join(root, ".env"), "API_KEY=never-index\n");
  await writeFile(join(root, "private.pem"), "never-index\n");
  await writeFile(join(root, "credentials.json"), "never-index\n");
  await writeFile(join(root, "secrets.local"), "never-index\n");
  await writeFile(
    join(root, "reports", "generated", "report.txt"),
    "never-index\n",
  );
  await writeFile(join(root, "nested", ".gitignore"), "excluded/\n");
  await writeFile(
    join(root, "nested", "excluded", "private.ts"),
    "export const nestedLeak = 1;\n",
  );
  await writeFile(join(root, "node_modules", "pkg", "index.js"), "secret\n");
  await symlink(join(root, "src"), join(root, "source-link"));
  return root;
}

function fileNode(
  result: Awaited<ReturnType<typeof buildRepoMap>>,
  path: string,
): RepoMapFileNode {
  const node = result.map?.nodes.find(
    (candidate): candidate is RepoMapFileNode =>
      candidate.type === "file" && candidate.path === path,
  );
  if (!node) throw new Error(`Missing file node: ${path}`);
  return node;
}

describe("Repo Map", () => {
  it("builds the same bounded versioned map for the same snapshot", async () => {
    const root = await fixture();

    const first = await buildRepoMap({ cwd: root });
    const second = await buildRepoMap({ cwd: root });

    expect(first.summary.status).toBe("ready");
    expect(first.map).toEqual(second.map);
    expect(first.map).toMatchObject({
      schemaVersion: REPO_MAP_SCHEMA_VERSION,
      workspaceId: expect.stringMatching(/^[a-f0-9]{64}$/u),
      snapshotDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
    expect(fileNode(first, "src/agent.ts")).toMatchObject({
      language: "typescript",
      keyFile: false,
      symbols: ["AgentState", "runAgent"],
      dependencies: ["./tool.js"],
    });
  });

  it("fails closed for ignored, protected, symlinked, binary, and oversized paths", async () => {
    const root = await fixture();
    await writeFile(join(root, "binary.dat"), Buffer.from([0, 1, 2]));
    await writeFile(join(root, "large.txt"), "x".repeat(80));

    const result = await buildRepoMap({
      cwd: root,
      limits: { maxFileBytes: 64 },
    });
    const paths = result.map?.nodes.map((node) => node.path) ?? [];

    expect(paths).not.toContain("ignored");
    expect(paths).not.toContain("ignored/secret.ts");
    expect(paths).not.toContain("src/skip.generated.ts");
    expect(paths).not.toContain(".env");
    expect(paths).not.toContain("private.pem");
    expect(paths).not.toContain("credentials.json");
    expect(paths).not.toContain("secrets.local");
    expect(paths).not.toContain("reports/generated");
    expect(paths).not.toContain("nested/excluded");
    expect(paths).not.toContain("node_modules");
    expect(paths).not.toContain("source-link");
    expect(paths).not.toContain("binary.dat");
    expect(paths).not.toContain("large.txt");
    expect(result.summary.skipped).toMatchObject({
      ignored: expect.any(Number),
      protected: 5,
      symlink: 1,
      binaryOrInvalidUtf8: 1,
    });
    expect(result.summary.skipped.oversized).toBeGreaterThanOrEqual(1);
  });

  it("reports hard-limit truncation and read-tool continuation instead of silently omitting", async () => {
    const root = await fixture();

    const result = await buildRepoMap({
      cwd: root,
      limits: {
        maxVisitedEntries: 2,
        maxDirectories: 2,
        maxFiles: 1,
      },
    });

    expect(result.summary).toMatchObject({
      truncated: true,
      omittedEntriesAtLeast: expect.any(Number),
      fallback: {
        strategy: "use_if_registered",
        tools: ["list_files", "read_file", "search_code"],
      },
    });
    expect(result.summary.omittedEntriesAtLeast).toBeGreaterThan(0);
    expect(result.summary.truncationReasons).toContain("max_visited_entries");
  });

  it("applies the byte budget to the complete serialized map", async () => {
    const root = await fixture();
    const result = await buildRepoMap({
      cwd: root,
      limits: { maxMapBytes: 512 },
    });

    expect(result.map).toBeDefined();
    expect(Buffer.byteLength(JSON.stringify(result.map), "utf8")).toBeLessThanOrEqual(
      512,
    );
    expect(result.summary.truncationReasons).toContain("max_map_bytes");
  });

  it("selects explainable metadata within entry and byte budgets", async () => {
    const root = await fixture();
    const built = await buildRepoMap({ cwd: root });
    if (!built.map) throw new Error("Expected a map.");

    const selected = selectRepoContext(
      built.map,
      "change runAgent in typescript agent",
      { maxEntries: 1, maxBytes: 1_024 },
    );

    expect(selected.entries).toEqual([
      expect.objectContaining({
        path: "src/agent.ts",
        reason: expect.arrayContaining([
          'path matches "agent"',
          'symbol matches "runagent"',
        ]),
      }),
    ]);
    expect(selected.summary).toMatchObject({
      selected: 1,
      truncated: true,
      freshness: "structure_hint_only",
      continuation: [
        "read_file target files before acting",
        "use search_code or list_files for omitted details",
      ],
    });
    expect(Buffer.byteLength(JSON.stringify(selected), "utf8")).toBeLessThanOrEqual(
      1_024,
    );
  });

  it("reuses unchanged nodes and explicitly invalidates only related paths", async () => {
    const root = await fixture();
    const cache = new RepoMapCache();

    const first = await cache.rebuild({ cwd: root });
    expect(first.summary.reusedFiles).toBe(0);
    const second = await cache.rebuild({ cwd: root });
    expect(second.summary.reusedFiles).toBe(second.summary.includedFiles);

    cache.invalidate(["src/agent.ts"]);
    const third = await cache.rebuild({ cwd: root });
    expect(third.summary.reusedFiles).toBe(
      third.summary.includedFiles - 1,
    );
    expect(fileNode(third, "src/agent.ts").digest).toBe(
      fileNode(first, "src/agent.ts").digest,
    );
  });

  it("does not let callers mutate cached metadata", async () => {
    const root = await fixture();
    const cache = new RepoMapCache();
    const first = await cache.rebuild({ cwd: root });
    fileNode(first, "src/agent.ts").symbols.push("polluted");

    const second = await cache.rebuild({ cwd: root });
    expect(fileNode(second, "src/agent.ts").symbols).not.toContain("polluted");
  });

  it("detects changed content even without an explicit invalidation signal", async () => {
    const root = await fixture();
    const cache = new RepoMapCache();
    const first = await cache.rebuild({ cwd: root });

    await writeFile(
      join(root, "src", "agent.ts"),
      "export function changedAgent() { return true; }\n",
      "utf8",
    );
    const second = await cache.rebuild({ cwd: root });

    expect(fileNode(second, "src/agent.ts").digest).not.toBe(
      fileNode(first, "src/agent.ts").digest,
    );
    expect(fileNode(second, "src/agent.ts").symbols).toEqual([
      "changedAgent",
    ]);
  });

  it("does not reuse truncated parser output across expanded limits", async () => {
    const root = await fixture();
    await writeFile(
      join(root, "src", "many.ts"),
      [
        "export const alpha = 1;",
        "export const beta = 2;",
        "export const gamma = 3;",
      ].join("\n"),
      "utf8",
    );
    const cache = new RepoMapCache();
    const narrow = await cache.rebuild({
      cwd: root,
      limits: { maxSymbolsPerFile: 1 },
    });
    expect(fileNode(narrow, "src/many.ts").symbols).toHaveLength(1);

    const wider = await cache.rebuild({
      cwd: root,
      limits: { maxSymbolsPerFile: 2 },
    });
    expect(fileNode(wider, "src/many.ts").symbols).toEqual(["alpha", "beta"]);
  });

  it("bounds query input before context ranking", async () => {
    const root = await fixture();
    const built = await buildRepoMap({ cwd: root });
    if (!built.map) throw new Error("Expected a map.");
    const map = built.map;

    expect(() =>
      selectRepoContext(map, "x".repeat(4 * 1024 + 1)),
    ).toThrow("query must not exceed");
  });

  it("degrades to existing read tools when the workspace cannot be mapped", async () => {
    const result = await buildRepoMap({
      cwd: join(tmpdir(), "repo-map-missing-workspace"),
    });

    expect(result.map).toBeUndefined();
    expect(result.summary).toMatchObject({
      status: "degraded",
      errorCode: "WORKSPACE_UNAVAILABLE",
      fallback: {
        strategy: "use_if_registered",
        tools: ["list_files", "read_file", "search_code"],
      },
    });
  });

  it("fails closed when the root ignore policy cannot be decoded", async () => {
    const root = await fixture();
    await writeFile(join(root, ".gitignore"), Buffer.from([0xff, 0xfe]));

    const result = await buildRepoMap({ cwd: root });

    expect(result.map).toBeUndefined();
    expect(result.summary).toMatchObject({
      status: "degraded",
      errorCode: "REPO_MAP_BUILD_FAILED",
      fallback: { strategy: "use_if_registered" },
    });
  });

  it("fails closed on unsupported ignore syntax instead of under-ignoring", async () => {
    const root = await fixture();
    await writeFile(join(root, "nested", ".gitignore"), "[ab].secret\n");

    const result = await buildRepoMap({ cwd: root });

    expect(result.map).toBeUndefined();
    expect(result.summary.errorCode).toBe("REPO_MAP_BUILD_FAILED");
  });

  it("rejects unsupported globstar and excessive ignore rules", async () => {
    const globstarRoot = await fixture();
    await writeFile(
      join(globstarRoot, ".gitignore"),
      "nested/**/private.ts\n",
    );
    const globstar = await buildRepoMap({ cwd: globstarRoot });
    expect(globstar.map).toBeUndefined();
    expect(globstar.summary.errorCode).toBe("REPO_MAP_BUILD_FAILED");

    const excessiveRoot = await fixture();
    await writeFile(
      join(excessiveRoot, ".gitignore"),
      Array.from({ length: 257 }, (_, index) => `ignored-${index}`).join("\n"),
    );
    const excessive = await buildRepoMap({ cwd: excessiveRoot });
    expect(excessive.map).toBeUndefined();
    expect(excessive.summary.errorCode).toBe("REPO_MAP_BUILD_FAILED");
  });

  it("does not modify source files while mapping or selecting", async () => {
    const root = await fixture();
    const before = await readFile(join(root, "src", "agent.ts"), "utf8");
    const result = await buildRepoMap({ cwd: root });
    if (!result.map) throw new Error("Expected a map.");
    selectRepoContext(result.map, "agent");
    const after = await readFile(join(root, "src", "agent.ts"), "utf8");

    expect(after).toBe(before);
  });
});
