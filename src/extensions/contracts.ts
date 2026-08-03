export const EXTENSION_MANIFEST_SCHEMA_VERSION = 1 as const;
export const EXTENSION_PROJECTION_SCHEMA_VERSION = 1 as const;

export const EXTENSION_LIMITS = {
  maxManifestBytes: 32 * 1024,
  maxContributions: 32,
  maxCapabilityRequests: 16,
  maxDependencies: 32,
  maxRegistryEntries: 256,
} as const;

export type ExtensionKind = "skill" | "mcp" | "plugin" | "hook" | "subagent";
export type ExtensionContributionKind =
  | "skill"
  | "mcp_server"
  | "ui_metadata"
  | "plugin"
  | "hook"
  | "subagent";
export type ExtensionCapability =
  | "filesystem_read"
  | "filesystem_write"
  | "shell"
  | "network"
  | "secret_read"
  | "renderer_node"
  | "approval_decision"
  | "state_transition"
  | "verification_decision"
  | "recovery_decision";
export type ExtensionPlatform = "darwin" | "linux" | "win32";
export type ExtensionArchitecture = "arm64" | "x64";

export interface ExtensionManifestV1 {
  schemaVersion: typeof EXTENSION_MANIFEST_SCHEMA_VERSION;
  id: string;
  version: string;
  kind: ExtensionKind;
  source:
    | { type: "builtin"; trust: "builtin" }
    | { type: "local"; trust: "trusted_local"; reference: string };
  contributions: Array<{ kind: ExtensionContributionKind; id: string }>;
  capabilityRequests: ExtensionCapability[];
  configSchema:
    | { kind: "none" }
    | { kind: "reference"; reference: string; version: number };
  dependencies: Array<{ id: string; version: string; optional: boolean }>;
  compatibility: {
    coreApi: { min: string; max: string };
    platforms: ExtensionPlatform[];
    architectures: ExtensionArchitecture[];
  };
}

export type ExtensionLifecycleState = "registered" | "enabled" | "disabled";
export type ExtensionHealth = "healthy" | "degraded" | "unavailable";
export type ExtensionCompatibility = "compatible" | "incompatible";
export type ExtensionDependencyStatus = "resolved" | "missing" | "conflict";

export interface ExtensionProjectionEntry {
  extensionRef: string;
  version: string;
  kind: ExtensionKind;
  sourceType: "builtin" | "local";
  trust: "builtin" | "trusted_local";
  state: ExtensionLifecycleState;
  health: ExtensionHealth;
  compatibility: ExtensionCompatibility;
  dependencies: ExtensionDependencyStatus;
  contributionCount: number;
  requestedCapabilities: ExtensionCapability[];
}

export interface ExtensionProjection {
  schemaVersion: typeof EXTENSION_PROJECTION_SCHEMA_VERSION;
  bootstrapPhase: "uninitialized" | "builtin" | "trusted_local" | "ready";
  entries: ExtensionProjectionEntry[];
}

export class ExtensionManifestDecodeError extends Error {
  constructor(public readonly code: "MANIFEST_INVALID") {
    super("Extension manifest is invalid.");
    this.name = "ExtensionManifestDecodeError";
  }
}

export function decodeExtensionManifest(input: unknown): ExtensionManifestV1 {
  try {
    const manifest = record(input, [
      "schemaVersion", "id", "version", "kind", "source", "contributions",
      "capabilityRequests", "configSchema", "dependencies", "compatibility",
    ]);
    if (manifest.schemaVersion !== EXTENSION_MANIFEST_SCHEMA_VERSION) invalid();
    const id = identifier(manifest.id);
    const version = semanticVersion(manifest.version);
    const kind = enumeration(manifest.kind, EXTENSION_KINDS);
    const source = decodeSource(manifest.source);
    const contributions = denseArray(manifest.contributions, EXTENSION_LIMITS.maxContributions)
      .map((value) => {
        const item = record(value, ["kind", "id"]);
        return {
          kind: enumeration(item.kind, CONTRIBUTION_KINDS),
          id: identifier(item.id),
        };
      });
    unique(contributions.map((item) => `${item.kind}:${item.id}`));
    const capabilityRequests = denseArray(
      manifest.capabilityRequests,
      EXTENSION_LIMITS.maxCapabilityRequests,
    ).map((value) => enumeration(value, CAPABILITIES));
    unique(capabilityRequests);
    const configSchema = decodeConfigSchema(manifest.configSchema);
    const dependencies = denseArray(manifest.dependencies, EXTENSION_LIMITS.maxDependencies)
      .map((value) => {
        const item = record(value, ["id", "version", "optional"]);
        if (typeof item.optional !== "boolean") invalid();
        return {
          id: identifier(item.id),
          version: semanticVersion(item.version),
          optional: item.optional,
        };
      });
    unique(dependencies.map((dependency) => dependency.id));
    if (dependencies.some((dependency) => dependency.id === id)) invalid();
    const compatibilityRecord = record(manifest.compatibility, [
      "coreApi", "platforms", "architectures",
    ]);
    const coreApi = record(compatibilityRecord.coreApi, ["min", "max"]);
    const min = semanticVersion(coreApi.min);
    const max = semanticVersion(coreApi.max);
    if (compareSemanticVersions(min, max) > 0) invalid();
    const platforms = denseArray(compatibilityRecord.platforms, 3)
      .map((value) => enumeration(value, PLATFORMS));
    const architectures = denseArray(compatibilityRecord.architectures, 2)
      .map((value) => enumeration(value, ARCHITECTURES));
    if (platforms.length === 0 || architectures.length === 0) invalid();
    unique(platforms);
    unique(architectures);
    const decoded: ExtensionManifestV1 = {
      schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
      id,
      version,
      kind,
      source,
      contributions,
      capabilityRequests,
      configSchema,
      dependencies,
      compatibility: { coreApi: { min, max }, platforms, architectures },
    };
    if (new TextEncoder().encode(JSON.stringify(decoded)).byteLength > EXTENSION_LIMITS.maxManifestBytes) {
      invalid();
    }
    return structuredClone(decoded);
  } catch (error) {
    if (error instanceof ExtensionManifestDecodeError) throw error;
    throw new ExtensionManifestDecodeError("MANIFEST_INVALID");
  }
}

export function compareSemanticVersions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

export function isSafeExtensionIdentifier(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/u.test(value);
}

export function isSemanticVersion(value: unknown): value is string {
  return typeof value === "string" && /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(value)
    && value.length <= 32;
}

const EXTENSION_KINDS = ["skill", "mcp", "plugin", "hook", "subagent"] as const;
const CONTRIBUTION_KINDS = ["skill", "mcp_server", "ui_metadata", "plugin", "hook", "subagent"] as const;
const CAPABILITIES = [
  "filesystem_read", "filesystem_write", "shell", "network", "secret_read",
  "renderer_node", "approval_decision", "state_transition",
  "verification_decision", "recovery_decision",
] as const;
const PLATFORMS = ["darwin", "linux", "win32"] as const;
const ARCHITECTURES = ["arm64", "x64"] as const;

function decodeSource(value: unknown): ExtensionManifestV1["source"] {
  const base = plainRecord(value);
  if (base.type === "builtin") {
    const source = record(value, ["type", "trust"]);
    if (source.trust !== "builtin") invalid();
    return { type: "builtin", trust: "builtin" };
  }
  const source = record(value, ["type", "trust", "reference"]);
  if (source.type !== "local" || source.trust !== "trusted_local") invalid();
  return { type: "local", trust: "trusted_local", reference: identifier(source.reference) };
}

function decodeConfigSchema(value: unknown): ExtensionManifestV1["configSchema"] {
  const base = plainRecord(value);
  if (base.kind === "none") {
    record(value, ["kind"]);
    return { kind: "none" };
  }
  const schema = record(value, ["kind", "reference", "version"]);
  if (schema.kind !== "reference" || !Number.isSafeInteger(schema.version) || (schema.version as number) < 1) invalid();
  return { kind: "reference", reference: identifier(schema.reference), version: schema.version as number };
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const object = plainRecord(value);
  if (Object.keys(object).length !== keys.length || keys.some((key) => !Object.hasOwn(object, key))) invalid();
  return object;
}

function plainRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid();
  if (Object.getOwnPropertySymbols(value).length !== 0) invalid();
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.values(descriptors).some((descriptor) => descriptor.get || descriptor.set || descriptor.enumerable !== true)) invalid();
  return value as Record<string, unknown>;
}

function denseArray(value: unknown, maximum: number): unknown[] {
  if (!Array.isArray(value) || value.length > maximum) invalid();
  if (Object.getPrototypeOf(value) !== Array.prototype || Object.getOwnPropertySymbols(value).length !== 0) invalid();
  const keys = Object.keys(value);
  if (keys.length !== value.length) invalid();
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) invalid();
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || descriptor.get || descriptor.set || descriptor.enumerable !== true) invalid();
  }
  return value;
}

function identifier(value: unknown): string {
  if (!isSafeExtensionIdentifier(value)) invalid();
  return value;
}

function semanticVersion(value: unknown): string {
  if (!isSemanticVersion(value)) invalid();
  return value;
}

function enumeration<const T extends readonly string[]>(value: unknown, values: T): T[number] {
  if (typeof value !== "string" || !values.includes(value as T[number])) invalid();
  return value as T[number];
}

function unique(values: readonly string[]): void {
  if (new Set(values).size !== values.length) invalid();
}

function invalid(): never {
  throw new ExtensionManifestDecodeError("MANIFEST_INVALID");
}
