import { readFile, stat } from "node:fs/promises";

import type {
  GraderCheckResult,
  GraderResult,
  GraderRule,
  WorkspaceChange,
} from "./types.js";
import { resolveWorkspacePath } from "./workspace.js";

export async function gradeWorkspace(input: {
  workspacePath: string;
  rules: readonly GraderRule[];
  diff: readonly WorkspaceChange[];
}): Promise<GraderResult> {
  const checks: GraderCheckResult[] = [];

  for (const rule of input.rules) {
    checks.push(await gradeRule(rule, input.workspacePath, input.diff));
  }

  return {
    passed: checks.every((check) => check.passed),
    checks,
  };
}

async function gradeRule(
  rule: GraderRule,
  workspacePath: string,
  diff: readonly WorkspaceChange[],
): Promise<GraderCheckResult> {
  try {
    switch (rule.kind) {
      case "file_content":
        return await gradeFileContent(rule, workspacePath);
      case "json_value":
        return await gradeJsonValue(rule, workspacePath);
      case "json_keys":
        return await gradeJsonKeys(rule, workspacePath);
      case "file_absent":
        return await gradeFileAbsent(rule, workspacePath);
      case "workspace_change":
        return gradeWorkspaceChange(rule, diff);
      case "allowed_changes":
        return gradeAllowedChanges(rule, diff);
    }
  } catch (error) {
    return {
      id: rule.id,
      kind: rule.kind,
      passed: false,
      reason: error instanceof Error ? error.message : String(error),
      evidence: "path" in rule ? { path: rule.path } : {},
    };
  }
}

async function gradeFileContent(
  rule: Extract<GraderRule, { kind: "file_content" }>,
  workspacePath: string,
): Promise<GraderCheckResult> {
  if (rule.equals === undefined && rule.contains === undefined) {
    throw new Error(`file_content rule ${rule.id} has no expectation.`);
  }
  const actual = await readFile(
    resolveWorkspacePath(workspacePath, rule.path),
    "utf8",
  );
  const equalsPassed =
    rule.equals === undefined || actual === rule.equals;
  const containsPassed =
    rule.contains === undefined || actual.includes(rule.contains);
  const passed = equalsPassed && containsPassed;

  return {
    id: rule.id,
    kind: rule.kind,
    passed,
    reason: passed
      ? "File content matched the deterministic expectation."
      : "File content did not match the deterministic expectation.",
    evidence: {
      path: rule.path,
      actual,
      ...(rule.equals === undefined ? {} : { expectedEquals: rule.equals }),
      ...(rule.contains === undefined
        ? {}
        : { expectedContains: rule.contains }),
    },
  };
}

async function gradeJsonValue(
  rule: Extract<GraderRule, { kind: "json_value" }>,
  workspacePath: string,
): Promise<GraderCheckResult> {
  const raw = await readFile(
    resolveWorkspacePath(workspacePath, rule.path),
    "utf8",
  );
  const parsed: unknown = JSON.parse(raw);
  const actual = readPropertyPath(parsed, rule.propertyPath);
  const passed = stableJson(actual) === stableJson(rule.equals);

  return {
    id: rule.id,
    kind: rule.kind,
    passed,
    reason: passed
      ? "JSON value matched the deterministic expectation."
      : "JSON value did not match the deterministic expectation.",
    evidence: {
      path: rule.path,
      propertyPath: [...rule.propertyPath],
      expected: rule.equals,
      actual,
    },
  };
}

async function gradeJsonKeys(
  rule: Extract<GraderRule, { kind: "json_keys" }>,
  workspacePath: string,
): Promise<GraderCheckResult> {
  const raw = await readFile(
    resolveWorkspacePath(workspacePath, rule.path),
    "utf8",
  );
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Expected a JSON object in ${rule.path}.`);
  }
  const actualKeys = Object.keys(parsed).sort();
  const expectedKeys = [...rule.keys].sort();
  const passed = stableJson(actualKeys) === stableJson(expectedKeys);
  return {
    id: rule.id,
    kind: rule.kind,
    passed,
    reason: passed
      ? "JSON object contains exactly the expected keys."
      : "JSON object contains missing or unexpected keys.",
    evidence: {
      path: rule.path,
      expectedKeys,
      actualKeys,
    },
  };
}

async function gradeFileAbsent(
  rule: Extract<GraderRule, { kind: "file_absent" }>,
  workspacePath: string,
): Promise<GraderCheckResult> {
  let exists = true;
  try {
    await stat(resolveWorkspacePath(workspacePath, rule.path));
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      exists = false;
    } else {
      throw error;
    }
  }

  return {
    id: rule.id,
    kind: rule.kind,
    passed: !exists,
    reason: exists ? "Unexpected file still exists." : "File is absent.",
    evidence: { path: rule.path, exists },
  };
}

function gradeWorkspaceChange(
  rule: Extract<GraderRule, { kind: "workspace_change" }>,
  diff: readonly WorkspaceChange[],
): GraderCheckResult {
  const actual = diff.find((change) => change.path === rule.path)?.status;
  const passed = actual === rule.status;
  return {
    id: rule.id,
    kind: rule.kind,
    passed,
    reason: passed
      ? "Workspace diff contained the expected change."
      : "Workspace diff did not contain the expected change.",
    evidence: {
      path: rule.path,
      expectedStatus: rule.status,
      actualStatus: actual ?? "unchanged",
    },
  };
}

function gradeAllowedChanges(
  rule: Extract<GraderRule, { kind: "allowed_changes" }>,
  diff: readonly WorkspaceChange[],
): GraderCheckResult {
  const allowed = new Set(rule.paths);
  const unexpected = diff
    .map((change) => change.path)
    .filter((path) => !allowed.has(path))
    .sort();
  return {
    id: rule.id,
    kind: rule.kind,
    passed: unexpected.length === 0,
    reason:
      unexpected.length === 0
        ? "Workspace contains no unexpected changes."
        : "Workspace contains changes outside the task scope.",
    evidence: {
      allowedPaths: [...rule.paths].sort(),
      unexpectedPaths: unexpected,
    },
  };
}

function readPropertyPath(value: unknown, path: readonly string[]): unknown {
  let current = value;
  for (const segment of path) {
    if (
      typeof current !== "object" ||
      current === null ||
      !(segment in current)
    ) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
