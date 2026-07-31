# Context/Resume Core v1

This directory owns the shared CLI/TUI/GUI Core for durable context and
explicitly authorized recovery. It is local-only and provider-neutral. The
Core foundation is now composed by the local GUI Host and projected through
strict browser, loopback HTTP, Electron IPC, and provider-neutral TUI adapters.
Live-provider, export, download, distribution, and remote wiring remain
separate.

## Authority split

- `ContextResumeCore.attachSession` accepts a trusted `AgentSession` object.
  Checkpoint callers provide only the project/session binding and capture
  reason; they cannot provide messages, run records, recovery authority, JSON,
  paths, approvals, grants, or provider state.
- `captureCheckpoint` projects the complete committed bounded Session context,
  Core-observed terminal run references, context boundaries, and an active run
  marker into the existing sealed schema-v1 checkpoint. In-flight tool calls
  and the in-flight instruction are not fabricated; interrupted checkpoints
  explicitly carry `evidence_unavailable`.
- `readSessionCheckpointReplay` remains a separate inspection-only API.
  `ContextResumeCore` never treats replay output as authority.
- The renderer-safe command contract accepts only opaque project/grant/session/
  checkpoint/candidate/run IDs, an integrity digest used as a stale binding,
  explicit confirmation, and a fresh bounded instruction. It accepts no path,
  `cwd`, checkpoint JSON, tool call, provider state, approval, grant token, or
  storage location.

## Executable resume

`resume_checkpoint` is a distinct mutation:

1. Strictly decode the schema-v1 command and require `confirmed: true` plus a
   non-empty fresh instruction.
2. Revalidate the current workspace grant before and after loading the sealed
   checkpoint.
3. Match the complete project/session/checkpoint/digest/candidate/source-run
   binding.
4. Allocate a new run ID before model execution; old run IDs are forbidden.
5. Restore only bounded user/assistant text and context-boundary evidence.
   Tool messages/calls, provider continuation state, approvals, workspace
   grants, and process-local recovery authority are never restored.
6. Create a fresh approval session and force `allowSessionGrants: false`.
7. Revalidate the current workspace/grant before execution, expose the same
   callback to the trusted agent/tool factory for per-tool validation, and
   revalidate again before returning.
8. Inject the Core-owned re-read/revalidate/no-replay directive and run only
   the new instruction.
9. Seal a mandatory safety-successor checkpoint after the attempt settles.
   Only the latest checkpoint for a Session may authorize recovery, so a
   committed successor consumes the source attempt while retaining it for
   read-only replay. This applies to a settled failure too; if successor
   capture itself fails, any retry still needs a new explicit confirmation,
   fresh instruction/approval, and current-state revalidation.

The returned projection contains run linkage and fixed negative authority
facts, not raw model/tool output. A Host integration must route normal events
through the existing safe event stream.

## Shared settings

`FileSharedSettingsStore` owns a single schema-v1 business settings document:

- context message and byte budgets may only narrow the existing Core hard
  bounds;
- `checkpointOnTerminal` controls ordinary Host terminal auto-capture only;
  it cannot disable the mandatory recovery safety-successor checkpoint;
- tool policy, approvals, provider configuration, paths, workspace grants,
  credentials, renderer display preferences, and permission expansion are not
  schema fields;
- v0 has one explicit bounded migration to v1;
- unknown future versions return safe defaults in non-writable
  `migration_required` state;
- malformed current data returns safe defaults without retaining partial
  values;
- same-Host concurrent windows use revision compare-and-swap behind one
  in-process write barrier; stale writers receive `SETTINGS_CONFLICT`;
- writes use a mode-0600 same-directory temp, file fsync, atomic rename, and
  directory fsync. Open rejects lexical root symlinks and performs a bounded
  fail-closed cleanup of safe abandoned temp files. Post-commit failure is
  reported with `committed: true`.

The parent trusted Host/grant-store owner lock excludes a second Host. This
settings store does not invent an independent renderer storage path.

## Session deletion

`delete_session` requires exact opaque project/grant/session binding, explicit
confirmation, an idle attached Session, and grant revalidation both before
listing and immediately before deletion. A Core-owned idle execution lease
prevents a caller holding the trusted Session object from starting a run
during awaited deletion phases. Core serializes deletion with capture and
resume, deletes every exact-session checkpoint, clears the in-memory Session,
and removes its listener. Partial deletion is reported as `DELETE_PARTIAL`
with a bounded committed count.

Resume setup and attachment use short Core lifecycle barriers; model/tool work
runs outside the global barrier under a per-Session reservation and
`AbortController`. `close()` can therefore abort active recovery and clean
reservations instead of waiting indefinitely for the global mutation lock.

## Product wiring

- `createLocalGuiHostResources` opens one fixed private checkpoint store and
  shares it with `ContextResumeCore` and the non-owning read-only replay
  catalog. A separate fixed private settings child is never renderer-chosen or
  projected.
- Every new Host Session attaches before it is exposed. Ordinary terminal
  capture follows the current Core setting; shutdown records an active
  crash-boundary before abort. Capture failure never fabricates durable
  evidence.
- Recovery creates its Session, fresh approval manager, controller, and run in
  Core. A trusted object-only callback registers that same Session in the
  existing GUI event/approval runtime before execution; renderer JSON cannot
  construct or replace it.
- Browser state exposes exact shared settings, blocked opaque candidates,
  explicit fresh instruction and confirmation, and separately confirmed
  deletion. Read-only replay stays a distinct API and source of reviewable
  saved-session metadata.
- Loopback HTTP reuses the existing exact Host/Origin/content-type/HttpOnly
  capability and body bounds at `/api/context-resume`. Electron adds one fixed
  sender-bound, bounded fifth invoke route. Neither route is generic.
- `ContextResumeTuiAdapter` and `runContextResumeTuiFlow` use the same Core
  command contract and require an explicit candidate, fresh instruction, and
  exact `RESUME` token. They do not silently enable the live MiniMax host.
- Renderer and TUI projections receive no storage path, checkpoint JSON, raw
  tool IO, provider state, old approval, reusable grant, or environment data.
  Resume still uses a new run, `allowSessionGrants: false`, and mandatory
  successor checkpoint.
- Export/download remains a separate Core/Host contract and product-wiring
  Action.
