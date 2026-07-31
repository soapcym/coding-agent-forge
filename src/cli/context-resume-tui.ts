import { randomUUID } from "node:crypto";

import {
  CONTEXT_RESUME_CORE_SCHEMA_VERSION,
  type ContextResumeCoreResponse,
  type RecoveryCandidateProjection,
} from "../context-resume/context-resume-core.js";
import type { SharedSettingsSnapshot } from "../context-resume/shared-settings.js";
import { sanitizeAgentEventText } from "../session/events.js";
import { escapeUnsafeTerminalCodePoints } from "./event-renderer.js";
import type { CliTerminal } from "./types.js";

const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const MAX_INSTRUCTION_BYTES = 64 * 1024;

export interface ContextResumeTuiProjectBinding {
  projectId: string;
  grantId: string;
}

export type ContextResumeTuiExecutor = (
  command: unknown,
) => Promise<ContextResumeCoreResponse>;

export class ContextResumeTuiError extends Error {
  constructor(
    readonly code:
      | "INVALID_BINDING"
      | "INVALID_RESPONSE"
      | Extract<ContextResumeCoreResponse, { ok: false }>["error"]["code"],
    message: string,
  ) {
    super(message);
    this.name = "ContextResumeTuiError";
  }
}

/**
 * Provider-neutral TUI projection over the same Core command contract used by
 * GUI transports. It accepts only a Host executor and opaque project/grant
 * binding; it has no path, checkpoint JSON, provider, tool, or storage API.
 */
export class ContextResumeTuiAdapter {
  private readonly project: ContextResumeTuiProjectBinding;

  constructor(
    private readonly executeCore: ContextResumeTuiExecutor,
    project: ContextResumeTuiProjectBinding,
  ) {
    this.project = {
      projectId: identifier(project.projectId),
      grantId: identifier(project.grantId),
    };
  }

  async getSettings(): Promise<SharedSettingsSnapshot> {
    const response = await this.execute({
      schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
      requestId: requestId(),
      command: "get_shared_settings",
    });
    if (response.data.kind !== "shared_settings") {
      throw invalidResponse();
    }
    return structuredClone(response.data.snapshot);
  }

  async listCandidates(): Promise<RecoveryCandidateProjection[]> {
    const response = await this.execute({
      schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
      requestId: requestId(),
      command: "list_recovery_candidates",
      ...this.project,
    });
    if (response.data.kind !== "recovery_candidates") {
      throw invalidResponse();
    }
    if (
      response.data.candidates.some(
        (candidate) =>
          candidate.projectId !== this.project.projectId,
      )
    ) {
      throw invalidResponse();
    }
    return structuredClone(response.data.candidates);
  }

  async resume(
    candidate: RecoveryCandidateProjection,
    instruction: string,
    confirmed: true,
  ): Promise<
    Extract<
      ContextResumeCoreResponse,
      { ok: true }
    >["data"] & { kind: "resume_completed" }
  > {
    if (confirmed !== true) {
      throw new ContextResumeTuiError(
        "INVALID_BINDING",
        "Resume confirmation is required.",
      );
    }
    const selected = validateCandidate(candidate, this.project);
    const freshInstruction = instruction.trim();
    if (
      freshInstruction.length === 0 ||
      Buffer.byteLength(freshInstruction, "utf8") >
        MAX_INSTRUCTION_BYTES
    ) {
      throw new ContextResumeTuiError(
        "INVALID_BINDING",
        "Fresh recovery instruction is invalid.",
      );
    }
    const response = await this.execute({
      schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
      requestId: requestId(),
      command: "resume_checkpoint",
      ...this.project,
      sessionId: selected.sessionId,
      checkpointId: selected.checkpointId,
      payloadDigest: selected.payloadDigest,
      candidateId: selected.candidateId,
      sourceRunId: selected.sourceRunId,
      instruction: freshInstruction,
      confirmed: true,
    });
    if (
      response.data.kind !== "resume_completed" ||
      response.data.projectId !== this.project.projectId ||
      response.data.sessionId !== selected.sessionId ||
      response.data.checkpointId !== selected.checkpointId ||
      response.data.sourceRunId !== selected.sourceRunId ||
      response.data.runId === selected.sourceRunId ||
      response.data.replaysToolCalls !== false ||
      response.data.restoredApprovals !== false ||
      response.data.restoredProviderState !== false ||
      response.data.restoredWorkspaceGrant !== false
    ) {
      throw invalidResponse();
    }
    return response.data;
  }

  async deleteSession(
    sessionId: string,
    confirmed: true,
  ): Promise<number> {
    if (confirmed !== true) {
      throw new ContextResumeTuiError(
        "INVALID_BINDING",
        "Session deletion confirmation is required.",
      );
    }
    const trustedSessionId = identifier(sessionId);
    const response = await this.execute({
      schemaVersion: CONTEXT_RESUME_CORE_SCHEMA_VERSION,
      requestId: requestId(),
      command: "delete_session",
      ...this.project,
      sessionId: trustedSessionId,
      confirmed: true,
    });
    if (
      response.data.kind !== "session_deleted" ||
      response.data.projectId !== this.project.projectId ||
      response.data.sessionId !== trustedSessionId
    ) {
      throw invalidResponse();
    }
    return response.data.deletedCheckpoints;
  }

  private async execute(
    command: unknown,
  ): Promise<Extract<ContextResumeCoreResponse, { ok: true }>> {
    const response = await this.executeCore(command);
    if (!response.ok) {
      throw new ContextResumeTuiError(
        response.error.code,
        response.error.message,
      );
    }
    return response;
  }
}

/**
 * Explicit persisted-recovery interaction for a terminal frontend. The final
 * token is deliberately stronger than y/N so a fresh instruction cannot be
 * mistaken for confirmation.
 */
export async function runContextResumeTuiFlow(
  adapter: ContextResumeTuiAdapter,
  terminal: CliTerminal,
): Promise<
  | "no_candidate"
  | "cancelled"
  | "resumed"
  | "failed"
  | "eof"
> {
  let candidates: RecoveryCandidateProjection[];
  try {
    candidates = await adapter.listCandidates();
  } catch {
    terminal.write(
      "Persisted recovery candidates could not be listed safely.",
    );
    return "failed";
  }
  if (candidates.length === 0) {
    terminal.write("No persisted recovery candidate is available.");
    return "no_candidate";
  }
  terminal.write(
    "Persisted recovery is Core-owned: it creates a new run, revalidates the current workspace/grant, requires fresh approval, and never replays old tool calls or provider state.",
  );
  candidates.forEach((candidate, index) => {
    terminal.write(
      `${index + 1}. session=${safeText(candidate.sessionId)} source_run=${safeText(candidate.sourceRunId)} created=${safeText(candidate.createdAt)}`,
    );
  });
  const selection = await terminal.read(
    `Select candidate [1-${candidates.length}] (blank cancels): `,
    { fresh: true },
  );
  if (selection.type === "eof") return "eof";
  if (selection.type !== "line" || selection.value.trim() === "") {
    terminal.write("Persisted recovery cancelled.");
    return "cancelled";
  }
  const index = Number(selection.value.trim()) - 1;
  const candidate = candidates[index];
  if (!Number.isSafeInteger(index) || candidate === undefined) {
    terminal.write("Persisted recovery selection is invalid.");
    return "cancelled";
  }
  const instruction = await terminal.read(
    "Fresh recovery instruction (blank cancels): ",
    { fresh: true },
  );
  if (instruction.type === "eof") return "eof";
  if (
    instruction.type !== "line" ||
    instruction.value.trim() === ""
  ) {
    terminal.write("Persisted recovery cancelled.");
    return "cancelled";
  }
  const confirmation = await terminal.read(
    'Type "RESUME" to create a new run with fresh approval: ',
    { fresh: true },
  );
  if (confirmation.type === "eof") return "eof";
  if (
    confirmation.type !== "line" ||
    confirmation.value.trim() !== "RESUME"
  ) {
    terminal.write("Persisted recovery cancelled.");
    return "cancelled";
  }
  try {
    const result = await adapter.resume(
      candidate,
      instruction.value,
      true,
    );
    terminal.write(
      `Persisted recovery completed as new run ${safeText(result.runId)} (${result.stopReason}); no old tool call, approval, provider state, or workspace grant was restored.`,
    );
    return "resumed";
  } catch {
    terminal.write("Persisted recovery failed safely.");
    return "failed";
  }
}

function validateCandidate(
  value: RecoveryCandidateProjection,
  project: ContextResumeTuiProjectBinding,
): RecoveryCandidateProjection {
  if (
    value.projectId !== project.projectId ||
    value.executionState !== "blocked" ||
    value.requiresNewRun !== true ||
    value.requiresUserConfirmation !== true ||
    value.requiresFreshInstruction !== true ||
    value.requiresFreshApproval !== true ||
    value.requiresWorkspaceRevalidation !== true ||
    value.requiresGrantRevalidation !== true ||
    value.replaysToolCalls !== false ||
    !/^[a-f0-9]{64}$/u.test(value.payloadDigest)
  ) {
    throw new ContextResumeTuiError(
      "INVALID_BINDING",
      "Recovery candidate binding is invalid.",
    );
  }
  identifier(value.sessionId);
  identifier(value.checkpointId);
  identifier(value.candidateId);
  identifier(value.sourceRunId);
  return structuredClone(value);
}

function identifier(value: unknown): string {
  if (
    typeof value !== "string" ||
    !IDENTIFIER_PATTERN.test(value)
  ) {
    throw new ContextResumeTuiError(
      "INVALID_BINDING",
      "Opaque binding is invalid.",
    );
  }
  return value;
}

function requestId(): string {
  return `context-tui-${randomUUID()}`;
}

function safeText(value: string): string {
  return escapeUnsafeTerminalCodePoints(
    sanitizeAgentEventText(value).text,
  );
}

function invalidResponse(): ContextResumeTuiError {
  return new ContextResumeTuiError(
    "INVALID_RESPONSE",
    "Context/Resume Core response binding is invalid.",
  );
}
