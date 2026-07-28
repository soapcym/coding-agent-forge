# G1A local GUI fixture prototype

This directory is an isolated, dependency-free Web renderer prototype. It
validates the two-column Projects + Chat information architecture only.

Build with the repository's existing TypeScript compiler:

```bash
npm run build:gui
python3 -m http.server 4173 --directory gui-prototype
```

Then open `http://127.0.0.1:4173`.

The page loads only local CSS and JavaScript. Its Content Security Policy blocks
network connections, images, objects, frames, and form submission.

## Boundary

- The renderer consumes only `LocalFixtureTransport`.
- The renderer contract is versioned consumer-side view data, not a second Core.
- Events contain display-safe labels and bounded summaries only. They have no
  path, `cwd`, API key, provider state, raw tool arguments, or raw tool output.
- User text remains renderer state and is mounted with `textContent`; it is not
  interpreted as HTML/Markdown, a path, or a command.
- Add directory, send, stop, new/reset session, and approval all report
  `需要 Core host`; none can claim a real operation succeeded.
- Action 10 must replace/adapt session and event data; Action 12 must supply the
  real approval boundary. Until then there is no Core, model, filesystem,
  persistence, cancellation, or approval integration.
