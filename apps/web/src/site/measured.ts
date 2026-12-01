/**
 * EVERY NUMBER THE LANDING PAGE STATES THAT IS NOT READ FROM THE SNAPSHOT — copied from the
 * repository's own measurements, each with where it came from. Nothing here is rounded up, merged
 * across sources or estimated; a figure that is not in README.md or docs/perf/README.md does not
 * belong in this file.
 */

export interface RepoScore {
  repo: string;
  /** In-repo imports (or includes / type references) the toolchain resolved. */
  imports: number;
  precision: number;
  recall: number;
}

export interface LanguageScore {
  id: string;
  name: string;
  /** The toolchain CodeFlow's edges are compared with. */
  versus: string;
  repos: RepoScore[];
}

/** README.md → "Measured, not asserted: the import graph vs each language's own toolchain". */
export const SCORES_SOURCE = "README.md · measured 2026-11-16 (CodeFlow itself re-measured 2026-11-25)";

export const LANGUAGE_SCORES: LanguageScore[] = [
  {
    id: "go",
    name: "Go",
    versus: "go list",
    repos: [
      { repo: "kubernetes/kubernetes", imports: 59_823, precision: 100, recall: 100 },
      { repo: "gohugoio/hugo", imports: 2_222, precision: 100, recall: 100 },
      { repo: "etcd-io/etcd", imports: 2_124, precision: 100, recall: 100 },
      { repo: "etcd-io/etcd v3.3.27", imports: 1_262, precision: 100, recall: 100 },
      { repo: "spf13/cobra", imports: 7, precision: 100, recall: 100 },
    ],
  },
  {
    id: "ts",
    name: "TS · JS",
    versus: "tsc",
    repos: [
      { repo: "trpc/trpc", imports: 2_753, precision: 100, recall: 99.93 },
      { repo: "CodeFlow itself", imports: 964, precision: 100, recall: 100 },
      { repo: "colinhacks/zod", imports: 823, precision: 100, recall: 99.76 },
      { repo: "shadcn-ui/taxonomy", imports: 260, precision: 100, recall: 100 },
      { repo: "expressjs/express", imports: 154, precision: 100, recall: 100 },
    ],
  },
  {
    id: "csharp",
    name: "C#",
    versus: "Roslyn",
    repos: [
      { repo: "App-vNext/Polly", imports: 6_849, precision: 99.91, recall: 100 },
      { repo: "JamesNK/Newtonsoft.Json", imports: 5_564, precision: 99.13, recall: 100 },
      { repo: "nunit/nunitv2", imports: 4_435, precision: 99.93, recall: 100 },
      { repo: "serilog/serilog", imports: 955, precision: 99.9, recall: 100 },
      { repo: "jbogard/MediatR", imports: 531, precision: 100, recall: 100 },
    ],
  },
  {
    id: "java",
    name: "Java",
    versus: "javac",
    repos: [
      { repo: "apache/ant", imports: 5_725, precision: 99.88, recall: 99.95 },
      { repo: "junit-team/junit4", imports: 2_474, precision: 100, recall: 99.88 },
      { repo: "apache/commons-lang", imports: 1_783, precision: 100, recall: 100 },
      { repo: "jhy/jsoup", imports: 1_425, precision: 100, recall: 100 },
      { repo: "google/gson", imports: 1_326, precision: 100, recall: 100 },
    ],
  },
  {
    id: "python",
    name: "Python",
    versus: "importlib",
    repos: [
      { repo: "django/django", imports: 9_192, precision: 99.97, recall: 100 },
      { repo: "pallets/flask", imports: 190, precision: 98.45, recall: 100 },
      { repo: "pallets/click", imports: 171, precision: 100, recall: 100 },
      { repo: "encode/httpx", imports: 122, precision: 100, recall: 100 },
      { repo: "psf/requests", imports: 108, precision: 100, recall: 100 },
    ],
  },
  {
    id: "c",
    name: "C · C++",
    versus: "clang 21",
    repos: [
      { repo: "libuv/libuv", imports: 510, precision: 100, recall: 100 },
      { repo: "google/leveldb", imports: 310, precision: 100, recall: 100 },
      { repo: "fmtlib/fmt", imports: 125, precision: 100, recall: 100 },
      { repo: "madler/zlib", imports: 39, precision: 100, recall: 100 },
    ],
  },
];

export function languageTotals(language: LanguageScore): { imports: number; minPrecision: number; minRecall: number } {
  return {
    imports: language.repos.reduce((sum, repo) => sum + repo.imports, 0),
    minPrecision: Math.min(...language.repos.map((repo) => repo.precision)),
    minRecall: Math.min(...language.repos.map((repo) => repo.recall)),
  };
}

export const REPOSITORIES_SCORED = LANGUAGE_SCORES.reduce((sum, language) => sum + language.repos.length, 0);
export const IMPORTS_SCORED = LANGUAGE_SCORES.reduce((sum, language) => sum + languageTotals(language).imports, 0);

/** README.md → "Run only the tests a change can affect", fault injection, measured 2026-11-16. */
export const TEST_SELECTION = {
  source: "README.md · fault injection, measured 2026-11-16",
  suites: [
    { suite: "packages/analyzers", faults: 20, failing: 91, missed: 0, skipped: 80 },
    { suite: "packages/parsers", faults: 12, failing: 102, missed: 0, skipped: 39 },
  ],
};

/** README.md → "Claude Code alone vs Claude Code + CodeFlow", impact questions, measured 2026-11-16. */
export const AGENT_BENCHMARK = {
  source: "README.md · 76 runs, measured 2026-11-16",
  /** As README.md states it ("half the turns at 40–46% lower cost"). */
  costDrop: "40–46",
  rows: [
    { repo: "jsoup (Java)", aloneTurns: 6, withTurns: 3, aloneCost: 0.227, withCost: 0.139, aloneSeconds: 19, withSeconds: 12 },
    { repo: "libuv (C)", aloneTurns: 6, withTurns: 3, aloneCost: 0.4, withCost: 0.217, aloneSeconds: 22, withSeconds: 18 },
  ],
};

/** README.md → "Speed", Kubernetes (26,558 files) on an Apple M5 laptop. */
export const KUBERNETES_SPEED = {
  source: "README.md · Kubernetes, 26,558 files, Apple M5 laptop",
  runs: [
    { label: "full, no cache", seconds: 20.7 },
    { label: "first run, filling cache", seconds: 25.6 },
    { label: "re-run, nothing changed", seconds: 7.7 },
    { label: "re-run, one file edited", seconds: 7.8 },
  ],
};

/** README.md → "Under load", 26 repositories at once, measured 2026-11-16. */
export const LOAD_TEST = {
  source: "README.md · load test, measured 2026-11-16",
  repositories: 26,
  requests: 8_487 + 4_529 + 2_533,
  errors: 0,
  workers: [
    { workers: 1, jobsPerMinute: 26.7 },
    { workers: 2, jobsPerMinute: 52.5 },
    { workers: 4, jobsPerMinute: 91.1 },
  ],
};

/** docs/perf/README.md, measured 2026-12-01. */
export const WEBSITE = {
  source: "docs/perf/README.md · measured 2026-12-01",
  clsBefore: 0.302,
  clsAfter: 0.001,
  modules: 26_727,
  elementsVirtualized: 892,
  elementsAll: 107_684,
};
