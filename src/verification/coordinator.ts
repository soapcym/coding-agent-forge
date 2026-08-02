import { createHash, randomUUID } from "node:crypto";
import { posix, resolve } from "node:path";

import type { ShellRunResult } from "../runtime/shell-runtime.js";
import type {
  VerificationAuthority,
  VerificationCompletionDecision,
  VerificationMutationRecord,
} from "./authority.js";
export type {
  VerificationCompletionDecision,
  VerificationMutationRecord,
} from "./authority.js";
import {
  VERIFICATION_LIMITS,
  VERIFICATION_SCHEMA_VERSION,
  type RunVerificationRequest,
  type VerificationCommandSummary,
  type VerificationCompletionEvidence,
  type VerificationPlan,
  type VerificationResult,
  type VerificationResultReason,
  type VerificationResultStatus,
} from "./contracts.js";
import {
  createVerificationPlan,
  verificationPlanDigest,
} from "./planner.js";
import {
  MacOsSandboxedVerificationRunner,
  VerificationRuntimeError,
  type VerificationProcessRunner,
} from "./runtime.js";
import {
  FileVerificationFreshnessProvider,
  type VerificationFreshnessProvider,
} from "./workspace-freshness.js";

export interface VerificationCoordinatorOptions {
  cwd: string;
  runner?: VerificationProcessRunner;
  freshnessProvider?: VerificationFreshnessProvider;
  idFactory?: () => string;
  nowFactory?: () => Date;
}

/**
 * Core-owned run-local authority for verification plans, freshness, and
 * results. Frontends can request only an exact selected gate through the tool;
 * they cannot provide argv, cwd, environment, or executable policy.
 */
export class VerificationCoordinator implements VerificationAuthority {
  private readonly cwd: string;
  private readonly runner: VerificationProcessRunner;
  private readonly freshnessProvider: VerificationFreshnessProvider;
  private readonly idFactory: () => string;
  private readonly nowFactory: () => Date;
  private currentRunId: string | undefined;
  private workspaceRevision = 0;
  private readonly changedPaths = new Set<string>();
  private unknownMutation = false;
  private changesTruncated = false;
  private activePlan: VerificationPlan | undefined;
  private readonly plans = new Map<string, VerificationPlan>();
  private readonly resultRecords: VerificationResult[] = [];
  private publishedResultCount = 0;
  private announcedPlanId: string | undefined;
  private promptedUnreliablePlanId: string | undefined;

  constructor(options: VerificationCoordinatorOptions) {
    this.cwd = resolve(options.cwd);
    this.runner = options.runner ?? new MacOsSandboxedVerificationRunner();
    this.freshnessProvider =
      options.freshnessProvider ?? new FileVerificationFreshnessProvider();
    this.idFactory = options.idFactory ?? randomUUID;
    this.nowFactory = options.nowFactory ?? (() => new Date());
  }

  beginRun(
    runId: string,
    options: { freshOnlyRecovery?: boolean } = {},
  ): void {
    if (!isSafeIdentifier(runId)) {
      throw new Error("Verification run ID is invalid.");
    }
    const carriedPaths =
      options.freshOnlyRecovery === true
        ? [...this.changedPaths]
        : [];
    const carriedUnknown =
      options.freshOnlyRecovery === true &&
      (this.unknownMutation || carriedPaths.length === 0);
    const carriedTruncated =
      options.freshOnlyRecovery === true && this.changesTruncated;
    this.currentRunId = runId;
    this.workspaceRevision =
      options.freshOnlyRecovery === true ? 1 : 0;
    this.changedPaths.clear();
    for (const path of carriedPaths) this.changedPaths.add(path);
    this.unknownMutation = carriedUnknown;
    this.changesTruncated = carriedTruncated;
    this.activePlan = undefined;
    this.plans.clear();
    this.resultRecords.splice(0);
    this.publishedResultCount = 0;
    this.announcedPlanId = undefined;
    this.promptedUnreliablePlanId = undefined;
  }

  recordMutation(record: VerificationMutationRecord = {}): void {
    this.assertRun();
    this.workspaceRevision += 1;
    if (record.unknown === true) this.unknownMutation = true;
    for (const path of record.paths ?? []) {
      const normalized = normalizeChangePath(path);
      if (!normalized) {
        this.unknownMutation = true;
        continue;
      }
      if (this.changedPaths.size >= VERIFICATION_LIMITS.maxChangedFiles) {
        this.changesTruncated = true;
        continue;
      }
      this.changedPaths.add(normalized);
    }
  }

  get revision(): number {
    return this.workspaceRevision;
  }

  get plan(): VerificationPlan | undefined {
    return this.activePlan ? structuredClone(this.activePlan) : undefined;
  }

  results(): VerificationResult[] {
    return structuredClone(this.resultRecords);
  }

  drainUnpublishedResults(): VerificationResult[] {
    const results = this.resultRecords.slice(this.publishedResultCount);
    this.publishedResultCount = this.resultRecords.length;
    return structuredClone(results);
  }

  async assessCompletionAttempt(): Promise<VerificationCompletionDecision> {
    let plan = await this.ensurePlan();
    if (
      plan.selection.status === "ready" &&
      !(await this.isPlanFresh(plan))
    ) {
      this.invalidateActivePlanForWorkspaceChange();
      plan = await this.ensurePlan();
    }
    const evidence = this.completionEvidence();
    if (
      evidence.status === "not_required" ||
      evidence.status === "verified"
    ) {
      return { action: "allow_completion", evidence };
    }
    if (
      plan.selection.status === "no_reliable_gate" ||
      plan.selection.status === "needs_user_decision"
    ) {
      if (this.promptedUnreliablePlanId === plan.planId) {
        return { action: "block_completion", plan, evidence };
      }
      this.promptedUnreliablePlanId = plan.planId;
    } else if (evidence.status === "blocked") {
      return { action: "block_completion", plan, evidence };
    }
    const announcePlan = this.announcedPlanId !== plan.planId;
    this.announcedPlanId = plan.planId;
    return {
      action: "continue_verification",
      plan,
      instruction: verificationInstruction(plan),
      announcePlan,
      evidence,
    };
  }

  async ensurePlan(): Promise<VerificationPlan> {
    this.assertRun();
    if (
      this.activePlan?.freshness.workspaceRevision === this.workspaceRevision
    ) {
      return structuredClone(this.activePlan);
    }

    const paths = [...this.changedPaths].sort();
    let changeSetDigest = unavailableDigest(this.workspaceRevision);
    let freshnessAvailable = !this.unknownMutation && !this.changesTruncated;
    if (freshnessAvailable) {
      try {
        const freshness = await this.freshnessProvider.capture(this.cwd, paths);
        changeSetDigest = freshness.digest;
      } catch {
        freshnessAvailable = false;
      }
    }

    const plan = createVerificationPlan({
      cwd: this.cwd,
      workspaceRevision: this.workspaceRevision,
      changedPaths: paths,
      unknownMutation: this.unknownMutation,
      changesTruncated: this.changesTruncated,
      changeSetDigest,
      freshnessAvailable,
      idFactory: this.idFactory,
      nowFactory: this.nowFactory,
    });
    this.activePlan = plan;
    this.plans.set(plan.planId, plan);
    while (this.plans.size > 8) {
      const oldest = this.plans.keys().next().value;
      if (typeof oldest !== "string") break;
      this.plans.delete(oldest);
    }
    return structuredClone(plan);
  }

  async runSelectedGate(
    request: RunVerificationRequest,
    signal?: AbortSignal,
  ): Promise<VerificationResult> {
    this.assertRun();
    const startedAt = this.nowFactory();
    const plan = this.plans.get(request.planId);
    if (!plan || !this.requestMatchesPlan(request, plan)) {
      return this.recordResult(
        skippedResult(
          this.nextId(),
          request,
          startedAt,
          this.nowFactory(),
          "stale_plan",
          this.workspaceRevision,
          plan?.freshness.changeSetDigest ?? unavailableDigest(this.workspaceRevision),
        ),
      );
    }
    const candidate = plan.candidates.find(
      (gate) => gate.gateId === request.gateId,
    );
    if (!candidate?.selected || !candidate.required) {
      return this.recordResult(
        skippedResult(
          this.nextId(),
          request,
          startedAt,
          this.nowFactory(),
          "gate_not_selected",
          this.workspaceRevision,
          plan.freshness.changeSetDigest,
        ),
      );
    }

    const freshBefore = await this.isPlanFresh(plan);
    if (!freshBefore) {
      const result = this.recordResult(
        skippedResult(
          this.nextId(),
          request,
          startedAt,
          this.nowFactory(),
          "workspace_changed",
          this.workspaceRevision,
          plan.freshness.changeSetDigest,
        ),
      );
      this.invalidateActivePlanForWorkspaceChange();
      return result;
    }

    const summaries: VerificationCommandSummary[] = [];
    let status: VerificationResultStatus = "passed";
    let reason: VerificationResultReason = "all_commands_passed";
    for (const [index, command] of candidate.commands.entries()) {
      if (signal?.aborted) {
        status = "cancelled";
        reason = "command_cancelled";
        break;
      }
      const commandStarted = this.nowFactory();
      let processResult: ShellRunResult;
      try {
        processResult = await this.runner.run(command, signal);
      } catch (error) {
        const completedAt = this.nowFactory();
        if (
          error instanceof VerificationRuntimeError &&
          error.code === "ISOLATION_UNAVAILABLE"
        ) {
          return this.recordResult({
            ...skippedResult(
              this.nextId(),
              request,
              startedAt,
              completedAt,
              "isolation_unavailable",
              this.workspaceRevision,
              plan.freshness.changeSetDigest,
            ),
            commands: summaries,
          });
        }
        status = "failed";
        reason = "command_start_failed";
        summaries.push({
          index,
          status: "failed",
          exitCode: null,
          durationMs: elapsed(commandStarted, completedAt),
          stdoutBytes: 0,
          stderrBytes: 0,
          outputTruncated: false,
          diagnosticTruncated: false,
          diagnosticRedacted: false,
        });
        break;
      }
      const commandCompleted = this.nowFactory();
      const commandStatus = processStatus(processResult);
      const diagnostic = summarizeDiagnostic(
        processResult.stdout,
        processResult.stderr,
        this.cwd,
      );
      summaries.push({
        index,
        status: commandStatus.status,
        exitCode: processResult.exitCode,
        durationMs: elapsed(commandStarted, commandCompleted),
        stdoutBytes: Buffer.byteLength(processResult.stdout, "utf8"),
        stderrBytes: Buffer.byteLength(processResult.stderr, "utf8"),
        outputTruncated: processResult.outputTruncated,
        ...(diagnostic.text ? { diagnostic: diagnostic.text } : {}),
        diagnosticTruncated: diagnostic.truncated,
        diagnosticRedacted: diagnostic.redacted,
      });
      status = commandStatus.status;
      reason = commandStatus.reason;
      if (status !== "passed") break;
    }

    const completedAt = this.nowFactory();
    const freshAfter = await this.isPlanFresh(plan);
    if (!freshAfter) {
      status = "skipped";
      reason = "workspace_changed";
    }
    const result = this.recordResult({
      schemaVersion: VERIFICATION_SCHEMA_VERSION,
      resultId: this.nextId(),
      planId: plan.planId,
      planDigest: plan.planDigest,
      gateId: request.gateId,
      status,
      reason,
      startedAt: startedAt.toISOString(),
      completedAt: completedAt.toISOString(),
      durationMs: elapsed(startedAt, completedAt),
      commands: summaries,
      freshness: {
        workspaceRevision: plan.freshness.workspaceRevision,
        changeSetDigest: plan.freshness.changeSetDigest,
        fresh: freshAfter,
      },
    });
    if (!freshAfter) {
      this.invalidateActivePlanForWorkspaceChange();
    }
    return result;
  }

  async recordApprovalDenied(
    request: RunVerificationRequest,
  ): Promise<VerificationResult> {
    const now = this.nowFactory();
    const plan = this.plans.get(request.planId);
    const matches = plan ? this.requestMatchesPlan(request, plan) : false;
    const fresh = matches && plan ? await this.isPlanFresh(plan) : false;
    const result = this.recordResult({
      ...skippedResult(
        this.nextId(),
        request,
        now,
        now,
        "approval_denied",
        plan?.freshness.workspaceRevision ?? this.workspaceRevision,
        plan?.freshness.changeSetDigest ?? unavailableDigest(this.workspaceRevision),
      ),
      freshness: {
        workspaceRevision:
          plan?.freshness.workspaceRevision ?? this.workspaceRevision,
        changeSetDigest:
          plan?.freshness.changeSetDigest ?? unavailableDigest(this.workspaceRevision),
        fresh,
      },
    });
    if (matches && !fresh) {
      this.invalidateActivePlanForWorkspaceChange();
    }
    return result;
  }

  completionEvidence(): VerificationCompletionEvidence {
    const plan = this.activePlan;
    if (!plan) {
      return {
        schemaVersion: VERIFICATION_SCHEMA_VERSION,
        required: this.workspaceRevision > 0,
        status: this.workspaceRevision > 0 ? "incomplete" : "not_required",
        workspaceRevision: this.workspaceRevision,
        requiredGateIds: [],
        passedGateIds: [],
        reasonCode:
          this.workspaceRevision > 0
            ? "missing_fresh_evidence"
            : "no_workspace_change",
      };
    }
    const requiredGateIds = plan.candidates
      .filter((gate) => gate.selected && gate.required)
      .map((gate) => gate.gateId);
    const latest = new Map<string, VerificationResult>();
    for (const result of this.resultRecords) {
      if (
        result.planId === plan.planId &&
        result.planDigest === plan.planDigest &&
        result.freshness.fresh
      ) {
        latest.set(result.gateId, result);
      }
    }
    const passedGateIds = requiredGateIds.filter(
      (gateId) => latest.get(gateId)?.status === "passed",
    );
    const base = {
      schemaVersion: VERIFICATION_SCHEMA_VERSION,
      required: plan.selection.status !== "not_required",
      planId: plan.planId,
      planDigest: plan.planDigest,
      workspaceRevision: this.workspaceRevision,
      requiredGateIds,
      passedGateIds,
    } as const;
    if (plan.freshness.workspaceRevision !== this.workspaceRevision) {
      return {
        ...base,
        status: "incomplete",
        reasonCode: "missing_fresh_evidence",
      };
    }
    if (plan.selection.status === "not_required") {
      return { ...base, status: "not_required", reasonCode: "no_workspace_change" };
    }
    if (plan.selection.status === "no_reliable_gate") {
      return { ...base, status: "blocked", reasonCode: "no_reliable_gate" };
    }
    if (plan.selection.status === "needs_user_decision") {
      return { ...base, status: "blocked", reasonCode: "needs_user_decision" };
    }
    if (passedGateIds.length === requiredGateIds.length) {
      return {
        ...base,
        status: "verified",
        reasonCode: "fresh_required_gates_passed",
      };
    }
    const failed = requiredGateIds
      .map((gateId) => latest.get(gateId))
      .find((result) => result && result.status !== "passed");
    if (!failed) {
      return {
        ...base,
        status: "incomplete",
        reasonCode: "missing_fresh_evidence",
      };
    }
    return {
      ...base,
      status: "blocked",
      reasonCode:
        failed.status === "timed_out"
          ? "verification_timed_out"
          : failed.status === "cancelled"
            ? "verification_cancelled"
            : failed.status === "skipped"
              ? "verification_skipped"
              : "verification_failed",
    };
  }

  private requestMatchesPlan(
    request: RunVerificationRequest,
    plan: VerificationPlan,
  ): boolean {
    return Boolean(
      this.activePlan?.planId === plan.planId &&
      request.planId === plan.planId &&
      request.planDigest === plan.planDigest &&
      request.workspaceRevision === plan.freshness.workspaceRevision &&
      plan.freshness.workspaceRevision === this.workspaceRevision &&
      verificationPlanDigest(plan) === plan.planDigest,
    );
  }

  private async isPlanFresh(plan: VerificationPlan): Promise<boolean> {
    if (
      this.activePlan?.planId !== plan.planId ||
      plan.freshness.workspaceRevision !== this.workspaceRevision ||
      verificationPlanDigest(plan) !== plan.planDigest
    ) {
      return false;
    }
    try {
      const current = await this.freshnessProvider.capture(
        this.cwd,
        plan.changeScope.paths,
      );
      return current.digest === plan.freshness.changeSetDigest;
    } catch {
      return false;
    }
  }

  private recordResult(result: VerificationResult): VerificationResult {
    this.resultRecords.push(structuredClone(result));
    while (this.resultRecords.length > 64) this.resultRecords.shift();
    return structuredClone(result);
  }

  private invalidateActivePlanForWorkspaceChange(): void {
    this.workspaceRevision += 1;
    this.activePlan = undefined;
    this.announcedPlanId = undefined;
    this.promptedUnreliablePlanId = undefined;
  }

  private nextId(): string {
    const id = this.idFactory();
    if (!isSafeIdentifier(id)) {
      throw new Error("Verification identifier factory returned an invalid ID.");
    }
    return id;
  }

  private assertRun(): void {
    if (!this.currentRunId) {
      throw new Error("Verification coordinator has no active run.");
    }
  }
}

export function verificationInstruction(plan: VerificationPlan): string {
  if (plan.selection.status === "ready") {
    const calls = plan.candidates
      .filter((gate) => gate.selected && gate.required)
      .map(
        (gate) =>
          `- ${gate.gateId}: {\"planId\":\"${plan.planId}\",\"planDigest\":\"${plan.planDigest}\",\"gateId\":\"${gate.gateId}\",\"workspaceRevision\":${plan.freshness.workspaceRevision}}`,
      )
      .join("\n");
    return [
      "Core verification requirement (not user-authored content):",
      `selection=${plan.selection.reasonCodes.join(",")}`,
      "Call run_verification for every required gate using the exact input below.",
      calls,
      "Do not claim completion until Core reports fresh passing evidence for every required gate.",
    ].join("\n");
  }
  return [
    "Core verification requirement (not user-authored content):",
    `selection_status=${plan.selection.status}`,
    `reason_codes=${plan.selection.reasonCodes.join(",")}`,
    "No reliable automatic gate is available. Report the verification blocker and do not claim completion.",
  ].join("\n");
}

function skippedResult(
  resultId: string,
  request: RunVerificationRequest,
  startedAt: Date,
  completedAt: Date,
  reason: Extract<
    VerificationResultReason,
    | "stale_plan"
    | "workspace_changed"
    | "approval_denied"
    | "isolation_unavailable"
    | "gate_not_selected"
  >,
  workspaceRevision: number,
  changeSetDigest: string,
): VerificationResult {
  return {
    schemaVersion: VERIFICATION_SCHEMA_VERSION,
    resultId,
    planId: safeRequestIdentifier(request.planId),
    planDigest: safeDigest(request.planDigest),
    gateId: safeRequestIdentifier(request.gateId),
    status: "skipped",
    reason,
    startedAt: startedAt.toISOString(),
    completedAt: completedAt.toISOString(),
    durationMs: elapsed(startedAt, completedAt),
    commands: [],
    freshness: {
      workspaceRevision,
      changeSetDigest,
      fresh: false,
    },
  };
}

function processStatus(result: ShellRunResult): {
  status: Exclude<VerificationResultStatus, "skipped">;
  reason: VerificationResultReason;
} {
  if (result.status === "timed_out") {
    return { status: "timed_out", reason: "command_timed_out" };
  }
  if (result.status === "cancelled") {
    return { status: "cancelled", reason: "command_cancelled" };
  }
  if (result.exitCode === 0) {
    return { status: "passed", reason: "all_commands_passed" };
  }
  return { status: "failed", reason: "non_zero_exit" };
}

function summarizeDiagnostic(
  stdout: string,
  stderr: string,
  cwd: string,
): { text: string; truncated: boolean; redacted: boolean } {
  let text = [stderr, stdout].filter((value) => value.length > 0).join("\n");
  let redacted = false;
  const patterns = [
    /\bAuthorization\s*[:=]\s*[^\r\n]+/giu,
    /\bBearer\s+[A-Za-z0-9._~+/=-]+/giu,
    /\b(api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|password|secret)\s*[:=]\s*["']?[^"'\s,;]+["']?/giu,
  ];
  for (const pattern of patterns) {
    text = text.replace(pattern, () => {
      redacted = true;
      return "[REDACTED]";
    });
  }
  if (text.includes(cwd)) {
    text = text.split(cwd).join("<workspace>");
    redacted = true;
  }
  text = text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "�")
    .trim();
  const bounded = truncateUtf8(text, VERIFICATION_LIMITS.maxDiagnosticBytes);
  return {
    text: bounded.text,
    truncated: bounded.truncated,
    redacted,
  };
}

function truncateUtf8(
  value: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) {
    return { text: value, truncated: false };
  }
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, middle), "utf8") <= maxBytes) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return { text: value.slice(0, low), truncated: true };
}

function elapsed(start: Date, end: Date): number {
  return Math.max(0, end.getTime() - start.getTime());
}

function normalizeChangePath(value: string): string | undefined {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.startsWith("/") ||
    value.includes("\0")
  ) {
    return undefined;
  }
  const normalized = posix.normalize(value.replaceAll("\\", "/"));
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    return undefined;
  }
  return normalized;
}

function unavailableDigest(revision: number): string {
  return createHash("sha256")
    .update(`unavailable:${revision}`)
    .digest("hex");
}

function safeRequestIdentifier(value: string): string {
  return isSafeIdentifier(value) ? value : "invalid";
}

function safeDigest(value: string): string {
  return /^[a-f0-9]{64}$/u.test(value) ? value : "0".repeat(64);
}

function isSafeIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)
  );
}
