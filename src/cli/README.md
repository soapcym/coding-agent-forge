# Action 9 interactive CLI

Run the default offline REPL with the repository's installed `tsx` binary:

```bash
npx --no-install tsx src/cli/main.ts
```

The standalone entrypoint always uses a deterministic `FakeModel`. It does not
read `.env`, inspect environment variables, or construct a live provider.
Future live mode must be enabled by a host that explicitly injects a
`CliAgentRunner`; it must not be selected implicitly from ambient credentials.

`runInteractiveCli` owns only process-local UI state. `CliTerminal` isolates
native readline behavior, and `CliAgentRunner` isolates agent execution. This
is not a persistent Session, event stream, approval protocol, or GUI state
model; those remain future integration boundaries.
