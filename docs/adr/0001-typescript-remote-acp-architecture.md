# TypeScript Headless Remote Agent Host Speaking ACP

We will build the v0.1 harness end-to-end in **TypeScript (Node.js)** as a 3-package monorepo (`packages/core`, `packages/server`, `packages/web`) using `@earendil-works/pi-ai` (MIT) behind our Hardware Node registry. The server runs on a dedicated **Agent Host** (e.g., Mac Studio or Windows PC on the private LAN) protected by an access token so agent terminal/file actions stay isolated from the user's daily-driver machine, and speaks **ACP (Agent Client Protocol) over WebSocket/HTTP** from day 1 (with lightweight custom extensions for **JEV Router** decisions, **Hardware Nodes**, and **Memory Modules**) so both the Local Web UI and a planned native **Swift** macOS/iOS app can connect to the same backend without rewriting it. We also drop static agent profiles in favor of a flat global + per-**Workspace** layout (`~/.harness/`) backed by SQLite WAL and per-file write locking, letting the **JEV Router** assemble each session's loadout dynamically.

## Considered Options

- **Rust backend (Goose-style) + TypeScript Web UI**: Rejected for v0.1 because LLM latency dominates runtime (making Rust's lower wrapper overhead imperceptible), while Rust splits the codebase across two languages and slows AI-assisted iteration by 3–5×.
- **Python backend (Hermes-style) + TypeScript Web UI**: Rejected for splitting the stack across two languages; Python scripts and Python MCP servers (e.g., Blender) remain fully callable from the TypeScript harness.
- **Local-only server on daily-driver PC**: Rejected because running terminal and file tools on a dedicated **Agent Host** prevents rogue actions from affecting the user's daily machine.
- **Custom WebSocket-only protocol before ACP**: Rejected because remote hosting + a planned native Swift client make speaking ACP on day 1 high-leverage for multi-client compatibility.
- **Static Agent Profiles (Hermes-style)**: Rejected because the **JEV Router** dynamically selects the relevant **Skills** and **Memory Modules** per session, solving context bloat without manual persona silos.

## Consequences

- `packages/core` must remain transport-agnostic and expose clean events for ACP serialization and custom JEV/Hardware/Memory extensions.
- Concurrent sub-agents operating inside the same **Workspace** rely on SQLite WAL mode for session writes, per-file write locks with staleness checks for general files, and optional Git worktrees for parallel coding tasks.
- Because the **Agent Host** is remote, any tool/plugin (such as Blender) either runs on the **Agent Host** or is reached over the LAN.
