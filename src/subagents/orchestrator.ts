import { createHash } from "node:crypto";

import type { PlanProjection, PlanToolCategory } from "../planning/contracts.js";
import type { VerificationCompletionEvidence } from "../verification/contracts.js";
import {
  SUBAGENT_LIMITS,
  SubagentContractError,
  decodeSubagentResult,
  decodeSubagentTaskContract,
  subagentTaskFingerprint,
  type SubagentFailureCategory,
  type SubagentResultV1,
  type SubagentState,
  type SubagentTaskContractV1,
} from "./contracts.js";
import { assertPreparedSubagentContext, type SubagentDelegatedContextV1 } from "./context.js";
import type { SubagentProjection } from "./projection.js";
import { SUBAGENT_PROJECTION_SCHEMA_VERSION } from "./projection.js";
import { SubagentRoleCatalog, assertTaskWithinRoleTemplate } from "./roles.js";

export interface SubagentPermissionRequest {
  requestRef: string;
  purposeRef: string;
  category: Exclude<PlanToolCategory, "control">;
  workspaceMode: "isolated_child";
}

export type SubagentPermissionDecision =
  | { decision: "approved"; approvalRef: string; fresh: true }
  | { decision: "denied"; reason: "policy" | "user" | "unavailable" };

export interface SubagentPermissionGate {
  authorize(input: {
    childRef: string;
    parentRunRef: string;
    parentPlanRef: string;
    request: SubagentPermissionRequest;
  }, signal: AbortSignal): Promise<SubagentPermissionDecision>;
}

export interface SubagentExecutionControl {
  signal: AbortSignal;
  requestPermission(input: SubagentPermissionRequest): Promise<{ approved: true; evidenceRef: string }>;
}

export interface SubagentExecutor {
  readonly kind: "fixture" | "controlled_host";
  execute(input: {
    contract: SubagentTaskContractV1;
    context: SubagentDelegatedContextV1;
  }, control: SubagentExecutionControl): Promise<unknown>;
}

export type SubagentAuditEvent =
  | { kind: "created"; childRef: string; role: SubagentTaskContractV1["role"]; parentStepRef: string }
  | { kind: "state_changed"; childRef: string; role: SubagentTaskContractV1["role"]; parentStepRef: string; state: SubagentState; failureCategory: SubagentFailureCategory }
  | { kind: "approval"; childRef: string; role: SubagentTaskContractV1["role"]; parentStepRef: string; decision: "approved" | "denied" }
  | { kind: "recovery"; childRef: string; role: SubagentTaskContractV1["role"]; parentStepRef: string };
export type SubagentAuditListener = (event: SubagentAuditEvent) => void;

interface TaskRecord {
  contract: SubagentTaskContractV1;
  context: SubagentDelegatedContextV1;
  taskRef: string;
  parentStepRef: string;
  fingerprint: string;
  state: SubagentState;
  failureCategory: SubagentFailureCategory;
  result?: SubagentResultV1;
  controller?: AbortController;
  permissionRequests: Set<string>;
  approvals: Map<string, string>;
  evidenceRefs: Map<string, "context" | "plan" | "tool">;
  generation: number;
}

export class SubagentOrchestratorError extends Error {
  constructor(public readonly code:
    | "SUBAGENT_NOT_FOUND"
    | "SUBAGENT_DUPLICATE"
    | "SUBAGENT_LIMIT"
    | "SUBAGENT_CONCURRENCY_LIMIT"
    | "SUBAGENT_LOOP_DETECTED"
    | "SUBAGENT_STATE_INVALID"
    | "SUBAGENT_PARENT_STALE"
    | "SUBAGENT_PERMISSION_DENIED"
    | "SUBAGENT_PLUGIN_ROLE_DISABLED"
    | "SUBAGENT_VALIDATION_FAILED") {
    super("Sub-Agent orchestration was rejected.");
    this.name = "SubagentOrchestratorError";
  }
}

export class SubagentOrchestrator {
  private readonly records = new Map<string, TaskRecord>();
  private readonly fingerprints = new Set<string>();
  private readonly cancelRefs = new Set<string>();
  private generation = 1;
  private parentRunRef: string;
  private reservedSteps = 0;
  private reservedTimeMs = 0;

  constructor(private readonly options: {
    parentRunRef: string;
    executor: SubagentExecutor;
    roles?: SubagentRoleCatalog;
    permissionGate?: SubagentPermissionGate;
    maxConcurrent?: 1;
    maxTasks?: number;
    maxTotalSteps?: number;
    maxTotalTimeBudgetMs?: number;
    now?: () => Date;
    audit?: SubagentAuditListener;
  }) {
    assertIdentifier(options.parentRunRef);
    if (options.maxConcurrent !== undefined && options.maxConcurrent !== 1) throw new SubagentOrchestratorError("SUBAGENT_LIMIT");
    if (options.executor.kind !== "fixture" && options.executor.kind !== "controlled_host") throw new SubagentOrchestratorError("SUBAGENT_LIMIT");
    this.parentRunRef = options.parentRunRef;
  }

  create(input: unknown, context: SubagentDelegatedContextV1, plan: PlanProjection): SubagentProjection {
    const contract = decodeSubagentTaskContract(input);
    try { assertPreparedSubagentContext(context); } catch { throw new SubagentOrchestratorError("SUBAGENT_VALIDATION_FAILED"); }
    if (contract.parent.runRef !== this.parentRunRef || plan.planId !== contract.parent.planId || plan.revision < contract.parent.planRevision || plan.status !== "active" ||
        !plan.steps.some((step) => step.stepId === contract.parent.stepId && ["pending", "in_progress", "awaiting_approval", "verifying"].includes(step.status))) {
      throw new SubagentOrchestratorError("SUBAGENT_PARENT_STALE");
    }
    if (Date.parse(contract.deadline) <= this.now().getTime()) throw new SubagentOrchestratorError("SUBAGENT_LIMIT");
    const roles = this.options.roles ?? new SubagentRoleCatalog();
    let template;
    try { template = roles.template(contract); } catch { throw new SubagentOrchestratorError("SUBAGENT_PLUGIN_ROLE_DISABLED"); }
    try { assertTaskWithinRoleTemplate(contract, template); } catch { throw new SubagentOrchestratorError("SUBAGENT_LIMIT"); }
    if (this.records.has(contract.taskId) || this.cancelRefs.has(contract.cancelRef)) throw new SubagentOrchestratorError("SUBAGENT_DUPLICATE");
    const fingerprint = subagentTaskFingerprint(contract);
    if (this.fingerprints.has(fingerprint)) throw new SubagentOrchestratorError("SUBAGENT_LOOP_DETECTED");
    const maxTasks = boundedLimit(this.options.maxTasks, SUBAGENT_LIMITS.maxTasksPerRun);
    const maxSteps = boundedLimit(this.options.maxTotalSteps, SUBAGENT_LIMITS.maxTotalSteps);
    const maxTime = boundedLimit(this.options.maxTotalTimeBudgetMs, SUBAGENT_LIMITS.maxTotalTimeBudgetMs);
    if (this.records.size >= maxTasks || this.reservedSteps + contract.stepBudget > maxSteps || this.reservedTimeMs + contract.timeBudgetMs > maxTime) {
      throw new SubagentOrchestratorError("SUBAGENT_LIMIT");
    }
    if (context.parent.runRef !== contract.parent.runRef || context.parent.planId !== contract.parent.planId ||
        context.parent.stepRef !== parentStepReference(contract) || context.budget.maxBytes !== contract.contextBudgetBytes || context.budget.usedBytes > context.budget.maxBytes ||
        context.authority.childSpawn !== false || context.authority.mainWorkspaceMutation !== false) {
      throw new SubagentOrchestratorError("SUBAGENT_VALIDATION_FAILED");
    }
    const taskRef = digest(`subagent-task:${this.parentRunRef}:${contract.taskId}:${this.generation}`);
    const record: TaskRecord = {
      contract,
      context: structuredClone(context),
      taskRef,
      parentStepRef: parentStepReference(contract),
      fingerprint,
      state: "created",
      failureCategory: "none",
      permissionRequests: new Set(),
      approvals: new Map(),
      evidenceRefs: new Map([
        [context.contextRef, "context"],
        [context.workingSet.sourceRef, "context"],
        [context.parent.stepRef, "plan"],
        ...context.observations.map((event) => [event.eventRef, "context"] as const),
        ...context.skills.selections.map((skill) => [skill.skillRef, "context"] as const),
      ]),
      generation: this.generation,
    };
    this.records.set(contract.taskId, record);
    this.fingerprints.add(fingerprint);
    this.cancelRefs.add(contract.cancelRef);
    this.reservedSteps += contract.stepBudget;
    this.reservedTimeMs += contract.timeBudgetMs;
    this.emit({ kind: "created", childRef: taskRef, role: contract.role, parentStepRef: record.parentStepRef });
    this.transition(record, "queued", "none");
    return this.projection();
  }

  async run(taskId: string, signal?: AbortSignal): Promise<SubagentProjection> {
    const record = this.required(taskId);
    if (record.state !== "queued") throw new SubagentOrchestratorError("SUBAGENT_STATE_INVALID");
    try { (this.options.roles ?? new SubagentRoleCatalog()).template(record.contract); } catch {
      this.transition(record, "blocked", "plugin_disabled");
      return this.projection();
    }
    if (this.activeCount() >= 1) throw new SubagentOrchestratorError("SUBAGENT_CONCURRENCY_LIMIT");
    if (Date.parse(record.contract.deadline) <= this.now().getTime()) {
      this.transition(record, "blocked", "budget");
      return this.projection();
    }
    if (signal?.aborted) {
      this.transition(record, "cancelled", "cancelled");
      return this.projection();
    }
    const controller = new AbortController();
    record.controller = controller;
    const cancel = () => controller.abort(signal?.reason ?? new Error("Parent cancelled Sub-Agent."));
    signal?.addEventListener("abort", cancel, { once: true });
    this.transition(record, "running", "none");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new SubagentTimeoutError());
          controller.abort(new Error("Sub-Agent time budget exhausted."));
        }, record.contract.timeBudgetMs);
      });
      const cancellation = new Promise<never>((_resolve, reject) => {
        controller.signal.addEventListener("abort", () => reject(new SubagentCancelledError()), { once: true });
      });
      const execution = this.options.executor.execute({
        contract: structuredClone(record.contract),
        context: structuredClone(record.context),
      }, {
        signal: controller.signal,
        requestPermission: (request) => this.requestPermission(record, request, controller.signal),
      });
      const raw = await Promise.race([execution, timeout, cancellation]);
      try { (this.options.roles ?? new SubagentRoleCatalog()).template(record.contract); } catch { throw new SubagentPluginDisabledError(); }
      const result = decodeSubagentResult(raw);
      this.validateResult(record, result);
      record.result = result;
      if (result.outcome === "cancelled") this.transition(record, "cancelled", "cancelled");
      else if (result.outcome === "blocked") this.transition(record, "blocked", "validation");
      else if (result.outcome === "failed") this.transition(record, "failed", "runtime");
      else if (record.contract.role === "implement" || record.contract.role === "verify") this.transition(record, "verifying", "none");
      else this.transition(record, "completed", "none");
    } catch (error) {
      if (error instanceof SubagentPluginDisabledError) this.transition(record, "blocked", "plugin_disabled");
      else if (error instanceof SubagentPermissionDeniedError) this.transition(record, "blocked", "approval");
      else if (error instanceof SubagentTimeoutError) this.transition(record, "failed", "timeout");
      else if (controller.signal.aborted) this.transition(record, "cancelled", "cancelled");
      else if (error instanceof SubagentContractError || (error instanceof SubagentOrchestratorError && error.code === "SUBAGENT_VALIDATION_FAILED")) this.transition(record, "failed", "validation");
      else if (executionState(record.state as SubagentState)) this.transition(record, "failed", error instanceof Error && error.message === "SUBAGENT_PLUGIN_ROLE_DISABLED" ? "plugin_disabled" : "runtime");
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      delete record.controller;
    }
    return this.projection();
  }

  adjudicate(taskId: string, input: { plan: PlanProjection; verification: VerificationCompletionEvidence }): SubagentProjection {
    const record = this.required(taskId);
    if (record.state !== "verifying" || !record.result) throw new SubagentOrchestratorError("SUBAGENT_STATE_INVALID");
    const step = input.plan.steps.find((candidate) => candidate.stepId === record.contract.parent.stepId);
    const evidence = input.verification;
    const fresh = evidence.status === "verified" && evidence.reasonCode === "fresh_required_gates_passed" &&
      evidence.workspaceRevision >= record.contract.parent.workspaceRevision && evidence.requiredGateIds.length > 0 &&
      evidence.requiredGateIds.every((gate) => evidence.passedGateIds.includes(gate));
    const planAccepted = input.plan.planId === record.contract.parent.planId && input.plan.revision >= record.contract.parent.planRevision && step?.status === "completed";
    if (!fresh || !planAccepted) {
      this.transition(record, "blocked", "verification");
      throw new SubagentOrchestratorError("SUBAGENT_VALIDATION_FAILED");
    }
    this.transition(record, "completed", "none");
    return this.projection();
  }

  cancel(cancelRef: string): SubagentProjection {
    const record = [...this.records.values()].find((candidate) => candidate.contract.cancelRef === cancelRef);
    if (!record) throw new SubagentOrchestratorError("SUBAGENT_NOT_FOUND");
    if (["completed", "failed", "cancelled", "blocked"].includes(record.state)) return this.projection();
    record.controller?.abort(new Error("Sub-Agent cancelled by parent Core."));
    this.transition(record, "cancelled", "cancelled");
    return this.projection();
  }

  freshOnlyRecover(newParentRunRef: string): SubagentProjection {
    assertIdentifier(newParentRunRef);
    if (newParentRunRef === this.parentRunRef) throw new SubagentOrchestratorError("SUBAGENT_PARENT_STALE");
    for (const record of this.records.values()) {
      const invalidated = !["completed", "failed", "cancelled", "blocked"].includes(record.state);
      if (invalidated) {
        record.controller?.abort(new Error("Fresh-only recovery invalidated old Sub-Agent."));
        this.transition(record, "cancelled", "cancelled");
      }
      record.approvals.clear();
      record.permissionRequests.clear();
      if (invalidated) this.emit({ kind: "recovery", childRef: record.taskRef, role: record.contract.role, parentStepRef: record.parentStepRef });
    }
    this.records.clear();
    this.parentRunRef = newParentRunRef;
    this.generation += 1;
    this.fingerprints.clear();
    this.cancelRefs.clear();
    this.reservedSteps = 0;
    this.reservedTimeMs = 0;
    return this.projection();
  }

  projection(): SubagentProjection {
    const entries = [...this.records.values()].map((record) => ({
      taskRef: record.taskRef,
      parentStepRef: record.parentStepRef,
      role: record.contract.role,
      state: record.state,
      failureCategory: record.failureCategory,
      evidenceCount: record.result?.evidence.length ?? 0,
      generation: record.generation,
    })).sort((left, right) => left.taskRef.localeCompare(right.taskRef));
    return {
      schemaVersion: SUBAGENT_PROJECTION_SCHEMA_VERSION,
      generation: this.generation,
      totalCount: entries.length,
      activeCount: entries.filter((entry) => ["running", "awaiting_approval", "verifying"].includes(entry.state)).length,
      completedCount: entries.filter((entry) => entry.state === "completed").length,
      failedCount: entries.filter((entry) => entry.state === "failed").length,
      blockedCount: entries.filter((entry) => entry.state === "blocked").length,
      cancelledCount: entries.filter((entry) => entry.state === "cancelled").length,
      maxConcurrent: 1,
      entries,
    };
  }

  private async requestPermission(record: TaskRecord, request: SubagentPermissionRequest, signal: AbortSignal): Promise<{ approved: true; evidenceRef: string }> {
    try { (this.options.roles ?? new SubagentRoleCatalog()).template(record.contract); } catch { throw new SubagentPluginDisabledError(); }
    validatePermissionRequest(request);
    if (record.permissionRequests.has(request.requestRef) || !record.contract.allowedToolCategories.includes(request.category)) throw new SubagentPermissionDeniedError();
    record.permissionRequests.add(request.requestRef);
    this.transition(record, "awaiting_approval", "none");
    let decision: SubagentPermissionDecision = { decision: "denied", reason: "unavailable" };
    try {
      decision = await this.options.permissionGate?.authorize({
        childRef: record.taskRef,
        parentRunRef: record.contract.parent.runRef,
        parentPlanRef: digest(`plan:${record.contract.parent.planId}`),
        request: structuredClone(request),
      }, signal) ?? decision;
    } catch {
      decision = { decision: "denied", reason: "unavailable" };
    }
    if (signal.aborted) throw new Error("SUBAGENT_CANCELLED");
    if (decision.decision !== "approved" || decision.fresh !== true || !isDigest(decision.approvalRef)) {
      this.emit({ kind: "approval", childRef: record.taskRef, role: record.contract.role, parentStepRef: record.parentStepRef, decision: "denied" });
      throw new SubagentPermissionDeniedError();
    }
    record.approvals.set(request.requestRef, decision.approvalRef);
    const evidenceRef = digest(`subagent-tool-evidence:${record.taskRef}:${request.requestRef}`);
    record.evidenceRefs.set(evidenceRef, "tool");
    this.emit({ kind: "approval", childRef: record.taskRef, role: record.contract.role, parentStepRef: record.parentStepRef, decision: "approved" });
    this.transition(record, "running", "none");
    return { approved: true, evidenceRef };
  }

  private validateResult(record: TaskRecord, result: SubagentResultV1): void {
    const validParentEvidence = result.evidence.filter((item) => item.parentOwned).every((item) =>
      item.kind !== "verification" && record.evidenceRefs.get(item.evidenceRef) === item.kind,
    );
    if (result.taskId !== record.contract.taskId || result.role !== record.contract.role || result.stepsUsed > record.contract.stepBudget ||
        Buffer.byteLength(JSON.stringify(result.summary), "utf8") > record.contract.resultSchema.maxSummaryBytes ||
        !validParentEvidence ||
        (record.contract.resultSchema.evidenceRequired && !result.evidence.some((item) => item.fresh && item.parentOwned && record.evidenceRefs.get(item.evidenceRef) === item.kind))) {
      throw new SubagentOrchestratorError("SUBAGENT_VALIDATION_FAILED");
    }
  }

  private transition(record: TaskRecord, state: SubagentState, failureCategory: SubagentFailureCategory): void {
    if (record.state === state) return;
    const allowed: Record<SubagentState, SubagentState[]> = {
      created: ["queued", "blocked"], queued: ["running", "cancelled", "blocked"],
      running: ["awaiting_approval", "verifying", "completed", "failed", "cancelled", "blocked"],
      awaiting_approval: ["running", "failed", "cancelled", "blocked"], verifying: ["completed", "failed", "cancelled", "blocked"],
      completed: [], failed: [], cancelled: [], blocked: [],
    };
    if (!allowed[record.state].includes(state)) throw new SubagentOrchestratorError("SUBAGENT_STATE_INVALID");
    record.state = state;
    record.failureCategory = failureCategory;
    this.emit({ kind: "state_changed", childRef: record.taskRef, role: record.contract.role, parentStepRef: record.parentStepRef, state, failureCategory });
  }

  private required(taskId: string): TaskRecord { const record = this.records.get(taskId); if (!record) throw new SubagentOrchestratorError("SUBAGENT_NOT_FOUND"); return record; }
  private activeCount(): number { return [...this.records.values()].filter((record) => record.state === "running" || record.state === "awaiting_approval" || record.state === "verifying").length; }
  private now(): Date { return (this.options.now ?? (() => new Date()))(); }
  private emit(event: SubagentAuditEvent): void { try { this.options.audit?.(structuredClone(event)); } catch { /* audit is non-authoritative */ } }
}

class SubagentPermissionDeniedError extends Error {}
class SubagentPluginDisabledError extends Error {}
class SubagentCancelledError extends Error {}
class SubagentTimeoutError extends Error {}
function validatePermissionRequest(request: SubagentPermissionRequest): void {
  if (typeof request !== "object" || request === null || Array.isArray(request) || Object.getPrototypeOf(request) !== Object.prototype || Object.getOwnPropertySymbols(request).length !== 0 ||
      Object.values(Object.getOwnPropertyDescriptors(request)).some((descriptor) => descriptor.get || descriptor.set || !descriptor.enumerable) || Object.keys(request).length !== 4 ||
      !isDigest(request.requestRef) || !isDigest(request.purposeRef) || !["read", "write", "verification"].includes(request.category) || request.workspaceMode !== "isolated_child") {
    throw new SubagentPermissionDeniedError();
  }
}
function parentStepReference(contract: SubagentTaskContractV1): string { return digest(`plan-step:${contract.parent.planId}:${contract.parent.stepId}`); }
function boundedLimit(value: number | undefined, maximum: number): number { const selected = value ?? maximum; if (!Number.isSafeInteger(selected) || selected < 1 || selected > maximum) throw new SubagentOrchestratorError("SUBAGENT_LIMIT"); return selected; }
function assertIdentifier(value: unknown): asserts value is string { if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)) throw new SubagentOrchestratorError("SUBAGENT_PARENT_STALE"); }
function isDigest(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function executionState(value: SubagentState): boolean { return value === "running" || value === "awaiting_approval"; }
