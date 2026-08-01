# G6 Electron Desktop Foundation

This directory defines the conservative Electron process boundary. The normal
desktop entry selects Host-owned DeepSeek V4 Flash Responses configuration; a
separate debug entry remains strictly offline FakeModel-only.

## Boundary

- `runtime-main.ts` is the normal Electron package entry. It supplies the fixed
  external macOS Application Support `live.env` path to the trusted Host and
  defaults new sessions to DeepSeek. `runtime-debug-main.ts` never reads live
  configuration and exists only for local disposable debug packages and
  automated smoke.
- `desktop-main.ts` owns the BrowserWindow, native directory/save pickers,
  fixed private Host storage root, model provider composition, and shutdown.
- `ipc-router.ts` registers exactly seven renderer channels: Core, read-only
  Inspector, renderer-safe Approval, read-only checkpoint replay, and the
  strict Context/Resume, secure local-export, and persistent-Thread command
  projections.
- `electron/preload.cjs` exposes exactly seven `invoke` functions. It exposes no
  raw `ipcRenderer`, event subscription, Node, filesystem, environment, shell,
  navigation, download, or persistence API.
- Existing renderer transports continue to build versioned request IDs and
  strictly decode exact Core responses. Web mode retains fixed same-origin
  HTTP; Electron mode injects only the corresponding IPC executor.

The BrowserWindow has Node integration disabled, context isolation and sandbox
enabled, an in-memory session partition, DevTools disabled, no webview, and no
insecure content. The packaged renderer uses a file-local CSP with no connect,
frame, worker, form, object, image, media, or font source. Main denies every
new-window request, navigation, redirect, webview attachment, download, and
permission request.

DeepSeek configuration is read at Host startup through a bounded regular-file,
no-symlink loader that accepts only allowlisted `DEEPSEEK_*` fields from
`~/Library/Application Support/studyAI/live.env`. The production Electron entry
does not read a bundled file or the project-root `.env`. The API key, endpoint,
headers, raw reasoning, and provider
continuation state never cross IPC. The renderer receives only
`deepseek_live`, `minimax_live`, or `offline_fake`, configuration availability,
and the mode captured by each session. Invalid live configuration blocks
session creation with a fixed safe error; it never silently falls back. Live
sessions use a discarding trajectory sink and are not attached to
checkpoint/resume persistence. MiniMax remains an explicit compatibility mode
with its existing China/international endpoint allowlist. Both live paths retain
the existing read-only GUI tools.

## IPC and authority

Requests are accepted only from the one created renderer `webContents` ID.
Values must be dense, accessor-free, symbol-free, acyclic JSON-compatible data
with safe integers, bounded depth/node count, and a 64 KiB encoded request
limit. Channel-specific response limits are enforced before data crosses back
to the renderer:

| Channel | Main dispatch | Response limit |
|---|---|---:|
| Core | `LocalGuiCoreHost.execute` | 8 MiB |
| Inspector | `LocalWorkspaceInspector.execute` | 160 KiB |
| Approval | `LocalGuiCoreHost.executeGuiApproval` | 128 KiB |
| Replay | `LocalGuiCoreHost.executeCheckpointReplay` | 520 KiB |
| Context/Resume | `LocalGuiCoreHost.executeContextResume` | 600 KiB |
| Local export | `LocalGuiCoreHost.executeLocalExport` | 128 KiB |
| Persistent Thread | `LocalGuiCoreHost.executeThread` | 384 KiB |

These limits do not replace the stricter existing schema limits. Approval uses
the renderer allowlist, so trusted management commands never become renderer
commands. Project paths are returned only by the native main-process picker to
the Host grant store. Renderer payloads never choose or receive a filesystem
or storage path.

## Lifecycle

The foundation uses one application instance and one window. A second instance
only focuses the existing window. Window close, application quit, renderer
crash, failed load, or unresponsive renderer removes IPC handlers and closes
the Host before exiting. Host close aborts active work and revokes/denies
process-local approval state. Renderer failure exits with failure status. There
is no automatic executable recovery or replay after restart.

## Runtime and disposable package verification

```bash
npm run verify:electron-runtime
npm run build:electron-foundation
npx --no-install vitest run tests/electron-foundation.test.ts
npm run test:electron-production-entry
npm run test:electron-runtime
```

## Reproducible local debug delivery

From a committed, clean worktree using Node 20.19.5, with the locked Electron
runtime already installed under `electron-runtime/node_modules`, run:

```bash
npm run package:desktop:debug
```

The command verifies the Electron `43.2.0` lock, rebuilds the Electron
foundation, copies only the allowlisted offline runtime payload, writes
`Contents/Resources/app/build-metadata.json`, ad-hoc signs the result, and runs
strict code-signing plus package-structure verification. It refuses a dirty
worktree before building and verifies the source worktree is still clean after
building. The fixed output is `artifacts/studyAI-debug.app`.

The debug package always enters through `runtime-debug-main` and therefore uses
FakeModel without reading live configuration or making provider requests. The
package scanner rejects `.env`, `.env.*`, `live.env`, and every `*.env` file at
any depth. Build metadata contains only the commit SHA, UTC build time, package
version, pinned Electron version, and `debug` channel. The workflow intentionally
does not perform Developer ID signing, notarization, installer creation,
publishing, or auto-update.

For the production Electron entry only, create the Host-owned external file:

```text
~/Library/Application Support/studyAI/live.env
```

Populate it with the documented allowlisted `DEEPSEEK_*` fields and keep it
private to the local macOS account. It is never copied into the application
bundle. Missing or invalid configuration is reported safely in the GUI and
blocks live Session creation without falling back to FakeModel.

The build compiles the local main/Core graph, rebuilds the existing GUI assets,
and scans the renderer/preload boundary for provider SDK, credential, endpoint,
environment, Node-network, and child-process capability. Provider code is
allowed only in trusted Host/main modules. Structural tests use mock adapters
or the real local FakeModel Host without opening a socket.

The production-entry gate packages the compiled
`dist-electron/electron/runtime-main.js` as the actual application entry. It
requires both the exact disposable main process and its Renderer Helper, so a
live but windowless PID cannot pass. Production bootstrap is deliberately
fire-and-forget: Electron may reach `app.whenReady()` while startup continues,
and a rejected startup emits only fixed safe text before `app.exit(1)`.

The runner terminates only processes whose command contains its unique escaped
temporary app path. It polls after SIGTERM, SIGKILLs only remaining exact
matches, polls again to zero, treats non-ESRCH signal failures and monitoring
failures as gate failures, and still attempts temporary-root cleanup. This
production-entry lifecycle check complements rather than replaces the separate
FakeModel bridge E2E below.

The isolated runtime-verification branch adds a separate private manifest and
lock for exact Electron `43.2.0`. Its installer and required packages use Node
26 locally because current Electron requires Node 22.12 or newer; the Core
continues to use Node 20.19.5. All 13 locked package artifacts resolve from the
official npm registry with SHA-512 integrity, the Electron npm integrity
matches registry metadata, the macOS arm64 ZIP SHA-256 matches Electron's
embedded checksum, and a clean offline `npm ci` succeeds.

The real-runtime smoke uses a temporary home, user-data directory, Host store,
and project, filters inherited environment variables, and drives the
seven-method preload bridge through Core with FakeModel. It is deliberately
excluded from the production TypeScript entry.

The downloaded development bundle is left byte-unchanged. On macOS arm64, the
test runner copies it into a unique system-temp `.app`, preserves relative
framework symlinks, installs only the minimal built app payload, changes only
the disposable bundle identifier, then ad-hoc signs and strict-verifies the
copy. LaunchServices receives an isolated HOME/TMPDIR/userData/project. The
copy is removed in an outer cleanup boundary on assembly, timeout, failure, or
success.

The real package smoke verifies Electron `43.2.0`, the seven fixed preload
methods, Context settings/candidate projections, a FakeModel task reaching
terminal state, strict export prepare/confirm reaching an atomic mode-0600
write without returning its path/content, renderer `process` and `require`
remaining unavailable, no-network CSP, denied navigation, forged-path
rejection, and the approval command allowlist. A separate Node 26
clean offline install verifies that the exact lock and cached checksum-valid ZIP
can reconstruct the runtime.

This is disposable local test signing, not a distributable application claim.
Distribution signing, notarization, installer publishing, auto-update,
multi-platform certification, real MiniMax smoke, and external navigation
remain out of scope.
