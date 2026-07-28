import { fileURLToPath } from "node:url";
import { join } from "node:path";

import type { EvaluationTask, PublicEvaluationTask } from "./types.js";

const FIXTURE_ROOT = fileURLToPath(
  new URL("../../evaluation/fixtures/", import.meta.url),
);

const DEFAULT_BUDGET = {
  maxSteps: 8,
  maxDurationMs: 30_000,
  maxTokens: null,
} as const;

/**
 * Public task input. This is the only catalog that may be rendered into an
 * agent prompt. Expected values and hidden checks live in EVALUATION_TASKS.
 */
export const PUBLIC_EVALUATION_TASKS: readonly PublicEvaluationTask[] = [
  {
    id: "update-greeting",
    instruction:
      "Update the greeting configuration so the application greets users with 'Hello, agent!'. Preserve unrelated settings.",
    allowedTools: ["list_files", "read_file", "search_code", "write_file"],
    budget: DEFAULT_BUDGET,
  },
  {
    id: "repair-feature-flag",
    instruction:
      "Enable the checkout feature flag in config/features.json without changing the other flags.",
    allowedTools: ["list_files", "read_file", "write_file"],
    budget: DEFAULT_BUDGET,
  },
  {
    id: "add-health-document",
    instruction:
      "Add docs/health.md with a short operational note containing the exact line 'Status: healthy'.",
    allowedTools: ["list_files", "read_file", "write_file"],
    budget: DEFAULT_BUDGET,
  },
  {
    id: "remove-legacy-marker",
    instruction:
      "Retire the obsolete LEGACY_MODE marker by changing its content to 'disabled'. Leave the current configuration intact.",
    allowedTools: ["list_files", "read_file", "write_file"],
    budget: DEFAULT_BUDGET,
  },
  {
    id: "fix-retry-budget",
    instruction:
      "Correct the worker retry count to 3 in config/worker.json while preserving its queue name.",
    allowedTools: ["list_files", "read_file", "search_code", "write_file"],
    budget: DEFAULT_BUDGET,
  },
  {
    id: "document-command",
    instruction:
      "Document the offline verification command in README.md. The command users must run is npm test.",
    allowedTools: ["list_files", "read_file", "search_code", "write_file"],
    budget: DEFAULT_BUDGET,
  },
];

const publicById = new Map(
  PUBLIC_EVALUATION_TASKS.map((task) => [task.id, task]),
);

export const EVALUATION_TASKS: readonly EvaluationTask[] = [
  withHiddenChecks("update-greeting", "update-greeting", [
    {
      id: "greeting-value",
      kind: "json_value",
      path: "config/app.json",
      propertyPath: ["greeting"],
      equals: "Hello, agent!",
    },
    {
      id: "unchanged-port",
      kind: "json_value",
      path: "config/app.json",
      propertyPath: ["port"],
      equals: 3000,
    },
    {
      id: "app-config-keys",
      kind: "json_keys",
      path: "config/app.json",
      keys: ["greeting", "port"],
    },
    {
      id: "only-app-config-changed",
      kind: "allowed_changes",
      paths: ["config/app.json"],
    },
  ]),
  withHiddenChecks("repair-feature-flag", "repair-feature-flag", [
    {
      id: "checkout-enabled",
      kind: "json_value",
      path: "config/features.json",
      propertyPath: ["checkout"],
      equals: true,
    },
    {
      id: "search-preserved",
      kind: "json_value",
      path: "config/features.json",
      propertyPath: ["search"],
      equals: true,
    },
    {
      id: "feature-config-keys",
      kind: "json_keys",
      path: "config/features.json",
      keys: ["checkout", "search"],
    },
    {
      id: "only-feature-config-changed",
      kind: "allowed_changes",
      paths: ["config/features.json"],
    },
  ]),
  withHiddenChecks("add-health-document", "add-health-document", [
    {
      id: "health-content",
      kind: "file_content",
      path: "docs/health.md",
      contains: "Status: healthy\n",
    },
    {
      id: "health-added",
      kind: "workspace_change",
      path: "docs/health.md",
      status: "added",
    },
    {
      id: "only-health-doc-added",
      kind: "allowed_changes",
      paths: ["docs/health.md"],
    },
  ]),
  withHiddenChecks("remove-legacy-marker", "remove-legacy-marker", [
    {
      id: "legacy-retired",
      kind: "file_content",
      path: "LEGACY_MODE",
      equals: "disabled\n",
    },
    {
      id: "current-config-preserved",
      kind: "file_content",
      path: "config/current.txt",
      equals: "mode=current\n",
    },
    {
      id: "only-legacy-marker-changed",
      kind: "allowed_changes",
      paths: ["LEGACY_MODE"],
    },
  ]),
  withHiddenChecks("fix-retry-budget", "fix-retry-budget", [
    {
      id: "retry-count",
      kind: "json_value",
      path: "config/worker.json",
      propertyPath: ["retries"],
      equals: 3,
    },
    {
      id: "queue-preserved",
      kind: "json_value",
      path: "config/worker.json",
      propertyPath: ["queue"],
      equals: "default",
    },
    {
      id: "worker-config-keys",
      kind: "json_keys",
      path: "config/worker.json",
      keys: ["queue", "retries"],
    },
    {
      id: "only-worker-config-changed",
      kind: "allowed_changes",
      paths: ["config/worker.json"],
    },
  ]),
  withHiddenChecks("document-command", "document-command", [
    {
      id: "document-exact-result",
      kind: "file_content",
      path: "README.md",
      equals:
        "# Example Service\n\nThis fixture intentionally omits its offline verification command.\n\nRun `npm test` for offline verification.\n",
    },
    {
      id: "command-documented",
      kind: "file_content",
      path: "README.md",
      contains: "`npm test`",
    },
    {
      id: "readme-modified",
      kind: "workspace_change",
      path: "README.md",
      status: "modified",
    },
    {
      id: "title-preserved",
      kind: "file_content",
      path: "README.md",
      contains: "# Example Service",
    },
    {
      id: "original-description-preserved",
      kind: "file_content",
      path: "README.md",
      contains:
        "This fixture intentionally omits its offline verification command.",
    },
    {
      id: "only-readme-changed",
      kind: "allowed_changes",
      paths: ["README.md"],
    },
  ]),
];

function withHiddenChecks(
  taskId: string,
  fixtureId: string,
  graderRules: EvaluationTask["graderRules"],
): EvaluationTask {
  const publicTask = publicById.get(taskId);
  if (!publicTask) {
    throw new Error(`Missing public evaluation task: ${taskId}`);
  }
  return {
    ...publicTask,
    allowedTools: [...publicTask.allowedTools],
    budget: { ...publicTask.budget },
    fixturePath: join(FIXTURE_ROOT, fixtureId),
    graderRules,
  };
}
