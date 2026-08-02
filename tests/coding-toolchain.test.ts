import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createInteractiveCodingToolRegistry } from "../src/tools/coding-toolchain.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import type { Tool } from "../src/tools/tool.js";

describe("Action 13 interactive coding toolchain", () => {
  it("publishes one unified fail-closed description for the bounded coding tools", () => {
    const registry = createInteractiveCodingToolRegistry();
    const descriptions = registry.descriptions();

    expect(
      descriptions.map(({ definition }) => definition.name),
    ).toEqual([
      "list_files",
      "read_file",
      "search_code",
      "inspect_workspace_changes",
      "run_command",
      "apply_patch",
      "search_replace",
      "write_file",
    ]);
    expect(
      descriptions.map(({ definition, safety }) => [
        definition.name,
        safety.readOnly,
        safety.concurrentSafe,
        safety.permission,
        safety.reason,
      ]),
    ).toEqual([
      ["list_files", true, true, "allow", "bounded_read_only_workspace_tool"],
      ["read_file", true, true, "allow", "bounded_read_only_workspace_tool"],
      ["search_code", true, true, "allow", "bounded_read_only_workspace_tool"],
      [
        "inspect_workspace_changes",
        true,
        true,
        "allow",
        "bounded_core_observed_workspace_change_metadata",
      ],
      ["run_command", true, true, "allow", "exact_read_only_command_policy"],
      ["apply_patch", false, false, "ask", "workspace_write"],
      ["search_replace", false, false, "ask", "workspace_write"],
      ["write_file", false, false, "ask", "workspace_write"],
    ]);

    descriptions[0]!.definition.name = "mutated";
    expect(registry.descriptions()[0]?.definition.name).toBe("list_files");
  });

  it("serializes a tool that claims parallel execution without declaring read-only", async () => {
    const timeline: string[] = [];
    const registry = new ToolRegistry([
      delayedTool("first", timeline),
      delayedTool("second", timeline),
    ]);

    await registry.executeCalls(
      [
        { id: "first", name: "first", input: {} },
        { id: "second", name: "second", input: {} },
      ],
      { cwd: process.cwd() },
    );

    expect(timeline).toEqual([
      "first:start",
      "first:end",
      "second:start",
      "second:end",
    ]);
    expect(registry.descriptions().map(({ safety }) => safety)).toEqual([
      {
        readOnly: false,
        concurrentSafe: false,
        permission: "allow",
        reason: "test",
      },
      {
        readOnly: false,
        concurrentSafe: false,
        permission: "allow",
        reason: "test",
      },
    ]);
  });

  it("allows bounded reads but fails closed before an unapproved integrated edit", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "action-13-toolchain-"));
    try {
      await writeFile(join(workspace, "one.txt"), "before\n", "utf8");
      const registry = createInteractiveCodingToolRegistry();

      const read = await registry.execute(
        {
          id: "read",
          name: "read_file",
          input: { path: "one.txt" },
        },
        { cwd: workspace },
      );
      const write = await registry.execute(
        {
          id: "write",
          name: "write_file",
          input: {
            path: "one.txt",
            content: "after\n",
            mode: "overwrite",
          },
        },
        { cwd: workspace },
      );

      expect(read).toMatchObject({ ok: true, output: "before\n" });
      expect(write).toMatchObject({
        ok: false,
        errorCode: "APPROVAL_REQUIRED",
      });
      expect(await readFile(join(workspace, "one.txt"), "utf8")).toBe(
        "before\n",
      );
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});

function delayedTool(name: string, timeline: string[]): Tool {
  return {
    definition: { name, description: "test", inputSchema: {} },
    executionMode: "parallel",
    permission: { mode: "allow", reason: "test" },
    async execute() {
      timeline.push(`${name}:start`);
      await new Promise<void>((resolve) => setImmediate(resolve));
      timeline.push(`${name}:end`);
      return { output: name };
    },
  };
}
