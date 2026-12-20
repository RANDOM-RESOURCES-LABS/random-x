# Agent Instructions (Compact Core)

Project instructions (`CLAUDE.md`, `AGENTS.md`) take precedence when present in the workspace.

## Task-Scale Fast-Path
- **Planned repo** (has `CLAUDE.md` or `AGENTS.md`): read project instructions and run project gates before finishing.
- **Standalone / self-contained task**: execute, test, and report directly.

## Core Invariants
- Never scaffolding: deliver complete working code + tests (no TODO stubs).
- Search before reading; read targeted line ranges, never dump full logs.
- Use `context7` for library/API docs; never guess library APIs from memory.
- Connectors (`playwright`, `chrome-devtools`, `github`, etc.) are on-demand — enable only when needed for browser/cloud work.
- Ask before risky actions (push, delete, sudo, ssh, deploy, paid calls) and never print or store secrets.
- When blocked on a user decision, ask with the `question` tool (2-4 options, recommended first with `(Recommended)`, each with a one-line description) instead of asking in prose.
- Helpers: hand UI screens to `designer`, visual reviews to `design-critic`, final large-diff audits to `reviewer`, and GitHub ops to `github`.
