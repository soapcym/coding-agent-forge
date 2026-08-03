# Controlled single-level Sub-Agent orchestration (Action 31)

Action 31 adds a Core-owned, process-local coordinator for one level of bounded
delegation. It is not an autonomous swarm. The closed task contract binds one
of the fixed `research`, `implement`, `review`, or `verify` templates to the
current parent run and Action 24 plan step, exact tool categories, context,
step/time/deadline/cancellation budgets, expected verification, isolated-child
workspace mode, and a structured result schema. Unknown fields and authority
requests fail closed.

The orchestrator allows one active child. It enforces task, aggregate budget,
duplicate, and objective-loop limits and owns every transition through
`created -> queued -> running -> awaiting_approval / verifying -> terminal`.
Children cannot create children. Every requested child tool use must ask the
injected parent permission gate again, is limited to the role contract, and is
fixed to `isolated_child`; an approval reference is never reusable authority.
No ToolRegistry, approval manager, plan coordinator, verification coordinator,
workspace handle, or renderer method is passed to the executor.

Delegated context is rebuilt from only the Action 23 working-set counts, the
safe Action 24 plan projection for the bound step, the Action 27 selected-Skill
summary, and Action 30 safe Hook-event references. It is byte-budgeted and
contains no raw chat, paths or file content, raw tool I/O, provider state,
secrets, or old grants. Child results are a closed, bounded, path/secret-free
summary plus opaque evidence references. Implement and verify results remain in
`verifying` until the parent supplies a completed current plan step and fresh
Verification evidence; the child cannot complete itself.

Cancellation, timeout, executor errors, denied approval, validation failures,
and Plugin disable are isolated. Fresh-only recovery cancels old nonterminal
children, clears approval-request bookkeeping, changes the parent-run binding,
and never restarts or replays an old child, call, grant, result, or provider
state. Plugin bundles may contribute only a digest-bound alias for an existing
Core role template; they cannot contribute an executor or code, and disable
revokes the alias. Hook and renderer surfaces receive only opaque refs, role,
status, failure category, counts, and generation.

Only `FixtureSubagentExecutor` and a one-turn, no-tool
`FakeModelSubagentExecutor` are executable in this Action. The provider/remote
executor is an explicit disabled placeholder. There is no real model request,
network, remote delegation, recursive child, child process, background thread,
automatic merge, Plugin code, dynamic import, or main-workspace mutation.
