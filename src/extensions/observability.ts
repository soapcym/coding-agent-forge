import { createHash } from "node:crypto";

import { OBSERVATION_SCHEMA_VERSION, type ObservationEvent, type ObservationListener } from "../observability/contracts.js";
import type { ExtensionAuditEvent, ExtensionAuditListener } from "./registry.js";

export class ExtensionObservationAdapter {
  private sourceSequence = 0;
  private observationSequence = 0;

  constructor(private readonly options: {
    sessionId: string;
    runId: string;
    listener: ObservationListener;
    now?: () => Date;
  }) {}

  listener(): ExtensionAuditListener {
    return (audit) => {
      const event = this.project(audit);
      try { this.options.listener(structuredClone(event)); } catch { /* Audit is non-authoritative. */ }
    };
  }

  project(audit: ExtensionAuditEvent): ObservationEvent {
    if (!/^[a-f0-9]{64}$/u.test(audit.extensionRef)) {
      throw new Error("Extension audit event is invalid.");
    }
    const sourceSequence = this.sourceSequence++;
    const observationSequence = this.observationSequence++;
    const timestamp = (this.options.now ?? (() => new Date()))().toISOString();
    const base = {
      schemaVersion: OBSERVATION_SCHEMA_VERSION,
      observationRef: digest(`extension-observation:${this.options.sessionId}:${this.options.runId}:${sourceSequence}`),
      sessionRef: digest(`session:${this.options.sessionId}`),
      runRef: digest(`run:${this.options.sessionId}:${this.options.runId}`),
      sourceSequence,
      observationSequence,
      timestamp,
    } as const;
    switch (audit.kind) {
      case "registered": return { ...base, kind: "extension_registered", extensionRef: audit.extensionRef, extensionKind: audit.extensionKind, trust: audit.trust };
      case "unregistered": return { ...base, kind: "extension_unregistered", extensionRef: audit.extensionRef, extensionKind: audit.extensionKind };
      case "state_changed": return { ...base, kind: "extension_state_changed", extensionRef: audit.extensionRef, state: audit.state };
      case "capability_denied": return { ...base, kind: "extension_capability_denied", extensionRef: audit.extensionRef, capability: audit.capability };
      case "compatibility_failed": return { ...base, kind: "extension_compatibility_failed", extensionRef: audit.extensionRef };
      case "health_failed": return { ...base, kind: "extension_health_failed", extensionRef: audit.extensionRef };
    }
  }
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
