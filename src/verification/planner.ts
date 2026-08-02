import { createHash } from "node:crypto";
import { extname, resolve } from "node:path";

import {
  VERIFICATION_LIMITS,
  VERIFICATION_SCHEMA_VERSION,
  type VerificationChangeCategory,
  type VerificationGateCandidate,
  type VerificationPlan,
  type VerificationTaskCategory,
} from "./contracts.js";

export interface CreateVerificationPlanInput {
  cwd: string;
  workspaceRevision: number;
  changedPaths: readonly string[];
  unknownMutation: boolean;
  changesTruncated: boolean;
  changeSetDigest: string;
  freshnessAvailable: boolean;
  idFactory: () => string;
  nowFactory: () => Date;
}

const FOCUSED_TESTS: ReadonlyArray<{
  prefix: string;
  tests: readonly string[];
}> = [
  { prefix: "src/agent/", tests: ["tests/agent-loop.test.ts"] },
  {
    prefix: "src/approval/",
    tests: ["tests/approval.test.ts", "tests/approval-core-v2.test.ts"],
  },
  {
    prefix: "src/cli/",
    tests: ["tests/cli.test.ts", "tests/event-renderer.test.ts"],
  },
  { prefix: "src/context/", tests: ["tests/repo-map.test.ts"] },
  {
    prefix: "src/context-resume/",
    tests: ["tests/context-resume-core.test.ts"],
  },
  {
    prefix: "src/core/",
    tests: ["tests/agent-loop.test.ts", "tests/agent-session.test.ts"],
  },
  {
    prefix: "src/electron/",
    tests: ["tests/electron-foundation.test.ts"],
  },
  {
    prefix: "src/evaluation/",
    tests: ["tests/evaluation-harness.test.ts", "tests/tui-release-gate.test.ts"],
  },
  {
    prefix: "src/evaluation/live-evaluation-policy.ts",
    tests: ["tests/live-evaluation-policy.test.ts"],
  },
  {
    prefix: "src/export/",
    tests: ["tests/export-contract.test.ts", "tests/local-export-host.test.ts"],
  },
  {
    prefix: "src/gui-",
    tests: ["tests/gui-core-host.test.ts", "tests/gui-g2.test.ts"],
  },
  {
    prefix: "src/models/",
    tests: ["tests/anthropic-compatible-model.test.ts", "tests/deepseek-responses-model.test.ts"],
  },
  {
    prefix: "src/persistence/",
    tests: ["tests/session-checkpoint.test.ts", "tests/file-session-checkpoint-store.test.ts"],
  },
  { prefix: "src/runtime/", tests: ["tests/shell-runtime.test.ts"] },
  {
    prefix: "src/session/",
    tests: ["tests/agent-session.test.ts", "tests/event-renderer.test.ts"],
  },
  {
    prefix: "src/thread/",
    tests: ["tests/persistent-thread.test.ts", "tests/gui-persistent-thread-wiring.test.ts"],
  },
  {
    prefix: "src/tools/",
    tests: ["tests/coding-toolchain.test.ts", "tests/controlled-edit-tools.test.ts"],
  },
  {
    prefix: "src/tools/verification-tool.ts",
    tests: ["tests/verification-core.test.ts", "tests/verification-closure.test.ts"],
  },
  {
    prefix: "gui-prototype/",
    tests: ["tests/gui-dom-renderer.test.ts", "tests/gui-g2.test.ts"],
  },
  {
    prefix: "src/verification/",
    tests: ["tests/verification-core.test.ts", "tests/verification-closure.test.ts"],
  },
];

export function createVerificationPlan(
  input: CreateVerificationPlanInput,
): VerificationPlan {
  assertPlanInput(input);
  const cwd = resolve(input.cwd);
  const paths = [...new Set(input.changedPaths)].sort();
  const categories = [...new Set(paths.map(classifyPath))].sort();
  const taskCategory = classifyTask(categories);
  const focusedTests = selectFocusedTests(paths);
  const noChanges = paths.length === 0 && !input.unknownMutation;
  const unreliable =
    input.unknownMutation ||
    input.changesTruncated ||
    categories.includes("unknown") ||
    categories.includes("generated") ||
    !input.freshnessAvailable;

  const focusedAvailable =
    focusedTests.length > 0 &&
    !unreliable &&
    !noChanges;
  const fullAvailable = !unreliable && !noChanges;
  const focusedSelected = focusedAvailable;
  const fullSelected = fullAvailable;

  const candidates: VerificationGateCandidate[] = [
    {
      gateId: "focused",
      kind: "focused",
      available: focusedAvailable,
      selected: focusedSelected,
      required: focusedSelected,
      reasonCodes: focusedAvailable
        ? ["mapped_changed_files_to_focused_tests"]
        : ["no_reliable_focused_mapping"],
      risk: {
        level: "moderate",
        cost: "bounded",
        approval: {
          required: true,
          reason: "executes_project_code",
        },
      },
      commands: focusedAvailable
        ? [
            typecheckCommand(cwd, 60_000),
            testCommand(cwd, focusedTests, 120_000),
          ]
        : [],
    },
    {
      gateId: "full",
      kind: "full",
      available: fullAvailable,
      selected: fullSelected,
      required: fullSelected,
      reasonCodes: fullAvailable
        ? ["project_standard_full_gate"]
        : ["full_gate_not_reliable_for_change_scope"],
      risk: {
        level: "high",
        cost: "expensive",
        approval: {
          required: true,
          reason: "executes_project_code",
        },
      },
      commands: fullAvailable
        ? [
            typecheckCommand(cwd, 60_000),
            testCommand(cwd, [], 180_000),
            demoCommand(cwd, 60_000),
          ]
        : [],
    },
  ];

  const selection = noChanges
    ? {
        status: "not_required" as const,
        reasonCodes: ["no_workspace_change"],
      }
    : unreliable
      ? {
          status:
            input.unknownMutation ||
            input.changesTruncated ||
            !input.freshnessAvailable
              ? "needs_user_decision" as const
              : "no_reliable_gate" as const,
          reasonCodes: unreliableReasonCodes(input, categories),
        }
      : {
          status: "ready" as const,
          reasonCodes: focusedSelected
            ? ["focused_then_full"]
            : ["full_gate_only"],
        };

  const withoutDigest = {
    schemaVersion: VERIFICATION_SCHEMA_VERSION,
    planId: input.idFactory(),
    createdAt: input.nowFactory().toISOString(),
    taskCategory,
    changeScope: {
      workspaceRevision: input.workspaceRevision,
      fileCount: paths.length,
      paths,
      categories,
      unknownMutation: input.unknownMutation,
      truncated: input.changesTruncated,
    },
    candidates,
    selection,
    freshness: {
      workspaceRevision: input.workspaceRevision,
      changeSetDigest: input.changeSetDigest,
      capturedAt: input.nowFactory().toISOString(),
    },
  };
  return {
    ...withoutDigest,
    planDigest: verificationPlanDigest(withoutDigest),
  };
}

export function verificationPlanDigest(
  plan: Omit<VerificationPlan, "planDigest"> | VerificationPlan,
): string {
  const { planDigest: _planDigest, ...payload } = plan as VerificationPlan;
  return createHash("sha256")
    .update(JSON.stringify(payload))
    .digest("hex");
}

function typecheckCommand(cwd: string, timeoutMs: number) {
  return command(
    cwd,
    [resolve(cwd, "node_modules/typescript/bin/tsc"), "--noEmit"],
    timeoutMs,
  );
}

function testCommand(
  cwd: string,
  tests: readonly string[],
  timeoutMs: number,
) {
  return command(
    cwd,
    [resolve(cwd, "node_modules/vitest/vitest.mjs"), "run", ...tests],
    timeoutMs,
  );
}

function demoCommand(cwd: string, timeoutMs: number) {
  return command(
    cwd,
    [resolve(cwd, "node_modules/tsx/dist/cli.mjs"), "src/demo.ts"],
    timeoutMs,
  );
}

function command(
  cwd: string,
  argv: string[],
  timeoutMs: number,
) {
  return {
    executable: process.execPath,
    argv,
    cwd,
    timeoutMs,
    maxOutputBytes: 64 * 1_024,
    networkAccess: "denied" as const,
    environment: "minimal_no_secrets" as const,
  };
}

function classifyPath(path: string): VerificationChangeCategory {
  const lower = path.toLowerCase();
  if (lower.startsWith("gui-prototype/assets/")) return "generated";
  if (lower.startsWith("tests/")) return "test";
  if (lower.startsWith("src/") || lower.startsWith("gui-prototype/")) {
    return "source";
  }
  if (
    lower === "package.json" ||
    lower === "package-lock.json" ||
    lower.startsWith("tsconfig") ||
    lower === "init.sh" ||
    lower.startsWith("scripts/") ||
    [".json", ".jsonc", ".yaml", ".yml", ".toml"].includes(extname(lower))
  ) {
    return "configuration";
  }
  if (
    [".md", ".txt"].includes(extname(lower)) ||
    lower === "feature_list.json"
  ) {
    return "documentation";
  }
  return "unknown";
}

function classifyTask(
  categories: readonly VerificationChangeCategory[],
): VerificationTaskCategory {
  const relevant = categories.filter(
    (category) => category !== "generated",
  );
  if (relevant.length === 0) return "unknown";
  if (new Set(relevant).size > 1) return "mixed_change";
  switch (relevant[0]) {
    case "source":
      return "source_change";
    case "test":
      return "test_change";
    case "configuration":
      return "configuration_change";
    case "documentation":
      return "documentation_change";
    default:
      return "unknown";
  }
}

function selectFocusedTests(paths: readonly string[]): string[] {
  const selected = new Set<string>();
  for (const path of paths) {
    if (path.startsWith("tests/") && path.endsWith(".test.ts")) {
      selected.add(path);
    }
    for (const mapping of FOCUSED_TESTS) {
      if (path.startsWith(mapping.prefix)) {
        for (const test of mapping.tests) selected.add(test);
      }
    }
  }
  return [...selected].sort();
}

function unreliableReasonCodes(
  input: CreateVerificationPlanInput,
  categories: readonly VerificationChangeCategory[],
): string[] {
  const reasons: string[] = [];
  if (input.unknownMutation) reasons.push("unknown_workspace_mutation");
  if (input.changesTruncated) reasons.push("change_scope_truncated");
  if (!input.freshnessAvailable) reasons.push("freshness_capture_unavailable");
  if (categories.includes("generated")) reasons.push("generated_output_requires_separate_build_decision");
  if (categories.includes("unknown")) reasons.push("unsupported_change_category");
  return reasons.length > 0 ? reasons : ["no_reliable_gate"];
}

function assertPlanInput(input: CreateVerificationPlanInput): void {
  if (
    !Number.isSafeInteger(input.workspaceRevision) ||
    input.workspaceRevision < 0 ||
    input.changedPaths.length > VERIFICATION_LIMITS.maxChangedFiles ||
    !/^[a-f0-9]{64}$/u.test(input.changeSetDigest)
  ) {
    throw new Error("Verification plan input is invalid.");
  }
  for (const path of input.changedPaths) {
    if (
      typeof path !== "string" ||
      path.length === 0 ||
      path.startsWith("/") ||
      path === ".." ||
      path.startsWith("../") ||
      path.includes("\0")
    ) {
      throw new Error("Verification change path is invalid.");
    }
  }
}
