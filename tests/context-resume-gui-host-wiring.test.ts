import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  CONTEXT_RESUME_CORE_SCHEMA_VERSION,
  type ContextResumeCoreResponse,
} from "../src/context-resume/context-resume-core.js";
import {
  GUI_CORE_SCHEMA_VERSION,
  type GuiCoreResponse,
} from "../src/gui-prototype/core-contract.js";
import { FixedDirectoryPicker } from "../src/gui-host/directory-picker.js";
import type { LocalGuiCoreHost } from "../src/gui-host/local-core-host.js";
import { ProjectGrantStore } from "../src/gui-host/project-grants.js";
import { createLocalGuiHostResources } from "../src/gui-host/runtime-resources.js";
import { FileSessionCheckpointStore } from "../src/persistence/file-session-checkpoint-store.js";
import {
  sealSessionCheckpoint,
  type SessionCheckpointPayload,
} from "../src/persistence/session-checkpoint.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) =>
      rm(root, { recursive: true, force: true }),
    ),
  );
});

describe("Context/Resume GUI Host wiring", () => {
  it("resumes an exact crash candidate as a fresh run in the existing safe event stream", async () => {
    const root = await temporaryRoot("studyai-context-gui-resume-");
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const grantOwner = await ProjectGrantStore.create(root);
    const project = await grantOwner.grantDirectory(workspace);
    await grantOwner.close();

    const payload = JSON.parse(
      await readFile(
        new URL(
          "./fixtures/persistence/crash-checkpoint-payload-v1.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as SessionCheckpointPayload;
    payload.projectId = project.projectId;
    payload.sessionId = "session-gui-recovery";
    payload.checkpointId = "checkpoint-gui-recovery";
    payload.replay.checkpointId = payload.checkpointId;
    payload.recoveryCandidates[0]!.sourceCheckpointId =
      payload.checkpointId;
    const checkpoint = sealSessionCheckpoint(payload);
    const checkpointStore = await FileSessionCheckpointStore.open(
      join(root, "session-checkpoints"),
    );
    await checkpointStore.write(checkpoint);
    await checkpointStore.close();

    const resources = await createLocalGuiHostResources({
      storageDirectory: root,
      directoryPicker: new FixedDirectoryPicker(undefined),
    });
    const listed = await contextRequest(resources.host, {
      schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
      requestId: "list-recovery",
      command: "list_recovery_candidates",
      projectId: project.projectId,
      grantId: project.grantId,
    });
    expect(listed).toMatchObject({
      kind: "recovery_candidates",
      candidates: [
        {
          projectId: project.projectId,
          sessionId: payload.sessionId,
          checkpointId: payload.checkpointId,
          payloadDigest: checkpoint.integrity.payloadDigest,
          candidateId: "recovery-run-2",
          sourceRunId: "run-2",
          executionState: "blocked",
          requiresNewRun: true,
          requiresUserConfirmation: true,
          requiresFreshInstruction: true,
          requiresFreshApproval: true,
          replaysToolCalls: false,
        },
      ],
    });

    const freshInstruction =
      "Re-read the current workspace and summarize only current state.";
    const resumed = await contextRequest(resources.host, {
      schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
      requestId: "resume-exact-candidate",
      command: "resume_checkpoint",
      projectId: project.projectId,
      grantId: project.grantId,
      sessionId: payload.sessionId,
      checkpointId: payload.checkpointId,
      payloadDigest: checkpoint.integrity.payloadDigest,
      candidateId: "recovery-run-2",
      sourceRunId: "run-2",
      instruction: freshInstruction,
      confirmed: true,
    });
    expect(resumed).toMatchObject({
      kind: "resume_completed",
      projectId: project.projectId,
      sessionId: payload.sessionId,
      checkpointId: payload.checkpointId,
      sourceRunId: "run-2",
      stopReason: "completed",
      replaysToolCalls: false,
      restoredProviderState: false,
      restoredApprovals: false,
      restoredWorkspaceGrant: false,
    });
    if (resumed.kind !== "resume_completed") {
      throw new Error("Expected a completed resume.");
    }
    expect(resumed.runId).not.toBe("run-2");

    const events = await guiRequest(resources.host, {
      schemaVersion: GUI_CORE_SCHEMA_VERSION,
      requestId: "poll-resumed-events",
      command: "poll_events",
      projectId: project.projectId,
      grantId: project.grantId,
      sessionId: payload.sessionId,
      afterSequence: -1,
    });
    expect(events.kind).toBe("events");
    if (events.kind !== "events") {
      throw new Error("Expected resumed GUI events.");
    }
    expect(events.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "user_message",
          runId: resumed.runId,
          text: freshInstruction,
          retryOfRunId: "run-2",
        }),
        expect.objectContaining({
          type: "run_completed",
          runId: resumed.runId,
        }),
      ]),
    );
    expect(JSON.stringify([listed, resumed, events])).not.toContain(
      workspace,
    );

    const consumed = await contextRequest(resources.host, {
      schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
      requestId: "list-after-resume",
      command: "list_recovery_candidates",
      projectId: project.projectId,
      grantId: project.grantId,
    });
    expect(consumed).toEqual({
      kind: "recovery_candidates",
      candidates: [],
    });
    await resources.close();
  });

  it("uses Core-owned settings for terminal capture and Core-owned confirmed deletion", async () => {
    const root = await temporaryRoot("studyai-context-gui-state-");
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const resources = await createLocalGuiHostResources({
      storageDirectory: root,
      directoryPicker: new FixedDirectoryPicker(workspace),
    });
    const granted = await guiRequest(resources.host, {
      schemaVersion: GUI_CORE_SCHEMA_VERSION,
      requestId: "grant-project",
      command: "request_project_grant",
    });
    if (granted.kind !== "project_granted") {
      throw new Error("Expected a project grant.");
    }
    const project = granted.project;

    const settings = await contextRequest(resources.host, {
      schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
      requestId: "get-settings",
      command: "get_shared_settings",
    });
    if (settings.kind !== "shared_settings") {
      throw new Error("Expected shared settings.");
    }
    await contextRequest(resources.host, {
      schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
      requestId: "disable-terminal-checkpoint",
      command: "update_shared_settings",
      expectedRevision: settings.snapshot.settings.revision,
      patch: { checkpointOnTerminal: false },
    });

    const created = await guiRequest(resources.host, {
      schemaVersion: GUI_CORE_SCHEMA_VERSION,
      requestId: "create-session",
      command: "create_session",
      projectId: project.projectId,
      grantId: project.grantId,
    });
    if (created.kind !== "session_created") {
      throw new Error("Expected a session.");
    }
    await guiRequest(resources.host, {
      schemaVersion: GUI_CORE_SCHEMA_VERSION,
      requestId: "run-with-capture-disabled",
      command: "submit_task",
      projectId: project.projectId,
      grantId: project.grantId,
      sessionId: created.session.sessionId,
      task: "Run without terminal persistence.",
    });
    await waitForTerminal(
      resources.host,
      project.projectId,
      project.grantId,
      created.session.sessionId,
    );
    expect(
      await checkpointSessionCount(
        resources.host,
        project.projectId,
        project.grantId,
      ),
    ).toBe(0);

    const enabled = await contextRequest(resources.host, {
      schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
      requestId: "enable-terminal-checkpoint",
      command: "update_shared_settings",
      expectedRevision: settings.snapshot.settings.revision + 1,
      patch: { checkpointOnTerminal: true },
    });
    expect(enabled).toMatchObject({
      kind: "shared_settings",
      snapshot: {
        settings: {
          values: { checkpointOnTerminal: true },
        },
      },
    });
    await guiRequest(resources.host, {
      schemaVersion: GUI_CORE_SCHEMA_VERSION,
      requestId: "run-with-capture-enabled",
      command: "submit_task",
      projectId: project.projectId,
      grantId: project.grantId,
      sessionId: created.session.sessionId,
      task: "Run with terminal persistence.",
    });
    await waitForCheckpoint(
      resources.host,
      project.projectId,
      project.grantId,
    );

    const injected = await resources.host.executeContextResume({
      schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
      requestId: "path-injection",
      command: "delete_session",
      projectId: project.projectId,
      grantId: project.grantId,
      sessionId: created.session.sessionId,
      confirmed: true,
      path: workspace,
    });
    expect(injected).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    expect(JSON.stringify(injected)).not.toContain(workspace);

    const deleted = await contextRequest(resources.host, {
      schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
      requestId: "delete-session",
      command: "delete_session",
      projectId: project.projectId,
      grantId: project.grantId,
      sessionId: created.session.sessionId,
      confirmed: true,
    });
    expect(deleted).toMatchObject({
      kind: "session_deleted",
      projectId: project.projectId,
      sessionId: created.session.sessionId,
      deletedCheckpoints: 1,
    });
    expect(
      await checkpointSessionCount(
        resources.host,
        project.projectId,
        project.grantId,
      ),
    ).toBe(0);
    const snapshot = await guiRequest(resources.host, {
      schemaVersion: GUI_CORE_SCHEMA_VERSION,
      requestId: "snapshot-after-delete",
      command: "get_snapshot",
    });
    expect(snapshot).toMatchObject({
      kind: "snapshot",
      snapshot: {
        projects: [
          expect.not.objectContaining({
            selectedSessionId: created.session.sessionId,
          }),
        ],
      },
    });
    await resources.close();
  });
});

async function contextRequest(
  host: LocalGuiCoreHost,
  command: unknown,
): Promise<
  Extract<ContextResumeCoreResponse, { ok: true }>["data"]
> {
  const response = await host.executeContextResume(command);
  expect(response.ok).toBe(true);
  if (!response.ok) {
    throw new Error(response.error.message);
  }
  return response.data;
}

async function guiRequest(
  host: LocalGuiCoreHost,
  command: unknown,
): Promise<Extract<GuiCoreResponse, { ok: true }>["data"]> {
  const response = await host.execute(command);
  expect(response.ok).toBe(true);
  if (!response.ok) {
    throw new Error(response.error.message);
  }
  return response.data;
}

async function waitForTerminal(
  host: LocalGuiCoreHost,
  projectId: string,
  grantId: string,
  sessionId: string,
): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const data = await guiRequest(host, {
      schemaVersion: GUI_CORE_SCHEMA_VERSION,
      requestId: `poll-terminal-${attempt}`,
      command: "poll_events",
      projectId,
      grantId,
      sessionId,
      afterSequence: -1,
    });
    if (
      data.kind === "events" &&
      data.events.some((event) =>
        [
          "run_completed",
          "run_stopped",
          "run_failed",
          "run_cancelled",
        ].includes(event.type),
      )
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("Timed out waiting for a terminal event.");
}

async function checkpointSessionCount(
  host: LocalGuiCoreHost,
  projectId: string,
  grantId: string,
): Promise<number> {
  const response = await host.executeCheckpointReplay({
    schemaVersion: 1,
    requestId: `checkpoint-count-${Date.now()}`,
    command: "list_checkpoint_sessions",
    projectId,
    grantId,
  });
  expect(response.ok).toBe(true);
  if (
    !response.ok ||
    response.data.kind !== "checkpoint_session_catalog"
  ) {
    throw new Error("Expected checkpoint session catalog.");
  }
  return response.data.catalog.sessions.length;
}

async function waitForCheckpoint(
  host: LocalGuiCoreHost,
  projectId: string,
  grantId: string,
): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (
      (await checkpointSessionCount(host, projectId, grantId)) > 0
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("Timed out waiting for a terminal checkpoint.");
}

async function temporaryRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}
