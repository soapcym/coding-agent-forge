# G4 renderer approval integration

This directory is the browser-safe presentation and transport adapter for
Approval Core schema version 2. It is compiled into the local Web renderer, but
it owns no approval or execution authority.

## Public integration surface

- `approval-types.ts` defines bounded card/grant view models, exact opaque
  response bindings, and explicit pending/approved/denied/cancelled/withdrawn/
  expired/revoked states.
- `approval-state.ts` maps only the Host-produced GUI-safe projection into the
  existing approval cards. It rejects identity/digest/policy/expiry
  downgrades or changes and keeps user-visible issues bounded.
- `approval-card.ts` produces system-distinguished `UiNode` cards. Active
  controls look up the current in-memory Core v2 binding; DOM data attributes
  do not carry authoritative digests or grant authorization.
- `approval-transport.ts` has no generic command API. It can only inspect the
  safe projection, send an exact allow-once / five-minute session allow / deny
  / cancel answer, or revoke a grant with a revocation-only handle.
- `approval-fixtures.ts` remains deterministic FakeModel presentation
  coverage.

The Host strips Core `summary` and `reason` before the projection crosses the
renderer boundary because those strings can contain paths or tool input.
Cards receive only opaque project/session/run/approval/tool-call identifiers,
tool category/name, call and policy digests, timestamps, lifecycle state, and a
revocation-only handle. Grant cards retain safe call/policy digests only to
disambiguate same-tool exact-input grants. They receive no filesystem path, raw tool input/output,
provider state, internal session-grant authorization ID, Node/Electron API, or
external network endpoint.

## Authority and lifecycle

The HTTP `/api/approval` boundary accepts only renderer-safe `gui_*` commands;
trusted inspection, generic resolution, session close, and internal grant IDs
remain process-local Host/Core APIs. Every answer echoes the current approval,
session, run, safe tool-call, exact call/policy digests, and request expiry.
Host revalidates the project grant and session/Host liveness before resolving.
ToolRegistry then rechecks the current policy, trusted tool preflight, project
grant, authorization liveness, cancellation, and exact-input binding
immediately before entering a handler.

Cancel is distinct from deny: deny rejects only the exact tool call, while
cancel rejects it and aborts the exact currently active run in the same
JavaScript turn. A stale or mismatched run cannot be cancelled through this
command.

Lifecycle updates are monotonic:

```text
pending -> approved | denied | cancelled | withdrawn | expired | revoked
approved -> expired | revoked
denied | cancelled | withdrawn | expired | revoked -> terminal
```

`approved` means only that Core accepted the approval choice. Handler
completion or failure remains an independent Core event. Likewise, a cancel
response means the approval was denied and a run cancellation was requested;
the run terminal state still comes from Core events. Transport/schema failures
disable every decision and revocation control, and a current safe snapshot that
omits a previously pending approval withdraws the stale controls immediately.
Retry and recovery
runs stay `fresh_only`; renderer state and session-grant records are
process-local and never replay old tool calls or approvals.
