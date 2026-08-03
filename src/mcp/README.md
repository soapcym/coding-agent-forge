# Action 28 Controlled MCP Client and Tool Adapter

Action 28 selects MCP protocol `2025-06-18` and a closed subset of
`initialize`, `notifications/initialized`, `tools/list`, and `tools/call`.
JSON-RPC envelopes, discovery schemas, tool inputs, structured outputs,
unknown fields, byte budgets, timeouts, cancellation, and version negotiation
all fail closed. Tests use only the deterministic fixture transport.

`ControlledLocalStdioTransport` is the only other transport surface. It is
disabled by default and accepts only a Host-injected `TrustedLocalStdioPort`
plus an unexpired approval attestation bound to the exact session/run.
It accepts no command, path, environment, secret, URL, HTTP or SSE
configuration; imports no process-spawn API; and cannot discover, download,
install, or automatically start a server. A real Host may construct the port
only after explicit trusted configuration, Action 26 capability grants,
current approval, timeout, and cancellation evaluation. Network transports
are unsupported.

Each server is an Action 26 `mcp_server` contribution. Its closed declaration
binds server id/source/trust/transport/protocol/tool schemas/risk/budgets to an
Extension manifest. `local_stdio` always requests `shell`; each tool may
request only `none`, `filesystem_read`, `filesystem_write`, or `shell`.
Network, secret, renderer Node, approval/state/verification/recovery authority
is rejected. The A26 default-deny policy remains authoritative.

Discovered tools are admitted only when they exactly match the declaration.
They are registered as serial, ask-first tools in the existing `ToolRegistry`.
Read/write/execute/verification risks map to the existing workspace-effect and
Verification workflow. The server receives no Host ToolRegistry, filesystem,
shell, network, approval callback, grant, verification, or recovery authority.
Fresh-only runs close old connections; A26 rejects old grants, and every
connection/call is bound to the exact current session and run.

Observations contain only opaque server/operation references, enums and counts
for lifecycle, handshake, discovery, request, approval/denial, completion,
timeout and cancellation. TUI/GUI receive only status, health, transport enum,
failure category and counts. They receive no raw MCP I/O, server identity,
tool name/schema, command, path, configuration, secret, process/Node handle,
approval/grant, or mutation API.

Not implemented: HTTP/SSE/network transport, server installation/download,
environment/config discovery, or direct MCP-owned Plugin/Hook/Sub-Agent
execution. Action 31 can request an MCP-adapted tool only through the same
parent ToolRegistry and fresh approval seam; it receives no client or server
handle. Live providers and real MCP servers remain disabled and unverified.
