# Contributing to Zivatron Harness

Thank you for your interest in contributing to **Zivatron Harness**!

## Prerequisites

- **Node.js `22.5.0+`** (required for built-in `node:sqlite`)
- **npm** (ships with Node.js)
- **Git**

## Local Development Setup

```bash
git clone https://github.com/Zivatron/Zivatron-Harness.git
cd Zivatron-Harness
npm install
```

### Common Commands

| Command | Description |
| :--- | :--- |
| `npm run build` | Build `@zivatron/core`, `@zivatron/server`, and `@zivatron/web` |
| `npm run typecheck` | Run TypeScript type checks across all workspaces |
| `npm test` | Run the full Vitest automated test suite |
| `npm run preview` | Build all packages and start the Agent Host on `http://127.0.0.1:4310` |
| `npm run dev:server` | Run the Agent Host directly with `tsx` |
| `npm run dev:web` | Run the Vite dev server for `packages/web` |
| `npm run preflight` | Run the Rig Preflight Diagnostic against configured Hardware Nodes |

> [!TIP]
> To test against a clean isolated data directory without touching your personal `~/.harness` folder, set `ZIVATRON_HOME` to a temporary path before starting the server.

## Monorepo Architecture

- `packages/core` — Transport-agnostic engine (session store, Decision Router, prompt hierarchy, compaction, sub-agents, tools, MCP, crons, sidecars). Must stay free of HTTP/WebSocket transport coupling.
- `packages/server` — Token-authenticated ACP WebSocket/HTTP Remote Agent Host wrapping `@zivatron/core`.
- `packages/web` — React + Vite 3-Zone Workbench communicating exclusively with `packages/server` over ACP.

Read [GLOSSARY.md](./GLOSSARY.md) and the relevant [ADRs](./docs/adr/) before introducing new domain terms or changing architectural boundaries.

## Testing & Quality Standards

- **Behavior-first tests:** Write automated tests through public seams (the ACP WebSocket/HTTP server interface or rendered React UI components) rather than testing private internals.
- **No regressions:** Ensure `npm run typecheck`, `npm run build`, and `npm test` all pass before opening a pull request.
- **License & credential hygiene:** Never commit API keys, OAuth client IDs, `.env` files, personal `~/.harness` data, or model weights. If you adapt any third-party open-source code, document its license and attribution in [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md) (including modification notices for Apache-2.0).

## Submitting Changes

1. Fork the repository and create a focused feature or bugfix branch.
2. Include tests demonstrating the new behavior or bug fix.
3. Open a Pull Request describing the user-facing behavior change and verification results.
