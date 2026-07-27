# Session Handoff

## Current Objective

- Integrate Action 6 and then Action 7 onto the already published Action 4A/4B `main`.
- Action 4A/4B remote state: published through `f94fd2c`.
- Current integration rule: Action 6 before Action 7; do not push the integration commits yet.

## Integrated Contracts

### Action 4A

- Exact bounded unified diffs for existing regular UTF-8 files.
- Workspace/protected-path and all-component symlink rejection.
- All-file prevalidation, same-directory staging, hard-link backups, rollback, and structured recovery details.
- `PATCH_WRITE_FAILED` means rollback completed.
- `PATCH_RECOVERY_FAILED` reports incomplete recovery and retained backups.

### Action 4B

- `search_replace` is literal, case-sensitive, and non-overlapping.
- Default match count is exactly one; explicit `expectedOccurrences` must match the complete count.
- `write_file` requires explicit no-clobber `create` or existing-only `overwrite`.
- Existing targets are revalidated by path, device, inode, mode, and content before commit.
- Atomic rename/no-clobber hard-link commits expose structured committed false/true cleanup semantics.

### Action 6

- Versioned `run_started` / `step` / `run_finished` trajectory lifecycle.
- Explicit completed/max_steps/failed/cancelled stop reasons.
- Bounded schema-preserving serialization and normalized secret-field redaction.
- Content-free workspace diff summaries with honest unconfigured/read-only/snapshot modes.
- Read-only recoverable replay that never constructs or executes a model/tool.

## Shared Integration Points

- `src/core/types.ts`
- `src/agent/agent-loop.ts`
- `src/index.ts`
- `tests/agent-loop.test.ts`
- `README.md`
- `feature_list.json`
- `progress.md`
- `session-handoff.md`

Action 6 code changes in the first four files auto-merged with Action 4A/4B. The four documentation/state files required manual synthesis so neither stage was discarded.

## Verification Evidence Before Main Integration

| Stage | Evidence |
|---|---|
| Action 4A | 43 focused; 107 full; standard gate passed |
| Action 4B | 34 focused; 77 combined; 141 full; standard gate passed |
| Action 6 isolated | 18 focused; 82 full; standard gate and replay passed |

## Remaining Integration Work

1. Complete Action 6 conflict resolution and run the combined gate.
2. Cherry-pick Action 7 commit after Action 6 succeeds.
3. Resolve Action 7 state/docs/exports conflicts without overwriting Actions 4A/4B/6.
4. Run `npm run check`, `npm test`, `./init.sh`, and `git diff --check`.
5. Keep local-notes and generated trajectory JSONL ignored.
6. Leave Action 6/7 integration commits local until the user separately authorizes push.

## Known Boundaries

- Replay is inspection, not executable resume.
- Trajectory evidence is not an independent correctness grade.
- Provider state and arbitrary tool/model/task text may remain sensitive.
- Generic AgentLoop diff state is unavailable unless a host explicitly injects a tracker.
- Node filesystem APIs retain documented pathname TOCTOU limits.
- Separate AgentLoop instances can still race even though one tool-call batch is serialized.

## Startup

```bash
nvm use
./init.sh
git status --short
git diff --check
```
