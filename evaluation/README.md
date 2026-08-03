# Action 7 Evaluation Harness

Action 25's internal observability bench is intentionally separate from the
Action 7 workspace grader and Action 8 edit-protocol experiment. Its fixed
manifest is `harness-bench-manifest.json`; its machine report schema is
`harness-bench-report.schema.json`. It measures the real Core lifecycle with
FakeModel and an independent metadata-only verifier, and never claims model
quality. The live report schema remains fail-closed behind
`LIVE_EVALUATION_DISABLED`; no provider execution is wired.

This directory contains an offline, deterministic baseline for evaluating the
Coding Agent. It does not make live model calls.

## Responsibility boundary

- The **Agent Harness** owns model calls, tool execution, permissions, and the
  model/tool control loop.
- The **Evaluation Harness** owns task selection, fixture isolation, budgets,
  outcome capture, deterministic grading, workspace diffs, retention, and
  reports. It consumes an `EvaluationAgent` adapter and does not inspect a
  provider or trajectory implementation.

Action 6 trajectory/replay can integrate later by returning only
`trajectory.reference` and/or `trajectory.summary` from the adapter. Action 7
does not import trajectory JSONL types or assume their storage format.

## Task and hidden-check boundary

`PUBLIC_EVALUATION_TASKS` contains the instruction, allowed tool names, and
budget that may be passed to an agent. `EVALUATION_TASKS` adds fixture locations
and deterministic grader rules for the runner. The runner constructs a new
`EvaluationAgentInput`; it never forwards the internal task object.

The six fixtures cover focused configuration, documentation, file addition,
marker retirement, and preservation tasks. Expected values used only for
grading stay out of the public task payload. These are small regression tasks,
not a claim of broad real-world coding ability.

## Isolation and retention

Every run validates that its base fixture contains no symbolic links, creates a
fresh directory under the configured temporary root, and copies the fixture
there before invoking the agent. Passing workspaces are removed. Failing or
budget-exhausted workspaces are retained and their path is recorded so a human
can reproduce the grader result. Callers own eventual deletion of retained
workspaces.

The default adapter is in-process. On timeout the runner aborts, waits only a
bounded grace period, and never snapshots while an adapter may still be writing.
Such a report is marked `incomplete_agent_active` and the workspace is retained.
Hard termination of an untrusted or live model requires a future subprocess
adapter; live evaluation is therefore outside this baseline.

The report contains a sorted file diff with SHA-256 hashes and sizes, grader
checks and evidence, explicit token availability, stop reason, and either a
trajectory reference or a minimal summary. The JSON contract is
`evaluation/report.schema.json`; `serializeEvaluationReport` provides stable
formatting and `writeEvaluationReport` refuses to overwrite an existing report.

## Offline verification

```bash
npm run check
npx vitest run tests/evaluation-harness.test.ts --reporter=verbose
npm test
./init.sh
```

Real MiniMax evaluation is out of scope and requires separate explicit
authorization.

## Action 8 offline edit-protocol ablation

Action 8 reuses the Action 7 runner and changes exactly one matrix variable:
the registered editing tool. The profiles are:

- `patch-only` → `apply_patch`
- `search-replace-only` → `search_replace`
- `write-file-only` → `write_file`

Every profile receives the same `AgentLoopEvaluationAdapter`, `FakeModel`
class, system prompt, three read-only tools, task instruction, isolated fixture,
step/time/token budget, fixed usage script, and repetition schedule. The
deterministic responses necessarily encode profile-specific edit arguments;
therefore this offline baseline verifies selection, execution, failure
recovery, reporting, and aggregation—not real-model protocol preference.

The primary comparison contains the five tasks that modify one existing file.
`add-health-document` requires file creation, so it is `profile_only` for
`write-file-only` and `not_applicable` for the other profiles. These cells are
saved but excluded from every cross-profile denominator.

```bash
npm run experiment:offline -- \
  --experiment-id action-8-offline-baseline \
  --repetitions 2
```

By default artifacts are written below
`reports/generated/action-8/<experiment-id>/`:

- `manifest.json` records the held constants, matrix, budgets, seed, and
  applicability decision.
- `raw/*.json` contains one schema-versioned record for every applicable or
  not-applicable cell. Applicable records embed the Action 7 report plus
  content-free execution counters.
- `aggregate.json` and `aggregate.md` contain the common-task comparison.

`editFailureRate = failed edit observations / edit attempts`.
`recoveryRate = successful runs after an edit failure / runs with an edit
failure`. Unexpected-diff/mis-edit rate counts either paths outside the task
allowlist or failed preservation checks for unrelated content inside the
allowed file; failure to achieve only the target value remains ordinary task
failure. Wall-clock duration is measured per run. Token totals become
`unavailable` if any included adapter response omits input or output usage.

The seed participates in the alternating direct/recovery response schedule and
tool-call IDs. The manifest records source state, task instructions, system
prompt, task/tool/response-script fingerprints, and per-fixture hashes.
Deterministic outcomes, diffs, grader evidence, usage, and counts are
reproducible for the same manifest. Real timestamps and wall-clock duration are
intentionally measured fields and are not byte-stable; tests inject a fixed
clock when byte-for-byte comparison is required.

Raw reports are capped at 2 MiB each and aggregate artifacts at 4 MiB. Writers
stage the complete directory and atomically publish it without overwriting an
existing experiment. Reports do not store environment
variables, model/tool arguments, tool output, or provider state. They can still
contain task text, grader fixture evidence, errors, and retained local workspace
paths, so generated reports remain ignored and local by default.

Schemas:

- `evaluation/edit-protocol-run.schema.json`
- `evaluation/edit-protocol-aggregate.schema.json`

### Live-model fail-closed boundary

`evaluation/live-edit-protocol.config.example.json` is deliberately
unauthorized. Copy it to the exact filename
`live-edit-protocol.config.json`; `npm run experiment:live:plan` requires both
an explicitly authorized config and `--authorize-live`, plus positive run,
token, and USD caps. Unknown fields, arbitrary filenames, oversized files, and
`.env` inputs are rejected. The command prints only an allowlisted summary: no
live adapter, `.env` loader, network call, or model execution is wired to it.
Implementing and running a real MiniMax ablation requires a later reviewed
change and fresh explicit user authorization.

Action 22 adds only a disabled, design-level live-evaluation metrics contract in
`src/evaluation/live-evaluation-policy.ts`. Its strict allowlist can describe an
opaque evaluation ID, scenario/frontend, attempt and repetition, outcome and
failure category, latency, token availability, estimated cost in integer
micro-USD, tool-call count, verification attempts, and timestamp. Raw task or
file content, tool input/output, reasoning, provider state, request headers,
credentials, and raw trajectories are excluded, and unknown fields fail closed.
The default sink always throws `LIVE_EVALUATION_DISABLED`; no adapter, key
loader, transport, persistent writer, provider fallback, or web search exists.
A future implementation still requires fresh per-evaluation authorization,
provider/model and run/token/cost budgets, subprocess cancellation/isolation,
local Git-ignored storage, and an explicit retention decision.

## Action 16 TUI evaluation and release gate

Action 16 composes the existing Session, safe AgentEvent stream, one-call
approval boundary, controlled-tool registry, cancellation, and process-local
recovery into one deterministic offline gate. The public `1.0` report records
only bounded scenario counters, held-constant fingerprints, check IDs/results,
budgets, and release metadata. Hidden grader predicates and raw scenario output
are not serialized into the report or passed to a runner.

The six terminal scenarios cover multi-turn Session/event streaming, approved
controlled execution, non-TTY denial before execution, cooperative
cancellation plus confirmed new-run recovery, private runner failure, and
structured JSON output. The ablation gate reruns Action 8's isolated
patch/direct-edit matrix and separately exercises context, Repo Map, and resume
enabled/disabled variants with pair-local task, budget, and FakeModel
fingerprints.

`npm run build:tui-release -- --out-dir <new-directory>` creates a private
`UNLICENSED` local tarball pinned to Node 20.19.5. It excludes live-provider
modules, records a SHA-256 checksum, installs the tarball into a clean temporary
directory with npm offline mode, and verifies:

- a real macOS PTY help/exit smoke and a non-TTY help/exit smoke;
- the packaged FakeModel demo;
- packaged read-only trajectory replay;
- the packaged offline core gate, which cannot attest its own install/release.

The generated report and manifest are local ignored artifacts. The command
does not publish npm, create a Git tag/release, install globally, load `.env`,
or call MiniMax/network. Every report fixes MiniMax to
`not_authorized`/`not_run`, zero requests, and zero cost. FakeModel results
validate the harness and interaction contracts only. Only the outer builder,
after all package smokes settle within hard time/output budgets, may create a
passing release report with the verified tarball checksum.
