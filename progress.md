# Session Progress Log

## Current State

**Last Updated:** 2026-07-26
**Session ID:** Trajectory request observability
**Active Feature:** None - observability change complete, paused for review

## Status

### What's Done

- [x] Created the five-subsystem repository harness
- [x] Selected TypeScript with Node.js 20 as the first implementation
- [x] Preserved a provider-neutral `ModelAdapter` boundary
- [x] Implemented FakeModel, ToolRegistry, EchoTool, AgentLoop, and trajectory sinks
- [x] Verified normal completion, unknown-tool recovery, max-step termination, and model failure
- [x] Added MiniMax Anthropic-compatible TypeScript SDK adapter
- [x] Preserved complete Anthropic thinking/text/tool_use blocks across tool turns
- [x] Added secret-safe `.env.example`, `/v1/models` probe, and live Agent demo
- [x] Verified endpoint, headers, payload mapping, tool_result mapping, and provider-state continuation with HTTP mocks
- [x] Authenticated against the MiniMax China endpoint from Georgia
- [x] Confirmed `MiniMax-M2.5` is available to the configured key
- [x] Completed a real two-step `echo` Tool Call loop
- [x] Confirmed the live trajectory does not contain the API key
- [x] Added provider-neutral `requestMessages` snapshots to every trajectory step
- [x] Retained complete provider response state under local `modelResponse.providerState`
- [x] Kept API keys and request headers outside trajectories

### What's In Progress

- [ ] User review of Actions 0, 1, 5, and the trajectory observability change
  - Details: Review contracts, provider mapping, signed thinking continuity, readable request snapshots, tests, and live evidence
  - Blockers: None

### What's Next

1. Review Action 5 implementation and live evidence with the user
2. Answer code and protocol questions
3. Start Action 2 only after review

## Blockers / Risks

- [ ] Default shell resolves Node 18 from DevEco Studio; use Node 20.19.5 via `.nvmrc`
- [ ] One successful live run is not a reliability benchmark; repeated task-set evaluation is deferred to Action 6

## Decisions Made

- **Keep FakeModel after adding a real model**: deterministic unit tests must not depend on network, cost, or model randomness
  - Context: Agent control-flow correctness and live-model quality are different test layers
  - Alternatives considered: Calling a live model in every test; rejected as nondeterministic and costly
- **Use TypeScript for the core**: balance product-level types and fast iteration
  - Context: The target portfolio emphasizes a Coding Agent CLI/Runtime
  - Alternatives considered: Python for fastest eval iteration; Rust for production runtime
- **Preserve provider continuation state**: keep the full Anthropic assistant content list on internal assistant messages
  - Context: MiniMax requires thinking/text/tool_use blocks to be replayed in multi-turn tool calls
  - Alternatives considered: reconstructing only text and tool calls; rejected because it loses signed thinking state
- **No automatic regional failover**: do not send a China-issued key to the international endpoint automatically
  - Context: endpoint choice is tied to the issuing platform, not merely the caller's location
  - Alternatives considered: retrying `.io` after `.com`; rejected until the user confirms key scope

## Files Modified This Session

- `AGENTS.md`, `feature_list.json`, `progress.md`, `session-handoff.md`, `init.sh`
- TypeScript/npm configuration and lockfile
- `src/` minimum Agent implementation
- `tests/agent-loop.test.ts`
- MiniMax live config, SDK adapter, probe, live demo, and offline tests
- `reports/action-5-live-validation.md`
- `README.md`
- `src/core/types.ts`, `src/agent/agent-loop.ts`, and focused trajectory test

## Evidence of Completion

- [x] Tests pass: `npm test` — 4 files, 11 tests passed
- [x] Type check clean: `npm run check`
- [x] Manual verification: `npm run demo` — status `completed`, 2 model steps
- [x] JSONL contract: `requestMessages` excludes provider state; `modelResponse.providerState` intentionally retains provider thinking/signatures; auth fields remain absent
- [x] Structural validation: `validate-harness.mjs` — 100/100
- [x] Live probe: authenticated, `MiniMax-M2.5` available
- [x] Live Tool Loop: `completed`, 2 model steps, `echo` observation succeeded
- [x] Secret check: API key absent from `trajectories/live-minimax.jsonl`

## Notes for Next Session

Actions 0, 1, and 5 are complete. Review before starting Action 2.
