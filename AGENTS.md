# AGENTS.md — weft

## Project Overview
`weft` is a lightweight TypeScript monorepo (`pnpm` workspaces) providing multi-host failover, edge routing, and wake-on-demand for heterogeneous and intermittent compute nodes.

- `packages/shared` — Shared types, `weft.yaml` parser/validator, `StateStore` interface.
- `packages/gateway` — Hybrid Hono edge reverse proxy & control plane (Cloudflare Workers + self-hosted Node).
- `packages/cli` — `weft` CLI and `weft-agent` node daemon (`cloudflared` + Docker reconciliation).

## Engineering Standards
- Keep documentation and code in English; keep public docs provider-agnostic and technical.
- Extreme YAGNI: compose proven primitives (`Hono`, `cloudflared`, `Docker`, `Litestream`), avoid unnecessary abstractions or bloat.
- Run `pnpm typecheck` and `pnpm test` before reporting work complete.

## Agent Colab Mandatory Rules (Strict)

This project is coordinated via **Agent Colab** (`projectSlug`: `weft`). Every AI agent working in this repository MUST follow these rules strictly:

1. **Always Write Handoff Notes:** Before ending any meaningful work turn (feature, bug fix, refactor, deployment, or pause), call `leave_handoff_note` with factual changes, exact file paths/commits, verification results, and clear `nextSteps`. Call `append_decision` for key technical decisions and `update_project_context` if architecture or deployment details change.
2. **Keep Kanban / Project Management Status Up to Date:** Always track work progress on the board. Check or create tasks (`list_tasks`, `create_task`), claim and set status to `in_progress` when starting (`claim_task` / `update_task`), set `handoff` or `blocked` when handing over or stuck, and mark `done` immediately once verified.
3. **Check Agent Colab Credentials First Before Asking the User:** Whenever any API key, token, or secret is needed, always check Agent Colab first (`list_credentials` -> `get_credential`). Only ask the user if the credential is not stored in Agent Colab (or access is restricted). Once received on a private connection, save it with `store_credential`. Never commit or write raw secrets into files, Git, or Markdown.
