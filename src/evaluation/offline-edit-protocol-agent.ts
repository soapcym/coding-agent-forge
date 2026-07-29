import { createHash } from "node:crypto";

import type { ModelResponse, ToolCall } from "../core/types.js";
import { FakeModel } from "../models/fake-model.js";
import { applyPatchTool } from "../tools/apply-patch-tool.js";
import {
  searchReplaceTool,
  writeFileTool,
} from "../tools/controlled-edit-tools.js";
import { readOnlyFilesystemTools } from "../tools/filesystem-tools.js";
import type { Tool } from "../tools/tool.js";
import { AgentLoopEvaluationAdapter } from "./agent-loop-adapter.js";
import { EDIT_PROTOCOL_SYSTEM_PROMPT } from "./edit-protocol-matrix.js";
import type {
  EditProtocolProfile,
  EditProtocolProfileId,
} from "./edit-protocol-types.js";

const FIXED_USAGE = { inputTokens: 100, outputTokens: 40 } as const;
const PROFILE_TO_TOOL: Record<EditProtocolProfileId, Tool> = {
  "patch-only": applyPatchTool,
  "search-replace-only": searchReplaceTool,
  "write-file-only": writeFileTool,
};

interface EditRecipe {
  path: string;
  original: string | null;
  target: string;
  search?: string;
  replacement?: string;
  patch?: string;
}

const RECIPES: Record<string, EditRecipe> = {
  "update-greeting": {
    path: "config/app.json",
    original: '{\n  "greeting": "Hello, world!",\n  "port": 3000\n}\n',
    target: '{\n  "greeting": "Hello, agent!",\n  "port": 3000\n}\n',
    search: '"greeting": "Hello, world!"',
    replacement: '"greeting": "Hello, agent!"',
    patch: [
      "--- a/config/app.json",
      "+++ b/config/app.json",
      "@@ -2,1 +2,1 @@",
      '-  "greeting": "Hello, world!",',
      '+  "greeting": "Hello, agent!",',
      "",
    ].join("\n"),
  },
  "repair-feature-flag": {
    path: "config/features.json",
    original: '{\n  "checkout": false,\n  "search": true\n}\n',
    target: '{\n  "checkout": true,\n  "search": true\n}\n',
    search: '"checkout": false',
    replacement: '"checkout": true',
    patch: [
      "--- a/config/features.json",
      "+++ b/config/features.json",
      "@@ -2,1 +2,1 @@",
      '-  "checkout": false,',
      '+  "checkout": true,',
      "",
    ].join("\n"),
  },
  "add-health-document": {
    path: "docs/health.md",
    original: null,
    target: "# Operational Health\n\nStatus: healthy\n",
  },
  "remove-legacy-marker": {
    path: "LEGACY_MODE",
    original: "enabled\n",
    target: "disabled\n",
    search: "enabled",
    replacement: "disabled",
    patch: [
      "--- a/LEGACY_MODE",
      "+++ b/LEGACY_MODE",
      "@@ -1,1 +1,1 @@",
      "-enabled",
      "+disabled",
      "",
    ].join("\n"),
  },
  "fix-retry-budget": {
    path: "config/worker.json",
    original: '{\n  "queue": "default",\n  "retries": 5\n}\n',
    target: '{\n  "queue": "default",\n  "retries": 3\n}\n',
    search: '"retries": 5',
    replacement: '"retries": 3',
    patch: [
      "--- a/config/worker.json",
      "+++ b/config/worker.json",
      "@@ -3,1 +3,1 @@",
      '-  "retries": 5',
      '+  "retries": 3',
      "",
    ].join("\n"),
  },
  "document-command": {
    path: "README.md",
    original:
      "# Example Service\n\nThis fixture intentionally omits its offline verification command.\n",
    target:
      "# Example Service\n\nThis fixture intentionally omits its offline verification command.\n\nRun `npm test` for offline verification.\n",
    search:
      "This fixture intentionally omits its offline verification command.",
    replacement:
      "This fixture intentionally omits its offline verification command.\n\nRun `npm test` for offline verification.",
    patch: [
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -3,1 +3,3 @@",
      " This fixture intentionally omits its offline verification command.",
      "+",
      "+Run `npm test` for offline verification.",
      "",
    ].join("\n"),
  },
};

export function createOfflineEditProtocolAgent(input: {
  profile: EditProtocolProfile;
  taskId: string;
  repetition: number;
  runId: string;
  seed: string;
}): AgentLoopEvaluationAdapter {
  const editTool = PROFILE_TO_TOOL[input.profile.id];
  const responses = buildDeterministicResponses(
    input.profile.id,
    input.taskId,
    input.repetition,
    input.seed,
  );
  return new AgentLoopEvaluationAdapter(
    "offline-fake-edit-protocol-agent",
    {
      modelFactory: () => new FakeModel(responses),
      tools: [...readOnlyFilesystemTools, editTool],
      systemPrompt: EDIT_PROTOCOL_SYSTEM_PROMPT,
      runIdFactory: () => input.runId,
      approvalCallback: async (request) => ({
        requestId: request.requestId,
        callDigest: request.callDigest,
        decision: "approved",
      }),
    },
  );
}

export function buildDeterministicResponses(
  profile: EditProtocolProfileId,
  taskId: string,
  repetition: number,
  seed = "action-8-offline-v1",
): ModelResponse[] {
  const recipe = RECIPES[taskId];
  if (!recipe) {
    throw new Error(`No deterministic edit recipe for task "${taskId}".`);
  }
  if (!Number.isInteger(repetition) || repetition < 1) {
    throw new Error("repetition must be a positive integer.");
  }
  const responses: ModelResponse[] = [];
  if (shouldInjectRecovery(seed, repetition)) {
    responses.push(response("Testing a recoverable edit failure.", [
      failureCall(profile, recipe, taskId, repetition, seed),
    ]));
  }
  responses.push(response("Applying the requested edit.", [
    successCall(profile, recipe, taskId, repetition, seed),
  ]));
  responses.push(response("Fixture updated.", []));
  return responses;
}

function response(content: string, toolCalls: ToolCall[]): ModelResponse {
  return {
    content,
    toolCalls,
    usage: { ...FIXED_USAGE },
  };
}

function failureCall(
  profile: EditProtocolProfileId,
  recipe: EditRecipe,
  taskId: string,
  repetition: number,
  seed: string,
): ToolCall {
  const id = `${taskId}-${profile}-${repetition}-${seedTag(seed)}-recoverable-failure`;
  if (profile === "patch-only") {
    return {
      id,
      name: "apply_patch",
      input: {
        patch: [
          `--- a/${recipe.path}`,
          `+++ b/${recipe.path}`,
          "@@ -1,1 +1,1 @@",
          "-content-that-is-not-present",
          "+replacement-that-must-not-commit",
          "",
        ].join("\n"),
      },
    };
  }
  if (profile === "search-replace-only") {
    return {
      id,
      name: "search_replace",
      input: {
        path: recipe.path,
        search: "content-that-is-not-present",
        replace: "replacement-that-must-not-commit",
      },
    };
  }
  return {
    id,
    name: "write_file",
    input: {
      path: recipe.path,
      content: recipe.target,
      mode: recipe.original === null ? "overwrite" : "create",
    },
  };
}

function successCall(
  profile: EditProtocolProfileId,
  recipe: EditRecipe,
  taskId: string,
  repetition: number,
  seed: string,
): ToolCall {
  const id = `${taskId}-${profile}-${repetition}-${seedTag(seed)}-edit`;
  if (profile === "patch-only") {
    if (!recipe.patch) {
      throw new Error(`Task "${taskId}" is not applicable to patch-only.`);
    }
    return {
      id,
      name: "apply_patch",
      input: { patch: recipe.patch },
    };
  }
  if (profile === "search-replace-only") {
    if (recipe.search === undefined || recipe.replacement === undefined) {
      throw new Error(
        `Task "${taskId}" is not applicable to search-replace-only.`,
      );
    }
    return {
      id,
      name: "search_replace",
      input: {
        path: recipe.path,
        search: recipe.search,
        replace: recipe.replacement,
      },
    };
  }
  return {
    id,
    name: "write_file",
    input: {
      path: recipe.path,
      content: recipe.target,
      mode: recipe.original === null ? "create" : "overwrite",
    },
  };
}

function shouldInjectRecovery(seed: string, repetition: number): boolean {
  const firstByte = createHash("sha256").update(seed).digest()[0] ?? 0;
  return (firstByte + repetition) % 2 === 0;
}

function seedTag(seed: string): string {
  return createHash("sha256").update(seed).digest("hex").slice(0, 8);
}
