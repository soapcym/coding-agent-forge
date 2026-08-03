import { createHash } from "node:crypto";

import { ExtensionRegistry } from "../extensions/registry.js";
import {
  HOOK_LIMITS,
  HOOK_PROJECTION_SCHEMA_VERSION,
  decodeHookManifest,
  hookExtensionManifest,
  type HookEventKind,
  type HookManifestV1,
} from "./contracts.js";
import type { HookObserver } from "./dispatcher.js";
import type { HookProjection } from "./projection.js";

export type HookAuditAction =
  | "registered"
  | "dispatched"
  | "skipped"
  | "timed_out"
  | "error"
  | "cancelled"
  | "cleanup";
export type HookAuditReason =
  | "none"
  | "trust_denied"
  | "event_filtered"
  | "no_observer"
  | "hook_budget"
  | "dispatch_budget"
  | "backpressure"
  | "timeout"
  | "observer_error"
  | "cancelled"
  | "session_ended"
  | "disabled"
  | "uninstalled"
  | "fresh_only";
export interface HookAuditEvent {
  hookRef: string;
  action: HookAuditAction;
  outcome: "succeeded" | "isolated" | "denied";
  reason: HookAuditReason;
  event?: HookEventKind;
}
export type HookAuditListener = (event: HookAuditEvent) => void;

export type HookRegistryErrorCode =
  | "HOOK_LIMIT"
  | "HOOK_DUPLICATE"
  | "HOOK_NOT_FOUND"
  | "HOOK_TRUST_DENIED"
  | "HOOK_BINDING_STALE"
  | "HOOK_OBSERVER_DENIED";

export class HookRegistryError extends Error {
  constructor(public readonly code: HookRegistryErrorCode) {
    super("Hook registry operation was rejected.");
    this.name = "HookRegistryError";
  }
}

export interface HookRegistrationContext {
  sessionRef: string;
  runRef: string;
  freshOnly: boolean;
  sourceTrusted: boolean;
  ownerRef?: string;
  observer?: HookObserver;
}

export interface HookDispatchEntry {
  hookRef: string;
  manifest: HookManifestV1;
  observer?: HookObserver;
  deliveries: number;
}

interface HookEntry extends HookDispatchEntry {
  ownerRef?: string;
}

export class HookRegistry {
  private readonly entries = new Map<string, HookEntry>();
  private sessionRef: string;
  private runRef: string;
  private workspaceTrusted: boolean;

  constructor(private readonly options: {
    extensions: ExtensionRegistry;
    sessionRef: string;
    runRef: string;
    workspaceTrusted: boolean;
    audit?: HookAuditListener;
  }) {
    this.sessionRef = options.sessionRef;
    this.runRef = options.runRef;
    this.workspaceTrusted = options.workspaceTrusted;
  }

  async register(input: unknown, context: HookRegistrationContext): Promise<HookDispatchEntry> {
    const manifest = decodeHookManifest(input);
    const hookRef = hookReference(manifest);
    try {
      await this.ensureBinding(context);
      if (!this.workspaceTrusted || !context.sourceTrusted) throw new HookRegistryError("HOOK_TRUST_DENIED");
      if (manifest.source.type === "plugin" && context.observer) throw new HookRegistryError("HOOK_OBSERVER_DENIED");
      if (this.entries.size >= HOOK_LIMITS.maxHooks) throw new HookRegistryError("HOOK_LIMIT");
      if (this.entries.has(key(manifest.id, manifest.version))) throw new HookRegistryError("HOOK_DUPLICATE");
      this.options.extensions.register(hookExtensionManifest(manifest));
      try {
        await this.options.extensions.enable(manifest.id, manifest.version, {
          sessionRef: context.sessionRef,
          runRef: context.runRef,
          freshOnly: context.freshOnly,
        });
      } catch (error) {
        try { this.options.extensions.unregister(manifest.id, manifest.version); } catch { /* registration rollback */ }
        throw error;
      }
      const entry: HookEntry = {
        hookRef,
        manifest,
        ...(context.ownerRef ? { ownerRef: context.ownerRef } : {}),
        ...(context.observer ? { observer: context.observer } : {}),
        deliveries: 0,
      };
      this.entries.set(key(manifest.id, manifest.version), entry);
      this.emit({ hookRef, action: "registered", outcome: "succeeded", reason: "none" });
      return cloneDispatchEntry(entry);
    } catch (error) {
      if (error instanceof HookRegistryError && error.code === "HOOK_TRUST_DENIED") {
        this.emit({ hookRef, action: "skipped", outcome: "denied", reason: "trust_denied" });
      }
      throw error;
    }
  }

  matching(event: HookEventKind): HookDispatchEntry[] {
    if (!this.workspaceTrusted) return [];
    return [...this.entries.values()]
      .filter((entry) => entry.manifest.subscriptions.includes(event))
      .sort((left, right) => left.hookRef.localeCompare(right.hookRef))
      .map(cloneDispatchEntry);
  }

  consume(hookRef: string): boolean {
    const entry = [...this.entries.values()].find((candidate) => candidate.hookRef === hookRef);
    if (!entry) return false;
    if (entry.deliveries >= entry.manifest.budget.maxDeliveriesPerRun) return false;
    entry.deliveries += 1;
    return true;
  }

  async unregister(id: string, version: string, reason: Extract<HookAuditReason, "disabled" | "uninstalled" | "session_ended" | "cancelled" | "fresh_only" | "trust_denied">): Promise<void> {
    const entry = this.entries.get(key(id, version));
    if (!entry) throw new HookRegistryError("HOOK_NOT_FOUND");
    this.entries.delete(key(id, version));
    this.revokeExtension(entry.manifest);
    this.emit({ hookRef: entry.hookRef, action: "cleanup", outcome: "succeeded", reason });
  }

  async revokeOwner(ownerRef: string, reason: Extract<HookAuditReason, "disabled" | "uninstalled">): Promise<void> {
    const owned = [...this.entries.values()].filter((entry) => entry.ownerRef === ownerRef);
    for (const entry of owned) await this.unregister(entry.manifest.id, entry.manifest.version, reason);
  }

  async cleanup(reason: Extract<HookAuditReason, "session_ended" | "cancelled" | "fresh_only" | "trust_denied">): Promise<void> {
    for (const entry of [...this.entries.values()]) {
      await this.unregister(entry.manifest.id, entry.manifest.version, reason);
    }
  }

  async beginFreshRun(sessionRef: string, runRef: string, workspaceTrusted: boolean): Promise<void> {
    await this.cleanup("fresh_only");
    this.sessionRef = sessionRef;
    this.runRef = runRef;
    this.workspaceTrusted = workspaceTrusted;
  }

  async setWorkspaceTrusted(trusted: boolean): Promise<void> {
    if (!trusted) await this.cleanup("trust_denied");
    this.workspaceTrusted = trusted;
  }

  projection(): HookProjection {
    const entries = [...this.entries.values()].map((entry) => ({
      hookRef: entry.hookRef,
      source: entry.manifest.source.type,
      trust: entry.manifest.source.trust,
      scope: entry.manifest.scope,
      subscriptions: [...entry.manifest.subscriptions],
      observerBound: entry.observer !== undefined,
      deliveryCount: entry.deliveries,
      deliveryBudget: entry.manifest.budget.maxDeliveriesPerRun,
      timeoutMs: entry.manifest.budget.timeoutMs,
    })).sort((left, right) => left.hookRef.localeCompare(right.hookRef));
    return {
      schemaVersion: HOOK_PROJECTION_SCHEMA_VERSION,
      trusted: this.workspaceTrusted,
      registeredCount: entries.length,
      observerCount: entries.filter((entry) => entry.observerBound).length,
      entries,
    };
  }

  audit(event: HookAuditEvent): void { this.emit(event); }

  private async ensureBinding(context: HookRegistrationContext): Promise<void> {
    if (context.sessionRef === this.sessionRef && context.runRef === this.runRef) return;
    if (context.freshOnly) {
      await this.beginFreshRun(context.sessionRef, context.runRef, this.workspaceTrusted);
      return;
    }
    throw new HookRegistryError("HOOK_BINDING_STALE");
  }

  private revokeExtension(manifest: HookManifestV1): void {
    try { this.options.extensions.disable(manifest.id, manifest.version); } catch { /* continue revocation */ }
    try { this.options.extensions.unregister(manifest.id, manifest.version); } catch { /* entry already gone */ }
  }

  private emit(event: HookAuditEvent): void {
    try { this.options.audit?.(structuredClone(event)); } catch { /* hook audit is non-authoritative */ }
  }
}

export function hookReference(manifest: Pick<HookManifestV1, "id" | "version" | "source">): string {
  return digest(`hook:${manifest.id}:${manifest.version}:${manifest.source.type}:${manifest.source.trust}`);
}

export function hookOwnerReference(value: string): string { return digest(`hook-owner:${value}`); }

function cloneDispatchEntry(entry: HookEntry): HookDispatchEntry {
  return {
    hookRef: entry.hookRef,
    manifest: structuredClone(entry.manifest),
    ...(entry.observer ? { observer: entry.observer } : {}),
    deliveries: entry.deliveries,
  };
}
function key(id: string, version: string): string { return `${id}@${version}`; }
function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
