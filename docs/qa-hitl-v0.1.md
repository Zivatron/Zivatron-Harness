# Zivatron Harness v0.1 — Human-in-the-Loop Physical Rig QA Checklist

This plain-English walkthrough verifies **Zivatron Harness v0.1** end-to-end on your real multi-hardware local AI rig before tagging the v0.1 release (per [ADR-0007](./adr/0007-zivatron-web-ui-crons-and-mvp-acceptance.md)).

You will test five real workflows on live hardware:
1. **Fresh Install, First-Run Setup Wizard & Managed Sidecars / Endpoint Probe**
2. **Connecting Real Multi-Hardware LLM Endpoints & Running the Rig Preflight Diagnostic**
3. **Live `Auto-Seed` Session with Sub-Agent Offloading, Compaction Readiness & `Evolve` Memory Diff Preview Save**
4. **Scheduled Cron `Test-Fire & Lock` Verification & Unattended Scheduled Run**
5. **Onboarding One Real Custom `MCP Server` (such as Google Workspace or a Discord Bot)**

---

## Before You Begin

Make sure your physical test rig has:
- **Node.js 22.5+** installed on your **Agent Host** machine (the machine that will host Zivatron's server, terminal tools, and **Workspaces**).
- At least **one primary local LLM server** running with a model already loaded in VRAM — ideally **two** so you can watch multi-hardware routing and sub-agent offloading in action:
  - **Heavy Orchestrator Node (`large` tier):** e.g., your **DGX Spark** serving TensorRT-LLM or vLLM on `http://<dgx-lan-ip>:8080/v1` (or `http://127.0.0.1:8080/v1`).
  - **Fast Workhorse Node (`medium` or `small` tier):** e.g., a workstation running **LM Studio** on `http://127.0.0.1:1234/v1` (with one model loaded in memory).
- *(Optional)* Any existing local Whisper **STT** (`:9000`) or **TTS** server — if you don't run one yet, Zivatron's **First-Run Setup Wizard** offers a one-click **Managed Sidecar** for Whisper **STT** alongside the built-in **JEV Router** (**Decision Router**) **Managed Sidecar**. (Desktop browsers automatically encode microphone dictation to 16 kHz PCM `.wav`; if you also send non-WAV `.webm`/`.mp3` files directly to a `whisper.cpp` server over CLI/API, install `ffmpeg` on your **Agent Host** `PATH`.)

---

## Stage 1 — Fresh Install, Setup Wizard & Managed Sidecars

### Step 1.1: Install, Build, and Launch the Agent Host
On your **Agent Host**, open a terminal in the `zivatron-harness` folder and run:

```powershell
npm install
npm run preview
```

*(Tip: To test a brand-new clean profile without touching an existing `~/.harness` folder, set `ZIVATRON_HOME` to a fresh directory first — for example `$env:ZIVATRON_HOME = "C:\zivatron-qa-home"` on Windows PowerShell or `export ZIVATRON_HOME=~/zivatron-qa-home` on macOS/Linux.)*

- [ ] **Terminal prints the Agent Host banner:** You see the `Home Directory`, `ACP Endpoint`, `Access Token`, and a clickable `Workbench URL` (`http://127.0.0.1:4310/?token=...`).
- [ ] **Remote / Daily-Driver Browser Isolation (Optional LAN Check):** If your **Agent Host** is a separate LAN machine, launch with `ZIVATRON_HOST=0.0.0.0` (or bind to its LAN/VPN IP) and open `http://<agent-host-ip>:4310/?token=<token>` from your daily-driver computer's browser. Verify that reopening the URL without `?token=` on a fresh private window blocks unauthenticated access until the token is supplied.

### Step 1.2: Complete the First-Run Setup Wizard
Open the `Workbench URL` in your desktop browser.

- [ ] **Calm Studio 3-Zone Workbench & Setup Wizard:** The dark-mode **3-Zone Workbench** loads and automatically opens the **Setup Wizard** modal on a fresh profile.
- [ ] **Owner & Organization Identity (`ENVIRONMENT.md`):** Fill in **Your Name**, **Business / Organization**, and **Timezone**.
- [ ] **Probe Localhost & LAN:** Enter `127.0.0.1` (plus your DGX Spark's LAN IP if it is on another machine, comma-separated, e.g. `127.0.0.1, 192.168.1.50`) and click **Probe Localhost & LAN**.
  - Verify discovered local LLM or **STT** servers appear with **only their currently loaded models** (never triggering a slow 20-second VRAM model load on LM Studio or Ollama).
- [ ] **Built-in Managed Sidecars:** Keep the recommended **Built-in Decision Router Sidecar** enabled (and enable the **Built-in Whisper STT Sidecar** unless you clicked **Use Existing STT** on an already-running Whisper server), then click **Complete Setup**.
- [ ] **Verify Hot Sidecar Lifecycle:** Click **Settings** in the left sidebar and check the **Decision Router (`Auto-Seed`)** card:
  - It shows **Built-in Decision Model Sidecar · Online & Warm** with no manual node dropdown configuration required (custom router overrides stay tucked neatly inside the collapsed *Advanced* drawer).
  - Check the right-hand **Environment Monitor** (**Live Hardware Rack**): sidecars do **not** clutter your main chat primary model dropdowns (`selectableAsPrimary: false`).

---

## Stage 2 — Multi-Hardware Fleet Registration & Rig Preflight Diagnostic

### Step 2.1: Connect Your Physical Hardware Nodes
Click **Nodes** in the left sidebar.

- [ ] **Register / Verify Your Heavy Node (`large` tier — e.g., DGX Spark `:8080`):**
  - Enter your DGX Spark endpoint (e.g., `http://<dgx-ip>:8080/v1`), click **Auto-Detect `/v1/models`**, set **Tier** to `large`, and click **Save Hardware Node**.
- [ ] **Register / Verify Your Workhorse Node (`medium` or `small` tier — e.g., LM Studio `127.0.0.1:1234`):**
  - Enter `http://127.0.0.1:1234/v1`, click **Auto-Detect `/v1/models`**, confirm cold/unloaded models in LM Studio are **excluded** from the detected list, set **Tier** to `medium` (or `small`), and click **Save Hardware Node**.
- [ ] **Live Top-Left Fleet Subtitle & Hardware Rack:**
  - Look at the top-left brand header under **Zivatron Harness**: it dynamically reads `Ready · 2 Local Nodes Online`.
  - Look at the right-hand **Live Hardware Rack** (**Environment Monitor**): both **Hardware Nodes** show online status, loaded model names, `0 / <max>` concurrency slots, estimated model VRAM bars, and **Agent Host** disk free/total GB.
- [ ] *(Optional)* **Attach the Node Telemetry Agent for Physical GPU/VRAM/Wattage Gauges:**
  - On any remote Linux, macOS, or Windows **Hardware Node** (such as your **DGX Spark**, with zero repo clone and zero SSH keys given to Zivatron!), stream telemetry directly from your running **Agent Host**:
    ```bash
    curl -fsSL http://<agent-host-ip>:4310/telemetry-agent.mjs | node --input-type=module - --server http://<agent-host-ip>:4310 --node <node-id> --token <your-access-token>
    ```
    *(Or from a local checkout on the **Agent Host**: `npm --workspace=@zivatron/server exec zivatron-telemetry-agent -- --server http://127.0.0.1:4310 --node <node-id> --token <your-access-token>`.)*
  - Confirm live **GPU %**, **VRAM Used / Total GB**, **RAM**, **Temp (°C)**, and **Power (W)** gauges light up inside the **Live Hardware Rack**.

### Step 2.2: Run the One-Command Rig Preflight Diagnostic (UI + CLI)
1. In the Web UI, click **Settings** → **Fleet Health · Rig Preflight Diagnostic** → click **Run Rig Preflight**.
2. Also run the CLI diagnostic from a terminal on your **Agent Host**:
   ```powershell
   npm run preflight
   ```

- [ ] **Pass Criteria for Rig Preflight:**
  - Overall badge reads **All Checks Passed** or **Ready with Fallbacks** (never **Action Needed**).
  - **DGX Spark (`:8080`)** reports `PASS` on `/v1/models` residency, verifies streaming `/v1/chat/completions` (showing either native `usage` prompt-cache fields or a clean fallback explanation), and reports Prometheus `/metrics` status.
  - **LM Studio (`127.0.0.1:1234`)** reports `PASS` via LM Studio `/api/v0/models` loaded-only residency filtering, verifies streaming SSE `usage`, and cleanly reports `FALLBACK` on `/metrics` (confirming Layer-1 telemetry uses streaming chunks & slot tracking without needing Prometheus).
  - **STT Transcription** reports `PASS` (verified via a silent WAV probe against `/v1/audio/transcriptions` or `whisper.cpp` `/inference`) when Whisper is enabled.

---

## Stage 3 — Live `Auto-Seed` Session, Sub-Agents & `Evolve` Memory Capture

### Step 3.1: Create a `Local-Only` Workspace & Verify Privacy Locks
- [ ] In the left sidebar under **Workspaces**, click **`+ Workspace`**, name it `ops-private`, leave **Local-Only privacy lock** ticked, and click **Create**.
- [ ] Verify `ops-private` displays a **`Local-Only`** badge (and if you have any opt-in cloud connectors configured, confirm they immediately flip to **`LOCKED`** in the **Live Hardware Rack** whenever `ops-private` is active).

### Step 3.2: Multi-Turn `Auto-Seed` Chat, Tool Approval Policy & Sub-Agents
Click **`ops-private`**, confirm the top bar is set to **`Auto-Seed`**, and run a multi-turn real task:

1. **Turn 1 (Quick Question → Lightest Available Tier Routing):**
   - Ask a short, simple question (e.g., *"Give me a 3-bullet checklist for reconciling monthly supplier invoices."*).
   - [ ] Verify **`Auto-Seed`** routes in under a second (`Auto-Seed (<ms>)` trace visible in the chat header) and picks your lighter primary workhorse node (e.g., **LM Studio** `medium`/`small` tier) rather than tying up your heavy `large` model unnecessarily.
   - *(Optional Voice Check)* Click the **microphone button** in the composer, speak a short sentence, stop recording, and confirm Whisper **STT** inserts accurate text into the composer.
2. **Turn 2 ( Escalation / Heavy Task + Sub-Agent Fleet Offloading + File Write Approval):**
   - Start a `+ New Chat` in `ops-private` (or ask a complex multi-step follow-up that pivots into heavy multi-file work) and prompt:
     *"Create two brief regional summary drafts using two parallel sub-agents (North Region and South Region), then combine their findings and write `regional-report.md` in this workspace."*
   - [ ] **Multi-Hardware Sub-Agents:** Watch two live collapsible **Sub-Agent** cards appear in chat, routed onto available **Hardware Node** slots (offloading onto your **LM Studio** workhorse node while your **DGX Spark** orchestrates!). Click a sub-agent card to expand its concise summary, and click **Inspect Transcript** to view its full isolated child transcript.
   - [ ] **Tool Approval Policy (`Balanced` default):** When the agent requests `file_write` (`regional-report.md`), execution pauses cleanly and displays an inline **Tool Approval Required** card at the bottom of the chat (`Allow Once`, `Allow for Session`, `Always Allow (this Workspace)`, `Deny`). Click **Allow Once** and confirm `regional-report.md` is created inside `~/.harness/workspaces/ops-private/`.
   - [ ] **KV-Cache-Aware Loadout Checkboxes & Context Budget Gauge:** Look at the right-hand **Context & Loadout Matrix**. Confirm the **Context Budget** bar shows the `65% Pre-Compact` and `80% Snap` markers (`Warm`). Tick any **Skill** or **Memory Module** `ON` (appends cleanly without breaking the KV prefix), then untick it and confirm Zivatron offers **"Drop at next compaction (KV Safe)"** vs. **"Force drop now (Resets KV)"**.

### Step 3.3: Human-Reviewed `Evolve` Memory Module Capture (`Diff Preview`)
- [ ] Check the composer **`Evolve`** button (marked with the **Thundercloud + Z-Bolt** icon) or the bottom-left **`Evolve`** sidebar pill, or click **Save to Memory** beneath the assistant's reply.
- [ ] Confirm drafting runs asynchronously on a background sub-agent (your main chat stays responsive and its warm KV cache is untouched) and opens the **`Evolve` Diff Preview Modal**.
- [ ] Inspect the YAML frontmatter (`name`, `description`, `tags`) and Markdown unified diff (`+` lines in green), test clicking **Edit** → **Preview Diff**, and click **Save**.
- [ ] Open **Skills & Memory** in the left sidebar and confirm your new **Memory Module** appears cleanly on disk — with zero silent auto-writes!
- [ ] Type a keyword from your conversation into the top-left **FTS5 Search** box (`Search sessions...`) and verify instant zero-LLM-cost search results jump straight back to the matching session.

---

## Stage 4 — Scheduled Cron `Test-Fire & Lock` & Unattended Run

Click **Crons** in the left sidebar to test unattended automation safety.

- [ ] **Step 4.1 — Create a Scheduled Cron:**
  - **Cron Name:** `Workspace Health Snapshot`
  - **Target Workspace:** `ops-private`
  - **Schedule:** Click **Raw Cron (5-field)** and enter `* * * * *` (every minute, for quick QA verification; you will pause or delete it right after).
  - **Hardware Node & Loadout:** Leave on **Pinned Loadout** (default) pinned to your fast local workhorse node (e.g., **LM Studio**). Notice the **`Include ENVIRONMENT.md`** toggle (ON by default; can be turned OFF for ultra-lean narrow crons).
  - **Cron Prompt:** *"Read `regional-report.md` and write a 1-line timestamped status summary to `cron-status.md`."*
  - Click **Create Cron**.
- [ ] **Step 4.2 — Verify `Pending Test-Fire` Safety Gate:**
  - Confirm the new cron displays a yellow **`Pending Test-Fire`** badge and **Run Now** is disabled — wait 60 seconds and verify it **never** fires unattended before human verification.
- [ ] **Step 4.3 — Complete Live `Test-Fire & Lock`:**
  - Click **Test-Fire & Lock** on the cron card.
  - Inside the live modal, review each requested tool call (such as `file_write` on `cron-status.md`) and click **Allow Once**.
  - Confirm the approved action pattern appears under **Captured Action Fingerprints to Lock**, then click **Lock & Activate**.
  - Confirm the cron's badge turns green: **`Verified Active`**.
- [ ] **Step 4.4 — Observe an Unattended Scheduled Run:**
  - Wait until the top of the next minute (or also test **Run Now**).
  - Confirm a new completed run appears automatically in the **Cron Runs** feed at the bottom of the **Crons** page without prompting you again (because `file_write` on `cron-status.md` matches the locked allowlist!).
  - Click the entry in **Cron Runs** and verify it opens as a full, inspectable session transcript in **Chat**.
  - Return to **Crons** and click **Pause** (or **Delete**) so the every-minute test job stops running.

---

## Stage 5 — Onboarding One Real Custom `MCP Server`

Click **MCP Servers** in the left sidebar.

- [ ] **Verify Built-In Browser Templates:** Confirm **Playwright MCP** and **Chrome DevTools MCP** ship pre-configured and **inactive by default** (so zero unused browser schemas bloat your daily prompts unless enabled).
- [ ] **Register One Real Custom `MCP Server`** (for example, a **Google Workspace MCP**, **Discord Bot MCP**, internal business API MCP, or local `stdio` / `streamable-http` MCP plugin):
  - Enter **Server Name** and a concise **1-Line Description** (the **JEV Router** uses this 1-line summary to decide when the server is relevant!).
  - Choose **Transport** (`stdio`, `streamable-http`, or `sse`).
  - Provide the command/arguments (or endpoint URL) and any required **Environment Variables**, **Bearer Token**, or **Host-Side OAuth** credentials (using **your own** OAuth Client ID/token — Zivatron stores credentials strictly on the **Agent Host** and redacts them from every tool output and transcript).
  - Click **Register MCP Server** and confirm your server card appears with raw secrets hidden from the browser DOM.
- [ ] **Verify Append-Only Discovery & Approval Gating in Chat:**
  - Open **Chat**, start a `+ New Chat` in a **Standard** (or appropriate) **Workspace**, and ask Zivatron a prompt that uses your custom **MCP Server** (either letting **`Auto-Seed`** select it automatically or asking the agent mid-session to discover and activate it).
  - Confirm Zivatron pauses with an inline **Tool Approval Required** card before executing any unapproved external MCP tool call (even if the MCP server self-declares `readOnlyHint: true`).
  - Click **Allow Once** and confirm the real external MCP result returns cleanly in chat with zero leaked tokens or credentials.

---

## Quick Sign-Off Summary

Once all five stages above are checked off on your physical rig:

- [ ] Stage 1: Fresh install, **Setup Wizard** (`ENVIRONMENT.md`), localhost/LAN probe, and hot **Managed Sidecars** verified.
- [ ] Stage 2: Multi-hardware local fleet (e.g., **DGX Spark** `:8080` + **LM Studio** `127.0.0.1:1234`) connected and **Rig Preflight Diagnostic** green.
- [ ] Stage 3: **`Auto-Seed`** routing, **`Local-Only`** privacy lock, multi-hardware **Sub-Agents**, **Tool Approval Policy**, and **`Evolve` Diff Preview** **Memory Module** save verified.
- [ ] Stage 4: **Scheduled Cron** **`Test-Fire & Lock`** + unattended run + clickable **Cron Runs** transcript verified.
- [ ] Stage 5: Real custom **MCP Server** onboarded and invoked safely end-to-end.

**Zivatron Harness v0.1 MVP is ready to tag and ship!**
