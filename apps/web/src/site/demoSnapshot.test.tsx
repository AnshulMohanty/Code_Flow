import "@testing-library/jest-dom/vitest";
import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseDemoSnapshot, snapshotLabel, type DemoSnapshot } from "../lib/demoSnapshot";
import { DEMO_REPOS, demoFullName, isDemoRepo } from "../lib/demoRepos";
import { mockAnalysisResult } from "../test/fixture";

/**
 * THE SNAPSHOT IS REAL DATA SHOWN AS WHAT IT IS — the line this feature lives or dies on.
 *
 * The deleted "Use Mock Data Instead" button put invented module names and metrics into every view,
 * indistinguishable from a live run. A pre-computed snapshot is only different if two things hold,
 * and both are asserted here: it cannot be loaded unless it carries a pinned commit and a real
 * graph, and it cannot be RENDERED without its provenance beside it.
 *
 * The App-level tests mock the loader to null so the "nothing measured yet" invariant stays pinned
 * independently — see App.test.tsx. This file is the other half: what happens when there IS one.
 */

/** A snapshot whose `result` is the shared fixture — the point being the WRAPPER, not the analysis. */
function snapshot(overrides: Partial<DemoSnapshot["provenance"]> = {}): DemoSnapshot {
  return {
    provenance: {
      repoFullName: "acme/demo-repo",
      commitSha: "a".repeat(40),
      generatedAt: "2026-09-15T10:00:00.000Z",
      analyzerVersion: "1.1.0",
      producedBy: "codeflow-local (offline, deterministic, no provider key)",
      limitations: ["No AI summary: produced offline with no key."],
      ...overrides,
    },
    result: mockAnalysisResult("acme/demo-repo"),
  };
}

describe("parseDemoSnapshot — a snapshot that cannot be trusted is not loaded", () => {
  it("accepts a well-formed one", () => {
    expect(parseDemoSnapshot(snapshot())).not.toBeNull();
  });

  it("REFUSES one with no pinned commit — its citations could not resolve", () => {
    // A citation that does not resolve is worse than no citation: it looks verifiable.
    const bad = snapshot();
    (bad.provenance as { commitSha: string }).commitSha = "";
    expect(parseDemoSnapshot(bad)).toBeNull();
  });

  it("REFUSES one with no graph — a demo that draws nothing demonstrates nothing", () => {
    const bad = snapshot();
    (bad.result as { graph?: unknown }).graph = { nodes: [], edges: [] };
    expect(parseDemoSnapshot(bad)).toBeNull();
  });

  it("REFUSES one with no provenance at all, rather than rendering it unlabelled", () => {
    expect(parseDemoSnapshot({ result: mockAnalysisResult("x/y") })).toBeNull();
    expect(parseDemoSnapshot(null)).toBeNull();
    expect(parseDemoSnapshot("not an object")).toBeNull();
  });

  it("REFUSES one whose limitations are missing — the field is how a local run states what it lacks", () => {
    const bad = snapshot();
    delete (bad.provenance as Partial<DemoSnapshot["provenance"]>).limitations;
    expect(parseDemoSnapshot(bad)).toBeNull();
  });
});

describe("snapshotLabel names the repository, the commit and the date", () => {
  it("says PRE-COMPUTED and NOT A LIVE RUN in the label itself", () => {
    const label = snapshotLabel(snapshot().provenance);
    expect(label).toMatch(/Pre-computed/i);
    expect(label).toMatch(/not a live run/i);
    expect(label).toContain("acme/demo-repo");
    expect(label).toContain("2026-09-15");
    expect(label).toContain("aaaaaaa");
  });
});

describe("the curated demo allowlist", () => {
  it("covers the three parser families the engine treats differently, plus CodeFlow itself", () => {
    const languages = new Set(DEMO_REPOS.map((demo) => demo.language));
    expect(languages).toContain("JavaScript");
    expect(languages).toContain("Python");
    expect(languages).toContain("TypeScript");
    expect(DEMO_REPOS.map(demoFullName)).toContain("AnshulMohanty/Code_Flow");
  });

  it("gives every entry a fact about the repository rather than a sales line", () => {
    for (const demo of DEMO_REPOS) {
      expect(demo.note.length).toBeGreaterThan(10);
      expect(demo.note).not.toMatch(/blazing|amazing|revolutionary|best-in-class/i);
    }
  });

  it("matches case-insensitively, because a URL bar is not case-sensitive about owners", () => {
    expect(isDemoRepo({ owner: "PSF", repo: "Requests" })).toBe(true);
    expect(isDemoRepo({ owner: "someone", repo: "else" })).toBe(false);
  });

  it("stays in step with the pre-warm script, which keeps its own copy on purpose", async () => {
    // scripts/prewarm-demos.mjs duplicates this list so that warming a deployment does not require
    // building the frontend. Duplication is the trade; this assertion is the other half of it.
    // Resolved from the vitest CWD (apps/web); `import.meta.url` is not a file: URL under jsdom.
    const { readFile } = await import("node:fs/promises");
    const { resolve } = await import("node:path");
    const source = await readFile(resolve(process.cwd(), "../../scripts/prewarm-demos.mjs"), "utf8");
    for (const demo of DEMO_REPOS) {
      expect(source).toContain(`owner: "${demo.owner}", repo: "${demo.repo}"`);
    }
  });
});

describe("the landing page shows a snapshot only WITH its provenance", () => {
  // Imported lazily so the mock below is installed before the module graph is built.
  let MarketingSite: typeof import("./MarketingSite").MarketingSite;

  beforeEach(async () => {
    vi.stubGlobal("EventSource", undefined);
    ({ MarketingSite } = await import("./MarketingSite"));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function renderWith(demo: DemoSnapshot | null) {
    render(
      <MarketingSite
        meta={{ status: "loading", facts: null, error: null }}
        wake={{ status: "waking", attempts: 1, reachable: false }}
        demo={demo}
        analysis={{ phase: "idle", jobId: null, events: new Map(), progress: null, result: null, error: null, errorCode: null, target: null }}
        ask={{ question: null, answer: null, busy: false, error: null }}
        onAnalyze={() => {}}
        onAsk={() => {}}
        onOpenWorkbench={() => {}}
      />,
    );
  }

  it("labels the map with the repository, the commit, the date, that it is not a live run, and how much is drawn", () => {
    const demo = snapshot();
    renderWith(demo);
    const label = document.querySelector('[data-hero-graph-label="true"]') as HTMLElement;
    expect(label).toBeInTheDocument();
    expect(label).toHaveTextContent("acme/demo-repo @ " + "a".repeat(7));
    expect(label).toHaveTextContent(/pre-computed demo \(2026-09-15, offline\), not a live run/i);
    const total = demo.result.graph!.nodes.length;
    const connected = new Set(demo.result.graph!.edges.flatMap((edge) => [edge.from, edge.to])).size;
    expect(label).toHaveTextContent(`${connected} of ${total} files drawn`);
  });

  it("links the pinned commit, so anything on the page can be checked against the source", () => {
    renderWith(snapshot());
    const link = within(document.querySelector('[data-hero-graph-label="true"]') as HTMLElement).getByRole("link");
    expect(link).toHaveAttribute("href", "https://github.com/acme/demo-repo/tree/" + "a".repeat(40));
  });

  it("says what the snapshot does NOT have — the AI stages were skipped, so nothing shown is generated", () => {
    renderWith(snapshot());
    const how = document.getElementById("how") as HTMLElement;
    expect(within(how).getAllByText(/skipped here/i).length).toBeGreaterThan(0);
  });

  it("draws no map, and names no repository, when there is no snapshot and no run", () => {
    renderWith(null);
    expect(document.querySelector('[data-hero-graph-label="true"]')).not.toBeInTheDocument();
    expect(document.querySelector(".hero-canvas")).not.toBeInTheDocument();
    expect(screen.queryByText(/acme\/demo-repo/)).not.toBeInTheDocument();
  });

  it("the only call to action is the workbench — no repo field, mode switch or demo chips on the landing page", () => {
    renderWith(snapshot());
    expect(screen.queryByLabelText(/GitHub repository/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    for (const demo of DEMO_REPOS) expect(screen.queryByRole("button", { name: demo.label })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /Open (the )?workbench/i }).length).toBeGreaterThan(0);
  });
});
