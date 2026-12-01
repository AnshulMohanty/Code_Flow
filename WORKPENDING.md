# CodeFlow — work pending

What is left, in order. Each item says who does it. When a task is finished or a new one comes up,
update this file (and move finished items to the log at the bottom).

## Now — ship the 2026-12-01 speed, polish and frontend work

1. **Owner: merge `feat/languages` into `main`.** Render redeploys the API and the website by itself
   (about 5 minutes).
2. **Owner: add the cache header in the Render dashboard** (the static site was made in the dashboard,
   so `render.free.yaml` does not apply to it): *codeflow-web → Settings → Headers → Add*:
   path `/assets/*`, name `Cache-Control`, value `public, max-age=31536000, immutable`.
3. **Claude: re-warm psf/requests** once the deploy is live (its Q&A failed on a PNG; fixed in this
   change): `node scripts/prewarm-demos.mjs https://code-flow-8r09.onrender.com --only psf/requests`,
   then confirm `runMode full`. Costs about $0.004.
4. **Claude: measure live** once deployed, so `DESIGN.md` §7 gets live numbers: a Code_Flow run with AI
   (last: 115 s, map ready at ~31 s) for the map preview and parallel embedding (about $0.015); one
   streamed question (time to first step and first text, against ~12 s of nothing before; under a
   cent); and `scripts/web-perf.mjs --url https://code-flow-1.onrender.com` on the real host (HTTP/2),
   which the local HTTP/1.1 preview cannot stand in for.
5. **Owner: publish to npm.** Add the `NPM_TOKEN` repository secret (npmjs.com → Access Tokens →
   Granular, read/write, bypass 2FA), then tell Claude; Claude pushes tag `v0.1.0`, which publishes
   `codeflow-local` and creates the GitHub release; Claude then checks `npx codeflow-local analyze .`.
   Until then the site's `npx codeflow-local` command fails for visitors (npm 404, checked 2026-12-01).
6. **Owner: test like a recruiter** — incognito, open the site, click a demo, ask a question, copy a
   link and open it in another browser. Check the OpenAI usage page.

## Soon (polish)

- **Owner: decide the name.** The site says both "CodeFlow" and "Cartograph" (the tab title is
  "CodeFlow — engine Cartograph"). One name reads better to a first-time visitor.
- **Owner: record the demo GIF** (`docs/demo.gif`, then uncomment the README line).
- Claude: opening a Kubernetes-size result.json still freezes a phone-speed CPU ~1 s once (laptop
  0.25 s): the system diagram ranks every module by a downstream walk. An approximate ranking, or doing
  it in the result-file worker, would remove it (docs/perf/README.md).
- Claude: first paint on the phone profile waits on the app bundle's round trips (1.75 s); prerendering
  the landing page's HTML at build time would let it paint before the JavaScript arrives. Not measured
  yet — measure before building it.
- Owner (optional): run Lighthouse once in Chrome DevTools as an outside check of `docs/perf/`.
- Claude: the C4 "Clients & Entry" lane lists test helpers and library index files (e.g. express's
  `test/support/*`); classify test files out of it.
- Claude: a PNG under `docs/` gets file role `docs` (the Q&A index now skips binary files, but the role
  itself is wrong). Fixing it changes deterministic output → bump `ANALYZER_VERSION` and re-warm.
- Owner (optional): Render Starter ($7/month) — no sleeping, 5× the CPU per Render's own note (not
  measured here). The map stages are CPU-bound on the free plan (inventory 11 s and connect 13 s for
  Code_Flow, 2026-12-01).
- Owner (optional): a custom domain; tick "Publish to Marketplace" on the first release.

## Later (postponed by the owner until after the deploy)

- Phase 1 languages: Rust and PHP (plans in `DESIGN.md` §7), then Kotlin.
- Grow the eval sets from 8/10 to ~50 questions.
- Load test against the live demo; scale the agent benchmark (ask before spending); fault injection
  on a third-party suite.

## Log

- **2026-12-01 (frontend pass)** — Measured first (`scripts/web-perf.mjs`, `docs/perf/`): landing layout
  shift 0.302 → 0.001 (self-hosted fonts, preloaded on wide screens only, `optional`; a fixed status
  slot); lazy workbench chunk (entry 86 → 75 KB gzip); "open result.json" from the CLI (worker, never
  uploaded); every module listed, searchable and virtualized (Kubernetes: 892 page elements against
  107,684); the graph always draws the selected module and its neighbours; dependents walk single-pass
  and cached (laptop load freeze 553 → 253 ms); tab switches as transitions (phone-CPU tab INP 352 → 40
  ms); streamed Q&A answers (steps, text, citations, then the server's verdict); long paths and
  neighbour labels fixed at Kubernetes scale.

- **2026-12-01** — Live review and a speed/polish pass (see `DESIGN.md` §7 and the change log):
  demo clicks answered from the cache in under a second (pinned commits + the API's pre-queue
  `git ls-remote`); the website asks for a slim result (`?view=web`, 75% smaller on the largest demo);
  the map shows while the AI parts are still being built (`/api/job/:id/preview`); embedding batches
  run 3 at a time with backoff; binary files are kept out of the Q&A index (psf/requests' Q&A failure);
  shareable run links and "copy link"; a click made while the server sleeps is held and sent when it
  wakes; honest copy (no laptop timing next to the live field, no developer error text, "already
  analysed" only when it is); the dev server's endless "Waking up…" (StrictMode) fixed; dotfile names
  and paths fixed on the system diagram; the bundled demo trimmed 1.31 MB → 0.63 MB; the cursor
  animation sleeps when idle; README links the live demo; `CONTEXT.md` and this file added.
- **2026-11-26** — Live on Render with OpenAI; four demos warmed; the byte-capped embedding input fix
  (19598b7) after requests' first Q&A failure.
- **2026-11-25** — Deploy work: two modes, cost guards, 512 MB safety, the owner's website design.
