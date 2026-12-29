# Zivatron Harness

Ubiquitous domain vocabulary for **Zivatron Harness**, our small-business-first, multi-hardware AI agent workbench. All specs, tickets, code, and ADRs should use these exact names.

## Language

**Agent Host**:
The dedicated machine (e.g., a Mac Studio or Windows PC on the private LAN) that runs the headless harness server, executes terminal commands, and holds **Workspace** files, isolating agent execution from the user's daily-driver machine.
_Avoid_: Local server, backend box, host PC

**Auto-Seed**:
The default session-start mode in which the **JEV Router** automatically selects the target **Hardware Node** and model, **Workspace**, **Operating Mode**, initial **Skills**, **Memory Modules**, and **MCP Servers** for a new session.
_Avoid_: JEV Auto, smart mode

**Client Context**:
Lightweight metadata identifying the calling device or form factor (such as desktop or mobile) passed to the **JEV Router** as a routing hint.
_Avoid_: Device profile, user session, caller ID

**Environment Manifest**:
The universal top-level context file (`ENVIRONMENT.md`) loaded into every session describing the owner/organization identity, the **Agent Host**, available **Hardware Nodes**, the **JEV Router**, and the wider **Skill** and **Memory Module** ecosystem.
_Avoid_: `.env` file, global system prompt, host config, core.md

**Environment Monitor**:
The live UI status panel (bar or sidebar) that visually mirrors the user's fleet of **Hardware Nodes**, displaying currently loaded models, concurrency slot usage, throughput, prompt cache hit rate, and optional host hardware and storage gauges.
_Avoid_: Telemetry page, debug console, GPU widget

**Evolve**:
The human-reviewed improvement surface (marked by the **Thundercloud + Z-Bolt** motif) where lessons from real sessions are surfaced and drafted into reusable **Memory Modules** or polished **Skills** without silently auto-writing memory.
_Avoid_: Worth Capturing?, auto-memory, self-learning cron

**Hardware Node**:
A local-network machine or cloud provider exposing one or more AI capabilities (such as text LLMs, image generation, or text-to-speech) tracked with its availability, capabilities, cost/power tier, and concurrency capacity. An **Agent Host** may also act as a **Hardware Node**.
_Avoid_: Inference server, GPU box, model backend

**JEV Router**:
The lightweight, model-agnostic built-in decision layer (surfaced in the session UI as **Auto-Seed** and labeled **Decision Router** on **Settings** and **Setup Wizard** sidecar cards) that runs at session start (and sub-agent start) to choose the target **Hardware Node** and model, **Workspace**, **Operating Mode**, task complexity hint, and initial **Skills**, **Memory Modules**, and **MCP Servers**, plus a lightweight escalation watcher for small-task sessions.
_Avoid_: agent profile, persona router

**Manual-Seed**:
The user-controlled session-start mode in which the user pins a specific **Hardware Node**/model, **Workspace**, **Operating Mode**, or explicit **Skills**, **Memory Modules**, and **MCP Servers** (optionally bypassing **Auto-Seed** completely).
_Avoid_: Manual override mode, custom preset

**Managed Sidecar**:
An optional, prebuilt local runner process or container installed and managed alongside the **Agent Host** (such as for the hot-loaded **JEV Router** model or a local **STT** model out of the box), registered as a standard **Hardware Node** and skipped if a suitable server is already detected in the environment.
_Avoid_: Bundled C++ engine, embedded runtime

**Memory Module**:
A topic-scoped, skill-like memory unit (e.g., `family`, `clients`, `accounting`) consisting of tiny frontmatter metadata scanned by the **JEV Router** and a body loaded only when relevant to the active context.
_Avoid_: Monolithic MEMORY.md, global prompt notes

**Node Telemetry Agent**:
An optional, lightweight companion process run on a **Hardware Node** to report host-level hardware metrics (such as GPU utilization, VRAM, RAM, temperature, and power draw) to the **Agent Host** for display in the **Environment Monitor**.
_Avoid_: SSH poller, monitoring daemon, GPU driver

**Operating Mode**:
A lightweight behavioral instruction variant (`AGENTS.md`, such as `default`, `coding`, or `business-ops`) selected by the **JEV Router** below the **Environment Manifest**, sharing global **Skills**, **Memory Modules**, and **Hardware Nodes** by default while allowing optional per-mode restrictions.
_Avoid_: Static agent profile, persona silo

**Skill**:
A reusable procedural capability (`SKILL.md` plus optional scripts and references) whose tiny frontmatter is scanned by the **JEV Router** and whose full instructions are loaded into the session payload only when needed.
_Avoid_: Prompt template, macro

**Test-Fire & Lock**:
The mandatory verification checkpoint for a newly created scheduled cron job in which the user runs it manually once, reviews and approves its tool calls live, and locks those reviewed approvals into a persistent allowlist for unattended scheduled runs.
_Avoid_: Dry run, cron YOLO mode

**Tool Approval Policy**:
The configurable permission rule set (**Safe**, **Balanced**, or **YOLO**, overridable per **Workspace**) governing which file, terminal, and MCP actions auto-run versus pause for explicit user confirmation (**Allow Once**, **Allow for Session**, **Always Allow**, or **Deny**).
_Avoid_: Sandbox mode, ACL profile

**Workspace**:
A self-contained project or task directory on the **Agent Host** (such as a code repository, client folder, or Blender project) holding project files and optional workspace-scoped **Memory Modules** and **Skills**, while sharing the harness's global **Memory Modules**, **Skills**, and **Hardware Nodes**.
_Avoid_: Agent profile, tenant, sandbox folder
