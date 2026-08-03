# Restricted Hook System

Action 30 adds declarative, read-only, default-non-blocking Hook subscriptions.
It is not a script runtime. A manifest can select only the closed safe event
set, session scope, fixed budgets, and the exact delivery contract
`read_only_observer / ignored / isolated / strict / fresh_only / skip_newest`.
Unknown fields, unknown events, high-authority requests, untrusted workspaces,
and untrusted sources fail closed.

The dispatcher accepts only Action 25 `ObservationEvent` values or its own
opaque session lifecycle projection. It copies and freezes an allowlisted
projection containing opaque references, enums, booleans, and counts. Paths,
task or plan text, raw tool input/output, configuration, tokens, secrets,
approval/grant material, provider state, and executable authority cannot fit
the Hook event contract. Observer return values are never inspected.

Dispatch is Core/Host-only and globally ordered. Per-Hook delivery/timeout
budgets and per-dispatch/queue budgets are hard bounded. Timeout, exception,
cancellation, and backpressure are audited and isolated from the main task.
An in-process observer that ignores cancellation may continue computing after
the timeout, but its result remains ignored and it retains no Core mutation
port.

Every registration is bound to the current session/run. Session end,
cancellation, Plugin disable/uninstall, or fresh-only recovery revokes the
registration. Recovery never replays an old Hook event, observer, approval,
grant, or delivery budget; a trusted Host must explicitly register the Hook in
the new run.

Plugins may contribute validated Hook metadata. Enabling a Plugin registers
that metadata without binding an observer and therefore cannot execute bundle
content. Plugin Hook declarations are not a code path, module name, path,
command, URL, callback, or dynamic import.

Not supported in Action 30:

- pre-tool mutation or blocking;
- changing task, plan, Tool, approval, Verification, recovery, Skill, MCP, or
  Plugin state;
- shell, stdio, HTTP, or network callbacks;
- filesystem discovery, script loading, arbitrary modules, or dynamic Hook
  code;
- renderer dispatch/registration authority;
- Sub-Agent control or results. Action 31 contributes only one safe lifecycle
  event containing opaque refs, role, state, and failure category.
