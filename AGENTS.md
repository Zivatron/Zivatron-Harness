# Agent Harness Lab — Workspace Guide

Open-source, small-business-first, multi-hardware AI agent harness designed from reverse-engineering four MIT/Apache-2.0 reference harnesses (`references/`). Target codebase: TypeScript (Node.js) 3-package monorepo (`packages/core`, `packages/server`, `packages/web`) per [ADR-0001](./docs/adr/0001-typescript-remote-acp-architecture.md).

## Context Pointers

Read these before exploring `references/` or making design decisions:

- **[Active Wayfinder Map](./.scratch/custom-harness/map.md)** — Start here in new sessions: current destination, settled decisions, fog of war, and open tickets under `.scratch/custom-harness/issues/`.
- **[GLOSSARY.md](./GLOSSARY.md)** — Canonical domain vocabulary. Read before naming modules, tickets, or ADRs; follow [docs/agents/domain.md](./docs/agents/domain.md).
- **[docs/adr/](./docs/adr/)** — Architecture Decision Records. Read any ADR touching the area you are changing.
- **[v0.2+ Build Map](./docs/v0.2-build.md)** — Deferred backlog from Sessions `01`–`06`. Append whenever deferring a capability out of v0.1; read when scoping v0.2+ milestones.
- **[docs/agents/issue-tracker.md](./docs/agents/issue-tracker.md)** — Local markdown ticket & Wayfinder operations.
- **[docs/harness-architecture-quickref.md](./docs/harness-architecture-quickref.md)** — Cross-harness architecture matrix, license summary, file pointers into `references/`, converged patterns, and complexity traps. Read before inspecting raw code in `references/`.
- **[docs/design-tree-grilling-v1.md](./docs/design-tree-grilling-v1.md)** — Original strawman decision tree for reference during grilling.

## Workflow Conventions

- **Planning & design:** Use `wayfinder` + `grill-with-docs` (`grilling` + `domain-modeling`), resolving at most one grilling ticket per session.
- **Building & verifying:** Move from settled decisions through `to-spec` → `to-tickets` → `implement-spec` + `tdd` + `codebase-design`, then verify with `code-review` (and `diagnosing-bugs` for root-cause fixes).
- **Agent docs & plain English:** Use `writing-for-agents` when editing `AGENTS.md` or skills, and `wait-what` whenever the user asks for a plain-English re-pitch.

## Session Rules

1. **Plain-English Product Collaboration:** The user is a power user of agent harnesses, not a coder. Frame decisions in terms of behavior, tradeoffs, and user experience, always leading with a recommended option.
2. **Behavior-First Verification:** Write automated behavior tests first (`tdd`) through public interfaces and run real verification commands before declaring any build task done.
3. **Read-Only `references/`:** Treat everything inside `references/` as read-only upstream material. Write all analysis, docs, ADRs, specs, and new code in `.scratch/`, `docs/`, and `packages/`.
4. **License & Credential Hygiene:** All four repos in `references/` are MIT or Apache-2.0 (see [harness-architecture-quickref.md](./docs/harness-architecture-quickref.md)). When adapting upstream code, preserve the original license/copyright notice in `THIRD_PARTY_LICENSES.md` or the file header (and note modifications for Apache-2.0). Always supply our own OAuth/API credentials—never copy upstream client IDs (e.g., Hermes's Google OAuth Client ID).
