export const SKILL_PROJECTION_SCHEMA_VERSION = 1 as const;

export type SkillSource = "builtin" | "user_approved" | "project_scoped";
export type SkillTrust = "builtin" | "explicit_user" | "project";

/** Renderer-safe by construction: no instruction, path, content, or authority. */
export interface SkillProjection {
  schemaVersion: typeof SKILL_PROJECTION_SCHEMA_VERSION;
  runRef: string;
  freshness: "fresh";
  selectedCount: number;
  rejectedCount: number;
  trimmedCount: number;
  instructionBytes: number;
  maxInstructionBytes: number;
  selections: Array<{
    skillRef: string;
    version: string;
    source: SkillSource;
    trust: SkillTrust;
    trigger: "goal" | "project" | "goal_and_project";
    referenceCount: number;
    templateCount: number;
    scriptDeclarationCount: number;
  }>;
}
