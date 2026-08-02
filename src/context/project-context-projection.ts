export const PROJECT_CONTEXT_PROJECTION_SCHEMA_VERSION = 1 as const;

export type ProjectContextRebuildReason = "task_start" | "recovery";

/** Renderer-safe by construction: no task text, paths, digests, or sources. */
export interface ProjectContextProjection {
  schemaVersion: typeof PROJECT_CONTEXT_PROJECTION_SCHEMA_VERSION;
  rebuildReason: ProjectContextRebuildReason;
  rules: { loaded: number; deferred: number; truncated: boolean };
  repoMap: {
    status: "ready" | "degraded";
    selectedEntries: number;
    truncated: boolean;
  };
  workingSet: {
    constraints: number;
    confirmedFacts: number;
    readFiles: number;
    modifiedFiles: number;
    openItems: number;
    risks: number;
    verification: "not_required" | "pending" | "passed" | "failed" | "blocked";
  };
  budget: {
    promptBytes: number;
    maxPromptBytes: number;
    truncated: boolean;
  };
  freshness: "rebuilt";
}
