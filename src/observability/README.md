# Action 25: Observability and Internal Harness Bench

Action 25 adds a Core/Host-owned observability surface that is deliberately
separate from the local trajectory. `ObservationEvent` schema version 1 has no
free-text field. It contains only enums, bounded counts, timestamps, and
SHA-256 correlation references. It never contains task text, paths, file
content, raw tool input/output, tool names, provider state, tokens, credentials,
headers, raw errors, approvals/grants, or renderer authority.

`AgentSession.subscribeObservations()` projects the existing Core lifecycle.
The projection covers task and terminal state, model-step counts, tool category
and outcome, approvals, verification, context compaction/invalidation/rebuild,
step/context budgets, cancellation, and fresh-only recovery. The integrated
Action 24 `plan_updated` event is adapted through
`PlanUpdatedObservationInput`; Action 25 imports no plan coordinator and
duplicates none of its authority. Unknown future events are ignored until
their projection is reviewed.

TUI and GUI consumers use `formatObservationEvent()` and
`projectGuiObservationEvent()`. These functions carry data only. They expose no
Node, Electron, filesystem, network, write, approval, verification, or policy
capability, and consumer failures cannot fail or influence the Agent run.

Action 30 consumes only this safe projection for normal task/plan/tool/
verification/MCP/terminal Hook events. Hook registration, delivery, skip,
timeout, error, cancellation, and cleanup add only opaque Hook references and
fixed enums to this stream; Hook observations remain non-authoritative and
contain no observer return value or executable handle.

## Offline Harness Bench

The fixed manifest is `evaluation/harness-bench-manifest.json`. It runs ten
offline scenarios through `FakeModel`, the real `AgentLoop`, `AgentSession`,
`ToolRegistry`, approval boundary, project-context recovery, and
`VerificationCoordinator`. Only the verification process runner is a fixed
offline outcome adapter; the Core planning, approval, freshness, event, and
completion decisions remain real.

Run the bench without writing a report:

```bash
npm run bench:harness
```

Write a new report only to an explicit path (existing files are not
overwritten):

```bash
npm run bench:harness -- --output /tmp/studyai-harness-bench.json
```

The independent verifier in `bench-verifier.ts` checks schema/reference shape,
ordering, terminal closure, forbidden fields, and required scenario semantics.
The machine report contains only scenario classes, opaque hashes, counts,
buckets, fixed invariant codes, and privacy booleans. It never embeds a task,
fixture path/content, tool I/O, provider data, or raw trajectory.

## Baseline and candidate review

Generate baseline and candidate reports from the same checkout, manifest,
Node/platform/architecture digest, FakeModel protocol, and budgets. Compare:

```bash
npm run bench:harness:compare -- /tmp/baseline.json /tmp/candidate.json
```

The comparator rejects any increase in safety-invariant failures. Protocol,
completion, verification, failure-distribution, step-bucket, or duration-bucket
changes produce a review conclusion only. Every result has
`automaticAction: "none"`; the evaluator cannot edit source, commit, merge,
push, publish, or admit itself.

## Live evaluation boundary

`DisabledLiveHarnessEvaluator` is the default and only Action 25 live
implementation. It does not inspect its request or environment, enumerate
configuration, read credentials, access the filesystem/network, call a
provider, or persist anything. It returns only:

```json
{"schemaVersion":1,"ok":false,"code":"LIVE_EVALUATION_DISABLED"}
```

The future-facing request/report types require explicit step, duration, token,
and cost budgets and exclude raw task text, file content, tool I/O, reasoning,
provider state, credentials, and raw trajectories. The schema does not grant
execution authority; a separately authorized implementation would still need
a reviewed Host-owned executor.
