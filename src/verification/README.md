# Core-owned verification closure

Action 22 adds a verification phase to the existing AgentLoop/AgentSession
without turning `run_command` into a general shell. Core and the trusted Host
remain authoritative; CLI/TUI/GUI are consumers of the same safe events.

## Plan and result

`VerificationPlan` is created only from Core-observed workspace effects. A
successful editing tool returns trusted relative changed paths; uncertain
mutation failures become an unknown scope. The plan records:

- changed paths and categories inside Core only;
- candidate focused/full gates, the selected gates, reason codes, and risk;
- exact Host-owned Node executable, argv, cwd, timeout, output limit, minimal
  environment, and no-network requirement;
- a monotonically increasing workspace revision and bounded content fingerprint.

Known TypeScript/project changes select a mapped focused gate when one exists
and the standard full gate. Generated output, unsupported file categories,
truncated scope, unknown mutation, or unavailable freshness is reported as no
reliable gate / needs user decision. It is never converted into a passing
result.

`VerificationResult` distinguishes `passed`, `failed`, `timed_out`,
`cancelled`, and `skipped`. It retains only bounded command status, byte counts,
redacted diagnostics, duration, and freshness. A later write changes the
revision and invalidates every prior plan/result even if the same path is
edited again.

## Controlled execution

The model can call `run_verification` only with the current plan ID, plan
digest, gate ID, and workspace revision. It cannot supply argv, cwd, executable,
environment, shell text, network options, or a provider. The tool is serial,
non-read-only, and `ask`; exact-input approval, policy digest checks, project
grant validation, cancellation, and handler-entry liveness continue to come
from the existing ToolRegistry/Approval Core.

The runner reuses `ShellRuntime` for direct spawn (`shell: false`), process-group
timeout/cancellation, and bounded output. On macOS it runs the fixed command
through `/usr/bin/sandbox-exec` with network denied and replaces ambient
`process.env` with `CI`, `NODE_ENV`, `NO_COLOR`, and a fixed system `PATH`.
Credentials are not inherited. A platform without a separately reviewed
no-network adapter returns `isolation_unavailable`; it does not run with weaker
isolation or fall back to a provider/network path. A macOS host whose enclosing
sandbox prevents Seatbelt from being applied is classified the same way rather
than being mislabeled as a project test failure.

## Lifecycle and renderer boundary

After a Core-observed write, a model final-answer attempt moves the shared task
state to `verifying`. Core sends a path-free plan directive back into the same
run and requires every selected gate to have a fresh pass. Failed verification
can be followed by a repair; the next write creates a new revision and plan.
Failure, timeout, approval denial, or unavailable selection can end as
`blocked`. Missing evidence can only remain incomplete/interrupted, never
completed.

Cancellation still publishes the existing process-local recovery candidate.
Confirmed recovery allocates a new Run, forces `fresh_only` approval, clears old
verification results, re-fingerprints known changed paths, and creates a new
plan. It never replays an old tool call/result or restores a grant. If the
cancelled state cannot be bounded to known paths, recovery requires a user
decision instead of guessing a gate.

`verification_planned` and `verification_result` are AgentEvents containing the
same `VerificationPlanProjection` / `VerificationResultProjection` consumed by
TUI and GUI. These projections cannot represent paths, cwd, argv, diagnostics,
raw tool I/O, provider state, credentials, or reusable authorization. Renderer
code remains presentation-only and gets no Node/Electron/network/write or
verification execution authority.

The current GUI Host is still read-only, so it consumes, validates, and renders
these event shapes without registering `run_verification` or importing the
process runner into the Electron foundation. Any future GUI write and
verification execution wiring remains a separately reviewed Host capability.

## Future live evaluation (design only)

`src/evaluation/live-evaluation-policy.ts` is deliberately disabled. It adds a
strict de-identified metric allowlist for scenario class, frontend, attempt and
repetition, outcome/failure category, latency, token availability, estimated
cost in integer micro-USD, tool-call count, and verification attempts. Unknown
fields fail closed. Raw task text, file content, tool input/output, reasoning,
provider state, headers, credentials, and raw trajectories are excluded.

The default sink always throws `LIVE_EVALUATION_DISABLED`. There is no adapter,
credential loader, request path, writer, provider fallback, web search, or
network call. A future implementation needs separate per-evaluation explicit
authorization, provider/model and run/token/cost budgets, retention, local-only
non-Git storage, subprocess cancellation/isolation, and another reviewed
Action. Ordinary live-session authorization cannot be reused.

## Offline verification

```bash
npm run check
npx --no-install vitest run \
  tests/verification-core.test.ts \
  tests/verification-closure.test.ts \
  tests/live-evaluation-policy.test.ts
./init.sh
```

The FakeModel regression validates deterministic plan selection/execution and
lifecycle behavior. It is not evidence of real-model autonomous coding quality.
