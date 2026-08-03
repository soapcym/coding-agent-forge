import { createHash } from "node:crypto";

import { OBSERVATION_SCHEMA_VERSION, type ObservationEvent, type ObservationListener } from "../observability/contracts.js";
import type { SkillAuditEvent, SkillAuditListener } from "./runtime.js";

export class SkillObservationAdapter {
  private sourceSequence = 0;
  private observationSequence = 0;

  constructor(private readonly options: {
    sessionId: string;
    runId: string;
    listener: ObservationListener;
    now?: () => Date;
  }) {}

  listener(): SkillAuditListener {
    return (audit) => {
      const event = this.project(audit);
      try { this.options.listener(structuredClone(event)); } catch { /* Metrics never control routing. */ }
    };
  }

  project(audit: SkillAuditEvent): ObservationEvent {
    if (!/^[a-f0-9]{64}$/u.test(audit.skillRef)) throw new Error("Skill audit event is invalid.");
    const sourceSequence = this.sourceSequence++;
    const observationSequence = this.observationSequence++;
    const base = {
      schemaVersion: OBSERVATION_SCHEMA_VERSION,
      observationRef: digest(`skill-observation:${this.options.sessionId}:${this.options.runId}:${sourceSequence}`),
      sessionRef: digest(`session:${this.options.sessionId}`),
      runRef: digest(`run:${this.options.sessionId}:${this.options.runId}`),
      sourceSequence,
      observationSequence,
      timestamp: (this.options.now ?? (() => new Date()))().toISOString(),
    } as const;
    switch (audit.kind) {
      case "declared": return { ...base, kind: "skill_declared", skillRef: audit.skillRef, source: audit.source };
      case "discovered": return { ...base, kind: "skill_discovered", skillRef: audit.skillRef, source: audit.source };
      case "routed": return { ...base, kind: "skill_routed", skillRef: audit.skillRef, trigger: audit.trigger };
      case "budget_trimmed": return { ...base, kind: "skill_budget_trimmed", skillRef: audit.skillRef };
      case "rejected": return { ...base, kind: "skill_rejected", skillRef: audit.skillRef, reason: audit.reason };
      case "invalidated": return { ...base, kind: "skill_invalidated", skillRef: audit.skillRef };
    }
  }
}

function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
