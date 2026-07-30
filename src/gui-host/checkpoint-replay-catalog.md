# G5 Host checkpoint replay catalog

`HostCheckpointReplayCatalog` is an isolated Host-only list/open boundary over
the sealed file checkpoint store. The trusted Host supplies the private storage
directory; that path is never returned and cannot be supplied through a replay
request.

The catalog groups newest-first checkpoint metadata into one latest binding per
session. Opening replay requires the exact opaque project, session, checkpoint,
and SHA-256 payload digest from that listing. The store revalidates file type,
permissions, bounds, strict schema, references, and integrity before the catalog
checks the exact binding. The digest detects a stale selection; it is not a MAC,
secret, grant, or authorization token. `LocalGuiCoreHost` now revalidates the
exact current project grant both before and after every potentially slow
list/open read. A revocation or Host close that wins during the read withholds
the projection.

The returned projection is read-only and renderer-safe:

- message and context evidence are bounded by the checkpoint contract;
- trajectory availability is reduced to `available` or `unavailable`, with no
  trajectory handle;
- crash recovery is reduced to a count and fixed blocked/fresh-only
  requirements, with no candidate or source-run handle;
- diff is explicitly unavailable because it is not present in the checkpoint;
- model, tool, workspace mutation, resume, delete, and export capabilities are
  all fixed to false.

This class has exactly `listSessions`, `openReplay`, and `close`; it has no
checkpoint write/delete API. It is an optional Host-owned dependency behind
the fixed capability-gated loopback `/api/checkpoint-replay` route. Supplying a
catalog transfers lifecycle ownership to the Host, whose async `close()`
releases the store owner lock; without one, the endpoint returns the closed
`STORE_UNAVAILABLE` response. The browser application, Session/Event Core,
trajectory reader, approval code, and live runtime still do not import or
construct it. The store may perform its own bounded recovery, integrity
quarantine, and retention maintenance when the trusted Host opens or lists it.
