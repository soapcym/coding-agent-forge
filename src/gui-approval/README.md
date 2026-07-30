# G4 renderer-only approval presentation

This directory is a pure browser-safe presentation layer. It is intentionally
outside `src/gui-prototype`, so the current G1B/G2/G3 browser bundle and its
committed generated assets remain unchanged until Approval Core v2 and its Host
transport are reviewed together.

## Public integration surface

- `approval-types.ts` defines the safe `ApprovalCardModel`, five explicit
  lifecycle states, opaque request binding, and feature-gated Core fields.
- `approval-state.ts` adapts current schema-v1 approval events into display-only
  cards and applies later projections only when session, run, approval,
  tool-call, and available parameter-digest bindings remain compatible.
- `approval-card.ts` returns inert `UiNode` cards. Pending fixture buttons are
  disabled and have no action attribute or transport callback.
- `approval-fixtures.ts` provides deterministic FakeModel cards for
  `pending`, `approved`, `denied`, `expired`, and `revoked`.

Current schema-v1 events do not expose the parameter digest, expiry, grant
scope, structured risk, or a GUI response command. The adapter therefore marks
those fields unavailable, withholds the existing free-form approval summary
from the G4 card, and disables every decision control. An `approved` state is
rendered only as a Core fact and never as proof that the tool executed.

## Approval Core v2 integration boundary

A future Host/Core change may map a strictly decoded safe projection into
`ApprovalCardModel`. It must supply Core-owned lifecycle state and bind the
opaque approval, tool-call, session, and run IDs; when available, the parameter
digest may upgrade a v1 placeholder but can never be removed or changed by a
later projection.

The future decision transport is deliberately absent here. Enabling allow,
deny, cancel, or limited session-grant actions requires a separate reviewed
Host/Core change that validates the exact binding, expiry, policy, and grant
authority before executing anything. The renderer must still receive no
filesystem locations, raw tool arguments/results, provider state, reusable
grant token, Node/Electron privilege, or network authority.

Lifecycle updates are monotonic:

```text
pending -> approved | denied | expired | revoked
approved -> expired | revoked
denied | expired | revoked -> terminal
```

Refresh may begin from any Core-reported state. A conflicting identity,
available digest, or terminal rollback is retained as an explicit renderer
issue and does not replace the existing card.
