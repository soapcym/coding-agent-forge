# Session Progress Log

## Current State

**Last Updated:** 2026-07-27
**Session ID:** Action 4B controlled direct editing
**Active Feature:** None - Action 4B complete and paused for user review

## Status

### What's Done

- [x] Created the five-subsystem repository harness
- [x] Selected TypeScript with Node.js 20 as the first implementation
- [x] Preserved a provider-neutral `ModelAdapter` boundary
- [x] Implemented FakeModel, ToolRegistry, EchoTool, AgentLoop, and trajectory sinks
- [x] Verified normal completion, unknown-tool recovery, max-step termination, and model failure
- [x] Added MiniMax Anthropic-compatible TypeScript SDK adapter
- [x] Preserved complete Anthropic thinking/text/tool_use blocks across tool turns
- [x] Added secret-safe `.env.example`, `/v1/models` probe, and live Agent demo
- [x] Verified endpoint, headers, payload mapping, tool_result mapping, and provider-state continuation with HTTP mocks
- [x] Completed one bounded live-provider connectivity validation
- [x] Confirmed `MiniMax-M2.5` is available to the local configuration
- [x] Completed a real two-step `echo` Tool Call loop
- [x] Confirmed the live trajectory does not contain the API key
- [x] Added provider-neutral `requestMessages` snapshots to every trajectory step
- [x] Retained complete provider response state under local `modelResponse.providerState`
- [x] Kept API keys and request headers outside trajectories
- [x] Added public `list_files`, `read_file`, and `search_code` tools
- [x] Accepted relative and absolute-inside-workspace paths while enforcing `ToolContext.cwd` containment
- [x] Rejected lexical traversal and static symlink escapes with operation-time revalidation
- [x] Added structured tool error codes and AgentLoop `role: "tool"` error feedback
- [x] Added explicit read/output, result, file, and visited-entry budgets
- [x] Added fatal UTF-8 validation for reads and bounded skip accounting for search
- [x] Replaced the echo-only demo with an actual offline `search_code` + JSONL loop
- [x] Added direct process execution with `shell: false`
- [x] Added a fail-closed exact read-only policy for fixed-system `pwd` and `ls` variants
- [x] Enforced workspace-contained cwd for relative, absolute, and symlink inputs
- [x] Added timeout and AbortSignal cancellation with POSIX process-group termination
- [x] Forwarded `AgentLoop.run(..., { signal })` through `ToolContext`
- [x] Hard-bounded captured and serialized stdout/stderr, including invalid UTF-8 handling
- [x] Added structured command policy, timeout, cancellation, and startup errors
- [x] Added deterministic negative-policy, process-tree, output, cwd, ToolRegistry, and AgentLoop tests
- [x] Added a strict `apply_patch` tool for existing UTF-8 regular files
- [x] Added workspace containment, all-component symlink rejection, protected paths, and explicit patch/file/hunk/write limits
- [x] Added all-file in-memory validation before staging, same-directory temporary files, hard-link backups, rollback, and structured recovery details
- [x] Added serial tool-call barriers and structured JSON errors visible to FakeModel
- [x] Preserved final-newline state and ordinary POSIX `rwx` bits; rejected special-mode targets before writing
- [x] Added deterministic conflict, rejection, bounds, multi-file rollback, rollback-failure, AgentLoop retry, and concurrency tests
- [x] Preserved `apply_patch` as the explicit Action 4A baseline
- [x] Added serial `search_replace` with exact literal, non-overlapping match-count semantics
- [x] Added serial `write_file` with explicit `create` versus `overwrite` modes
- [x] Reused workspace, protected-path, regular-file, no-symlink, UTF-8/NUL, special-mode, and byte-bound protections
- [x] Added atomic single-file rename/no-clobber create commits and structured failure/recovery details
- [x] Added deterministic Action 4B success, missing, ambiguity, count, boundary, encoding, atomic failure, AgentLoop, and write-serialization tests

### What's In Progress

- [ ] User review of Action 4A versus Action 4B
  - Details: Compare exact diff editing with exact search/replace and explicit whole-file create/overwrite
  - Blockers: None

### What's Next

1. Review Action 4A versus Action 4B contracts and evidence with the user
2. Keep Actions 0/1/2/5 and public Git history intact
3. Do not start Action 6 until separately authorized

## Blockers / Risks

- [ ] Default shell resolves Node 18 from DevEco Studio; use Node 20.19.5 via `.nvmrc`
- [ ] One successful live run is not a reliability benchmark; repeated task-set evaluation is deferred to Action 6
- [ ] Path checks revalidate immediately before operations and file opens use `O_NOFOLLOW`, but Node path APIs cannot provide fully race-free descriptor-relative traversal if an attacker concurrently replaces parent directories
- [ ] Command cwd uses `realpath → stat → spawn`; Node cannot provide descriptor-relative cwd to eliminate a concurrent parent-replacement race
- [ ] POSIX process groups cover ordinary descendants, but a child that deliberately creates a new session can escape the group
- [ ] Multi-file patch commit is sequential per-file rename with rollback for caught errors; it is not process-crash-atomic
- [ ] Patch path checks are revalidated and final opens do not follow symlinks, but Node pathname APIs cannot eliminate concurrent parent replacement
- [ ] Ordinary POSIX `rwx` bits are preserved; special-mode targets are rejected, and inode-specific ACLs/extended attributes are not guaranteed across replacement
- [ ] Action 4B commits are atomic for single-file visibility, but containing directories are not fsynced, so power-loss durability is not claimed
- [ ] Action 4B revalidates and re-reads immediately before commit, but Node pathname APIs cannot eliminate a malicious final-check-to-operation race
- [ ] Write serialization is scoped to one `ToolRegistry.executeCalls` / AgentLoop batch; separate AgentLoop instances can still race and rely on conflict/no-clobber detection

## Decisions Made

- **Keep FakeModel after adding a real model**: deterministic unit tests must not depend on network, cost, or model randomness
  - Context: Agent control-flow correctness and live-model quality are different test layers
  - Alternatives considered: Calling a live model in every test; rejected as nondeterministic and costly
- **Use TypeScript for the core**: balance product-level types and fast iteration
  - Context: The target portfolio emphasizes a Coding Agent CLI/Runtime
  - Alternatives considered: Python for fastest eval iteration; Rust for production runtime
- **Preserve provider continuation state**: keep the full Anthropic assistant content list on internal assistant messages
  - Context: MiniMax requires thinking/text/tool_use blocks to be replayed in multi-turn tool calls
  - Alternatives considered: reconstructing only text and tool calls; rejected because it loses signed thinking state
- **No automatic regional failover**: do not send a China-issued key to the international endpoint automatically
  - Context: endpoint choice is tied to the issuing platform, not merely the caller's location
  - Alternatives considered: retrying `.io` after `.com`; rejected until the user confirms key scope
- **Keep Action 2 strictly read-only**: register only listing, reading, and literal code search
  - Context: shell, write, delete, patch, network, and live-model behavior belong to other action boundaries
  - Alternatives considered: wrapping `rg` or shell commands; rejected to keep permissions and limits explicit
- **Bound and revalidate every filesystem path**: combine lexical containment, `realpath`, operation-time revalidation, non-following file opens, and traversal budgets
  - Context: a returned-entry limit alone does not bound recursive discovery, and one initial path check does not cover later operations
  - Alternatives considered: claiming race-free containment; rejected because this Node implementation is not descriptor-relative for directory traversal
- **Keep the command policy exact and intentionally small**: permit only fixed-system `pwd` and no-path `ls` tuples
  - Context: program-name allowlists for git, npm, rg, and path-taking tools allow writes, indirect execution, or workspace escapes through arguments and configuration
  - Alternatives considered: broad per-program allowlists; rejected because they are not demonstrably read-only
- **Use process groups for cancellation**: direct spawn remains shell-free, while timeout/cancel sends SIGTERM then bounded SIGKILL escalation to the POSIX group
  - Context: killing only the direct child can leave ordinary descendants running
  - Alternatives considered: direct PID-only termination; rejected after deterministic descendant coverage
- **Keep Action 4A patch-only and exact**: accept existing-file unified diffs with exact offsets/context and reject creation, deletion, rename, mode syntax, fuzz, search/replace, and whole-file writes
  - Context: the first write-capable tool needs a narrow, testable contract and explicit recovery behavior
  - Alternatives considered: broader Git patch parsing or multiple edit protocols; deferred for separate comparison work
- **Use fail-closed serial barriers for writes**: any model tool-call batch containing a serial tool executes fully in call order
  - Context: read/write overlap can invalidate preconditions even when two patch calls are mutually excluded
  - Alternatives considered: a patch-only mutex; rejected because reads could still cross the write boundary
- **Split Action 4 into explicit 4A and 4B protocols**: keep unified diff as the baseline and add direct editing without broadening `apply_patch`
  - Context: later ablation needs distinct contracts and evidence rather than one ambiguous completed Action
  - Alternatives considered: folding every edit mode into `apply_patch`; rejected because it obscures preconditions and failure semantics
- **Require explicit whole-file intent**: `write_file.mode` is always `create` or `overwrite`; create is no-clobber and overwrite never creates
  - Context: implicit upsert semantics can destroy an unexpected existing file or silently create a typo path
  - Alternatives considered: one implicit upsert operation; rejected as ambiguous

## Files Modified This Session

- `AGENTS.md`, `feature_list.json`, `progress.md`, `session-handoff.md`, `init.sh`
- TypeScript/npm configuration and lockfile
- `src/` minimum Agent implementation
- `tests/agent-loop.test.ts`
- MiniMax live config, SDK adapter, probe, live demo, and offline tests
- `reports/action-5-live-validation.md`
- `README.md`
- `src/core/types.ts`, `src/agent/agent-loop.ts`, and focused trajectory test
- `src/tools/filesystem-tools.ts`, `src/tools/tool-error.ts`, `src/tools/tool-registry.ts`, and `src/index.ts`
- `src/demo.ts` and `tests/filesystem-tools.test.ts`
- `src/runtime/shell-runtime.ts`, `src/tools/shell-tool.ts`, `src/tools/tool.ts`, and `src/agent/agent-loop.ts`
- `tests/shell-runtime.test.ts` and Action 3 documentation/state artifacts
- `src/tools/apply-patch-tool.ts`, serial ToolRegistry/AgentLoop plumbing, structured error details, public exports, and README contract
- `tests/apply-patch-tool.test.ts` plus updated structured-error assertions in existing AgentLoop/filesystem/shell tests
- `src/tools/controlled-edit-tools.ts`, Action 4B error codes, public exports, and README comparison contract
- `tests/controlled-edit-tools.test.ts` and Action 4A/4B state split

## Evidence of Completion

- [x] Tests pass: `npm test` — 4 files, 11 tests passed
- [x] Type check clean: `npm run check`
- [x] Manual verification: `npm run demo` — status `completed`, 2 model steps
- [x] JSONL contract: `requestMessages` excludes provider state; `modelResponse.providerState` intentionally retains provider thinking/signatures; auth fields remain absent
- [x] Structural validation: `validate-harness.mjs` — 100/100
- [x] Live probe: authenticated, `MiniMax-M2.5` available
- [x] Live Tool Loop: `completed`, 2 model steps, `echo` observation succeeded
- [x] Secret check: API key absent from `trajectories/live-minimax.jsonl`
- [x] Action 2 focused tests: 2 files, 35 tests passed with verbose output, including inside/outside absolute-path coverage
- [x] Standard verification: `./init.sh` — TypeScript check, 5 files / 41 tests, and offline demo passed
- [x] JSONL Action 2 artifact: 2 steps (`continued`, `completed`), `search_code` found README, and the second request contains system/user/assistant/tool roles
- [x] Action 3 focused tests: 1 file / 28 tests passed with exact allow/deny tuples, no-shell behavior, cwd boundaries, timeout/cancellation, descendant signaling, UTF-8/output bounds, and structured errors
- [x] Action 3 full tests: 6 files / 69 deterministic tests passed
- [x] Action 3 standard verification: `./init.sh` passed TypeScript check, 69 offline tests, and FakeModel demo
- [x] Action 4A focused tests: 2 files / 43 tests passed
- [x] Action 4A full tests: 7 files / 107 deterministic offline tests passed
- [x] Action 4A standard verification: `./init.sh` passed TypeScript check, all 107 tests, and FakeModel demo
- [x] `git diff --check` passed after implementation and independent read-only review
- [x] Action 4B focused tests: 1 file / 34 deterministic tests passed
- [x] Action 4B TypeScript check: `npm run check` passed
- [x] Action 4A + 4B + AgentLoop focused tests: 3 files / 77 deterministic tests passed
- [x] Action 4B full tests: 8 files / 141 deterministic offline tests passed
- [x] Action 4B standard verification: `./init.sh` passed check, all 141 tests, and FakeModel demo
- [x] Action 4B independent read-only review: no P0/P1/P2 blockers after Unicode-path, nonblocking-open, output-ordering, conflict-snapshot, staging-order, and recovery-test fixes
- [x] Final `git diff --check` passed

## Notes for Next Session

Actions 0, 1, 2, 3, 4A, 4B, and 5 are complete. Action 4A and Action 4B are published as separate reviewable commits on `main`; do not start Action 6 without separate authorization.
