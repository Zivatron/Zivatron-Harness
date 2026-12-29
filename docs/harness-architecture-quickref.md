# Cross-Harness Architecture Quick Reference

A compact reference comparing the four MIT / Apache-2.0 agent harnesses cloned in `references/`. Use this file in future sessions to locate reference implementations without re-scanning all four repositories.

---

## 1. At-a-Glance Comparison Matrix

| Dimension | **DeepSeek Harness (`dsh`)** | **Pi & Pi Roam** | **Hermes Agent** | **Goose (`oi-kit` + `goose`)** |
| :--- | :--- | :--- | :--- | :--- |
| **License** | MIT | MIT | MIT (OAuth client notice) | Apache-2.0 |
| **Core Language** | TypeScript (Node 24+, pnpm, ~300 pkgs) | TypeScript (Node 22+/26+, ESM) | Python 3.11–3.14 (`uv`) + TS UIs | Rust (`oi-kit` + `goose` crates) + TS UI |
| **Core Loop Pattern** | Event-log-derived `ReactLoopAgent` (`idle \| maintenance \| running`) + inbox (`followup`, `steer`, `inject`) | Tiny 2-loop in-process `agent-loop.ts` (`steeringQueue` + `followUpQueue`) + `pi-durable` checkpointed tasks | Synchronous phase-split turn loop with **byte-stable system prompt** (prompt-cache-first) | Stateless, **conversation-driven state machine** (`Vec<Step>` ordered `Operation`s; first applicable wins) |
| **Tool / Extension Model** | Cordis DI plugins + fail-closed `ToolExecutionPipeline` (`pre -> execute -> post`) + `ToolStep` pinning | Minimal core tools + `jiti` TS extensions (CLI) + hot-reload Chord plugins (Roam) | Registry + toolsets + 5 plugin kinds + optional out-of-process `plugin_host` | 3 tiers: in-process Platform Extensions, bundled MCP (`goose-mcp`), external MCP (`rmcp`) |
| **Programmatic Tool Calling (PTC)** | `tool-registry-ptc` (`run_code` TS SDK over same `ToolExecutionPipeline`) | `packages/codemode` (1-line namespace summaries + lazy `api("<ns>")` + sandboxed JS/TS) | `tools/code_execution_tool.py` (Python script calling tools over local RPC to persistent kernel) | `code_execution` platform extension (JS sandbox) + `ToolDeferralOperation` |
| **MCP Support** | Full (`stdio`, `streamable-http`, OAuth, `eager` vs `on-demand`) | Full (`packages/mcp`: `stdio`, `streamable-http`, `pipe`, `in-memory`, OAuth) | Full (`tools/mcp/`, OAuth, elicitation, plus exposes Hermes *as* MCP server) | First-class (`rmcp` v3.9, `stdio`, `streamable-http`, OAuth, schema normalization) |
| **Model / Provider Layer** | Native DeepSeek + wraps `@earendil-works/pi-ai` + decoupled `llm-retry` | `@earendil-works/pi-ai` (30+ providers, unified stream, mid-session switching, OAuth) | 38+ declarative `ProviderProfile` plugins + `auxiliary` model routing + credential pool | ~55 declarative JSON OpenAI-compat providers + **in-process local inference (`oi-kit-local-inference`)** |
| **Local Model Support** | Via `pi-ai` / OpenAI-compat HTTP | Via `createProvider()` OpenAI-compat HTTP + `llama-cpp-classify` | `lmstudio` / `ollama-cloud` / `custom` HTTP + local aux runtime | **True in-process runner**: `llama-cpp-2` (GGUF + vision `mtmd`) + Apple Silicon `mlx` + native & emulated tool calling + HF downloader |
| **Session & Persistence** | Versioned append-only `.vN.jsonl[.zstd]` + SQLite query index + `surfaceOp: append \| replace` | Append-only JSONL `{ id, parentId }` tree (CLI) / SQLite + JSONL + DO (Durable) | SQLite behind strict `Protocol` repos + FTS5 full-text search | Single SQLite (`sessions.db`, `sqlx`) with message visibility flags & `operation_note` metadata |
| **Compaction & Memory** | Surface-replace LLM summarizer + model-free tool-result pruner + output spill to disk | Non-destructive `compaction` / `branch_summary` entries tracking read/modified files | Frozen `MEMORY.md`/`USER.md` snapshot + tool pruning + aux summarization + **cache-sharing background learning loop** | Two-tier: `ToolPairCompactionOperation` + **in-band compaction** (reuses live prompt cache) + MCP `memory` + `chatrecall` |
| **Execution / Sandboxing** | Clean `fs` / `subprocess` / `sandbox` seams (`bwrap`, `landlock`, `seatbelt`, `windows-acl`, SSH) | `packages/env` (local/SSH + Rust `pi-env` daemon); process-per-session crash isolation in Roam | 6 terminal backends (`local`, `docker`, `ssh`, `modal`, `daytona`, `vercel_sandbox`) + approval gate & guardian LLM | `ToolInspectionManager` (Permission, Security, Adversary, Egress, Repetition inspectors) |
| **UI & Transport** | Web (React 19) + Electron Desktop over `Typert` RPC/WS + **ACP** + TS/Python SDKs | Custom `pi-tui` + JSONL RPC + Roam Web/Mobile + native SwiftUI/WinUI 3 shells over Chord WS/IPC | Ink TUI + React/xterm Web + Electron Desktop over typed JSON-RPC WS + **ACP** + 21 chat gateways | Electron Desktop + CLI/TUI decoupled over **ACP** (`stdio` + HTTP/WS) |
| **Multi-Agent & Automation** | Subagents (in-process/fork/SDK/ACP) + shared `TeamTaskBoard` | Subagents (`fresh` \| `fork`) + A2A networks (Roam plugins) | Sync/async subagent batches (`leaf` \| `orchestrator`) + Cron scheduler + SQLite Kanban | Subagents as first-class `Session`s driven by YAML/JSON `Recipe`s + scheduler |

---

## 2. Key File Pointers by Subsystem

### Core Agent Loop & State Machines
- **DeepSeek:** `references/deepseek-harness/packages/core/agent-loop/src/agent.ts`, `inbox.ts`, `packages/core/session/src/surface.ts`
- **Pi:** `references/pi/packages/agent/src/agent-loop.ts`, `packages/durable/src/harness/harness.ts`
- **Hermes:** `references/hermes-agent/run_agent.py`, `agent/conversation_loop.py`, `agent/turn_*.py`
- **Goose:** `references/goose/crates/oi-kit-agent/src/machine.rs`, `operation.rs`, `crates/goose/src/agents/state_machine_builder.rs`

### Tools, PTC / Code Mode & MCP
- **DeepSeek:** `references/deepseek-harness/packages/core/tools/src/pipeline.ts`, `packages/core/tool-registry-ptc/`, `packages/mcp/mcp-client/src/index.ts`
- **Pi:** `references/pi/packages/codemode/`, `packages/coding-agent/src/core/extensions/`, `packages/mcp/`
- **Hermes:** `references/hermes-agent/tools/registry.py`, `tools/code_execution_tool.py`, `tools/deferral.py`, `tools/mcp/`
- **Goose:** `references/goose/crates/goose/src/agents/platform_extensions/`, `crates/oi-kit-agent/src/mcp/`, `crates/goose/src/recipe/mod.rs`

### Providers & Local Model Runners
- **Pi (`pi-ai`):** `references/pi/packages/ai/src/models.ts`, `src/api/`, `src/providers/`
- **Goose (In-Process Local + Declarative JSON):** `references/goose/crates/oi-kit-local-inference/src/lib.rs`, `llamacpp/inference_engine.rs`, `mlx.rs`, `crates/oi-kit-providers/src/declarative/definitions/`
- **Hermes (Declarative + Auxiliary):** `references/hermes-agent/providers/base.py`, `agent/auxiliary_client.py`, `agent/credential_pool/`
- **DeepSeek:** `references/deepseek-harness/packages/llm/llm/src/index.ts`, `packages/llm/llm-retry/src/index.ts`

### Context, Compaction, Memory & Learning
- **DeepSeek:** `references/deepseek-harness/packages/compaction/`, `packages/spill/`
- **Pi:** `references/pi/packages/coding-agent/src/core/session-manager.ts`, `src/core/compaction/compaction.ts`
- **Hermes:** `references/hermes-agent/agent/context_compressor.py`, `agent/background_review.py`, `tools/memory_tool.py`, `tools/session_search_tool.py`, `agent/curator.py`
- **Goose:** `references/goose/crates/oi-kit-agent/src/compaction/mod.rs`, `crates/goose/src/session/session_manager.rs`

### UI, ACP & Sandboxing
- **Goose ACP:** `references/goose/crates/goose/src/acp/server.rs`, `transport/mod.rs`, `ui/goose-acp-client/`
- **DeepSeek Sandboxing & World Seams:** `references/deepseek-harness/packages/sandbox/sandbox/src/index.ts`, `packages/fs/`, `packages/shell/`
- **Hermes Gateways & Terminals:** `references/hermes-agent/tui_gateway/`, `terminal_backends/`, `approval/gate.py`
- **Pi Roam Workers:** `references/pi/apps/roam/src/worker.ts`, `apps/roam/plugins/subagents/`

---

## 3. High-Leverage Patterns Converged Across Harnesses

1. **Log-Derived History + Non-Destructive Compaction** (DeepSeek `surfaceOp`, Pi `{id, parentId}` tree, Goose `user_visible`/`agent_visible`): Never mutate or delete user history; derive the model's view from an append-only log with compaction checkpoints and tool-result pruning/spilling.
2. **Prompt-Cache-First Discipline** (Hermes frozen prompt + cache-sharing background review, Goose in-band compaction, DeepSeek `ToolStep` pinning): Keep the system prompt and tool definitions byte-stable across turns; inject dynamic state via user/tool messages so KV/prompt caching stays warm.
3. **Programmatic Tool Calling (PTC / Code Mode)** (Pi `codemode`, DeepSeek `tool-registry-ptc`, Hermes `code_execution_tool`): Collapses multi-step search/filter/transform loops into 1 LLM turn and avoids dumping dozens of MCP tool schemas into every prompt.
4. **Protocol-First UI Decoupling via ACP** (Goose, DeepSeek, Hermes): Speaking ACP (`stdio` + HTTP/WS) lets one headless harness core power a CLI, a Web/Desktop UI, and IDE integrations without bespoke IPC per client.
5. **Fail-Closed Tool Pipeline + Dangling Call Recovery** (DeepSeek `ToolExecutionPipeline` + `ToolCallRecovery`, Goose `finalize_cancellation`): Guarantee every `tool_use` gets a `tool_result` even on abort/crash, and default unknown tools to exclusive (non-parallel) execution.
6. **Declarative Provider Specs + Auxiliary Model Routing** (Goose JSON provider defs, Hermes `auxiliary:`): Avoid per-provider boilerplate for OpenAI-compatible endpoints, and route cheap background tasks (compaction, titles, memory curation) to smaller/local models.

---

## 4. Major Complexity Traps to Avoid in an MVP

- **DeepSeek:** Vendoring Cordis DI + ~300 micro-packages + YAML patch overlays + custom `Typert` RPC framework.
- **Pi Roam:** Custom distributed object runtime (`Chord`) + live esbuild facet hot-reloading + native SwiftUI/WinUI3 shells + full multi-user RBAC OS (`Places/Things/Ticks`).
- **Hermes:** Single-process multi-profile multiplexing (`secret_scope`, `RoutingIdentity`), 5 overlapping UI layers, custom `pm/` package manager, 21 chat adapters, Kanban fleet dispatcher.
- **Goose:** 16-crate split + 25+ granular state-machine operations + P2P `iroh` roaming + live voice + 5-inspector security pipeline + bundling `llama-cpp-2`/`mlx` native compilation in v0 before the core loop is proven.
