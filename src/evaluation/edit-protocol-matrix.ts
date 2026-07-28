import { EVALUATION_TASKS } from "./tasks.js";
import {
  EDIT_PROTOCOL_EXPERIMENT_SCHEMA_VERSION,
  type EditProtocolApplicability,
  type EditProtocolExperimentManifest,
  type EditProtocolProfile,
  type EditProtocolProfileId,
} from "./edit-protocol-types.js";

export const EDIT_PROTOCOL_SYSTEM_PROMPT =
  "You are a coding agent. Use the available read-only tools and the single editing tool when needed. Preserve unrelated content, obey the task budget, and return a concise final answer.";

export const EDIT_PROTOCOL_READ_ONLY_TOOLS = [
  "list_files",
  "read_file",
  "search_code",
] as const;

export const EDIT_PROTOCOL_PROFILES: readonly EditProtocolProfile[] = [
  { id: "patch-only", editTool: "apply_patch" },
  { id: "search-replace-only", editTool: "search_replace" },
  { id: "write-file-only", editTool: "write_file" },
];

const COMMON_TASK_IDS = EVALUATION_TASKS.filter(
  (task) => task.id !== "add-health-document",
).map((task) => task.id);

export interface CreateEditProtocolManifestOptions {
  experimentId: string;
  repetitions?: number;
  seed?: string;
  sourceRevision?: string;
  sourceState?: "clean" | "dirty" | "unavailable";
}

export function createEditProtocolManifest(
  options: CreateEditProtocolManifestOptions,
): EditProtocolExperimentManifest {
  const repetitions = options.repetitions ?? 2;
  assertSafeExperimentId(options.experimentId);
  if (!Number.isInteger(repetitions) || repetitions < 1) {
    throw new Error("repetitions must be a positive integer.");
  }
  const cells = EVALUATION_TASKS.flatMap((task) =>
    EDIT_PROTOCOL_PROFILES.flatMap((profile) =>
      Array.from({ length: repetitions }, (_unused, index) => ({
        taskId: task.id,
        profile: profile.id,
        repetition: index + 1,
        applicability: applicabilityFor(task.id, profile.id),
      })),
    ),
  );
  return {
    schemaVersion: EDIT_PROTOCOL_EXPERIMENT_SCHEMA_VERSION,
    experimentId: options.experimentId,
    mode: "offline_fake_model",
    seed: options.seed ?? "action-8-offline-v1",
    repetitions,
    systemPrompt: EDIT_PROTOCOL_SYSTEM_PROMPT,
    readOnlyTools: [...EDIT_PROTOCOL_READ_ONLY_TOOLS],
    profiles: EDIT_PROTOCOL_PROFILES.map((profile) => ({ ...profile })),
    taskIds: EVALUATION_TASKS.map((task) => task.id),
    commonComparisonTaskIds: [...COMMON_TASK_IDS],
    budgetsByTask: Object.fromEntries(
      EVALUATION_TASKS.map((task) => [task.id, { ...task.budget }]),
    ),
    tasks: EVALUATION_TASKS.map((task) => ({
      id: task.id,
      instruction: task.instruction,
      budget: { ...task.budget },
    })),
    cells,
    fairness: {
      heldConstant: [
        "agent_loop_adapter",
        "fake_model_class",
        "system_prompt",
        "read_only_tools",
        "task_instruction",
        "fixture",
        "max_steps",
        "max_duration_ms",
        "max_tokens",
        "response_usage_script",
        "repetition_schedule",
      ],
      changedVariable: "edit_tool_profile",
      primaryComparison: "common_tasks_only",
      notApplicablePolicy: "record_and_exclude_from_denominators",
    },
    liveModel: {
      executed: false,
      authorizationRequired: true,
    },
    provenance: {
      implementationVersion: "action-8-edit-protocol-v1",
      source: {
        revision: options.sourceRevision ?? "unavailable",
        state: options.sourceState ?? "unavailable",
      },
      fingerprints: {
        systemPromptSha256: "",
        taskDefinitionsSha256: "",
        toolDefinitionsSha256: "",
        responseScriptsSha256: "",
        fixtureSha256ByTask: {},
        protocolSha256: "",
      },
      reproducibility: {
        deterministicFields: [
          "matrix",
          "applicability",
          "fake_model_responses",
          "token_usage",
          "workspace_diff_hashes",
          "grader_results",
          "aggregate_counts_except_duration",
        ],
        measuredFields: [
          "evaluation.startedAt",
          "evaluation.completedAt",
          "evaluation.budget.observed.durationMs",
          "aggregate.averageDurationMs",
        ],
      },
    },
  };
}

export function assertSafeExperimentId(experimentId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(experimentId)) {
    throw new Error(
      "experimentId must be a 1-128 character safe slug containing only letters, digits, dot, underscore, and hyphen.",
    );
  }
}

export function applicabilityFor(
  taskId: string,
  profile: EditProtocolProfileId,
): EditProtocolApplicability {
  if (taskId !== "add-health-document") {
    return {
      applicable: true,
      reason: "Task modifies one existing UTF-8 file and is supported by all profiles.",
      comparisonScope: "common",
    };
  }
  if (profile === "write-file-only") {
    return {
      applicable: true,
      reason: "write_file supports explicit no-clobber file creation.",
      comparisonScope: "profile_only",
    };
  }
  return {
    applicable: false,
    reason:
      "Task requires file creation, which this profile intentionally does not support.",
    comparisonScope: "not_applicable",
  };
}
