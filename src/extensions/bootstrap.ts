import { EXTENSION_LIMITS, decodeExtensionManifest, type ExtensionManifestV1, type ExtensionProjection } from "./contracts.js";
import { ExtensionRegistry, ExtensionRegistryError } from "./registry.js";

/**
 * Host-only ordered seam. Callers pass already obtained manifest values; this
 * class never discovers files, reads environment/config values, downloads
 * packages, imports code, or executes a contribution.
 */
export class ExtensionBootstrap {
  private phase: ExtensionProjection["bootstrapPhase"] = "uninitialized";

  constructor(private readonly registry: ExtensionRegistry) {}

  loadBuiltins(manifests: readonly ExtensionManifestV1[]): ExtensionProjection {
    if (this.phase !== "uninitialized") throw new ExtensionRegistryError("BOOTSTRAP_PHASE_INVALID");
    const decoded = manifests.map((manifest) => decodeExtensionManifest(manifest));
    this.preflight(decoded);
    if (decoded.some((manifest) => manifest.source.type !== "builtin" || manifest.source.trust !== "builtin")) {
      throw new ExtensionRegistryError("BOOTSTRAP_PHASE_INVALID");
    }
    for (const manifest of decoded) {
      this.registry.register(manifest);
    }
    this.phase = "builtin";
    this.registry.setBootstrapPhase(this.phase);
    return this.projection();
  }

  loadTrustedLocal(manifests: readonly ExtensionManifestV1[]): ExtensionProjection {
    if (this.phase !== "builtin") throw new ExtensionRegistryError("BOOTSTRAP_PHASE_INVALID");
    const decoded = manifests.map((manifest) => decodeExtensionManifest(manifest));
    this.preflight(decoded);
    if (decoded.some((manifest) => manifest.source.type !== "local" || manifest.source.trust !== "trusted_local")) {
      throw new ExtensionRegistryError("BOOTSTRAP_PHASE_INVALID");
    }
    for (const manifest of decoded) {
      this.registry.register(manifest);
    }
    this.phase = "trusted_local";
    this.registry.setBootstrapPhase(this.phase);
    return this.projection();
  }

  seal(): ExtensionProjection {
    if (this.phase !== "builtin" && this.phase !== "trusted_local") {
      throw new ExtensionRegistryError("BOOTSTRAP_PHASE_INVALID");
    }
    this.phase = "ready";
    this.registry.setBootstrapPhase(this.phase);
    return this.projection();
  }

  projection(): ExtensionProjection {
    return this.registry.projection();
  }

  private preflight(manifests: readonly ExtensionManifestV1[]): void {
    if (this.registry.list().length + manifests.length > EXTENSION_LIMITS.maxRegistryEntries) {
      throw new ExtensionRegistryError("REGISTRY_FULL");
    }
    const keys = manifests.map((manifest) => `${manifest.id}@${manifest.version}`);
    if (new Set(keys).size !== keys.length) throw new ExtensionRegistryError("DUPLICATE_EXTENSION");
    for (const manifest of manifests) {
      if (this.registry.resolve(manifest.id, manifest.version)) {
        throw new ExtensionRegistryError("DUPLICATE_EXTENSION");
      }
    }
  }
}

export function formatExtensionProjection(projection: ExtensionProjection): string {
  return JSON.stringify(projection);
}

export function projectGuiExtensionProjection(projection: ExtensionProjection): ExtensionProjection {
  return structuredClone(projection);
}
