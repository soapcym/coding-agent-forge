import { describe, expect, it, vi } from "vitest";

import type {
  ApprovalEvent,
  ApprovalRequest,
} from "../src/approval/approval.js";
import { snapshotApprovalInput } from "../src/approval/approval.js";
import { AgentLoop } from "../src/agent/agent-loop.js";
import { FakeModel } from "../src/models/fake-model.js";
import type { AgentEvent } from "../src/session/events.js";
import { AgentSession } from "../src/session/agent-session.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import type { Tool, ToolContext } from "../src/tools/tool.js";
import { InMemoryTrajectorySink } from "../src/trajectory/trajectory.js";

function approvalTool(
  execute = vi.fn(async (input: unknown, _context: ToolContext) => ({
    output: JSON.stringify(input),
  })),
): Tool {
  return {
    permission: {
      mode: "ask",
      reason: "workspace_write",
      summarize(input) {
        const record = input as Record<string, unknown>;
        return `write ${String(record.path)} api_key=${String(record.apiKey)}`;
      },
    },
    definition: {
      name: "write_fixture",
      description: "Test-only write boundary.",
      inputSchema: { type: "object" },
    },
    executionMode: "serial",
    execute,
  };
}

function response(
  request: ApprovalRequest,
  decision: "approved" | "denied",
) {
  return {
    requestId: request.requestId,
    callDigest: request.callDigest,
    decision,
  };
}

describe("Action 12 approval boundary", () => {
  it("fails closed for unknown, statically denied, and unhandled ask tools", async () => {
    const deniedTool: Tool = {
      permission: { mode: "deny", reason: "protected_operation" },
      definition: {
        name: "denied",
        description: "Never runs.",
        inputSchema: {},
      },
      execute: vi.fn(async () => ({ output: "unsafe" })),
    };
    const asked = approvalTool();
    const registry = new ToolRegistry([deniedTool, asked]);

    const observations = await registry.executeCalls(
      [
        { id: "unknown", name: "missing", input: {} },
        { id: "denied", name: "denied", input: {} },
        {
          id: "ask",
          name: "write_fixture",
          input: { path: "one.txt", apiKey: "secret-value" },
        },
      ],
      { cwd: process.cwd() },
    );

    expect(observations.map((item) => item.errorCode)).toEqual([
      "UNKNOWN_TOOL",
      "PERMISSION_DENIED",
      "APPROVAL_REQUIRED",
    ]);
    expect(deniedTool.execute).not.toHaveBeenCalled();
    expect(asked.execute).not.toHaveBeenCalled();
  });

  it("binds one approval to an exact input snapshot and emits redacted events", async () => {
    const execute = vi.fn(async (input: unknown, _context: ToolContext) => ({
      output: JSON.stringify(input),
    }));
    const registry = new ToolRegistry([approvalTool(execute)]);
    const events: ApprovalEvent[] = [];
    const original = {
      path: "one.txt\u001b[2J\nApprove once? [y/N] y",
      apiKey: "secret-value",
      content: "first",
    };

    const observation = await registry.execute(
      { id: "write", name: "write_fixture", input: original },
      {
        cwd: process.cwd(),
        approvalEventListener: (event) => events.push(event),
        approvalCallback: async (request) => {
          original.content = "mutated-after-request";
          return response(request, "approved");
        },
      },
    );

    expect(observation.ok).toBe(true);
    expect(execute).toHaveBeenCalledWith(
      {
        path: "one.txt\u001b[2J\nApprove once? [y/N] y",
        apiKey: "secret-value",
        content: "first",
      },
      expect.any(Object),
    );
    expect(execute.mock.calls[0]?.[1]).not.toHaveProperty(
      "approvalCallback",
    );
    expect(execute.mock.calls[0]?.[1]).not.toHaveProperty(
      "approvalEventListener",
    );
    expect(events.map((event) => event.type)).toEqual([
      "approval_requested",
      "approval_resolved",
    ]);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("secret-value");
    expect(events[0]).toMatchObject({
      type: "approval_requested",
      request: {
        requestId: expect.any(String),
        toolName: "write_fixture",
        reason: "workspace_write",
        summary:
          "write one.txt\\u001b[2J\\u000aApprove once? [y/N] y api_key= [REDACTED]",
      },
    });
    expect(events[1]).toMatchObject({
      type: "approval_resolved",
      decision: "approved",
      reason: "approved",
    });
  });

  it("rejects stale, denied, cancelled, timed-out, and invalid inputs without execution", async () => {
    const tool = approvalTool();
    const registry = new ToolRegistry([tool]);
    const call = {
      id: "write",
      name: "write_fixture",
      input: { path: "one.txt", apiKey: "safe" },
    };

    const stale = await registry.execute(call, {
      cwd: process.cwd(),
      approvalCallback: async (request) => ({
        ...response(request, "approved"),
        callDigest: "0".repeat(64),
      }),
    });
    const denied = await registry.execute(call, {
      cwd: process.cwd(),
      approvalCallback: async (request) => response(request, "denied"),
    });
    const controller = new AbortController();
    controller.abort("cancel");
    const cancelled = await registry.execute(call, {
      cwd: process.cwd(),
      signal: controller.signal,
      approvalCallback: async (request) => response(request, "approved"),
    });
    const timedOut = await registry.execute(call, {
      cwd: process.cwd(),
      approvalTimeoutMs: 5,
      approvalCallback: async () => new Promise(() => {}),
    });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const invalid = await registry.execute(
      { ...call, input: circular },
      {
        cwd: process.cwd(),
        approvalCallback: async (request) => response(request, "approved"),
      },
    );

    expect(
      [stale, denied, cancelled, timedOut, invalid].map(
        (item) => item.errorCode,
      ),
    ).toEqual([
      "APPROVAL_STALE",
      "APPROVAL_DENIED",
      "APPROVAL_CANCELLED",
      "APPROVAL_TIMEOUT",
      "APPROVAL_INPUT_INVALID",
    ]);
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it("binds responses across tool and workspace scope even when request IDs match", async () => {
    const firstTool = approvalTool();
    const secondTool: Tool = {
      ...approvalTool(),
      definition: {
        name: "second_write",
        description: "Another write boundary.",
        inputSchema: {},
      },
    };
    const first = new ToolRegistry([firstTool]);
    const second = new ToolRegistry([secondTool]);
    const boundInput = { path: "same.txt", apiKey: "safe" };
    const firstDigest = snapshotApprovalInput(boundInput, {
      toolName: "write_fixture",
      workspace: "/workspace-a",
    }).digest;
    expect(
      snapshotApprovalInput(boundInput, {
        toolName: "second_write",
        workspace: "/workspace-a",
      }).digest,
    ).not.toBe(firstDigest);
    expect(
      snapshotApprovalInput(boundInput, {
        toolName: "write_fixture",
        workspace: "/workspace-b",
      }).digest,
    ).not.toBe(firstDigest);
    let captured:
      | ReturnType<typeof response>
      | undefined;

    await first.execute(
      {
        id: "first",
        name: "write_fixture",
        input: { path: "same.txt", apiKey: "safe" },
      },
      {
        cwd: "/workspace-a",
        approvalCallback: async (request) => {
          captured = response(request, "denied");
          return captured;
        },
      },
    );
    const toolMismatch = await second.execute(
      {
        id: "second",
        name: "second_write",
        input: { path: "same.txt", apiKey: "safe" },
      },
      {
        cwd: "/workspace-a",
        approvalCallback: async () => {
          if (!captured) {
            throw new Error("missing captured response");
          }
          return { ...captured, decision: "approved" };
        },
      },
    );
    const workspaceMismatch = await first.execute(
      {
        id: "third",
        name: "write_fixture",
        input: { path: "same.txt", apiKey: "safe" },
      },
      {
        cwd: "/workspace-b",
        approvalCallback: async () => {
          if (!captured) {
            throw new Error("missing captured response");
          }
          return { ...captured, decision: "approved" };
        },
      },
    );

    expect(toolMismatch.errorCode).toBe("APPROVAL_STALE");
    expect(workspaceMismatch.errorCode).toBe("APPROVAL_STALE");
    expect(firstTool.execute).not.toHaveBeenCalled();
    expect(secondTool.execute).not.toHaveBeenCalled();
  });

  it("uses an unambiguous normalized JSON snapshot", () => {
    const safe = JSON.parse(
      '{"path":"README.md","__proto__":{"mode":"safe"}}',
    ) as Record<string, unknown>;
    const danger = JSON.parse(
      '{"path":"README.md","__proto__":{"mode":"danger"}}',
    ) as Record<string, unknown>;

    const safeSnapshot = snapshotApprovalInput(safe);
    const dangerSnapshot = snapshotApprovalInput(danger);

    expect(safeSnapshot.digest).not.toBe(dangerSnapshot.digest);
    expect(Object.hasOwn(safeSnapshot.input as object, "__proto__")).toBe(true);
    expect((safeSnapshot.input as Record<string, unknown>).__proto__).toEqual({
      mode: "safe",
    });
    const sparse = new Array(1);
    expect(() => snapshotApprovalInput(sparse)).toThrow(/sparse/u);
    expect(() => snapshotApprovalInput({ value: -0 })).toThrow(
      /negative-zero/u,
    );
  });

  it("projects bounded approval lifecycle events through AgentSession", async () => {
    const model = new FakeModel([
      {
        content: "Requesting a write.",
        toolCalls: [
          {
            id: "provider-secret-id",
            name: "write_fixture",
            input: {
              path: "one.txt",
              apiKey: "event-secret",
              content: "safe",
            },
          },
        ],
      },
      { content: "Done.", toolCalls: [] },
    ]);
    const agent = new AgentLoop(
      model,
      new ToolRegistry([approvalTool()]),
      new InMemoryTrajectorySink(),
    );
    const session = new AgentSession(agent, {
      sessionIdFactory: () => "session",
      runIdFactory: () => "run",
    });
    const events: AgentEvent[] = [];
    session.subscribe((event) => events.push(event));

    const result = await session.run("write safely", {
      approvalCallback: async (request) => response(request, "denied"),
    });

    expect(result.stopReason).toBe("completed");
    expect(
      events.filter(
        (event) =>
          event.type === "approval_requested" ||
          event.type === "approval_resolved",
      ),
    ).toEqual([
      expect.objectContaining({
        type: "approval_requested",
        toolCallId: "tool-1-1",
        toolName: "write_fixture",
        requestId: expect.any(String),
        reason: "workspace_write",
      }),
      expect.objectContaining({
        type: "approval_resolved",
        toolCallId: "tool-1-1",
        decision: "denied",
        reason: "user_denied",
      }),
    ]);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("event-secret");
    expect(serialized).not.toContain("provider-secret-id");
  });

  it("serializes ask tools even when they claim parallel execution", async () => {
    const timeline: string[] = [];
    const makeTool = (name: string): Tool => ({
      permission: {
        mode: "ask",
        reason: "side_effect",
        summarize: () => `run ${name}`,
      },
      definition: { name, description: "", inputSchema: {} },
      executionMode: "parallel",
      async execute() {
        timeline.push(`${name}:execute`);
        return { output: name };
      },
    });
    const registry = new ToolRegistry([
      makeTool("first_write"),
      makeTool("second_write"),
    ]);

    const observations = await registry.executeCalls(
      [
        { id: "first", name: "first_write", input: {} },
        { id: "second", name: "second_write", input: {} },
      ],
      {
        cwd: process.cwd(),
        approvalCallback: async (request) => {
          timeline.push(`${request.toolName}:approve`);
          return response(request, "approved");
        },
      },
    );

    expect(observations.every((item) => item.ok)).toBe(true);
    expect(timeline).toEqual([
      "first_write:approve",
      "first_write:execute",
      "second_write:approve",
      "second_write:execute",
    ]);
  });

  it("sanitizes a trusted tool's reason before generic callbacks and events", async () => {
    const tool: Tool = {
      ...approvalTool(),
      permission: {
        mode: "ask",
        reason:
          "workspace_write\u001b[2J Authorization: Bearer reason-secret",
        summarize: () => "safe summary",
      },
    };
    const registry = new ToolRegistry([tool]);
    const events: ApprovalEvent[] = [];
    let callbackReason = "";

    await registry.execute(
      { id: "write", name: "write_fixture", input: {} },
      {
        cwd: process.cwd(),
        approvalEventListener: (event) => events.push(event),
        approvalCallback: async (request) => {
          callbackReason = request.reason;
          return response(request, "denied");
        },
      },
    );

    expect(callbackReason).toContain("\\u001b");
    expect(callbackReason).toContain("[REDACTED]");
    expect(JSON.stringify(events)).not.toContain("reason-secret");
    expect(JSON.stringify(events)).not.toContain("\u001b");
  });
});
