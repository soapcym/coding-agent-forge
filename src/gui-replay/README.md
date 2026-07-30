# G5 read-only replay presentation

This directory contains a source-only, fixture-driven presentation layer for
the existing validated `SessionCheckpointReplayResult`. It is an isolated G5
milestone and is not wired to the Host, file store, HTTP transport, browser
application, Session/Event Core, trajectory reader, or live runtime.

`replay-contract.ts` is the separate Node-free boundary for an eventual
same-origin renderer transport. It owns the schema-v1 catalog/open projection
types and strictly decodes JSON before presentation:

- catalog and replay responses have independent 64-KiB/512-KiB byte caps;
- arrays and strings retain the checkpoint contract's hard limits;
- every object has exact fields and every capability literal is fail-closed;
- unknown versions are rejected before interpreting current-v1 fields;
- list project and open project/session/checkpoint/digest must match the exact
  current request;
- newest-first ordering, duplicate IDs, history/issues, blocked recovery, and
  recovered timestamp semantics are revalidated; and
- errors use controlled messages and never echo raw response values.

The SHA-256 digest is a stale-response binding, not authorization. The optional
Host endpoint independently validates the exact current project grant before
and after a catalog read. This contract does not itself fetch, send, store, or
open a file.

`replay-transport.ts` is the constrained source-only client for that future
Host integration. It has no generic command method: callers may list one exact
project/grant or open one exact binding. It posts only to
`/api/checkpoint-replay` with `mode: same-origin`, same-origin credentials,
redirects disabled, and cache disabled. Responses require JSON content type,
are read as strict UTF-8 through a 520-KiB streaming cap, must echo the unique
request ID, and then pass the contract decoder. Host error payloads contain a
closed code only; user-visible messages are controlled locally.

The transport is now imported by the browser application through a separate
read-only state/view boundary. The matching Host endpoint remains an optional
injection: it is loopback-only, uses the existing
Host/Origin/JSON/HttpOnly capability-cookie/body-bound gates, and returns
`STORE_UNAVAILABLE` when no Host-owned catalog exists. Transport unit tests
replace `fetch`; only Host integration tests open a local loopback socket.

`replay-browser-state.ts` keeps at most the selected project's replay evidence
in memory, separate from `CoreGuiState`. Project switches and grant changes
discard it. List/open responses require the current project/grant/generation;
the full session/checkpoint/digest binding is reconstructed from the strictly
decoded in-memory catalog, never from DOM attributes. Refresh immediately
clears previously opened sensitive content, and stale concurrent responses are
ignored.

`replay-browser-view.ts` exposes only explicit user-triggered list/open
controls. The DOM carries one opaque checkpoint ID for selection, while the
digest and grant stay in memory. Opening requires a sensitive-content
confirmation. The opened projection uses text nodes and fixed false capability
attributes; it has no resume, delete, export, approval, send, model, tool, or
workspace operation.

The GUI build has an explicit browser-safe allowlist for replay contract,
transport, browser state, and browser view. The older
`renderSessionCheckpointReplay` module remains source-only and is excluded from
the renderer build because its types belong to the Node-side persistence
contract. The bundle retains no Node, persistence, provider, browser-storage,
or Electron dependency.

`renderSessionCheckpointReplay` produces inert `UiNode` data for:

- complete and partial recovered message timelines;
- bounded checkpoint issue labels and context-truncation evidence;
- run stop reasons and the availability of an opaque trajectory reference;
- explicitly blocked crash-recovery candidates; and
- corrupt, oversized, or unknown-version checkpoints without rendering their
  untrusted raw content.

Every rendered state declares that it cannot execute a model or tool and cannot
mutate the workspace. The view has no buttons, action attributes, path fields,
storage APIs, resume function, trajectory resolver, approval response, export,
or provider configuration. Recovery candidates remain non-executable records:
future recovery still requires a new run, explicit confirmation, a fresh
instruction, fresh approvals, and workspace/grant revalidation.

Recovered messages may contain sensitive task text. The presentation labels
that boundary and uses `UiNode.text`; runtime mounting uses `textContent`.
Checkpoint data does not contain a workspace diff, so the view says so rather
than inventing one. A future Host-owned, read-only inspector contract must
provide any diff evidence separately.
