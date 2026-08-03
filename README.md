# Coding Agent Harness Lab

A small Coding Agent Harness built from first principles for learning, evaluation,
and interview preparation.

The current baseline deliberately uses a deterministic `FakeModel`. It exercises
the real agent control flow without network access, API cost, or model
nondeterminism:

```text
task -> model -> tool call -> observation -> model -> final answer
```

Action 24 places a Core-owned plan state machine around that explicit loop.
The model may propose a bounded dependency graph through `propose_plan`, while
Core alone owns step status, approval/verification transitions, freshness,
budgets, cancellation, recovery invalidation, and task completion. TUI and GUI
receive the same path-free, free-text-free `plan_updated` projection. See
[`src/planning/README.md`](src/planning/README.md).

Action 25 adds a separate, minimal observability stream and fixed internal
Harness Bench. `ObservationEvent` is Core/Host-owned, versioned, correlated by
opaque hashes, and contains no free text, paths, file content, raw tool I/O,
provider state, credentials, or renderer authority. Run the ten-scenario
offline FakeModel bench with `npm run bench:harness`; compare two controlled
reports with `npm run bench:harness:compare -- baseline.json candidate.json`.
See `src/observability/README.md` for the privacy contract, admission rules,
Action 24 projection integration, and disabled live-evaluation boundary.

Action 26 adds a declarative extension foundation owned entirely by Core/Host.
`ExtensionManifest` v1 is a closed schema; `ExtensionRegistry` tracks explicit
builtin/trusted-local registration, compatibility, dependency, health, and
enable/disable state without discovering, loading, importing, or executing
code. Capability requests are declarations only: the adapter defaults to deny,
requires an exact current Host policy grant for an opt-in, and rejects all
prior grants during fresh-only recovery. Renderer consumers receive only a
path-free, free-text-free projection and de-identified observation events. See
[`src/extensions/README.md`](src/extensions/README.md). Action 26 itself
implements no runtime; live and network behavior remain disabled.

Action 27 adds a declarative Skill runtime over that sole registry boundary.
The Host passes explicit builtin, user-approved, and project-scoped `SKILL.md`
values; the runtime never scans a home/workspace or downloads/imports code.
Closed manifests, source precedence and compatibility checks fail closed.
Goal/project triggers select only bounded short instructions for the current
run, with source/version/hash/freshness and whole-instruction budget trimming.
References, templates, and scripts remain validated declarations: Skill cannot
register or call a tool, bypass approval/verification, or restore authority on
recovery. Renderer projections and observations contain only opaque refs,
enums, counts, and budgets. See [`src/skills/README.md`](src/skills/README.md).

Action 28 adds a controlled MCP client and Tool adapter over the same Action 26
registry. It selects protocol `2025-06-18`, strictly negotiates a closed tool
discovery/call subset, and routes every admitted call through the existing
ask-first ToolRegistry, approval, cancellation, output-budget,
workspace-effect, and Verification boundaries. Tests use only an in-process
fixture transport. Local stdio is a disabled Host-injected abstraction with no
command/path/env/config surface in Core; HTTP/SSE/network, server discovery,
download, and installation are unsupported. Renderer consumers see only safe
status/count/failure projections. See [`src/mcp/README.md`](src/mcp/README.md).

Action 29 adds a declarative local Plugin bundle lifecycle over Actions 26-28.
The Host supplies one digest-bound in-memory descriptor or one explicit
root-confined local JSON descriptor; there is no scanning, marketplace,
download, archive extraction, npm, or network. Closed manifests declare
builtin/local/user-approved provenance, compatibility, dependencies, config
schema references, Skills, controlled MCP servers, and enum-only UI metadata.
Install grants no capability. Enable/disable/upgrade/rollback/uninstall remain
Core/Host-owned and revoke Skill selections, MCP connections/declarations, and
registered MCP Tool adapters. No Plugin code or script executes. See
[`src/plugins/README.md`](src/plugins/README.md). Action 31 may consume only
Plugin-declared role alias metadata; Action 29 never executes a Sub-Agent.

Action 30 adds restricted declarative Hook subscriptions over renderer-safe and
observability-safe projections. Hooks are session-scoped, read-only observers:
their results are ignored, failures/timeouts/cancellation/backpressure are
isolated, dispatch is strictly ordered and budgeted, and untrusted workspace or
source registration fails closed. Plugin Hook contributions are metadata only;
enable never loads or executes bundle code, and disable/uninstall revoke them.
Fresh-only recovery re-registers in the new run without replaying old events or
authority. There are no pre-tool mutations, blockers, shell/stdio/HTTP
callbacks, dynamic Hook modules, or renderer dispatch authority. See
[`src/hooks/README.md`](src/hooks/README.md). Action 31 adds only a safe
Sub-Agent lifecycle event to this observer surface.

Action 31 adds a Core-owned controlled single-level Sub-Agent coordinator. Four
fixed role templates accept only a closed parent-run/plan-step task contract,
isolated-child tool categories, byte/step/time/deadline/cancellation budgets,
and a structured result schema. One child may run at a time. Every child tool
request requires a new decision from the injected parent permission seam;
implement/verify results remain `verifying` until the parent Plan and fresh
Verification evidence re-adjudicate them. Delegated context contains only A23
working-set counts, the A24 safe plan step projection, A27 selected-Skill
metadata, and A30 safe event references. See
[`src/subagents/README.md`](src/subagents/README.md). Only an in-process fixture
executor exists: real providers, remote delegation, recursive children,
autonomous swarms, background Agents, and automatic merge remain disabled.

Future multi-agent work uses one Action boundary, explicit PlanStep ownership,
default single-writer isolation, independent verification, and fresh evidence
on the final integrated diff. The durable work-order, parallelism, safety,
failure/recovery, reporting, and new-session rules are in
[`docs/agent-collaboration-standard.md`](docs/agent-collaboration-standard.md).
This operating contract does not itself grant Sub-Agent authority; the
separate Action 31 runtime above remains controlled, single-level, and
fixture-only.

The production model boundary is the `ModelAdapter` interface. The repository now
includes a deterministic `FakeModel`, a DeepSeek V4 Flash Responses adapter, and
a MiniMax Anthropic-compatible adapter without coupling the agent loop to any
provider.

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

The no-network demo uses `FakeModel` to call `search_code` against this README,
then writes the two-step tool loop to `trajectories/demo.jsonl`. The JSONL is a
versioned run lifecycle: `run_started`, one or more `step` records, then
`run_finished`. Each step includes `requestMessages`, a readable snapshot of
the system prompt, task, prior assistant tool calls, and tool results sent to
the model. This request snapshot is provider-neutral and deliberately excludes
provider continuation state, request headers, and API keys.

For local learning and inspection, `modelResponse.providerState` retains the
provider response blocks, including thinking, signatures, text, and tool calls.
This is the Anthropic-compatible adapter contract. The DeepSeek Responses
adapter intentionally returns no `providerState`; its raw reasoning and response
items remain only in an adapter-owned bounded process-memory cache.
Known secret-bearing field names are redacted by the JSONL serializer, but
trajectory files can still contain sensitive task text, model reasoning, tool
input/output, and opaque continuation signatures. Keep them local: do not
commit or share files under `trajectories/`. The directory's JSONL files are
ignored by Git.

## Versioned trajectory and read-only replay

Action 6 defines schema version `1` with three record types:

| Record | Contents |
|---|---|
| `run_started` | run ID, model name, maximum steps, privacy contract, workspace diff mode, and serialization limits |
| `step` | provider-neutral request messages, model response and tool calls, tool observations, duration, usage, error, outcome, and terminal `stopReason` when applicable |
| `run_finished` | explicit `completed`, `max_steps`, `failed`, or `cancelled` stop reason; total duration and token usage; final answer/error; workspace diff summary |

Every line has `schemaVersion`, `runId`, monotonic `sequence`, `timestamp`, and
serialization metadata. JSONL records are capped at 256 KiB. Strings, arrays,
object keys, nesting depth, and traversed nodes also have independent caps.
Truncation and sensitive-field redaction are explicit under `serialization`;
the writer never reads or serializes environment variables, request headers, or
API keys as run metadata.

The generic `AgentLoop` defaults to `workspaceDiff.status: "unavailable"` with
source `unconfigured`; it cannot infer that an arbitrary injected registry is
read-only. The offline demo explicitly injects
`DeclaredReadOnlyWorkspaceDiffTracker`, so its run records an honest
`unchanged` summary. Action 6 does not scan or persist workspace file content.
A future write-capable host must inject `SnapshotWorkspaceDiffTracker`,
supplying before/after relative paths, byte sizes, and digests. The tracker
emits a bounded, content-free file summary (`added`, `modified`, `deleted`) and
rejects absolute or escaping paths; digests must be lowercase SHA-256 hex. It
does not implement an editing tool.

Inspect one local run without calling a model or executing a tool:

```bash
npm run replay -- trajectories/demo.jsonl demo-run
```

`readSessionReplay` is a read-only parser. It selects by `runId`, validates the
known schema and lifecycle, reorders otherwise valid out-of-order records, and
returns a partial timeline plus recoverable issues for malformed JSON, unknown
versions, oversized or sensitive records, duplicates, missing terminal
records, and mixed run IDs. Replay never means executable resume.

Action 7 may consume the timeline and terminal metrics for deterministic
grading, but a trajectory alone is not proof that a task is correct. Action 8
may use the same read-only timeline as evidence for context compaction and an
explicitly authorized resume flow; the Action 6 reader itself remains
side-effect free.

## Read-only workspace tools

Action 2 adds three public tools through the existing `Tool`, `ToolRegistry`,
and `AgentLoop` boundaries:

| Tool | Behavior | Default / hard limits |
|---|---|---|
| `list_files` | Lists a directory, optionally recursively; lists symlinks but never traverses them | 100 / 500 returned entries; 1,000 / 5,000 visited entries |
| `read_file` | Reads valid UTF-8 text; rejects directories, NUL-containing files, invalid UTF-8, and oversized content | 64 KiB caller default and hard read/output limit |
| `search_code` | Literal text search over one file or a directory tree; skips oversized, NUL-containing, and invalid UTF-8 files | 50 / 200 matches; 1,000 / 5,000 visited entries; 1,000 files; 256 KiB per searched file; 64 KiB output |

Paths may be workspace-relative or absolute. The workspace is rooted at
`ToolContext.cwd`; absolute paths are accepted only when their normalized and
resolved targets remain inside that workspace. Lexical `..` escapes and
outside-workspace absolute paths are rejected. All existing targets are
resolved with `realpath`, checked against the workspace, and re-resolved
immediately before every stat, file open/read, or directory open/traversal.
Tool outputs normalize paths back to workspace-relative form. File reads also
use `O_NOFOLLOW` for the final path component.
These checks prevent normal traversal and static symlink escapes. They do not
claim race-free containment against an attacker concurrently replacing parent
directories between validation and an OS operation; stronger guarantees would
require descriptor-relative traversal not exposed by this small Node.js
implementation.

Malformed inputs and filesystem failures become structured `ToolObservation`
errors with an `errorCode`; they do not escape the tool boundary as uncaught
exceptions. `AgentLoop` returns the error to the next model request as a
`role: "tool"` message with `isError: true`.

No write, delete, patch, shell, or network tool is registered by Action 2.

## Controlled command runtime

Action 3 adds a fail-closed `run_command` tool on top of a directly spawned
process runtime:

- `shell: false` is mandatory; shell expressions are passed as literal
  arguments and never evaluated.
- Executables are resolved only from fixed system paths. The complete public
  read-only policy is `pwd` with no arguments, plus `ls` with no arguments or
  exactly one of `-a`, `-l`, and `-la`.
- Path operands, arbitrary flags, `git`, `npm`, `rg`, writes, network commands,
  and executable paths are denied. This intentionally small policy can be
  expanded only by adding a reviewed exact command/argument tuple and tests.
- The requested command cwd is resolved with `realpath` and must remain inside
  `ToolContext.cwd`; lexical, absolute, and static symlink escapes are rejected.
- Timeout and `AbortSignal` cancellation terminate the command process group on
  POSIX, covering ordinary descendants. `AgentLoop.run` forwards its optional
  signal through `ToolContext`.
- Captured stdout/stderr share a byte budget, and the final serialized tool
  result has the same hard UTF-8 byte limit. Invalid/incomplete UTF-8 loss is
  marked as truncation.
- Policy, path, timeout, cancellation, startup, and validation failures become
  structured tool errors.

As with the Action 2 filesystem tools, cwd validation uses
`realpath → stat → spawn`. It rejects normal and static escapes but does not
claim race-free containment if an attacker concurrently replaces a checked
parent directory. Node's `spawn` API does not accept a directory descriptor for
descriptor-relative cwd traversal.

## Controlled patch editing

Action 4A adds one write-capable tool: `apply_patch`. It accepts only a bounded
unified diff for existing regular UTF-8 files:

- Each file change has paired `---` / `+++` headers for the same target and one
  or more exact `@@` hunks. Context and removal lines must match byte-for-byte;
  there is no offset search or fuzz.
- File creation, deletion, rename, permission changes, binary patches, Git
  metadata, no-newline markers, search/replace, whole-file writes, commands,
  and symlinks are rejected.
- Relative paths and canonical absolute paths must remain inside
  `ToolContext.cwd`. Every path component is checked for symlinks. Protected
  targets include Git metadata, environment and credential files, dependencies,
  build/test outputs, trajectories, generated reports, and ignored local notes.
- Patch bytes, files, hunks, source/result file bytes, and aggregate result bytes
  have exported hard limits.

The tool parses every file, validates paths/types/encoding/bounds, and applies
all hunks in memory before staging any write. It then creates same-directory
temporary files and hard-link backups. A recoverable commit failure restores
all already-replaced files and returns `PATCH_WRITE_FAILED`; an incomplete
rollback returns `PATCH_RECOVERY_FAILED` with affected paths and preserves
the backup files that still exist for manual recovery. Validation is all-file
and write-free; commit is a sequence of atomic per-file renames with best-effort
rollback for caught errors. A `PATCH_WRITE_FAILED` result means rollback was
verified, while `PATCH_RECOVERY_FAILED` does not claim that no files changed.
The implementation does not claim crash-atomic multi-file visibility and—like
the read-only tools—cannot eliminate a malicious concurrent parent-directory
replacement race with Node path APIs. Ordinary POSIX `rwx` permission bits are
preserved; targets carrying special mode bits are rejected before writing.
Inode-specific ACLs and extended attributes are not guaranteed across
replacement.

Tool batches containing a serial/write-capable tool execute in model-call order,
so reads cannot overlap an `apply_patch` write. Error tool messages are
structured JSON containing `errorCode`, `error`, and optional recovery details,
allowing the model to re-read and retry an exact patch.

## Controlled direct editing

Action 4B keeps `apply_patch` as the Action 4A baseline and adds two narrower
direct-edit protocols:

| Tool | Target contract | Preconditions | Commit |
|---|---|---|---|
| `search_replace` | One existing regular UTF-8 file | Literal, non-overlapping matching; exactly one occurrence by default, or exactly `expectedOccurrences` when explicitly supplied | Same-directory temp file followed by one atomic rename |
| `write_file` | One complete UTF-8 file | Explicit `mode`: `overwrite` requires an existing file; `create` requires a missing target below an existing directory | Overwrite uses atomic rename; create uses an atomic no-clobber hard link then removes the temp link |
| `apply_patch` (4A baseline) | One or more existing regular UTF-8 files | Exact unified-diff offsets and context across every target | Per-file atomic renames with hard-link backups and caught-error rollback |

Missing search text returns `SEARCH_NOT_FOUND`. Multiple matches are rejected as
`SEARCH_AMBIGUOUS` unless the caller supplies an exact positive
`expectedOccurrences`; any count mismatch is write-free and returns
`SEARCH_MATCH_COUNT_MISMATCH`. Matching is literal, case-sensitive, and
non-overlapping. Regex and fuzzy matching are not supported.

Both Action 4B tools share the Action 4A workspace and protected-path policy:
lexical and canonical paths must remain inside `ToolContext.cwd`; all existing
components must be real paths, symlinks are rejected even when they point
inside, and Git metadata, credentials, environment files, dependencies,
generated outputs, trajectories, and ignored local notes are protected. Inputs,
source/result files, and serialized summaries are byte-bounded. Existing files
must be regular, NUL-free UTF-8 without special POSIX mode bits. Overwrites
preserve ordinary `rwx` bits; creates use mode `0600`.

Each Action 4B operation is single-file atomic at commit visibility. A rename or
no-clobber link failure means this tool did not commit or clobber a target and
returns `EDIT_WRITE_FAILED`; a concurrent actor can still change or create that
path independently. A failed pre-commit temp cleanup returns
`EDIT_RECOVERY_FAILED` with `committed: false` and the retained workspace-relative
temp path. The create cleanup variant can report `committed: true` when the
target was created atomically but its redundant temporary hard link remains.
Files are re-read immediately before commit to reject stale overwrites, but Node
pathname APIs still cannot eliminate malicious concurrent parent replacement
between the final check and OS operation. The implementation also does not claim
power-loss durability because it does not fsync the containing directory.

`search_replace`, `write_file`, and `apply_patch` are serial tools. If any model
tool-call batch contains one, the whole batch executes in model-call order so
reads and other writes cannot overlap it. All failures use the same structured
`ToolObservation` and AgentLoop `role: "tool"` JSON error path. This ordering is
scoped to one `ToolRegistry.executeCalls` / AgentLoop batch; separate AgentLoop
instances can still race and depend on the stale-target and no-clobber checks.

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

One bounded MiniMax China live validation succeeded on 2026-07-26.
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

### Explicit MiniMax compatibility host

Action 17 adds a separate live host without changing the offline CLI:

```bash
npm run tui:minimax
```

This command is intentionally interactive-only. Before it reads `.env` or
constructs the MiniMax adapter, it states that real requests may incur charges
and that task text, selected conversation context, tool definitions, and tool
results may leave the machine. It starts only after the user enters the exact
confirmation word `LIVE`. Missing configuration, either non-TTY endpoint, EOF,
interrupt, any other confirmation, and bootstrap failure all stop before the
first model request.

The live host explicitly composes the existing Anthropic-compatible adapter,
nine-tool interactive registry, `AgentLoop`, `AgentSession`, safe `AgentEvent`
renderer, one-call approvals, cooperative cancellation, and process-local
recovery. It does not make ambient credentials select the offline command:
`src/cli/main.ts` remains deterministic FakeModel-only, while `tui:minimax` reads
only the allowlisted MiniMax fields from a regular, bounded UTF-8 `.env` file.

Provider continuation state and thinking blocks remain private in Session
memory for correct tool-turn continuation. The Action 17 host uses a discarding
trajectory sink and fixed safe startup errors, so API keys, request headers,
provider state, and thinking are not written to terminal output, trajectories,
or logs. The provider adapter fixes SDK logging to `off` with a silent logger,
so ambient `ANTHROPIC_LOG` cannot enable request/response logging. Model errors
and tool results are rendered only through the existing
bounded safe event/result projection. Live smoke testing still requires
separate explicit execution authorization; the normal test suite uses only
mock adapters and no network.

## DeepSeek V4 Flash Responses API

Action 18 adds a separate non-streaming adapter for DeepSeek's official
stateless [`POST /responses`](https://api-docs.deepseek.com/api/create-response/)
endpoint. It does not replace the Anthropic adapter
or change `AgentLoop`, Approval, `ToolRegistry`, Session cancellation, the
offline CLI, or renderer authority.

The adapter maps the generic `Message[]` history into complete stateless input
items on every request:

- system/user/assistant text becomes `message` items;
- generic assistant `ToolCall`s become `function_call` items;
- tool observations become paired `function_call_output` items;
- exact raw `reasoning`, `message`, and `function_call` output items are replayed
  from a bounded adapter-local memory cache across tool rounds.

Raw reasoning/Responses items are never assigned to `providerState`, so they do
not enter normal Session/Thread snapshots, live checkpoints, renderer events,
trajectories, or logs. If the adapter-local continuation cache is unavailable,
the provider-neutral text/tool history is reconstructed without inventing
reasoning. Generic safe text and `ToolCall` values still follow the existing
Core contracts.

Only existing host-owned function tools are sent. The request contains no
`web_search`, `previous_response_id`, `store`, or `parallel_tool_calls` field;
an unexpected server-side search/custom-tool response fails closed. DeepSeek
may return multiple function calls, while the unchanged `ToolRegistry` remains
authoritative for parallel read-only batches versus serial/approval-gated
batches.

DeepSeek is the default live provider for TUI and production GUI entrypoints:

```bash
cp .env.example .env
# Set the DEEPSEEK_* values in the existing ignored project-root file.
npm run tui:live
```

`npm run tui:deepseek` is an equivalent explicit alias. The Host reads only the
allowlisted `DEEPSEEK_*` fields from `.env`, and only after an interactive user enters the exact
confirmation `DEEPSEEK LIVE`. Configuration is fixed to
`https://api.deepseek.com` and `deepseek-v4-flash`; unrelated environment keys,
alternate endpoints/models, symlinks, oversized files/limits, and non-UTF-8
files fail closed. The live host discards trajectories and uses fixed safe
provider errors. No automatic provider fallback or live validation is part of
the deterministic test suite; offline FakeModel remains a separate explicit
mode.

## Current architecture

```text
src/
├── agent/          # Agent control loop
├── approval/       # Exact-input fail-closed approval callback contract
├── cli/            # Interactive input and safe plain/JSON event rendering
├── context/        # Bounded read-only Repo Map and context selection
├── context-resume/ # Shared checkpoint, settings, deletion, and fresh-run recovery Core
├── core/           # Shared message, tool, result, and trace contracts
├── config/         # Secret-safe live model configuration
├── electron/       # Minimal local desktop main/preload/IPC foundation
├── evaluation/     # Isolated fixtures, deterministic graders, budgets, reports
├── extensions/     # Declarative manifest, registry, policy, bootstrap, projection
├── hooks/          # Restricted read-only subscriptions, dispatch, lifecycle, projection
├── models/         # FakeModel plus MiniMax Anthropic and DeepSeek Responses adapters
├── persistence/    # Sealed checkpoint contract and Host-owned local file store
├── plugins/        # Declarative local bundle validation, lifecycle, bridge, projection
├── runtime/        # Direct, cancellable, bounded process execution
├── session/        # Multi-turn state, context boundaries, and safe events
├── skills/         # Declarative Skill decode, discovery, routing, projection
├── thread/         # Long-lived Threads, safe history, store, and compression
├── tools/          # Registry, workspace tools, controlled editing, and command policy
├── verification/   # Core-owned plans, freshness, safe projections, and exact gates
└── trajectory/     # Versioned sinks, bounded workspace summaries, read-only replay
```

## Offline Evaluation Harness

Action 7 adds six small offline tasks under `evaluation/fixtures`. Every run
copies its base fixture into a fresh temporary workspace, invokes only an
`EvaluationAgent` adapter, captures budgets and a sorted hashed diff, and applies
hidden deterministic file/JSON/diff checks. Passing workspaces are deleted;
failed or budget-exhausted workspaces are retained with their path and evidence.

The Agent Harness owns the model/tool loop and permissions. The Evaluation
Harness owns tasks, isolation, budgets, grading, retention, and report output.
It accepts only an optional trajectory reference or minimal summary, keeping
grading independent from Action 6's replay implementation and preventing a
trace from being treated as correctness proof. See
[`evaluation/README.md`](evaluation/README.md) and
[`evaluation/report.schema.json`](evaluation/report.schema.json).

All Action 7 tests use deterministic fake agents and local fixtures. No MiniMax
evaluation or other live API call runs by default.

## Offline edit-protocol ablation

Action 8 adds a schema-versioned experiment matrix on top of the Action 7
Evaluation Harness. It compares `patch-only`, `search-replace-only`, and
`write-file-only` while holding the adapter, system prompt, read-only tools,
task instruction, isolated fixture, maximum steps, time/token budgets, usage
script, and repetition schedule constant.

The primary comparison includes only five existing-file tasks supported by all
profiles. The file-creation task is explicitly `not_applicable` for patch and
search/replace, remains `profile_only` for whole-file writing, and is excluded
from cross-profile denominators. The offline FakeModel baseline records task
success, edit failures and recovery, steps, model calls, token availability,
duration, edit attempts, unexpected diffs, and stop reasons. It validates the
experiment machinery; it does not claim that one protocol performs better with
a real model.

```bash
npm run experiment:offline -- \
  --experiment-id action-8-offline-baseline \
  --repetitions 2
```

Raw reports and learner-facing JSON/Markdown aggregates are saved under the
ignored `reports/generated/action-8/` boundary with exclusive writes and size
caps. See [`evaluation/README.md`](evaluation/README.md) for metric definitions,
schemas, privacy limits, and the fail-closed live-plan boundary.

## Shared AgentSession and streaming offline CLI

Action 10 upgrades the Action 9 REPL through a shared, process-local
`AgentSession`:

```bash
npx --no-install tsx src/cli/main.ts
```

The standalone entrypoint always constructs a deterministic repeating
`FakeModel`; it does not read `.env`, inspect ambient credentials, or construct
a live provider. It registers the existing bounded `list_files`, `read_file`,
`search_code`, exact-policy `run_command`, `apply_patch`, `search_replace`, and
`write_file` tools through the Action 13 interactive toolchain. Built-in
commands cover help, the unified `tools` safety description, clear, exit, and
an explicitly process-local `reset` (same session ID) and `new` (new session ID). Consecutive ordinary tasks
reuse the prior user/assistant/tool messages and private provider continuation
state through the existing `AgentLoop`. The compatible `AgentLoop.run(task)`
entrypoint remains unchanged for non-session callers.

The Session owns messages, ID, `idle`/`running` state, run exclusion, and
deterministic context selection. Defaults are 128 session-controlled messages
and 256 KiB of structured-clone encoded message data. Before a run, complete oldest user
turns are removed until both limits fit; the reason and omitted/retained counts
are recorded as a context boundary. A new task that cannot fit by itself fails
before the model or tools execute. Completed and `max_steps` runs commit their
messages; failed and cancelled runs do not leave incomplete tool-use history.

`AgentEvent` is a provider-neutral projection for the CLI, future TUI, and
future GUI: run started, task-state changes, context boundary, model
requested/responded, assistant text, tool requested/result, recovery
availability, and completed/stopped/failed/cancelled terminal events.
Events intentionally exclude task text, model request messages, provider state,
request headers, tool inputs/outputs, and raw errors. Assistant text is
byte-bounded and common credential forms are redacted. This event boundary is
separate from Action 6 trajectories, whose ignored local response records may
still retain sensitive provider state.

Action 11 consumes that safe stream through a bounded presentation-only queue.
The baseline renderer is non-fullscreen and colorless, so plain output is stable
across TTY, non-TTY, redirected, narrow, and resized terminals without reading
terminal dimensions. JSON mode provides one valid object per event for injected
automation hosts. Terminal control, ANSI, C1, line-separator, and bidi-control
code points are made visible rather than executed. Overflow is explicit, and
renderer enqueue/output/flush/close or unsubscribe failures cannot change the
AgentLoop result. The renderer does not receive task text, tool input/output,
provider state, request headers, or raw errors.

Ctrl+C while idle exits cleanly. During a task, the first Ctrl+C aborts the
Session, model adapter, and tool runtime through one `AbortSignal`; a second
interrupt exits the CLI if the runner does not settle. Cooperative adapters
return an explicit `cancelled` result and trajectory. An in-process adapter or
tool that ignores the signal cannot be killed by this protocol, so the Session
remains `running` until that work settles; forced CLI exit does not prove the
resource stopped. A future live host needs a stronger subprocess/provider
cancellation boundary.
Failures render bounded status metadata without echoing raw prompts, messages,
or exception details. See [`src/cli/README.md`](src/cli/README.md).

Action 15 adds a deliberately process-local recovery boundary. Cooperative
cancellation is observable as `running`/`waiting_approval`/`cancelling`/
`cancelled`; approval waiting uses the same signal and cannot execute after
cancellation. A cancelled run leaves the last complete history unchanged and
publishes one metadata-only recovery candidate. `resume` requires a new user
instruction plus explicit confirmation, creates a new run ID, and requires
fresh approvals. It does not persist sessions, execute trajectories, restore
grants, or replay old tool calls. Reset/new clears the candidate. A
non-cooperative in-process resource still cannot be hard-killed.
`max_steps` is separately observable as `interrupted`/`run_stopped`; it is not
reported as completed and does not create a cancelled-run recovery candidate.

## Persistent Threads and semantic context compression

Action 18 adds a long-lived, project-bound `Thread` above short-lived runtime
`AgentSession`/Run objects. The Host-owned file store persists a stable opaque
Thread ID, bounded fixed metadata, common-secret-redacted user/assistant chat,
safe event indexes, terminal run references, and an optional controlled
semantic summary. Restarted processes can list and open those Threads without
constructing a model, tool registry, approval, workspace grant, or executable
resume action.

The Thread schema cannot represent checkpoints, trajectories, provider state,
raw tool input/output, approvals, grants, environment values, storage paths, or
old tool calls. Failed, cancelled, and `max_steps` runs retain safe terminal
evidence but do not enter chat/model context. Every continuation requires a new
instruction, a new runtime Session/Run, repeated current workspace/permission
validation, a fresh approval boundary, and `allowSessionGrants: false`.

Before the configured model-context budget is exceeded, complete older turns
are summarized through an injected `ThreadSummarizer`; recent complete turns
stay verbatim and full redacted chat remains on disk. The provided
`ModelThreadSummarizer` uses the existing `ModelAdapter` with an empty tool list
and treats source text and summary as untrusted historical context. Unit tests
use `FakeModel`; no GUI/TUI/Electron/live-provider wiring or real request is
part of Action 18. See [`src/thread/README.md`](src/thread/README.md).

## Checkpoint persistence and Context/Resume Core

`src/persistence/session-checkpoint.ts` adds an independently integrable,
schema-versioned checkpoint data model without changing any current Session,
Host, GUI, trajectory, or live runtime behavior. It provides strict decoding,
deterministic SHA-256 corruption detection, hard message/context/run/recovery
and total-byte limits, bounded newest-first retention, and local fixtures.

Checkpoint replay is an inspection-only projection with model/tool/workspace
execution fixed to `false`. A crash-recovery candidate is metadata only:
execution stays blocked and requires a new run, explicit user confirmation, a
fresh instruction, fresh approvals, and workspace/grant revalidation. It never
restores provider state, approvals, or grants and never replays old tool calls.
The Host-owned file store beneath this contract adds restrictive local
permissions, owner locking, bounded recovery/quarantine, atomic checkpoint
writes, tombstone deletion, deterministic retention, and an explicit store
migration boundary.

The shared schema-v1 `ContextResumeCore` now captures sealed checkpoints only
from trusted `AgentSession` state, lists blocked crash candidates, owns
confirmed session deletion, and keeps executable resume separate from replay.
Resume matches an exact opaque checkpoint/candidate binding, requires a fresh
instruction and confirmation, repeatedly revalidates the current workspace
grant, allocates a new run ID, creates a fresh approval session, and restores
only bounded provider-neutral user/assistant context. It never restores
provider state, old approvals/grants, tool calls, or process-local recovery
authority. Only the latest checkpoint can authorize recovery; a mandatory
terminal safety-successor consumes a settled recovery attempt while preserving
older checkpoints for read-only replay. `FileSharedSettingsStore` adds a bounded Core business settings
schema with v0 migration, safe-default failure modes, revision CAS for
same-Host concurrent windows, and atomic mode-0600 writes.

No Context/Resume browser/HTTP/IPC/Electron product wiring, settings UI,
resume/delete controls, export/download, external network, or provider wiring
is included in this foundation.

The payload digest is not an authenticity mechanism. Persisted message content
may still contain sensitive task or tool text even though structured provider
state, tool-call inputs, approval state, grants, and environment data are
excluded. See [`src/persistence/README.md`](src/persistence/README.md) and
[`src/context-resume/README.md`](src/context-resume/README.md) for the exact
authority and integration boundaries.

## Bounded read-only Repo Map and context selection

Action 14 adds a provider-neutral, process-local Repo Map core below future
CLI/TUI/GUI hosts. `buildRepoMap` walks only the canonical workspace and emits
versioned directory/file metadata: normalized paths, language, byte size,
content digest, key-file marker, and bounded lightweight symbols/dependencies.
It never stores complete file content, calls a model, uses the network, or
mutates the workspace.

Every variable dimension has a hard limit: visited entries, directories, files,
depth, per-file bytes, aggregate read bytes, symbols, dependencies, and complete
serialized map bytes. Results report skipped categories, truncation reasons, a
lower bound for omitted entries, and the existing `list_files` / `read_file` /
`search_code` recovery strategy when the host registers those tools. A missing
workspace or unsafe/unreadable `.gitignore` returns a degraded summary instead
of blocking the AgentLoop.

Traversal skips built-in generated/dependency directories, layered `.gitignore`
matches, protected credential paths, symlinks, non-regular files, oversized
files, NUL/binary data, and invalid UTF-8. As with the Action 2 tools, Node path
APIs cannot provide descriptor-relative protection against a malicious process
replacing a checked parent directory concurrently; paths and opened file
identity are revalidated without claiming race-free containment.

`selectRepoContext` ranks only map metadata under explicit entry/byte budgets.
Its observable result records selection reasons, omitted counts, the exact map
snapshot, and a mandatory reminder to read current target files before acting.
`RepoMapCache` is memory-only: unchanged content-hash nodes can reuse parsed
metadata, while a successful write host can explicitly invalidate related
relative paths. Action 14 itself does not persist a cache or alter Session
messages, permissions, streaming, tools, or provider selection; Action 23
provides the separately reviewed shared runtime wiring below.

## Fail-closed approval callback and CLI gate

Action 12 adds the first execution-time approval boundary without expanding the
tool set or enabling a live provider. Every `Tool` must now declare an explicit
`allow`, `ask`, or `deny` permission mode. The bounded read-only workspace tools,
exact `pwd`/`ls` command policy, and deterministic echo utility are explicitly
allowed. `apply_patch`, `search_replace`, and `write_file` are explicitly
`ask`; a missing callback, non-interactive host, rejection, cancellation,
timeout, callback failure, stale response, invalid input snapshot, unknown
tool, or static denial all fail closed before the tool handler runs.

An `ask` callback receives only a credential-redacted, control-character-safe
summary plus a SHA-256 digest bound to the tool name, lexical workspace, and
exact normalized JSON-compatible input snapshot. Approval responses must echo
the global UUID request ID and digest. Sparse arrays, negative zero, symbol
keys, cycles, and non-JSON values are rejected; null-prototype normalization
preserves special JSON keys such as `__proto__` without digest ambiguity. The
registry executes the approved snapshot rather than the caller's mutable
object, never exposes the callback to the tool handler, and treats every `ask`
call as serial even if the tool incorrectly claims parallel safety. Tool-internal path, schema,
protected-file, atomic-write, command, timeout, and cancellation checks still
run after approval; the UI is not the security boundary.

The Action 10 event stream now includes metadata-only
`approval_requested`/`approval_resolved` events with run-local tool IDs. The
interactive CLI offers a one-call `y`/`yes` prompt; every other response
denies. Both stdin and stdout must be TTYs, and approval reads discard ordinary
lines buffered before the prompt boundary, so piped or pre-entered text cannot
become consent. Approval waits are bounded and use the same AbortSignal as the
Session and tool run.

This scoped Action 12 baseline does not yet implement layered global/project/
user rules or a permanent-deny store. Those broader policy-engine items remain
roadmap work and must not be inferred from the callback gate.

GUI G4's Host/Core foundation adds a separate, strict Approval Core schema
version `2` without changing the renderer/Core schema-v1 bundle. The trusted
Host exposes `/api/approval` for bounded inspection, exact response binding,
revocation, and session close; the current renderer has no approval controls
and no generated GUI asset was changed.

Each process-local session retains at most 8 pending approvals and 64 grant
records. A reusable grant is limited to one session, one tool, the exact
workspace-bound Action 12 call digest, the exact current tool-policy digest,
and one of the fixed 5/15/30-minute durations. The policy fingerprint covers
the permission mode/reason, input schema, read-only classification, and
execution mode. The decision command must echo the approval, session, run,
safe tool-call, both digests, and request-expiry identifiers. Stale, replayed,
cross-run, cross-session, expired, unknown, or extra fields fail closed.
Revoked and expired states remain inspectable within the bounded record set.

Normal runs may re-evaluate an active exact-input plus exact-policy grant on
each `ask` call. The registry recomputes policy after an asynchronous approval
wait. After trusted tool preflight, a synchronous Core validator rechecks that
the one-shot authorization or exact session grant is still live, then the
dispatcher enters the handler in the same JavaScript turn. Retry and recovery
runs are marked `fresh_only`; recovery enforces this inside `AgentSession` even if a
misconfigured caller supplies an old opt-in field, so an older session grant
cannot replace promised fresh approval. Static `deny`, project-grant
revalidation, protected-path/command checks, input/schema bounds, and atomic
write checks remain authoritative after approval. Closing/resetting a session,
evicting it, or closing the Host denies pending requests, revokes active
grants, and aborts active work. The Host checks lifecycle and cancellation
again after asynchronous grant revalidation and before entering a tool
handler. A Host-close race during new project-grant persistence either aborts
before commit or rolls back the newly created record before returning
`HOST_UNAVAILABLE`. This foundation adds no global/project/user precedence, permanent
deny, renderer approval card, Electron capability, provider, network, or
persistent authorization.

## Interactive safe coding toolchain

Action 13 connects the seven existing controlled tools to the offline
interactive host without adding a new filesystem, command, Git, network, or
provider capability. `ToolRegistry.descriptions()` is the shared runtime
description: it clones the model-facing definition and reports the effective
`readOnly`, `concurrentSafe`, permission mode, and bounded reason. The CLI
exposes this metadata through `tools` / `/tools` with terminal-safe rendering.

Read-only classification is opt-in. A tool that omits it is treated as
potentially mutating and cannot run concurrently even if it claims parallel
execution. Only an explicitly read-only, parallel, `allow` tool is eligible for
parallel batches. The three editing tools remain non-read-only, `ask`, and
serial; missing or non-interactive approval still fails before their handlers
run. `run_command` remains limited to the original direct `pwd`/`ls` tuples and
does not accept Git, package scripts, paths, arbitrary flags, shell expressions,
or network commands.

Because the standalone host now exposes write-capable tools, it no longer
claims a `declared_read_only` workspace diff. Until a bounded snapshot capture
is supplied by a stronger host, the run reports the existing honest
`unconfigured` / `unavailable` workspace-diff state. Action 23 adds bounded
Core-observed current-task change metadata and Repo Map invalidation wiring, but
pre-existing Git status, diff contents, rename/delete/mkdir, layered grants,
and arbitrary Git/shell remain future,
separately reviewed work.

## Core-owned verification closure

Action 22 adds a separate `run_verification` capability without widening
`run_command`. Core observes successful write-tool effects, fingerprints the
bounded change set, and creates a plan containing candidate focused/full gates,
selection reasons, risk/approval metadata, and an exact workspace revision.
Known source/test/configuration/documentation changes select only fixed local
TypeScript, Vitest, and demo argv. Unknown mutation, generated output,
unsupported scope, or unavailable freshness produces `no_reliable_gate` or
`needs_user_decision`; it is never reported as passing.

The trusted Host runs selected gates with `shell: false`, bounded output,
timeout/cancellation, an explicit non-secret environment, and macOS Seatbelt
network denial. Other platforms fail closed until they have a separately
reviewed isolation adapter. The existing exact-input approval, grant
revalidation, policy digest, cancellation, and handler-entry liveness remain
authoritative. A caller supplies only the current plan/digest/gate/revision
binding—never executable, argv, cwd, environment, or network policy.

After a Core-observed write, shared task state enters `verifying`. Completion
requires fresh passes for every selected gate; failures may be repaired and
replanned, while timeout, cancellation, denial, or unreliable selection cannot
be called complete. Confirmed recovery starts a new run, re-fingerprints current
known changes, creates a new plan, and requires fresh approval. TUI and GUI
consume the same renderer-safe plan/result projection, which cannot represent
paths, argv/cwd, diagnostics, raw tool I/O, provider state, credentials,
reusable authorization, or execution authority. See
[`src/verification/README.md`](src/verification/README.md).

The current GUI Host remains read-only and therefore does not register the
verification executor or import its process runtime into the Electron
foundation. Its strict contract and views consume the shared event projection;
future GUI write-tool wiring must stay in trusted Host code and pass a separate
Electron capability review.

## Project understanding and context management

Action 23 wires project understanding into the shared `AgentLoop` used by the
offline/live TUI and the trusted GUI Host. Before every normal instruction and
fresh-only recovery run, `ProjectContextManager` re-reads bounded root
`AGENTS.md`, `CLAUDE.md`, and `.github/copilot-instructions.md` files, rebuilds
the existing Repo Map, selects only task-relevant structure hints, and creates
a Core-owned serializable task working set. Nested `AGENTS.md` / `CLAUDE.md`
files are recorded as scoped on-demand sources rather than globally injected.

The working set carries a bounded goal, source-linked constraints and confirmed
facts, files read/modified, open items, risks, verification state, and explicit
invalidations. It stores digests and safe metadata for tool observations, never
raw file bodies or raw tool output. Successful known writes invalidate related
facts and Repo Map entries; an unknown mutation clears the map cache and marks
all derived facts stale. Recovery rebuilds current rules and structure and adds
the existing new-run/revalidation/fresh-approval/no-replay constraint instead
of trusting an old summary.

Context is tiered and capped: rules, Repo Map selection, working set, and the
complete injected prompt each have hard byte/count budgets. Existing Thread
compression still summarizes only complete older chat turns and retains recent
turns; project context is rebuilt outside chat history so old project facts do
not become durable conversation truth. The task working set remains
process-local in this Action and is rebuilt from current sources on a later
instruction; it is not added to Thread/checkpoint persistence.

On-demand understanding stays narrow. `search_code` can return up to three
bounded context lines around each literal match. `inspect_workspace_changes`
reads only the Core working set and returns bounded safe relative paths for
changes observed during the current task. It never runs Git, returns diff/file
content, or claims coverage of pre-existing workspace changes. Existing
`list_files`, `read_file`, and Repo Map dependency hints remain the path for
deeper inspection.

TUI and GUI receive the same `project_context_ready` event projection. It
contains only counts, readiness/freshness, verification state, and budget use;
task text, file paths, rule content, source digests, raw tool I/O, provider
state, credentials, approvals/grants, and execution authority cannot fit the
renderer contract.

## Scope

Actions 0 and 1 establish the project harness and testable agent loop. Action 2
adds bounded read-only workspace inspection. Action 3 adds the minimal
fail-closed command runtime above. Action 4A adds controlled unified-diff
editing; Action 4B adds exact search/replace and explicit whole-file
create/overwrite tools while preserving 4A for later ablation. Action 6 adds
reviewable versioned trajectories, content-free workspace summaries, and
read-only replay. Action 7 adds isolated offline tasks, deterministic graders,
budgets, stable reports, and an adapter boundary for AgentLoop execution.
Action 8 adds the first offline edit-protocol ablation framework. Real MiniMax
ablation remains deferred until explicit user authorization; executable resume
is not part of this Action 8 scope. Action 9 adds the interactive offline CLI
baseline. Action 10 adds the shared process-local Session/Event/context/cancel
Core. Action 11 adds bounded, failure-isolated terminal event rendering with
explicit backpressure. Action 12 adds the scoped fail-closed approval callback,
approval events, and CLI one-call approval gate without layered rules or
reusable grants. Action 13 connects the existing controlled coding tools and
their unified fail-closed runtime description to the offline interactive host;
Git and validation-recipe expansion remain deferred. Persistent session storage,
trajectory execution, cross-process resume, and live-provider authorization
also remain deferred.
Action 14 adds the bounded read-only Repo Map/context-selection core without
persistent indexing or automatic write-tool wiring.
Action 15 adds observable cooperative cancellation and confirmed process-local
recovery without persistent resume or tool-call replay.
Action 16 adds a deterministic offline TUI evaluation and private release gate.
It exercises the composed Session/event/approval/controlled-tool/cancellation/
recovery path, reruns fair Action 4A/4B plus context/Repo Map/resume ablations,
and produces a hidden-rule-free public report with explicit budgets. Its local
Node 20.19.5 package smoke uses a clean offline install, macOS PTY and non-TTY
entry checks, FakeModel demo, read-only replay, SHA-256 manifest, and packaged
offline gate. Live-provider modules are excluded from the candidate; MiniMax is
always recorded as unauthorized and not run. The candidate is private and
`UNLICENSED`; npm publish, tag, remote release, merge, and push are not implied.
Action 22 adds Core-owned verification planning/execution and evidence-gated
completion. Its real-model evaluation surface is design-only and disabled:
there is no adapter, credential loader, request, network, capture writer, or
fallback. Enabling or running live evaluation remains a separate authorized
Action.
Action 23 rebuilds bounded project rules, Repo Map selection, and a structured
task working set for normal/recovery runs, adds minimal contextual search and
current-change metadata, and shares one path-free projection across TUI/GUI.
Action 24 adds Core-owned plan orchestration; Action 25 adds de-identified
observability and the fixed non-executable Harness Bench. Action 26 adds only a
declarative extension manifest/registry/policy/bootstrap seam. Action 27 adds
the instruction-only Skill runtime. Action 28 adds the controlled MCP client
and Tool adapter. Action 29 adds declarative local Plugin bundle lifecycle and
contribution revocation. Action 30 adds restricted read-only Hook observation.
Action 31 is the final A26-A31 extension stage and implements only controlled,
single-level, fixture-executor orchestration; it does not enable a real or
recursive Sub-Agent runtime.

## Local FakeModel GUI Host

GUI Roadmap G1B/G2 adds a loopback-only local Web Host over the same
`AgentSession` and safe `AgentEvent` Core used by the CLI/TUI:

```bash
nvm use
npm run start:gui
```

The renderer can request a trusted native directory picker, select an authorized
project and one of its bounded process-local sessions, create/reset a session,
submit a task, synchronize/poll ordered Core events, and cancel the exact active
run. G2 separates renderer drafts from Core-confirmed user messages, presents
metadata-only tool activity and honest error/evidence cards, marks duplicate /
gap / reconnect / partial-history state, and pages a 500-event renderer cache
through a default 120-event DOM window. Its additive schema-v1 contract contains
only opaque project/grant/session/run identifiers and bounded display data; no
renderer request accepts `path`, `cwd`, tool input/output, provider state, or
executable trajectory data.

The Host stores the minimal project list separately from a mode-0600 backend
grant vault and revalidates canonical path plus directory device/inode before
each project-scoped operation. It owns FakeModel, AgentLoop, the existing
read-only ToolRegistry, trajectory, and cancellation controller. The browser
bundle contains none of those implementations or any live-provider setup.
One mode-0600 owner lock allows only one Host to mutate a persistent grant
store; shutdown drains HTTP and in-flight mutations before releasing its token.
A crash-stale lock fails closed for manual recovery instead of being
automatically taken over.
Unknown schemas/fields fail closed, event duplicates are ignored, gaps are
explicit, and ask-capable tools are denied by default. The HTTP transport binds
`127.0.0.1` and requires exact Host/Origin plus a random HttpOnly same-site
capability cookie. A retry submits only a retained source run ID: the Host
retrieves the original task, allocates a new run, revalidates the grant and
permissions, injects the Core re-read/no-replay directive, and obtains fresh
approval handling. It never accepts or replays old tool calls. Session, event,
retry, and evidence state remains process-local; trajectory/diff content is
reported as not exposed rather than inferred. G1B/G2 does not read `.env`,
enable MiniMax, or add Electron/network functionality.

GUI Roadmap G3 adds a separate schema-v1 read-only Workspace/File/Diff
Inspector endpoint and a third renderer panel. The renderer cannot submit a
path or `cwd`; it can only return project/grant IDs and short-lived opaque
inspection, entry, and preview IDs created by the Host. Every request
revalidates the original project grant, and all containment, canonical-path,
file-identity, protected-path, ignored-path, and symlink checks remain in the
Host.

Directory pages return at most 100 sorted entries after visiting at most 1,000
entries. An inspection registers at most 1,000 entries. File previews accept
regular UTF-8 text up to 64 KiB; binary, invalid UTF-8, and larger files return
only bounded unavailable metadata. A preview establishes an opaque baseline
for a later 64 KiB-bounded unified diff. Unchanged or unavailable current
content uses an explicitly content-free evidence level, and changed files mark
the old preview stale. Relative display paths and content are mounted only as
text under the existing same-origin CSP.

G3 adds no edit, approval, Shell, Git, resume, Electron, provider, or network
capability. Tool/trajectory inspection and write-triggered Repo Map/file-tree
invalidation remain future work.

## G4 approval presentation and end-to-end wiring

GUI Roadmap G4 has a browser-safe presentation and transport layer under
`src/gui-approval`. It models `pending`, `approved`, `denied`, `cancelled`,
`withdrawn`, `expired`, and `revoked` as Core-owned facts, renders
system-distinguished cards, and provides deterministic FakeModel fixtures.
Current schema-v1 approval events remain display-only: their free-form summary
is withheld and unavailable digest/expiry/grant fields remain explicit
Approval Core v2 placeholders.

G4 end-to-end wiring now compiles this layer into the local browser bundle and
feeds it only a Host-produced path-free Approval Core v2 projection. The
renderer gets opaque binding IDs, call/policy digests, expiry, tool category,
lifecycle state, and revocation-only handles. Grant cards expose only short
call/policy digest prefixes so same-tool exact-input grants are distinguishable;
the renderer gets no raw summary/tool
input/output, filesystem location, provider state, internal authorization ID,
Node/Electron API, or external endpoint.

The fixed same-origin transport exposes no generic decision API. Separate
allow-once, fixed five-minute exact-input session allow, deny, exact-run cancel,
and revocation commands echo the complete approval/session/run/tool-call/
digest/expiry binding. `/api/approval` rejects trusted management commands from
renderer traffic. Host revalidates project grant and lifecycle before
resolution, then the existing ToolRegistry rechecks current policy, trusted
preflight, authorization, abort state, and protected tool rules immediately
before handler entry. `approved` remains an approval fact, never a claim that
the handler completed; cancel remains a request until the Core event stream
reports the run terminal state. Failed or inconsistent projections disable all
controls, and an authoritative snapshot that omits a pending request withdraws
its old buttons immediately. The default GUI Host still registers only read-only
tools; ask/write behavior is exercised through deterministic offline injected
tools rather than adding GUI write authority.

## G6 secure Electron desktop and live provider boundary

The desktop reuses the same browser renderer through a conservative Electron
main/preload boundary. Main owns native pickers, the private storage root,
Local GUI Host, lifecycle, and seven fixed IPC handlers. The normal development/
production entry reads only allowlisted `DEEPSEEK_*` values from the external
Host-owned `~/Library/Application Support/studyAI/live.env` and defaults new
sessions to DeepSeek V4 Flash Responses. It never reads live configuration from
the application bundle or the project-root `.env`. MiniMax remains an explicit
compatibility provider. A separate offline debug entry never reads live
configuration and keeps FakeModel for deterministic package smoke and local
debug delivery.

The BrowserWindow disables Node integration, workers/subframes Node, DevTools,
webviews and insecure content. A file-local CSP allows no network connections,
frames, workers, forms, external media, or object loads. Main denies all
navigation, new windows, downloads, webview attachment and permissions.
Closing the window/app or losing the renderer closes the Host before exit,
which cancels active work and does not auto-resume anything.

Renderer snapshots contain only bounded provider status and each session's
`offline_fake`, `deepseek_live`, or `minimax_live` label. API keys, endpoints, headers, raw
provider requests/responses, thinking, and provider continuation state never
cross IPC. Invalid or missing live configuration prevents session creation
with a fixed safe error and does not fall back. Live sessions use only the
existing grant-validated read-only GUI tools, discard trajectories, and are
excluded from checkpoint/resume persistence. Offline Context/Resume remains
unchanged. No deterministic test or package smoke performs a real DeepSeek or
MiniMax request.

Build and test this source-only foundation without starting Electron:

```bash
npm run build:electron-foundation
npx --no-install vitest run tests/electron-foundation.test.ts
```

Create the fixed, ad-hoc-signed offline debug application from a clean committed
worktree with the locked local Electron runtime:

```bash
npm run package:desktop:debug
# artifacts/studyAI-debug.app
```

The packaging gate uses Node 20.19.5, rejects dirty source before and after the
build, copies only an allowlisted payload, records non-secret commit/time/version/
channel metadata, rejects `.env`/`live.env`/`*.env` anywhere in the bundle, and
runs strict code-sign verification. It does not provide Developer ID signing or
notarization. See [`src/electron/README.md`](src/electron/README.md) for the
exact workflow and production `live.env` location.

The G6 verification Action pins Electron `43.2.0` in a separate private runtime
manifest and lock so its Node 22+ installer requirements do not change the Node
20 Core gate. The npm graph and cached macOS arm64 ZIP pass integrity checks,
and a clean offline reinstall succeeds. For real local package E2E, the runner
copies the runtime and minimal built app into a unique temporary `.app`,
ad-hoc signs only that disposable copy, launches it through LaunchServices with
isolated private paths, and removes it. The smoke verifies the six-method
bridge, FakeModel terminal behavior, renderer Node isolation, no-network CSP,
navigation denial, forged-path rejection, and approval allowlist. The original
runtime is not modified. This is not distribution signing, notarization,
installer publishing, auto-update, multi-platform certification, or real live
provider validation. See
[`src/electron/README.md`](src/electron/README.md).

## Secure local export foundation

The export foundation adds a Core-owned schema-v1 session-summary document and
only two fixed canonical formats: sanitized Markdown and JSON. Exact
allowlisted fields, opaque references, redaction rules, count/byte caps,
fixed error codes, deterministic rendering, and a format-bound SHA-256 digest
are shared Core behavior. No raw checkpoint, tool/provider/approval data,
path, URL, template, environment value, or executable action fits the schema.

The separate Host writer privately invokes a trusted file picker, binds one
five-minute intent to the current project/grant/session/run and export digest,
requires fresh explicit confirmation for every write, and requires an
additional exact overwrite flag for an existing file. It uses a mode-0600
same-directory temporary file plus fsync and atomic no-clobber/new or
rename/approved-replacement commit. Renderer-safe audit projections contain no
path or content.

Desktop product wiring now derives exports only from the exact current
terminal Host-owned run, adapts Electron's native save dialog behind an
abortable path-private boundary, and exposes one strict sender-bound IPC
prepare/confirm projection. Renderer UX chooses only the fixed format and
requires an explicit sensitive-content warning checkbox; existing files use a
separate overwrite action. The real disposable Electron package smoke verifies
the sixth fixed bridge route and an atomic mode-0600 write without returning
the path or content to renderer. See
[`src/export/README.md`](src/export/README.md).
