import { createHash } from "node:crypto";

import {
  compareSemanticVersions,
  isSafeExtensionIdentifier,
  isSemanticVersion,
  type ExtensionManifestV1,
} from "../extensions/contracts.js";
import type { SkillSource, SkillTrust } from "./projection.js";
export type { SkillProjection, SkillSource, SkillTrust } from "./projection.js";
export { SKILL_PROJECTION_SCHEMA_VERSION } from "./projection.js";

export const SKILL_MANIFEST_SCHEMA_VERSION = 1 as const;

export const SKILL_LIMITS = {
  maxDocumentBytes: 32 * 1024,
  maxInstructionsBytes: 8 * 1024,
  maxTerms: 24,
  maxResources: 24,
  maxTermBytes: 96,
  maxContextBudgetBytes: 8 * 1024,
  maxSelectedSkills: 8,
  maxRuntimeContextBytes: 16 * 1024,
} as const;

export interface SkillManifestV1 {
  schemaVersion: typeof SKILL_MANIFEST_SCHEMA_VERSION;
  id: string;
  version: string;
  source: SkillSource;
  trust: SkillTrust;
  sourceRef?: string;
  triggers: string[];
  projectKinds: string[];
  excludedTerms: string[];
  references: string[];
  templates: string[];
  scripts: string[];
  contextBudgetBytes: number;
  coreApi: { min: string; max: string };
  instructions: string;
  hash: string;
}

export class SkillManifestDecodeError extends Error {
  constructor(public readonly code: "SKILL_MANIFEST_INVALID") {
    super("Skill manifest is invalid.");
    this.name = "SkillManifestDecodeError";
  }
}

/** Decodes a closed, YAML-frontmatter-shaped SKILL.md subset without a YAML runtime. */
export function decodeSkillDocument(document: unknown): SkillManifestV1 {
  try {
    if (typeof document !== "string" || Buffer.byteLength(document, "utf8") > SKILL_LIMITS.maxDocumentBytes) invalid();
    const normalized = document.replace(/\r\n?/gu, "\n");
    const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/u.exec(normalized);
    if (!match) invalid();
    const fields = parseFrontmatter(match[1] ?? "");
    const required = [
      "schemaVersion", "id", "version", "source", "trust", "triggers",
      "projectKinds", "excludedTerms", "references", "templates", "scripts",
      "contextBudgetBytes", "coreApiMin", "coreApiMax",
    ];
    const allowed = new Set([...required, "sourceRef"]);
    if (Object.keys(fields).some((key) => !allowed.has(key)) || required.some((key) => !(key in fields))) invalid();
    if (fields.schemaVersion !== "1") invalid();
    const id = identifier(fields.id);
    const version = semanticVersion(fields.version);
    const source = enumeration(fields.source, ["builtin", "user_approved", "project_scoped"] as const);
    const trust = enumeration(fields.trust, ["builtin", "explicit_user", "project"] as const);
    if (!validTrust(source, trust)) invalid();
    const sourceRef = fields.sourceRef === undefined ? undefined : identifier(fields.sourceRef);
    if ((source === "builtin") !== (sourceRef === undefined)) invalid();
    const triggers = stringArray(fields.triggers, "term");
    const projectKinds = stringArray(fields.projectKinds, "identifier");
    const excludedTerms = stringArray(fields.excludedTerms, "term");
    if (triggers.length === 0 && projectKinds.length === 0) invalid();
    const references = resourceArray(fields.references, "references");
    const templates = resourceArray(fields.templates, "templates");
    const scripts = resourceArray(fields.scripts, "scripts");
    const contextBudgetBytes = positiveInteger(fields.contextBudgetBytes, SKILL_LIMITS.maxContextBudgetBytes);
    const min = semanticVersion(fields.coreApiMin);
    const max = semanticVersion(fields.coreApiMax);
    if (compareSemanticVersions(min, max) > 0) invalid();
    const instructions = (match[2] ?? "").trim();
    if (!instructions || Buffer.byteLength(instructions, "utf8") > SKILL_LIMITS.maxInstructionsBytes) invalid();
    rejectUnsafeInstruction(instructions);
    const decoded = {
      schemaVersion: SKILL_MANIFEST_SCHEMA_VERSION,
      id,
      version,
      source,
      trust,
      ...(sourceRef ? { sourceRef } : {}),
      triggers,
      projectKinds,
      excludedTerms,
      references,
      templates,
      scripts,
      contextBudgetBytes,
      coreApi: { min, max },
      instructions,
    };
    return { ...decoded, hash: digest(JSON.stringify(decoded)) };
  } catch (error) {
    if (error instanceof SkillManifestDecodeError) throw error;
    throw new SkillManifestDecodeError("SKILL_MANIFEST_INVALID");
  }
}

export function skillExtensionManifest(skill: SkillManifestV1): ExtensionManifestV1 {
  return {
    schemaVersion: 1,
    id: skill.id,
    version: skill.version,
    kind: "skill",
    source: skill.source === "builtin"
      ? { type: "builtin", trust: "builtin" }
      : { type: "local", trust: "trusted_local", reference: skill.sourceRef! },
    contributions: [{ kind: "skill", id: skill.id }],
    capabilityRequests: [],
    configSchema: { kind: "none" },
    dependencies: [],
    compatibility: {
      coreApi: structuredClone(skill.coreApi),
      platforms: ["darwin", "linux", "win32"],
      architectures: ["arm64", "x64"],
    },
  };
}

export function skillReference(skill: Pick<SkillManifestV1, "id" | "version" | "hash">): string {
  return digest(`skill:${skill.id}:${skill.version}:${skill.hash}`);
}

export function skillDocumentReference(document: string): string {
  return digest(`skill-document:${document}`);
}

function parseFrontmatter(value: string): Record<string, string> {
  const result = Object.create(null) as Record<string, string>;
  for (const line of value.split("\n")) {
    if (!line || /^\s*#/u.test(line)) continue;
    const match = /^([A-Za-z][A-Za-z0-9]*):[ \t]*(.*)$/u.exec(line);
    if (!match || Object.hasOwn(result, match[1]!)) invalid();
    result[match[1]!] = match[2] ?? "";
  }
  return result;
}

function stringArray(value: string | undefined, mode: "term" | "identifier"): string[] {
  let parsed: unknown;
  try { parsed = JSON.parse(value ?? ""); } catch { invalid(); }
  if (!Array.isArray(parsed) || parsed.length > SKILL_LIMITS.maxTerms || Object.keys(parsed).length !== parsed.length) invalid();
  const values = parsed.map((item) => {
    if (typeof item !== "string" || !item || Buffer.byteLength(item, "utf8") > SKILL_LIMITS.maxTermBytes) invalid();
    const normalized = item.toLocaleLowerCase("en-US");
    if (mode === "identifier" && !isSafeExtensionIdentifier(normalized)) invalid();
    if (/\p{C}/u.test(normalized)) invalid();
    return normalized;
  });
  if (new Set(values).size !== values.length) invalid();
  return values;
}

function resourceArray(value: string | undefined, root: "references" | "templates" | "scripts"): string[] {
  const values = stringArray(value, "term");
  if (values.length > SKILL_LIMITS.maxResources) invalid();
  for (const path of values) {
    if (!path.startsWith(`${root}/`) || path.includes("\\") || path.includes("//") || path.split("/").some((part) => part === "." || part === "..") || !/^[a-z0-9._/-]+$/u.test(path)) invalid();
  }
  return values;
}

function rejectUnsafeInstruction(value: string): void {
  if (/\u0000|\b(?:api[_ -]?key|access[_ -]?token|password|secret)\s*[:=]/iu.test(value)) invalid();
}

function positiveInteger(value: string | undefined, maximum: number): number {
  if (!/^[1-9]\d*$/u.test(value ?? "")) invalid();
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > maximum) invalid();
  return parsed;
}

function validTrust(source: SkillSource, trust: SkillTrust): boolean {
  return (source === "builtin" && trust === "builtin") ||
    (source === "user_approved" && trust === "explicit_user") ||
    (source === "project_scoped" && trust === "project");
}

function identifier(value: string | undefined): string { if (!isSafeExtensionIdentifier(value)) invalid(); return value; }
function semanticVersion(value: string | undefined): string { if (!isSemanticVersion(value)) invalid(); return value; }
function enumeration<const T extends readonly string[]>(value: string | undefined, values: T): T[number] { if (!values.includes(value as T[number])) invalid(); return value as T[number]; }
function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function invalid(): never { throw new SkillManifestDecodeError("SKILL_MANIFEST_INVALID"); }
