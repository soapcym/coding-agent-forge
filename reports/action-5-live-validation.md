# Action 5 Live Validation

**Date:** 2026-07-26
**Provider:** MiniMax Anthropic-compatible API
**Endpoint:** `https://api.minimaxi.com/anthropic`
**Model:** `MiniMax-M2.5`

## Probe

`npm run probe:live` succeeded against `GET /anthropic/v1/models`.

- Network route from Georgia to the MiniMax China endpoint: reachable
- API key authentication: accepted
- Configured model: available
- Generation tokens consumed by probe: none

## Real Tool Loop

`npm run demo:live` completed in two model steps:

| Step | Provider blocks | Tool | Outcome | Input tokens | Output tokens | Duration |
|---|---|---|---|---:|---:|---:|
| 1 | `thinking`, `tool_use` | `echo` | continued | 220 | 78 | 2868 ms |
| 2 | `thinking`, `text` | — | completed | 320 | 64 | 1788 ms |

The model called `echo`, the local Harness returned a successful
`tool_result`, and the model produced a final answer.

## Secret Safety

- `.env` is ignored by Git.
- `.env` permissions were tightened to `600`.
- The live trajectory does not contain `ANTHROPIC_API_KEY`.
- Source, reports, and console output contain no real credential value.

## Evidence Boundary

This proves one authenticated live request and one complete two-turn tool loop.
It does not establish reliability across a task set, regions, repeated runs, or
production load. Those claims require the later Evaluation Harness.
