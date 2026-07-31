# Session Checkpoint Persistence

This directory contains the deterministic checkpoint contract and Host-owned
local file store. The shared `src/context-resume` Core now consumes these
interfaces for trusted Session capture, blocked crash candidates, confirmed
Core deletion, and fresh-run recovery. Browser/HTTP/IPC/Electron and
live-provider paths still do not import or invoke the mutation Core.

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
checkpoint.

## Pure APIs

- `sealSessionCheckpoint` validates a payload, enforces all byte/count/reference
  invariants, and adds a deterministic digest.
- `decodeSessionCheckpointJson` bounds input before parsing, rejects unknown
  versions/fields, and verifies integrity.
- `readSessionCheckpointReplay` returns inspection-only cloned data. It cannot
  construct a model, tool registry, AgentSession, approval, or workspace write.
- `retainSessionCheckpoints` applies deterministic newest-first hard caps for
  sessions, checkpoints per session, total checkpoints, and serialized bytes.

There is intentionally no `resume`, `restoreSession`, settings, export, IPC,
or renderer API in this pure module. File mechanics stay in the store and
executable recovery stays in the separate Context/Resume Core.

## File-backed store

`file-session-checkpoint-store.ts` supplies the storage mechanics beneath the
pure contract without creating execution authority:

- a trusted caller supplies the storage root; IDs are hashed into filenames and
  no storage path is returned by list/read/write/delete;
- root, checkpoint, and quarantine directories are mode `0700`; metadata,
  owner lock, checkpoint, temporary, tombstone, and quarantine files are mode
  `0600`;
- one mode-`0600` owner lock excludes other Host processes for the store
  lifetime. A live owner fails with `STORE_LOCKED`; a stale owner fails with
  `STALE_LOCK` and is never taken over automatically;
- one in-process barrier serializes reads, lists, writes, deletes, retention,
  quarantine, and close operations;
- writes create and fsync a same-directory exclusive temporary file, commit
  with an atomic no-clobber hard link, fsync the directory, and remove the
  temporary link. Deletes atomically rename to a tombstone before cleanup;
- startup discards abandoned uncommitted write temps and finishes tombstone
  deletes. A post-commit cleanup failure is explicitly reported with
  `committed: true`; deterministic fault injection covers post-commit recovery
  without enabling it in production;
- every read and scan revalidates mode, type, UTF-8, byte cap, strict schema,
  cross references, and SHA-256 integrity. Invalid checkpoint files and
  unexpected regular entries move to the private quarantine before they can be
  returned; quarantine itself is capped at 200 files and 16 MiB;
- list order and retention reuse `retainSessionCheckpoints`, preserving the
  existing hard caps and newest-first deterministic ordering. Read returns a
  clone; delete is exact-ID and idempotent;
- store metadata has its own version. Malformed metadata is quarantined and a
  known-v1 envelope is rebuilt; an unknown positive version fails with
  `MIGRATION_REQUIRED` unless an explicit migrator returns the exact current
  metadata shape. Version validation/migration happens before any v1 temp,
  tombstone, quarantine, or permission-repair mutation.

The store persists sensitive-possible message content in local plaintext. Its
confidentiality boundary is the Host-owned private directory and local OS
account permissions; this milestone does not add encryption, export, cloud
sync, provider state, approvals, grants, or environment data.

## Integration touchpoints

| Future owner | Exact touchpoint | Required responsibility |
|---|---|---|
| Shared Context/Resume Core | `src/context-resume/context-resume-core.ts` | Implemented: capture from trusted Session state, strict recovery binding, fresh run/approval, current-grant revalidation, and Core deletion. |
| Safe event projection | `src/session/events.ts` | Project only bounded metadata for checkpoint/recovery availability; never expose stored content or execution authority by default. |
| Action 6 replay | `src/trajectory/replay.ts` | Resolve an opaque `trajectoryRunId` through a Host-owned reference and remain read-only. |
| Trusted GUI backend | `src/gui-host/local-core-host.ts` | Future wiring: compose the Core from the fixed private storage root and current grant/tool/approval factories without exposing paths. |
| Versioned GUI API | `src/gui-prototype/core-contract.ts` and `src/gui-prototype/transport.ts` | Add separate list/read-replay and resume-intent commands; never accept `path`, `cwd`, checkpoint JSON, old tool calls, approvals, or grants from the renderer. |
| GUI state/view | `src/gui-prototype/core-state.ts` and renderer modules | Render safe projections only, keep replay visibly read-only, and require explicit confirmation before sending a resume intent. |

Cross-process resume must still re-read current workspace state, revalidate the
current project grant and permissions, request fresh approval for every
ask-capable tool, allocate a new run ID, and treat prior side effects as
unknown. Persisted candidates alone never authorize execution.
