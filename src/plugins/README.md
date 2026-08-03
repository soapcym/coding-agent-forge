# Declarative Local Plugin Bundles (Action 29)

Action 29 adds a Core/Host-owned lifecycle for declarative local Plugin bundle
descriptors. A Plugin is a governance and contribution container; it is not a
JavaScript module, executable package, permission grant, MCP launcher, Hook, or
Sub-Agent executor.

## Bundle Manifest v1

`PluginBundleV1` is a closed schema with:

- safe Plugin id and semantic version;
- exactly paired `builtin`, `local`, or `user_approved` source and trust;
- SHA-256 provenance plus canonical manifest integrity;
- declared filesystem/shell capability requests only;
- exact dependency version ranges and Core/platform/architecture compatibility;
- bounded relative config-schema references that are not read by this runtime;
- complete Skill documents, controlled MCP declarations, restricted Hook
  metadata, and enum-only static UI metadata.

Unknown fields, prototypes, accessors, sparse arrays, source/trust mismatches,
unsafe references, duplicate identities, malformed or oversized content,
unsupported authority capabilities, contribution escalation, and digest
mismatches fail closed. Plugin capability declarations still pass through the
Action 26 default-deny policy and exact current grants. Installing a Plugin
never grants a capability.

## Explicit import boundary

The Host must provide one verified in-memory descriptor or one explicit local
JSON descriptor path plus an allowed root, expected transport digest, source,
and provenance digest. The loader does not scan a workspace or home directory.
It does not read environment variables, secrets, package configuration, or a
remote registry; network, npm, download, archive extraction, and automatic
discovery are absent.

The local loader requires canonical absolute paths below the exact root,
rejects symbolic links in every checked component, opens the final regular file
with `O_NOFOLLOW`, applies a 256 KiB budget, verifies file identity before and
after the read, rechecks containment, requires fatal UTF-8/JSON, and compares
the Host-supplied digest. As with other Node pathname-based protections in this
repository, it does not claim descriptor-relative, kernel-enforced containment
against an attacker replacing parent directories at precisely the unchecked
syscall boundary. Exact content and post-read identity/digest checks still fail
closed for ordinary changes.

## Lifecycle and contribution bridge

`PluginLifecycleManager` owns:

```text
stage -> validate -> install -> enable / disable
                           -> upgrade -> rollback
                           -> uninstall
```

Install registers only the Plugin's Action 26 declaration. Enable first passes
current compatibility, dependency, health, and capability policy, then admits
the already-decoded declarations through the existing Action 27 Skill catalog
and Action 28 MCP server registry. It never executes a Skill script, imports a
module, creates a transport, connects a server, or registers an MCP Tool by
itself. Action 30 Hook contributions enter only the restricted Hook registry as
metadata with no observer binding, so Plugin enable cannot execute bundle code.

Disable and uninstall revoke Skill declarations and runtime selections, close
current contributed MCP connections, undeclare servers, and automatically
dispose any ToolRegistry adapters registered through Action 28. They also
remove every Plugin-owned Hook registration immediately. Upgrade and
rollback use an in-memory caught-error transaction: a failed replacement
removes partial contributions and restores the prior bundle with only the
current caller's context. Old sessions, grants, approvals, connections, Tool
calls, and provider state are never stored or replayed. This process-local
transaction does not claim crash/power-loss persistence.

Fresh-only recovery disables active contributions and performs a new enable
without prior grants. User/project settings are not interpreted here and
cannot replace the protected Core policy adapter.

## Renderer and observability boundary

`PluginProjection` contains only opaque SHA-256 refs, versions, fixed source /
trust / lifecycle / health / dependency enums, counts, rollback availability,
and enum-only static UI placement. It contains no Plugin id, descriptor path,
provenance, Skill instruction, MCP identity/schema/I/O, config value/reference,
grant, approval, session binding, raw error, mutation method, Node handle, or
execution authority. TUI JSON and GUI clones pass through the same strict
decoder.

Lifecycle observations contain only opaque refs plus fixed action/outcome
enums. Metrics are non-authoritative.

## Deliberately unsupported

Actions 29-30 do not implement a remote registry or marketplace, search,
download, arbitrary archive extraction, npm install, dynamic third-party code,
`import()`, scripts, arbitrary Hook code, Sub-Agent executor creation, HTTP/SSE/network MCP,
local stdio process launch, real-model/provider behavior, signing,
publication, or push. Restricted read-only Hook observation is Action 30;
Action 31 accepts only optional digest-bound aliases for its existing Core role
templates. Plugin enable cannot add tools, budgets, permissions, code, or an
executor; disable/uninstall revokes those aliases.
