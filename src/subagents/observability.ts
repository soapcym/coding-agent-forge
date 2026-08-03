import { createHash } from "node:crypto";

import { OBSERVATION_SCHEMA_VERSION, type ObservationEvent, type ObservationListener } from "../observability/contracts.js";
import type { SubagentAuditEvent, SubagentAuditListener } from "./orchestrator.js";

export class SubagentObservationAdapter {
  private sourceSequence = 0;
  private observationSequence = 0;

  constructor(private readonly options: { sessionId: string; runId: string; listener: ObservationListener; now?: () => Date }) {}

  listener(): SubagentAuditListener {
    return (audit) => { try { this.options.listener(this.project(audit)); } catch { /* observations never control orchestration */ } };
  }

  project(audit: SubagentAuditEvent): ObservationEvent {
    if (!digestValue(audit.childRef) || !digestValue(audit.parentStepRef)) throw new Error("Sub-Agent audit event is invalid.");
    const sourceSequence = this.sourceSequence++;
    const base = {
      schemaVersion: OBSERVATION_SCHEMA_VERSION,
      observationRef: digest(`subagent-observation:${this.options.sessionId}:${this.options.runId}:${sourceSequence}`),
      sessionRef: digest(`session:${this.options.sessionId}`),
      runRef: digest(`run:${this.options.sessionId}:${this.options.runId}`),
      sourceSequence,
      observationSequence: this.observationSequence++,
      timestamp: (this.options.now ?? (() => new Date()))().toISOString(),
      kind: "subagent_lifecycle" as const,
      childRef: audit.childRef,
      parentStepRef: audit.parentStepRef,
      role: audit.role,
    };
    if (audit.kind === "created") return { ...base, state: "created", failureCategory: "none" };
    if (audit.kind === "recovery") return { ...base, state: "cancelled", failureCategory: "cancelled" };
    if (audit.kind === "approval") return { ...base, state: "awaiting_approval", failureCategory: audit.decision === "approved" ? "none" : "approval" };
    return { ...base, state: audit.state, failureCategory: audit.failureCategory };
  }
}

function digestValue(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
