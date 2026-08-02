import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { AgentLoop } from "../src/agent/agent-loop.js";
import type {
  Message,
  ModelRequest,
  ModelResponse,
} from "../src/core/types.js";
import { FakeModel } from "../src/models/fake-model.js";
import { AgentSession } from "../src/session/agent-session.js";
import type { AgentEvent } from "../src/session/events.js";
import { createWriteFileTool } from "../src/tools/controlled-edit-tools.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import { createRunVerificationTool } from "../src/tools/verification-tool.js";
import { InMemoryTrajectorySink } from "../src/trajectory/trajectory.js";
import { VerificationCoordinator } from "../src/verification/coordinator.js";
import type {
  VerificationCommand,
  VerificationResult,
} from "../src/verification/contracts.js";
import type { VerificationProcessRunner } from "../src/verification/runtime.js";
import type { ShellRunResult } from "../src/runtime/shell-runtime.js";
import { formatAgentEvent } from "../src/cli/event-renderer.js";
import {
  GUI_CORE_SCHEMA_VERSION,
  decodeGuiEvent,
} from "../src/gui-prototype/core-contract.js";

const workspaces: string[] = [];

afterEach(async () => {
  await Promise.all(
    workspaces.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

type RunnerStep =
  | ShellRunResult
  | ((command: VerificationCommand, signal?: AbortSignal) => ShellRunResult);

class QueueRunner implements VerificationProcessRunner {
  readonly commands: VerificationCommand[] = [];

  constructor(private readonly steps: RunnerStep[]) {}

  async run(
    command: VerificationCommand,
    signal?: AbortSignal,
  ): Promise<ShellRunResult> {
    this.commands.push(structuredClone(command));
    const step = this.steps.shift();
    if (!step) throw new Error("No verification runner step remains.");
    return structuredClone(
      typeof step === "function" ? step(command, signal) : step,
    );
  }
}

function commandResult(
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

async function createWorkspace(): Promise<string> {
  const workspace = await mkdtemp(join(tmpdir(), "studyai-verification-"));
  workspaces.push(workspace);
  await mkdir(join(workspace, "src/session"), { recursive: true });
  await writeFile(
    join(workspace, "src/session/value.ts"),
    "export const value = 'original';\n",
    "utf8",
  );
  return workspace;
}

function editResponse(content: string, id: string): ModelResponse {
  return {
    content: "Applying the requested source change.",
    toolCalls: [
      {
        id,
        name: "write_file",
        input: {
          path: "src/session/value.ts",
          content,
          mode: "overwrite",
        },
      },
    ],
  };
}

function completionAttempt(content = "The change is complete."): ModelResponse {
  return { content, toolCalls: [] };
}

function verificationResponder() {
  let call = 0;
  return (request: ModelRequest): ModelResponse => {
    const directive = [...request.messages]
      .reverse()
      .find(
        (message) =>
          message.role === "system" &&
          message.content.startsWith("Core verification requirement"),
      );
    if (!directive) return completionAttempt();
    const bindings = directive.content
      .split("\n")
      .filter((line) => /^- (?:focused|full): /u.test(line))
      .map((line) => JSON.parse(line.slice(line.indexOf("{") )) as {
        planId: string;
        planDigest: string;
        gateId: "focused" | "full";
        workspaceRevision: number;
      });
    const results = verificationResults(request.messages);
    const next = bindings.find(
      (binding) =>
        !results.some(
          (result) =>
            result.planId === binding.planId &&
            result.gateId === binding.gateId &&
            result.status === "passed" &&
            result.freshness.fresh,
        ),
    );
    if (!next) return completionAttempt("Fresh focused and full gates passed.");
    call += 1;
    return {
      content: `Selecting Core gate ${next.gateId}.`,
      toolCalls: [
        {
          id: `verification-call-${call}`,
          name: "run_verification",
          input: next,
        },
      ],
    };
  };
}

function verificationResults(messages: readonly Message[]): VerificationResult[] {
  const results: VerificationResult[] = [];
  for (const message of messages) {
    if (message.role !== "tool") continue;
    try {
      const value = JSON.parse(message.content) as Partial<VerificationResult>;
      if (
        value.schemaVersion === 1 &&
        typeof value.planId === "string" &&
        typeof value.gateId === "string" &&
        typeof value.status === "string" &&
        value.freshness?.fresh !== undefined
      ) {
        results.push(value as VerificationResult);
      }
    } catch {
      // Non-verification tool observations are intentionally ignored.
    }
  }
  return results;
}

async function buildHarness(input: {
  workspace: string;
  model: FakeModel;
  runner: QueueRunner;
  maxSteps?: number;
}) {
  let id = 0;
  let run = 0;
  const coordinator = new VerificationCoordinator({
    cwd: input.workspace,
    runner: input.runner,
    idFactory: () => `verification-${++id}`,
    nowFactory: () => new Date("2026-08-02T13:00:00.000Z"),
  });
  const registry = new ToolRegistry([
    createWriteFileTool(),
    createRunVerificationTool(coordinator),
  ]);
  const loop = new AgentLoop(
    input.model,
    registry,
    new InMemoryTrajectorySink(),
    {
      cwd: input.workspace,
      maxSteps: input.maxSteps ?? 12,
      verificationCoordinator: coordinator,
    },
  );
  const session = new AgentSession(loop, {
    sessionIdFactory: () => "session-verification",
    runIdFactory: () => `run-${++run}`,
    nowFactory: () => new Date("2026-08-02T13:00:00.000Z"),
  });
  const events: AgentEvent[] = [];
  session.subscribe((event) => events.push(event));
  const approvals: string[] = [];
  const approve = async (request: {
    requestId: string;
    callDigest: string;
    toolName: string;
  }) => {
    approvals.push(request.toolName);
    return {
      requestId: request.requestId,
      callDigest: request.callDigest,
      decision: "approved" as const,
    };
  };
  return { coordinator, events, session, approvals, approve };
}

describe("verification-gated AgentLoop and shared Session projection", () => {
  it("lets FakeModel choose Core-selected gates and completes only after fresh passes", async () => {
    const workspace = await createWorkspace();
    const responder = verificationResponder();
    const model = new FakeModel(
      [
        editResponse("export const value = 'changed';\n", "edit-1"),
        completionAttempt(),
        responder,
      ],
      { repeatLastResponse: true },
    );
    const runner = new QueueRunner(Array.from({ length: 5 }, () => commandResult()));
    const harness = await buildHarness({ workspace, model, runner });

    const result = await harness.session.run("Change the source value.", {
      approvalCallback: harness.approve,
    });

    expect(result.stopReason).toBe("completed");
    expect(result.verification).toMatchObject({
      required: true,
      status: "verified",
      requiredGateIds: ["focused", "full"],
      passedGateIds: ["focused", "full"],
    });
    expect(await readFile(join(workspace, "src/session/value.ts"), "utf8")).toBe(
      "export const value = 'changed';\n",
    );
    expect(runner.commands).toHaveLength(5);
    expect(model.requests.some((request) =>
      request.tools.some((tool) => tool.name === "run_verification"),
    )).toBe(true);
    expect(
      harness.events
        .filter((event) => event.type === "task_state_changed")
        .map((event) => event.state),
    ).toContain("verifying");
    expect(harness.events.at(-2)).toMatchObject({
      type: "task_state_changed",
      state: "completed",
    });

    const verificationEvent = harness.events.find(
      (event) => event.type === "verification_planned",
    );
    expect(verificationEvent?.type).toBe("verification_planned");
    if (!verificationEvent || verificationEvent.type !== "verification_planned") {
      throw new Error("Missing verification plan event.");
    }
    const tui = JSON.parse(formatAgentEvent(verificationEvent, "json")) as AgentEvent;
    const gui = decodeGuiEvent({
      schemaVersion: GUI_CORE_SCHEMA_VERSION,
      ...verificationEvent,
    });
    expect(gui.type).toBe("verification_planned");
    if (gui.type !== "verification_planned" || tui.type !== "verification_planned") {
      throw new Error("Unexpected verification projection type.");
    }
    expect(gui.verification).toEqual(tui.verification);
    expect(JSON.stringify(gui.verification)).not.toContain(workspace);
    expect(JSON.stringify(gui.verification)).not.toContain("argv");
    expect(() =>
      decodeGuiEvent({
        schemaVersion: GUI_CORE_SCHEMA_VERSION,
        ...verificationEvent,
        verification: {
          ...verificationEvent.verification,
          cwd: workspace,
        },
      }),
    ).toThrow();
  });

  it("repairs after a non-zero result, creates a new plan, and reruns focused plus full", async () => {
    const workspace = await createWorkspace();
    const responder = verificationResponder();
    const model = new FakeModel(
      [
        editResponse("export const value = 'broken';\n", "edit-broken"),
        completionAttempt(),
        responder,
        editResponse("export const value = 'fixed';\n", "edit-fixed"),
        completionAttempt("The failure was repaired."),
        responder,
      ],
      { repeatLastResponse: true },
    );
    const runner = new QueueRunner([
      commandResult({ exitCode: 1, stderr: "typecheck failed" }),
      ...Array.from({ length: 5 }, () => commandResult()),
    ]);
    const harness = await buildHarness({ workspace, model, runner });

    const result = await harness.session.run("Repair and verify the value.", {
      approvalCallback: harness.approve,
    });

    expect(result.stopReason).toBe("completed");
    expect(result.verification).toMatchObject({
      status: "verified",
      workspaceRevision: 2,
    });
    expect(await readFile(join(workspace, "src/session/value.ts"), "utf8")).toBe(
      "export const value = 'fixed';\n",
    );
    const plans = harness.events.filter(
      (event) => event.type === "verification_planned",
    );
    expect(plans).toHaveLength(2);
    expect(plans[0]).not.toMatchObject({
      verification: { planId: plans[1]?.type === "verification_planned" ? plans[1].verification.planId : "" },
    });
    expect(
      harness.events.some(
        (event) =>
          event.type === "verification_result" &&
          event.verification.status === "failed",
      ),
    ).toBe(true);
    expect(runner.commands).toHaveLength(6);
  });

  it("reports timeout as a blocked task and never emits completed", async () => {
    const workspace = await createWorkspace();
    const responder = verificationResponder();
    const model = new FakeModel([
      editResponse("export const value = 'timeout';\n", "edit-timeout"),
      completionAttempt(),
      responder,
      completionAttempt("Claimed done without a passing gate."),
    ]);
    const runner = new QueueRunner([
      commandResult({ status: "timed_out", exitCode: null }),
    ]);
    const harness = await buildHarness({ workspace, model, runner });

    const result = await harness.session.run("Change and verify.", {
      approvalCallback: harness.approve,
    });

    expect(result).toMatchObject({
      stopReason: "failed",
      finalAnswer: "Verification blocked: verification_timed_out.",
      verification: { status: "blocked", reasonCode: "verification_timed_out" },
    });
    expect(harness.session.snapshot().taskState).toBe("blocked");
    expect(harness.events).toContainEqual(
      expect.objectContaining({
        type: "run_failed",
        errorCode: "VERIFICATION_BLOCKED",
      }),
    );
    expect(harness.events.some((event) => event.type === "run_completed")).toBe(false);
  });

  it("cancels verification, then recovery uses a new plan, fresh approvals, and no old result", async () => {
    const workspace = await createWorkspace();
    const controller = new AbortController();
    const responder = verificationResponder();
    const model = new FakeModel(
      [
        editResponse("export const value = 'cancelled';\n", "edit-cancel"),
        completionAttempt(),
        responder,
        completionAttempt("Resume requires fresh verification."),
        responder,
      ],
      { repeatLastResponse: true },
    );
    const runner = new QueueRunner([
      () => {
        controller.abort("cancel verification");
        return commandResult({ status: "cancelled", exitCode: null });
      },
      ...Array.from({ length: 5 }, () => commandResult()),
    ]);
    const harness = await buildHarness({ workspace, model, runner });

    const cancelled = await harness.session.run("Change and verify.", {
      signal: controller.signal,
      approvalCallback: harness.approve,
    });
    expect(cancelled.stopReason).toBe("cancelled");
    expect(cancelled.verification).toMatchObject({
      status: "blocked",
      reasonCode: "verification_cancelled",
    });
    const candidate = harness.session.recoveryCandidate();
    expect(candidate).toMatchObject({
      requiresFreshApproval: true,
      requiresRevalidation: true,
      replaysToolCalls: false,
    });

    const recovered = await harness.session.resume("Verify current state safely.", {
      sourceRunId: candidate!.sourceRunId,
      confirmed: true,
      approvalCallback: harness.approve,
    });
    expect(recovered.stopReason).toBe("completed");
    expect(recovered.verification).toMatchObject({
      status: "verified",
      workspaceRevision: 1,
      passedGateIds: ["focused", "full"],
    });
    const planEvents = harness.events.filter(
      (event) => event.type === "verification_planned",
    );
    expect(planEvents).toHaveLength(2);
    if (
      planEvents[0]?.type !== "verification_planned" ||
      planEvents[1]?.type !== "verification_planned"
    ) {
      throw new Error("Missing fresh recovery plans.");
    }
    expect(planEvents[1].verification.planId).not.toBe(
      planEvents[0].verification.planId,
    );
    expect(harness.coordinator.results().every((result) => result.status === "passed")).toBe(true);
    expect(harness.approvals.filter((tool) => tool === "run_verification")).toHaveLength(3);
  });

  it("treats a denied high-risk gate as skipped evidence and blocks completion", async () => {
    const workspace = await createWorkspace();
    const responder = verificationResponder();
    const model = new FakeModel([
      editResponse("export const value = 'denied';\n", "edit-denied"),
      completionAttempt(),
      responder,
      completionAttempt(),
    ]);
    const runner = new QueueRunner([]);
    const harness = await buildHarness({ workspace, model, runner });
    const approval = async (request: {
      requestId: string;
      callDigest: string;
      toolName: string;
    }) => ({
      requestId: request.requestId,
      callDigest: request.callDigest,
      decision: request.toolName === "run_verification" ? "denied" as const : "approved" as const,
    });

    const result = await harness.session.run("Change the source.", {
      approvalCallback: approval,
    });

    expect(result).toMatchObject({
      stopReason: "failed",
      verification: { status: "blocked", reasonCode: "verification_skipped" },
    });
    expect(runner.commands).toHaveLength(0);
    expect(harness.events).toContainEqual(
      expect.objectContaining({
        type: "verification_result",
        verification: expect.objectContaining({
          status: "skipped",
          reason: "approval_denied",
        }),
      }),
    );
  });

  it("cannot complete a changed task when the model supplies no verification evidence", async () => {
    const workspace = await createWorkspace();
    const model = new FakeModel([
      editResponse("export const value = 'unverified';\n", "edit-unverified"),
      completionAttempt(),
      completionAttempt("Still claiming completion."),
    ]);
    const runner = new QueueRunner([]);
    const harness = await buildHarness({
      workspace,
      model,
      runner,
      maxSteps: 3,
    });

    const result = await harness.session.run("Change without evidence.", {
      approvalCallback: harness.approve,
    });

    expect(result.stopReason).toBe("max_steps");
    expect(result.verification).toMatchObject({
      required: true,
      status: "incomplete",
      reasonCode: "missing_fresh_evidence",
    });
    expect(harness.session.snapshot().taskState).toBe("interrupted");
    expect(harness.events.some((event) => event.type === "run_completed")).toBe(false);
    expect(runner.commands).toHaveLength(0);
  });
});
