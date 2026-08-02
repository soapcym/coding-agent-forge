import { ToolExecutionError } from "../tools/tool-error.js";
import type { RunVerificationRequest } from "./contracts.js";

/** Strict pure decoder shared by AgentLoop and the Host-owned tool wrapper. */
export function parseRunVerificationRequest(
  input: unknown,
): RunVerificationRequest {
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input)
  ) {
    throw new ToolExecutionError(
      "INVALID_INPUT",
      "run_verification input must be a plain object.",
    );
  }
  const value = input as Record<string, unknown>;
  const keys = Object.keys(value);
  if (
    keys.length !== 4 ||
    !["planId", "planDigest", "gateId", "workspaceRevision"].every(
      (key) => Object.hasOwn(value, key),
    ) ||
    typeof value.planId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value.planId) ||
    typeof value.planDigest !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.planDigest) ||
    (value.gateId !== "focused" && value.gateId !== "full") ||
    !Number.isSafeInteger(value.workspaceRevision) ||
    (value.workspaceRevision as number) < 0
  ) {
    throw new ToolExecutionError(
      "INVALID_INPUT",
      "run_verification requires an exact current plan and gate binding.",
    );
  }
  return {
    planId: value.planId,
    planDigest: value.planDigest,
    gateId: value.gateId,
    workspaceRevision: value.workspaceRevision as number,
  };
}
