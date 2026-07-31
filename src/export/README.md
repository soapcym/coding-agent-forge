# Secure Local Export Foundation

This directory owns the schema and deterministic content transformation for
local exports. It does not own a renderer control, IPC route, native dialog, or
file path.

## Core schema-v1 boundary

`export-contract.ts` accepts exactly one document kind,
`session_summary`, with:

- canonical timestamp and opaque project/session/run references;
- a closed terminal status;
- bounded title and summary text;
- at most 96 request/response messages.

There are no fields for a path, URL, template, HTML, checkpoint, tool call or
output, provider state, model reasoning, approval/grant state, environment,
credential, arbitrary metadata, or executable action. Unknown versions,
unknown fields, accessors, symbols, sparse arrays, invalid Unicode, invalid
references, and all count/byte overflows fail closed with a fixed error code.

The only formats are canonical Markdown and canonical JSON. Their structure,
ordering, headings, labels, extension, media type, and suggested file name are
fixed in Core. Every output has a format-bound SHA-256 digest and a 512-KiB
hard limit.

## Sanitization guarantee and limit

Before rendering, schema-v1 normalizes newlines and replaces these explicit
patterns with deterministic markers:

- common credential assignments, authorization values, private-key blocks,
  provider-token shapes, and JWT-like tokens;
- absolute and path-shaped relative values on Unix and Windows, including
  home-relative forms;
- URL/URI-shaped values, including scheme-relative forms;
- email addresses;
- C0/C1 and bidi control characters.

Markdown additionally escapes HTML and Markdown punctuation so exported task
text is inert text rather than a link, image, heading, or embedded element.
The JSON file is data and must still be rendered as untrusted text by any
future viewer.

This is a precise pattern-based guarantee, not a claim that arbitrary natural
language can never contain sensitive information. The approval projection
therefore reports redaction counts and future desktop UX must continue to warn
that allowed task text may be sensitive.

## Host side-effect boundary

`../gui-host/local-export.ts` is the only file-writing layer:

- trusted Core/Host code supplies a schema-v1 document whose opaque references
  exactly match the current project/grant/session/run binding;
- a trusted native picker privately selects a `.md` or `.json` destination;
- the renderer-safe projection contains only opaque binding/digest metadata,
  counts, expiry, destination state, and status, never the path or content;
- every intent requires a fresh, one-shot, five-minute exact confirmation;
- existing files additionally require `overwrite: true`;
- binding, authority, destination identity, expiry, and Host lifecycle are
  revalidated immediately before commit;
- a mode-0600 same-directory temporary file is written and fsynced; new files
  use an atomic no-clobber hard-link commit, while explicitly approved
  replacements use atomic rename; the committed file and directory are
  verified/fsynced;
- uncertain post-commit durability has a distinct fixed error and is never
  silently retried.

The Host keeps pending content and selected paths only in process memory and
clears stored pending/audit state on terminal resolution or close. An
in-flight trusted picker receives an `AbortSignal` on close; a future native
adapter must honor that signal and settle promptly so its async frame does not
retain the prepared document. Audit projections never contain private paths.

The implementation rechecks parent/destination identity before commit and
verifies the committed file against the private temporary file's device,
inode, byte length, mode, and content digest. Node's filesystem API is still
pathname-based: it cannot provide a portable `openat`/`renameat2` transaction
that eliminates every swap by a hostile same-account process in the final
syscall window. This foundation therefore does not claim race-free behavior
against that stronger local adversary. Desktop integration must either retain
this documented boundary or add a separately reviewed native fd-relative
primitive; Core approval and renderer isolation do not erase it.

## Deliberately deferred desktop integration

This foundation adds no browser or Electron route, preload method, renderer
button/state, download handler, native save-dialog adapter, or default runtime
composition. A later desktop change must independently:

1. derive the document from current authoritative Core session data;
2. implement a trusted native save picker without returning its path;
   it must honor the supplied close/cancel `AbortSignal`;
3. expose only strict prepare/confirm/audit projections through a fixed,
   sender-bound transport;
4. preserve fresh per-export confirmation and close/cancel races;
5. add real Electron E2E only after the separately reviewed runtime is
   available.

Upload, network, clipboard, external navigation, shell execution, installers,
signing, notarization, update, publishing, and live providers remain absent.
