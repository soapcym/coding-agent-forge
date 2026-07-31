# Electron Production Bootstrap Fix Design

## Problem

The packaged production entry `dist-electron/electron/runtime-main.js` awaits
`startStudyAiElectronDesktop()` at ESM module top level. That function awaits
`app.whenReady()`. In Electron 43 this creates a readiness cycle: the main
process remains alive and registered with LaunchServices, but no
`BrowserWindow` or renderer helper is created.

The existing real-runtime smoke does not cover the production entry. Its
temporary package points `main` at `scripts/electron-runtime-smoke-app.mjs`,
which intentionally starts an async function with `void runSmoke()` and
therefore avoids the cycle.

## Considered approaches

1. **Recommended: make only the production bootstrap non-blocking.** Invoke
   `startStudyAiElectronDesktop()` without top-level await and attach a fixed,
   bounded failure handler that writes no error object and exits with code 1.
   This changes only startup scheduling and preserves every Desktop/Core port
   and authority boundary.
2. Change `startStudyAiElectronDesktop()` so it does not await
   `app.whenReady()`. This spreads Electron lifecycle knowledge into callers
   and changes a reviewed API used by structural tests.
3. Package the smoke wrapper as the product entry. This mixes test-only path,
   export, and result-file behavior into the user-facing application.

Approach 1 is selected because the user explicitly authorized the minimal
production-entry fix and rejected broader packaging or authority changes.

## Implementation

`src/electron/runtime-main.ts` will keep the same imports, fixed packaged paths,
Electron ports, and safe fixed error text. It will replace top-level `await`
with a non-blocking promise start:

```ts
void startStudyAiElectronDesktop(ports, options).catch(() => {
  process.stderr.write("studyAI Electron desktop failed to start safely.\n");
  app.exit(1);
});
```

The catch handler must not serialize the thrown value, path, environment,
provider state, or tool data.

## Regression and real-runtime gate

New production-entry regression runner will package the actual
`dist-electron/electron/runtime-main.js` as `main`, launch that disposable app
through LaunchServices with isolated paths, and poll only the exact app-copy
process tree. It passes only when the app creates its signed Electron Renderer
Helper, which is direct runtime evidence that the production bootstrap reached
`BrowserWindow` and renderer creation. It then terminates only the exact
disposable app processes and removes the entire temporary root.

Before the fix, this gate must time out with a live main process and no
renderer/helper. After the fix it must prove renderer creation. The existing
separate FakeModel package E2E continues to prove the six-method bridge,
isolation, navigation, approval, Context/Resume, and secure-export assertions.
Both runners must use a unique system-temp app, preserve framework symlinks,
ad-hoc sign only that copy, launch with isolated paths, and remove it on every
exit path.

## Scope and delivery

- No Agent Core, Host authority, IPC schema, preload surface, renderer
  capability, live provider, network, updater, notarization, or distribution
  change.
- The existing delivered app is never modified.
- Source/test/evidence changes are committed on
  `codex/electron-production-bootstrap-fix` for independent review.
- A replacement stable local debug artifact is built only after the integration
  coordinator separately reviews and integrates the fix.
