# G6 Electron Desktop Foundation

This directory defines the conservative Electron process boundary without
changing Agent Core behavior or adding a live provider.

## Boundary

- `runtime-main.ts` is the future Electron package entry. It supplies only the
  Electron runtime values to the structural ports in `electron-ports.ts`.
- `desktop-main.ts` owns the BrowserWindow, native directory picker, fixed
  private Host storage root, local FakeModel Host resources, and shutdown.
- `ipc-router.ts` registers exactly four renderer channels: Core, read-only
  Inspector, renderer-safe Approval, and read-only checkpoint replay.
- `electron/preload.cjs` exposes exactly four `invoke` functions. It exposes no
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

## Offline verification and current blocker

```bash
npm run build:electron-foundation
npx --no-install vitest run tests/electron-foundation.test.ts
```

The build compiles the local main/Core graph, rebuilds the existing GUI assets,
and scans the output for source maps, external URLs, provider code, environment
reads, and child-process imports. Tests use structural Electron fakes and the
real local FakeModel Host; they do not start Electron or open a socket.

The repository and local npm cache currently contain no Electron runtime
package. Therefore this milestone is a tested desktop foundation, not a
packaged Electron release candidate. A later explicitly local dependency
provisioning step must supply a reviewed Electron runtime before actual
Electron launch, Playwright Electron E2E, clean-machine application/package
smoke, platform matrix, and package manifest verification can pass. No network
install is attempted by this foundation.

Context/Resume, session checkpoint writing, executable cross-process resume,
shared settings persistence, session deletion, export/download, live MiniMax,
auto-update, signing, notarization, publishing, and external navigation remain
out of scope and unauthorized.
