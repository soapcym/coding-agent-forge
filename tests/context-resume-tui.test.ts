import { describe, expect, it, vi } from "vitest";

import {
  ContextResumeTuiAdapter,
  runContextResumeTuiFlow,
} from "../src/cli/context-resume-tui.js";
import type { ContextResumeCoreResponse } from "../src/context-resume/context-resume-core.js";
import type { CliReadResult, CliTerminal } from "../src/cli/types.js";

const candidate = {
  projectId: "project-tui",
  sessionId: "session-tui",
  checkpointId: "checkpoint-tui",
  payloadDigest: "b".repeat(64),
  candidateId: "candidate-tui",
  sourceRunId: "run-source",
  createdAt: "2026-07-31T00:00:00.000Z",
  executionState: "blocked" as const,
  requiresNewRun: true as const,
  requiresUserConfirmation: true as const,
  requiresFreshInstruction: true as const,
  requiresFreshApproval: true as const,
  requiresWorkspaceRevalidation: true as const,
  requiresGrantRevalidation: true as const,
  replaysToolCalls: false as const,
};

describe("Context/Resume TUI projection", () => {
  it("requires candidate selection, a fresh instruction, and the exact RESUME token", async () => {
    const commands: Array<Record<string, unknown>> = [];
    const executor = vi.fn(
      async (raw: unknown): Promise<ContextResumeCoreResponse> => {
        const command = raw as Record<string, unknown>;
        commands.push(structuredClone(command));
        if (command.command === "list_recovery_candidates") {
          return {
            schemaVersion: 1,
            requestId: String(command.requestId),
            ok: true,
            data: {
              kind: "recovery_candidates",
              candidates: [candidate],
            },
          };
        }
        return {
          schemaVersion: 1,
          requestId: String(command.requestId),
          ok: true,
          data: {
            kind: "resume_completed",
            projectId: candidate.projectId,
            sessionId: candidate.sessionId,
            checkpointId: candidate.checkpointId,
            sourceRunId: candidate.sourceRunId,
            runId: "run-fresh",
            stopReason: "completed",
            replaysToolCalls: false,
            restoredProviderState: false,
            restoredApprovals: false,
            restoredWorkspaceGrant: false,
          },
        };
      },
    );
    const terminal = new FakeTerminal([
      { type: "line", value: "1" },
      {
        type: "line",
        value: "Re-read the current workspace.",
      },
      { type: "line", value: "RESUME" },
    ]);
    const result = await runContextResumeTuiFlow(
      new ContextResumeTuiAdapter(executor, {
        projectId: candidate.projectId,
        grantId: "grant-tui",
      }),
      terminal,
    );
    expect(result).toBe("resumed");
    expect(commands).toEqual([
      expect.objectContaining({
        command: "list_recovery_candidates",
        projectId: candidate.projectId,
        grantId: "grant-tui",
      }),
      expect.objectContaining({
        command: "resume_checkpoint",
        sessionId: candidate.sessionId,
        checkpointId: candidate.checkpointId,
        candidateId: candidate.candidateId,
        sourceRunId: candidate.sourceRunId,
        instruction: "Re-read the current workspace.",
        confirmed: true,
      }),
    ]);
    expect(JSON.stringify(commands)).not.toMatch(
      /(?:path|cwd|providerState|approvalToken|toolCall)/u,
    );
    expect(terminal.output.join("\n")).toContain(
      "no old tool call, approval, provider state, or workspace grant was restored",
    );
  });

  it("does not issue a resume command when the explicit token is absent", async () => {
    const executor = vi.fn(
      async (raw: unknown): Promise<ContextResumeCoreResponse> => {
        const command = raw as { requestId: string };
        return {
          schemaVersion: 1,
          requestId: command.requestId,
          ok: true,
          data: {
            kind: "recovery_candidates",
            candidates: [candidate],
          },
        };
      },
    );
    const terminal = new FakeTerminal([
      { type: "line", value: "1" },
      { type: "line", value: "Fresh instruction." },
      { type: "line", value: "yes" },
    ]);
    await expect(
      runContextResumeTuiFlow(
        new ContextResumeTuiAdapter(executor, {
          projectId: candidate.projectId,
          grantId: "grant-tui",
        }),
        terminal,
      ),
    ).resolves.toBe("cancelled");
    expect(executor).toHaveBeenCalledOnce();
  });
});

class FakeTerminal implements CliTerminal {
  readonly output: string[] = [];

  constructor(private readonly inputs: CliReadResult[]) {}

  async read(): Promise<CliReadResult> {
    return this.inputs.shift() ?? { type: "eof" };
  }

  write(text: string): void {
    this.output.push(text);
  }

  clear(): void {}

  close(): void {}

  setInterruptHandler(): void {}
}
