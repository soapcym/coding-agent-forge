import {
  mkdtemp,
  mkdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AgentLoop } from "../src/agent/agent-loop.js";
import type { ToolObservation } from "../src/core/types.js";
import { FakeModel } from "../src/models/fake-model.js";
import {
  FILE_TOOL_LIMITS,
  listFilesTool,
  readFileTool,
  readOnlyFilesystemTools,
  searchCodeTool,
} from "../src/tools/filesystem-tools.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import type { Tool } from "../src/tools/tool.js";
import { InMemoryTrajectorySink } from "../src/trajectory/trajectory.js";

describe("read-only filesystem tools", () => {
  let workspace: string;
  let outside: string;

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "studyAI-workspace-"));
    outside = await mkdtemp(join(tmpdir(), "studyAI-outside-"));
    await mkdir(join(workspace, "src"));
    await writeFile(
      join(workspace, "src", "alpha.ts"),
      "export const alpha = 'needle';\nexport const again = 'needle';\n",
      "utf8",
    );
    await writeFile(join(workspace, "README.md"), "workspace fixture\n", "utf8");
    await writeFile(join(outside, "secret.txt"), "outside secret\n", "utf8");
  });

  afterEach(async () => {
    await Promise.all([
      rm(workspace, { recursive: true, force: true }),
      rm(outside, { recursive: true, force: true }),
    ]);
  });

  it("publishes bounded read-only tool definitions through ToolRegistry", () => {
    const definitions = new ToolRegistry(readOnlyFilesystemTools).definitions();

    expect(definitions.map((definition) => definition.name)).toEqual([
      "list_files",
      "read_file",
      "search_code",
    ]);
    expect(definitions[0]?.inputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
    });
    expect(definitions[1]?.inputSchema).toMatchObject({
      required: ["path"],
    });
    expect(definitions[2]?.inputSchema).toMatchObject({
      required: ["query"],
    });
    expect(JSON.stringify(definitions)).toContain(
      "absolute file/directory path inside the workspace",
    );
  });

  it("accepts in-workspace absolute paths and normalizes outputs to relative paths", async () => {
    const listObservation = await execute(
      listFilesTool,
      { path: join(workspace, "src") },
      workspace,
    );
    const readObservation = await execute(
      readFileTool,
      { path: join(workspace, "README.md") },
      workspace,
    );
    const searchObservation = await execute(
      searchCodeTool,
      {
        path: join(workspace, "src", "alpha.ts"),
        query: "needle",
      },
      workspace,
    );

    expect(JSON.parse(listObservation.output)).toMatchObject({
      path: "src",
      entries: [{ path: "src/alpha.ts", type: "file" }],
    });
    expect(readObservation).toMatchObject({
      ok: true,
      output: "workspace fixture\n",
    });
    expect(JSON.parse(searchObservation.output)).toMatchObject({
      path: "src/alpha.ts",
      matchCount: 2,
      matches: [
        { path: "src/alpha.ts" },
        { path: "src/alpha.ts" },
      ],
    });
  });

  it("hides and rejects environment configuration files", async () => {
    const canary = "MINIMAX_KEY_CANARY_DO_NOT_EXPOSE";
    await writeFile(join(workspace, ".env"), canary, "utf8");
    await writeFile(join(workspace, ".env.local"), canary, "utf8");

    const listed = await execute(
      listFilesTool,
      { path: ".", recursive: true },
      workspace,
    );
    const read = await execute(readFileTool, { path: ".env" }, workspace);
    const caseVariantRead = await execute(
      readFileTool,
      { path: ".ENV" },
      workspace,
    );
    const directSearch = await execute(
      searchCodeTool,
      { path: ".env.local", query: "CANARY" },
      workspace,
    );
    const directorySearch = await execute(
      searchCodeTool,
      { path: ".", query: "CANARY" },
      workspace,
    );

    expect(listed.output).not.toContain(".env");
    expect(read).toMatchObject({ ok: false, errorCode: "PROTECTED_PATH" });
    expect(caseVariantRead).toMatchObject({
      ok: false,
      errorCode: "PROTECTED_PATH",
    });
    expect(directSearch).toMatchObject({
      ok: false,
      errorCode: "PROTECTED_PATH",
    });
    expect(directorySearch.output).not.toContain(canary);
    expect(JSON.parse(directorySearch.output)).toMatchObject({ matchCount: 0 });
  });

  it("lists workspace entries recursively and stops at the requested limit", async () => {
    const observation = await execute(
      listFilesTool,
      { path: ".", recursive: true, maxEntries: 2 },
      workspace,
    );

    expect(observation.ok).toBe(true);
    expect(JSON.parse(observation.output)).toMatchObject({
      path: ".",
      recursive: true,
      limit: 2,
      truncated: true,
    });
    expect(JSON.parse(observation.output).entries).toHaveLength(2);
  });

  it("returns a structured error when list_files receives a file", async () => {
    const observation = await execute(
      listFilesTool,
      { path: "README.md" },
      workspace,
    );

    expect(observation).toMatchObject({
      ok: false,
      errorCode: "PATH_NOT_DIRECTORY",
    });
  });

  it("reads a normal UTF-8 file through the AgentLoop", async () => {
    const model = new FakeModel([
      {
        content: "Reading the fixture.",
        toolCalls: [
          {
            id: "read-1",
            name: "read_file",
            input: { path: "README.md" },
          },
        ],
      },
      {
        content: "Observed the workspace fixture.",
        toolCalls: [],
      },
    ]);
    const trajectory = new InMemoryTrajectorySink();
    const agent = new AgentLoop(
      model,
      new ToolRegistry(readOnlyFilesystemTools),
      trajectory,
      {
        cwd: workspace,
        runIdFactory: () => "filesystem-agent-run",
      },
    );

    const result = await agent.run("Read README.md.");

    expect(result).toMatchObject({
      status: "completed",
      finalAnswer: "Observed the workspace fixture.",
      steps: 2,
    });
    expect(model.requests[0]?.tools.map((tool) => tool.name)).toEqual([
      "list_files",
      "read_file",
      "search_code",
    ]);
    expect(model.requests[1]?.messages.at(-1)).toEqual({
      role: "tool",
      toolCallId: "read-1",
      content: "workspace fixture\n",
    });
    expect(trajectory.steps[0]?.observations[0]).toMatchObject({
      ok: true,
      toolName: "read_file",
      output: "workspace fixture\n",
    });
  });

  it.each([
    ["list_files", listFilesTool, { path: "missing" }],
    ["read_file", readFileTool, { path: "missing.txt" }],
    [
      "search_code",
      searchCodeTool,
      { path: "missing", query: "needle" },
    ],
  ])(
    "returns PATH_NOT_FOUND for a missing path in %s",
    async (_name, tool, input) => {
      const observation = await execute(tool, input, workspace);

      expect(observation).toMatchObject({
        ok: false,
        errorCode: "PATH_NOT_FOUND",
      });
    },
  );

  it("returns PATH_IS_DIRECTORY when read_file receives a directory", async () => {
    const observation = await execute(
      readFileTool,
      { path: "src" },
      workspace,
    );

    expect(observation).toMatchObject({
      ok: false,
      errorCode: "PATH_IS_DIRECTORY",
    });
  });

  it("rejects a read that exceeds the caller's file-size limit", async () => {
    const observation = await execute(
      readFileTool,
      { path: "README.md", maxBytes: 4 },
      workspace,
    );

    expect(observation).toMatchObject({
      ok: false,
      errorCode: "FILE_TOO_LARGE",
    });
  });

  it("enforces the hard read/output boundary before returning content", async () => {
    await Promise.all([
      writeFile(
        join(workspace, "at-limit.txt"),
        Buffer.alloc(FILE_TOOL_LIMITS.maxOutputBytes, "a"),
      ),
      writeFile(
        join(workspace, "over-limit.txt"),
        Buffer.alloc(FILE_TOOL_LIMITS.maxOutputBytes + 1, "a"),
      ),
    ]);

    const atLimit = await execute(
      readFileTool,
      { path: "at-limit.txt" },
      workspace,
    );
    const overLimit = await execute(
      readFileTool,
      { path: "over-limit.txt" },
      workspace,
    );

    expect(atLimit.ok).toBe(true);
    expect(Buffer.byteLength(atLimit.output, "utf8")).toBe(
      FILE_TOOL_LIMITS.maxOutputBytes,
    );
    expect(overLimit).toMatchObject({
      ok: false,
      errorCode: "FILE_TOO_LARGE",
      output: "",
    });
  });

  it("rejects invalid UTF-8 reads and skips invalid UTF-8 during search", async () => {
    await writeFile(
      join(workspace, "invalid.txt"),
      Buffer.from([0xc3, 0x28]),
    );

    const readObservation = await execute(
      readFileTool,
      { path: "invalid.txt" },
      workspace,
    );
    const searchObservation = await execute(
      searchCodeTool,
      { path: ".", query: "needle" },
      workspace,
    );

    expect(readObservation).toMatchObject({
      ok: false,
      errorCode: "INVALID_TEXT_ENCODING",
    });
    expect(searchObservation.ok).toBe(true);
    expect(JSON.parse(searchObservation.output)).toMatchObject({
      skippedBinaryFiles: 1,
      matchCount: 2,
    });
  });

  it("searches a file or directory and reports no matches without failing", async () => {
    const fileObservation = await execute(
      searchCodeTool,
      { path: "src/alpha.ts", query: "needle" },
      workspace,
    );
    const noMatchObservation = await execute(
      searchCodeTool,
      { path: "src", query: "absent" },
      workspace,
    );

    expect(fileObservation.ok).toBe(true);
    expect(JSON.parse(fileObservation.output)).toMatchObject({
      matchCount: 2,
      truncated: false,
      matches: [
        { path: "src/alpha.ts", line: 1, column: 23 },
        { path: "src/alpha.ts", line: 2, column: 23 },
      ],
    });
    expect(noMatchObservation.ok).toBe(true);
    expect(JSON.parse(noMatchObservation.output)).toMatchObject({
      matchCount: 0,
      matches: [],
      truncated: false,
    });
  });

  it("bounds search results and skips files over the search file-size limit", async () => {
    await writeFile(
      join(workspace, "large.txt"),
      Buffer.alloc(FILE_TOOL_LIMITS.maxSearchFileBytes + 1, "a"),
    );

    const observation = await execute(
      searchCodeTool,
      { path: ".", query: "needle", maxResults: 1 },
      workspace,
    );
    const output = JSON.parse(observation.output);

    expect(observation.ok).toBe(true);
    expect(output).toMatchObject({
      matchCount: 1,
      skippedLargeFiles: 1,
      truncated: true,
    });
    expect(Buffer.byteLength(observation.output, "utf8")).toBeLessThanOrEqual(
      FILE_TOOL_LIMITS.maxOutputBytes,
    );
  });

  it("caps recursive listing and search by independent visited-entry budgets", async () => {
    await Promise.all([
      writeFile(join(workspace, "one.txt"), "one\n", "utf8"),
      writeFile(join(workspace, "two.txt"), "two\n", "utf8"),
      writeFile(join(workspace, "three.txt"), "three\n", "utf8"),
    ]);

    const listObservation = await execute(
      listFilesTool,
      {
        path: ".",
        recursive: true,
        maxEntries: 20,
        maxVisitedEntries: 2,
      },
      workspace,
    );
    const searchObservation = await execute(
      searchCodeTool,
      {
        path: ".",
        query: "not-present",
        maxVisitedEntries: 2,
      },
      workspace,
    );

    expect(JSON.parse(listObservation.output)).toMatchObject({
      visitedEntries: 2,
      visitedLimit: 2,
      truncated: true,
    });
    expect(JSON.parse(searchObservation.output)).toMatchObject({
      visitedEntries: 2,
      truncated: true,
      limits: { maxVisitedEntries: 2 },
    });
  });

  it("returns a structured filesystem error to the model as role:tool", async () => {
    const model = new FakeModel([
      {
        content: "Trying an escaped read.",
        toolCalls: [
          {
            id: "escaped-read",
            name: "read_file",
            input: { path: "../outside.txt" },
          },
        ],
      },
      {
        content: "Recovered from the filesystem error.",
        toolCalls: [],
      },
    ]);
    const trajectory = new InMemoryTrajectorySink();
    const agent = new AgentLoop(
      model,
      new ToolRegistry(readOnlyFilesystemTools),
      trajectory,
      {
        cwd: workspace,
        runIdFactory: () => "filesystem-error-run",
      },
    );

    const result = await agent.run("Attempt an escaped read.");

    expect(result).toMatchObject({
      status: "completed",
      finalAnswer: "Recovered from the filesystem error.",
      steps: 2,
    });
    expect(model.requests[1]?.messages.at(-1)).toEqual({
      role: "tool",
      toolCallId: "escaped-read",
      isError: true,
      content:
        '{"errorCode":"PATH_OUTSIDE_WORKSPACE","error":"Path escapes workspace: ../outside.txt"}',
    });
    expect(trajectory.steps[0]?.observations[0]).toMatchObject({
      ok: false,
      errorCode: "PATH_OUTSIDE_WORKSPACE",
      toolName: "read_file",
    });
  });

  it.each([
    ["list_files", listFilesTool, { path: "../outside" }],
    ["read_file", readFileTool, { path: "../outside/secret.txt" }],
    ["search_code", searchCodeTool, { path: "../outside", query: "secret" }],
  ])(
    "rejects lexical workspace escape for %s",
    async (_name, tool, input) => {
      const observation = await execute(tool, input, workspace);

      expect(observation).toMatchObject({
        ok: false,
        errorCode: "PATH_OUTSIDE_WORKSPACE",
      });
    },
  );

  it.each([
    ["list_files", listFilesTool, (outsidePath: string) => ({ path: outsidePath })],
    [
      "read_file",
      readFileTool,
      (outsidePath: string) => ({ path: join(outsidePath, "secret.txt") }),
    ],
    [
      "search_code",
      searchCodeTool,
      (outsidePath: string) => ({ path: outsidePath, query: "secret" }),
    ],
  ])(
    "rejects an outside-workspace absolute path for %s",
    async (_name, tool, makeInput) => {
      const observation = await execute(
        tool,
        makeInput(outside),
        workspace,
      );

      expect(observation).toMatchObject({
        ok: false,
        errorCode: "PATH_OUTSIDE_WORKSPACE",
      });
    },
  );

  it.each([
    ["list_files", listFilesTool, { path: "outside-link" }],
    ["read_file", readFileTool, { path: "secret-link" }],
    ["search_code", searchCodeTool, { path: "outside-link", query: "secret" }],
  ])(
    "rejects symlink workspace escape for %s",
    async (_name, tool, input) => {
      await Promise.all([
        symlink(outside, join(workspace, "outside-link")),
        symlink(
          join(outside, "secret.txt"),
          join(workspace, "secret-link"),
        ),
      ]);

      const observation = await execute(tool, input, workspace);

      expect(observation).toMatchObject({
        ok: false,
        errorCode: "PATH_OUTSIDE_WORKSPACE",
      });
    },
  );

  it.each([
    ["list_files", listFilesTool, { recursive: "yes" }],
    ["read_file", readFileTool, { path: "" }],
    ["search_code empty query", searchCodeTool, { query: "", maxResults: 0 }],
    [
      "search_code unknown field",
      searchCodeTool,
      { query: "needle", unexpected: true },
    ],
    [
      "search_code visited limit",
      searchCodeTool,
      { query: "needle", maxVisitedEntries: 0 },
    ],
  ])(
    "returns INVALID_INPUT for malformed parameters to %s",
    async (_name, tool, input) => {
      const observation = await execute(tool, input, workspace);

      expect(observation).toMatchObject({
        ok: false,
        errorCode: "INVALID_INPUT",
      });
    },
  );
});

async function execute(
  tool: Tool,
  input: unknown,
  cwd: string,
): Promise<ToolObservation> {
  return new ToolRegistry([tool]).execute(
    {
      id: `call-${tool.definition.name}`,
      name: tool.definition.name,
      input,
    },
    { cwd },
  );
}
