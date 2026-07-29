import {
  mkdtemp,
  mkdir,
  chmod,
  readFile,
  realpath,
  readdir,
  rename as nodeRename,
  rm,
  symlink,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AgentLoop } from "../src/agent/agent-loop.js";
import { FakeModel } from "../src/models/fake-model.js";
import {
  APPLY_PATCH_LIMITS,
  applyPatchTool,
  createApplyPatchTool,
} from "../src/tools/apply-patch-tool.js";
import { readFileTool } from "../src/tools/filesystem-tools.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import type { Tool } from "../src/tools/tool.js";
import { InMemoryTrajectorySink } from "../src/trajectory/trajectory.js";

describe("controlled apply_patch tool", () => {
  let workspace: string;
  let outside: string;

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "studyAI-patch-workspace-"));
    outside = await mkdtemp(join(tmpdir(), "studyAI-patch-outside-"));
    await mkdir(join(workspace, "src"));
    await writeFile(join(workspace, "one.txt"), "alpha\nbeta\n", "utf8");
    await writeFile(join(workspace, "two.txt"), "first\nsecond\n", "utf8");
    await writeFile(join(outside, "secret.txt"), "outside\n", "utf8");
  });

  afterEach(async () => {
    await Promise.all([
      rm(workspace, { recursive: true, force: true }),
      rm(outside, { recursive: true, force: true }),
    ]);
  });

  it("publishes a patch-only, serial, bounded schema", () => {
    expect(applyPatchTool.executionMode).toBe("serial");
    expect(applyPatchTool.definition).toMatchObject({
      name: "apply_patch",
      inputSchema: {
        type: "object",
        required: ["patch"],
        additionalProperties: false,
      },
    });
    expect(applyPatchTool.definition.description).toContain(
      "whole-file writes are not supported",
    );
  });

  it("applies one exact hunk and returns a deterministic summary", async () => {
    const observation = await execute(
      applyPatchTool,
      patchFor("one.txt", "alpha", "changed"),
    );

    expect(observation.ok).toBe(true);
    expect(JSON.parse(observation.output)).toEqual({
      files: [{ path: "one.txt", addedLines: 1, deletedLines: 1 }],
      fileCount: 1,
      addedLines: 1,
      deletedLines: 1,
      warnings: [],
    });
    expect(await readFile(join(workspace, "one.txt"), "utf8")).toBe(
      "changed\nbeta\n",
    );
  });

  it("applies a multi-file patch only after every file validates", async () => {
    const observation = await execute(
      applyPatchTool,
      [
        patchFor("one.txt", "alpha", "ONE").trimEnd(),
        patchFor("two.txt", "first", "TWO").trimEnd(),
        "",
      ].join("\n"),
    );

    expect(observation.ok).toBe(true);
    expect(JSON.parse(observation.output)).toMatchObject({
      fileCount: 2,
      addedLines: 2,
      deletedLines: 2,
    });
    expect(await contents("one.txt", "two.txt")).toEqual([
      "ONE\nbeta\n",
      "TWO\nsecond\n",
    ]);
  });

  it("supports exact multi-hunk application without offset search", async () => {
    const observation = await execute(
      applyPatchTool,
      [
        "--- a/one.txt",
        "+++ b/one.txt",
        "@@ -1,1 +1,1 @@",
        "-alpha",
        "+ALPHA",
        "@@ -2,1 +2,1 @@",
        "-beta",
        "+BETA",
        "",
      ].join("\n"),
    );

    expect(observation.ok).toBe(true);
    expect(await readFile(join(workspace, "one.txt"), "utf8")).toBe(
      "ALPHA\nBETA\n",
    );
  });

  it("parses hunk content that resembles a file header and edits an empty existing file", async () => {
    await writeFile(join(workspace, "header-like.txt"), "-- old\n", "utf8");
    await writeFile(join(workspace, "empty.txt"), "", "utf8");

    const headerLike = await execute(
      applyPatchTool,
      patchFor("header-like.txt", "-- old", "-- new"),
    );
    const empty = await execute(
      applyPatchTool,
      [
        "--- a/empty.txt",
        "+++ b/empty.txt",
        "@@ -0,0 +1,1 @@",
        "+content",
        "",
      ].join("\n"),
    );

    expect(headerLike.ok).toBe(true);
    expect(empty.ok).toBe(true);
    expect(await readFile(join(workspace, "header-like.txt"), "utf8")).toBe(
      "-- new\n",
    );
    expect(await readFile(join(workspace, "empty.txt"), "utf8")).toBe("content");
  });

  it("supports pure deletion and rejects edits of a trailing newline sentinel", async () => {
    const deletion = await execute(
      applyPatchTool,
      [
        "--- a/one.txt",
        "+++ b/one.txt",
        "@@ -2,1 +1,0 @@",
        "-beta",
        "",
      ].join("\n"),
    );
    expect(deletion.ok).toBe(true);
    expect(await readFile(join(workspace, "one.txt"), "utf8")).toBe("alpha\n");

    await writeFile(join(workspace, "one.txt"), "alpha\n", "utf8");
    const phantom = await execute(
      applyPatchTool,
      [
        "--- a/one.txt",
        "+++ b/one.txt",
        "@@ -2,1 +2,1 @@",
        "-",
        "+injected",
        "",
      ].join("\n"),
    );
    expect(phantom.errorCode).toBe("PATCH_CONFLICT");
    expect(await readFile(join(workspace, "one.txt"), "utf8")).toBe("alpha\n");
  });

  it("accepts an absolute target only when it remains inside the workspace", async () => {
    const target = await realpath(join(workspace, "one.txt"));
    const observation = await execute(
      applyPatchTool,
      patchFor(target, "alpha", "inside"),
    );

    expect(observation.ok).toBe(true);
    expect(JSON.parse(observation.output).files[0].path).toBe("one.txt");
  });

  it.each([
    ["malformed headers", "one.txt\n@@ -1 +1 @@\n-alpha\n+changed\n", "INVALID_PATCH"],
    [
      "incorrect hunk counts",
      "--- a/one.txt\n+++ b/one.txt\n@@ -1,2 +1,1 @@\n-alpha\n+changed\n",
      "INVALID_PATCH",
    ],
    [
      "file creation",
      "--- /dev/null\n+++ b/new.txt\n@@ -1,1 +1,1 @@\n-old\n+new\n",
      "INVALID_PATCH",
    ],
    [
      "rename",
      "--- a/one.txt\n+++ b/two.txt\n@@ -1,1 +1,1 @@\n-alpha\n+changed\n",
      "INVALID_PATCH",
    ],
    [
      "no-op hunk",
      "--- a/one.txt\n+++ b/one.txt\n@@ -1,1 +1,1 @@\n alpha\n",
      "INVALID_PATCH",
    ],
  ])("rejects %s without modifying files", async (_name, patch, errorCode) => {
    const observation = await execute(applyPatchTool, patch);

    expect(observation).toMatchObject({ ok: false, errorCode });
    expect(observation.error).toContain("No files were modified");
    expect(await contents("one.txt", "two.txt")).toEqual([
      "alpha\nbeta\n",
      "first\nsecond\n",
    ]);
  });

  it("returns PATCH_CONFLICT for stale context and leaves all targets unchanged", async () => {
    const observation = await execute(
      applyPatchTool,
      [
        patchFor("one.txt", "alpha", "ONE").trimEnd(),
        patchFor("two.txt", "stale", "TWO").trimEnd(),
        "",
      ].join("\n"),
    );

    expect(observation).toMatchObject({
      ok: false,
      errorCode: "PATCH_CONFLICT",
      output: "",
    });
    expect(await contents("one.txt", "two.txt")).toEqual([
      "alpha\nbeta\n",
      "first\nsecond\n",
    ]);
  });

  it.each([
    ["../escape.txt", "PATH_OUTSIDE_WORKSPACE"],
    ["missing.txt", "PATH_NOT_FOUND"],
  ])("rejects unsafe or missing target %s", async (path, errorCode) => {
    const observation = await execute(
      applyPatchTool,
      patchFor(path, "outside", "changed"),
    );
    expect(observation).toMatchObject({ ok: false, errorCode });
  });

  it("rejects an absolute target outside the workspace", async () => {
    const observation = await execute(
      applyPatchTool,
      patchFor(join(outside, "secret.txt"), "outside", "changed"),
    );
    expect(observation).toMatchObject({
      ok: false,
      errorCode: "PATH_OUTSIDE_WORKSPACE",
    });
  });

  it.each([
    [".env"],
    [".env.local"],
    [".git/config"],
    ["node_modules/pkg/index.js"],
    ["dist/output.js"],
    ["coverage/result.json"],
    ["local-notes/private.md"],
    ["credentials.json"],
    ["private.pem"],
    [".npmrc"],
    [".ssh/config"],
    [".AWS/credentials"],
  ])("rejects protected target %s", async (path) => {
    const absolute = join(workspace, path);
    await mkdir(join(absolute, ".."), { recursive: true });
    await writeFile(absolute, "old\n", "utf8");

    const observation = await execute(
      applyPatchTool,
      patchFor(path, "old", "new"),
    );
    expect(observation).toMatchObject({
      ok: false,
      errorCode: "PROTECTED_PATH",
    });
    expect(await readFile(absolute, "utf8")).toBe("old\n");
  });

  it("rejects final and parent symlinks, including links that stay inside", async () => {
    await symlink(join(workspace, "one.txt"), join(workspace, "linked.txt"));
    await mkdir(join(workspace, "real"));
    await writeFile(join(workspace, "real", "nested.txt"), "old\n", "utf8");
    await symlink(join(workspace, "real"), join(workspace, "linked-dir"));

    const finalLink = await execute(
      applyPatchTool,
      patchFor("linked.txt", "alpha", "changed"),
    );
    const parentLink = await execute(
      applyPatchTool,
      patchFor("linked-dir/nested.txt", "old", "new"),
    );

    expect(finalLink).toMatchObject({
      ok: false,
      errorCode: "SYMLINK_NOT_ALLOWED",
    });
    expect(parentLink).toMatchObject({
      ok: false,
      errorCode: "SYMLINK_NOT_ALLOWED",
    });
  });

  it("rejects directories, binary data, and invalid UTF-8", async () => {
    await writeFile(join(workspace, "binary.bin"), Buffer.from([0, 1, 2]));
    await writeFile(join(workspace, "invalid.txt"), Buffer.from([0xc3, 0x28]));

    const directory = await execute(
      applyPatchTool,
      patchFor("src", "old", "new"),
    );
    const binary = await execute(
      applyPatchTool,
      patchFor("binary.bin", "old", "new"),
    );
    const invalid = await execute(
      applyPatchTool,
      patchFor("invalid.txt", "old", "new"),
    );

    expect(directory.errorCode).toBe("PATH_IS_DIRECTORY");
    expect(binary.errorCode).toBe("BINARY_FILE");
    expect(invalid.errorCode).toBe("INVALID_TEXT_ENCODING");
  });

  it("enforces patch and file-count limits before writing", async () => {
    const tooLarge = await execute(
      applyPatchTool,
      "x".repeat(APPLY_PATCH_LIMITS.maxPatchBytes + 1),
    );
    const manyPatches: string[] = [];
    for (let index = 0; index <= APPLY_PATCH_LIMITS.maxFiles; index += 1) {
      const path = `file-${index}.txt`;
      await writeFile(join(workspace, path), "old\n", "utf8");
      manyPatches.push(patchFor(path, "old", "new").trimEnd());
    }
    const tooMany = await execute(
      applyPatchTool,
      `${manyPatches.join("\n")}\n`,
    );
    const tooManyHunks = await execute(
      applyPatchTool,
      [
        "--- a/one.txt",
        "+++ b/one.txt",
        ...Array.from(
          { length: APPLY_PATCH_LIMITS.maxHunks + 1 },
          () => "@@ -0,0 +1,1 @@\n+x",
        ),
        "",
      ].join("\n"),
    );

    expect(tooLarge.errorCode).toBe("PATCH_LIMIT_EXCEEDED");
    expect(tooMany.errorCode).toBe("PATCH_LIMIT_EXCEEDED");
    expect(tooManyHunks.errorCode).toBe("PATCH_LIMIT_EXCEEDED");
    expect(await readFile(join(workspace, "file-0.txt"), "utf8")).toBe("old\n");
  });

  it("enforces source, per-result, and aggregate write-size limits", async () => {
    await writeFile(
      join(workspace, "source-too-large.txt"),
      "x".repeat(APPLY_PATCH_LIMITS.maxFileBytes + 1),
      "utf8",
    );
    await writeFile(
      join(workspace, "result-too-large.txt"),
      "x".repeat(APPLY_PATCH_LIMITS.maxFileBytes),
      "utf8",
    );
    const sourceTooLarge = await execute(
      applyPatchTool,
      patchFor("source-too-large.txt", "x", "y"),
    );
    const resultTooLarge = await execute(
      applyPatchTool,
      [
        "--- a/result-too-large.txt",
        "+++ b/result-too-large.txt",
        "@@ -1,0 +2,1 @@",
        "+y",
        "",
      ].join("\n"),
    );

    const aggregatePatches: string[] = [];
    const aggregateSize = 700 * 1024;
    for (const path of ["large-1.txt", "large-2.txt", "large-3.txt"]) {
      await writeFile(
        join(workspace, path),
        `old\n${"x".repeat(aggregateSize)}`,
        "utf8",
      );
      aggregatePatches.push(patchFor(path, "old", "new").trimEnd());
    }
    const aggregateTooLarge = await execute(
      applyPatchTool,
      `${aggregatePatches.join("\n")}\n`,
    );

    expect(sourceTooLarge.errorCode).toBe("FILE_TOO_LARGE");
    expect(resultTooLarge.errorCode).toBe("PATCH_LIMIT_EXCEEDED");
    expect(aggregateTooLarge.errorCode).toBe("PATCH_LIMIT_EXCEEDED");
    expect(await readFile(join(workspace, "large-1.txt"), "utf8")).toMatch(
      /^old\n/u,
    );
  });

  it("preserves CRLF and final-newline state when patch context is exact", async () => {
    await writeFile(join(workspace, "crlf.txt"), "old\r\nnext\r\n", "utf8");
    await writeFile(join(workspace, "no-newline.txt"), "old", "utf8");

    const crlf = await execute(
      applyPatchTool,
      patchFor("crlf.txt", "old\r", "new\r"),
    );
    const noNewline = await execute(
      applyPatchTool,
      patchFor("no-newline.txt", "old", "new"),
    );

    expect(crlf.ok).toBe(true);
    expect(noNewline.ok).toBe(true);
    expect(await readFile(join(workspace, "crlf.txt"), "utf8")).toBe(
      "new\r\nnext\r\n",
    );
    expect(await readFile(join(workspace, "no-newline.txt"), "utf8")).toBe(
      "new",
    );
  });

  it("preserves ordinary POSIX permission bits and rejects special modes", async () => {
    const target = join(workspace, "one.txt");
    await chmod(target, 0o777);

    const observation = await execute(
      applyPatchTool,
      patchFor("one.txt", "alpha", "changed"),
    );

    expect(observation.ok).toBe(true);
    expect((await stat(target)).mode & 0o777).toBe(0o777);

    const specialTarget = join(workspace, "special-mode.txt");
    await writeFile(specialTarget, "old\n", "utf8");
    const specialModeTool = createApplyPatchTool({
      stat: (async (path: Parameters<typeof stat>[0]) => {
        const result = await stat(path);
        if (String(path).endsWith("special-mode.txt")) {
          Object.defineProperty(result, "mode", {
            value: result.mode | 0o4000,
          });
        }
        return result;
      }) as typeof stat,
    });
    const specialMode = await execute(
      specialModeTool,
      patchFor("special-mode.txt", "old", "unsafe"),
    );
    expect(specialMode.errorCode).toBe("UNSUPPORTED_FILE_MODE");
    expect(await readFile(specialTarget, "utf8")).toBe("old\n");
    expect((await readdir(workspace)).join("\n")).not.toContain("apply-patch-");
  });

  it("rolls back an earlier file when a later commit rename fails", async () => {
    let tempRenameCount = 0;
    const tool = createApplyPatchTool({
      rename: async (oldPath, newPath) => {
        if (String(oldPath).endsWith(".tmp")) {
          tempRenameCount += 1;
          if (tempRenameCount === 2) {
            throw new Error("injected second commit failure");
          }
        }
        await nodeRename(oldPath, newPath);
      },
    });

    const observation = await execute(tool, twoFilePatch());

    expect(observation).toMatchObject({
      ok: false,
      errorCode: "PATCH_WRITE_FAILED",
    });
    expect(observation.error).toContain("rolled back");
    expect(await contents("one.txt", "two.txt")).toEqual([
      "alpha\nbeta\n",
      "first\nsecond\n",
    ]);
    expect((await readdir(workspace)).join("\n")).not.toContain("apply-patch-");
  });

  it("reports structured recovery details and preserves backups when rollback fails", async () => {
    let tempRenameCount = 0;
    const tool = createApplyPatchTool({
      rename: async (oldPath, newPath) => {
        if (String(oldPath).endsWith(".tmp")) {
          tempRenameCount += 1;
          if (tempRenameCount === 2) {
            throw new Error("injected commit failure");
          }
        }
        if (String(oldPath).endsWith(".bak")) {
          throw new Error("injected rollback failure");
        }
        await nodeRename(oldPath, newPath);
      },
    });

    const observation = await execute(tool, twoFilePatch());

    expect(observation).toMatchObject({
      ok: false,
      errorCode: "PATCH_RECOVERY_FAILED",
      errorDetails: {
        affectedPaths: ["one.txt"],
        unrecoveredPaths: ["one.txt"],
      },
    });
    expect(observation.error).toContain("Manual recovery may be required");
    expect((await readdir(workspace)).join("\n")).toContain(".bak");
  });

  it("returns structured conflict feedback to FakeModel and permits a later exact retry", async () => {
    const model = new FakeModel([
      {
        content: "Trying a stale patch.",
        toolCalls: [
          {
            id: "patch-stale",
            name: "apply_patch",
            input: { patch: patchFor("one.txt", "stale", "changed") },
          },
        ],
      },
      {
        content: "Reading current content after the conflict.",
        toolCalls: [
          {
            id: "read-current",
            name: "read_file",
            input: { path: "one.txt" },
          },
        ],
      },
      {
        content: "Retrying with exact context.",
        toolCalls: [
          {
            id: "patch-exact",
            name: "apply_patch",
            input: { patch: patchFor("one.txt", "alpha", "changed") },
          },
        ],
      },
      { content: "Patch verified through tool feedback.", toolCalls: [] },
    ]);
    const agent = new AgentLoop(
      model,
      new ToolRegistry([readFileTool, applyPatchTool]),
      new InMemoryTrajectorySink(),
      { cwd: workspace, runIdFactory: () => "patch-recovery-run" },
    );

    const result = await agent.run("Update one.txt safely.", {
      approvalCallback: approveForIsolatedTest,
    });

    expect(result.status).toBe("completed");
    expect(result.messages[3]).toMatchObject({
      role: "tool",
      isError: true,
    });
    expect(JSON.parse(result.messages[3]?.content ?? "")).toMatchObject({
      errorCode: "PATCH_CONFLICT",
    });
    expect(await readFile(join(workspace, "one.txt"), "utf8")).toBe(
      "changed\nbeta\n",
    );
  });

  it("uses a serial barrier for any batch containing apply_patch", async () => {
    const events: string[] = [];
    const delayedRead: Tool = {
      permission: {
        mode: "allow",
        reason: "deterministic_test_tool",
      },
      definition: { name: "delayed_read", description: "", inputSchema: {} },
      executionMode: "parallel",
      async execute() {
        events.push("read:start");
        await new Promise((resolve) => setTimeout(resolve, 10));
        events.push("read:end");
        return { output: "read" };
      },
    };
    const trackedWrite: Tool = {
      permission: {
        mode: "allow",
        reason: "isolated_ordering_test",
      },
      definition: { name: "tracked_write", description: "", inputSchema: {} },
      executionMode: "serial",
      async execute() {
        events.push("write:start");
        events.push("write:end");
        return { output: "write" };
      },
    };
    const registry = new ToolRegistry([delayedRead, trackedWrite]);

    await registry.executeCalls(
      [
        { id: "read", name: "delayed_read", input: {} },
        { id: "write", name: "tracked_write", input: {} },
      ],
      { cwd: workspace },
    );

    expect(events).toEqual([
      "read:start",
      "read:end",
      "write:start",
      "write:end",
    ]);
  });

  function patchFor(
    path: string,
    oldLine: string,
    newLine: string,
  ): string {
    const oldPath = path.startsWith("/") ? path : `a/${path}`;
    const newPath = path.startsWith("/") ? path : `b/${path}`;
    return [
      `--- ${oldPath}`,
      `+++ ${newPath}`,
      "@@ -1,1 +1,1 @@",
      `-${oldLine}`,
      `+${newLine}`,
      "",
    ].join("\n");
  }

  function twoFilePatch(): string {
    return [
      patchFor("one.txt", "alpha", "ONE").trimEnd(),
      patchFor("two.txt", "first", "TWO").trimEnd(),
      "",
    ].join("\n");
  }

  async function execute(tool: Tool, patch: string) {
    return new ToolRegistry([tool]).execute(
      {
        id: "patch-call",
        name: "apply_patch",
        input: { patch },
      },
      {
        cwd: workspace,
        approvalCallback: approveForIsolatedTest,
      },
    );
  }

  async function contents(...paths: string[]): Promise<string[]> {
    return Promise.all(
      paths.map((path) => readFile(join(workspace, path), "utf8")),
    );
  }
});

async function approveForIsolatedTest(request: {
  requestId: string;
  callDigest: string;
}) {
  return {
    requestId: request.requestId,
    callDigest: request.callDigest,
    decision: "approved" as const,
  };
}
