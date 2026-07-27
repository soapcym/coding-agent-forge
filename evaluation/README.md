# Action 7 Evaluation Harness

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
