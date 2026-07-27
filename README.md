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

The no-network demo uses `FakeModel` to call `search_code` against this README,
then writes the two-step tool loop to `trajectories/demo.jsonl`. Each step
includes `requestMessages`, a readable snapshot of the system prompt, task,
prior assistant tool calls, and tool results sent to the model. This request
snapshot is provider-neutral and deliberately excludes provider continuation
state, request headers, and API keys.

For local learning and replay, `modelResponse.providerState` retains the complete
provider response blocks, including thinking, signatures, text, and tool calls.
Trajectory files can therefore contain sensitive model reasoning and opaque
continuation signatures. Keep them local: do not commit or share files under
`trajectories/`. The directory's JSONL files are ignored by Git.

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

## Current architecture

```text
src/
├── agent/          # Agent control loop
├── core/           # Shared message, tool, result, and trace contracts
├── config/         # Secret-safe live model configuration
├── models/         # FakeModel and Anthropic-compatible MiniMax adapter
├── runtime/        # Direct, cancellable, bounded process execution
├── tools/          # Registry, workspace tools, patch editing, and command policy
└── trajectory/     # In-memory and JSONL trajectory sinks
```

## Scope

Actions 0 and 1 establish the project harness and testable agent loop. Action 2
adds bounded read-only workspace inspection. Action 3 adds the minimal
fail-closed command runtime above. Action 4A adds controlled unified-diff
editing. Search/replace, whole-file writes, context management, and evaluation
tasks remain deferred to later actions.
