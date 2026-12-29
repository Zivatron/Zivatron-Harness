# System One Typed Decision Models (`JevBench` / `/v1/systemone`) Evaluation for Zivatron Harness v0.1 & v0.2

**Date:** 2026-12-28  
**Scope:** Primary-source evaluation of **2026 System One Typed Decision Models** (`POST /v1/systemone` & **`JevBench`**) for Zivatron Harness's built-in **JEV Router** (**Auto-Seed**) **Managed Sidecar** (`llama-server` GGUF) in v0.1, and local SQLite-to-decision post-training in v0.2.  
**Supersedes:** Prior autoregressive generative-LLM evaluation (`Qwen3-4B-Instruct-2507` via `/v1/chat/completions`).  
**Related Docs & Code:** [ADR-0002](../adr/0002-session-start-jev-router-and-cache-strategy.md), [ADR-0003](../adr/0003-multi-hardware-node-fleet-and-routing-policy.md), [ADR-0004](../adr/0004-skill-style-modular-memory-and-capture.md), [ADR-0006](../adr/0006-tools-mcp-discovery-safety-and-managed-sidecars.md), [v0.2-build.md](../v0.2-build.md), [`jev-router.ts`](../../packages/core/src/router/jev-router.ts), [`sidecar-supervisor.ts`](../../packages/core/src/sidecars/sidecar-supervisor.ts), [`sidecar-installer.ts`](../../packages/core/src/sidecars/sidecar-installer.ts)

---

## 1. Executive Summary & Ranked Recommendations

### Why Generative `Qwen3-4B-Instruct-2507` Was the Wrong Paradigm
Our previous report evaluated autoregressive chat LLMs (`Qwen3-4B-Instruct-2507`, `Qwen3-1.7B`, `Phi-4-mini-instruct`) generating `60–110` JSON tokens sequentially via `/v1/chat/completions`. In 2026, TypeSafe AI's **Jev** established the **System One Decision Model** category (`POST /v1/systemone`), benchmarked independently by Benchmark Heaven's **`JevBench`** and the Hugging Face **Jev Decision Index**, and supported natively in upstream **`ggml-org/llama.cpp`** (`llama-server`, added in **PR #29818**, `v0.6.0` / build `b11361+`).

For Zivatron's **JEV Router** (**Auto-Seed**, small-task escalation watcher, and post-turn **Evolve** opportunity watcher), a native **System One Decision Model** beats a generative instruct LLM across every operational axis:

| Routing Property | Autoregressive Chat LLM (`Qwen3-4B-Instruct-2507` `/v1/chat/completions`) | System One Decision Model (`H2O-Lightning-4B` `/v1/systemone`) |
| :--- | :--- | :--- |
| **Output Token Decoding** | `60–110` tokens decoded sequentially (`200–450 ms` GPU; `1,000–2,500 ms` CPU) | **`0` generated tokens** (`usage.output_tokens: 0`) — **single prefill forward pass (`~30–120 ms` GPU; `~180–450 ms` CPU)** |
| **ID & Schema Hallucination** | Can invent unlisted IDs or malformed JSON unless constrained by heavy GBNF schemas | **Structurally impossible** — scores only the exact caller-supplied option keys in `criteria` |
| **Calibrated Confidence** | Uncalibrated greedy text (`temperature: 0`); no honest uncertainty signal | **Mathematically calibrated probabilities (`[0, 1]`)** (`90.0` Calibration on `JevBench`, ECE `~0.017–0.055`), enabling risk-aware routing & **Evolve** thresholds |
| **`<think>` Token Leak Risk** | Requires `--reasoning-budget 0` / `/no_think` / regex stripping to prevent `2–4s` reasoning bloat | **Physically cannot emit `<think>` prose** — readout evaluates option/pointer logits directly |

---

### Ranked Recommendations for Zivatron Harness v0.1

#### 🏆 #1 Overall Built-in Managed Sidecar Default (`2B–4B` Sweet Spot): **`h2oai/h2o-lightning-4b`**
* **Official Weights & GGUF Repos:** [`h2oai/h2o-lightning-4b`](https://huggingface.co/h2oai/h2o-lightning-4b) (`Qwen/Qwen3.5-4B` base) · [`h2oai/h2o-lightning-4b-gguf`](https://huggingface.co/h2oai/h2o-lightning-4b-gguf)
* **License:** Pure **Apache-2.0** ✅ *(both `Qwen/Qwen3.5-4B` base and H2O.ai checkpoint/GGUFs; avoid sibling `h2o-lightning-e4b`, which carries non-commercial terms)*
* **Verified Direct `.gguf` Download URLs:**
  * **Default `Q4_K_M` (`2.71 GB` disk / `~3.3–3.6 GB` VRAM @ 8K ctx):**  
    `https://huggingface.co/h2oai/h2o-lightning-4b-gguf/resolve/main/h2o-lightning-4b-Q4_K_M.gguf`
  * **High-Calibration `Q8_0` (`4.48 GB` disk / `~5.1 GB` VRAM @ 8K ctx):**  
    `https://huggingface.co/h2oai/h2o-lightning-4b-gguf/resolve/main/h2o-lightning-4b-Q8_0.gguf`
* **Native `llama-server` Requirement:** Upstream `ggml-org/llama.cpp` **build `b11773+`** (**PR #30361**, commit `7e3eeee04`, `<arch>.decision.type = "h2o-lightning"`). **Zero Python/PyTorch/vLLM required.**
* **Why it wins `#1`:**
  1. **#1 Open-Weights `JevBench` Composite Score (`72.5`)**, outscoring TypeSafe's closed reference API `Jev 1.13.0` (`71.5`) and larger 9B–27B models (`60.0` Intelligence · **`90.0` Calibration** · `92.6` Speed · `60.3` Cost).
  2. **First-party calibrated GGUF for `llama-server`:** While H2O's cloud vLLM setup uses bidirectional "two-way reading," H2O.ai explicitly published `h2oai/h2o-lightning-4b-gguf` with **pre-fitted per-question-type temperature calibration tables embedded in GGUF metadata** so causal one-way `llama-server` `/v1/systemone` preserves probability calibration out of a single `.gguf` file.
  3. **Cleanest v0.2 Post-Training Architecture:** Uses causal LM option-token logprob readout rather than a detached custom pointer network, allowing v0.2 fine-tuning on Zivatron's local SQLite routing logs via standard **Hugging Face TRL** + metadata temperature re-fitting.
* **4B Runner-Up (Native Pointer-Head GGUF):** **`ggml-org/Kev-4B-GGUF`** (`Kev-4B-Q4_K_M.gguf`, `3.03 GB`, **Apache-2.0**, supported since `llama.cpp` PR #29818 / `b11361+`) — battle-tested reference GGUF for `/v1/systemone`, trails `h2o-lightning-4b` on `JevBench` (`~66.8` panel vs `72.5`).

#### 🥈 #2 Sub-1B Ultra-Light Option (Low-VRAM `< 2 GB` & CPU-Only Agent Hosts)
* **#2A Best General Sub-1B Router (`0.8B` Long-Context Decoder + Pointer Head): `jaredpalmer/kev-0.8b` (`ggml-org/Kev-0.8B-GGUF`)**
  * **Repos:** [`jaredpalmer/kev-0.8b`](https://huggingface.co/jaredpalmer/kev-0.8b) · Official `llama.cpp` GGUF: [`ggml-org/Kev-0.8B-GGUF`](https://huggingface.co/ggml-org/Kev-0.8B-GGUF)
  * **License:** Pure **Apache-2.0** ✅ (`Qwen3.5-0.8B` base + Jared Palmer Kev LoRA & pointer head)
  * **Verified Direct `.gguf` Download URL (`Q8_0`, `~775–812 MB` disk / `~1.1–1.3 GB` VRAM/RAM):**  
    `https://huggingface.co/ggml-org/Kev-0.8B-GGUF/resolve/main/Kev-0.8B-Q8_0.gguf`
  * **Why it beats `illuin/Ivonnet-0.8B` for v0.1:** `ggml-org/Kev-0.8B-GGUF` ships official `<arch>.decision.type = "kev"` GGUF metadata and runs out-of-the-box in vanilla `llama-server` `/v1/systemone` (`b11361+`), whereas `illuin/Ivonnet-0.8B` lacks an official decision-tagged GGUF for `/v1/systemone` (and scored only `41.27` on the text Decision Index track).
* **#2B Ultra-Fast CPU Micro-Alternative (`0.42B` ModernBERT Encoder): `convaiinnovations/laya` (`ggml-org/Laya-GGUF`)**
  * **Repos:** [`convaiinnovations/laya`](https://huggingface.co/convaiinnovations/laya) · Official `llama.cpp` GGUF: [`ggml-org/Laya-GGUF`](https://huggingface.co/ggml-org/Laya-GGUF)
  * **License:** Pure **Apache-2.0** ✅ (`ModernBERT-large`, `421M` params)
  * **Verified Direct `.gguf` Download URL (`Q8_0`, `449 MB` disk / `< 800 MB` RAM):**  
    `https://huggingface.co/ggml-org/Laya-GGUF/resolve/main/Laya-Q8_0.gguf`
  * **Tradeoff:** `~15–40 ms` latency even on CPU (`~54.4` `JevBench`) and native `llama-server` `/v1/systemone` support (`b11361+`), ideal for `noul` escalation/Evolve watchers and compact catalogs (`<= 8,192` token ModernBERT context limit).

#### 🥉 #3 Heavy Power-User Option (`9B–12B` Class for DGX Spark / 16 GB+ VRAM Rigs)
* **#3A Best Vanilla `llama-server` Heavy Model (`9B`): `Cloudflare/clef-flash` (`ggml-org/Clef-Flash-GGUF`)**
  * **Repos:** [`Cloudflare/clef-flash`](https://huggingface.co/Cloudflare/clef-flash) (`Qwen/Qwen3.5-9B` base) · Official `llama.cpp` GGUF: [`ggml-org/Clef-Flash-GGUF`](https://huggingface.co/ggml-org/Clef-Flash-GGUF) (and [`bartowski/Cloudflare_clef-flash-GGUF`](https://huggingface.co/bartowski/Cloudflare_clef-flash-GGUF))
  * **License:** Pure **Apache-2.0** ✅
  * **Verified Direct `.gguf` Download URLs:**
    * `Q4_K_M` (`6.49 GB` disk / `~7.6 GB` VRAM): `https://huggingface.co/ggml-org/Clef-Flash-GGUF/resolve/main/Clef-Flash-Q4_K_M.gguf`
    * `Q8_0` (`9.66 GB` disk / `~11.0 GB` VRAM): `https://huggingface.co/ggml-org/Clef-Flash-GGUF/resolve/main/Clef-Flash-Q8_0.gguf`
  * **Why it wins `#3A`:** Native upstream `llama.cpp` `/v1/systemone` support (`PR #29831 / #29969`, `<arch>.decision.type = "clef"`), `71.8` Decision Index (`63.8` JevBench Capability), `~38.8 ms` GPU prefill latency, multimodal vision readiness, and zero custom fork required.
* **#3B Highest-Accuracy 12B Dedicated Rig Option (`12B`): `EldanRing/Winnow-12B`**
  * **Repo:** [`EldanRing/Winnow-12B`](https://huggingface.co/EldanRing/Winnow-12B) (`google/gemma-4-12B-it` base, **Apache-2.0** ✅)
  * **Direct `.gguf` URL (`Q8_0`, `12.67 GB` disk / `~14.5–16.0 GB` VRAM):**  
    `https://huggingface.co/EldanRing/Winnow-12B/resolve/main/gguf/Winnow-12B-Q8_0.gguf`
  * **Tradeoff:** Top-tier accuracy (`85.71%` / `198/231` JevBench public subset; **`71.2–73.23` Official JevBench Composite**) and uniquely serves **both** `/v1/systemone` and `/v1/chat/completions` from one loaded GGUF, but extended option lists (`> small` label sets, up to 255 choices) rely on `WINNOW_LABELS_LIFT=1` patches in [`EldanRing/winnow-inference`](https://github.com/EldanRing/winnow-inference).

---

## 2. Critical Engineering Split: Native `llama-server` GGUF vs. Custom Python/Pointer Runtimes

A decisive finding from inspecting `ggml-org/llama.cpp` (`server-decision.cpp`, PRs `#29818`, `#29831`, `#29844`, `#29969`, `#30361`) and the candidate repositories is that **"open-weight System One model" does NOT automatically mean "runs in `llama-server` `/v1/systemone`."**

Upstream `llama-server` strictly checks the loaded `.gguf` file for `<arch>.decision.type` (and accompanying calibration/head metadata). If you load a generic community GGUF (such as standard `convert_hf_to_gguf.py` outputs from `mradermacher` or `Hansda` without `.decision.*` keys) and call `POST /v1/systemone`, **`llama-server` immediately rejects the request with `HTTP 501 Not Implemented` (`"This model is not a decision model"`).**

Across the 2026 System One ecosystem, models fall into **three distinct runtime classes**:

```mermaid
flowchart TD
    A["2026 System One Decision Models"] --> B["Class A: Native Upstream llama-server /v1/systemone<br/>(Single .gguf with &lt;arch&gt;.decision.* metadata — ZERO Python)"]
    A --> C["Class B: Causal Option-Logprob Models Lacking Official Decision GGUF<br/>(Throws HTTP 501 on vanilla /v1/systemone without custom shim/fork)"]
    A --> D["Class C: Detached Custom Head / vLLM-Only Python Runtimes<br/>(Cannot run in stock llama.cpp GGUF)"]

    B --> B1["h2oai/h2o-lightning-4b-gguf (PR #30361, b11773+)"]
    B --> B2["ggml-org/Kev-0.8B-GGUF & Kev-4B-GGUF (PR #29818, b11361+)"]
    B --> B3["ggml-org/Laya-GGUF 421M (PR #29818, b11361+)"]
    B --> B4["ggml-org/Clef-Flash-GGUF 9B (PR #29831/#29969)"]
    B --> B5["ggml-org/lev-GGUF 4B (PR #29818)"]

    C --> C1["EldanRing/Winnow-E4B & Winnow-12B (needs winnow-inference lift for large choice sets)"]
    C --> C2["illuin/IVE-4B & Ivonnet-0.8B (Hansda GGUF lacks .decision.* keys)"]
    C --> C3["flock-io/this-that-model-1.0/1.2 (mradermacher GGUF lacks .decision.* keys)"]

    D --> D1["StrandsAgents/strands-decider v1/v2 (detached head.safetensors + prefix-bi attn)"]
    D --> D2["chinhnc/Quyet-1.2 (requires pip install quyet + quyet_config.json)"]
    D --> D3["blockbrain/Cygnet 12B (40-48GB BF16 vLLM only; no GGUF)"]
```

### Summary of Runtime Compatibility for Zivatron's Zero-Python Managed Sidecar
1. **Works Natively in Prebuilt Cross-Platform `llama-server` (`Windows` / `macOS` / `Linux`) from One `.gguf` File (Zero Python):**
   * **`h2oai/h2o-lightning-4b-gguf`** (`decision.type = "h2o-lightning"`, `llama.cpp >= b11773`)
   * **`ggml-org/Kev-0.8B-GGUF` & `ggml-org/Kev-4B-GGUF`** (and `espetro/kev-*-gguf`, `decision.type = "kev"` — `llama.cpp` executes Kev's `<decide>` → `</opt>` scaled dot-product pointer head natively in C++ since `b11361`!)
   * **`ggml-org/Laya-GGUF`** (`decision.type = "laya"`, ModernBERT-large `421M`, `llama.cpp >= b11361`)
   * **`ggml-org/Clef-Flash-GGUF` & `bartowski/Cloudflare_clef-flash-GGUF`** (`decision.type = "clef"`, `9B`)
   * **`ggml-org/lev-GGUF`** (`decision.type = "lev"`, `4B`)
   * *(Disqualified by license despite native `llama.cpp` support: `ggml-org/Bespoke-Nimble-9B-v3-GGUF` [`CC-BY-NC-4.0`], `LiquidAI/d1-3B` / `d1-2B` [`lfm1.0` custom license], `ggml-org/NVIDIA-Nemotron-3.5-Decision-8B-GGUF` [`OpenMDW-1.1` / `Nemotron` license]).*
2. **Requires Detached Python / PyTorch / ONNX / Patched Server Wrapper (Cannot Drop Straight into Vanilla `llama-server` `/v1/systemone`):**
   * **AWS `StrandsAgents/strands-decider` (`2B`, `E2B`, `E4B`)**: Attaches a separate **`head.safetensors`** (`~1M`-param pointer head in v1; 255-code linear readout projection in v2) plus **prefix-bidirectional attention** over PEFT LoRA weights (`pip install strands-decider`). Vanilla `llama.cpp` does not execute `strands-decider`'s detached head or bidirectional prefix mask.
   * **`illuin/IVE-4B` & `illuin/Ivonnet-0.8B`**: Official repos distribute Safetensors for Python/vLLM (`A`–`IV` 255-token readout); community `Hansda/IVE-4B-GGUF` is a plain `qwen35` causal GGUF without `<arch>.decision.*` headers (`HTTP 501` on `/v1/systemone`).
   * **`flock-io/this-that-model-1.0` (`1.1` / `1.2`)**: Official repos distribute Safetensors; community `mradermacher/this-that-model-1.0-GGUF` lacks `<arch>.decision.*` headers (`HTTP 501` on `/v1/systemone`).
   * **`EldanRing/Winnow-E4B` & `Winnow-12B`**: Distributed as GGUFs built for `/v1/systemone`, but large multi-option catalogs rely on `WINNOW_LABELS_LIFT=1` in EldanRing's `winnow-inference` fork of `llama.cpp`.
   * **`chinhnc/Quyet-1.2` (`Tiny`/`Small`/`Medium`/`Large`)** & **`blockbrain/Cygnet` (`12B`)**: Python (`pip install quyet`) / 40–48 GB BF16 vLLM only.

> **Actionable Codebase Note for [`sidecar-installer.ts`](../../packages/core/src/sidecars/sidecar-installer.ts#L45-L56):** `FALLBACK_LLAMA_RELEASE_URLS` currently pins `llama.cpp` build **`b5092`** when the GitHub `releases/latest` API call fails offline/rate-limited. Because `/v1/systemone` landed in **`b11361`** (PR #29818) and `h2o-lightning-4b` landed in **`b11773`** (PR #30361), that fallback constant must be bumped to **`>= b11773`** when wiring `/v1/systemone`.

---

## 3. Comprehensive Candidate Evaluation Matrix (All 10+ Families)

All architectures, licenses, file sizes, VRAM footprints, and `JevBench` / `Jev Decision Index` metrics below are verified against primary Hugging Face model cards, GitHub repositories, and Benchmark Heaven's `JevBench` releases.

| Model Family | Params & Base | Exact License | Readout Architecture | Vanilla `llama-server` `/v1/systemone`? | Disk (`GGUF`) & Runtime VRAM | `JevBench` / Decision Index Standing | Zivatron v0.1 Verdict |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`h2oai/h2o-lightning-4b`** | `4.0B` (`Qwen3.5-4B`) | **Apache-2.0** ✅ | Causal option-token logprobs + GGUF per-type temp calibration *(2-way reading in vLLM)* | **✅ Native (`b11773+`, PR #30361)** via `h2oai/h2o-lightning-4b-gguf` | `Q4_K_M`: `2.71 GB` (`~3.4 GB` VRAM)<br/>`Q8_0`: `4.48 GB` (`~5.1 GB` VRAM) | **#1 Open-Weight Composite: `72.5`** *(beats closed Jev 1.13.0 `71.5`; Calib `90.0`, Speed `92.6`)* | **🏆 #1 Default Sidecar** |
| **`jaredpalmer/kev`** (`Kev-4B` / `0.8B` / `9B`) | `0.8B`, `4B`, `9B` (`Qwen3.5`) | **Apache-2.0** ✅ | Rank-16 LoRA + `<decide>`/`</opt>` scaled-dot-product **pointer head** | **✅ Native (`b11361+`, PR #29818)** via `ggml-org/Kev-4B-GGUF` & `Kev-0.8B-GGUF` | `0.8B Q8_0`: `~0.79 GB` (`~1.2 GB`)<br/>`4B Q4_K_M`: `3.03 GB` (`~3.7 GB`) | `4B`: `~66.8` multi-cluster panel (`~38.0` held-out DI); `9B`: `~41.0` DI / `83+` transfer | **🥈 #2A Best Sub-1B (`0.8B`)** & Strong 4B Runner-Up |
| **`alibiserikbay/JevK5`** *(what `KevK5` refers to)* | `4B` / `9B` + `Lite` (DeBERTa) | **Apache-2.0** ✅ *(check sub-variants)* | Single-pass option probability runtime (`allebee/jevk5` CUDA graphs) | ⚠️ Community `alibiserikbay/JevK5-GGUF`; native runtime is Python/CUDA `jevk5` | `~2.8–6.5 GB` depending on variant | Community `JevBench` mid-tier tracker | **Skip** (use official `h2o-lightning-4b` or `ggml-org/Kev`) |
| **`convaiinnovations/laya`** | `421M` (`ModernBERT-large`) / `322M` (`mmBERT`) | **Apache-2.0** ✅ | Encoder + RLCD calibrated non-autoregressive decision heads | **✅ Native (`b11361+`, PR #29818)** via `ggml-org/Laya-GGUF` *(also ONNX `@receptron/laya`)* | `Q8_0`: **`449 MB`** (`< 0.8 GB` RAM/VRAM) | `~54.4` `JevBench`; blazing `~15–40 ms` CPU/GPU; weaker on large label catalogs | **🥈 #2B Ultra-Light CPU Micro-Option** |
| **`Cloudflare/clef-flash`** | `9.0B` (`Qwen3.5-9B`) | **Apache-2.0** ✅ | Single-pass multimodal typed decision readout | **✅ Native (`PR #29831/#29969`)** via `ggml-org/Clef-Flash-GGUF` | `Q4_K_M`: `6.49 GB` (`~7.6 GB` VRAM)<br/>`Q8_0`: `9.66 GB` (`~11.0 GB` VRAM) | **`71.8` Decision Index** · `63.8` `JevBench` Capability · `~38.8 ms` GPU median | **🥉 #3A Heavy Power-User Default (`9B`)** |
| **`EldanRing/Winnow-12B`** | `12.0B` (`Gemma-4-12B-it`) | **Apache-2.0** ✅ | Single-pass candidate-answer logit branching (+ chat/vision dual-serve) | ⚠️ GGUF native, **recommends `winnow-inference` fork** (`WINNOW_LABELS_LIFT=1` for up to 255 labels) | `Q8_0`: `12.67 GB` (`~14.5–16 GB` VRAM)<br/>`BF16`: `23.83 GB` | **`85.71%` (`198/231`) public** · **`71.2–73.23` Official Composite** (top 12B tier) | **🥉 #3B Heavy 16GB+ Dedicated Rig Option** |
| **`EldanRing/Winnow-E4B`** | `E4B` (`Gemma-4-E4B-it`, `~8B` total w/ embeddings) | **Apache-2.0** ✅ | Same as `Winnow-12B` | ⚠️ Same (`winnow-inference` fork for label lift) | `Q8_0`: **`8.01 GB`** (`~9–10.2 GB` VRAM!) — no official `Q4_K_M` | `80.52%` (`186/231`) public, **drops to `32.7–40.9` Official Composite** | **Skip** (`8 GB` Q8 file is 3× heavier & lower Composite than `h2o-lightning-4b`) |
| **`StrandsAgents/strands-decider`** (`2B` & `v2 E2B`/`E4B`) | `2B` (`Qwen3.5-2B`) / `E2B` & `E4B` (`Gemma 4`) | **Apache-2.0** ✅ | Prefix-bidirectional attn + detached **`head.safetensors`** (v1 pointer; v2 255-code linear head) | **❌ No** (requires Python `pip install strands-decider` or custom converter) | Safetensors + LoRA (`~4–10 GB` VRAM in PyTorch) | `v1 2B`: `72.3%` (`167/231`) public; `v2 E4B`: `~74` est. local composite | **Skip for v0.1 Sidecar** (requires Python runtime) |
| **`illuin/IVE-4B` & `Ivonnet-0.8B`** | `4.54B` & `0.8B` (`Qwen3.5-4B` / `0.8B`) | **Apache-2.0** ✅ | 255-code single-pass pixel+text readout | **❌ Not out-of-the-box** (`Hansda/IVE-4B-GGUF` lacks `.decision.*` keys → `HTTP 501`) | `IVE-4B Q4_K_M`: `~2.8 GB` | Strong Vision (`71.90` / `55.99`), **weak Text (`52.8–58.5` / `41.27`)** | **Skip** (vision-skewed; lacks official `/v1/systemone` GGUF) |
| **`flock-io/this-that-model-1.0`** (`1.1` / `1.2`) | `1.88B` (`Qwen3.5-2B` DeltaNet hybrid) | **MIT** ✅ | Single-pass discrete option readout (`~31 ms` GPU) | **❌ Not out-of-the-box** (`mradermacher` GGUF lacks `.decision.*` keys → `HTTP 501`) | `Q4_K_M`: `~1.25 GB` | Modest (`~28.6+` Decision Index composite) | **Skip** (much lower accuracy + lacks official `/v1/systemone` GGUF) |
| **`bespokelabs/Bespoke-Nimble-9B` & `nimble-gemma-v4.05`** | `9B` (`Qwen3.5-9B`) & `31B` (`Gemma-4-31B-it`) | Adapter: `Apache-2.0`, **`ggml-org` v3 GGUF: `CC-BY-NC-4.0` ❌** | LoRA rubric/choice readout | `v3-GGUF` works (`PR #29844`), **blocked by `CC-BY-NC-4.0`**; `v4.05` is `31B` (`20–64 GB` VRAM) | `9B Q4_K_M`: `~5.8 GB`<br/>`31B`: `20–64 GB` VRAM | Strong upper-table Decision Index (`v4.05` 31B near top) | **🚫 DISQUALIFIED (`CC-BY-NC-4.0` on 9B GGUF; 31B too large)** |
| **`chinhnc/Quyet-1.2`** (`Tiny` `0.2B` / `Small` `0.3B` / `Medium` `5B` / `Large` `31B`) | `0.2B–31B` (`mmBERT` / `Gemma-4-31B`) | **Apache-2.0** ✅ *(with NOTICE)* | Option-letter logit readout + `quyet_config.json` temp calibration | **❌ No** (requires Python `pip install quyet` / vLLM) | `0.2B`: `< 1 GB` PyTorch CPU<br/>`31B`: `~62 GB` BF16 | `31B` leads `JevBench` Capability (`81.7`); no native `llama.cpp` GGUF | **Skip for v0.1 Sidecar** (Python-only runtime) |
| **`blockbrain/Cygnet`** | `12.0B` (`Gemma-4-12B-it`) | Weights `Apache-2.0`, **Commercial installer limits (>10 staff / \$1M ARR)** ❌ | Frozen 12B single-letter vLLM logprob recipe | **❌ No GGUF / No CPU route** (`40–48 GB` VRAM BF16 vLLM required) | `40–48 GB` VRAM minimum | Top `JevBench` Composite (`~73.70`) | **🚫 DISQUALIFIED (No GGUF, 48GB VRAM, commercial wrapper tier)** |
| **`LiquidAI/d1-3B` / `d1-2B`** (`lfm2-d1`) | `2B–3.1B` (`LFM2.5-VL`) | **`LFM Open License 1.0`** ❌ *(custom revenue-capped license)* | Native `lfm2-d1` decision readout | ✅ Supported in `llama.cpp` (`lfm2-d1`) | `~1.5–2.2 GB` | Competitive 2B–3B tier | **🚫 DISQUALIFIED (Fails MIT/Apache-2.0 Purity)** |
| **`NVIDIA-Nemotron-3.5-Decision-8B`** | `8.49B` (Ministral-3 / Nemotron bidirectional) | **`OpenMDW-1.1` + `Nemotron Open Model License`** ⚠️❌ | Bidirectional 128K transformer decision readout | ✅ `ggml-org/NVIDIA-Nemotron-3.5-Decision-8B-GGUF` | `~5.5–9.0 GB` GGUF (`17 GB` BF16) | Enterprise 8B tier | **🚫 DISQUALIFIED (Fails strict MIT/Apache-2.0 Purity)** |

---

## 4. Exact `/v1/systemone` Wire Contract in `llama.cpp` & Mapping to Zivatron's `jev-router.ts`

### 4.1 Upstream `llama-server` `POST /v1/systemone` Specification
Introduced in **`ggml-org/llama.cpp` PR #29818** (`v0.6.0` / `b11361+`, `tools/server/README.md`, implemented in `server-decision.cpp`) and extended for `h2o-lightning-4b` in **PR #30361** (`b11773+`), `llama-server` exposes `POST /v1/systemone` alongside standard `/v1/models` and `/health` routes.

#### Request Schema (`POST http://127.0.0.1:11435/v1/systemone`)
* **`state`**: String or arbitrary JSON object representing the shared context evaluated once during prefill.
* **`questions`**: Dictionary mapping caller-defined question keys to typed decision specs:
  1. **`choice`** *(mutually exclusive single-select; probabilities across keys sum to `1.0`)*:
     ```json
     {
       "type": "choice",
       "instructions": "Select the best matching workspace for the user's request.",
       "criteria": {
         "ws-accounting": "Local-Only bookkeeping, tax prep, and QuickBooks exports",
         "ws-web-app": "TypeScript monorepo for customer portal"
       }
     }
     ```
     *(Note: `criteria` values may be `string` descriptions or `null` when option keys are self-describing).*
  2. **`noul`** *(independent binary predicate / boolean yes-no; returns calibrated `P(true) ∈ [0, 1]`)*:
     ```json
     {
       "type": "noul",
       "instructions": "Is procedural skill 'git-worktrees' (Isolated parallel Git branch checkouts) needed for this task?"
     }
     ```
  3. **`score`** *(ordinal scale across `2..10` ordered levels, lowest to highest)*:
     ```json
     {
       "type": "score",
       "instructions": "Rate the reasoning and multi-file execution complexity of this request.",
       "criteria": ["small", "medium", "large"]
     }
     ```

#### Exact Response Schema (`200 OK`, `output_tokens: 0`)
Verified directly against `ggml-org/llama.cpp` `tools/server/README.md`:

```json
{
  "model": "h2o-lightning-4b-Q4_K_M",
  "answers": {
    "workspaceId": {
      "type": "choice",
      "choice": "ws-web-app",
      "probabilities": {
        "ws-accounting": 0.0312,
        "ws-web-app": 0.9688
      },
      "confidence": 0.9688
    },
    "complexity": {
      "type": "choice",
      "choice": "medium",
      "probabilities": {
        "small": 0.0840,
        "medium": 0.7910,
        "large": 0.1250
      },
      "confidence": 0.7910
    },
    "skill:git-worktrees": {
      "type": "noul",
      "noul": 0.8745
    },
    "mem:accounting": {
      "type": "noul",
      "noul": 0.0412
    },
    "mcp:playwright": {
      "type": "noul",
      "noul": 0.7820
    }
  },
  "usage": {
    "input_tokens": 942,
    "output_tokens": 0
  }
}
```

---

### 4.2 Mapping All Zivatron Routing Surfaces to `/v1/systemone`

In [`packages/core/src/router/jev-router.ts`](../../packages/core/src/router/jev-router.ts), Zivatron makes three classes of routing/triage decisions. All three map cleanly onto `/v1/systemone`:

#### 1. Session-Start & Sub-Agent **Auto-Seed** (`routeSessionStart`)
* **`state` Payload (prefilled once in KV cache):**
  ```json
  {
    "prompt": "<user opening prompt or sub-agent task brief>",
    "clientContext": { "formFactor": "desktop" },
    "currentWorkspaceId": "ws-general"
  }
  ```
* **Single-Select Questions (`type: "choice"` — omitted automatically for any field pinned by `Manual-Seed`!):**
  * `"complexity"`: `type: "choice"` over `{"small": "Quick factual Q&A, simple formatting, or single-step lookup", "medium": "Multi-step coding, file editing, tool orchestration, or business analysis", "large": "Deep architecture, hard debugging, multi-file refactor, or high-stakes reasoning"}`.
    * *Calibration Bonus:* Using `answers.complexity.probabilities`, Zivatron can enforce quality-preserving confidence gating ([ADR-0003](../adr/0003-multi-hardware-node-fleet-and-routing-policy.md)): only assign `"small"` if `probabilities.small >= 0.65`, preventing silent quality downgrades on borderline tasks!
  * `"workspaceId"`: `type: "choice"` where `criteria` maps each eligible `workspace.id` → `workspace.description` (skipped if only 1 workspace exists or `manualSeed.workspaceId` is pinned).
  * `"operatingMode"`: `type: "choice"` where `criteria` maps each mode name (`"default"`, `"coding"`, `"business-ops"`, …) → 1-line mode summary.
  * `"nodeModel"`: `type: "choice"` where `criteria` maps each live loaded `"<nodeId>::<modelId>"` pair from `buildLoadedOnlyPrimaryCandidates()` → `"tier=<small|medium|large>, local=<true|false>, freeSlots=<max-active>/<max>"`, followed by Zivatron's existing deterministic `selectCandidateForComplexity()` policy enforcement.
* **Multi-Label Catalog Selection (`type: "noul"` per unpinned candidate **Skill**, **Memory Module**, and **MCP Server**):**
  * Because a session can need **zero, one, or several** Skills/Memories/MCPs simultaneously, `choice` (which forces probabilities to sum to `1.0`) is wrong for multi-select arrays. Instead, each unpinned catalog entry becomes an independent `noul` question:
    * `"skill:<name>"`: `type: "noul"`, `instructions: "Should skill '<name>' (<description> [tags]) be pre-loaded for this prompt?"`
    * `"mem:<name>"`: `type: "noul"`, `instructions: "Is memory module '<name>' (<description> [tags]) relevant to this prompt?"`
    * `"mcp:<id>"`: `type: "noul"`, `instructions: "Does this prompt require tools from MCP server '<name>' (<description>)?"`
  * **Threshold & Context-Budget Selection:** Select all items with `noul >= 0.55` (and `noul >= 0.65` for heavier external **MCP Servers**), sorted descending by `noul` probability and capped (e.g., top `5` Skills, top `5` Memories, top `3` MCPs) so initial session payloads always stay lean!
  * **Synthesizing `reason`:** Because System One models output `0` text tokens, `jev-router.ts` formats a crisp, deterministic audit string from the calibrated confidence scores (e.g., `"Auto-Seed (/v1/systemone): complexity=medium (0.79), mode=coding (0.94), node=dgx-spark (0.91), +2 skills, +1 MCP"`), eliminating wasted token generation purely for a debug string.

#### 2. Post-Turn Small-Task Escalation Watcher (`checkSmallTaskEscalation`)
* Evaluates `state: { priorTurnSummary, followUpPrompt, currentTier: "small" }` with just **two questions**:
  * `"escalate"`: `type: "noul"`, `"Has the user's follow-up pivoted into multi-step coding, complex reasoning, or tool execution that exceeds a small fast model?"` (`noul >= 0.60` triggers upgrade)
  * `"targetComplexity"`: `type: "choice"` over `{"medium": "...", "large": "..."}`
* Executes in **`~25–55 ms`** with zero generated tokens.

#### 3. Post-Turn **Evolve** Opportunity Watcher ([ADR-0004](../adr/0004-skill-style-modular-memory-and-capture.md))
* Evaluates mechanically filtered turn summary (`user steering + tool calls/errors + final outcome`) with **two calibrated `noul` questions**:
  * `"capture_memory"`: `type: "noul"` (`noul >= 0.75` lights up the Thundercloud + Z-Bolt **Evolve** badge for durable user/business facts)
  * `"polish_skill"`: `type: "noul"` (`noul >= 0.75` suggests capturing/polishing a non-obvious multi-step workflow recovery)

#### 4. Important `llama-server` Flags & Dual-Protocol Fallback
* **Recommended `llama-server` CLI Flags for `/v1/systemone` (`sidecar-supervisor.ts`):**
  ```bash
  llama-server \
    --host 127.0.0.1 \
    --port 11435 \
    -m <sidecarDir>/h2o-lightning-4b-Q4_K_M.gguf \
    --alias h2o-lightning-4b-q4_k_m \
    -c 8192 \
    -b 2048 \
    -ub 2048 \
    -np 1 \
    -fa on \
    -ngl 99
  ```
  * **Why `-np 1` (`--parallel 1`) + `-ub 2048` (`--ubatch-size 2048`) matter:** Upstream `server-decision.cpp` requires each question + its options to fit inside a single physical micro-batch (`-ub`), and multi-slot `-np >= 2` configurations in `llama.cpp` `v0.6.x` have a known prefix-collision edge case when evaluating multi-question `/v1/systemone` payloads (`"failed to get embeddings, the question and its options must fit in one batch"`). Because a single `/v1/systemone` forward pass finishes in `~35–120 ms`, `-np 1` with `-ub 2048` processes queued requests faster than parallel generative slots while guaranteeing 100% batch stability.
  * **Large Catalog Guard (`> 30` Skills/Memories):** If a workspace accumulates `50–200` catalog items, pre-filter candidates to top-`24` via Zivatron's existing SQLite FTS5 / tag matcher (or split `noul` checks into chunks of `24` questions) so every `/v1/systemone` request completes well under `150 ms`.
* **Graceful Fallback to `/v1/chat/completions`:** Keep `callRouterChatCompletion()` in `jev-router.ts` as an automatic fallback if `POST /v1/systemone` returns `HTTP 404` or `HTTP 501` — ensuring full compatibility when a user overrides `jevRouterNodeId` to point at a generative model on DGX Spark (TensorRT-LLM), LM Studio, Ollama, or a cloud API fallback.

---

## 5. License Purity & v0.2 Local SQLite Post-Training Audit

### 5.1 Strict MIT / Apache-2.0 License Verification
Zivatron Harness is open-source, targets commercial small businesses out of the box, and plans to redistribute post-trained **JEV Router** weights in v0.2 ([ADR-0002](../adr/0002-session-start-jev-router-and-cache-strategy.md), [v0.2-build.md](../v0.2-build.md)):

* **`h2oai/h2o-lightning-4b` & `h2oai/h2o-lightning-4b-gguf`:** Pure **Apache-2.0** on both base (`Qwen/Qwen3.5-4B`) and fine-tuned weights/GGUFs. Zero AUP, zero naming restrictions, zero commercial revenue caps. *(Caution: Do NOT use `h2oai/h2o-lightning-e4b`, which carries non-commercial terms).*
* **`jaredpalmer/kev` (`0.8B`, `4B`, `9B`) & `ggml-org/Kev-*-GGUF`:** Pure **Apache-2.0** on both `Qwen3.5` base and Kev code/weights.
* **`convaiinnovations/laya` & `ggml-org/Laya-GGUF`:** Pure **Apache-2.0** on `ModernBERT-large` base and Laya weights.
* **`Cloudflare/clef-flash` (`9B`) & `ggml-org/Clef-Flash-GGUF`:** Pure **Apache-2.0** on `Qwen3.5-9B` base and Cloudflare weights.
* **`EldanRing/Winnow-12B` (& `E4B`):** Pure **Apache-2.0** (Google DeepMind transitioned **Gemma 4** [`google/gemma-4-12B-it` / `E4B-it`] to **Apache-2.0**, removing the legacy Gemma 2/3 custom terms; `winnow-inference` is **MIT**).
* **License Traps Caught & Disqualified:**
  1. **`ggml-org/Bespoke-Nimble-9B-v3-GGUF`:** Explicitly tagged **`CC-BY-NC-4.0` (Non-Commercial Only)** despite `Qwen3.5-9B`'s Apache-2.0 base.
  2. **`LiquidAI/d1-3B` & `d1-2B` (`lfm2-d1`):** Governed by the custom **`LFM Open License 1.0`** (revenue-restricted commercial terms).
  3. **`NVIDIA-Nemotron-3.5-Decision-8B`:** Governed by **`OpenMDW-1.1` / `NVIDIA Nemotron Open Model License`**, not pure MIT/Apache-2.0.
  4. **`blockbrain/Cygnet`:** Tooling/installer carries employee (`10`) and ARR (`$1M`) commercial tier restrictions.

### 5.2 v0.2 Post-Training Feasibility on Zivatron's Local SQLite Routing Logs
Zivatron v0.1 already logs every **JEV Router** decision, user **Manual-Seed** override, and mid-session `load_skill` / `load_memory` / `activate_mcp` call into local SQLite (`jev_routing_logs`). Post-training a System One Decision Model in v0.2 is **faster, cleaner, and higher-signal** than SFT on generative JSON strings:

1. **Direct Supervised Signal from Real Usage (Zero Synthetic CoT Needed):**
   * Every completed session produces ground-truth typed labels:
     * `workspaceId`, `operatingMode`, and final `complexity` (incorporating whether `checkSmallTaskEscalation` or the user had to upgrade the model).
     * Ground-truth `noul` binary targets (`1` vs `0`) for every **Skill**, **Memory Module**, and **MCP Server**: `1` if the user pinned it or the primary agent actually called/used it during the session; `0` if pre-loaded by **Auto-Seed** and pruned unused at compaction!
2. **Why `h2oai/h2o-lightning-4b` Is Easiest to Fine-Tune & Re-Export to GGUF:**
   * Unlike `Kev` (which trains a custom `<decide>`/`</opt>` scaled-dot-product pointer head requiring Kev's custom PyTorch/MLX trainer and custom `.decision.*` pointer tensor packing) or `Strands Decider` (which trains a detached `head.safetensors` under prefix-bidirectional attention), **`h2o-lightning-4b` uses standard `Qwen3.5-4B` causal LM option-token logits** trained with proper scoring / cross-entropy loss via **Hugging Face TRL** (`hf jobs` / LoRA SFT), followed by fitting lightweight temperature scaling scalars on a held-out calibration split and writing them into the GGUF `.decision.calibration.*` metadata keys.
   * For ultra-light v0.2 deployments (`< 1 GB`), the same SQLite dataset can also distill soft calibrated probability targets from `h2o-lightning-4b` (teacher) into `Kev-0.8B` or `Laya-421M` (student) via KL-divergence / Brier-score loss.

---

## 6. Primary Sources & Citations

1. **Upstream `llama.cpp` Native `/v1/systemone` Decision Models Implementation & Wire Spec:**
   * `ggml-org/llama.cpp` PR #29818 (`v0.6.0` / `b11361+`, `/v1/systemone` endpoint, `<arch>.decision.*` GGUF metadata, `server-decision.cpp`) & `tools/server/README.md`: https://github.com/ggml-org/llama.cpp/pull/29818 & https://github.com/ggml-org/llama.cpp/tree/master/tools/server
   * `ggml-org/llama.cpp` PR #30361 (`b11773+`, commit `7e3eeee04`, native `h2o-lightning` `/v1/systemone` support): https://github.com/ggml-org/llama.cpp/pull/30361
   * `ggml-org/llama.cpp` PR #29831 & PR #29969 (native `Cloudflare/clef` & `clef-flash` `/v1/systemone` support) and PR #29844 (`nimble` support): https://github.com/ggml-org/llama.cpp/pull/29831 & https://github.com/ggml-org/llama.cpp/pull/29969
2. **Benchmark Heaven `JevBench` & Jev Decision Index (Independent System One Benchmarks):**
   * `JevBench` Repository (`MIT` License) & Hugging Face Dataset/Leaderboard: https://github.com/fstandhartinger/jevbench & https://huggingface.co/datasets/benchmarkheaven/jevbench
   * Benchmark Heaven Live `JevBench` Leaderboard (Composite & Capability rankings): https://benchmarkheaven.com
3. **`H2O-Lightning-4B` (#1 Recommended Default, `Apache-2.0`, `72.5` JevBench Composite):**
   * Official Weights & Model Card (`Qwen/Qwen3.5-4B` base, TRL fine-tuning, two-way vs causal reading): https://huggingface.co/h2oai/h2o-lightning-4b
   * Official `llama-server`-Ready Calibrated GGUF Repository (`h2o-lightning-4b-Q4_K_M.gguf` `2.71 GB`, `h2o-lightning-4b-Q8_0.gguf` `4.48 GB`): https://huggingface.co/h2oai/h2o-lightning-4b-gguf
4. **`Kev` (`jaredpalmer/kev`, `Apache-2.0`) & `JevK5` (`alibiserikbay/JevK5`):**
   * Official Kev GitHub & Hugging Face Collection (`0.8B`, `4B`, `9B`, `27B`, LoRA + pointer head): https://github.com/jaredpalmer/kev, https://huggingface.co/jaredpalmer/kev-0.8b, https://huggingface.co/jaredpalmer/kev-4b, https://huggingface.co/jaredpalmer/kev-9b
   * Official `ggml-org` `/v1/systemone` GGUFs: https://huggingface.co/ggml-org/Kev-4B-GGUF & https://huggingface.co/ggml-org/Kev-0.8B-GGUF (plus community `espetro/kev-4b-gguf`, `espetro/kev-0.8b-gguf`)
   * `JevK5` Models & Runtime (clarifying `KevK5` / `JevK5`): https://huggingface.co/alibiserikbay/JevK5, https://huggingface.co/alibiserikbay/JevK5-GGUF, https://github.com/allebee/jevk5
5. **`Laya` (`convaiinnovations/laya`, `Apache-2.0`, `421M` ModernBERT-large):**
   * Official Weights & ONNX/JS Ecosystem: https://huggingface.co/convaiinnovations/laya & https://github.com/receptron/laya
   * Official `ggml-org` `/v1/systemone` GGUF (`Laya-Q8_0.gguf`, `449 MB`): https://huggingface.co/ggml-org/Laya-GGUF
6. **`Cloudflare Clef-Flash` (`9B`, `Apache-2.0`):**
   * Official Weights (`Qwen/Qwen3.5-9B` post-train): https://huggingface.co/Cloudflare/clef-flash & https://huggingface.co/Cloudflare/clef
   * Official `ggml-org` & Bartowski `/v1/systemone` GGUFs: https://huggingface.co/ggml-org/Clef-Flash-GGUF & https://huggingface.co/bartowski/Cloudflare_clef-flash-GGUF
7. **`EldanRing Winnow` (`Winnow-E4B` & `Winnow-12B`, `Apache-2.0`) & Google Gemma 4 Base License:**
   * Official Winnow GGUF Repositories: https://huggingface.co/EldanRing/Winnow-E4B & https://huggingface.co/EldanRing/Winnow-12B
   * Companion `winnow-inference` Runtime (`MIT`, `WINNOW_LABELS_LIFT=1`): https://github.com/EldanRing/winnow-inference
   * Upstream Gemma 4 `Apache-2.0` Base Models: https://huggingface.co/google/gemma-4-E4B-it & https://huggingface.co/google/gemma-4-12B-it
8. **AWS / Strands Labs `Strands Decider` (`Apache-2.0`, Detached Readout Head / Python Runtime):**
   * Official GitHub & Hugging Face Checkpoints (`v1` pointer head & `v2` 255-token readout head): https://github.com/strands-labs/strands-decider, https://huggingface.co/StrandsAgents/strands-decider-2B-qwen3.5-v1-2610, https://huggingface.co/StrandsAgents/strands-decider-E2B-gemma4-v2-2611, https://huggingface.co/StrandsAgents/strands-decider-E4B-gemma4-v2-2611
9. **Illuin `IVE-4B` & `Ivonnet-0.8B` (`Apache-2.0`) and FLock.io `this-that-model-1.0` (`MIT`):**
   * Illuin Official Repos & Community GGUF: https://huggingface.co/illuin/IVE-4B, https://huggingface.co/illuin/Ivonnet-0.8B, https://huggingface.co/Hansda/IVE-4B-GGUF
   * FLock.io Official Repo (`MIT`) & Community GGUF: https://huggingface.co/flock-io/this-that-model-1.0 & https://huggingface.co/mradermacher/this-that-model-1.0-GGUF
10. **Additional Leaderboard & License-Disqualified Models Evaluated:**
    * Bespoke Labs Nimble (`bespokelabs/Bespoke-Nimble-9B`, `bespokelabs/nimble-gemma-v4.05`, and non-commercial `CC-BY-NC-4.0` `ggml-org/Bespoke-Nimble-9B-v3-GGUF`): https://huggingface.co/bespokelabs/Bespoke-Nimble-9B, https://huggingface.co/bespokelabs/nimble-gemma-v4.05, https://huggingface.co/ggml-org/Bespoke-Nimble-9B-v3-GGUF
    * Chinh Nguyen `Quyet` (`chinhnc/Quyet-1.2-Large` `31B` & `Quyet-1.2-Small`/`Tiny`, `Apache-2.0` w/ NOTICE, Python `quyet` runtime): https://huggingface.co/chinhnc/Quyet-1.2-Large & https://huggingface.co/chinhnc/Quyet-1.2-Small
    * Liquid AI `d1-3B` / `d1-2B` (`LFM Open License 1.0`): https://huggingface.co/LiquidAI
    * `ggml-org/lev-GGUF` (`Apache-2.0`, `4B`) & `ggml-org/NVIDIA-Nemotron-3.5-Decision-8B-GGUF` (`OpenMDW-1.1`): https://huggingface.co/ggml-org/lev-GGUF & https://huggingface.co/ggml-org/NVIDIA-Nemotron-3.5-Decision-8B-GGUF
