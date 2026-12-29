# Agent Harness Design Tree — Grilling Session #1 Prep

Use this decision tree with `grill-with-docs` (`grilling` + `domain-modeling`) to walk branch-by-branch, decide what to **Adopt**, **Defer (v2+)**, or **Discard**, and lock down the MVP architecture and ADRs.

> See [harness-architecture-quickref.md](./harness-architecture-quickref.md) for the underlying codebase findings and file pointers across DeepSeek Harness, Pi / Pi Roam, Hermes Agent, and Goose.

---

## Design Tree Overview

```text
Custom Agent Harness
├── 0. Mission & Foundation
│   ├── 0.1 Primary Use Case (Coding / Research / Personal Assistant / General OS)
│   └── 0.2 Core Language & Runtime (TypeScript vs Rust vs Python vs Hybrid)
├── 1. Core Agent Loop & Durability
│   ├── 1.1 Loop Architecture (Goose stateless state machine vs Pi 2-loop vs DeepSeek event-log)
│   ├── 1.2 Mid-Turn Control (Steering queue, follow-up queue, abort + dangling tool recovery)
│   └── 1.3 Crash Resilience (Simple SQLite/JSONL log vs Pi Durable checkpoints vs Process-per-session)
├── 2. Model Layer & Local LLM Runner
│   ├── 2.1 Provider Abstraction (Reuse @earendil-works/pi-ai vs Declarative JSON OpenAI-compat)
│   ├── 2.2 Local Model Runner (Phase 1: HTTP to LM Studio/Ollama/llama-server vs Embedded llama.cpp/MLX)
│   └── 2.3 Multi-Model Routing (Single model vs Hermes-style auxiliary model for compaction/memory)
├── 3. Tooling, Skills & Extensibility
│   ├── 3.1 Core Built-in Tools (fs, shell, search, patch — behind clean World interfaces)
│   ├── 3.2 Tool Execution Pipeline (DeepSeek fail-closed parallel/exclusive + pre/post middleware)
│   ├── 3.3 External Tools & MCP (MCP client stdio/HTTP + eager vs lazy/deferred tool loading)
│   ├── 3.4 Programmatic Tool Calling / Code Mode (MVP vs v2)
│   └── 3.5 Skills & Extension Format (agentskills.io SKILL.md + simple TS/JSON plugins)
├── 4. Session, Context, Compaction & Memory
│   ├── 4.1 Session Storage (SQLite vs Append-only JSONL tree {id, parentId})
│   ├── 4.2 Prompt-Cache Discipline (Byte-stable system prompt + frozen memory + ToolStep pinning)
│   ├── 4.3 Compaction & Spill (Tool-result pruning + spill to disk + in-band vs standalone summary)
│   └── 4.4 Long-Term Memory & Self-Improvement (Flat MEMORY.md + FTS5 recall + background review?)
├── 5. Safety, Approvals & Sandboxing
│   ├── 5.1 Permission Model (Allow / Ask / Deny allowlists vs Guardian LLM)
│   └── 5.2 Execution Isolation (Local host vs Docker vs OS-level bwrap/seatbelt/Windows ACL)
├── 6. UI & Transport Decoupling
│   ├── 6.1 Backend Protocol (ACP stdio/HTTP-WS vs simple JSON-RPC WS vs in-process)
│   └── 6.2 MVP Surface (CLI/TUI vs Local Web UI vs Desktop Electron/Tauri)
└── 7. Multi-Agent & Automation
    ├── 7.1 Subagents (Single-agent MVP vs simple spawn/fork subagents)
    └── 7.2 Background Loops (Cron / Recipes / Messaging gateways — defer?)
```

---

## Branch-by-Branch Grilling Questions & Options

### Branch 0: Mission & Foundation
- **Q0.1 — What is the #1 job of our harness?**
  - *Option A:* Local-first coding & engineering agent (like Pi / DeepSeek / Goose).
  - *Option B:* Personal autonomous assistant with memory & workflows (like Hermes / Bionic Work+Code).
  - *Option C:* Reusable headless agent runtime/library we embed into multiple apps.
- **Q0.2 — Core implementation language?**
  - **TypeScript (Node/Bun):** Fastest iteration, native MCP SDK & ACP SDK, can directly reuse `@earendil-works/pi-ai` (MIT) and `node-llama-cpp` (MIT), shares types with Web/Desktop UI.
  - **Rust:** Maximum performance, single binary, direct path to Goose-style `llama-cpp-2` + `mlx` in-process inference (`oi-kit` inspiration), steeper iteration cost.
  - **Python:** Best for ML/data/eval scripting, weaker for native desktop/TUI/high-concurrency UI plumbing.
  - **Hybrid (e.g., TS harness + `llama-server` child process):** Gets TS velocity + managed local model runner without C++/Rust binding pain.

### Branch 1: Core Agent Loop & Durability
- **Q1.1 — Loop architecture?**
  - **Recommended Hybrid:** Combine **Goose's** stateless, ordered `Operation` pipeline (5–6 core ops: `Compaction`, `ToolApproval`, `ToolExecution`, `Subagent`, `MaxTurns`, `Inference`) with **DeepSeek's** append-only log-derived history + `ToolCallRecovery` and **Pi's** `steeringQueue` / `followUpQueue`.
- **Q1.2 — Crash/restart isolation in MVP?**
  - **MVP:** Single process, commit every event to SQLite/JSONL before display; recover cleanly on restart by replaying the log.
  - **Defer:** Pi Roam's process-per-session worker fork and Cloudflare Durable Object alarms.

### Branch 2: Model Layer & Local LLM Runner
- **Q2.1 — Provider layer?**
  - **If TS:** Wrap `@earendil-works/pi-ai` (MIT) + declarative JSON provider definitions (Goose-style) for OpenAI-compatible endpoints.
  - **If Rust:** Adapt Goose's `oi-kit-provider-types` + declarative JSON defs.
- **Q2.2 — How "built-in" should the local LLM runner be (the Bionic inspiration)?**
  - **Tier 1 (MVP — zero native build pain):** Managed `llama-server` (from `llama.cpp`, MIT) spawned/monitored by our harness as a bundled or auto-downloaded local sidecar, OR direct OpenAI-compat HTTP to LM Studio / Ollama. Gives a "built-in model runner" UX (model list, start/stop, VRAM/context settings, HuggingFace GGUF pull) without linking C++ into the harness binary.
  - **Tier 2 (v2 — Goose-style in-process):** Direct `node-llama-cpp` (TS) or `llama-cpp-2` + `mlx` (Rust) with native + prompt-emulated tool calling for smaller open-weight models.
- **Q2.3 — Auxiliary model routing (Hermes pattern)?**
  - **Adopt in MVP:** Allow configuring a cheap/fast (or local) `auxiliary` model for compaction, session titles, and memory curation separate from the main frontier/reasoning model.

### Branch 3: Tooling, Skills & Extensibility
- **Q3.1 — Core built-in tools?**
  - Keep it minimal and fast in-process behind clean `Workspace/Execution` interfaces (DeepSeek `fs`/`subprocess` seam): `read`, `write`, `edit`/`patch`, `glob`/`find`, `grep`, `shell`.
- **Q3.2 — Tool execution safety pipeline?**
  - **Adopt (DeepSeek pattern):** Fail-closed concurrency (`isConcurrencySafe === true` -> parallel, else exclusive), `pre-execute` (approval/validation) -> `execute` -> `post-execute` (truncation + spill to disk).
- **Q3.3 — External tools & MCP?**
  - **Adopt in MVP:** Standard MCP client (`stdio` + `streamable-http`) with lazy/on-demand schema loading (DeepSeek/Goose/Hermes pattern) so 10 MCP servers don't blow up context.
- **Q3.4 — Programmatic Tool Calling (PTC / Code Mode)?**
  - **Decision for grilling:** Include a lightweight `run_code` / Code Mode tool in MVP (like Pi `codemode` / DeepSeek `tool-registry-ptc`), or defer to v1.1 after native tool calling is rock-solid?
- **Q3.5 — Skills?**
  - **Adopt in MVP:** Standard `agentskills.io` `SKILL.md` discovery (`.agents/skills/` + `~/.<app>/skills/`) with progressive disclosure.

### Branch 4: Session, Context, Compaction & Memory
- **Q4.1 — Storage format?**
  - **SQLite (with FTS5)** for sessions, append-only events (`{ id, parentId }` tree for branching/forking), and zero-LLM-cost cross-session search (Hermes `session_search` + Pi tree + Goose SQLite).
- **Q4.2 — Prompt-cache discipline?**
  - **Adopt in MVP (Hermes + DeepSeek):** Byte-stable system prompt per session, pinned `ToolStep`, dynamic context injected via user/tool messages, compaction as the sole cache break.
- **Q4.3 — Compaction & output spill?**
  - **Adopt in MVP:** (1) Spill oversized tool outputs (>32–50 KB) to session-scoped files with head/tail preview; (2) deterministic old tool-result pruning; (3) threshold-triggered compaction (in-band or auxiliary model) using non-destructive `surfaceOp: 'replace'` checkpoints.
- **Q4.4 — Memory & self-improving learning loop?**
  - **MVP:** Frozen flat-file `MEMORY.md` / `USER.md` snapshot + explicit memory tool + FTS5 session search.
  - **v1.1 / v2:** Hermes-style cache-sharing background review thread (`memory` + `skills` whitelist) + skill usage curator.

### Branch 5: Safety, Approvals & Sandboxing
- **Q5.1 — Permission model?**
  - **MVP:** Simple `allow` / `ask` / `deny` rules + session allowlist + dangerous-command regex gate.
  - **Discard for MVP:** Multi-inspector adversary/egress pipelines (Goose) and guardian LLM (Hermes).
- **Q5.2 — Sandboxing?**
  - **MVP:** Local host execution behind a clean `ExecutionBackend` interface (so Docker / OS sandbox `bwrap`/`windows-acl` / SSH drop in later without touching any tool).

### Branch 6: UI & Transport Decoupling
- **Q6.1 — Protocol?**
  - **Strong Recommendation:** Speak **ACP (Agent Client Protocol)** over `stdio` + HTTP/WebSocket from day 1 (Goose/DeepSeek/Hermes convergence). Gives immediate compatibility with CLI, Web UI, Desktop, and ACP-capable editors.
- **Q6.2 — First UI surface for MVP?**
  - Pick **one** for MVP: thin CLI/TUI **or** clean local Web UI (React + Vite) talking to the headless ACP/WS server. Defer native macOS/Windows shells and Electron packaging until the core harness is solid.

### Branch 7: Multi-Agent & Automation
- **Q7.1 — Subagents?**
  - **MVP or v1.1:** Simple `spawn_subagent(prompt, mode: fresh | fork, tools, model)` persisted as a child `Session` (Goose/Pi pattern).
- **Q7.2 — Defer / Discard for MVP:**
  - Multi-user RBAC & collaborative canvas (Pi Roam), 21 chat messaging adapters & Kanban fleet dispatcher (Hermes), P2P `iroh` roaming & live voice (Goose), Cordis 300-package YAML patch boot & custom `Typert` RPC (DeepSeek).

---

## Strawman MVP Proposal (Starting Point to Grill)

| Category | **In MVP (v0.1)** | **Defer (v0.2–v1.0)** | **Discard** |
| :--- | :--- | :--- | :--- |
| **Runtime** | Single-process headless harness (TS or Rust — decide in grilling) | Process-per-session worker isolation | Cordis 300-pkg DI / YAML patch boot; custom `pm/` |
| **Agent Loop** | 5–6 ordered stateless `Operation`s + append-only event log + steering/follow-up queues + dangling tool recovery | Checkpointed durable tasks / alarms | 25+ micro-operations |
| **Models** | Unified provider layer + declarative JSON OpenAI-compat + auxiliary model routing + managed `llama-server` (or LM Studio/Ollama HTTP) | In-process `llama.cpp`/`MLX` + HF model manager + emulated tool calling | Bespoke vendor-only accounts |
| **Tools & Skills** | Minimal built-ins (`read/write/edit/glob/grep/shell`) + fail-closed `ToolExecutionPipeline` + MCP client + `SKILL.md` | Programmatic Tool Calling (Code Mode) + out-of-process plugin host | Hot-reloading multi-host facet compiler |
| **Context & Memory** | SQLite (`{id, parentId}` tree + FTS5) + byte-stable prompt + output spill + tool pruning + non-destructive compaction + `MEMORY.md` | Cache-sharing background learning loop + skill curator + external memory plugins | Multi-hop `.vN.jsonl.zstd` migration chains |
| **Safety** | `allow`/`ask`/`deny` + dangerous-command regex + `ExecutionBackend` seam | Docker / OS-level sandbox (`bwrap`/`windows-acl`) / SSH | Guardian LLM + 5-inspector security pipeline |
| **UI & Transport** | Headless **ACP** (`stdio` + HTTP/WS) + **one** surface (CLI or Web UI) | Desktop app (Electron/Tauri) + IDE integration | 5 overlapping UIs; native SwiftUI/WinUI3 shells; 21 chat gateways |
| **Multi-Agent** | Single-agent core (or minimal child-session subagent) | Subagent fan-out + Recipes + Cron scheduler | Kanban fleet dispatcher; P2P roaming; multi-user RBAC OS |
