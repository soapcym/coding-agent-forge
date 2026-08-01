# Persistent Thread Core

Action 19 separates a long-lived product `Thread` from runtime
`AgentSession`/Run objects.

- A Thread has one stable opaque ID and exact project binding. It stores only
  bounded, common-secret-redacted user/assistant text, fixed metadata, a safe
  event index, terminal run references, and an optional controlled context
  summary.
- It cannot represent a checkpoint, trajectory, provider continuation state,
  raw tool input/output, approval state, reusable grant, environment value,
  storage path, or executable tool call. Its privacy literals fail closed when
  decoding persisted JSON.
- `FileThreadStore` is Host-owned. IDs are hashed into private filenames;
  directories/files use `0700`/`0600`, writes are fsync plus atomic rename, a
  single owner lock excludes other Host processes, revisions provide CAS, and
  corrupt files are quarantined rather than partially returned.
- `PersistentThreadRuntime.runNewInstruction` always creates a new
  `AgentSession`, revalidates current workspace/permission state, creates a
  fresh approval boundary, and forces `allowSessionGrants: false`. Saved data
  never resumes an old tool action.
- Completed runs append a complete user-visible turn. Failed, cancelled, and
  `max_steps` runs append only safe terminal/event evidence, so incomplete
  execution does not become future chat/model context.
- Before the configured model-context budget is exceeded, complete older turns
  are semantically summarized through the injected `ThreadSummarizer`; recent
  complete turns remain verbatim. `ModelThreadSummarizer` uses the existing
  `ModelAdapter` with no tools. The summary is framed as untrusted historical
  context and is committed only together with a successful run.

The later GUI wiring composes this Core only in the trusted Host. Its exact
schema-v1 renderer contract exposes bounded catalog metadata and redacted
user/assistant history; it cannot represent project paths, grant or approval
objects, checkpoint/trajectory data, provider state, raw tool I/O, or stored
event/run/session identities. `continue_thread` repeats the current project
grant and canonical-workspace checks, creates a fresh approval manager and
runtime Session/Run, and never converts opening history into executable
recovery. DeepSeek remains the normal GUI default, MiniMax remains explicit,
and deterministic GUI/package tests inject offline FakeModel without issuing a
live request.
