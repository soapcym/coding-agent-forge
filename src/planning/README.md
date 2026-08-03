# Core-owned planning

Action 24 adds a process-local, serializable schema-v1 `Plan` and a fail-closed
`PlanCoordinator`. The plan is control state, not model or renderer state.

The model receives only a bounded `PlanProjection` and may call
`propose_plan` with objectives, dependencies, risk, allowed tool categories,
and verification conditions. It cannot submit status, evidence, approval,
freshness, budget, or completion fields. Core validates identifiers, bounds,
available ToolRegistry categories, terminal history, and DAG acyclicity before
accepting a proposal.

Core alone transitions steps through `pending`, `in_progress`,
`awaiting_approval`, `verifying`, `completed`, `blocked`, and `cancelled`.
ToolRegistry outcomes, approval error classes, workspace mutation, the existing
VerificationAuthority, cancellation, and fresh-only recovery drive those
transitions. Required verification cannot complete without fresh verification
evidence. Task completion requires every non-cancelled step to be completed.

Fresh-only recovery creates a new plan/run binding from the prior process-local
structure, clears evidence, marks facts stale, and starts again from current
project context. It never restores tool calls, provider state, approval
responses, session grants, or execution authority. Cross-process checkpoint
payloads remain unchanged and do not persist executable plan authority.

The single renderer-safe `plan_updated` event contains only opaque identifiers,
enums, counts, ordinals, and bounded budgets. It excludes objectives, risk
reasons, verification free text, paths, raw tool input/output, provider state,
approval tokens, and executable capabilities. TUI and GUI consume the same
projection; browser code imports only its TypeScript type and no Node-only
implementation.

Known boundary: plan state is process-local. Cross-process recovery rebuilds a
new bootstrap plan because Action 24 deliberately does not widen the existing
checkpoint persistence contract. Mapping arbitrary natural-language goals to
fine-grained steps still depends on model proposals; Core validates and
orchestrates those proposals but does not infer domain semantics.
