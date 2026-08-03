import { createHash } from "node:crypto";

import { OBSERVATION_SCHEMA_VERSION, type ObservationEvent, type ObservationListener } from "../observability/contracts.js";
import type { HookAuditEvent, HookAuditListener } from "./registry.js";

export class HookObservationAdapter {
  private sourceSequence = 0;
  private observationSequence = 0;

  constructor(private readonly options: { sessionId: string; runId: string; listener: ObservationListener; now?: () => Date }) {}

  listener(): HookAuditListener {
    return (audit) => { try { this.options.listener(this.project(audit)); } catch { /* observations are non-authoritative */ } };
  }

  project(audit: HookAuditEvent): ObservationEvent {
    if (!/^[a-f0-9]{64}$/u.test(audit.hookRef)) throw new Error("Hook audit event is invalid.");
    const sourceSequence = this.sourceSequence++;
    return {
      schemaVersion: OBSERVATION_SCHEMA_VERSION,
      observationRef: digest(`hook-observation:${this.options.sessionId}:${this.options.runId}:${sourceSequence}`),
      sessionRef: digest(`session:${this.options.sessionId}`),
      runRef: digest(`run:${this.options.sessionId}:${this.options.runId}`),
      sourceSequence,
      observationSequence: this.observationSequence++,
      timestamp: (this.options.now ?? (() => new Date()))().toISOString(),
      kind: "hook_lifecycle",
      hookRef: audit.hookRef,
      action: audit.action,
      outcome: audit.outcome,
      reason: audit.reason,
      ...(audit.event ? { event: audit.event } : {}),
    };
  }
}

function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
