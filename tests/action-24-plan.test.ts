import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { AgentLoop } from "../src/agent/agent-loop.js";
import { formatAgentEvent } from "../src/cli/event-renderer.js";
import type { ToolObservation } from "../src/core/types.js";
import { decodeGuiEvent } from "../src/gui-prototype/core-contract.js";
import { FakeModel } from "../src/models/fake-model.js";
import {
  PlanCoordinator,
  createPlanCoordinator,
} from "../src/planning/coordinator.js";
import {
  PLAN_PROPOSAL_TOOL_NAME,
  PLAN_SCHEMA_VERSION,
  type PlanProposal,
} from "../src/planning/contracts.js";
import { AgentSession } from "../src/session/agent-session.js";
import type { Tool } from "../src/tools/tool.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import { InMemoryTrajectorySink } from "../src/trajectory/trajectory.js";
import type { VerificationCompletionEvidence } from "../src/verification/contracts.js";

const readTool: Tool = {
  definition: { name: "read_safe", description: "read", inputSchema: { type: "object" } },
  readOnly: true,
  workspaceEffect: "none",
  executionMode: "parallel",
  permission: { mode: "allow", reason: "deterministic test read" },
  async execute() { return { output: "ok" }; },
};

const writeTool: Tool = {
  definition: { name: "write_safe", description: "write", inputSchema: { type: "object" } },
  readOnly: false,
  workspaceEffect: "may_modify",
  executionMode: "serial",
  permission: { mode: "ask", reason: "test approval", summarize: () => "bounded write" },
  async execute() { return { output: "changed", workspaceChange: { status: "changed", paths: ["safe.txt"] } }; },
};

const verificationTool: Tool = {
  definition: { name: "run_verification", description: "verify", inputSchema: { type: "object" } },
  readOnly: false,
  workspaceEffect: "verification",
  executionMode: "serial",
  permission: { mode: "allow", reason: "deterministic verification" },
  async execute() { return { output: "passed" }; },
};

function proposal(steps: PlanProposal["steps"]): PlanProposal {
  return { schemaVersion: PLAN_SCHEMA_VERSION, steps };
}

function step(
  stepId: string,
  dependsOn: string[] = [],
  category: "read" | "write" | "verification" | "control" = "read",
  verificationRequired = false,
) {
  return {
    stepId,
    objective: `bounded objective ${stepId}`,
    dependsOn,
    risk: { level: category === "write" ? "high" as const : "low" as const, reason: "bounded test risk" },
    allowedToolCategories: [category],
    verification: { required: verificationRequired, conditions: verificationRequired ? ["fresh gate must pass"] : [] },
  };
}

function evidence(
  status: VerificationCompletionEvidence["status"],
  required = true,
): VerificationCompletionEvidence {
  return {
    schemaVersion: 1,
    required,
    status,
    planId: "verification-plan",
    planDigest: "a".repeat(64),
    workspaceRevision: 1,
    requiredGateIds: required ? ["full"] : [],
    passedGateIds: status === "verified" ? ["full"] : [],
    reasonCode:
      status === "verified"
        ? "fresh_required_gates_passed"
        : status === "blocked"
          ? "verification_failed"
          : "missing_fresh_evidence",
  };
}

function observation(
  toolName: string,
  ok: boolean,
  errorCode?: string,
): ToolObservation {
  return {
    toolCallId: `call-${toolName}`,
    toolName,
    ok,
    output: ok ? "raw output must never enter projection" : "",
    ...(errorCode ? { errorCode, error: "raw error" } : {}),
  };
}

describe("Action 24 Core-owned planning", () => {
  it("advances a dependency-ordered multi-step plan through AgentLoop and emits one safe projection", async () => {
    const tools = new ToolRegistry([readTool]);
    const coordinator = createPlanCoordinator(tools);
    const model = new FakeModel([
      {
        content: "propose",
        toolCalls: [{ id: "plan-call", name: PLAN_PROPOSAL_TOOL_NAME, input: proposal([step("inspect"), step("confirm", ["inspect"])]) }],
      },
      { content: "inspect", toolCalls: [{ id: "read-1", name: "read_safe", input: {} }] },
      { content: "confirm", toolCalls: [{ id: "read-2", name: "read_safe", input: {} }] },
      { content: "done", toolCalls: [] },
    ]);
    const session = new AgentSession(
      new AgentLoop(model, tools, new InMemoryTrajectorySink(), {
        planCoordinator: coordinator,
        runIdFactory: () => "run-plan",
      }),
      { sessionIdFactory: () => "session-plan", runIdFactory: () => "run-plan" },
    );
    const events: Parameters<Parameters<typeof session.subscribe>[0]>[0][] = [];
    session.subscribe((event) => events.push(event));
    const result = await session.run("do bounded work");

    expect(result.stopReason).toBe("completed");
    expect(result.plan).toMatchObject({ status: "completed", completedCount: 2, stepCount: 2 });
    expect(model.requests.at(-1)?.messages.at(-1)?.content).toContain("Core-owned task plan projection");
    const planEvents = events.filter((event) => event.type === "plan_updated");
    expect(planEvents.length).toBeGreaterThanOrEqual(4);
    const terminal = planEvents.at(-1)!;
    expect(JSON.stringify(terminal)).not.toContain("bounded objective");
    expect(JSON.stringify(terminal)).not.toContain("raw output");
    expect(formatAgentEvent(terminal)).toContain("steps=2/2");
    expect(decodeGuiEvent({ schemaVersion: 1, ...terminal })).toEqual({ schemaVersion: 1, ...terminal });
  });

  it("allows FakeModel to propose a bounded local replan after failure without rewriting completed history", async () => {
    let attempts = 0;
    const flakyRead: Tool = {
      ...readTool,
      async execute() {
        attempts += 1;
        if (attempts === 1) throw new Error("deterministic failure");
        return { output: "ok" };
      },
    };
    const tools = new ToolRegistry([flakyRead]);
    const coordinator = createPlanCoordinator(tools);
    const model = new FakeModel([
      { content: "plan", toolCalls: [{ id: "plan-1", name: PLAN_PROPOSAL_TOOL_NAME, input: proposal([step("inspect")]) }] },
      { content: "try", toolCalls: [{ id: "read-fail", name: "read_safe", input: {} }] },
      { content: "replan", toolCalls: [{ id: "plan-2", name: PLAN_PROPOSAL_TOOL_NAME, input: proposal([step("inspect"), step("fallback", ["inspect"])]) }] },
      { content: "retry", toolCalls: [{ id: "read-ok", name: "read_safe", input: {} }] },
      { content: "fallback", toolCalls: [{ id: "read-ok-2", name: "read_safe", input: {} }] },
      { content: "done", toolCalls: [] },
    ]);
    const result = await new AgentLoop(model, tools, new InMemoryTrajectorySink(), {
      planCoordinator: coordinator,
      maxSteps: 8,
      runIdFactory: () => "run-replan",
    }).run("task");
    expect(result).toMatchObject({ stopReason: "completed", plan: { completedCount: 2 } });
    expect(attempts).toBe(3);

    const rewritten = coordinator.applyProposal(proposal([step("inspect"), { ...step("fallback", ["inspect"]), objective: "rewrite terminal history" }]));
    expect(rewritten).toMatchObject({ ok: false, errorCode: "INVALID_PLAN_PROPOSAL" });
  });

  it("blocks FakeModel proposal drift when the Core budget is exhausted", async () => {
    const tools = new ToolRegistry([readTool]);
    const coordinator = new PlanCoordinator({
      toolDescriptions: () => tools.descriptions(),
      maxProposals: 1,
      maxReplans: 1,
      maxNoProgressUpdates: 1,
    });
    const stable = proposal([step("inspect")]);
    const model = new FakeModel([
      { content: "plan", toolCalls: [{ id: "plan-1", name: PLAN_PROPOSAL_TOOL_NAME, input: stable }] },
      { content: "repeat", toolCalls: [{ id: "plan-2", name: PLAN_PROPOSAL_TOOL_NAME, input: stable }] },
      { content: "claim done", toolCalls: [] },
    ]);
    const result = await new AgentLoop(model, tools, new InMemoryTrajectorySink(), {
      planCoordinator: coordinator,
      maxSteps: 4,
      runIdFactory: () => "run-loop-budget",
    }).run("task");
    expect(result).toMatchObject({
      stopReason: "failed",
      plan: { status: "blocked", budget: { exhausted: true } },
    });
  });

  it("tracks approval waiting and denial as Core transitions", () => {
    const tools = new ToolRegistry([writeTool, verificationTool]);
    const coordinator = createPlanCoordinator(tools);
    coordinator.beginRun("task", "run-approval");
    coordinator.applyProposal(proposal([step("write", [], "write")]));
    coordinator.recordToolBatch([{ id: "write", name: "write_safe", input: {} }], [observation("write_safe", false, "APPROVAL_REQUIRED")]);
    expect(coordinator.projection()).toMatchObject({ awaitingApprovalCount: 1, blockedCount: 0 });
    coordinator.recordToolBatch([{ id: "write", name: "write_safe", input: {} }], [observation("write_safe", false, "APPROVAL_DENIED")]);
    expect(coordinator.projection()).toMatchObject({ awaitingApprovalCount: 0, blockedCount: 1 });
    expect(coordinator.projection().steps[0]?.blockerCategory).toBe("approval");
  });

  it("refuses completion without fresh verification and completes only after a fresh pass", () => {
    const tools = new ToolRegistry([writeTool, verificationTool]);
    const coordinator = createPlanCoordinator(tools);
    coordinator.beginRun("task", "run-verify");
    coordinator.applyProposal(proposal([step("write", [], "write", true)]));
    coordinator.recordToolBatch([{ id: "write", name: "write_safe", input: {} }], [observation("write_safe", true)]);
    expect(coordinator.assessCompletion().action).toBe("continue");
    expect(coordinator.projection().verifyingCount).toBe(1);
    coordinator.recordVerification(evidence("incomplete"));
    expect(coordinator.assessCompletion(evidence("incomplete")).action).toBe("continue");
    coordinator.recordToolBatch(
      [{ id: "verify", name: "run_verification", input: {} }],
      [observation("run_verification", true)],
    );
    expect(coordinator.projection().blockedCount).toBe(0);
    coordinator.recordVerification(evidence("verified"));
    expect(coordinator.assessCompletion(evidence("verified")).action).toBe("allow_completion");
  });

  it("cancels unfinished steps and rebuilds fresh-only recovery without evidence or authority", () => {
    const tools = new ToolRegistry([readTool]);
    const coordinator = createPlanCoordinator(tools);
    coordinator.beginRun("task", "run-old");
    coordinator.applyProposal(proposal([step("inspect"), step("later", ["inspect"])]));
    coordinator.recordToolBatch([{ id: "read", name: "read_safe", input: {} }], [observation("read_safe", true)]);
    expect(coordinator.snapshot().steps[0]?.evidence.length).toBe(1);

    const recovered = coordinator.beginRun("fresh instruction", "run-new", { freshOnlyRecovery: true, workspaceRevision: 2 });
    expect(recovered.staleCount).toBe(2);
    expect(coordinator.snapshot().steps.every((item) => item.evidence.length === 0)).toBe(true);
    expect(coordinator.snapshot().runId).toBe("run-new");
    coordinator.stop("cancelled");
    expect(coordinator.projection()).toMatchObject({ status: "cancelled" });
    expect(coordinator.projection().steps.every((item) => item.status === "cancelled")).toBe(true);
  });

  it("invalidates completed context-dependent steps and blocks proposal loops at the budget", () => {
    const tools = new ToolRegistry([readTool]);
    const coordinator = new PlanCoordinator({
      toolDescriptions: () => tools.descriptions(),
      maxProposals: 2,
      maxNoProgressUpdates: 2,
    });
    coordinator.beginRun("task", "run-budget");
    const stable = proposal([step("inspect")]);
    expect(coordinator.applyProposal(stable).ok).toBe(true);
    coordinator.recordToolBatch([{ id: "read", name: "read_safe", input: {} }], [observation("read_safe", true)]);
    expect(coordinator.projection().completedCount).toBe(1);
    coordinator.invalidateContext();
    expect(coordinator.projection()).toMatchObject({ staleCount: 1, completedCount: 0 });
    expect(coordinator.applyProposal(stable).ok).toBe(true);
    const exhausted = coordinator.applyProposal(stable);
    expect(exhausted).toMatchObject({ ok: false, errorCode: "PLAN_BUDGET_EXHAUSTED" });
    expect(coordinator.projection()).toMatchObject({ status: "blocked", blockedCount: 1 });
  });

  it("keeps renderer sources Node-free and rejects projections with free-text or extra authority", async () => {
    const contract = await readFile(new URL("../src/gui-prototype/core-contract.ts", import.meta.url), "utf8");
    const view = await readFile(new URL("../src/gui-prototype/core-view.ts", import.meta.url), "utf8");
    expect(`${contract}\n${view}`).not.toMatch(/from ["']node:/u);
    expect(`${contract}\n${view}`).not.toContain("planning/coordinator");

    const tools = new ToolRegistry([readTool]);
    const coordinator = createPlanCoordinator(tools);
    const plan = coordinator.beginRun("secret objective /private/path", "run-projection");
    const event = {
      schemaVersion: 1,
      sessionId: "session",
      runId: "run-projection",
      sequence: 1,
      timestamp: new Date(0).toISOString(),
      type: "plan_updated",
      plan,
    };
    expect(JSON.stringify(event)).not.toContain("secret objective");
    expect(JSON.stringify(event)).not.toContain("/private/path");
    expect(() => decodeGuiEvent({ ...event, plan: { ...plan, objective: "leak" } })).toThrow();
  });
});
