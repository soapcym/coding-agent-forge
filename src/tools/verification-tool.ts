import type { RunVerificationRequest } from "../verification/contracts.js";
import { VERIFICATION_LIMITS } from "../verification/contracts.js";
import { VerificationCoordinator } from "../verification/coordinator.js";
import { parseRunVerificationRequest } from "../verification/request.js";
import type { Tool } from "./tool.js";
import { ToolExecutionError } from "./tool-error.js";

export { parseRunVerificationRequest } from "../verification/request.js";

export function createRunVerificationTool(
  coordinator: VerificationCoordinator,
): Tool {
  return {
    readOnly: false,
    workspaceEffect: "verification",
    executionMode: "serial",
    permission: {
      mode: "ask",
      reason: "verification_executes_project_code",
      summarize(input) {
        const request = parseRunVerificationRequest(input);
        const plan = coordinator.plan;
        const gate = plan?.candidates.find(
          (candidate) =>
            candidate.gateId === request.gateId &&
            plan.planId === request.planId &&
            plan.planDigest === request.planDigest &&
            plan.freshness.workspaceRevision === request.workspaceRevision,
        );
        const risk = gate
          ? ` Risk=${gate.risk.level}; cost=${gate.risk.cost}.`
          : " The binding is not the current Core plan.";
        return `Run selected ${request.gateId} verification gate for plan ${request.planId}.${risk} Network is denied and ambient secrets are not inherited.`;
      },
    },
    definition: {
      name: "run_verification",
      description:
        "Run one exact Core-selected verification gate. The caller supplies only the current plan/gate binding; Core owns executable, argv, cwd, timeout, output limits, no-network isolation, minimal environment, freshness checks, and result summarization. Arbitrary shell, command, path, environment, and network input is not accepted.",
      inputSchema: {
        type: "object",
        properties: {
          planId: { type: "string", minLength: 1, maxLength: 128 },
          planDigest: {
            type: "string",
            pattern: "^[a-f0-9]{64}$",
          },
          gateId: { type: "string", enum: ["focused", "full"] },
          workspaceRevision: { type: "integer", minimum: 0 },
        },
        required: ["planId", "planDigest", "gateId", "workspaceRevision"],
        additionalProperties: false,
      },
    },
    async execute(input, context) {
      const result = await coordinator.runSelectedGate(
        parseRunVerificationRequest(input),
        context.signal,
      );
      const output = JSON.stringify(result);
      if (Buffer.byteLength(output, "utf8") > VERIFICATION_LIMITS.maxResultBytes) {
        throw new ToolExecutionError(
          "TOOL_EXECUTION_ERROR",
          "Verification result exceeded its strict summary limit.",
        );
      }
      return { output };
    },
  };
}
