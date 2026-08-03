# Action 26 Extension Manifest and Registry foundation

Action 26 is a declarative Core/Host-owned foundation only. Versioned manifest
values are passed explicitly by a trusted Host and decoded with a closed schema.
Unknown fields, types, versions, unsafe identifiers, duplicate declarations,
unsupported compatibility, and unresolved dependencies fail closed. Local
source references are opaque identifiers, not filesystem paths.

`ExtensionRegistry` stores metadata and lifecycle state. It does not discover,
download, install, import, evaluate, or execute extension code. It does not read
files, environment variables, configuration values, credentials, provider
state, or raw tool I/O. `ExtensionBootstrap` permits only ordered builtin then
explicit trusted-local registration before sealing the projection.

Capability requests are declarations, never authority. The default adapter
denies every request. A non-default Host policy still requires a fresh exact
extension/capability/session/run/policy grant. Fresh-only recovery rejects all
supplied extension grants, so cancelled or prior-run authority cannot replay.
The model cannot grant shell, network, write, secret, renderer/Node, approval,
state-transition, verification, or recovery authority.

TUI/GUI projections contain only a SHA-256 extension reference, strict semantic
version, enums, and counts. They contain no manifest ID, local reference,
configuration schema reference/value, path, free text, secret, grant, or
mutation method. Extension lifecycle audit is adapted into the existing
free-text-free `ObservationEvent` and aggregate metrics; observer failures are
non-authoritative.

Action 27 now supplies the separate declarative Skill runtime in `src/skills`.
It enters only through this registry, requests no extension capability, and
does not load or execute contribution code.

Actions 28-31 now add controlled MCP, declarative Plugin lifecycle, restricted
read-only Hook observation, and controlled single-level Sub-Agent metadata
through this registry. Hook and Sub-Agent manifests request no capability and
cannot carry code or mutation authority. Still not implemented: remote Plugin
download/install, arbitrary Hook execution, real/remote/recursive Sub-Agent
spawning, remote registry, live provider evaluation, network access, or
evaluator-owned admission. Future work must not weaken ToolRegistry,
Approval Core, VerificationAuthority, plan state, cancellation, or fresh-only
recovery.
