# G1B local GUI Core Host + G3 read-only Inspector

G1B connects the two-column Projects + Chat renderer to the shared
`AgentSession` / `AgentEvent` Core through a versioned, fail-closed local
transport. The standalone Host is offline by default and constructs only
`FakeModel` plus the existing bounded read-only filesystem tools.

Run with Node 20:

```bash
nvm use
npm run start:gui
```

Open the printed `http://127.0.0.1:<port>` URL. The Host binds loopback only.
Directory authorization uses the native macOS folder picker in the trusted Host
process; the renderer never supplies or receives the directory path.

## Trust boundary

- `src/gui-prototype/core-contract.ts` is schema version `1`. Unknown versions,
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
  shared Core `AgentEvent`. Duplicate events are ignored; gaps stop the stream
  and are surfaced explicitly.
- G1B has no approval allow action. Any unexpected ask-capable tool request is
  denied by the Host.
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
  plugins, edit controls, approval actions, or live-provider setup.
- G3 diff is bound to a Host file-preview baseline. It is not a Git diff,
  trajectory proof, task-correctness proof, or workspace-wide snapshot.
- Session history remains process-local. Only authorized project references are
  persisted; session/chat/event history is not.
- G1B cancel is cooperative through the existing `AbortSignal` Core path. A
  non-cooperative in-process model/tool retains the documented Action 15 limit.
- The backend grant vault necessarily contains the canonical directory
  reference. It is never returned to the renderer and is stored separately from
  the minimal project list.
- Two different directories with the same basename currently have the same
  display label. Their opaque IDs and Core state remain isolated, but safe UI
  disambiguation is deferred before any future write-capable GUI.
