# Coding Agent Harness Lab

A small Coding Agent Harness built from first principles for learning, evaluation,
and interview preparation.

The current baseline deliberately uses a deterministic `FakeModel`. It exercises
the real agent control flow without network access, API cost, or model
nondeterminism:

```text
task -> model -> tool call -> observation -> model -> final answer
```

The production model boundary is the `ModelAdapter` interface. The repository now
includes both a deterministic `FakeModel` and a MiniMax Anthropic-compatible
adapter without coupling the agent loop to either provider.

## Requirements

- Node.js 20 or newer
- npm

The repository includes `.nvmrc` for `nvm use`.

## Run

```bash
npm install
npm run check
npm test
npm run demo
```

Or run the standard repository verification:

```bash
./init.sh
```

The demo writes a JSONL trace to `trajectories/demo.jsonl`. Each step includes
`requestMessages`, a readable snapshot of the system prompt, task, prior
assistant tool calls, and tool results sent to the model. This request snapshot
is provider-neutral and deliberately excludes provider continuation state,
request headers, and API keys.

For local learning and replay, `modelResponse.providerState` retains the complete
provider response blocks, including thinking, signatures, text, and tool calls.
Trajectory files can therefore contain sensitive model reasoning and opaque
continuation signatures. Keep them local: do not commit or share files under
`trajectories/`. The directory's JSONL files are ignored by Git.

## MiniMax live API

Copy the example environment file and set the key locally:

```bash
cp .env.example .env
# Edit only .env; never commit it.
npm run probe:live
npm run demo:live
```

`probe:live` calls `GET /v1/models`: it checks network reachability,
authentication, and whether `MODEL_ID` is available without spending generation
tokens. `demo:live` then runs the real two-turn Agent/tool loop.

The first MiniMax China live validation from Georgia succeeded on 2026-07-26.
See [`reports/action-5-live-validation.md`](reports/action-5-live-validation.md)
for the bounded evidence and metrics.

Default live configuration:

- Base URL: `https://api.minimaxi.com/anthropic` (MiniMax China)
- Model: `MiniMax-M2.5`
- Normal output limit: `8000`
- Reserved summary output limit: `2000`

The adapter preserves the complete ordered Anthropic assistant content blocks
between tool turns, including MiniMax thinking signatures. The key is never added
to messages, results, or trajectories.

MiniMax also operates an international endpoint at
`https://api.minimax.io/anthropic`. The repository does not automatically retry a
China key against the international endpoint; change `ANTHROPIC_BASE_URL` only
after confirming which platform issued the key.

## Current architecture

```text
src/
├── agent/          # Agent control loop
├── core/           # Shared message, tool, result, and trace contracts
├── config/         # Secret-safe live model configuration
├── models/         # FakeModel and Anthropic-compatible MiniMax adapter
├── tools/          # Tool interface, registry, and baseline EchoTool
└── trajectory/     # In-memory and JSONL trajectory sinks
```

## Scope

Action 0 and Action 1 establish the project harness and testable agent loop.
Filesystem tools, shell execution, patch editing, context management, and
evaluation tasks are intentionally deferred to later actions.
