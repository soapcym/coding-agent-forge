import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type {
  ShellRunRequest,
  ShellRunResult,
} from "../src/runtime/shell-runtime.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import { createRunVerificationTool } from "../src/tools/verification-tool.js";
import {
  VerificationCoordinator,
} from "../src/verification/coordinator.js";
import { createVerificationPlan } from "../src/verification/planner.js";
import {
  projectVerificationPlan,
  projectVerificationResult,
} from "../src/verification/projection.js";
import {
  MacOsSandboxedVerificationRunner,
  VERIFICATION_MINIMAL_ENVIRONMENT,
  VerificationRuntimeError,
  type VerificationProcessRunner,
} from "../src/verification/runtime.js";
import type {
  VerificationCommand,
  VerificationResultStatus,
} from "../src/verification/contracts.js";
import type {
  VerificationFreshnessProvider,
} from "../src/verification/workspace-freshness.js";

const cwd = process.cwd();
const stableDigest = createHash("sha256").update("stable").digest("hex");

class StableFreshness implements VerificationFreshnessProvider {
  constructor(private readonly digest = stableDigest) {}

  async capture(_cwd: string, paths: readonly string[]) {
    return {
      digest: this.digest,
      fileCount: paths.length,
      totalBytes: paths.length,
    };
  }
}

class MutableFreshness implements VerificationFreshnessProvider {
  digest = stableDigest;

  async capture(_cwd: string, paths: readonly string[]) {
    return {
      digest: this.digest,
      fileCount: paths.length,
      totalBytes: paths.length,
    };
  }
}

class QueueRunner implements VerificationProcessRunner {
  readonly commands: VerificationCommand[] = [];

  constructor(private readonly results: ShellRunResult[]) {}

  async run(command: VerificationCommand): Promise<ShellRunResult> {
    this.commands.push(structuredClone(command));
    const result = this.results.shift();
    if (!result) throw new Error("No fake verification result remains.");
    return structuredClone(result);
  }
}

function processResult(
  input: Partial<ShellRunResult> = {},
): ShellRunResult {
  return {
    status: "completed",
    exitCode: 0,
    signal: null,
    stdout: "",
    stderr: "",
    outputTruncated: false,
    ...input,
  };
}

function ids(...values: string[]): () => string {
  let index = 0;
  return () => values[index++] ?? `generated-${index}`;
}

function coordinator(
  results: ShellRunResult[],
  idFactory = ids("plan-1", "result-1", "result-2", "result-3"),
) {
  const runner = new QueueRunner(results);
  const value = new VerificationCoordinator({
    cwd,
    runner,
    freshnessProvider: new StableFreshness(),
    idFactory,
    nowFactory: () => new Date("2026-08-02T12:00:00.000Z"),
  });
  value.beginRun("run-1");
  return { coordinator: value, runner };
}

describe("Core-owned verification plan and runtime", () => {
  it("selects exact focused and full gates from a known source change", () => {
    const plan = createVerificationPlan({
      cwd,
      workspaceRevision: 3,
      changedPaths: ["src/session/events.ts"],
      unknownMutation: false,
      changesTruncated: false,
      changeSetDigest: stableDigest,
      freshnessAvailable: true,
      idFactory: () => "plan-source",
      nowFactory: () => new Date("2026-08-02T12:00:00.000Z"),
    });

    expect(plan.selection).toEqual({
      status: "ready",
      reasonCodes: ["focused_then_full"],
    });
    expect(plan.changeScope).toMatchObject({
      workspaceRevision: 3,
      paths: ["src/session/events.ts"],
      categories: ["source"],
      unknownMutation: false,
    });
    expect(plan.candidates.map((gate) => [gate.gateId, gate.selected])).toEqual([
      ["focused", true],
      ["full", true],
    ]);
    for (const gate of plan.candidates) {
      expect(gate.risk.approval).toEqual({
        required: true,
        reason: "executes_project_code",
      });
      for (const command of gate.commands) {
        expect(command).toMatchObject({
          executable: process.execPath,
          cwd,
          networkAccess: "denied",
          environment: "minimal_no_secrets",
        });
        expect(command.argv[0]).toMatch(/^\//u);
      }
    }

    const projection = projectVerificationPlan(plan);
    expect(projection.requiredGates.map((gate) => gate.gateId)).toEqual([
      "focused",
      "full",
    ]);
    expect(JSON.stringify(projection)).not.toContain(cwd);
    expect(JSON.stringify(projection)).not.toContain("argv");
    expect(JSON.stringify(projection)).not.toContain("executable");
    expect(JSON.stringify(projection)).not.toContain("paths");
  });

  it("states when verification is unnecessary or cannot be selected reliably", () => {
    const empty = createVerificationPlan({
      cwd,
      workspaceRevision: 0,
      changedPaths: [],
      unknownMutation: false,
      changesTruncated: false,
      changeSetDigest: stableDigest,
      freshnessAvailable: true,
      idFactory: () => "plan-empty",
      nowFactory: () => new Date("2026-08-02T12:00:00.000Z"),
    });
    expect(empty.selection.status).toBe("not_required");
    expect(empty.candidates.every((gate) => !gate.selected)).toBe(true);

    const ambiguous = createVerificationPlan({
      cwd,
      workspaceRevision: 1,
      changedPaths: ["firmware/image.bin"],
      unknownMutation: false,
      changesTruncated: false,
      changeSetDigest: stableDigest,
      freshnessAvailable: true,
      idFactory: () => "plan-ambiguous",
      nowFactory: () => new Date("2026-08-02T12:00:00.000Z"),
    });
    expect(ambiguous.selection.status).toBe("no_reliable_gate");
    expect(ambiguous.selection.reasonCodes).toContain("unsupported_change_category");
    expect(ambiguous.candidates.every((gate) => !gate.selected)).toBe(true);

    const unknown = createVerificationPlan({
      cwd,
      workspaceRevision: 1,
      changedPaths: [],
      unknownMutation: true,
      changesTruncated: false,
      changeSetDigest: stableDigest,
      freshnessAvailable: false,
      idFactory: () => "plan-unknown",
      nowFactory: () => new Date("2026-08-02T12:00:00.000Z"),
    });
    expect(unknown.selection.status).toBe("needs_user_decision");
    expect(unknown.selection.reasonCodes).toContain("unknown_workspace_mutation");
  });

  it("requires fresh passing evidence from every selected gate", async () => {
    const { coordinator: core, runner } = coordinator([
      processResult(),
      processResult(),
      processResult(),
      processResult(),
      processResult(),
    ]);
    core.recordMutation({ paths: ["src/session/events.ts"] });
    const plan = await core.ensurePlan();
    expect(core.completionEvidence().status).toBe("incomplete");

    const focused = await core.runSelectedGate({
      planId: plan.planId,
      planDigest: plan.planDigest,
      gateId: "focused",
      workspaceRevision: plan.freshness.workspaceRevision,
    });
    expect(focused.status).toBe("passed");
    expect(core.completionEvidence()).toMatchObject({
      status: "incomplete",
      passedGateIds: ["focused"],
    });

    const full = await core.runSelectedGate({
      planId: plan.planId,
      planDigest: plan.planDigest,
      gateId: "full",
      workspaceRevision: plan.freshness.workspaceRevision,
    });
    expect(full.status).toBe("passed");
    expect(core.completionEvidence()).toMatchObject({
      required: true,
      status: "verified",
      requiredGateIds: ["focused", "full"],
      passedGateIds: ["focused", "full"],
    });
    expect(runner.commands).toHaveLength(5);
  });

  it.each<{
    name: string;
    process: ShellRunResult;
    expected: VerificationResultStatus;
    reason: string;
  }>([
    {
      name: "non-zero exit",
      process: processResult({ exitCode: 2, stderr: "src/a.ts:1 error" }),
      expected: "failed",
      reason: "non_zero_exit",
    },
    {
      name: "timeout",
      process: processResult({ status: "timed_out", exitCode: null }),
      expected: "timed_out",
      reason: "command_timed_out",
    },
    {
      name: "cancellation",
      process: processResult({ status: "cancelled", exitCode: null }),
      expected: "cancelled",
      reason: "command_cancelled",
    },
  ])("records $name without treating it as a tool crash", async ({ process, expected, reason }) => {
    const { coordinator: core } = coordinator([process]);
    core.recordMutation({ paths: ["src/session/events.ts"] });
    const plan = await core.ensurePlan();
    const result = await core.runSelectedGate({
      planId: plan.planId,
      planDigest: plan.planDigest,
      gateId: "focused",
      workspaceRevision: plan.freshness.workspaceRevision,
    });
    expect(result).toMatchObject({ status: expected, reason });
    expect(core.completionEvidence().status).toBe("blocked");
  });

  it("skips a stale plan after any later mutation", async () => {
    const { coordinator: core, runner } = coordinator([]);
    core.recordMutation({ paths: ["src/session/events.ts"] });
    const plan = await core.ensurePlan();
    core.recordMutation({ paths: ["src/session/events.ts"] });
    const result = await core.runSelectedGate({
      planId: plan.planId,
      planDigest: plan.planDigest,
      gateId: "focused",
      workspaceRevision: plan.freshness.workspaceRevision,
    });
    expect(result).toMatchObject({
      status: "skipped",
      reason: "stale_plan",
      freshness: { fresh: false },
    });
    expect(runner.commands).toHaveLength(0);
  });

  it("replans when changed content becomes stale after gates pass", async () => {
    const freshness = new MutableFreshness();
    const runner = new QueueRunner(Array.from({ length: 5 }, () => processResult()));
    const core = new VerificationCoordinator({
      cwd,
      runner,
      freshnessProvider: freshness,
      idFactory: ids("plan-1", "result-1", "result-2", "plan-2"),
      nowFactory: () => new Date("2026-08-02T12:00:00.000Z"),
    });
    core.beginRun("run-1");
    core.recordMutation({ paths: ["src/session/events.ts"] });
    const plan = await core.ensurePlan();
    for (const gateId of ["focused", "full"] as const) {
      await core.runSelectedGate({
        planId: plan.planId,
        planDigest: plan.planDigest,
        gateId,
        workspaceRevision: plan.freshness.workspaceRevision,
      });
    }
    expect(core.completionEvidence().status).toBe("verified");

    freshness.digest = createHash("sha256").update("changed").digest("hex");
    const decision = await core.assessCompletionAttempt();
    expect(decision.action).toBe("continue_verification");
    if (decision.action !== "continue_verification") {
      throw new Error("Expected a fresh verification plan.");
    }
    expect(decision.plan).toMatchObject({
      planId: "plan-2",
      freshness: { workspaceRevision: 2, changeSetDigest: freshness.digest },
    });
    expect(decision.evidence).toMatchObject({
      status: "incomplete",
      passedGateIds: [],
    });
  });

  it("passes only a minimal environment into a no-network sandbox request", async () => {
    const requests: ShellRunRequest[] = [];
    const shell = {
      async run(request: ShellRunRequest) {
        requests.push(structuredClone(request));
        return processResult();
      },
    };
    const plan = createVerificationPlan({
      cwd,
      workspaceRevision: 1,
      changedPaths: ["src/session/events.ts"],
      unknownMutation: false,
      changesTruncated: false,
      changeSetDigest: stableDigest,
      freshnessAvailable: true,
      idFactory: () => "plan-runtime",
      nowFactory: () => new Date("2026-08-02T12:00:00.000Z"),
    });
    const command = plan.candidates[0]!.commands[0]!;
    process.env.VERIFICATION_TEST_SECRET = "must-not-leak";
    try {
      if (process.platform === "darwin") {
        await new MacOsSandboxedVerificationRunner(shell).run(command);
        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({
          executable: "/usr/bin/sandbox-exec",
          environment: VERIFICATION_MINIMAL_ENVIRONMENT,
        });
        expect(requests[0]!.args.join(" ")).toContain("deny network*");
        expect(JSON.stringify(requests[0]!.environment)).not.toContain(
          "VERIFICATION_TEST_SECRET",
        );
        expect(JSON.stringify(requests[0]!.environment)).not.toContain(
          "must-not-leak",
        );
      } else {
        await expect(
          new MacOsSandboxedVerificationRunner(shell).run(command),
        ).rejects.toMatchObject({
          code: "ISOLATION_UNAVAILABLE",
        });
      }
    } finally {
      delete process.env.VERIFICATION_TEST_SECRET;
    }
  });

  it("reports an enclosing Seatbelt restriction as unavailable without fallback", async () => {
    if (process.platform !== "darwin") return;
    const shell = {
      async run(_request: ShellRunRequest) {
        return processResult({
          exitCode: 71,
          stderr: "sandbox-exec: sandbox_apply: Operation not permitted\n",
        });
      },
    };
    const plan = createVerificationPlan({
      cwd,
      workspaceRevision: 1,
      changedPaths: ["src/session/events.ts"],
      unknownMutation: false,
      changesTruncated: false,
      changeSetDigest: stableDigest,
      freshnessAvailable: true,
      idFactory: () => "plan-runtime-unavailable",
      nowFactory: () => new Date("2026-08-02T12:00:00.000Z"),
    });
    await expect(
      new MacOsSandboxedVerificationRunner(shell).run(
        plan.candidates[0]!.commands[0]!,
      ),
    ).rejects.toMatchObject({
      code: "ISOLATION_UNAVAILABLE",
    });
  });

  it("uses the existing ask permission boundary and never accepts arbitrary argv", async () => {
    const { coordinator: core, runner } = coordinator([
      processResult(),
      processResult(),
    ]);
    core.recordMutation({ paths: ["src/session/events.ts"] });
    const plan = await core.ensurePlan();
    const request = {
      planId: plan.planId,
      planDigest: plan.planDigest,
      gateId: "focused",
      workspaceRevision: plan.freshness.workspaceRevision,
    } as const;
    const registry = new ToolRegistry([createRunVerificationTool(core)]);
    const denied = await registry.execute(
      { id: "call-1", name: "run_verification", input: request },
      { cwd },
    );
    expect(denied).toMatchObject({ ok: false, errorCode: "APPROVAL_REQUIRED" });
    expect(runner.commands).toHaveLength(0);

    const approved = await registry.execute(
      { id: "call-2", name: "run_verification", input: request },
      {
        cwd,
        approvalCallback: async (approval) => ({
          requestId: approval.requestId,
          callDigest: approval.callDigest,
          decision: "approved",
        }),
      },
    );
    expect(approved.ok).toBe(true);
    expect(JSON.parse(approved.output)).toMatchObject({ status: "passed" });
    expect(runner.commands).toHaveLength(2);

    const arbitrary = await registry.execute(
      {
        id: "call-3",
        name: "run_verification",
        input: { ...request, argv: ["curl", "https://example.com"] },
      },
      {
        cwd,
        approvalCallback: async (approval) => ({
          requestId: approval.requestId,
          callDigest: approval.callDigest,
          decision: "approved",
        }),
      },
    );
    expect(arbitrary).toMatchObject({
      ok: false,
      errorCode: "APPROVAL_INPUT_INVALID",
    });
  });

  it("keeps controlled diagnostics out of renderer-safe result projections", async () => {
    const { coordinator: core } = coordinator([
      processResult({
        exitCode: 1,
        stderr: `${cwd}/src/a.ts:1 secret=top-secret`,
      }),
    ]);
    core.recordMutation({ paths: ["src/session/events.ts"] });
    const plan = await core.ensurePlan();
    const result = await core.runSelectedGate({
      planId: plan.planId,
      planDigest: plan.planDigest,
      gateId: "focused",
      workspaceRevision: plan.freshness.workspaceRevision,
    });
    expect(result.commands[0]?.diagnostic).toContain("<workspace>");
    expect(result.commands[0]?.diagnostic).toContain("[REDACTED]");
    const projection = projectVerificationResult(result);
    expect(projection.diagnosticAvailable).toBe(true);
    expect(projection).not.toHaveProperty("diagnostic");
    expect(JSON.stringify(projection)).not.toContain(cwd);
    expect(JSON.stringify(projection)).not.toContain("top-secret");
  });
});
