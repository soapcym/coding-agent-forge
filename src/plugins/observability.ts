import { createHash } from "node:crypto";

import { OBSERVATION_SCHEMA_VERSION, type ObservationEvent, type ObservationListener } from "../observability/contracts.js";
import type { PluginAuditEvent, PluginAuditListener } from "./manager.js";

export class PluginObservationAdapter {
  private sourceSequence = 0;
  private observationSequence = 0;

  constructor(private readonly options: { sessionId: string; runId: string; listener: ObservationListener; now?: () => Date }) {}

  listener(): PluginAuditListener {
    return (audit) => { try { this.options.listener(this.project(audit)); } catch { /* observations are non-authoritative */ } };
  }

  project(audit: PluginAuditEvent): ObservationEvent {
    if (!/^[a-f0-9]{64}$/u.test(audit.pluginRef)) throw new Error("Plugin audit event is invalid.");
    const sourceSequence = this.sourceSequence++;
    return {
      schemaVersion: OBSERVATION_SCHEMA_VERSION,
      observationRef: digest(`plugin-observation:${this.options.sessionId}:${this.options.runId}:${sourceSequence}`),
      sessionRef: digest(`session:${this.options.sessionId}`),
      runRef: digest(`run:${this.options.sessionId}:${this.options.runId}`),
      sourceSequence,
      observationSequence: this.observationSequence++,
      timestamp: (this.options.now ?? (() => new Date()))().toISOString(),
      kind: "plugin_lifecycle",
      pluginRef: audit.pluginRef,
      action: audit.action,
      outcome: audit.outcome,
    };
  }
}

function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
