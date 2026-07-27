# Session Handoff

## Current Objective

- Goal: Add a minimal controlled Shell Runtime with an exact read-only command policy.
- Current status: Action 3 complete and verified; paused for review.
- Branch / commit: `main`; Action 3 changes are local and uncommitted.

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
| JSONL contract | focused offline test | Pass | Requests are sanitized; model responses retain provider state |
| Harness structure | `validate-harness.mjs` | Pass | 100/100 |
| Live probe | `npm run probe:live` | Pass | Model available |
| Live Tool Loop | `npm run demo:live` | Pass | Echo call, 2 steps |

## Files Changed

- Trajectory observability and Action 2 changes are committed on `main`.
- Action 2 includes `src/tools/filesystem-tools.ts`, `src/tools/tool-error.ts`, `src/tools/tool-registry.ts`, `src/index.ts`, `src/demo.ts`, `tests/filesystem-tools.test.ts`, and their associated type, test, and documentation updates.
- Action 3 is uncommitted and includes `src/runtime/shell-runtime.ts`, `src/tools/shell-tool.ts`, cancellation plumbing, public exports, deterministic tests, and state/documentation updates.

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

## Blockers / Risks

- Default PATH selects Node 18; project requires Node 20+.
- Live success is a single-run integration result, not a reliability benchmark.
- Directory traversal is protected against normal and static symlink escapes, but is not claimed race-free against concurrent parent-directory replacement because Node's directory APIs are not descriptor-relative here.
- Command cwd containment has the same `realpath → stat → operation` parent-replacement TOCTOU limitation.
- A descendant that deliberately creates a new session can escape a POSIX process group.

## Next Session Startup

1. Read `AGENTS.md`.
2. Read `feature_list.json` and `progress.md`.
3. Review this handoff.
4. Run `./init.sh` or the documented verification command before editing.

## Recommended Next Step

- Review Action 3 policy tuples, lifecycle, containment, bounds, and focused tests before authorizing Action 4.
