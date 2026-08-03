import { createHash } from "node:crypto";

import { compareSemanticVersions, decodeExtensionManifest } from "../extensions/contracts.js";
import type { ExtensionCapabilityGrant } from "../extensions/policy.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { PluginContributionBridge } from "./bridge.js";
import {
  PLUGIN_LIMITS,
  PLUGIN_PROJECTION_SCHEMA_VERSION,
  decodePluginBundle,
  pluginExtensionManifest,
  pluginReference,
  type DecodedPluginBundle,
  type PluginDependencyStatus,
  type PluginHealth,
  type PluginLifecycleState,
} from "./contracts.js";
import { assertPluginBundleCandidate, PluginBundleCandidate } from "./loader.js";
import type { PluginProjection } from "./projection.js";

export type PluginAuditEvent = {
  pluginRef: string;
  action: "staged" | "validated" | "installed" | "enabled" | "disabled" | "upgraded" | "rolled_back" | "uninstalled" | "rejected";
  outcome: "succeeded" | "failed" | "cancelled";
};
export type PluginAuditListener = (event: PluginAuditEvent) => void;

export type PluginManagerErrorCode =
  | "PLUGIN_NOT_FOUND"
  | "PLUGIN_STAGE_NOT_FOUND"
  | "PLUGIN_CONFLICT"
  | "PLUGIN_INCOMPATIBLE"
  | "PLUGIN_DEPENDENCY_UNRESOLVED"
  | "PLUGIN_UNHEALTHY"
  | "PLUGIN_OPERATION_CANCELLED"
  | "PLUGIN_ROLLBACK_FAILED";

export class PluginManagerError extends Error {
  constructor(public readonly code: PluginManagerErrorCode) {
    super("Plugin lifecycle operation was rejected.");
    this.name = "PluginManagerError";
  }
}

export interface PluginEnableContext {
  sessionRef: string;
  runRef: string;
  freshOnly: boolean;
  grants?: readonly ExtensionCapabilityGrant[];
  signal?: AbortSignal;
}

interface StageRecord {
  candidate: PluginBundleCandidate;
  validated?: DecodedPluginBundle;
}

interface InstalledRecord {
  bundle: DecodedPluginBundle;
  state: PluginLifecycleState;
  health: PluginHealth;
  dependencies: PluginDependencyStatus;
  rollback?: DecodedPluginBundle;
}

export class PluginLifecycleManager {
  private readonly staged = new Map<string, StageRecord>();
  private readonly installed = new Map<string, InstalledRecord>();
  private stageSequence = 0;

  constructor(private readonly options: {
    extensions: ExtensionRegistry;
    bridge: PluginContributionBridge;
    coreApiVersion: string;
    platform: "darwin" | "linux" | "win32";
    architecture: "arm64" | "x64";
    audit?: PluginAuditListener;
  }) {}

  stage(candidate: PluginBundleCandidate, signal?: AbortSignal): string {
    checkCancelled(signal);
    assertPluginBundleCandidate(candidate);
    if (this.staged.size >= PLUGIN_LIMITS.maxStagedBundles) throw new PluginManagerError("PLUGIN_CONFLICT");
    const stageRef = digest(`plugin-stage:${candidate.transportDigest}:${candidate.provenanceRef}:${this.stageSequence++}`);
    this.staged.set(stageRef, { candidate });
    this.emit({ pluginRef: digest(`plugin-candidate:${candidate.transportDigest}`), action: "staged", outcome: "succeeded" });
    return stageRef;
  }

  validate(stageRef: string, signal?: AbortSignal): DecodedPluginBundle {
    const stage = this.requiredStage(stageRef);
    checkCancelled(signal);
    try {
      const bundle = decodePluginBundle(stage.candidate.descriptor);
      if (bundle.source.type !== stage.candidate.source || bundle.source.provenanceRef !== stage.candidate.provenanceRef) {
        throw new PluginManagerError("PLUGIN_CONFLICT");
      }
      if (!this.compatible(bundle)) throw new PluginManagerError("PLUGIN_INCOMPATIBLE");
      decodeExtensionManifest(pluginExtensionManifest(bundle));
      this.assertContributionIdentityConflicts(bundle);
      stage.validated = structuredClone(bundle);
      this.emit({ pluginRef: pluginReference(bundle), action: "validated", outcome: "succeeded" });
      return structuredClone(bundle);
    } catch (error) {
      this.emit({ pluginRef: digest(`plugin-candidate:${stage.candidate.transportDigest}`), action: "rejected", outcome: cancelled(error) ? "cancelled" : "failed" });
      throw error;
    }
  }

  install(stageRef: string, signal?: AbortSignal): PluginProjection {
    checkCancelled(signal);
    const stage = this.requiredStage(stageRef);
    const bundle = stage.validated ?? this.validate(stageRef, signal);
    if (this.installed.size >= PLUGIN_LIMITS.maxInstalledPlugins || this.installed.has(bundle.id)) {
      throw new PluginManagerError("PLUGIN_CONFLICT");
    }
    const hypothetical = new Map(this.installed);
    hypothetical.set(bundle.id, record(bundle));
    if ([...hypothetical.values()].some((entry) => dependencyStatus(entry.bundle, hypothetical) !== "resolved")) {
      throw new PluginManagerError("PLUGIN_DEPENDENCY_UNRESOLVED");
    }
    checkCancelled(signal);
    this.options.extensions.register(pluginExtensionManifest(bundle));
    this.installed.set(bundle.id, record(bundle));
    this.refreshDependencies();
    this.staged.delete(stageRef);
    this.emit({ pluginRef: pluginReference(bundle), action: "installed", outcome: "succeeded" });
    return this.projection();
  }

  async enable(pluginId: string, context: PluginEnableContext): Promise<PluginProjection> {
    const entry = this.required(pluginId);
    checkCancelled(context.signal);
    this.refreshDependencies();
    if (entry.health !== "healthy") throw new PluginManagerError("PLUGIN_UNHEALTHY");
    if (entry.dependencies !== "resolved" || !dependenciesEnabled(entry.bundle, this.installed)) {
      throw new PluginManagerError("PLUGIN_DEPENDENCY_UNRESOLVED");
    }
    if (entry.state === "enabled") return this.projection();
    try {
      await this.options.extensions.enable(entry.bundle.id, entry.bundle.version, context);
      checkCancelled(context.signal);
      await this.options.bridge.activate(entry.bundle, context);
      checkCancelled(context.signal);
      entry.state = "enabled";
      this.emit({ pluginRef: pluginReference(entry.bundle), action: "enabled", outcome: "succeeded" });
      return this.projection();
    } catch (error) {
      try { await this.options.bridge.deactivate(entry.bundle); } catch { /* finish authority revocation */ }
      try { this.options.extensions.disable(entry.bundle.id, entry.bundle.version); } catch { /* already disabled */ }
      entry.state = "disabled";
      this.emit({ pluginRef: pluginReference(entry.bundle), action: "rejected", outcome: cancelled(error) ? "cancelled" : "failed" });
      if (cancelled(error)) throw new PluginManagerError("PLUGIN_OPERATION_CANCELLED");
      throw error;
    }
  }

  async disable(pluginId: string): Promise<PluginProjection> {
    const entry = this.required(pluginId);
    if (this.hasEnabledDependents(pluginId)) throw new PluginManagerError("PLUGIN_DEPENDENCY_UNRESOLVED");
    await this.options.bridge.deactivate(entry.bundle);
    this.options.extensions.disable(entry.bundle.id, entry.bundle.version);
    entry.state = "disabled";
    this.emit({ pluginRef: pluginReference(entry.bundle), action: "disabled", outcome: "succeeded" });
    return this.projection();
  }

  async upgrade(pluginId: string, stageRef: string, context: PluginEnableContext): Promise<PluginProjection> {
    const current = this.required(pluginId);
    const target = this.requiredValidated(stageRef, context.signal);
    if (target.id !== pluginId || target.source.type !== current.bundle.source.type || target.source.trust !== current.bundle.source.trust ||
        compareSemanticVersions(target.version, current.bundle.version) <= 0) {
      throw new PluginManagerError("PLUGIN_CONFLICT");
    }
    return this.replace(pluginId, target, current.bundle, "upgraded", context, stageRef);
  }

  async rollback(pluginId: string, context: PluginEnableContext): Promise<PluginProjection> {
    const current = this.required(pluginId);
    if (!current.rollback) throw new PluginManagerError("PLUGIN_NOT_FOUND");
    return this.replace(pluginId, current.rollback, current.bundle, "rolled_back", context);
  }

  async uninstall(pluginId: string): Promise<PluginProjection> {
    const entry = this.required(pluginId);
    const blocked = [...this.installed.values()].some((candidate) =>
      candidate.bundle.id !== pluginId && candidate.state === "enabled" && candidate.bundle.dependencies.some((dependency) => !dependency.optional && dependency.id === pluginId),
    );
    if (blocked) throw new PluginManagerError("PLUGIN_DEPENDENCY_UNRESOLVED");
    if (entry.state === "enabled") await this.disable(pluginId);
    this.options.extensions.unregister(entry.bundle.id, entry.bundle.version);
    this.installed.delete(pluginId);
    this.refreshDependencies();
    this.emit({ pluginRef: pluginReference(entry.bundle), action: "uninstalled", outcome: "succeeded" });
    return this.projection();
  }

  async recoverEnable(pluginId: string, context: Omit<PluginEnableContext, "freshOnly" | "grants">): Promise<PluginProjection> {
    const entry = this.required(pluginId);
    if (entry.state === "enabled") await this.disable(pluginId);
    return this.enable(pluginId, { ...context, freshOnly: true });
  }

  async setHealth(pluginId: string, health: PluginHealth): Promise<PluginProjection> {
    if (!["healthy", "degraded", "unavailable"].includes(health)) throw new PluginManagerError("PLUGIN_UNHEALTHY");
    const entry = this.required(pluginId);
    if (health !== "healthy" && entry.state === "enabled") await this.disable(pluginId);
    entry.health = health;
    this.options.extensions.setHealth(entry.bundle.id, entry.bundle.version, health);
    return this.projection();
  }

  projection(): PluginProjection {
    this.refreshDependencies();
    const entries = [...this.installed.values()].map((entry) => {
      const pluginRef = pluginReference(entry.bundle);
      const uiMetadata = entry.state === "enabled" ? entry.bundle.contributions.uiMetadata.map((metadata) => ({
        metadataRef: digest(`plugin-ui:${pluginRef}:${metadata.id}`),
        surface: metadata.surface,
        placement: metadata.placement,
        visibility: metadata.visibility,
      })) : [];
      return {
        pluginRef,
        version: entry.bundle.version,
        source: entry.bundle.source.type,
        trust: entry.bundle.source.trust,
        state: entry.state,
        health: entry.health,
        dependencies: entry.dependencies,
        skillCount: entry.bundle.contributions.skills.length,
        mcpServerCount: entry.bundle.contributions.mcpServers.length,
        subagentRoleCount: entry.bundle.contributions.subagentRoles?.length ?? 0,
        uiMetadataCount: entry.bundle.contributions.uiMetadata.length,
        rollbackAvailable: entry.rollback !== undefined,
        uiMetadata,
      };
    }).sort((left, right) => left.pluginRef.localeCompare(right.pluginRef));
    return {
      schemaVersion: PLUGIN_PROJECTION_SCHEMA_VERSION,
      installedCount: entries.length,
      enabledCount: entries.filter((entry) => entry.state === "enabled").length,
      degradedCount: entries.filter((entry) => entry.health !== "healthy").length,
      entries,
    };
  }

  private async replace(
    pluginId: string,
    target: DecodedPluginBundle,
    rollbackBundle: DecodedPluginBundle,
    action: "upgraded" | "rolled_back",
    context: PluginEnableContext,
    consumedStageRef?: string,
  ): Promise<PluginProjection> {
    checkCancelled(context.signal);
    const old = this.required(pluginId);
    const wasEnabled = old.state === "enabled";
    const hypothetical = new Map(this.installed);
    hypothetical.set(pluginId, record(target));
    if ([...hypothetical.values()].some((entry) => dependencyStatus(entry.bundle, hypothetical) !== "resolved")) {
      throw new PluginManagerError("PLUGIN_DEPENDENCY_UNRESOLVED");
    }
    if (this.hasEnabledDependents(pluginId)) throw new PluginManagerError("PLUGIN_DEPENDENCY_UNRESOLVED");
    if (wasEnabled) await this.disable(pluginId);
    this.options.extensions.unregister(old.bundle.id, old.bundle.version);
    this.installed.delete(pluginId);
    try {
      checkCancelled(context.signal);
      this.options.extensions.register(pluginExtensionManifest(target));
      this.installed.set(pluginId, { ...record(target), rollback: structuredClone(rollbackBundle) });
      this.refreshDependencies();
      if (wasEnabled) await this.enable(pluginId, context);
      if (consumedStageRef) this.staged.delete(consumedStageRef);
      this.emit({ pluginRef: pluginReference(target), action, outcome: "succeeded" });
      return this.projection();
    } catch (error) {
      const partial = this.installed.get(pluginId);
      if (partial?.state === "enabled") {
        try { await this.disable(pluginId); } catch { /* continue rollback */ }
      }
      if (this.options.extensions.resolve(target.id, target.version)) {
        try { this.options.extensions.disable(target.id, target.version); } catch { /* already disabled */ }
        try { this.options.extensions.unregister(target.id, target.version); } catch { /* continue rollback */ }
      }
      this.installed.delete(pluginId);
      try {
        this.options.extensions.register(pluginExtensionManifest(old.bundle));
        this.installed.set(pluginId, { ...record(old.bundle), health: old.health, rollback: old.rollback });
        this.refreshDependencies();
        if (wasEnabled) await this.enable(pluginId, { ...context, grants: context.grants });
      } catch {
        this.emit({ pluginRef: pluginReference(old.bundle), action: "rejected", outcome: "failed" });
        throw new PluginManagerError("PLUGIN_ROLLBACK_FAILED");
      }
      this.emit({ pluginRef: pluginReference(target), action: "rejected", outcome: cancelled(error) ? "cancelled" : "failed" });
      throw error;
    }
  }

  private required(pluginId: string): InstalledRecord {
    const entry = this.installed.get(pluginId);
    if (!entry) throw new PluginManagerError("PLUGIN_NOT_FOUND");
    return entry;
  }

  private requiredStage(stageRef: string): StageRecord {
    const stage = this.staged.get(stageRef);
    if (!stage) throw new PluginManagerError("PLUGIN_STAGE_NOT_FOUND");
    return stage;
  }

  private requiredValidated(stageRef: string, signal?: AbortSignal): DecodedPluginBundle {
    const stage = this.requiredStage(stageRef);
    return structuredClone(stage.validated ?? this.validate(stageRef, signal));
  }

  private compatible(bundle: DecodedPluginBundle): boolean {
    return compareSemanticVersions(this.options.coreApiVersion, bundle.compatibility.coreApi.min) >= 0 &&
      compareSemanticVersions(this.options.coreApiVersion, bundle.compatibility.coreApi.max) <= 0 &&
      bundle.compatibility.platforms.includes(this.options.platform) &&
      bundle.compatibility.architectures.includes(this.options.architecture);
  }

  private assertContributionIdentityConflicts(bundle: DecodedPluginBundle): void {
    const identities = [
      `${bundle.id}@${bundle.version}`,
      ...bundle.decodedSkills.map((skill) => `${skill.id}@${skill.version}`),
      ...bundle.contributions.mcpServers.map((server) => `${server.extension.id}@${server.extension.version}`),
      ...(bundle.contributions.subagentRoles ?? []).map((role) => `subagent:${role.roleRef}`),
    ];
    if (new Set(identities).size !== identities.length) throw new PluginManagerError("PLUGIN_CONFLICT");
  }

  private refreshDependencies(): void {
    for (const entry of this.installed.values()) entry.dependencies = dependencyStatus(entry.bundle, this.installed);
  }

  private hasEnabledDependents(pluginId: string): boolean {
    return [...this.installed.values()].some((candidate) =>
      candidate.bundle.id !== pluginId && candidate.state === "enabled" &&
      candidate.bundle.dependencies.some((dependency) => !dependency.optional && dependency.id === pluginId),
    );
  }

  private emit(event: PluginAuditEvent): void {
    try { this.options.audit?.(structuredClone(event)); } catch { /* audit is non-authoritative */ }
  }
}

function record(bundle: DecodedPluginBundle): InstalledRecord {
  return { bundle: structuredClone(bundle), state: "installed", health: "healthy", dependencies: "resolved" };
}

function dependencyStatus(bundle: DecodedPluginBundle, installed: ReadonlyMap<string, InstalledRecord>): PluginDependencyStatus {
  let status: PluginDependencyStatus = "resolved";
  for (const dependency of bundle.dependencies) {
    const candidate = installed.get(dependency.id);
    if (!candidate) { if (!dependency.optional) status = "missing"; continue; }
    const matches = compareSemanticVersions(candidate.bundle.version, dependency.minVersion) >= 0 &&
      compareSemanticVersions(candidate.bundle.version, dependency.maxVersion) <= 0;
    if (!matches && !dependency.optional) status = "conflict";
  }
  return status;
}

function dependenciesEnabled(bundle: DecodedPluginBundle, installed: ReadonlyMap<string, InstalledRecord>): boolean {
  return bundle.dependencies.every((dependency) => dependency.optional || installed.get(dependency.id)?.state === "enabled");
}

function checkCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new PluginManagerError("PLUGIN_OPERATION_CANCELLED");
}
function cancelled(error: unknown): boolean { return error instanceof PluginManagerError && error.code === "PLUGIN_OPERATION_CANCELLED" || error instanceof Error && error.message === "PLUGIN_OPERATION_CANCELLED"; }
function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
