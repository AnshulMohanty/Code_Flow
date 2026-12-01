# Website performance — measured

Every number here comes from `scripts/web-perf.mjs` (Chrome driven over the DevTools protocol, real
clock, median of the runs stated) against a local **production build** of `apps/web` served by
`vite preview`, with `/api` proxied to the live API. Raw runs are in the JSON files beside this one.

Profiles: **phone** = 412×823, CPU slowed 4×, 562.5 ms RTT / 1.47 Mbps (Lighthouse's mobile
throttling values); **laptop** = 1440×900, no CPU slowdown, 40 ms RTT / 10 Mbps. INP is the slowest
interaction measured by the Event Timing API, which only reports interactions of 16 ms or more ("<16").

Caveats, measured rather than assumed:
- The local preview speaks HTTP/1.1 (six connections per origin) and the proxy puts the API on the
  same origin as the site, so a tap made while fonts or the snapshot are still downloading queues
  behind them. Production is HTTP/2 on a separate API origin. The demo scenario therefore waits for
  the network to go idle before tapping.
- The live API is a free 0.1-CPU instance: the same cached demo took 0.94 s to 5.75 s across runs on
  2026-12-01. `tapToMapMs` includes it; `dataToMapMs` (result downloaded → map in the DOM) is the
  frontend's own share and the number to compare between frontend versions.

## Landing page (`2026-12-01-before-mobile.json`, `-phase1-mobile`, `-phase2-*`, `-after-*`)

| | before (07519ce) | after |
|---|---|---|
| phone first/largest paint | 1.80 s | 1.75 s |
| phone layout shift (CLS) | **0.302** ("poor") | **0.001** |
| laptop first paint · CLS | — | 0.29 s · 0.005 (design fonts ready at 0.21 s) |
| entry JS (gzip, from the build) | 86.05 KB | 74.90 KB (the workbench is its own 15 KB chunk) |
| fonts | 147 KB (Google Fonts) | 111 KB (self-hosted, Latin, preloaded on wide screens only) |
| main-thread blocking (TBT) | 2 ms | 2 ms |

The shift came from two lines under the repo field: the "waking the server" note disappearing, and
the status line re-wrapping when the web fonts arrived (1–2 s after first paint, because they were
only discovered after the app rendered). Preloading all four fonts on the phone fixed the shift but
delayed first paint to 2.36 s, so fonts preload only at ≥ 900 px; `font-display: optional` means a
late font is never swapped in.

## Demo click (`2026-12-01-demo-{before,after}-{mobile,laptop}.json`, 5 runs)

| | phone before | phone after | laptop before | laptop after |
|---|---|---|---|---|
| result downloaded → map (`dataToMapMs`) | 35 ms | 35 ms | 12 ms | 10 ms |
| INP tap / tab / filter / select | 24 / 64 / 32 / 32 | 32 / 32 / 24 / 32 | 16 / 24 / 20 / 16 | 16 / 16 / 16 / <16 |

## A 26,727-module repository (`2026-12-01-phase3-k8s-*.json`, `-k8s-no-virtualization-*`)

Kubernetes at c92a66d, analysed offline by the CLI (30 s, 125 MB `result.json`) and opened with the
workbench's "open result.json" (read in a worker, never uploaded). "All rows" is the same build with
the module list's windowing switched off, measured as a counterfactual.

| | laptop, virtualized | laptop, all rows | phone CPU, virtualized | phone CPU, all rows |
|---|---|---|---|---|
| page elements | 892 | 107,684 | 892 | 107,684 |
| JS heap | 103 MB | 250 MB | 107 MB | 311 MB |
| Explore tab appears | 0.26 s | 0.72 s | 0.40 s | 2.51 s |
| INP filter / select | 32 / 16 | 80 / 104 | 72 / 64 | 472 / 640 |
| INP typing in the module search | <16 | 1,672 | 16 | 1,488 |
| longest freeze while scrolling | 0 | 71 ms | 0 | 1,530 ms |
| file → map · longest freeze while loading | 0.70 s · 253 ms | 0.62 s · 252 ms | 2.82 s · 1,075 ms | 2.72 s · 1,066 ms |

Profiling the first working version of the feature showed ~420 ms of a ~500 ms laptop freeze in
`hopTieredDependents` (four passes over every dependent, re-sorted, for every candidate box) — a
single-pass walk, a count-only walk and per-graph caches took the freeze to 253 ms (phone CPU 2,319 →
1,075 ms), and tab switches as transitions took tab INP from 104 → 16 ms (phone CPU 352 → 40 ms).
What remains on load is the system diagram ranking every module by its downstream count (a walk per
module); a phone-speed CPU still freezes ~1 s once when opening Kubernetes.

## After the 2026-12-02 redesign (`2026-12-02-redesign-{mobile,laptop}.json`)

The landing page rebuilt (one call to action, the map beside the headline, a scroll-driven pipeline,
a live reference checker, a numbers section) and the workbench rebuilt (header, run-in-progress
screen, System map with sticky selection and a module card, Explore and Impact). Same harness and
profiles, median of 3.

| | before (2026-12-01) | after |
|---|---|---|
| landing: phone first paint · CLS | 1.75 s · 0.001 | 1.76 s · 0 |
| landing: laptop first paint · CLS | 0.29 s · 0.005 | 0.30 s · 0 |
| landing: page elements | 1,044 | 425 |
| demo: result downloaded → map (phone / laptop) | 35 / 10 ms | 35 / 10 ms |
| Kubernetes, phone CPU: file → map · longest freeze | 2.82 s · 1,075 ms | 2.16 s · 401 ms |
| Kubernetes, laptop: file → map · longest freeze | 0.70 s · 253 ms | 0.60 s · 102 ms |
| slowest interaction measured (any scenario) | 72 ms | 88 ms (Kubernetes, select a module, phone CPU) |

The load freeze fell because the System map now reads each module's downstream count from the
analyser's stored metrics instead of walking the graph per module (checked equal on express 216/216,
CodeFlow 483/483 and 3,000 sampled Kubernetes modules). Bundles: entry 73.75 KB gzip, workbench chunk
31.63 KB gzip (was 15 KB; the new System, Explore and Impact views), CSS 14.89 + 5.73 KB gzip.

