# Electron Production Bootstrap Fix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the packaged production Electron entry create its BrowserWindow without an ESM readiness deadlock and ensure the real-runtime gate exercises that exact entry.

**Architecture:** Keep `startStudyAiElectronDesktop` and all existing ports unchanged. Start it non-blockingly from `runtime-main.ts`; add a dedicated disposable runtime gate whose package `main` is the compiled production entry and which observes the exact app process tree for a signed Renderer Helper. Keep the separate FakeModel package E2E unchanged.

**Tech Stack:** TypeScript 7, Node.js 20.19.5, Vitest, Electron 43.2.0, macOS LaunchServices and ad-hoc signing on disposable copies only.

---

### Task 1: Production-entry regression

**Files:**
- Create: `scripts/run-electron-production-entry-smoke.mjs`
- Modify: `package.json`
- Modify: `tests/electron-foundation.test.ts`

- [ ] **Step 1: Change the disposable package to use the production entry**

Create a disposable app runner that writes this generated package manifest:

```js
{
  name: "studyai-electron-disposable-smoke",
  version: "0.0.0",
  private: true,
  type: "module",
  main: "dist-electron/electron/runtime-main.js",
}
```

Copy only `dist-electron`, `electron`, and GUI assets into the temporary app.
Preserve runtime symlinks, set a unique disposable bundle ID, ad-hoc sign and
strict-verify only the temporary copy, and launch it with isolated `HOME` and
`TMPDIR`.

Poll the exact temporary app path with `/usr/bin/pgrep -f`. Pass only after a
command line below that path matches
`Contents/Frameworks/Electron Helper \(Renderer\)\.app`. On timeout, terminate
only processes whose command line contains the escaped temporary app path.
Always remove the temporary root in an outer `finally` block.

- [ ] **Step 2: Assert the gate cannot substitute a smoke main**

Extend `tests/electron-foundation.test.ts` to require the production-entry
runner's exact `main: "dist-electron/electron/runtime-main.js"`, exact Renderer
Helper pattern, `verbatimSymlinks: true`, ad-hoc-sign/strict-verify commands,
outer cleanup, and absence of provider/network imports. Keep the assertion that
the production TypeScript build excludes the existing FakeModel smoke wrapper.

- [ ] **Step 3: Run the real gate and verify RED**

Run:

```bash
npm run build:electron-foundation
node scripts/run-electron-production-entry-smoke.mjs
```

Expected before the source fix: failure/timeout because the packaged main stays
alive without creating a renderer or producing the smoke result.

### Task 2: Minimal production bootstrap fix

**Files:**
- Modify: `src/electron/runtime-main.ts`
- Test: `tests/electron-foundation.test.ts`

- [ ] **Step 1: Add structural failure-path assertions**

Require the source entry to use a `void` non-blocking invocation, a promise
`.catch`, fixed safe stderr text, and `app.exit(1)`. Reject top-level
`await startStudyAiElectronDesktop` and error-object rendering.

- [ ] **Step 2: Verify the focused test fails for the old entry**

Run:

```bash
npx --no-install vitest run tests/electron-foundation.test.ts
```

Expected: FAIL on the new non-blocking production-entry assertion.

- [ ] **Step 3: Implement the minimal bootstrap**

Replace the top-level try/await with:

```ts
void startStudyAiElectronDesktop(ports, options).catch(() => {
  process.stderr.write("studyAI Electron desktop failed to start safely.\n");
  app.exit(1);
});
```

- [ ] **Step 4: Verify GREEN**

Run the focused Vitest file, Electron foundation build, production-entry gate,
and existing FakeModel runtime gate. Expected: focused tests pass; the new gate
reports the production Renderer Helper, and the existing gate reports the
six-method FakeModel terminal result.

### Task 3: Full gates, evidence, and review

**Files:**
- Modify: `feature_list.json`
- Modify: `progress.md`
- Modify: `session-handoff.md`
- Modify: `src/electron/README.md`

- [ ] **Step 1: Run complete offline verification**

Run Node 20.19.5 `./init.sh`, targeted Electron/export/context tests,
`npm run build:electron-foundation`, `git diff --check`, JSON validation,
forbidden-capability scans, and the real disposable Electron production-entry
gate.

- [ ] **Step 2: Record exact evidence and residual boundaries**

Record the red failure, green runtime result, test counts, unchanged authority
surfaces, disposable-signing boundary, and the fact that stable repackaging
waits for separate integration.

- [ ] **Step 3: Commit reviewable changes**

Create scoped local commits for the regression/fix and final evidence. Do not
push, fetch, publish, notarize, update remotes, or modify the existing app.

- [ ] **Step 4: Request independent safety review**

Give the reviewer the base/head SHAs and require checks for production-entry
coverage, failure cleanup, environment/path leakage, renderer/IPC authority,
live-provider/network absence, and exact verification evidence. Resolve every
P0-P3 finding before declaring integration readiness.
