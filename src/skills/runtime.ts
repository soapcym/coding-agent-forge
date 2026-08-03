import type { Message } from "../core/types.js";
import { ExtensionBootstrap } from "../extensions/bootstrap.js";
import { ExtensionRegistry, ExtensionRegistryError } from "../extensions/registry.js";
import {
  SKILL_LIMITS,
  decodeSkillDocument,
  skillExtensionManifest,
  skillDocumentReference,
  skillReference,
  type SkillManifestV1,
} from "./contracts.js";
import {
  SKILL_PROJECTION_SCHEMA_VERSION,
  type SkillProjection,
  type SkillSource,
} from "./projection.js";

export type SkillAuditEvent =
  | { kind: "declared" | "discovered"; skillRef: string; source: SkillSource }
  | { kind: "routed"; skillRef: string; trigger: "goal" | "project" | "goal_and_project" }
  | { kind: "budget_trimmed"; skillRef: string }
  | { kind: "rejected"; skillRef: string; reason: "invalid" | "duplicate" | "version_conflict" | "incompatible" | "irrelevant" }
  | { kind: "invalidated"; skillRef: string };

export type SkillAuditListener = (event: SkillAuditEvent) => void;

export interface ExplicitSkillSources {
  builtin: readonly string[];
  userApproved: readonly string[];
  projectScoped: readonly string[];
}

export interface SkillRoutingContext {
  projectKinds: readonly string[];
}

export interface PreparedSkillContext {
  messages: Message[];
  projection: SkillProjection;
  selections: Array<{
    skillRef: string;
    version: string;
    source: SkillSource;
    trust: SkillManifestV1["trust"];
    hash: string;
    freshness: "fresh";
    instructions: string;
    references: string[];
    templates: string[];
    scriptDeclarations: string[];
  }>;
}

/**
 * Host-owned discovery over explicit values only. It never scans a directory,
 * reads a resource, imports a module, executes a script, or grants a capability.
 */
export class SkillCatalog {
  private readonly active = new Map<string, SkillManifestV1>();
  private readonly contributed = new Map<string, SkillManifestV1[]>();

  constructor(
    private readonly registry: ExtensionRegistry,
    private readonly audit?: SkillAuditListener,
  ) {}

  async discover(input: ExplicitSkillSources): Promise<SkillManifestV1[]> {
    if (this.active.size > 0) throw new Error("Skill discovery is already sealed.");
    const decoded = [
      ...this.decodeBatch(input.builtin, "builtin"),
      ...this.decodeBatch(input.userApproved, "user_approved"),
      ...this.decodeBatch(input.projectScoped, "project_scoped"),
    ];
    this.preflight(decoded);
    const bootstrap = new ExtensionBootstrap(this.registry);
    const builtins = decoded.filter((skill) => skill.source === "builtin");
    const locals = decoded.filter((skill) => skill.source !== "builtin");
    bootstrap.loadBuiltins(builtins.map(skillExtensionManifest));
    bootstrap.loadTrustedLocal(locals.map(skillExtensionManifest));
    bootstrap.seal();

    const winners = selectPrecedence(decoded);
    for (const skill of decoded) {
      try {
        await this.registry.enable(skill.id, skill.version, {
          sessionRef: "skill-discovery",
          runRef: "skill-discovery",
          freshOnly: false,
        });
      } catch (error) {
        if (error instanceof ExtensionRegistryError && error.code === "EXTENSION_INCOMPATIBLE") {
          this.emit({ kind: "rejected", skillRef: skillReference(skill), reason: "incompatible" });
          if (winners.get(skill.id) === skill) winners.delete(skill.id);
          continue;
        }
        throw error;
      }
      this.emit({ kind: "discovered", skillRef: skillReference(skill), source: skill.source });
    }
    for (const skill of winners.values()) this.active.set(skill.id, structuredClone(skill));
    return this.list();
  }

  list(): SkillManifestV1[] {
    return [...this.active.values()].map((skill) => structuredClone(skill)).sort((a, b) => a.id.localeCompare(b.id));
  }

  async contribute(
    ownerRef: string,
    documents: readonly string[],
    expectedSource: SkillSource,
  ): Promise<SkillManifestV1[]> {
    if (!/^[a-f0-9]{64}$/u.test(ownerRef) || this.contributed.has(ownerRef)) {
      throw new Error("Skill contribution owner was rejected.");
    }
    const decoded = this.decodeBatch(documents, expectedSource);
    if (decoded.some((skill) => this.active.has(skill.id))) {
      for (const skill of decoded) this.emit({ kind: "rejected", skillRef: skillReference(skill), reason: "duplicate" });
      throw new Error("Plugin Skill conflicts with an active Skill.");
    }
    this.preflight([...this.list(), ...decoded]);
    const registered: SkillManifestV1[] = [];
    try {
      for (const skill of decoded) {
        this.registry.register(skillExtensionManifest(skill));
        registered.push(skill);
        await this.registry.enable(skill.id, skill.version, {
          sessionRef: "plugin-contribution",
          runRef: ownerRef,
          freshOnly: false,
        });
        this.emit({ kind: "discovered", skillRef: skillReference(skill), source: skill.source });
      }
    } catch (error) {
      for (const skill of [...registered].reverse()) {
        try { this.registry.disable(skill.id, skill.version); } catch { /* continue rollback */ }
        try { this.registry.unregister(skill.id, skill.version); } catch { /* continue rollback */ }
      }
      throw error;
    }
    for (const skill of decoded) this.active.set(skill.id, structuredClone(skill));
    this.contributed.set(ownerRef, decoded.map((skill) => structuredClone(skill)));
    return decoded.map((skill) => structuredClone(skill));
  }

  revoke(ownerRef: string): SkillManifestV1[] {
    const skills = this.contributed.get(ownerRef) ?? [];
    for (const skill of [...skills].reverse()) {
      this.active.delete(skill.id);
      try { this.registry.disable(skill.id, skill.version); } catch { /* already inactive */ }
      try { this.registry.unregister(skill.id, skill.version); } catch { /* already revoked */ }
      this.emit({ kind: "invalidated", skillRef: skillReference(skill) });
    }
    this.contributed.delete(ownerRef);
    return skills.map((skill) => structuredClone(skill));
  }

  private decodeBatch(documents: readonly string[], expected: SkillSource): SkillManifestV1[] {
    return documents.map((document) => {
      let skill: SkillManifestV1;
      try {
        skill = decodeSkillDocument(document);
      } catch {
        this.emit({ kind: "rejected", skillRef: skillDocumentReference(document), reason: "invalid" });
        throw new Error("Skill declaration was rejected.");
      }
      if (skill.source !== expected) {
        this.emit({ kind: "rejected", skillRef: skillReference(skill), reason: "invalid" });
        throw new Error("Skill source batch mismatch.");
      }
      this.emit({ kind: "declared", skillRef: skillReference(skill), source: skill.source });
      return skill;
    });
  }

  private preflight(skills: readonly SkillManifestV1[]): void {
    const exact = new Set<string>();
    const perSource = new Set<string>();
    const majors = new Map<string, string>();
    for (const skill of skills) {
      const exactKey = `${skill.id}@${skill.version}`;
      const sourceKey = `${skill.source}:${skill.id}`;
      if (exact.has(exactKey) || perSource.has(sourceKey)) {
        this.emit({ kind: "rejected", skillRef: skillReference(skill), reason: "duplicate" });
        throw new Error("Duplicate Skill declaration.");
      }
      exact.add(exactKey);
      perSource.add(sourceKey);
      const major = skill.version.split(".")[0]!;
      const previous = majors.get(skill.id);
      if (previous !== undefined && previous !== major) {
        this.emit({ kind: "rejected", skillRef: skillReference(skill), reason: "version_conflict" });
        throw new Error("Skill major-version conflict.");
      }
      majors.set(skill.id, major);
    }
  }

  private emit(event: SkillAuditEvent): void {
    try { this.audit?.(structuredClone(event)); } catch { /* Observers are non-authoritative. */ }
  }
}

export interface SkillContextProvider {
  prepare(input: {
    task: string;
    runRef: string;
    recovery: boolean;
    projectContext?: SkillRoutingContext;
  }): PreparedSkillContext;
  invalidate(): void;
}

export class SkillRuntime implements SkillContextProvider {
  private generation = 0;
  private lastSelections: string[] = [];

  constructor(
    private readonly catalog: SkillCatalog,
    private readonly options: {
      maxContextBytes?: number;
      audit?: SkillAuditListener;
    } = {},
  ) {}

  prepare(input: {
    task: string;
    runRef: string;
    recovery: boolean;
    projectContext?: SkillRoutingContext;
  }): PreparedSkillContext {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(input.runRef)) throw new Error("Skill run reference is invalid.");
    const budget = Math.min(this.options.maxContextBytes ?? SKILL_LIMITS.maxRuntimeContextBytes, SKILL_LIMITS.maxRuntimeContextBytes);
    if (!Number.isInteger(budget) || budget < 1) throw new Error("Skill context budget is invalid.");
    if (this.lastSelections.length > 0) this.invalidate();
    this.generation += 1;
    const goal = normalize(input.task);
    const projectKinds = new Set((input.projectContext?.projectKinds ?? []).map(normalizeIdentifier));
    const candidates = this.catalog.list().map((skill) => route(skill, goal, projectKinds)).filter(isCandidate)
      .sort((a, b) => b.score - a.score || precedence(b.skill.source) - precedence(a.skill.source) || a.skill.id.localeCompare(b.skill.id));
    const selections: PreparedSkillContext["selections"] = [];
    const projected: SkillProjection["selections"] = [];
    let used = 0;
    let trimmedCount = 0;
    for (const candidate of candidates) {
      if (selections.length >= SKILL_LIMITS.maxSelectedSkills) {
        trimmedCount += 1;
        this.emit({ kind: "budget_trimmed", skillRef: skillReference(candidate.skill) });
        continue;
      }
      const perSkill = Math.min(candidate.skill.contextBudgetBytes, budget);
      const instructionBytes = Buffer.byteLength(candidate.skill.instructions, "utf8");
      if (instructionBytes > perSkill || used + instructionBytes > budget) {
        trimmedCount += 1;
        this.emit({ kind: "budget_trimmed", skillRef: skillReference(candidate.skill) });
        continue;
      }
      used += instructionBytes;
      const skillRef = skillReference(candidate.skill);
      selections.push({
        skillRef,
        version: candidate.skill.version,
        source: candidate.skill.source,
        trust: candidate.skill.trust,
        hash: candidate.skill.hash,
        freshness: "fresh",
        instructions: candidate.skill.instructions,
        references: [...candidate.skill.references],
        templates: [...candidate.skill.templates],
        scriptDeclarations: [...candidate.skill.scripts],
      });
      projected.push({
        skillRef,
        version: candidate.skill.version,
        source: candidate.skill.source,
        trust: candidate.skill.trust,
        trigger: candidate.trigger,
        referenceCount: candidate.skill.references.length,
        templateCount: candidate.skill.templates.length,
        scriptDeclarationCount: candidate.skill.scripts.length,
      });
      this.emit({ kind: "routed", skillRef, trigger: candidate.trigger });
    }
    const selectedRefs = new Set(selections.map((selection) => selection.skillRef));
    for (const skill of this.catalog.list()) {
      if (!selectedRefs.has(skillReference(skill)) && !candidates.some((candidate) => candidate.skill.id === skill.id)) {
        this.emit({ kind: "rejected", skillRef: skillReference(skill), reason: "irrelevant" });
      }
    }
    this.lastSelections = [...selectedRefs];
    const projection: SkillProjection = {
      schemaVersion: SKILL_PROJECTION_SCHEMA_VERSION,
      runRef: input.runRef,
      freshness: "fresh",
      selectedCount: selections.length,
      rejectedCount: this.catalog.list().length - candidates.length,
      trimmedCount,
      instructionBytes: used,
      maxInstructionBytes: budget,
      selections: projected,
    };
    return {
      messages: selections.length === 0 ? [] : [{
        role: "system",
        content: JSON.stringify({
          schemaVersion: 1,
          kind: "selected_skills",
          freshOnly: input.recovery,
          generation: this.generation,
          skills: selections.map(({ skillRef, version, source, hash, instructions }) => ({
            skillRef, version, source, hash, instructions,
          })),
          authority: "instructions_only_no_tool_or_script_grant",
        }),
      }],
      projection,
      selections: structuredClone(selections),
    };
  }

  invalidate(): void {
    for (const skillRef of this.lastSelections) this.emit({ kind: "invalidated", skillRef });
    this.lastSelections = [];
    this.generation += 1;
  }

  private emit(event: SkillAuditEvent): void {
    try { this.options.audit?.(structuredClone(event)); } catch { /* Observers are non-authoritative. */ }
  }
}

export function projectGuiSkillProjection(projection: SkillProjection): SkillProjection { return structuredClone(projection); }
export function formatTuiSkillProjection(projection: SkillProjection): string { return JSON.stringify(projection); }

function selectPrecedence(skills: readonly SkillManifestV1[]): Map<string, SkillManifestV1> {
  const selected = new Map<string, SkillManifestV1>();
  for (const skill of skills) {
    const current = selected.get(skill.id);
    if (!current || precedence(skill.source) > precedence(current.source)) selected.set(skill.id, skill);
  }
  return selected;
}

function precedence(source: SkillSource): number { return source === "project_scoped" ? 3 : source === "user_approved" ? 2 : 1; }
function normalize(value: string): string { return value.normalize("NFKC").toLocaleLowerCase("en-US"); }
function normalizeIdentifier(value: string): string { const normalized = normalize(value); return /^[a-z0-9][a-z0-9._-]{0,63}$/u.test(normalized) ? normalized : "invalid"; }

function route(skill: SkillManifestV1, goal: string, projectKinds: ReadonlySet<string>) {
  if (skill.excludedTerms.some((term) => goal.includes(term))) return undefined;
  const goalMatch = skill.triggers.some((term) => goal.includes(term));
  const projectMatch = skill.projectKinds.some((kind) => projectKinds.has(kind));
  if (!goalMatch && !projectMatch) return undefined;
  return {
    skill,
    score: (goalMatch ? 2 : 0) + (projectMatch ? 1 : 0),
    trigger: goalMatch && projectMatch ? "goal_and_project" as const : goalMatch ? "goal" as const : "project" as const,
  };
}

function isCandidate<T>(value: T | undefined): value is T { return value !== undefined; }
