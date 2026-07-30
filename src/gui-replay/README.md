# G5 read-only replay presentation

This directory contains a source-only, fixture-driven presentation layer for
the existing validated `SessionCheckpointReplayResult`. It is an isolated G5
milestone and is not wired to the Host, file store, HTTP transport, browser
application, Session/Event Core, trajectory reader, or live runtime.

`renderSessionCheckpointReplay` produces inert `UiNode` data for:

- complete and partial recovered message timelines;
- bounded checkpoint issue labels and context-truncation evidence;
- run stop reasons and the availability of an opaque trajectory reference;
- explicitly blocked crash-recovery candidates; and
- corrupt, oversized, or unknown-version checkpoints without rendering their
  untrusted raw content.

Every rendered state declares that it cannot execute a model or tool and cannot
mutate the workspace. The view has no buttons, action attributes, path fields,
storage APIs, resume function, trajectory resolver, approval response, export,
or provider configuration. Recovery candidates remain non-executable records:
future recovery still requires a new run, explicit confirmation, a fresh
instruction, fresh approvals, and workspace/grant revalidation.

Recovered messages may contain sensitive task text. The presentation labels
that boundary and uses `UiNode.text`; runtime mounting uses `textContent`.
Checkpoint data does not contain a workspace diff, so the view says so rather
than inventing one. A future Host-owned, read-only inspector contract must
provide any diff evidence separately.
