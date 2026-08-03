import { createHash } from "node:crypto";

import type { ObservationEvent, ObservationFailureCategory, ObservationListener } from "../observability/contracts.js";
import { HOOK_EVENT_SCHEMA_VERSION, HOOK_LIMITS, type HookEventKind } from "./contracts.js";
import { HookRegistry, type HookAuditReason } from "./registry.js";

export interface HookEventProjection {
  schemaVersion: typeof HOOK_EVENT_SCHEMA_VERSION;
  eventRef: string;
  correlationRef: string;
  sessionRef: string;
  runRef: string;
  sourceSequence: number;
  dispatchSequence: number;
  event: HookEventKind;
  payload: Readonly<Record<string, boolean | number | string>>;
}

export type HookObserver = (event: Readonly<HookEventProjection>) => unknown | Promise<unknown>;

export interface HookDispatchReport {
  eventRef: string;
  event: HookEventKind;
  matched: number;
  delivered: number;
  skipped: number;
  timedOut: number;
  errors: number;
  cancelled: number;
  backpressure: boolean;
}

export class HookDispatcher {
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;
  private dispatchSequence = 0;
  private closed = false;

  constructor(private readonly registry: HookRegistry, private readonly options: {
    maxHooksPerDispatch?: number;
    maxQueuedDispatches?: number;
  } = {}) {
    const hooks = options.maxHooksPerDispatch ?? HOOK_LIMITS.maxHooksPerDispatch;
    const queued = options.maxQueuedDispatches ?? HOOK_LIMITS.maxQueuedDispatches;
    if (!Number.isSafeInteger(hooks) || hooks < 1 || hooks > HOOK_LIMITS.maxHooksPerDispatch ||
        !Number.isSafeInteger(queued) || queued < 1 || queued > HOOK_LIMITS.maxQueuedDispatches) {
      throw new Error("Hook dispatcher budget is invalid.");
    }
  }

  observationListener(): ObservationListener {
    return (event) => { void this.dispatchObservation(event); };
  }

  async drain(): Promise<void> { await this.tail; }

  async dispatchObservation(event: ObservationEvent, signal?: AbortSignal): Promise<HookDispatchReport | undefined> {
    const projection = projectObservation(event, this.dispatchSequence++);
    return projection ? this.dispatch(projection, signal) : undefined;
  }

  async startSession(sessionRef: string, runRef: string, signal?: AbortSignal): Promise<HookDispatchReport> {
    return this.dispatch(lifecycleProjection("session_started", sessionRef, runRef, this.dispatchSequence++), signal);
  }

  async endSession(sessionRef: string, runRef: string, outcome: "completed" | "failed" | "cancelled", signal?: AbortSignal): Promise<HookDispatchReport> {
    const report = await this.dispatch(lifecycleProjection("session_ended", sessionRef, runRef, this.dispatchSequence++, { outcome }), signal);
    this.closed = true;
    await this.registry.cleanup("session_ended");
    return report;
  }

  async cancelSession(): Promise<void> {
    this.closed = true;
    await this.registry.cleanup("cancelled");
  }

  private dispatch(event: HookEventProjection, signal?: AbortSignal): Promise<HookDispatchReport> {
    if (this.closed) return Promise.resolve(emptyReport(event, false));
    const maxQueued = this.options.maxQueuedDispatches ?? HOOK_LIMITS.maxQueuedDispatches;
    if (this.pending >= maxQueued) {
      for (const entry of this.registry.matching(event.event)) {
        this.registry.audit({ hookRef: entry.hookRef, action: "skipped", outcome: "isolated", reason: "backpressure", event: event.event });
      }
      return Promise.resolve({ ...emptyReport(event, true), matched: this.registry.matching(event.event).length, skipped: this.registry.matching(event.event).length });
    }
    this.pending += 1;
    let resolveReport!: (report: HookDispatchReport) => void;
    const report = new Promise<HookDispatchReport>((resolve) => { resolveReport = resolve; });
    const work = this.tail.then(async () => { resolveReport(await this.run(event, signal)); });
    this.tail = work.catch(() => { /* dispatch failures never reach the main task */ }).finally(() => { this.pending -= 1; });
    return report;
  }

  private async run(event: HookEventProjection, signal?: AbortSignal): Promise<HookDispatchReport> {
    const entries = this.registry.matching(event.event);
    const maximum = this.options.maxHooksPerDispatch ?? HOOK_LIMITS.maxHooksPerDispatch;
    const report = { ...emptyReport(event, false), matched: entries.length };
    for (const [index, entry] of entries.entries()) {
      if (index >= maximum) {
        report.skipped += 1;
        this.registry.audit({ hookRef: entry.hookRef, action: "skipped", outcome: "isolated", reason: "dispatch_budget", event: event.event });
        continue;
      }
      if (!entry.observer) {
        report.skipped += 1;
        this.registry.audit({ hookRef: entry.hookRef, action: "skipped", outcome: "isolated", reason: "no_observer", event: event.event });
        continue;
      }
      if (!this.registry.consume(entry.hookRef)) {
        report.skipped += 1;
        this.registry.audit({ hookRef: entry.hookRef, action: "skipped", outcome: "isolated", reason: "hook_budget", event: event.event });
        continue;
      }
      const outcome = await deliver(entry.observer, event, entry.manifest.budget.timeoutMs, signal);
      if (outcome === "delivered") {
        report.delivered += 1;
        this.registry.audit({ hookRef: entry.hookRef, action: "dispatched", outcome: "succeeded", reason: "none", event: event.event });
      } else {
        report[outcome === "timed_out" ? "timedOut" : outcome === "error" ? "errors" : "cancelled"] += 1;
        const reason: HookAuditReason = outcome === "timed_out" ? "timeout" : outcome === "error" ? "observer_error" : "cancelled";
        this.registry.audit({ hookRef: entry.hookRef, action: outcome, outcome: "isolated", reason, event: event.event });
      }
    }
    return report;
  }
}

function projectObservation(event: ObservationEvent, dispatchSequence: number): HookEventProjection | undefined {
  if (!digestValue(event.observationRef) || !digestValue(event.sessionRef) || !digestValue(event.runRef) || !safeCount(event.sourceSequence)) return undefined;
  const base = (kind: HookEventKind, payload: Record<string, boolean | number | string>): HookEventProjection => ({
    schemaVersion: HOOK_EVENT_SCHEMA_VERSION,
    eventRef: digest(`hook-event:${event.observationRef}:${kind}`),
    correlationRef: event.observationRef,
    sessionRef: event.sessionRef,
    runRef: event.runRef,
    sourceSequence: event.sourceSequence,
    dispatchSequence,
    event: kind,
    payload,
  });
  switch (event.kind) {
    case "task_state_changed": return allowed(event.state, ["running", "waiting_approval", "verifying", "cancelling", "completed", "failed", "cancelled", "interrupted", "blocked"] as const) ? base("task_updated", { state: event.state }) : undefined;
    case "plan_updated": return allowed(event.status, ["active", "completed", "blocked", "cancelled"] as const) && safeCounts(event.stepCount, event.completedCount, event.blockedCount, event.staleCount) && typeof event.budgetExhausted === "boolean" ? base("plan_updated", { status: event.status, stepCount: event.stepCount, completedCount: event.completedCount, blockedCount: event.blockedCount, staleCount: event.staleCount, budgetExhausted: event.budgetExhausted }) : undefined;
    case "tool_started": return safeCount(event.step) && digestValue(event.operationRef) && allowed(event.category, ["read", "write", "execute", "verification", "control", "unknown"] as const) ? base("tool_requested", { step: event.step, operationRef: event.operationRef, category: event.category }) : undefined;
    case "tool_finished": return safeCount(event.step) && digestValue(event.operationRef) && allowed(event.category, ["read", "write", "execute", "verification", "control", "unknown"] as const) && allowed(event.outcome, ["succeeded", "failed"] as const) && failure(event.failureCategory) ? base("tool_finished", { step: event.step, operationRef: event.operationRef, category: event.category, outcome: event.outcome, failureCategory: event.failureCategory }) : undefined;
    case "verification_finished": return allowed(event.outcome, ["passed", "failed", "blocked", "cancelled"] as const) && typeof event.fresh === "boolean" ? base("verification_finished", { outcome: event.outcome, fresh: event.fresh }) : undefined;
    case "mcp_server_declared": return digestValue(event.serverRef) && allowed(event.transport, ["fixture", "local_stdio"] as const) ? base("mcp_lifecycle", { serverRef: event.serverRef, state: "declared", transport: event.transport }) : undefined;
    case "mcp_server_lifecycle": return digestValue(event.serverRef) && allowed(event.state, ["connecting", "ready", "closed"] as const) ? base("mcp_lifecycle", { serverRef: event.serverRef, state: event.state }) : undefined;
    case "mcp_server_failed": return digestValue(event.serverRef) && allowed(event.failureCategory, ["none", "disabled", "policy", "approval", "protocol", "version", "schema", "transport", "timeout", "cancelled", "output_budget", "server"] as const) ? base("mcp_lifecycle", { serverRef: event.serverRef, state: "failed", failureCategory: event.failureCategory }) : undefined;
    case "mcp_handshake_completed": return digestValue(event.serverRef) ? base("mcp_lifecycle", { serverRef: event.serverRef, state: "handshake_completed" }) : undefined;
    case "mcp_tools_discovered": return digestValue(event.serverRef) && safeCount(event.toolCount) ? base("mcp_lifecycle", { serverRef: event.serverRef, state: "tools_discovered", toolCount: event.toolCount }) : undefined;
    case "subagent_lifecycle": return digestValue(event.childRef) && digestValue(event.parentStepRef) && allowed(event.role, ["research", "implement", "review", "verify"] as const) && allowed(event.state, ["created", "queued", "running", "awaiting_approval", "verifying", "completed", "failed", "cancelled", "blocked"] as const) && allowed(event.failureCategory, ["none", "approval", "budget", "cancelled", "contract", "context", "loop", "plugin_disabled", "policy", "runtime", "timeout", "validation", "verification"] as const) ? base("subagent_lifecycle", { childRef: event.childRef, parentStepRef: event.parentStepRef, role: event.role, state: event.state, failureCategory: event.failureCategory }) : undefined;
    case "task_terminal": return allowed(event.outcome, ["completed", "failed", "blocked", "cancelled", "interrupted"] as const) && failure(event.failureCategory) && safeCount(event.steps) ? base("task_terminal", { outcome: event.outcome, failureCategory: event.failureCategory, steps: event.steps }) : undefined;
    default: return undefined;
  }
}

function lifecycleProjection(event: "session_started" | "session_ended", sessionRef: string, runRef: string, dispatchSequence: number, payload: Record<string, string> = {}): HookEventProjection {
  if (!digestValue(sessionRef) || !digestValue(runRef)) throw new Error("Hook lifecycle binding is invalid.");
  return {
    schemaVersion: HOOK_EVENT_SCHEMA_VERSION,
    eventRef: digest(`hook-lifecycle:${sessionRef}:${runRef}:${event}:${dispatchSequence}`),
    correlationRef: digest(`hook-lifecycle-correlation:${sessionRef}:${runRef}:${event}`),
    sessionRef, runRef, sourceSequence: dispatchSequence, dispatchSequence, event, payload,
  };
}

async function deliver(observer: HookObserver, event: HookEventProjection, timeoutMs: number, signal?: AbortSignal): Promise<"delivered" | "timed_out" | "error" | "cancelled"> {
  if (signal?.aborted) return "cancelled";
  const projected = deepFreeze(structuredClone(event));
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: "delivered" | "timed_out" | "error" | "cancelled") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      resolve(outcome);
    };
    const cancel = () => finish("cancelled");
    const timer = setTimeout(() => finish("timed_out"), timeoutMs);
    signal?.addEventListener("abort", cancel, { once: true });
    Promise.resolve().then(() => observer(projected)).then(() => finish("delivered"), () => finish("error"));
  });
}

function deepFreeze<T>(value: T): Readonly<T> {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

function emptyReport(event: HookEventProjection, backpressure: boolean): HookDispatchReport {
  return { eventRef: event.eventRef, event: event.event, matched: 0, delivered: 0, skipped: 0, timedOut: 0, errors: 0, cancelled: 0, backpressure };
}
function safeCount(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 1_000_000; }
function safeCounts(...values: unknown[]): boolean { return values.every(safeCount); }
function allowed<const T extends readonly string[]>(value: unknown, values: T): value is T[number] { return typeof value === "string" && values.includes(value as T[number]); }
function failure(value: unknown): value is ObservationFailureCategory { return allowed(value, ["none", "approval", "budget", "cancelled", "context", "policy", "tool", "verification", "runtime"] as const); }
function digestValue(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
