# G1B/G2 local GUI Core Host + G3 read-only Inspector

G1B connects the two-column Projects + Chat renderer to the shared
`AgentSession` / `AgentEvent` Core through a versioned, fail-closed local
transport. The standalone Host is offline by default and constructs only
`FakeModel` plus the existing bounded read-only filesystem tools.
G2 adds process-local multi-session navigation, bounded Chat + Event Timeline
state, explicit gap/reconnect/partial-history markers, metadata-only tool
activity, honest error/evidence cards, and Core-owned safe retry.

The current Electron/Desktop presentation fills the complete renderer viewport.
The left sidebar owns project navigation plus the selected project's session
list and create/reset controls; the center owns only the selected session
heading, Chat/Event Timeline, and fixed bottom composer. The existing right
read-only Inspector remains a separate panel. This is a renderer-only layout:
Core/Host session semantics, permissions, provider selection, and Inspector
authority are unchanged.

Run with Node 20:

```bash
nvm use
npm run start:gui
```

Open the printed `http://127.0.0.1:<port>` URL. The Host binds loopback only.
Directory authorization uses the native macOS folder picker in the trusted Host
process; the renderer never supplies or receives the directory path.

## Trust boundary

- `src/gui-prototype/core-contract.ts` remains additive schema version `1`.
  Unknown versions,
  commands, response kinds, event types, missing fields, and extra fields fail
  closed.
- Renderer requests contain only opaque `projectId`, `grantId`, `sessionId`,
  and `runId` values. There is no renderer `path` or `cwd` field.
- `src/gui-host/project-grants.ts` stores the renderer-facing project list
  separately from a mode-0600 backend grant vault. The Host rechecks canonical
  path, directory type, device, and inode before every project-scoped
  operation.
- A mode-0600 owner lock permits only one Host to mutate a persistent grant
  store. Shutdown stops HTTP first, waits for in-flight mutations, then releases
  only its own lock token. A crash-stale lock fails closed and requires manual
  inspection/removal; it is never auto-taken over.
- The Host owns `AgentLoop`, `FakeModel`, `ToolRegistry`, trajectory, directory
  paths, and cancellation controllers. None are part of the browser bundle.
- The renderer consumes ordered, bounded GUI envelopes projected from the
  shared Core `AgentEvent`. Duplicate events are ignored; gaps stop incremental
  polling until an explicit Core resync. Initial/reconnect pages report whether
  history is complete, partial, or still has older retained pages.
- The Host retains at most 20 navigable sessions, 500 events / 2 MiB per
  session, 100 retry records per session, and 50 bounded archived terminal
  evidence summaries per project. The renderer retains at most 500 events and
  mounts at most 120 at a time unless the user asks to expand the window.
- Retry requests contain only the current opaque session ID and a retained
  source run ID. The Host retrieves the original task, allocates a different
  run ID, revalidates the project grant, injects a re-read/revalidation/no-replay
  directive, and uses fresh approval handling. Old tool calls and approvals are
  never accepted from the renderer or replayed.
- Tool cards contain only Core-projected tool name, state, bounded summary, safe
  error code, and duration. Tool input/output, provider state, trajectory
  content, and workspace diff content do not cross the renderer boundary.
- G4 adds inline Approval Core v2 controls, but the default local Host still
  registers only read-only tools. Injected deterministic ask-capable test
  tools exercise allow/deny/cancel/session-grant wiring without expanding the
  production GUI tool set.
- The HTTP boundary requires the exact loopback Host and Origin, JSON content
  type, a random HttpOnly `SameSite=Strict` capability cookie, and a bounded
  request body. Static assets are served from a small allowlisted path shape.
- The renderer mounts all untrusted text with `textContent`. CSP allows only
  same-origin scripts, styles, and Core requests, with no remote resources.
- G3 uses a separate strict Inspector schema. Requests contain no `path` or
  `cwd`: only the project/grant and Host-generated inspection/entry/preview
  IDs. Each operation revalidates the project grant and performs all path,
  containment, protected/ignored, symlink, identity, encoding, and byte-limit
  checks in the Host.
- The Inspector defaults closed and does not read the workspace until opened.
  Directory pages, file previews, and diffs are bounded. Binary, invalid UTF-8,
  and oversized files return unavailable metadata rather than content.

## Deliberate limits

- No Electron packaging, terminal/tool/trajectory inspector, Git view,
  plugins, GUI edit tool, arbitrary shell, or live-provider setup.
- Session history, retry candidates, run records, chat, and events remain
  process-local. Renderer refresh resynchronizes from Core; only authorized
  project references are persisted.
- Error cards retain the opaque run reference but honestly mark trajectory and
  workspace-diff evidence as `not_exposed` / incomplete. Timeline completeness
  is never treated as task correctness.
- G4 cards consume only a Host-produced path-free safe projection. The fixed
  same-origin transport exposes allow-once, a five-minute exact-input session
  grant, deny, exact-run cancel, and revocation; `/api/approval` rejects trusted
  Core management commands from the renderer.
- Projection/schema failures disable every approval and revocation control.
  A latest safe snapshot that omits a pending approval withdraws its stale
  controls immediately; approval state maps are pruned with retained sessions.
- Session-grant cards show only bounded call/policy digest prefixes to
  distinguish same-tool exact-input grants. Their revocation handles cannot
  authorize execution.
- `approved` never means the handler completed. Core events remain the only
  execution/result facts; cancel does not claim a terminal run before its Core
  event, and retry/recovery always requires fresh approval.
- G3 diff is bound to a Host file-preview baseline. It is not a Git diff,
  trajectory proof, task-correctness proof, or workspace-wide snapshot.
- G1B cancel is cooperative through the existing `AbortSignal` Core path. A
  non-cooperative in-process model/tool retains the documented Action 15 limit.
- The backend grant vault necessarily contains the canonical directory
  reference. It is never returned to the renderer and is stored separately from
  the minimal project list.
- Two different directories with the same basename currently have the same
  display label. Their opaque IDs and Core state remain isolated, but safe UI
  disambiguation is deferred before any future write-capable GUI.
