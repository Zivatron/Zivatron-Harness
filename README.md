# Zivatron Harness

**Local-AI-First, multi-hardware AI agent workbench for small-business operations and engineering.**

Zivatron Harness isolates agent execution onto a dedicated **Agent Host** speaking **ACP (Agent Client Protocol)** over WebSocket/HTTP to a desktop-first dark-mode **3-Zone Workbench** in your browser. Instead of monolithic memory dumps, static persona silos, or cloud-only lock-in, Zivatron routes tasks across your real local **Hardware Nodes**, preserves warm KV caches turn after turn, loads topic-scoped **Skills** and **Memory Modules** just in time, and keeps every tool approval, memory edit, and scheduled cron under human control.

---

## Architecture

```mermaid
flowchart LR
  UI["3-Zone Local Web UI (Browser)"] <-->|"ACP over WebSocket / HTTP (Token Auth)"| Host["Remote Agent Host (packages/server + packages/core)"]
  Host -->|"Always-Warm Local Routing"| Router["Built-in Decision Model Sidecar (2B-4B GGUF)"]
  Host -->|"Voice Dictation"| Whisper["Built-in Whisper STT Sidecar"]
  Host -->|"Loaded-Only /v1/models & Streaming"| LAN["Multi-Hardware LAN Nodes (TensorRT-LLM, vLLM, LM Studio, Ollama, ComfyUI, TTS)"]
  LAN -.->|"Optional Layer-2 GPU/VRAM/Watts"| Host
  Host -->|"Opt-In Cloud Gate (Blocked in Local-Only)"| Cloud["Cloud Connectors (OpenAI, Anthropic, Gemini, OpenRouter)"]
  Host <-->|"SQLite WAL + FTS5 + Workspaces"| Disk["~/.harness (Sessions, Memories, Skills, Crons)"]
```

---

## Key Capabilities (`v0.1.0`)

- **Always-Warm Decision Router (`Auto-Seed` & `Manual-Seed`):** Classifies each new session in under a second using a compact local **Built-in Decision Model Sidecar** (or your own custom endpoint) to select the right **Hardware Node**, loaded model, **Workspace**, **Operating Mode**, task complexity (`small` / `medium` / `large`), and initial **Skills**, **Memory Modules**, and **MCP Servers**. Switch to **`Manual-Seed`** anytime to pin your exact loadout.
- **Byte-Stable KV Cache Discipline:** Freezes the session system prompt in strict order (`ENVIRONMENT.md` → **Operating Mode** / **Workspace** instructions → active **Skills** & **Memory Modules** → compact names-only index of unloaded items). Mid-session additions append cleanly, and unticking a cached item lets you choose **Drop at next compaction (KV Safe)** or **Force drop now (Resets KV)**.
- **Loaded-Only Multi-Hardware Rack & `Local-Only` Privacy Locks:** Polls only currently resident/loaded models so Zivatron never triggers surprise 20-second VRAM model swaps on LM Studio or Ollama. Mark any **Workspace** as **`Local-Only`** to hard-block cloud providers across main turns, sub-agents, watchers, and tools.
- **`65% → 80%` Pre-Computed Frozen-Prefix Compaction:** At `65%` context usage, an async background **Compaction Sub-Agent** summarizes the frozen `0% → 65%` prefix on a smaller local node and flags stale items; at `80%` (or `/compact`), the summary snaps in instantaneously with zero pause while keeping full history intact in SQLite WAL.
- **Multi-Hardware Sub-Agents:** Offloads independent subtasks to fresh-context (or forked) child workers placed across available **Hardware Nodes** within concurrency slot limits, with per-file write locks and optional Git worktree isolation.
- **Skill-Style Modular Memory & Human-Reviewed `Evolve` Diff Preview:** No silent auto-memory pollution. Click **`Evolve`** (or per-message *Save to Memory* / *Save or Polish Skill*) to draft or refine topic-scoped Markdown modules on a background local node and review a unified **Diff Preview (Save / Edit / Cancel)** before anything touches disk.
- **Safe Execution, MCP Discovery & Secret Redaction:** Three-preset **Tool Approval Policy** (**Safe**, **Balanced**, **YOLO**), host-side credential isolation with automatic stdout/stderr secret redaction, one-click **Playwright MCP** and **Chrome DevTools MCP** templates, and append-only mid-session MCP tool discovery.
- **`Test-Fire & Lock` Scheduled Crons:** Every new recurring cron starts in *Pending Test-Fire* until you review and approve its live tool calls once, locking those action fingerprints as its persistent allowlist.

---

## Supported Platforms & Hardware Tiers

| Dimension | Minimum (Single Machine) | Recommended (Local Workhorse) | Multi-Hardware Fleet |
| :--- | :--- | :--- | :--- |
| **Operating System** | Windows 10/11, macOS 13+, Linux (x64 / arm64) | Windows 11, macOS (Apple Silicon), Ubuntu/Debian Linux | Mixed LAN fleet (e.g., Linux GPU box + macOS/Windows workstation) |
| **Node.js Runtime** | **Node.js `22.5.0+`** (uses built-in `node:sqlite`) | Node.js `22 LTS` (`22.14+`) | Node.js `22 LTS` on Agent Host (remote GPU nodes need zero repo clone) |
| **Memory / GPU** | 16 GB RAM (CPU or 4–6 GB VRAM + `Kev-0.8B` Decision Sidecar) | 16–32 GB RAM + 8–24 GB VRAM (LM Studio / Ollama / llama.cpp + `h2o-lightning-4b` Sidecar) | Dedicated heavy node (DGX Spark / TensorRT-LLM / vLLM / Mac Studio) + fast local workhorse node |
| **Inference Backends** | Any OpenAI-compatible `/v1` server (or opt-in cloud key) | LM Studio, Ollama, `llama.cpp`, `whisper.cpp` | TensorRT-LLM, vLLM, LM Studio, Ollama, ComfyUI, Whisper, TTS, Docling |

---

## Quickstart

### Option 1: One-Command Installer

Installs or updates Zivatron Harness into `~/.zivatron-app` (`%USERPROFILE%\.zivatron-app` on Windows), builds all packages, generates a secure random host access token in `~/.harness/`, and creates a `start-zivatron` launcher.

**macOS / Linux:**

```bash
curl -fsSL https://raw.githubusercontent.com/Zivatron/Zivatron-Harness/main/scripts/install.sh | bash
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/Zivatron/Zivatron-Harness/main/scripts/install.ps1 | iex
```

*(Set `ZIVATRON_INSTALL_DIR` before running if you want to install into a custom folder.)*

### Option 2: Manual Clone & Run

Requires **Git** and **Node.js `22.5.0+`**.

```bash
git clone https://github.com/Zivatron/Zivatron-Harness.git
cd Zivatron-Harness
npm install
npm run preview
```

Open the authenticated `Workbench URL` printed in your terminal (`http://127.0.0.1:4310/?token=...`). On first launch, the **Setup Wizard** will guide you through setting your identity, probing localhost/LAN for running LLM or Whisper servers, and optionally installing the built-in **Decision Model** and **Whisper STT** managed sidecars.

> [!NOTE]
> All runtime data (SQLite sessions, workspaces, memories, skills, node configs, and downloaded sidecars) lives in `~/.harness` by default (configurable via `ZIVATRON_HOME`), completely separate from the source repository.

---

## Diagnostics & Optional LAN Node Telemetry

### Rig Preflight Diagnostic

Verify `/v1/models` loaded-only residency, streaming `usage` KV-cache hit fields, optional Prometheus `/metrics`, Whisper STT readiness, and Node Telemetry Agent status from the CLI (or under **Settings → Fleet Health**):

```bash
npm run preflight
```

### Zero-Install LAN Node Telemetry Agent

Stream live GPU %, VRAM used/total, RAM, temperature, and wattage from any Linux, macOS, or Windows inference machine without cloning the repo or sharing SSH keys:

```bash
curl -fsSL http://<agent-host-ip>:4310/telemetry-agent.mjs | node --input-type=module - --server http://<agent-host-ip>:4310 --node <node-id> --token <your-access-token>
```

---

## Repository Layout

- `packages/core` — Transport-agnostic harness engine (SQLite WAL + FTS5 event tree, Decision Router, byte-stable prompt assembler, compaction coordinator, sub-agent runner, tool pipeline, MCP manager, cron scheduler, managed sidecars).
- `packages/server` — Token-authenticated Remote Agent Host speaking ACP over WebSocket & HTTP (`cli`, `preflight`, and `telemetry-agent`).
- `packages/web` — React + Vite 3-Zone Calm Studio Web UI.
- `scripts/` — Cross-platform `install.sh` and `install.ps1` installers.
- `docs/` — Architecture Decision Records ([docs/adr/](./docs/adr/)), [Physical Rig QA Checklist](./docs/qa-hitl-v0.1.md), and [v0.2+ Roadmap](./docs/v0.2-build.md).

---

## Documentation & Links

- **[GLOSSARY.md](./GLOSSARY.md)** — Canonical domain vocabulary.
- **[docs/adr/](./docs/adr/)** — Architecture Decision Records (`ADR-0001` through `ADR-0007`).
- **[docs/qa-hitl-v0.1.md](./docs/qa-hitl-v0.1.md)** — Guided 5-stage physical-rig acceptance walkthrough.
- **[docs/v0.2-build.md](./docs/v0.2-build.md)** — Planned post-v0.1 roadmap.
- **[CONTRIBUTING.md](./CONTRIBUTING.md)** — Development setup, testing standards, and contribution guidelines.
- **[THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md)** — Runtime dependencies, optional managed sidecar attributions, and adapted MIT / Apache-2.0 notices.

---

## License

Licensed under the [MIT License](./LICENSE) — Copyright (c) 2026 Simon Samson. See [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md) for third-party dependency and upstream attribution notices.
