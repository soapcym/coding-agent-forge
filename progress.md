# Session Progress Log

## Action 11 Terminal Event Streaming — 2026-07-28

- Status: done; independent final review found no remaining P0/P1/P2.
- Added bounded, failure-isolated plain/JSON terminal rendering for the safe
  `AgentEvent` stream, including drain backpressure, cancellable cleanup and
  control/bidi-character visibility.
- Final `./init.sh`: pass — 15 files / 229 deterministic offline tests and
  the FakeModel demo; no MiniMax or network call.

## Action 14 Bounded Read-only Context and Repo Map — 2026-07-28

- Status: done; independent final safety review found no remaining P0/P1/P2
  after review-driven fixes.
- Added a versioned deterministic Repo Map with canonical workspace identity,
  sorted directory/file metadata, SHA-256 content signals, lightweight
  language/symbol/dependency extraction, and no stored full file content.
- Hard limits cover traversal, depth, directories, files, per-file/aggregate
  reads, symbols, dependencies, and the complete serialized map.
- Observable summaries report skip categories, truncation reasons, omitted
  lower bounds, reuse counts, and an explicit fallback to Action 2
  `list_files` / `read_file` / `search_code`.
- Layered `.gitignore`, protected credential paths, symlinks, non-regular files,
  oversized/binary/invalid-UTF-8 content, and workspace escapes fail closed.
- Context selection records map source/snapshot, match reasons, budgets,
  omitted count, and the requirement to re-read current source before acting.
- `RepoMapCache` is process-local and read-only. It reuses only content-hash
  matches and supports explicit relative-path invalidation; persistence and
  automatic write-tool integration are intentionally deferred.
- Existing AgentSession, permissions, streaming/event rendering, tool
  registration, and provider paths are unchanged. No MiniMax or network call
  was made.
- Review-driven fixes closed bounded file/directory growth, layered
  fail-closed ignore semantics, protected-policy parity, limit-aware reuse,
  mutable cache aliasing, full selection output budgeting, and capability-honest
  fallback semantics.
- Final focused evidence: Node 20.19.5 typecheck passed; Repo Map +
  AgentSession + Action 2 suites passed 3 files / 61 tests.
- Final `./init.sh`: pass — typecheck, 15 files / 229 deterministic offline
  tests, and the FakeModel demo. `git diff --check` also passed.

## Action 10 Shared AgentSession and AgentEvent Core — 2026-07-28

- Status: done; independent read-only review found no remaining P0/P1/P2
  blocker after review-driven fixes.
- Added a process-local `AgentSession` that owns session ID, multi-turn messages,
  private provider continuation state, `idle`/`running` state, reset/new, one
  active run, deterministic whole-turn context eviction, and boundary records.
- Added provider-neutral `AgentEvent` lifecycle projection. It excludes task and
  request messages, provider state, headers, tool inputs/outputs, and raw
  errors; bounded assistant text receives conservative credential redaction.
- Extended the existing AgentLoop compatibly with optional prior context,
  caller-selected run ID, a non-throwing observer, and model-level AbortSignal
  propagation. Existing `run(task)` and Action 6 trajectory behavior remain.
- CLI default remains offline repeating FakeModel and now uses Session for
  consecutive tasks. `reset` clears context under the same ID; `new` allocates
  another process-local ID.
- Cancellation is cooperative. Model/tool adapters receive the same signal and
  cancelled runs do not commit partial history. In-process work that ignores
  AbortSignal cannot be killed and keeps the Session running until it settles.
- Baseline `./init.sh`: pass under Node 20.19.5, 12 files / 185 tests.
- Final focused gate: 5 files / 72 tests pass.
- Final TypeScript check: pass.
- Final full suite: 13 files / 203 deterministic tests pass.
- Final `./init.sh`: pass, including check, 203 tests, and offline FakeModel demo.
- `git diff --check`: pass.
- Review-driven fixes covered provider-controlled tool event metadata, stable
  error-code allowlisting, legacy stopOnAbort=false cancellation feedback,
  honest unsupported CLI new-session handling, opaque BigInt/circular provider
  state budgeting, byte/combined/tool-turn boundaries, concurrent state
  exclusion, and idle-before-terminal-event ordering.
- No `.env`, network, MiniMax, commit, or push was used.

## Action 8 + Action 9 Local Main Integration — 2026-07-28

- Action 8 was committed in its detached worktree and cherry-picked first,
  followed by the independent Action 9 CLI commit.
- Action 8 adds the offline edit-protocol ablation framework; real MiniMax
  ablation remains unimplemented and unauthorized.
- Action 9 adds a process-local interactive CLI with a FakeModel-only standalone
  entrypoint, injected runner/terminal ports, bounded output, and Ctrl+C
  cancellation.
- `TUI_ROADMAP.md` and `GUI_ROADMAP.md` are tracked planning documents.
- No `.env`, trajectory, generated report, or ignored `local-notes` content is
  part of the integration commits.

## Action 8 Offline Edit-Protocol Ablation — 2026-07-27

- Status: offline framework done; real MiniMax ablation not authorized or run.
- Added a fixed Action 7 matrix for `patch-only`, `search-replace-only`, and
  `write-file-only`, with a common-task primary comparison and explicit N/A
  cells for unsupported file creation.
- Added seeded deterministic AgentLoop/FakeModel end-to-end runs, raw
  schema-versioned reports, provenance and fixture/tool/task/response
  fingerprints, aggregate JSON/Markdown, atomic no-overwrite publication, and
  a fail-closed live-plan validator with no live adapter.
- Metrics cover task success, edit attempts/failures, recovery, Agent steps,
  model-call attempts, input/output/total token availability, wall-clock
  duration, same-file and extra-path collateral changes, and stop reasons.
- Canonical ignored artifact:
  `reports/generated/action-8/action-8-offline-baseline-v1/` — 39 files,
  36 raw cells, 32 applicable, 4 N/A, about 268 KiB.
- Common-task FakeModel result per profile: 10/10 success; 5/15 edit failures;
  5/5 recovered; average 2.5 steps/model calls and 1.5 edits; 0/10 unexpected
  changes; 2,500 input + 1,000 output = 3,500 total scripted tokens.
- Independent read-only review found four P1 gaps. All were addressed: live
  config allowlisting/no secret echo, experiment-ID containment, provenance
  and seeded reproducibility evidence, and same-file collateral-change grading.
  P2 model-call accounting, report atomicity, Markdown completeness, and schema
  constraints were also improved.
- Final verification: Node 20.19.5 typecheck passed; focused Action 7+8 passed
  2 files / 23 tests; full suite passed 11 files / 177 tests; `./init.sh`
  passed check, all 177 tests, and the FakeModel demo; default live plan
  rejected before reading its config.
- One sandbox-only `tsx` CLI IPC attempt returned `EPERM`; the same Node 20 run
  succeeded with `node --import tsx`, which does not create that IPC socket.

## Action 7 Worktree Update — 2026-07-27

- Status: Action 7 Evaluation Harness complete and integrated after Action 6.
- Added six public offline tasks with separate hidden checks and isolated base
  fixtures.
- Added `EvaluationAgent` adapter boundary, per-run temporary workspace copying,
  deterministic file/JSON/diff grading, explicit step/time/token reporting,
  sorted hashed workspace diffs, stable JSON reports, and
  cleanup-on-pass/retain-on-failure behavior.
- Kept Action 6 trajectory/replay decoupled through optional
  `trajectory.reference` / `trajectory.summary` fields.
- Final evidence: Node 20.19.5 typecheck passed; 1 file / 14 focused Action 7
  tests passed; the full suite and `./init.sh` passed with 7 files / 83 offline
  tests plus the FakeModel demo.
- Independent read-only review found no remaining blocker. Its health-string
  false-positive finding was fixed with an exact status line and negative test;
  configuration graders now also reject unexpected JSON keys.
- Environment note: offline npm cache was incomplete, so this worktree uses the
  complete dependency tree from the same baseline in the main workspace through
  an ignored local `node_modules` symlink. No network or live API was used.
- Integration preserved the published Action 4A/4B tools and the integrated
  Action 6 trajectory/replay contracts; no uncommitted worktree was copied.
- Residual boundary: an in-process adapter cannot hard-kill an agent that ignores
  cancellation. The runner waits a bounded grace period, marks evidence
  `incomplete_agent_active`, skips the racing snapshot, and retains the
  workspace. Live evaluation needs a future subprocess adapter.

## Current State

**Last Updated:** 2026-07-28
**Session ID:** Action 11 terminal event streaming renderer
**Active Feature:** None — Action 11 is complete locally; commit/push not authorized

## Completed Actions

- [x] Action 0: repository harness and TypeScript setup
- [x] Action 1: deterministic AgentLoop, FakeModel, ToolRegistry, and trajectory sinks
- [x] Action 2: bounded read-only filesystem and code-search tools
- [x] Action 3: fail-closed shell runtime with exact read-only command tuples
- [x] Action 4A: exact controlled `apply_patch` baseline
- [x] Action 4B: exact `search_replace` and explicit `write_file` create/overwrite
- [x] Action 5: MiniMax adapter with secret-safe offline coverage
- [x] Action 6: versioned trajectory lifecycle, workspace diff summaries, and read-only replay
- [x] Action 7: isolated offline evaluation fixtures, deterministic graders, budgets, and reports
- [x] Action 8: offline edit-protocol matrix, runs, raw/aggregate reports, and live authorization gate
- [x] Action 9: interactive process-local CLI with FakeModel default and cancellable runner boundary
- [x] Action 10: shared multi-turn AgentSession, safe AgentEvent stream, context boundary, and cancellation protocol
- [x] Action 11: safe plain/JSON terminal event streaming, bounded backpressure, and failure-isolated cleanup

## Action 4 Evidence

- Action 4A focused verification: 2 files / 43 tests.
- Action 4A standard gate: typecheck, 7 files / 107 tests, FakeModel demo.
- Action 4B focused verification: 1 file / 34 tests.
- Action 4A + 4B + AgentLoop: 3 files / 77 tests.
- Action 4B standard gate: typecheck, 8 files / 141 tests, FakeModel demo.
- Independent Action 4B review found no P0/P1/P2 blockers after fixes.
- Action 4A and Action 4B were published as separate commits on `main`.

## Action 6 Contract

- Schema version 1 lifecycle: `run_started` → contiguous `step` records → `run_finished`.
- Explicit `completed`, `max_steps`, `failed`, and `cancelled` stop reasons.
- Provider-neutral request snapshots; local response state may retain provider reasoning/signatures.
- Bounded schema-preserving JSONL serialization with explicit truncation metadata.
- Normalized secret-field redaction without claiming arbitrary natural-language secret scanning.
- Generic workspace diff is fail-closed `unconfigured/unavailable`.
- Read-only hosts may explicitly declare `unchanged`.
- Write-capable hosts must inject content-free before/after path, byte-size, and SHA-256 snapshots.
- Replay parses and validates only; it never calls a model, executes a tool, or mutates a workspace.

## Action 6 Pre-integration Evidence

| Check | Result |
|---|---|
| Focused Action 6 + AgentLoop | Pass — 2 files / 18 tests |
| TypeScript | Pass |
| Full offline tests in isolated worktree | Pass — 7 files / 82 tests |
| `./init.sh` in isolated worktree | Pass |
| Replay CLI | Pass — complete 4-record timeline, no issues |
| Independent read-only review | Findings addressed |

## Integrated Action 6 + 7 Evidence

| Check | Result |
|---|---|
| Action 7 focused | Pass — 1 file / 15 tests |
| TypeScript | Pass |
| Full deterministic suite | Pass — 10 files / 169 tests |
| `./init.sh` | Pass — check, 169 tests, FakeModel demo |
| Diff hygiene | Pass |

## Integration Decisions

- Preserve Action 4A/4B write-tool contracts and serial ToolRegistry behavior.
- Merge Action 6 AgentLoop lifecycle/trajectory changes around the existing structured tool errors.
- Keep `apply_patch`, `search_replace`, and `write_file` exports alongside replay exports.
- Keep trajectories ignored and local.
- A trace is evidence, not task correctness; Action 7 supplies independent deterministic graders.
- Context/resume consumption remains future shared-Core work and is not part of
  the completed Action 8 edit-protocol experiment.

## Risks / Boundaries

- Default shell may select Node 18; use `.nvmrc` / Node 20.19.5.
- Node pathname APIs do not provide descriptor-relative elimination of malicious parent replacement races.
- Action 4A multi-file visibility is not process-crash atomic.
- Action 4B does not claim containing-directory fsync durability or ACL/xattr preservation.
- Write serialization is scoped to one ToolRegistry/AgentLoop batch.
- Provider state and arbitrary task/model/tool text may remain sensitive; ignored trajectories must stay local.
- Workspace diff summaries are content-free and cannot independently prove task correctness.

## Next Step

1. Review the uncommitted Action 11 boundary.
2. Keep Action 12 approval, Action 13 tool-policy expansion, provider token
   streaming, fullscreen TUI, persistent resume, and real MiniMax calls outside
   this Action.
3. Do not commit, merge, or push without separate user confirmation.
