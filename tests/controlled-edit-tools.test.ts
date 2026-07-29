import { constants } from "node:fs";
import {
  chmod,
  link as nodeLink,
  lstat,
  mkdir,
  mkdtemp,
  open as nodeOpen,
  readFile,
  readdir,
  rename as nodeRename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AgentLoop } from "../src/agent/agent-loop.js";
import { FakeModel } from "../src/models/fake-model.js";
import {
  CONTROLLED_EDIT_LIMITS,
  createSearchReplaceTool,
  createWriteFileTool,
  searchReplaceTool,
  writeFileTool,
} from "../src/tools/controlled-edit-tools.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import type { Tool } from "../src/tools/tool.js";
import { InMemoryTrajectorySink } from "../src/trajectory/trajectory.js";

describe("Action 4B controlled edit tools", () => {
  let workspace: string;
  let outside: string;

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "studyAI-edit-workspace-"));
    outside = await mkdtemp(join(tmpdir(), "studyAI-edit-outside-"));
    await mkdir(join(workspace, "src"));
    await writeFile(join(workspace, "one.txt"), "alpha\nbeta\n", "utf8");
    await writeFile(join(workspace, "many.txt"), "old old old\n", "utf8");
    await writeFile(join(outside, "outside.txt"), "secret\n", "utf8");
  });

  afterEach(async () => {
    await Promise.all([
      rm(workspace, { recursive: true, force: true }),
      rm(outside, { recursive: true, force: true }),
    ]);
  });

  it("publishes two explicit serial write schemas", () => {
    expect(searchReplaceTool.executionMode).toBe("serial");
    expect(writeFileTool.executionMode).toBe("serial");
    expect(searchReplaceTool.definition).toMatchObject({
      name: "search_replace",
      inputSchema: {
        required: ["path", "search", "replace"],
        additionalProperties: false,
      },
    });
    expect(writeFileTool.definition).toMatchObject({
      name: "write_file",
      inputSchema: {
        required: ["path", "content", "mode"],
        additionalProperties: false,
      },
    });
  });

  it("replaces one exact literal occurrence and returns a bounded summary", async () => {
    const observation = await execute(searchReplaceTool, {
      path: "one.txt",
      search: "alpha",
      replace: "ALPHA",
    });

    expect(observation.ok).toBe(true);
    expect(JSON.parse(observation.output)).toEqual({
      path: "one.txt",
      occurrencesReplaced: 1,
      bytesWritten: 11,
      operation: "search_replace",
    });
    expect(Buffer.byteLength(observation.output)).toBeLessThanOrEqual(
      CONTROLLED_EDIT_LIMITS.maxOutputBytes,
    );
    expect(await readFile(join(workspace, "one.txt"), "utf8")).toBe(
      "ALPHA\nbeta\n",
    );
  });

  it("rejects missing and default-ambiguous search without writing", async () => {
    const missing = await execute(searchReplaceTool, {
      path: "one.txt",
      search: "missing",
      replace: "new",
    });
    const ambiguous = await execute(searchReplaceTool, {
      path: "many.txt",
      search: "old",
      replace: "new",
    });

    expect(missing.errorCode).toBe("SEARCH_NOT_FOUND");
    expect(ambiguous).toMatchObject({
      errorCode: "SEARCH_AMBIGUOUS",
      errorDetails: { actualOccurrences: 3, expectedOccurrences: 1 },
    });
    expect(await readFile(join(workspace, "many.txt"), "utf8")).toBe(
      "old old old\n",
    );
  });

  it("allows multiple replacements only through an exact expected count", async () => {
    const mismatch = await execute(searchReplaceTool, {
      path: "many.txt",
      search: "old",
      replace: "new",
      expectedOccurrences: 2,
    });
    expect(mismatch).toMatchObject({
      errorCode: "SEARCH_MATCH_COUNT_MISMATCH",
      errorDetails: { actualOccurrences: 3, expectedOccurrences: 2 },
    });
    expect(await readFile(join(workspace, "many.txt"), "utf8")).toBe(
      "old old old\n",
    );

    const success = await execute(searchReplaceTool, {
      path: "many.txt",
      search: "old",
      replace: "new",
      expectedOccurrences: 3,
    });
    expect(success.ok).toBe(true);
    expect(await readFile(join(workspace, "many.txt"), "utf8")).toBe(
      "new new new\n",
    );
  });

  it("uses non-overlapping literal match-count semantics", async () => {
    await writeFile(join(workspace, "overlap.txt"), "aaa", "utf8");
    const observation = await execute(searchReplaceTool, {
      path: "overlap.txt",
      search: "aa",
      replace: "X",
      expectedOccurrences: 1,
    });

    expect(observation.ok).toBe(true);
    expect(await readFile(join(workspace, "overlap.txt"), "utf8")).toBe("Xa");
  });

  it("overwrites only in overwrite mode and preserves ordinary permissions", async () => {
    const target = join(workspace, "one.txt");
    await chmod(target, 0o754);
    const observation = await execute(writeFileTool, {
      path: "one.txt",
      content: "complete replacement\n",
      mode: "overwrite",
    });

    expect(observation.ok).toBe(true);
    expect(await readFile(target, "utf8")).toBe("complete replacement\n");
    expect((await stat(target)).mode & 0o777).toBe(0o754);

    const missing = await execute(writeFileTool, {
      path: "missing.txt",
      content: "x",
      mode: "overwrite",
    });
    expect(missing.errorCode).toBe("PATH_NOT_FOUND");
  });

  it("creates only a missing target and uses mode 0600", async () => {
    const created = await execute(writeFileTool, {
      path: "src/new.txt",
      content: "new file\n",
      mode: "create",
    });
    expect(created.ok).toBe(true);
    expect(await readFile(join(workspace, "src/new.txt"), "utf8")).toBe(
      "new file\n",
    );
    expect((await stat(join(workspace, "src/new.txt"))).mode & 0o777).toBe(
      0o600,
    );

    const exists = await execute(writeFileTool, {
      path: "one.txt",
      content: "must not replace",
      mode: "create",
    });
    expect(exists.errorCode).toBe("EDIT_CONFLICT");
    expect(await readFile(join(workspace, "one.txt"), "utf8")).toBe(
      "alpha\nbeta\n",
    );
  });

  it("rejects traversal, outside absolute paths, missing parents, and directories", async () => {
    const cases = await Promise.all([
      execute(writeFileTool, {
        path: "../escape.txt",
        content: "x",
        mode: "create",
      }),
      execute(writeFileTool, {
        path: join(outside, "outside.txt"),
        content: "x",
        mode: "overwrite",
      }),
      execute(writeFileTool, {
        path: "missing-parent/new.txt",
        content: "x",
        mode: "create",
      }),
      execute(writeFileTool, {
        path: "src",
        content: "x",
        mode: "overwrite",
      }),
    ]);

    expect(cases.map((item) => item.errorCode)).toEqual([
      "PATH_OUTSIDE_WORKSPACE",
      "PATH_OUTSIDE_WORKSPACE",
      "PATH_NOT_FOUND",
      "PATH_IS_DIRECTORY",
    ]);
    expect(await readFile(join(outside, "outside.txt"), "utf8")).toBe(
      "secret\n",
    );
  });

  it.each([
    ".env",
    ".env.local",
    ".git/config",
    "node_modules/pkg.js",
    "dist/output.js",
    "coverage/result.json",
    "local-notes/review.md",
    "credentials.json",
    "secrets.yaml",
    "private.pem",
    ".npmrc",
    ".ssh/config",
  ])("rejects protected overwrite and create target %s", async (path) => {
    const parent = join(workspace, path, "..");
    await mkdir(parent, { recursive: true });
    const observation = await execute(writeFileTool, {
      path,
      content: "sensitive",
      mode: "create",
    });
    expect(observation.errorCode).toBe("PROTECTED_PATH");
    expect(await lstat(join(workspace, path)).catch(() => undefined)).toBeUndefined();
  });

  it("rejects protected existing targets for both overwrite protocols", async () => {
    const target = join(workspace, ".env");
    await writeFile(target, "secret=old\n", "utf8");

    const overwrite = await execute(writeFileTool, {
      path: ".env",
      content: "secret=new\n",
      mode: "overwrite",
    });
    const search = await execute(searchReplaceTool, {
      path: ".env",
      search: "old",
      replace: "new",
    });

    expect(overwrite.errorCode).toBe("PROTECTED_PATH");
    expect(search.errorCode).toBe("PROTECTED_PATH");
    expect(await readFile(target, "utf8")).toBe("secret=old\n");
  });

  it("rejects final and parent symlinks even when they remain inside", async () => {
    await symlink(join(workspace, "one.txt"), join(workspace, "linked.txt"));
    await symlink(join(workspace, "src"), join(workspace, "linked-src"));

    const finalLink = await execute(searchReplaceTool, {
      path: "linked.txt",
      search: "alpha",
      replace: "changed",
    });
    const parentLink = await execute(writeFileTool, {
      path: "linked-src/new.txt",
      content: "x",
      mode: "create",
    });
    expect(finalLink.errorCode).toBe("SYMLINK_NOT_ALLOWED");
    expect(parentLink.errorCode).toBe("SYMLINK_NOT_ALLOWED");
    expect(await readFile(join(workspace, "one.txt"), "utf8")).toBe(
      "alpha\nbeta\n",
    );
  });

  it("opens read targets with nonblocking and no-follow flags before fstat", async () => {
    const observedFlags: number[] = [];
    const tool = createSearchReplaceTool({
      open: (async (path, flags, mode) => {
        if (
          String(path).endsWith("one.txt") &&
          typeof flags === "number"
        ) {
          observedFlags.push(flags);
        }
        return nodeOpen(path, flags, mode);
      }) as typeof nodeOpen,
    });
    const observation = await execute(tool, {
      path: "one.txt",
      search: "alpha",
      replace: "changed",
    });

    expect(observation.ok).toBe(true);
    expect(observedFlags.length).toBeGreaterThanOrEqual(2);
    for (const flags of observedFlags) {
      expect(flags & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW);
      expect(flags & constants.O_NONBLOCK).toBe(constants.O_NONBLOCK);
    }
  });

  it("rejects binary, invalid UTF-8, invalid input Unicode, and oversized data", async () => {
    await writeFile(join(workspace, "binary.bin"), Buffer.from([0, 1, 2]));
    await writeFile(join(workspace, "invalid.txt"), Buffer.from([0xc3, 0x28]));
    await writeFile(
      join(workspace, "large.txt"),
      "x".repeat(CONTROLLED_EDIT_LIMITS.maxFileBytes + 1),
      "utf8",
    );
    const observations = await Promise.all([
      execute(searchReplaceTool, {
        path: "binary.bin",
        search: "x",
        replace: "y",
      }),
      execute(searchReplaceTool, {
        path: "invalid.txt",
        search: "x",
        replace: "y",
      }),
      execute(writeFileTool, {
        path: "one.txt",
        content: "\ud800",
        mode: "overwrite",
      }),
      execute(writeFileTool, {
        path: "one.txt",
        content: "x".repeat(CONTROLLED_EDIT_LIMITS.maxFileBytes + 1),
        mode: "overwrite",
      }),
      execute(searchReplaceTool, {
        path: "large.txt",
        search: "x",
        replace: "y",
      }),
    ]);
    expect(observations.map((item) => item.errorCode)).toEqual([
      "BINARY_FILE",
      "INVALID_TEXT_ENCODING",
      "INVALID_TEXT_ENCODING",
      "EDIT_LIMIT_EXCEEDED",
      "FILE_TOO_LARGE",
    ]);
    expect(await readFile(join(workspace, "one.txt"), "utf8")).toBe(
      "alpha\nbeta\n",
    );
  });

  it("rejects existing targets with special POSIX mode bits", async () => {
    const target = join(workspace, "one.txt");
    const specialModeFilesystem = {
      stat: (async (path: Parameters<typeof stat>[0]) => {
        const result = await stat(path);
        if (String(path).endsWith("one.txt")) {
          Object.defineProperty(result, "mode", {
            value: result.mode | 0o4000,
          });
        }
        return result;
      }) as typeof stat,
    };
    const specialWriteTool = createWriteFileTool(specialModeFilesystem);
    const specialSearchTool = createSearchReplaceTool(specialModeFilesystem);

    const overwrite = await execute(specialWriteTool, {
      path: "one.txt",
      content: "changed",
      mode: "overwrite",
    });
    const search = await execute(specialSearchTool, {
      path: "one.txt",
      search: "alpha",
      replace: "changed",
    });

    expect(overwrite.errorCode).toBe("UNSUPPORTED_FILE_MODE");
    expect(search.errorCode).toBe("UNSUPPORTED_FILE_MODE");
    expect(await readFile(target, "utf8")).toBe("alpha\nbeta\n");
  });

  it("rejects invalid Unicode paths instead of aliasing the replacement character", async () => {
    const replacementPath = join(workspace, "\ufffd.txt");
    await writeFile(replacementPath, "untouched\n", "utf8");

    const writeObservation = await execute(writeFileTool, {
      path: "\ud800.txt",
      content: "must not write",
      mode: "overwrite",
    });
    const searchObservation = await execute(searchReplaceTool, {
      path: "\ud800.txt",
      search: "untouched",
      replace: "changed",
    });

    expect(writeObservation.errorCode).toBe("INVALID_TEXT_ENCODING");
    expect(searchObservation.errorCode).toBe("INVALID_TEXT_ENCODING");
    expect(await readFile(replacementPath, "utf8")).toBe("untouched\n");
  });

  it("rejects a replacement whose resulting file exceeds the byte limit", async () => {
    const observation = await execute(searchReplaceTool, {
      path: "one.txt",
      search: "alpha",
      replace: "x".repeat(CONTROLLED_EDIT_LIMITS.maxFileBytes),
    });
    expect(observation.errorCode).toBe("EDIT_LIMIT_EXCEEDED");
    expect(await readFile(join(workspace, "one.txt"), "utf8")).toBe(
      "alpha\nbeta\n",
    );
  });

  it("leaves an overwrite unchanged when atomic rename fails and removes staging", async () => {
    const tool = createWriteFileTool(
      {
        rename: async () => {
          throw new Error("injected rename failure");
        },
      },
      () => "rename-failure",
    );
    const observation = await execute(tool, {
      path: "one.txt",
      content: "new content",
      mode: "overwrite",
    });

    expect(observation).toMatchObject({
      errorCode: "EDIT_WRITE_FAILED",
      errorDetails: { committed: false },
    });
    expect(await readFile(join(workspace, "one.txt"), "utf8")).toBe(
      "alpha\nbeta\n",
    );
    expect((await readdir(workspace)).join("\n")).not.toContain(
      "controlled-edit-",
    );
  });

  it("rejects an inode swap even when replacement content is identical", async () => {
    const target = join(workspace, "one.txt");
    const displaced = join(workspace, "displaced.txt");
    let targetReadCount = 0;
    const tool = createSearchReplaceTool({
      open: (async (path, flags, mode) => {
        if (
          String(path).endsWith("/one.txt") &&
          typeof flags === "number" &&
          (flags & (constants.O_WRONLY | constants.O_RDWR)) === 0
        ) {
          targetReadCount += 1;
          if (targetReadCount === 2) {
            await nodeRename(target, displaced);
            await writeFile(target, "alpha\nbeta\n", "utf8");
          }
        }
        return nodeOpen(path, flags, mode);
      }) as typeof nodeOpen,
    });
    const observation = await execute(tool, {
      path: "one.txt",
      search: "alpha",
      replace: "changed",
    });

    expect(observation.errorCode).toBe("EDIT_CONFLICT");
    expect(await readFile(target, "utf8")).toBe("alpha\nbeta\n");
    expect((await readdir(workspace)).join("\n")).not.toContain(
      "controlled-edit-",
    );
  });

  it("never overwrites a create target that appears during the atomic link", async () => {
    const target = join(workspace, "raced.txt");
    const tool = createWriteFileTool(
      {
        link: async (source, destination) => {
          await writeFile(destination, "racer\n", "utf8");
          await nodeLink(source, destination);
        },
      },
      () => "create-race",
    );
    const observation = await execute(tool, {
      path: "raced.txt",
      content: "agent\n",
      mode: "create",
    });

    expect(observation.errorCode).toBe("EDIT_WRITE_FAILED");
    expect(await readFile(target, "utf8")).toBe("racer\n");
    expect((await readdir(workspace)).join("\n")).not.toContain(
      "controlled-edit-",
    );
  });

  it("returns an explicit recovery error if failed staging cleanup cannot complete", async () => {
    const tool = createWriteFileTool(
      {
        rename: async () => {
          throw new Error("injected rename failure");
        },
        unlink: async () => {
          throw new Error("injected cleanup failure");
        },
      },
      () => "cleanup-failure",
    );
    const observation = await execute(tool, {
      path: "one.txt",
      content: "new content",
      mode: "overwrite",
    });

    expect(observation).toMatchObject({
      errorCode: "EDIT_RECOVERY_FAILED",
      errorDetails: {
        committed: false,
        temporaryPath: "one.txt.controlled-edit-cleanup-failure.tmp",
      },
    });
    expect(await readFile(join(workspace, "one.txt"), "utf8")).toBe(
      "alpha\nbeta\n",
    );
  });

  it("reports committed true when create succeeds but its temp hard link remains", async () => {
    const tool = createWriteFileTool(
      {
        unlink: async () => {
          throw new Error("injected post-create cleanup failure");
        },
      },
      () => "create-cleanup-failure",
    );
    const observation = await execute(tool, {
      path: "created.txt",
      content: "published\n",
      mode: "create",
    });

    expect(observation).toMatchObject({
      errorCode: "EDIT_RECOVERY_FAILED",
      errorDetails: {
        committed: true,
        temporaryPath:
          "created.txt.controlled-edit-create-cleanup-failure.tmp",
      },
    });
    expect(await readFile(join(workspace, "created.txt"), "utf8")).toBe(
      "published\n",
    );
    expect((await readdir(workspace)).join("\n")).toContain(
      "created.txt.controlled-edit-create-cleanup-failure.tmp",
    );
  });

  it("returns structured AgentLoop errors that a FakeModel can recover from", async () => {
    const model = new FakeModel([
      {
        content: "Trying ambiguous replacement.",
        toolCalls: [
          {
            id: "ambiguous",
            name: "search_replace",
            input: { path: "many.txt", search: "old", replace: "new" },
          },
        ],
      },
      {
        content: "Retrying with the exact count.",
        toolCalls: [
          {
            id: "exact",
            name: "search_replace",
            input: {
              path: "many.txt",
              search: "old",
              replace: "new",
              expectedOccurrences: 3,
            },
          },
        ],
      },
      { content: "Edit complete.", toolCalls: [] },
    ]);
    const agent = new AgentLoop(
      model,
      new ToolRegistry([searchReplaceTool]),
      new InMemoryTrajectorySink(),
      { cwd: workspace, runIdFactory: () => "action-4b-run" },
    );
    const result = await agent.run("Replace the exact text.", {
      approvalCallback: approveForIsolatedTest,
    });

    expect(result.status).toBe("completed");
    expect(JSON.parse(result.messages[3]?.content ?? "")).toMatchObject({
      errorCode: "SEARCH_AMBIGUOUS",
      details: { actualOccurrences: 3, expectedOccurrences: 1 },
    });
    expect(await readFile(join(workspace, "many.txt"), "utf8")).toBe(
      "new new new\n",
    );
  });

  it("serializes multiple write tools in model-call order", async () => {
    const events: string[] = [];
    const first = trackedSerialTool("search_replace", "search", events);
    const second = trackedSerialTool("write_file", "write", events);
    const registry = new ToolRegistry([first, second]);

    await registry.executeCalls(
      [
        { id: "first", name: "search_replace", input: {} },
        { id: "second", name: "write_file", input: {} },
      ],
      { cwd: workspace },
    );

    expect(events).toEqual([
      "search:start",
      "search:end",
      "write:start",
      "write:end",
    ]);
  });

  async function execute(tool: Tool, input: unknown) {
    return new ToolRegistry([tool]).execute(
      { id: "edit-call", name: tool.definition.name, input },
      {
        cwd: workspace,
        approvalCallback: approveForIsolatedTest,
      },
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

function trackedSerialTool(
  name: string,
  label: string,
  events: string[],
): Tool {
  return {
    permission: {
      mode: "allow",
      reason: "isolated_ordering_test",
    },
    definition: { name, description: "", inputSchema: {} },
    executionMode: "serial",
    async execute() {
      events.push(`${label}:start`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push(`${label}:end`);
      return { output: label };
    },
  };
}
