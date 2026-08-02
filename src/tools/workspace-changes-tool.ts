import type { ProjectContextSnapshot } from "../context/project-context.js";
import type { Tool } from "./tool.js";
import { ToolExecutionError } from "./tool-error.js";

export const WORKSPACE_CHANGES_LIMITS = {
  defaultEntries: 100,
  maxEntries: 500,
  maxOutputBytes: 64 * 1024,
} as const;

export function createInspectWorkspaceChangesTool(
  snapshot: () => ProjectContextSnapshot | undefined,
): Tool {
  return {
    readOnly: true,
    workspaceEffect: "none",
    executionMode: "parallel",
    permission: {
      mode: "allow",
      reason: "bounded_core_observed_workspace_change_metadata",
    },
    definition: {
      name: "inspect_workspace_changes",
      description:
        "Inspect bounded workspace changes observed by Core during the current task. Returns safe relative paths and source freshness only; it never runs Git, returns diff/file content, or claims coverage of changes that predate the current project-context rebuild.",
      inputSchema: {
        type: "object",
        properties: {
          maxEntries: {
            type: "integer",
            minimum: 1,
            maximum: WORKSPACE_CHANGES_LIMITS.maxEntries,
            default: WORKSPACE_CHANGES_LIMITS.defaultEntries,
          },
        },
        additionalProperties: false,
      },
    },

    async execute(input) {
      const maxEntries = parseInput(input);
      const current = snapshot();
      const modified = current?.workingSet.files.modified ?? [];
      const entries = modified.slice(-maxEntries).map((entry) => ({
        path: entry.path,
        status: "core_observed_modified" as const,
        freshness: entry.source.freshness,
        observedAt: entry.source.observedAt,
      }));
      const output = JSON.stringify({
        status: current ? "ready" : "unavailable",
        scope: "current_task_core_observed",
        includesPreexistingWorkspaceChanges: false,
        entries,
        changedEntries: entries.length,
        truncated: modified.length > entries.length,
        limits: {
          maxEntries,
          maxOutputBytes: WORKSPACE_CHANGES_LIMITS.maxOutputBytes,
        },
      });
      if (Buffer.byteLength(output, "utf8") > WORKSPACE_CHANGES_LIMITS.maxOutputBytes) {
        throw new ToolExecutionError(
          "FILE_TOO_LARGE",
          "Workspace change metadata exceeds the output budget.",
        );
      }
      return { output };
    },
  };
}

export const inspectWorkspaceChangesTool = createInspectWorkspaceChangesTool(
  () => undefined,
);

function parseInput(input: unknown): number {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new ToolExecutionError(
      "INVALID_INPUT",
      "inspect_workspace_changes input must be an object.",
    );
  }
  const record = input as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== "maxEntries")) {
    throw new ToolExecutionError(
      "INVALID_INPUT",
      "inspect_workspace_changes input contains an unknown field.",
    );
  }
  const value = record.maxEntries ?? WORKSPACE_CHANGES_LIMITS.defaultEntries;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > WORKSPACE_CHANGES_LIMITS.maxEntries
  ) {
    throw new ToolExecutionError(
      "INVALID_INPUT",
      `maxEntries must be between 1 and ${WORKSPACE_CHANGES_LIMITS.maxEntries}.`,
    );
  }
  return value;
}
