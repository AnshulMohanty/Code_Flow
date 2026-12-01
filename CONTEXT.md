# CodeFlow — context for a new session

Read this, then `WORKPENDING.md` (what is left), then `DESIGN.md` §7 (roadmap and status). Facts here
are stable; anything that changes week to week belongs in `WORKPENDING.md`.

## What it is

CodeFlow maps how a repository fits together (a resolved import and call graph, scored against each
language's own toolchain), checks code references in PRs and AI answers, and answers questions cited
to real files and lines. The owner's aims: a resume project that shows **measured correctness**, a
**deployed demo** a recruiter can open, and **two modes** — "Map only" (free, no AI) and "Map + AI".

## Where things are

| Path | What |
|---|---|
| `apps/api` | Express API. Also runs the worker in-process on the hosted demo (`RUN_WORKER_IN_PROCESS=true`). |
| `apps/worker` | BullMQ consumer: clone → pipeline → save. `processors/pipelineJobProcessor.ts` is the job. |
| `apps/web` | The website (Vite + React): landing page (`src/site/`, its only call to action is "Open workbench") + the dark workbench (`src/workbench/`: System, Explore, Impact). `src/lib/useAnalysis.ts` drives a run. |
| `apps/mcp`, `apps/local-cli` | MCP server; the offline CLI (`codeflow-local`, not on npm yet). |
| `packages/analyzers` | The 8-stage pipeline (`src/pipeline/orchestrator.ts`, `src/stages/*`), providers, embedding. |
| `packages/*` | parsers (tree-sitter), graph, retrieval (pgvector/text stores), agents, config, shared-types, eval, … |
| `scripts/prewarm-demos.mjs` | Re-analyses the four demos against a deployed API (spends a few tenths of a cent). |
| `scripts/graph-accuracy.mjs`, `scripts/accuracy/*` | Accuracy checks vs each toolchain (`DESIGN.md` §3.3). |
| `scripts/web-perf.mjs`, `docs/perf/` | Website performance, measured in Chrome over DevTools (phone/laptop profiles); method, caveats and tables in `docs/perf/README.md`. |
| `render.free.yaml` | Mirrors the live Render setup (the services were created in the dashboard, so editing this file does **not** change them). |
| `DESIGN.md` | §1 architecture, §3.3 accuracy checks, §3.5 deploy runbook, §3.6 env vars, §7 roadmap/status. |

The site's look comes from the owner's design reference (a local file, not in the repo): use its look,
**never its sample numbers**.

## Live deployment (since 2026-11-26)

| Piece | Where |
|---|---|
| API + worker | Render web service, Docker, free plan (sleeps after 15 min idle; 0.1 CPU, 512 MB): https://code-flow-8r09.onrender.com |
| Website | Render static site: https://code-flow-1.onrender.com (`VITE_API_BASE_URL` is baked in at build time) |
| Deploys | Render deploys **`main`** automatically. Work happens on `feat/languages`; the owner merges. |
| Data | MongoDB Atlas M0 (results), Upstash Redis `codeflow` (queue, limits), Neon "CodeFlow" Postgres + pgvector (Q&A index, Singapore) |

Healthy = `GET /health` → 200 and `GET /api/meta` → `ai.enabled: true`. The env var **names** are in
`render.free.yaml`; their non-secret values (caps, budgets) are there too. No secrets, connection
strings or DB usernames go in this repo or in chat.

## AI and cost

- OpenAI only: `gpt-4.1-mini` (guide and answers) and `text-embedding-3-small` (Q&A index).
- **Map only is the default** (2026-12-02, the owner's call): AI is an opt-in on top, offered after a map.
- Budget: a few dollars of prepaid credit with auto-recharge **off** — that is the hard cap. Guards:
  `DAILY_LLM_BUDGET` 400,000 and `DAILY_EMBEDDING_BUDGET` 3,000,000 tokens/day (all visitors),
  `DAILY_AI_ANALYSES_PER_IP` 5, `DAILY_QUESTIONS_PER_IP` 25, `MAX_INDEX_CHUNKS` 4000.
- Measured live 2026-11-26: the-super-tiny-compiler $0.0016, express $0.0050, requests $0.0035 (guide
  only), Code_Flow $0.0151. A repeated question is answered from the cache in 1 s.

## How to work

Gate before every commit (all must pass):

```bash
npx -y pnpm@9.15.4 -r typecheck
npx -y pnpm@9.15.4 -r lint
npx -y pnpm@9.15.4 test                                   # serial
npx -y pnpm@9.15.4 -r --workspace-concurrency=1 build
node apps/local-cli/dist/index.js analyze . --no-index --out /tmp/self.json \
  && node scripts/graph-accuracy.mjs . /tmp/self.json      # self-accuracy: 100% / 100%
```

Live checks and demo upkeep:

```bash
curl -s https://code-flow-8r09.onrender.com/health
curl -s https://code-flow-8r09.onrender.com/api/meta
node scripts/prewarm-demos.mjs https://code-flow-8r09.onrender.com --only psf/requests   # spends money
```

Run the website locally against the live API (no CORS change needed):

```bash
cd apps/web && CODEFLOW_PROXY_TARGET=https://code-flow-8r09.onrender.com \
  VITE_API_BASE_URL=http://localhost:5173 npx vite --port 5173
```

Rules (from `CLAUDE.md`, plus): any change to deterministic output bumps `ANALYZER_VERSION`; never add
AI attribution to commits/PRs; never state an unmeasured number and say where each came from; no
secrets in chat or commits; commit or push only when asked; explain things to the owner simply.

## Gotchas (learned the hard way)

- zsh does not word-split `$VAR` in `set -- $VAR`; run such loops under `bash -c`. macOS bash 3.2 has no `declare -A`, and macOS has no `timeout`.
- Render's static builder has a read-only `/usr/bin`, so it uses `npm i -g pnpm` (not corepack).
- `CORS_ORIGINS` needs the exact origin with no trailing slash.
- Upstash needs `?family=0` and eviction off. Neon wakes on the first query. Atlas Network Access must allow `0.0.0.0/0`.
- 512 MB means `MAX_REPO_FILES=3000` and `MAX_INDEX_CHUNKS=4000`.
- `POST /api/analyze` with `withAi:false` **and a `commitSha`** returns a stored result for free (the debugging trick). Without the SHA, older API builds queue and clone first.
- The per-IP daily caps apply to our own testing too (5 AI analyses/day).
- Headless Chrome will not render narrower than ~500 px and fast-forwards timers with `--virtual-time-budget`; for real checks drive it over the DevTools protocol on a real clock.
- Postgres `text` rejects NUL bytes: binary files must never reach the Q&A index (fixed 2026-12-01).
- The live API's latency varies a lot (the same cached demo: 0.94–5.75 s on 2026-12-01), so compare frontend versions with `dataToMapMs`, not `tapToMapMs`. The local `vite preview` is HTTP/1.1 with the API proxied onto the same origin: wait for network idle before timing a tap.
- The workbench opens a CLI `result.json` locally ("open result.json"); that is how to look at a repository above the hosted 3,000-file cap (Kubernetes: 26,727 modules).
