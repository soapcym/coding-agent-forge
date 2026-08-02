import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  AgentLoop,
  type AgentLoopObservation,
} from "../src/agent/agent-loop.js";
import {
  PROJECT_CONTEXT_LIMITS,
  ProjectContextManager,
  projectContextProjection,
} from "../src/context/project-context.js";
import { decodeGuiEvent } from "../src/gui-prototype/core-contract.js";
import { FakeModel } from "../src/models/fake-model.js";
import { formatAgentEvent } from "../src/cli/event-renderer.js";
import { searchCodeTool } from "../src/tools/filesystem-tools.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import { createInspectWorkspaceChangesTool } from "../src/tools/workspace-changes-tool.js";
import { InMemoryTrajectorySink } from "../src/trajectory/trajectory.js";

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "project-context-"));
  await mkdir(join(root, "src", "nested"), { recursive: true });
  await writeFile(
    join(root, "AGENTS.md"),
    "# Rules\nUse deterministic offline tests. Never read .env.\nAPI_KEY=rule-secret-canary\n",
    "utf8",
  );
  await writeFile(
    join(root, "src", "nested", "CLAUDE.md"),
    "# Nested\nOnly applies below this directory.\n",
    "utf8",
  );
  await writeFile(
    join(root, "src", "agent.ts"),
    [
      "export function before() {",
      "  return 'needle';",
      "}",
      "export function after() {}",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(join(root, ".env.local"), "API_KEY=secret-canary\n", "utf8");
  return root;
}

describe("Action 23 project understanding", () => {
  it("loads bounded root rules, defers nested rules, and builds a sourced working set", async () => {
    const root = await fixture();
    const manager = new ProjectContextManager({
      cwd: root,
      nowFactory: () => new Date("2026-08-02T10:00:00.000Z"),
    });

    const prepared = await manager.prepare({
      task: "Change the agent function and verify it.",
      reason: "task_start",
    });

    expect(prepared.snapshot.rules).toEqual([
      expect.objectContaining({
        path: "AGENTS.md",
        scope: "workspace_root",
        contentIncluded: true,
        freshness: "current",
      }),
      expect.objectContaining({
        path: "src/nested/CLAUDE.md",
        scope: "nested_on_demand",
        contentIncluded: false,
      }),
    ]);
    expect(prepared.snapshot.repoMap.selection?.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "src/agent.ts" }),
      ]),
    );
    expect(prepared.snapshot.workingSet).toMatchObject({
      goal: {
        text: "Change the agent function and verify it.",
        source: "fresh_user_instruction",
      },
      constraints: [
        expect.objectContaining({
          source: expect.objectContaining({
            kind: "project_rule",
            reference: "AGENTS.md",
            freshness: "current",
          }),
        }),
      ],
      confirmedFacts: [
        expect.objectContaining({
          source: expect.objectContaining({ kind: "repo_map" }),
        }),
      ],
    });
    expect(prepared.snapshot.budget.promptBytes).toBeLessThanOrEqual(
      PROJECT_CONTEXT_LIMITS.maxPromptBytes,
    );
    expect(JSON.stringify(prepared.snapshot)).not.toContain("secret-canary");
    expect(prepared.messages[0]?.content).toContain(
      "Use deterministic offline tests",
    );
    expect(prepared.messages[0]?.content).not.toContain("rule-secret-canary");
    expect(prepared.snapshot.rules[0]?.redacted).toBe(true);
  });

  it("keeps raw tool output out of the working set and invalidates facts after writes", async () => {
    const root = await fixture();
    let now = 0;
    const manager = new ProjectContextManager({
      cwd: root,
      nowFactory: () => new Date(`2026-08-02T10:00:0${now++}.000Z`),
    });
    await manager.prepare({ task: "Inspect and edit agent.", reason: "task_start" });

    manager.recordToolBatch(
      [{ id: "read", name: "read_file", input: { path: "src/agent.ts" } }],
      [{
        toolCallId: "read",
        toolName: "read_file",
        ok: true,
        output: "RAW-TOOL-OUTPUT-CANARY",
      }],
      () => "none",
    );
    manager.recordToolBatch(
      [{ id: "write", name: "apply_patch", input: {} }],
      [{
        toolCallId: "write",
        toolName: "apply_patch",
        ok: true,
        output: "RAW-WRITE-OUTPUT-CANARY",
        workspaceChange: { status: "changed", paths: ["src/agent.ts"] },
      }],
      () => "may_modify",
    );

    const snapshot = manager.snapshot()!;
    expect(snapshot.workingSet.files.read[0]).toMatchObject({
      path: "src/agent.ts",
      source: { freshness: "stale" },
    });
    expect(snapshot.workingSet.files.modified[0]?.path).toBe("src/agent.ts");
    expect(snapshot.workingSet.confirmedFacts[0]?.source.freshness).toBe("stale");
    expect(snapshot.workingSet.invalidations.at(-1)?.reason).toBe(
      "workspace_mutation",
    );
    expect(JSON.stringify(snapshot)).not.toContain("RAW-TOOL-OUTPUT-CANARY");
    expect(JSON.stringify(snapshot)).not.toContain("RAW-WRITE-OUTPUT-CANARY");

    manager.recordToolBatch(
      [{ id: "partial", name: "apply_patch", input: {} }],
      [{
        toolCallId: "partial",
        toolName: "apply_patch",
        ok: false,
        output: "",
        errorCode: "PATCH_RECOVERY_FAILED",
        error: "manual recovery may be required",
      }],
      () => "may_modify",
    );
    expect(manager.snapshot()?.workingSet.invalidations.at(-1)?.reason).toBe(
      "unknown_workspace_mutation",
    );
  });

  it("rebuilds changed rules and Repo Map for a fresh-only recovery run", async () => {
    const root = await fixture();
    const manager = new ProjectContextManager({ cwd: root });
    const model = new FakeModel(
      [
        { content: "first", toolCalls: [] },
        { content: "recovered", toolCalls: [] },
      ],
    );
    const events: AgentLoopObservation[] = [];
    const agent = new AgentLoop(
      model,
      new ToolRegistry(),
      new InMemoryTrajectorySink(),
      { cwd: root, projectContext: manager },
    );

    await agent.run("First instruction", {
      observer: { observe: (event) => events.push(event) },
    });
    const firstDigest = manager.snapshot()?.rules[0]?.digest;
    await writeFile(
      join(root, "AGENTS.md"),
      "# Rules\nRecovery must use the changed rule.\n",
      "utf8",
    );
    await agent.run("Fresh recovery instruction", {
      verificationMode: "fresh_only_recovery",
      observer: { observe: (event) => events.push(event) },
    });

    expect(manager.snapshot()?.rules[0]?.digest).not.toBe(firstDigest);
    expect(manager.snapshot()?.workingSet.invalidations.at(-1)?.reason).toBe(
      "recovery",
    );
    expect(
      events.filter((event) => event.type === "project_context_ready"),
    ).toEqual([
      expect.objectContaining({
        type: "project_context_ready",
        context: expect.objectContaining({ rebuildReason: "task_start" }),
      }),
      expect.objectContaining({
        type: "project_context_ready",
        context: expect.objectContaining({ rebuildReason: "recovery" }),
      }),
    ]);
    expect(model.requests[1]?.messages.some((message) =>
      message.content.includes("Recovery must use the changed rule")
    )).toBe(true);
  });

  it("uses one path-free projection for the TUI and strict GUI decoder", async () => {
    const root = await fixture();
    const prepared = await new ProjectContextManager({ cwd: root }).prepare({
      task: "Understand the project.",
      reason: "task_start",
    });
    const context = projectContextProjection(prepared.snapshot);
    const event = {
      schemaVersion: 1 as const,
      sessionId: "session-1",
      runId: "run-1",
      sequence: 1,
      timestamp: "2026-08-02T10:00:00.000Z",
      type: "project_context_ready" as const,
      context,
    };

    expect(decodeGuiEvent(event)).toEqual(event);
    expect(formatAgentEvent(event)).toContain("project context rebuilt");
    expect(JSON.stringify(event)).not.toMatch(
      /(?:AGENTS\.md|src\/agent\.ts|workspaceId|snapshotDigest|digest|RAW)/u,
    );
    expect(() =>
      decodeGuiEvent({
        ...event,
        context: { ...context, path: "/private/workspace" },
      })
    ).toThrow("Invalid GUI event semantics");
  });

  it("returns bounded search context without widening filesystem authority", async () => {
    const root = await fixture();
    await writeFile(
      join(root, "src", "agent.ts"),
      [
        'const apiKey = "tool-secret-canary";',
        "export const needle = true;",
        "export const safe = true;",
        "",
      ].join("\n"),
      "utf8",
    );
    const observation = await new ToolRegistry([searchCodeTool]).execute(
      {
        id: "search",
        name: "search_code",
        input: {
          path: "src/agent.ts",
          query: "needle",
          contextLines: 1,
        },
      },
      { cwd: root },
    );
    expect(observation.ok).toBe(true);
    expect(JSON.parse(observation.output)).toMatchObject({
      contextLines: 1,
      matches: [{
        path: "src/agent.ts",
        line: 2,
        contextBefore: ["const apiKey=[REDACTED];"],
        contextAfter: ["export const safe = true;"],
      }],
    });
    expect(observation.output).not.toContain("tool-secret-canary");
  });

  it("reports only bounded Core-observed current-task changes", async () => {
    const root = await fixture();
    const manager = new ProjectContextManager({ cwd: root });
    await manager.prepare({ task: "Edit the agent.", reason: "task_start" });
    manager.recordToolBatch(
      [{ id: "write", name: "apply_patch", input: {} }],
      [{
        toolCallId: "write",
        toolName: "apply_patch",
        ok: true,
        output: "RAW-OUTPUT-MUST-NOT-APPEAR",
        workspaceChange: { status: "changed", paths: ["src/agent.ts"] },
      }],
      () => "may_modify",
    );

    const observation = await new ToolRegistry([
      createInspectWorkspaceChangesTool(() => manager.snapshot()),
    ]).execute(
      { id: "changes", name: "inspect_workspace_changes", input: {} },
      { cwd: root },
    );

    expect(observation.ok).toBe(true);
    const output = JSON.parse(observation.output);
    expect(output).toMatchObject({
      status: "ready",
      scope: "current_task_core_observed",
      includesPreexistingWorkspaceChanges: false,
      entries: [
        expect.objectContaining({
          status: "core_observed_modified",
          path: "src/agent.ts",
        }),
      ],
    });
    expect(observation.output).not.toContain("RAW-OUTPUT-MUST-NOT-APPEAR");
  });

  it("truncates oversized rule content inside the explicit project-context budget", async () => {
    const root = await fixture();
    await writeFile(
      join(root, "AGENTS.md"),
      `# Rules\n${"bounded-rule ".repeat(4_000)}`,
      "utf8",
    );
    const prepared = await new ProjectContextManager({ cwd: root }).prepare({
      task: "Respect the budget.",
      reason: "task_start",
    });
    expect(prepared.snapshot.rules[0]).toMatchObject({ truncated: true });
    expect(prepared.snapshot.budget.promptBytes).toBeLessThanOrEqual(
      PROJECT_CONTEXT_LIMITS.maxPromptBytes,
    );
    expect(prepared.projection.budget.truncated).toBe(true);
  });
});
