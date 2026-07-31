import { describe, expect, it, vi } from "vitest";

import {
  GUI_CONTEXT_RESUME_SCHEMA_VERSION,
  GuiContextResumeContractError,
  decodeGuiContextResumeResponseJson,
  type GuiContextResumeCommand,
  type GuiRecoveryCandidate,
  type GuiSharedSettingsSnapshot,
} from "../src/gui-context/context-resume-browser-contract.js";
import {
  applyGuiContextResumeCompleted,
  applyGuiContextResumeLoad,
  beginGuiContextResumeOperation,
  bindGuiContextResumeBrowserState,
  selectGuiRecoveryCandidate,
  updateGuiRecoveryInstruction,
} from "../src/gui-context/context-resume-browser-state.js";
import { renderGuiContextResumePanel } from "../src/gui-context/context-resume-browser-view.js";
import {
  GuiContextResumeTransportError,
  HttpGuiContextResumeTransport,
} from "../src/gui-context/context-resume-transport.js";
import type { UiNode } from "../src/gui-prototype/view.js";

const project = {
  projectId: "project-context",
  grantId: "grant-context",
};

const candidate: GuiRecoveryCandidate = {
  projectId: project.projectId,
  sessionId: "session-context",
  checkpointId: "checkpoint-context",
  payloadDigest: "a".repeat(64),
  candidateId: "candidate-context",
  sourceRunId: "run-source",
  createdAt: "2026-07-31T00:00:00.000Z",
  executionState: "blocked",
  requiresNewRun: true,
  requiresUserConfirmation: true,
  requiresFreshInstruction: true,
  requiresFreshApproval: true,
  requiresWorkspaceRevalidation: true,
  requiresGrantRevalidation: true,
  replaysToolCalls: false,
};

const settings: GuiSharedSettingsSnapshot = {
  settings: {
    schemaVersion: 1,
    revision: 2,
    updatedAt: "2026-07-31T00:00:00.000Z",
    values: {
      contextMaxMessages: 64,
      contextMaxBytes: 128 * 1024,
      checkpointOnTerminal: true,
    },
  },
  issue: "none",
  writable: true,
};

describe("GUI Context/Resume contract and presentation", () => {
  it("strictly decodes exact Core projections and rejects extra authority or stale bindings", () => {
    const command: GuiContextResumeCommand = {
      schemaVersion: GUI_CONTEXT_RESUME_SCHEMA_VERSION,
      requestId: "list-context",
      command: "list_recovery_candidates",
      ...project,
    };
    expect(
      decodeGuiContextResumeResponseJson(
        JSON.stringify({
          schemaVersion: 1,
          requestId: command.requestId,
          ok: true,
          data: {
            kind: "recovery_candidates",
            candidates: [candidate],
          },
        }),
        command.requestId,
        command,
      ),
    ).toMatchObject({
      ok: true,
      data: {
        kind: "recovery_candidates",
        candidates: [{ executionState: "blocked" }],
      },
    });

    expect(() =>
      decodeGuiContextResumeResponseJson(
        JSON.stringify({
          schemaVersion: 1,
          requestId: command.requestId,
          ok: true,
          data: {
            kind: "recovery_candidates",
            candidates: [
              {
                ...candidate,
                path: "/renderer/forbidden",
              },
            ],
          },
        }),
        command.requestId,
        command,
      ),
    ).toThrow(GuiContextResumeContractError);
    expect(() =>
      decodeGuiContextResumeResponseJson(
        JSON.stringify({
          schemaVersion: 1,
          requestId: command.requestId,
          ok: true,
          data: {
            kind: "recovery_candidates",
            candidates: [
              {
                ...candidate,
                projectId: "project-other",
              },
            ],
          },
        }),
        command.requestId,
        command,
      ),
    ).toThrow("project does not match");

    const resumeCommand: GuiContextResumeCommand = {
      schemaVersion: 1,
      requestId: "resume-context",
      command: "resume_checkpoint",
      ...project,
      sessionId: candidate.sessionId,
      checkpointId: candidate.checkpointId,
      payloadDigest: candidate.payloadDigest,
      candidateId: candidate.candidateId,
      sourceRunId: candidate.sourceRunId,
      instruction: "Fresh instruction.",
      confirmed: true,
    };
    expect(() =>
      decodeGuiContextResumeResponseJson(
        JSON.stringify({
          schemaVersion: 1,
          requestId: resumeCommand.requestId,
          ok: true,
          data: {
            kind: "resume_completed",
            projectId: project.projectId,
            sessionId: candidate.sessionId,
            checkpointId: candidate.checkpointId,
            sourceRunId: candidate.sourceRunId,
            runId: candidate.sourceRunId,
            stopReason: "completed",
            replaysToolCalls: false,
            restoredProviderState: false,
            restoredApprovals: false,
            restoredWorkspaceGrant: false,
          },
        }),
        resumeCommand.requestId,
        resumeCommand,
      ),
    ).toThrow("fresh run");
  });

  it("builds only exact commands and requires a fresh instruction plus explicit confirmation", async () => {
    const observed: unknown[] = [];
    const executor = vi.fn(async (raw: unknown) => {
      observed.push(structuredClone(raw));
      const command = raw as GuiContextResumeCommand;
      const data =
        command.command === "get_shared_settings" ||
        command.command === "update_shared_settings"
          ? { kind: "shared_settings", snapshot: settings }
          : command.command === "list_recovery_candidates"
            ? {
                kind: "recovery_candidates",
                candidates: [candidate],
              }
            : command.command === "resume_checkpoint"
              ? {
                  kind: "resume_completed",
                  projectId: command.projectId,
                  sessionId: command.sessionId,
                  checkpointId: command.checkpointId,
                  sourceRunId: command.sourceRunId,
                  runId: "run-fresh",
                  stopReason: "completed",
                  replaysToolCalls: false,
                  restoredProviderState: false,
                  restoredApprovals: false,
                  restoredWorkspaceGrant: false,
                }
              : {
                  kind: "session_deleted",
                  projectId: command.projectId,
                  sessionId: command.sessionId,
                  deletedCheckpoints: 1,
                };
      return {
        schemaVersion: 1,
        requestId: command.requestId,
        ok: true,
        data,
      };
    });
    const transport = new HttpGuiContextResumeTransport(executor);
    await expect(transport.getSettings()).resolves.toEqual(settings);
    await expect(
      transport.listCandidates(project),
    ).resolves.toEqual([candidate]);
    await expect(
      transport.resume(
        project,
        candidate,
        "  Re-read current state.  ",
        true,
      ),
    ).resolves.toMatchObject({
      kind: "resume_completed",
      runId: "run-fresh",
      replaysToolCalls: false,
    });
    await expect(
      transport.deleteSession(
        project,
        candidate.sessionId,
        true,
      ),
    ).resolves.toMatchObject({
      kind: "session_deleted",
      deletedCheckpoints: 1,
    });
    await expect(
      transport.resume(
        project,
        candidate,
        " ",
        true,
      ),
    ).rejects.toBeInstanceOf(GuiContextResumeTransportError);
    await expect(
      transport.resume(
        project,
        candidate,
        "Fresh.",
        false as true,
      ),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(JSON.stringify(observed)).not.toMatch(
      /(?:path|cwd|provider|approvalToken|toolCall)/u,
    );
    expect(observed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          command: "resume_checkpoint",
          instruction: "Re-read current state.",
          confirmed: true,
          sourceRunId: candidate.sourceRunId,
        }),
      ]),
    );
  });

  it("keeps stale async results isolated and renders an explicit blocked-to-confirmed intent", () => {
    let state = bindGuiContextResumeBrowserState(
      undefined,
      project,
    )!;
    const started = beginGuiContextResumeOperation(
      state,
      "loading",
    );
    state = applyGuiContextResumeLoad(
      started.state,
      started.token,
      settings,
      [candidate],
    );
    state = selectGuiRecoveryCandidate(
      state,
      candidate.candidateId,
    );
    state = updateGuiRecoveryInstruction(
      state,
      "Inspect only current state.",
    );
    const view = renderGuiContextResumePanel(state, [
      {
        binding: {
          projectId: project.projectId,
          sessionId: candidate.sessionId,
          checkpointId: candidate.checkpointId,
          payloadDigest: candidate.payloadDigest,
        },
        sequence: 1,
        createdAt: candidate.createdAt,
        reason: "crash_boundary",
        lifecycle: "interrupted",
        historyStatus: "partial",
        availableCheckpointCount: 1,
      },
    ]);
    const serialized = JSON.stringify(view);
    expect(serialized).toContain("明确恢复意图");
    expect(serialized).toContain(
      "确认创建新的恢复 run",
    );
    expect(serialized).toContain(
      '"data-context-authority":"core"',
    );
    expect(serialized).toContain(
      '"data-replays-tool-calls":"false"',
    );
    expect(serialized).not.toMatch(
      /(?:\/Users\/|storageDirectory|providerState|approvalToken)/u,
    );
    const actions = collectAttributes(view, "data-action");
    expect(actions).toEqual(
      expect.arrayContaining([
        "context-refresh",
        "context-update-setting",
        "context-toggle-terminal-checkpoint",
        "context-select-candidate",
        "context-delete-session",
        "context-delete-saved-session",
        "context-confirm-resume",
      ]),
    );

    const resuming = beginGuiContextResumeOperation(
      state,
      "resuming",
    );
    const changedProject = bindGuiContextResumeBrowserState(
      resuming.state,
      {
        projectId: "project-other",
        grantId: "grant-other",
      },
    )!;
    expect(
      applyGuiContextResumeCompleted(
        changedProject,
        resuming.token,
        candidate.candidateId,
        "run-fresh",
      ),
    ).toEqual(changedProject);
  });
});

function collectAttributes(
  node: UiNode,
  key: string,
): string[] {
  return [
    ...(node.attrs?.[key] ? [node.attrs[key]] : []),
    ...(node.children ?? []).flatMap((child) =>
      collectAttributes(child, key),
    ),
  ];
}
