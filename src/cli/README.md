# Action 10 multi-turn offline CLI

Run the default offline REPL with the repository's installed `tsx` binary:

```bash
npx --no-install tsx src/cli/main.ts
```

The standalone entrypoint always uses a deterministic repeating `FakeModel`. It does not
read `.env`, inspect environment variables, or construct a live provider.
Future live mode must be enabled by a host that explicitly injects a
`CliAgentRunner`; it must not be selected implicitly from ambient credentials.

`runInteractiveCli` owns only terminal interaction. `CliTerminal` isolates
native readline behavior, `CliAgentRunner` isolates execution, and
`AgentSession` owns process-local multi-turn messages, provider continuation
state, context boundaries, run state, events, reset/new, and cancellation.

`reset` clears the current Session while retaining its ID. `new` clears context
and allocates a new Session ID. Neither command loads or writes a persistent
session file.

The shared event stream is intentionally metadata-only except for bounded,
credential-redacted assistant text. It never contains task text, request
messages, provider thinking/signatures, headers, tool inputs/outputs, or raw
errors. Action 11 streaming rendering, Action 12 approval, Action 13 tool-policy
expansion, persistent storage, and executable replay/resume remain out of scope.

Cancellation is cooperative: the signal reaches the Session, model adapter,
and tools. A runner that ignores it may remain active after the CLI's second
interrupt forces the UI to exit.
