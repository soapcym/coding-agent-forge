import { createHash } from "node:crypto";

import {
  compareSemanticVersions,
  isSafeExtensionIdentifier,
  isSemanticVersion,
  type ExtensionArchitecture,
  type ExtensionCapability,
  type ExtensionManifestV1,
  type ExtensionPlatform,
} from "../extensions/contracts.js";
import { decodeMcpServerDeclaration, type McpServerDeclarationV1 } from "../mcp/contracts.js";
import { decodeSkillDocument, type SkillManifestV1 } from "../skills/contracts.js";
import {
  decodePluginHookDeclaration,
  type HookManifestV1,
  type PluginHookDeclarationV1,
} from "../hooks/contracts.js";
import {
  decodePluginSubagentRoleDeclaration,
  type PluginSubagentRoleDeclarationV1,
} from "../subagents/contracts.js";

export const PLUGIN_BUNDLE_SCHEMA_VERSION = 1 as const;
export const PLUGIN_PROJECTION_SCHEMA_VERSION = 1 as const;

export const PLUGIN_LIMITS = {
  maxBundleBytes: 256 * 1024,
  maxSkills: 32,
  maxMcpServers: 16,
  maxUiMetadata: 32,
  maxHooks: 16,
  maxSubagentRoles: 16,
  maxDependencies: 32,
  maxConfigSchemaRefs: 16,
  maxInstalledPlugins: 64,
  maxStagedBundles: 32,
} as const;

export type PluginSource = "builtin" | "local" | "user_approved";
export type PluginTrust = "builtin" | "trusted_local" | "explicit_user";
export type PluginLifecycleState = "installed" | "enabled" | "disabled";
export type PluginHealth = "healthy" | "degraded" | "unavailable";
export type PluginDependencyStatus = "resolved" | "missing" | "conflict";

export interface PluginUiMetadataV1 {
  id: string;
  surface: "settings" | "inspector" | "status";
  placement: "primary" | "secondary";
  visibility: "always" | "when_enabled";
}

export interface PluginDependencyV1 {
  id: string;
  minVersion: string;
  maxVersion: string;
  optional: boolean;
}

export interface PluginBundleV1 {
  schemaVersion: typeof PLUGIN_BUNDLE_SCHEMA_VERSION;
  id: string;
  version: string;
  source: {
    type: PluginSource;
    trust: PluginTrust;
    provenanceRef: string;
  };
  capabilityRequests: Array<Extract<ExtensionCapability, "filesystem_read" | "filesystem_write" | "shell">>;
  dependencies: PluginDependencyV1[];
  compatibility: {
    coreApi: { min: string; max: string };
    platforms: ExtensionPlatform[];
    architectures: ExtensionArchitecture[];
  };
  configSchemaRefs: string[];
  contributions: {
    skills: string[];
    mcpServers: McpServerDeclarationV1[];
    hooks: PluginHookDeclarationV1[];
    subagentRoles?: PluginSubagentRoleDeclarationV1[];
    uiMetadata: PluginUiMetadataV1[];
  };
  integrity: { algorithm: "sha256"; digest: string };
}

export interface DecodedPluginBundle extends PluginBundleV1 {
  decodedSkills: SkillManifestV1[];
}

export class PluginBundleDecodeError extends Error {
  constructor(public readonly code: "PLUGIN_BUNDLE_INVALID" | "PLUGIN_INTEGRITY_MISMATCH") {
    super("Plugin bundle was rejected.");
    this.name = "PluginBundleDecodeError";
  }
}

export function decodePluginBundle(input: unknown): DecodedPluginBundle {
  try {
    const value = exactRecord(input, [
      "schemaVersion", "id", "version", "source", "capabilityRequests",
      "dependencies", "compatibility", "configSchemaRefs", "contributions", "integrity",
    ]);
    if (value.schemaVersion !== PLUGIN_BUNDLE_SCHEMA_VERSION) invalid();
    const id = identifier(value.id);
    const version = semanticVersion(value.version);
    const sourceValue = exactRecord(value.source, ["type", "trust", "provenanceRef"]);
    const source = {
      type: enumeration(sourceValue.type, ["builtin", "local", "user_approved"] as const),
      trust: enumeration(sourceValue.trust, ["builtin", "trusted_local", "explicit_user"] as const),
      provenanceRef: digestValue(sourceValue.provenanceRef),
    };
    if (!sourceTrustMatches(source.type, source.trust)) invalid();
    const capabilityRequests = denseArray(value.capabilityRequests, 3).map((capability) =>
      enumeration(capability, ["filesystem_read", "filesystem_write", "shell"] as const),
    );
    unique(capabilityRequests);
    const dependencies = denseArray(value.dependencies, PLUGIN_LIMITS.maxDependencies).map((dependencyValue) => {
      const dependency = exactRecord(dependencyValue, ["id", "minVersion", "maxVersion", "optional"]);
      const decoded = {
        id: identifier(dependency.id),
        minVersion: semanticVersion(dependency.minVersion),
        maxVersion: semanticVersion(dependency.maxVersion),
        optional: booleanValue(dependency.optional),
      };
      if (decoded.id === id || compareSemanticVersions(decoded.minVersion, decoded.maxVersion) > 0) invalid();
      return decoded;
    });
    unique(dependencies.map((dependency) => dependency.id));
    const compatibilityValue = exactRecord(value.compatibility, ["coreApi", "platforms", "architectures"]);
    const coreApiValue = exactRecord(compatibilityValue.coreApi, ["min", "max"]);
    const coreApi = { min: semanticVersion(coreApiValue.min), max: semanticVersion(coreApiValue.max) };
    if (compareSemanticVersions(coreApi.min, coreApi.max) > 0) invalid();
    const platforms = denseArray(compatibilityValue.platforms, 3).map((item) =>
      enumeration(item, ["darwin", "linux", "win32"] as const),
    );
    const architectures = denseArray(compatibilityValue.architectures, 2).map((item) =>
      enumeration(item, ["arm64", "x64"] as const),
    );
    if (platforms.length === 0 || architectures.length === 0) invalid();
    unique(platforms); unique(architectures);
    const configSchemaRefs = denseArray(value.configSchemaRefs, PLUGIN_LIMITS.maxConfigSchemaRefs)
      .map((reference) => resourceReference(reference, "schemas"));
    unique(configSchemaRefs);
    const contributionsValue = pluginContributionsRecord(value.contributions);
    const declaresHooks = Object.hasOwn(contributionsValue, "hooks");
    const declaresSubagentRoles = Object.hasOwn(contributionsValue, "subagentRoles");
    const skills = denseArray(contributionsValue.skills, PLUGIN_LIMITS.maxSkills).map(stringValue);
    const decodedSkills = skills.map((document) => decodeSkillDocument(document));
    const mcpServers = denseArray(contributionsValue.mcpServers, PLUGIN_LIMITS.maxMcpServers)
      .map((declaration) => decodeMcpServerDeclaration(declaration));
    const hooks = denseArray(declaresHooks ? contributionsValue.hooks : [], PLUGIN_LIMITS.maxHooks)
      .map((declaration) => decodePluginHookDeclaration(declaration));
    const subagentRoles = denseArray(declaresSubagentRoles ? contributionsValue.subagentRoles : [], PLUGIN_LIMITS.maxSubagentRoles)
      .map((declaration) => decodePluginSubagentRoleDeclaration(declaration));
    const uiMetadata = denseArray(contributionsValue.uiMetadata, PLUGIN_LIMITS.maxUiMetadata).map((metadataValue) => {
      const metadata = exactRecord(metadataValue, ["id", "surface", "placement", "visibility"]);
      return {
        id: identifier(metadata.id),
        surface: enumeration(metadata.surface, ["settings", "inspector", "status"] as const),
        placement: enumeration(metadata.placement, ["primary", "secondary"] as const),
        visibility: enumeration(metadata.visibility, ["always", "when_enabled"] as const),
      };
    });
    unique(decodedSkills.map((skill) => skill.id));
    unique(mcpServers.map((server) => server.serverId));
    unique(hooks.map((hook) => hook.hookId));
    unique(subagentRoles.map((role) => role.roleRef));
    unique(uiMetadata.map((metadata) => metadata.id));
    if (decodedSkills.length + mcpServers.length + hooks.length + subagentRoles.length + uiMetadata.length > 32) invalid();
    validateContributionTrust(source.type, decodedSkills, mcpServers);
    validateContributionCapabilities(capabilityRequests, mcpServers);
    const integrityValue = exactRecord(value.integrity, ["algorithm", "digest"]);
    if (integrityValue.algorithm !== "sha256") invalid();
    const integrity = { algorithm: "sha256" as const, digest: digestValue(integrityValue.digest) };
    const normalized = {
      schemaVersion: PLUGIN_BUNDLE_SCHEMA_VERSION,
      id,
      version,
      source,
      capabilityRequests,
      dependencies,
      compatibility: { coreApi, platforms, architectures },
      configSchemaRefs,
      contributions: {
        skills,
        mcpServers,
        hooks,
        ...(declaresSubagentRoles ? { subagentRoles } : {}),
        uiMetadata,
      },
    };
    const integrityInput = {
      ...normalized,
      contributions: {
        skills,
        mcpServers,
        ...(declaresHooks ? { hooks } : {}),
        ...(declaresSubagentRoles ? { subagentRoles } : {}),
        uiMetadata,
      },
    };
    if (byteLength(integrityInput) > PLUGIN_LIMITS.maxBundleBytes) invalid();
    if (computePluginBundleIntegrity(integrityInput) !== integrity.digest) {
      throw new PluginBundleDecodeError("PLUGIN_INTEGRITY_MISMATCH");
    }
    return structuredClone({ ...normalized, integrity, decodedSkills });
  } catch (error) {
    if (error instanceof PluginBundleDecodeError) throw error;
    throw new PluginBundleDecodeError("PLUGIN_BUNDLE_INVALID");
  }
}

export function computePluginBundleIntegrity(bundleWithoutIntegrity: unknown): string {
  assertPlainJsonData(bundleWithoutIntegrity);
  const serialized = stableStringify(bundleWithoutIntegrity);
  if (Buffer.byteLength(serialized, "utf8") > PLUGIN_LIMITS.maxBundleBytes) invalid();
  return createHash("sha256").update(serialized).digest("hex");
}

export function pluginExtensionManifest(bundle: PluginBundleV1): ExtensionManifestV1 {
  return {
    schemaVersion: 1,
    id: bundle.id,
    version: bundle.version,
    kind: "plugin",
    source: bundle.source.type === "builtin"
      ? { type: "builtin", trust: "builtin" }
      : { type: "local", trust: "trusted_local", reference: bundle.source.provenanceRef.slice(0, 64) },
    contributions: [
      ...bundle.contributions.skills.map((document) => ({ kind: "skill" as const, id: decodeSkillDocument(document).id })),
      ...bundle.contributions.mcpServers.map((server) => ({ kind: "mcp_server" as const, id: server.serverId })),
      ...bundle.contributions.hooks.map((hook) => ({ kind: "hook" as const, id: hook.hookId })),
      ...(bundle.contributions.subagentRoles ?? []).map((role) => ({ kind: "subagent" as const, id: role.roleRef })),
      ...bundle.contributions.uiMetadata.map((metadata) => ({ kind: "ui_metadata" as const, id: metadata.id })),
    ],
    capabilityRequests: [...bundle.capabilityRequests],
    configSchema: bundle.configSchemaRefs.length === 0
      ? { kind: "none" }
      : { kind: "reference", reference: bundle.configSchemaRefs[0]!.replaceAll("/", ".").slice(0, 64), version: 1 },
    dependencies: [],
    compatibility: structuredClone(bundle.compatibility),
  };
}

export function pluginHookManifest(
  bundle: Pick<PluginBundleV1, "id" | "version" | "source" | "integrity">,
  declaration: PluginHookDeclarationV1,
): HookManifestV1 {
  return {
    schemaVersion: 1,
    id: declaration.hookId,
    version: bundle.version,
    kind: "observer",
    source: {
      type: "plugin",
      trust: bundle.source.trust === "builtin" ? "builtin" : "trusted_local",
      pluginRef: pluginReference(bundle),
    },
    scope: declaration.scope,
    subscriptions: [...declaration.subscriptions],
    budget: structuredClone(declaration.budget),
    delivery: structuredClone(declaration.delivery),
  };
}

export function pluginReference(bundle: Pick<PluginBundleV1, "id" | "version" | "integrity">): string {
  return createHash("sha256").update(`plugin:${bundle.id}:${bundle.version}:${bundle.integrity.digest}`).digest("hex");
}

export function expectedSkillSource(source: PluginSource): SkillManifestV1["source"] {
  if (source === "builtin") return "builtin";
  if (source === "local") return "project_scoped";
  return "user_approved";
}

function validateContributionTrust(
  source: PluginSource,
  skills: readonly SkillManifestV1[],
  servers: readonly McpServerDeclarationV1[],
): void {
  const skillSource = expectedSkillSource(source);
  if (skills.some((skill) => skill.source !== skillSource)) invalid();
  if (source === "builtin") {
    if (servers.some((server) => server.source !== "builtin_fixture" || server.trust !== "builtin" || server.transport !== "fixture")) invalid();
  } else if (servers.some((server) => server.source !== "trusted_host_config" || server.trust !== "trusted_local" || server.transport !== "local_stdio")) invalid();
}

function validateContributionCapabilities(
  capabilities: readonly string[],
  servers: readonly McpServerDeclarationV1[],
): void {
  for (const server of servers) {
    const required = new Set(server.tools.map((tool) => tool.requiredCapability).filter((value) => value !== "none"));
    if (server.transport === "local_stdio") required.add("shell");
    if ([...required].some((capability) => !capabilities.includes(capability))) invalid();
  }
}

function sourceTrustMatches(source: PluginSource, trust: PluginTrust): boolean {
  return (source === "builtin" && trust === "builtin") ||
    (source === "local" && trust === "trusted_local") ||
    (source === "user_approved" && trust === "explicit_user");
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>).sort().map((key) =>
      `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`,
    ).join(",")}}`;
  }
  return JSON.stringify(value);
}

function assertPlainJsonData(value: unknown, depth = 0): void {
  if (depth > 12) invalid();
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") { if (!Number.isFinite(value)) invalid(); return; }
  if (Array.isArray(value)) {
    denseArray(value, PLUGIN_LIMITS.maxBundleBytes);
    for (const item of value) assertPlainJsonData(item, depth + 1);
    return;
  }
  const object = plainRecord(value);
  for (const child of Object.values(object)) assertPlainJsonData(child, depth + 1);
}

function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const object = plainRecord(value);
  if (Object.keys(object).length !== keys.length || keys.some((key) => !Object.hasOwn(object, key))) invalid();
  return object;
}

function pluginContributionsRecord(value: unknown): Record<string, unknown> {
  const object = plainRecord(value);
  const keys = Object.keys(object);
  const required = ["skills", "mcpServers", "uiMetadata"];
  const allowed = new Set([...required, "hooks", "subagentRoles"]);
  if (required.some((key) => !Object.hasOwn(object, key)) || keys.some((key) => !allowed.has(key)) || keys.length > 5) invalid();
  return object;
}

function plainRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid();
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) invalid();
  if (Object.getOwnPropertySymbols(value).length !== 0) invalid();
  if (Object.values(Object.getOwnPropertyDescriptors(value)).some((descriptor) => descriptor.get || descriptor.set || !descriptor.enumerable)) invalid();
  return value as Record<string, unknown>;
}

function denseArray(value: unknown, maximum: number): unknown[] {
  if (!Array.isArray(value) || value.length > maximum || Object.getPrototypeOf(value) !== Array.prototype) invalid();
  if (Object.keys(value).length !== value.length || Object.getOwnPropertySymbols(value).length !== 0) invalid();
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || descriptor.get || descriptor.set || !descriptor.enumerable) invalid();
  }
  return value;
}

function identifier(value: unknown): string { if (!isSafeExtensionIdentifier(value)) invalid(); return value; }
function semanticVersion(value: unknown): string { if (!isSemanticVersion(value)) invalid(); return value; }
function booleanValue(value: unknown): boolean { if (typeof value !== "boolean") invalid(); return value; }
function stringValue(value: unknown): string { if (typeof value !== "string") invalid(); return value; }
function digestValue(value: unknown): string { if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) invalid(); return value; }
function resourceReference(value: unknown, root: string): string {
  if (typeof value !== "string" || !value.startsWith(`${root}/`) || value.length > 160 ||
      value.includes("\\") || value.includes("//") || value.split("/").some((part) => part === "." || part === "..") ||
      !/^[a-z0-9._/-]+$/u.test(value)) invalid();
  return value;
}
function enumeration<const T extends readonly string[]>(value: unknown, values: T): T[number] {
  if (typeof value !== "string" || !values.includes(value as T[number])) invalid();
  return value as T[number];
}
function unique(values: readonly string[]): void { if (new Set(values).size !== values.length) invalid(); }
function byteLength(value: unknown): number { return Buffer.byteLength(stableStringify(value), "utf8"); }
function invalid(): never { throw new PluginBundleDecodeError("PLUGIN_BUNDLE_INVALID"); }
