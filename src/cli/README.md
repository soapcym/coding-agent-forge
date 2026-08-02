# Action 10/11/12/13/15 multi-turn event-streaming offline CLI

Run the default offline REPL with the repository's installed `tsx` binary:

```bash
npx --no-install tsx src/cli/main.ts
```

The standalone entrypoint always uses a deterministic repeating `FakeModel`. It does not
read `.env`, inspect environment variables, or construct a live provider.
`npm run tui:live` explicitly launches the DeepSeek V4 Flash Responses Host;
`npm run tui:minimax` retains the Anthropic-compatible MiniMax Host. Neither is
selected from ambient credentials or by this offline entrypoint.
The default runner registers only the existing bounded filesystem tools, exact
read-only `pwd`/`ls` command tool, and controlled edit tools. `tools` / `/tools`
shows their cloned definitions' effective read-only, concurrency, and approval
policy; it does not grant permission.

`runInteractiveCli` owns only terminal interaction. `CliTerminal` isolates
native readline behavior, `CliAgentRunner` isolates execution, and
`AgentSession` owns process-local multi-turn messages, provider continuation
state, context boundaries, observable task state, events, reset/new,
cancellation, and process-local recovery candidates.

An AgentSession-backed runner exposes only the shared safe `AgentEvent`
subscription. During each task the CLI attaches a bounded
`BufferedAgentEventRenderer`, drains events outside the Session observer stack,
then bounded-flushes, unsubscribes, and closes the renderer on completion,
failure, cancellation, or forced CLI exit. Every settled result also receives a
bounded, redacted, terminal-safe plain or JSON summary, including compatible
runners that do not expose events.

The baseline renderer is deliberately non-fullscreen, colorless, and independent
of terminal width. Plain mode emits one stable readable line per event. JSON
mode emits one valid JSON object per event for injected automation hosts.
Control, ANSI, C1, line-separator, and bidi-control code points in display
strings are rendered visibly instead of being executed by the terminal.
The queue is bounded; overflow is reported explicitly. Renderer scheduling,
output, flush, close, and unsubscribe failures cannot replace the AgentLoop
result.

`reset` clears the current Session while retaining its ID. `new` clears context
and allocates a new Session ID. Neither command loads or writes a persistent
session file.

After a cooperative cancellation, `resume` can review the one bounded
process-local recovery candidate. The user must supply a new recovery
instruction and confirm it. Recovery consumes the candidate, starts a new run
ID, uses the last complete Session history, and obtains fresh per-call
approvals. It never restores an old approval, replays a previous tool call, or
loads a persisted checkpoint.

The shared event stream is intentionally metadata-only except for bounded,
credential-redacted assistant text and a bounded approval summary. It never
contains task text, request messages, provider thinking/signatures, headers,
tool inputs/outputs, or raw errors.

Tools marked `ask` use the injected approval callback. In an interactive TTY,
the CLI shows a credential-redacted, control-character-safe summary and accepts
only `y` or `yes` as one-call approval. Any other response denies. Both stdin
and stdout must be TTYs; otherwise the host denies immediately. Lines buffered
before the approval prompt are discarded, so piped or pre-entered input cannot
become consent. Missing callbacks, EOF, cancellation, timeout, stale responses,
and callback failures fail closed in `ToolRegistry` before handler execution.

This baseline streams whole shared events, not provider token deltas,
and does not treat partial display text as a final answer or tool input. Action
13 does not add Git, validation recipes, arbitrary shell, network, or new write
operations. Those expansions, layered policy rules, reusable session grants,
persistent storage, fullscreen terminal control, trajectory execution, and
cross-process resume remain out of scope.

Cancellation is cooperative: the signal reaches the Session, model adapter,
approval wait, and tools. Task-state and recovery events cross the same bounded
renderer. A runner that ignores cancellation may remain active after the CLI's
second interrupt forces the UI to exit.

`max_steps` is rendered as `interrupted`/`run_stopped`, never completed, and
does not create a cancelled-run recovery candidate.

## Default DeepSeek and explicit MiniMax live hosts

`npm run tui:live` (also available as `npm run tui:deepseek`) requires
interactive stdin and stdout, prints a DeepSeek disclosure, then requires the
exact confirmation `DEEPSEEK LIVE`. Only after confirmation does it read the
allowlisted `DEEPSEEK_*` fields from the bounded project-root `.env`. It never
enables DeepSeek server-side `web_search`.

`npm run tui:minimax` retains the Action 17 compatibility host. It prints a disclosure
covering real requests, possible fees, and external transmission of tasks,
context, tool definitions, and tool results, then requires the exact
confirmation word `LIVE`. Only after confirmation does it read the bounded
regular UTF-8 `.env` file and construct the provider.

The host reuses this CLI's Session/Event/approval/cancellation/recovery path and
the same nine controlled coding/verification tools, including bounded
workspace-change metadata. It does not persist an AgentLoop
trajectory. MiniMax provider state and DeepSeek raw Responses continuation are
held only in process-local memory for correct continuation. Fixed safe failure messages prevent raw
configuration or provider errors from reaching terminal output, and the
provider adapter pins SDK logging off regardless of ambient `ANTHROPIC_LOG`.
Missing or invalid configuration, non-TTY execution, EOF, interruption,
refusal, and bootstrap failure all fail closed before a model request.
