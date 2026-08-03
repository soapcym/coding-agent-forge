import {
  EXTENSION_LIMITS,
  EXTENSION_PROJECTION_SCHEMA_VERSION,
  compareSemanticVersions,
  decodeExtensionManifest,
  type ExtensionCapability,
  type ExtensionCompatibility,
  type ExtensionDependencyStatus,
  type ExtensionHealth,
  type ExtensionLifecycleState,
  type ExtensionManifestV1,
  type ExtensionProjection,
  type ExtensionProjectionEntry,
  isSemanticVersion,
} from "./contracts.js";
import {
  ExtensionCapabilityPolicyAdapter,
  extensionReference,
  type ExtensionCapabilityGrant,
} from "./policy.js";

export type ExtensionRegistryErrorCode =
  | "REGISTRY_FULL"
  | "DUPLICATE_EXTENSION"
  | "EXTENSION_NOT_FOUND"
  | "EXTENSION_INCOMPATIBLE"
  | "EXTENSION_UNHEALTHY"
  | "DEPENDENCY_UNRESOLVED"
  | "CAPABILITY_DENIED"
  | "EXTENSION_ENABLED"
  | "BOOTSTRAP_PHASE_INVALID";

export class ExtensionRegistryError extends Error {
  constructor(public readonly code: ExtensionRegistryErrorCode) {
    super("Extension registry operation was rejected.");
    this.name = "ExtensionRegistryError";
  }
}

export type ExtensionAuditEvent =
  | { kind: "registered"; extensionRef: string; extensionKind: ExtensionManifestV1["kind"]; trust: "builtin" | "trusted_local" }
  | { kind: "unregistered"; extensionRef: string; extensionKind: ExtensionManifestV1["kind"] }
  | { kind: "state_changed"; extensionRef: string; state: ExtensionLifecycleState }
  | { kind: "capability_denied"; extensionRef: string; capability: ExtensionCapability }
  | { kind: "compatibility_failed"; extensionRef: string }
  | { kind: "health_failed"; extensionRef: string };

export type ExtensionAuditListener = (event: ExtensionAuditEvent) => void;

export interface ExtensionRegistryEntry {
  manifest: ExtensionManifestV1;
  state: ExtensionLifecycleState;
  health: ExtensionHealth;
  compatibility: ExtensionCompatibility;
  dependencies: ExtensionDependencyStatus;
}

export class ExtensionRegistry {
  private readonly entries = new Map<string, ExtensionRegistryEntry>();
  private readonly coreApiVersion: string;
  private readonly platform: "darwin" | "linux" | "win32";
  private readonly architecture: "arm64" | "x64";
  private readonly policy: ExtensionCapabilityPolicyAdapter;
  private readonly audit?: ExtensionAuditListener;
  private phase: ExtensionProjection["bootstrapPhase"] = "uninitialized";

  constructor(options: {
    coreApiVersion: string;
    platform: "darwin" | "linux" | "win32";
    architecture: "arm64" | "x64";
    policy?: ExtensionCapabilityPolicyAdapter;
    audit?: ExtensionAuditListener;
  }) {
    if (!isSemanticVersion(options.coreApiVersion)) {
      throw new ExtensionRegistryError("BOOTSTRAP_PHASE_INVALID");
    }
    this.coreApiVersion = options.coreApiVersion;
    this.platform = options.platform;
    this.architecture = options.architecture;
    this.policy = options.policy ?? new ExtensionCapabilityPolicyAdapter();
    this.audit = options.audit;
  }

  setBootstrapPhase(phase: ExtensionProjection["bootstrapPhase"]): void {
    if (!["uninitialized", "builtin", "trusted_local", "ready"].includes(phase)) {
      throw new ExtensionRegistryError("BOOTSTRAP_PHASE_INVALID");
    }
    this.phase = phase;
  }

  register(input: unknown): ExtensionRegistryEntry {
    if (this.entries.size >= EXTENSION_LIMITS.maxRegistryEntries) throw new ExtensionRegistryError("REGISTRY_FULL");
    const manifest = decodeExtensionManifest(input);
    const key = registryKey(manifest.id, manifest.version);
    if (this.entries.has(key)) throw new ExtensionRegistryError("DUPLICATE_EXTENSION");
    const compatibility = this.compatibility(manifest);
    const entry: ExtensionRegistryEntry = {
      manifest,
      state: "registered",
      health: "healthy",
      compatibility,
      dependencies: "resolved",
    };
    this.entries.set(key, entry);
    this.refreshDependencies();
    this.emit({
      kind: "registered",
      extensionRef: extensionReference(manifest),
      extensionKind: manifest.kind,
      trust: manifest.source.trust,
    });
    if (compatibility === "incompatible") {
      this.emit({ kind: "compatibility_failed", extensionRef: extensionReference(manifest) });
    }
    return cloneEntry(this.entries.get(key)!);
  }

  list(): ExtensionRegistryEntry[] {
    return [...this.entries.values()]
      .map(cloneEntry)
      .sort((left, right) => registryKey(left.manifest.id, left.manifest.version)
        .localeCompare(registryKey(right.manifest.id, right.manifest.version)));
  }

  resolve(id: string, version: string): ExtensionRegistryEntry | undefined {
    const entry = this.entries.get(registryKey(id, version));
    return entry ? cloneEntry(entry) : undefined;
  }

  unregister(id: string, version: string): ExtensionRegistryEntry {
    const entry = this.required(id, version);
    if (entry.state === "enabled") throw new ExtensionRegistryError("EXTENSION_ENABLED");
    const blocked = [...this.entries.values()].some((candidate) =>
      candidate.state === "enabled" && candidate.manifest.dependencies.some((dependency) =>
        !dependency.optional && dependency.id === id && dependency.version === version,
      ),
    );
    if (blocked) throw new ExtensionRegistryError("DEPENDENCY_UNRESOLVED");
    this.entries.delete(registryKey(id, version));
    this.refreshDependencies();
    this.emit({
      kind: "unregistered",
      extensionRef: extensionReference(entry.manifest),
      extensionKind: entry.manifest.kind,
    });
    return cloneEntry(entry);
  }

  async enable(id: string, version: string, context: {
    sessionRef: string;
    runRef: string;
    freshOnly: boolean;
    grants?: readonly ExtensionCapabilityGrant[];
  }): Promise<ExtensionRegistryEntry> {
    const entry = this.required(id, version);
    this.refreshDependencies();
    if (entry.compatibility !== "compatible") throw new ExtensionRegistryError("EXTENSION_INCOMPATIBLE");
    if (entry.health !== "healthy") throw new ExtensionRegistryError("EXTENSION_UNHEALTHY");
    if (entry.dependencies !== "resolved" || !this.requiredDependenciesEnabled(entry.manifest)) {
      throw new ExtensionRegistryError("DEPENDENCY_UNRESOLVED");
    }
    for (const capability of entry.manifest.capabilityRequests) {
      const result = this.policy.evaluate({
        manifest: entry.manifest,
        capability,
        sessionRef: context.sessionRef,
        runRef: context.runRef,
        freshOnly: context.freshOnly,
        grants: context.grants,
      });
      if (!result.allowed) {
        this.emit({ kind: "capability_denied", extensionRef: extensionReference(entry.manifest), capability });
        throw new ExtensionRegistryError("CAPABILITY_DENIED");
      }
    }
    entry.state = "enabled";
    this.emit({ kind: "state_changed", extensionRef: extensionReference(entry.manifest), state: "enabled" });
    return cloneEntry(entry);
  }

  disable(id: string, version: string): ExtensionRegistryEntry {
    const entry = this.required(id, version);
    entry.state = "disabled";
    this.emit({ kind: "state_changed", extensionRef: extensionReference(entry.manifest), state: "disabled" });
    return cloneEntry(entry);
  }

  setHealth(id: string, version: string, health: ExtensionHealth): ExtensionRegistryEntry {
    if (!["healthy", "degraded", "unavailable"].includes(health)) throw new ExtensionRegistryError("EXTENSION_UNHEALTHY");
    const entry = this.required(id, version);
    entry.health = health;
    if (health !== "healthy") {
      entry.state = "disabled";
      this.emit({ kind: "health_failed", extensionRef: extensionReference(entry.manifest) });
      this.emit({ kind: "state_changed", extensionRef: extensionReference(entry.manifest), state: "disabled" });
    }
    return cloneEntry(entry);
  }

  projection(): ExtensionProjection {
    return {
      schemaVersion: EXTENSION_PROJECTION_SCHEMA_VERSION,
      bootstrapPhase: this.phase,
      entries: this.list().map(projectEntry),
    };
  }

  private required(id: string, version: string): ExtensionRegistryEntry {
    const entry = this.entries.get(registryKey(id, version));
    if (!entry) throw new ExtensionRegistryError("EXTENSION_NOT_FOUND");
    return entry;
  }

  private compatibility(manifest: ExtensionManifestV1): ExtensionCompatibility {
    return compareSemanticVersions(this.coreApiVersion, manifest.compatibility.coreApi.min) >= 0 &&
      compareSemanticVersions(this.coreApiVersion, manifest.compatibility.coreApi.max) <= 0 &&
      manifest.compatibility.platforms.includes(this.platform) &&
      manifest.compatibility.architectures.includes(this.architecture)
      ? "compatible"
      : "incompatible";
  }

  private refreshDependencies(): void {
    for (const entry of this.entries.values()) {
      let status: ExtensionDependencyStatus = "resolved";
      for (const dependency of entry.manifest.dependencies) {
        const exact = this.entries.get(registryKey(dependency.id, dependency.version));
        if (exact) continue;
        const otherVersion = [...this.entries.values()].some((candidate) => candidate.manifest.id === dependency.id);
        if (!dependency.optional) status = otherVersion ? "conflict" : "missing";
      }
      entry.dependencies = status;
    }
  }

  private requiredDependenciesEnabled(manifest: ExtensionManifestV1): boolean {
    return manifest.dependencies.every((dependency) => {
      if (dependency.optional) return true;
      return this.entries.get(registryKey(dependency.id, dependency.version))?.state === "enabled";
    });
  }

  private emit(event: ExtensionAuditEvent): void {
    try { this.audit?.(structuredClone(event)); } catch { /* Audit consumers are non-authoritative. */ }
  }
}

function registryKey(id: string, version: string): string { return `${id}@${version}`; }

function cloneEntry(entry: ExtensionRegistryEntry): ExtensionRegistryEntry {
  return structuredClone(entry);
}

function projectEntry(entry: ExtensionRegistryEntry): ExtensionProjectionEntry {
  return {
    extensionRef: extensionReference(entry.manifest),
    version: entry.manifest.version,
    kind: entry.manifest.kind,
    sourceType: entry.manifest.source.type,
    trust: entry.manifest.source.trust,
    state: entry.state,
    health: entry.health,
    compatibility: entry.compatibility,
    dependencies: entry.dependencies,
    contributionCount: entry.manifest.contributions.length,
    requestedCapabilities: [...entry.manifest.capabilityRequests],
  };
}
