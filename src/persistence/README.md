# Session Checkpoint Persistence Prework

This directory contains a standalone, deterministic data contract for future
GUI G5 session persistence. It is prework only: no Session, Host, transport,
renderer, trajectory, or live-provider path imports or invokes it.

## Contract

`session-checkpoint.ts` defines schema version 1 for:

- opaque project/session/checkpoint identifiers;
- bounded provider-neutral display history and context-boundary summaries;
- terminal run references that may point to an Action 6 trajectory by opaque
  run ID, never by a renderer-supplied path;
- an inspection-only replay descriptor whose model/tool/workspace capabilities
  are fixed to `false`;
- crash-recovery candidates fixed to `executionState: "blocked"`, a new run,
  explicit user confirmation, a fresh instruction, fresh approvals, workspace
  and grant revalidation, no provider/grant/approval restoration, and no old
  tool-call replay;
- an honest privacy contract: structured provider state, tool-call inputs,
  approval state, workspace grants, and environment data are absent, while
  message content is always marked as potentially sensitive.

The SHA-256 payload digest detects ordinary corruption and accidental
modification. It is not a signature or MAC and does not prove who created the
checkpoint. A future file-backed store must supply trusted-directory
ownership, atomic/recoverable writes, permissions, locking, and durability.

## Pure APIs

- `sealSessionCheckpoint` validates a payload, enforces all byte/count/reference
  invariants, and adds a deterministic digest.
- `decodeSessionCheckpointJson` bounds input before parsing, rejects unknown
  versions/fields, and verifies integrity.
- `readSessionCheckpointReplay` returns inspection-only cloned data. It cannot
  construct a model, tool registry, AgentSession, approval, or workspace write.
- `retainSessionCheckpoints` applies deterministic newest-first hard caps for
  sessions, checkpoints per session, total checkpoints, and serialized bytes.

There is intentionally no `resume`, `restoreSession`, file writer, delete,
migration, settings, export, IPC, or renderer API in this module.

## Eventual integration touchpoints

These are future review boundaries, not changes made by this prework:

| Future owner | Exact touchpoint | Required responsibility |
|---|---|---|
| Shared Session Core | `src/session/agent-session.ts` | Create checkpoint payloads only from complete Core-owned state; implement any restore path separately from replay; allocate a new run for recovery. |
| Safe event projection | `src/session/events.ts` | Project only bounded metadata for checkpoint/recovery availability; never expose stored content or execution authority by default. |
| Action 6 replay | `src/trajectory/replay.ts` | Resolve an opaque `trajectoryRunId` through a Host-owned reference and remain read-only. |
| Trusted GUI backend | `src/gui-host/local-core-host.ts` | Own storage paths, mode/lock/atomic-write policy, retention, deletion, grant revalidation, and explicit resume authorization. |
| Versioned GUI API | `src/gui-prototype/core-contract.ts` and `src/gui-prototype/transport.ts` | Add separate list/read-replay and resume-intent commands; never accept `path`, `cwd`, checkpoint JSON, old tool calls, approvals, or grants from the renderer. |
| GUI state/view | `src/gui-prototype/core-state.ts` and renderer modules | Render safe projections only, keep replay visibly read-only, and require explicit confirmation before sending a resume intent. |

Cross-process resume must still re-read current workspace state, revalidate the
current project grant and permissions, request fresh approval for every
ask-capable tool, allocate a new run ID, and treat prior side effects as
unknown. Persisted candidates alone never authorize execution.
