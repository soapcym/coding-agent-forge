# Action 27 Skill Runtime

Action 27 adds a Core/Host-owned declarative Skill runtime on top of the Action
26 `ExtensionRegistry`. A Skill is an explicitly supplied `SKILL.md` string
with a closed frontmatter subset and a bounded instruction body. Unknown
fields, types, versions, unsafe source/trust pairs, secret-shaped instructions,
path escape, duplicate declarations, incompatible major versions, and budget
overflow fail closed.

Discovery never scans the home directory or workspace. The Host supplies three
arrays only: builtin, explicitly user-approved, and project-scoped documents.
The precedence for the same compatible Skill id is project-scoped, then user
approved, then builtin. Same-source duplicates and cross-source major-version
conflicts are rejected before the Action 26 bootstrap is mutated. Every Skill
is registered as kind `skill`, with no capability requests, no config schema,
and no dependency authority.

`SkillRuntime` matches normalized goal terms and safe Host-supplied project
classifications. It selects only relevant short instructions, applies per-Skill
and aggregate byte budgets, and carries source/version/hash/freshness. Every
run reroutes from current inputs and invalidates the previous selection;
fresh-only recovery never restores a selection, approval, grant, tool call, or
script authority. References/templates/scripts are validated relative
declarations only. The runtime does not read their contents. A script name does
not register a Tool and does not bypass ToolRegistry, approval, or verification.

The model receives one bounded system message containing selected short
instructions and opaque provenance. TUI/GUI projection contains only opaque
hashes, enums, versions, counts, and budgets—never instructions, paths,
resource contents, task text, secrets, grants, raw tool I/O, or mutation
methods. Declaration, discovery, routing, trim, rejection, and invalidation
events adapt to Action 25 `ObservationEvent` and metrics without free text.

Action 27 itself performs no MCP execution, Plugin download/install/dynamic
import, Hook execution, or Sub-Agent spawning. Action 31 may delegate only this
module's already selected renderer-safe Skill summary; it cannot receive Skill
instructions, resources, scripts, or authority. Action 27 performs no directory
scan, remote download, environment/secret read, live-provider call, network
access, arbitrary script execution, or evaluator-owned admission.
