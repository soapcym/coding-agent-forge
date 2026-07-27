# Session Handoff

## Current Objective

- Goal: Complete Action 4B with controlled exact search/replace and explicit whole-file writes while preserving Action 4A for comparison.
- Current status: Action 4B complete and verified; paused for user review.
- Branch / commit: `main`; Action 4A and Action 4B are separated into consecutive reviewable commits.

## Completed This Session

- [x] Repository harness scaffolded
- [x] TypeScript and Node.js direction selected
- [x] Minimum Agent Loop verified
- [x] MiniMax TypeScript SDK adapter implemented
- [x] Provider thinking/tool state preserved across turns
- [x] Secret-safe config, live probe, and live demo implemented
- [x] One bounded live-provider connectivity validation completed
- [x] Real two-step Tool Call loop completed
- [x] Secret absence verified in the live trajectory
- [x] Logical `requestMessages` snapshot added to every trajectory step
- [x] Provider thinking/signature state excluded from request snapshots but retained in local model responses
- [x] Public `list_files`, `read_file`, and `search_code` tool contracts added
- [x] Relative and absolute-inside-workspace input paths supported with workspace-relative output normalization
- [x] Workspace boundary, static symlink escape, UTF-8, structured error, and explicit limit handling added
- [x] Recursive traversal bounded independently from returned results
- [x] FakeModel demo now performs a real README code search and records the JSONL loop
- [x] Direct `shell: false` runtime, exact fixed-system `pwd`/`ls` policy, and cwd containment added
- [x] Timeout and AbortSignal cancellation terminate the POSIX process group
- [x] AgentLoop forwards cancellation to the tool boundary
- [x] Captured and serialized output are hard-bounded with invalid UTF-8 loss marked
- [x] Command failures map to structured ToolRegistry and AgentLoop observations
- [x] Strict existing-file unified-diff `apply_patch` tool implemented
- [x] Workspace/protected-path containment and all-component symlink rejection implemented
- [x] All-file prevalidation, bounded staging, hard-link backups, rollback, and structured recovery errors implemented
- [x] Tool-call batches containing writes execute serially, including surrounding reads
- [x] FakeModel conflict feedback, re-read, and exact retry covered deterministically
- [x] Action 4A remains the unchanged unified-diff comparison baseline
- [x] Exact literal `search_replace` implemented with default uniqueness and explicit exact multi-match counts
- [x] Whole-file `write_file` implemented with mandatory no-clobber `create` or existing-only `overwrite`
- [x] Shared workspace/protected path, no-symlink, regular UTF-8, size, output, and mode protections implemented
- [x] Atomic single-file rename/hard-link commits and explicit pre/post-commit cleanup failure semantics implemented
- [x] Structured FakeModel recovery and multiple-write serialization covered offline

## Verification Evidence

| Check | Command | Result | Notes |
|---|---|---|---|
| Type check | `npm run check` | Pass | TypeScript 7.0.2 |
| Unit tests | `npm test` | Pass | 5 files / 41 tests |
| Action 2 focused | verbose Vitest for filesystem + AgentLoop | Pass | 2 files / 35 tests; inside absolute accepted, outside absolute and symlink escapes rejected |
| Demo | `npm run demo` | Pass | `search_code` found README; completed in 2 steps |
| Standard gate | `./init.sh` | Pass | Type check, all offline tests, and demo |
| Action 3 focused | verbose Vitest for `shell-runtime.test.ts` | Pass | 28 deterministic tests |
| Action 3 full | `npm test` | Pass | 6 files / 69 tests |
| Action 3 standard gate | `./init.sh` | Pass | Type check, 69 offline tests, FakeModel demo |
| Action 4A focused | Vitest for apply_patch + AgentLoop | Pass | 2 files / 43 tests |
| Action 4A full | `npm test` | Pass | 7 files / 107 deterministic offline tests |
| Action 4A standard gate | `./init.sh` | Pass | Node 20.19.5, type check, 107 tests, FakeModel demo |
| Action 4B focused | `npx vitest run tests/controlled-edit-tools.test.ts --reporter=verbose` | Pass | 1 file / 34 deterministic tests |
| Action 4B type check | `npm run check` | Pass | TypeScript check clean |
| Action 4A + 4B + AgentLoop focused | focused Vitest command | Pass | 3 files / 77 deterministic tests |
| Action 4B full | `npm test` | Pass | 8 files / 141 deterministic offline tests |
| Action 4B standard gate | `./init.sh` | Pass | Node 20.19.5, check, 141 tests, FakeModel demo |
| Action 4B independent review | read-only reviewer | Pass | No P0/P1/P2 blockers after fixes |
| Diff hygiene | `git diff --check` | Pass | No whitespace errors |
| JSONL contract | focused offline test | Pass | Requests are sanitized; model responses retain provider state |
| Harness structure | `validate-harness.mjs` | Pass | 100/100 |
| Live probe | `npm run probe:live` | Pass | Model available |
| Live Tool Loop | `npm run demo:live` | Pass | Echo call, 2 steps |

## Files Changed

- Trajectory observability and Action 2 changes are committed on `main`.
- Action 2 includes `src/tools/filesystem-tools.ts`, `src/tools/tool-error.ts`, `src/tools/tool-registry.ts`, `src/index.ts`, `src/demo.ts`, `tests/filesystem-tools.test.ts`, and their associated type, test, and documentation updates.
- Action 3 is uncommitted and includes `src/runtime/shell-runtime.ts`, `src/tools/shell-tool.ts`, cancellation plumbing, public exports, deterministic tests, and state/documentation updates.
- Action 4A commit includes `src/tools/apply-patch-tool.ts`, serial ToolRegistry/AgentLoop plumbing, structured error details, deterministic tests, and documentation/state updates.
- Action 4B is a separate additive commit: `src/tools/controlled-edit-tools.ts`, `tests/controlled-edit-tools.test.ts`, new structured edit errors/exports, README comparison, and explicit 4A/4B feature-state entries.

## Decisions Made

- FakeModel remains a permanent deterministic test double.
- A real provider will implement the same `ModelAdapter`.
- MiniMax China endpoint is the configured default; no automatic international fallback.
- Provider continuation state remains available in memory and is persisted under `modelResponse.providerState` for local learning/replay.
- JSONL trajectories may contain model reasoning and signatures; keep them ignored, local, and unshared.
- Action 2 is read-only: no shell, write, delete, patch, network, or live-model tool was added.
- Filesystem tools use lexical checks, `realpath`, operation-time revalidation, `O_NOFOLLOW` file opens, and independent traversal budgets.
- Command policy is fail-closed: only exact no-path `pwd`/`ls` tuples from fixed system paths are accepted.
- Command execution never invokes a shell; POSIX timeout/cancel targets the process group.
- Action 4A edits only existing regular UTF-8 files through exact unified diffs; it does not implement search/replace or whole-file writes.
- Patch validation is all-file and write-free; commit uses sequential per-file rename with rollback for caught errors.
- `PATCH_WRITE_FAILED` means rollback completed; `PATCH_RECOVERY_FAILED` reports unrecovered/recovered/unchanged paths and actual retained backups.
- Action 4B matching is literal, case-sensitive, and non-overlapping; default requires one occurrence, while `expectedOccurrences` must equal the complete observed count.
- `write_file` is never an upsert: create refuses existing targets and overwrite refuses missing targets.
- Overwrite visibility is one atomic rename; create uses a no-clobber hard link. Pre-commit failure leaves the target unchanged, while cleanup ambiguity is exposed as `EDIT_RECOVERY_FAILED`.

## Blockers / Risks

- Default PATH selects Node 18; project requires Node 20+.
- Live success is a single-run integration result, not a reliability benchmark.
- Directory traversal is protected against normal and static symlink escapes, but is not claimed race-free against concurrent parent-directory replacement because Node's directory APIs are not descriptor-relative here.
- Command cwd containment has the same `realpath → stat → operation` parent-replacement TOCTOU limitation.
- A descendant that deliberately creates a new session can escape a POSIX process group.
- Multi-file patch application is not process-crash-atomic and retains the pathname TOCTOU limit documented for Node filesystem APIs.
- Ordinary POSIX `rwx` bits are preserved; special-mode targets are rejected, and inode-specific ACLs/extended attributes are not guaranteed across replacement.
- Action 4B single-file commits are visibility-atomic but do not claim directory-fsync power-loss durability.
- Final path revalidation cannot eliminate malicious concurrent parent replacement with Node pathname APIs.
- Serial execution is per ToolRegistry/AgentLoop batch; separate concurrent AgentLoop instances can still race and must rely on conflict/no-clobber behavior.

## Next Session Startup

1. Read `AGENTS.md`.
2. Read `feature_list.json` and `progress.md`.
3. Review this handoff.
4. Run `./init.sh` or the documented verification command before editing.

## Recommended Next Step

- Review Action 4A versus Action 4B behavior and evidence before separately authorizing Action 6.
