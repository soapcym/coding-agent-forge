# Agent Collaboration Acceptance Standard

This document is the repository contract for coordinating more than one coding
agent. It complements the runtime contracts in
[`src/planning`](../src/planning/README.md) and
[`src/verification`](../src/verification/README.md); it does not grant a model,
renderer, or worker new execution authority.

Use one Action as the review and delivery boundary. Split that Action into
bounded PlanSteps. Until a future Action adds a durable multi-agent runtime,
the coordinator records the fields below in the work order, `progress.md`, and
`session-handoff.md`; the existing Core `Plan` remains the runtime authority.

## 1. Required work contract

An Action or PlanStep is not ready to dispatch while a required field is
missing. Use `none` with a reason when a field does not apply.

### Action envelope

| Field | Required content |
|---|---|
| `action_id` | Stable `feature_list.json` identifier and short outcome. |
| `requirements` | Source requirements, assumptions, non-goals, and user decisions already made. |
| `inputs` | Trusted documents, base revision, fixtures, schemas, and prior evidence. |
| `write_scope` | Exact files or directories that may change, plus explicit exclusions. |
| `dependencies` | Completed Actions and external preconditions; unresolved dependencies block dispatch. |
| `shared_resources` | Git index/branch, lockfiles, generated assets, schemas, services, fixtures, or state files that require one owner. |
| `integration_owner` | The only role allowed to combine accepted PlanStep outputs. |
| `budgets` | Maximum steps/retries, time, tool/output/context limits, and any cost limit. Unobservable budgets fail closed. |
| `stop_or_escalate` | Approval, ambiguity, repeated failure, scope change, stale context, unsafe state, and budget conditions. |
| `acceptance` | Observable assertions and the exact safe gates that prove them. |
| `failure_policy` | How to preserve evidence, isolate partial work, retry, replan, or request a decision. |

### PlanStep envelope

Every PlanStep additionally declares:

- `step_id`, one objective, expected outputs, and dependency IDs;
- one role and owner: `researcher`, `implementer`, `verifier`, or
  `integration_owner`;
- allowed read scope and exact write scope;
- shared reads and shared writes, including the exclusive owner for each write;
- concurrency class: `read_only_parallel`, `isolated_write`, `serial_shared`,
  or `independent_verification`;
- allowed tool categories and operations that always require approval;
- step budgets and concrete stop/escalation conditions;
- acceptance assertions, commands, expected exit/assertion results, and
  evidence location;
- failure disposition: `retry`, `replan`, `block`, `cancel`, or
  `fixture_then_repair`, including its retry limit.

The coordinator must reject cycles, overlapping write ownership, an unknown
base revision, ambiguous acceptance, or a PlanStep that depends on unaccepted
work. A worker may narrow scope but must not widen it without a new plan and
explicit approval where required.

## 2. Parallelism and isolation

The default is one write owner. Parallel work is an opt-in classification made
per PlanStep and, for tools, per call.

- Research, repository inspection, test design, and independent review may run
  in parallel when they are read-only and do not consume a mutable shared
  service.
- Two implementers may work concurrently only in separate worktrees/branches,
  from recorded base revisions, with disjoint write scopes and no shared
  generated or persisted state. Their outputs are candidates, not integrated
  completion.
- Shared resources are serial. This includes the same worktree, Git index or
  branch, `feature_list.json`, `progress.md`, `session-handoff.md`, lockfiles,
  generated assets, schemas/public contracts, migrations, test snapshots,
  shared fixtures, ports/services, and final integration.
- A tool call is parallel-safe only when the current input is explicitly
  read-only, concurrent-safe, and allowed. Unknown, `ask`, verification, or
  mutating calls are serial.
- Final integration has one owner and occurs only after candidate handoffs.
  The integrated diff receives fresh verification; results from a candidate
  branch do not prove the integrated revision.

Each worktree handoff records the worktree and branch, base revision, final
revision or dirty diff, files changed, commands run with results, remaining
risks, and prohibited next actions. Never stash, reset, clean, overwrite, or
claim pre-existing user changes.

## 3. Independent verification

An implementer stops at a verification candidate. They cannot unilaterally
mark the PlanStep or Action `completed`.

The verifier must be a different agent or a human reviewer. The verifier reads
the original requirements, acceptance assertions, and final diff before
reading the implementer's summary. The verifier then:

1. checks scope and authority boundaries;
2. reruns the smallest sufficient deterministic gates from a cleanly
   identified revision/worktree;
3. checks both required success and fail-closed behavior;
4. records the exact command, exit code, assertions/test counts, result,
   revision or diff binding, and any environment limitation;
5. reports `verified`, `failed`, or `blocked` without editing the candidate.

If the verifier repairs the implementation, that verifier becomes an
implementer and another independent verification is required. Any later write
or integration invalidates prior evidence. If no independent verifier is
available, report `awaiting independent verification`; do not report done.

Tests, type-checks, and a clean diff are evidence, not acceptance by
themselves. A disabled gate, missing configuration, `LIVE_EVALUATION_DISABLED`,
or an isolation failure is `not run` or `blocked`, never a pass.

Evidence must be reproducible without chat history. Prefer committed test
names, fixture IDs, schema assertions, and exact commands over screenshots or
free-form claims. Do not record secrets, raw provider data, or sensitive raw
tool I/O as evidence.

## 4. Safety and approval gates

Authority remains partitioned:

- **Core** owns Plan/PlanStep state, completion, verification freshness,
  budgets, cancellation, and recovery invalidation.
- **Host** owns filesystem/process/network/provider adapters, credentials,
  policy and approval enforcement, and trusted resource cleanup.
- **UI/renderers** are untrusted projections. They receive only strict,
  bounded, path-free and authority-free data. Never expose paths, file
  contents, raw tool I/O, provider state, credentials, approval/grant material,
  configuration, or executable handles.

Real providers, external network, package/download/install operations,
destructive operations, and publication are default-deny. Fresh explicit human
confirmation is required before any of the following:

- reading provider credentials/configuration or sending a billable/live
  request;
- enabling external network, a local executable server, or a dependency
  download/install;
- destructive delete/overwrite, recovery that may discard work, or mutation
  outside the declared scope;
- staging, committing, rebasing, merging, pushing, opening a review, packaging,
  signing, releasing, or publishing, unless the current Action explicitly
  authorizes that exact operation.

Approval is exact and current: bind it to the operation, scope, revision/run,
expiry, and relevant policy digest. It is not reusable after scope change,
recovery, or a fresh run. Missing/invalid approval blocks the step without a
fallback.

## 5. Completion, reporting, failure, and recovery

Use the existing Core statuses: `pending`, `in_progress`,
`awaiting_approval`, `verifying`, `completed`, `blocked`, and `cancelled`.
An implementer handoff moves work toward `verifying`; only accepted fresh
evidence permits Core or the integration owner to record `completed`.

An Action is complete only when:

- every non-cancelled PlanStep is independently verified and accepted;
- the final integrated diff stays inside the declared scope;
- required deterministic offline gates pass on the final revision;
- safety, permission, privacy, recovery, and renderer-boundary assertions pass;
- `feature_list.json`, `progress.md`, and `session-handoff.md` contain current,
  non-conflicting evidence and restart instructions;
- remaining risks and deliberately unrun live/external checks are explicit;
- the repository can restart from its documented standard path.

Use this status report shape:

```text
Action / PlanStep:
Role and owner:
Status:
Base and current revision/diff:
Scope changed:
Acceptance checked:
Evidence (command -> exit/assertion/result):
Safety and approvals:
Failures / recovery performed:
Remaining risks or blocked decisions:
Next owner and exact next action:
Explicitly not performed:
```
On failure, stop additional mutation, classify the failure, preserve bounded
diagnostics and the current diff, and invalidate stale evidence. Retry only
within the declared budget and only when the failure is understood. Repeated,
ambiguous, unsafe, or out-of-scope failures become `blocked` and require a
coordinator/user decision. Do not hide failure with a fallback, broad rewrite,
automatic destructive rollback, or a weaker gate.

Recovery is fresh-only: re-read current project rules and diff, allocate fresh
run/plan/evidence bindings, revalidate approval and dependencies, and rerun
acceptance. Never replay old tool calls or restore old grants, approval,
provider state, or execution authority.

### Convert a real failure into an offline regression

1. Preserve only the smallest non-secret input and observable failure shape.
2. Remove credentials, provider state, paths, raw tool output, user content,
   timing dependence, and unrelated workspace data.
3. Encode the case in the nearest existing fixture/test boundary using
   `FakeModel` or an in-process fake transport.
4. Prove the fixture fails for the original reason before the repair and passes
   after it; add a fail-closed assertion for malformed or stale variants.
5. Record the fixture/test ID and exact local command as acceptance evidence.

If the failure cannot be reproduced without live access, keep the live check
blocked or separately authorized; do not label a mock as live validation.

## 6. New-session template

Copy this block into a coordinator work order. Replace every bracketed field.

```text
ACTION
id/outcome: [feature id and one outcome]
requirements/non-goals: [sources and exclusions]
base/worktree/branch: [exact values]
dependencies: [accepted prerequisites]
write scope/shared resources: [exact paths and exclusive owners]
budgets: [steps/retries/time/tool/output/cost]
stop/escalate: [conditions and decision owner]
acceptance: [assertions and exact safe commands]

PLANSTEP
id/objective/role/owner: [one bounded unit]
inputs/dependencies: [trusted inputs and accepted step ids]
read/write scope: [exact boundary]
concurrency: [read_only_parallel | isolated_write | serial_shared |
independent_verification]
tools/approvals: [allowed categories and ask/deny operations]
evidence required: [command, expected result, revision binding]
failure disposition: [retry/replan/block/cancel/fixture_then_repair + limit]

START
1. pwd; read AGENTS.md, README.md, this standard, feature_list.json, and the
   relevant subsystem docs.
2. Inspect git status/log and the declared inputs; review init.sh before running
   it when side effects are restricted.
3. Confirm the contract is complete and the baseline is safe.
4. Execute only this PlanStep; stop at its acceptance or escalation boundary.
5. Hand off with the standard status report. Implementers report a verification
   candidate; verifiers report verified/failed/blocked; only the coordinator
   closes the Action.
```
