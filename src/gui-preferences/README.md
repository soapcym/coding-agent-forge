# G5 renderer display preferences

This directory defines only renderer-owned display preferences for the
fixture/source phase of G5:

- system, light, or dark theme;
- small, default, or large font scale; and
- balanced, chat-focused, or inspector-focused panel layout.

The schema is small, versioned, exact-field, and capped at 4 KiB. Any malformed,
unknown-version, unknown-field, missing, or invalid input returns the full safe
default instead of preserving a partially valid value. Projection produces only
fixed enumerated `data-*` attributes, never arbitrary CSS or HTML.

This milestone deliberately has no browser storage, file storage, IPC/HTTP
transport, Host integration, settings page, migration, or concurrent-window
merge. It does not contain paths, API keys, provider configuration, model
settings, tool/approval policy, workspace grants, session/checkpoint data, or
export behavior. Reset returns a fresh display-only default and cannot delete
or alter a Core session.

Persistence, migration, atomic/recoverable writes, and a shared business
settings schema remain separate future Context/Resume Core review boundaries.
