import type { PlanToolCategory } from "../planning/contracts.js";
import {
  SUBAGENT_LIMITS,
  decodePluginSubagentRoleDeclaration,
  type PluginSubagentRoleDeclarationV1,
  type SubagentRole,
  type SubagentTaskContractV1,
} from "./contracts.js";

export interface SubagentRoleTemplate {
  role: SubagentRole;
  allowedToolCategories: PlanToolCategory[];
  maxContextBytes: number;
  maxSteps: number;
  maxTimeBudgetMs: number;
  verificationRequired: boolean;
}

const CORE_TEMPLATES: Record<SubagentRole, SubagentRoleTemplate> = {
  research: { role: "research", allowedToolCategories: ["read"], maxContextBytes: 12 * 1024, maxSteps: 16, maxTimeBudgetMs: 15_000, verificationRequired: false },
  implement: { role: "implement", allowedToolCategories: ["read", "write", "verification"], maxContextBytes: 16 * 1024, maxSteps: 24, maxTimeBudgetMs: 30_000, verificationRequired: true },
  review: { role: "review", allowedToolCategories: ["read", "verification"], maxContextBytes: 12 * 1024, maxSteps: 16, maxTimeBudgetMs: 15_000, verificationRequired: false },
  verify: { role: "verify", allowedToolCategories: ["read", "verification"], maxContextBytes: 12 * 1024, maxSteps: 16, maxTimeBudgetMs: 30_000, verificationRequired: true },
};

/** Plugin metadata selects an existing Core template; it never adds code, tools, or authority. */
export class SubagentRoleCatalog {
  private readonly pluginRoles = new Map<string, { ownerRef: string; declaration: PluginSubagentRoleDeclarationV1 }>();

  template(contract: Pick<SubagentTaskContractV1, "role" | "roleBinding">): SubagentRoleTemplate {
    if (contract.roleBinding.source === "plugin_metadata") {
      const entry = this.pluginRoles.get(contract.roleBinding.roleRef);
      if (!entry || entry.declaration.role !== contract.role) throw new Error("SUBAGENT_PLUGIN_ROLE_DISABLED");
    }
    return structuredClone(CORE_TEMPLATES[contract.role]);
  }

  contribute(ownerRef: string, input: readonly unknown[]): PluginSubagentRoleDeclarationV1[] {
    assertDigest(ownerRef);
    if (input.length > SUBAGENT_LIMITS.maxPluginRoleMetadata) throw new Error("SUBAGENT_ROLE_LIMIT");
    const decoded = input.map(decodePluginSubagentRoleDeclaration);
    if (new Set(decoded.map((item) => item.roleRef)).size !== decoded.length) throw new Error("SUBAGENT_ROLE_DUPLICATE");
    for (const declaration of decoded) {
      if (this.pluginRoles.has(declaration.roleRef)) throw new Error("SUBAGENT_ROLE_DUPLICATE");
    }
    for (const declaration of decoded) this.pluginRoles.set(declaration.roleRef, { ownerRef, declaration: structuredClone(declaration) });
    return structuredClone(decoded);
  }

  revokeOwner(ownerRef: string): void {
    for (const [roleRef, entry] of this.pluginRoles) if (entry.ownerRef === ownerRef) this.pluginRoles.delete(roleRef);
  }

  pluginMetadataCount(): number { return this.pluginRoles.size; }
}

export function assertTaskWithinRoleTemplate(contract: SubagentTaskContractV1, template: SubagentRoleTemplate): void {
  if (contract.allowedToolCategories.some((category) => !template.allowedToolCategories.includes(category)) ||
      contract.contextBudgetBytes > template.maxContextBytes || contract.stepBudget > template.maxSteps ||
      contract.timeBudgetMs > template.maxTimeBudgetMs || contract.expectedVerification.required !== template.verificationRequired) {
    throw new Error("SUBAGENT_ROLE_POLICY_DENIED");
  }
}

function assertDigest(value: string): void { if (!/^[a-f0-9]{64}$/u.test(value)) throw new Error("SUBAGENT_ROLE_OWNER_INVALID"); }
