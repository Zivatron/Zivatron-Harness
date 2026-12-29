# Session-Start JEV Router, Prompt Hierarchy, and Small-Task Watcher

We will run the **JEV Router** once at session start (and once per spawned sub-agent) using a small local 2B–4B model (always-warm or on-demand, with optional fast cloud fallback) to select the target **Hardware Node** + model, **Workspace** (when starting from a general inbox), **Operating Mode** (`AGENTS.md`), initial **Skills** and **Memory Modules**, and a task complexity signal (`small` / `medium` / `large`) that acts as the main agent's sub-agent intuition, informed by an optional **Client Context** hint. The resulting system prompt follows a byte-stable hierarchy — **Environment Manifest** (`ENVIRONMENT.md`) → **Workspace** / **Operating Mode** `AGENTS.md` → selected **Skills** & **Memory Modules** → compact names-only index of unloaded items — so local TensorRT-LLM and cloud prompt/KV caches stay warm across turns. Only when a session is classified as `small` (running on a fast/small model) does a lightweight background watcher monitor follow-up turns to auto-escalate to the heavy model on topic pivots; `medium` and `large` sessions run with zero per-turn routing overhead.

## Considered Options

- **Per-turn JEV routing with system-prompt rewriting**: Rejected because rewriting the system prompt on every turn invalidates KV/prompt caches on both TensorRT-LLM and cloud APIs, hurting latency and cost.
- **Per-turn JEV routing on every session (including heavy models)**: Rejected because once a session is already routed to the heavy orchestrator model (`medium`/`large`), re-evaluating every follow-up turn adds latency with little benefit; restricting the escalation watcher to `small` tasks gives automatic upgrades where it matters most.
- **Full 1-line catalog descriptions in the main model prompt vs. blind search-only instructions**: Rejected both extremes in favor of a two-tier split — **JEV Router** reads full 1-line frontmatter descriptions, while the main model sees a compact names-only index plus an on-demand load tool so it avoids "one-track mind" overconfidence without wasting context tokens.
- **Silent fail-open when JEV Router times out**: Rejected in favor of a clear UI pop-up letting the user fix/retry JEV or manually seed and enter the session.

## Consequences

- **JEV Router** decisions, manual UI overrides, and mid-session Skill/Memory loads are logged 100% locally in SQLite (with local JSONL export) to build a clean dataset for future distillation of a dedicated 2B–4B agentic JEV model; opt-in anonymized community sharing is deferred to v2+.
- Global **Skills**, **Memory Modules**, and **Hardware Nodes** remain shared across **Operating Modes** and **Workspaces** by default, while still permitting optional per-**Workspace** or per-**Operating Mode** allowlists/silos when a user wants strict separation.
- Accepting an optional **Client Context** hint in the **JEV Router** input schema from day 1 keeps v0.1 simple (e.g., desktop vs. mobile routing bias) while laying the foundation for Pi Roam-inspired multi-device / family / team profiles in v2+.
