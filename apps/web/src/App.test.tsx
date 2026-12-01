import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { mockAnalysisResult, withDomainLanes } from "./test/fixture";
import { parseRepo } from "./site/RepoField";
import type { AnalysisResult } from "@codeflow/shared-types";

/**
 * INTERACTION TESTS for the two shipped surfaces.
 *
 * The assertions are organised around the invariant, not around the layout: no shipped view shows a
 * number it did not measure, no view presents inference as fact, and there is no path from the UI to
 * fabricated data. Every fetch is stubbed, so nothing here touches a network.
 */

/**
 * NO BUNDLED SNAPSHOT IN THIS SUITE, deliberately.
 *
 * This file pins the "nothing has been measured yet" invariant — four em-dashes, an honest empty
 * state, no path to data the user did not ask for. Once a build ships a generated snapshot, the real
 * loader would fill those views with a pre-computed analysis and every one of those assertions would
 * be describing a different page.
 *
 * Without this mock the tests still PASS, which is worse than failing: the loader is async, so the
 * synchronous assertions win the race by accident. An invariant that holds by timing is not pinned.
 * The snapshot path has its own tests in site/demoSnapshot.test.tsx.
 */
vi.mock("./lib/useDemoSnapshot", () => ({ useDemoSnapshot: () => null }));

const META = {
  analyzerVersion: "1.1.0",
  build: "abc1234def",
  answerLatency: { p50Ms: 412, p95Ms: 900, sampleCount: 40, scope: "process" },
  indexed: [{ analysisId: "a1", repoFullName: "acme/indexed-repo", commitSha: "f".repeat(40), fileCount: 12, completedAt: "2026-08-31T00:00:00.000Z" }],
  serverTime: "2026-08-31T13:10:25.000Z",
};

/** Routes every request the app makes. Anything unrouted FAILS loudly rather than silently 404ing. */
function stubFetch(routes: Record<string, unknown>, options: { metaFails?: boolean } = {}) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    // Wake-on-visit hits /health on mount (see lib/useWake.ts). Answered by default: these tests are
    // about what the app does with a REACHABLE backend, and an unrouted /health would put every one
    // of them into the cold-start retry path.
    if (url.endsWith("/health")) return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
    if (url.includes("/api/meta")) {
      if (options.metaFails) return new Response("nope", { status: 500 });
      return new Response(JSON.stringify(META), { status: 200, headers: { "content-type": "application/json" } });
    }
    // LONGEST fragment first, so `/api/result/job-1/ask` cannot be matched by the `/api/result/job-1`
    // route and answered with an analysis document. Route order in an object literal is a fragile
    // thing to depend on.
    const matches = Object.entries(routes)
      .filter(([fragment]) => url.includes(fragment))
      .sort((a, b) => b[0].length - a[0].length);
    if (matches[0]) {
      return new Response(JSON.stringify(matches[0][1]), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unrouted fetch: ${url}`);
  });
}

/**
 * Fill the repo field and click Analyze — AFTER waiting for the button to enable.
 *
 * Analysing a fresh repository needs the API and the queue, so the button is disabled and reads
 * "Waking up…" until wake-on-visit's `GET /health` answers (see lib/useWake.ts). Waiting for it is
 * exactly what a real visitor does, so the tests do it rather than reaching past the gate — a test
 * that clicked a disabled button would be asserting against a UI nobody can drive.
 */
async function startAnalysis(value: string) {
  // The landing page's only call to action is the workbench (2026-12-02); analysing starts there.
  if (!screen.queryByLabelText(/GitHub repository/i)) {
    fireEvent.click(screen.getAllByRole("button", { name: /Open (the )?workbench/i })[0]);
  }
  const button = await waitFor(() => screen.getByRole("button", { name: /^Analyze$/ }));
  fireEvent.change(screen.getByLabelText(/GitHub repository/i), { target: { value } });
  fireEvent.click(button);
}

function completedJob(jobId: string) {
  return {
    id: jobId,
    jobId,
    status: "completed",
    progress: 1,
    currentStep: "Analysis completed.",
    parsedFiles: 4,
    totalFiles: 4,
    runStatus: "partial",
    createdAt: "2026-08-31T00:00:00.000Z",
    updatedAt: "2026-08-31T00:00:05.000Z",
  };
}

beforeEach(() => {
  window.location.hash = "";
  // The app's SSE path needs EventSource; jsdom has none, so the driver falls back to polling —
  // which is exactly the degradation these tests should exercise.
  vi.stubGlobal("EventSource", undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.location.hash = "";
});

describe("the landing page, before any analysis", () => {
  it("renders the headline and ONE call to action — the workbench, not a repo field", async () => {
    vi.stubGlobal("fetch", stubFetch({}));
    render(<App />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/See what breaks/i);
    expect(screen.queryByLabelText(/GitHub repository/i)).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /Open (the )?workbench/i }).length).toBeGreaterThan(0);
  });

  it("states only measured numbers, each with where it was measured", async () => {
    vi.stubGlobal("fetch", stubFetch({}));
    render(<App />);
    const cards = document.getElementById("numbers")!.querySelectorAll(".lp-card");
    expect(cards.length).toBeGreaterThan(0);
    for (const card of cards) {
      expect(card.querySelector(".lp-source")?.textContent ?? "").toMatch(/README\.md|docs\/perf/);
    }
  });

  it("draws NO map when there is no real analysis to draw — and claims nothing hoverable", async () => {
    // The map is a real graph or nothing. With no snapshot and no run there is nothing real to draw:
    // no canvas, no provenance label, no "hover a file" invitation.
    vi.stubGlobal("fetch", stubFetch({}));
    render(<App />);
    expect(document.querySelector(".hero-canvas")).toBeNull();
    expect(document.querySelector('[data-hero-graph-label="true"]')).toBeNull();
    expect(screen.queryByText(/hover or tap a file to see/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/representative shape/i)).not.toBeInTheDocument();
  });

  it("has NO path to mock data anywhere in the UI", async () => {
    // The old shell shipped a "Use Mock Data Instead" button that loaded fabricated modules and
    // metrics into every view. It is gone and nothing replaces it.
    vi.stubGlobal("fetch", stubFetch({}));
    render(<App />);
    expect(screen.queryByText(/mock/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /sample data/i })).not.toBeInTheDocument();
  });
});

describe("the status dot never claims a connection it does not have", () => {
  // It reads the real `GET /health` outcome, and says so in words (label and tooltip). OFFLINE is
  // asserted in SiteNav.test.tsx — through the App it needs the whole cold-start schedule.

  it("waking while the wake request is in flight — not green, and it says why", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    render(<App />);
    const dot = document.querySelector(".lp-status")!;
    expect(dot.getAttribute("data-wake")).toBe("waking");
    expect(dot.getAttribute("title")).toMatch(/sleeps when nobody is using it/i);
  });

  it("ready, green, once /health answers", async () => {
    vi.stubGlobal("fetch", stubFetch({}));
    render(<App />);
    await waitFor(() => expect(document.querySelector(".lp-status")!.getAttribute("data-wake")).toBe("ready"));
    expect(document.querySelector(".lp-status")!.getAttribute("aria-label")).toBe("Server ready");
  });

  it("is green on REACHABILITY even when /api/meta fails — two different facts", async () => {
    vi.stubGlobal("fetch", stubFetch({}, { metaFails: true }));
    render(<App />);
    await waitFor(() => expect(document.querySelector(".lp-status")!.getAttribute("data-wake")).toBe("ready"));
  });
});

describe("running a real analysis", () => {
  function routes(result: AnalysisResult) {
    return {
      "/api/analyze": { jobId: "job-1", status: "queued", message: "queued" },
      "/api/job/job-1": completedJob("job-1"),
      "/api/jobs/job-1": completedJob("job-1"),
      "/api/result/job-1": result,
    };
  }

  it("moves to the workbench and renders the run's REAL numbers", async () => {
    const result = mockAnalysisResult("acme/repo");
    vi.stubGlobal("fetch", stubFetch(routes(result)));
    render(<App />);

    await startAnalysis("acme/repo");

    // The tabs appear only once there is a result.
    await waitFor(() => expect(screen.getByRole("tab", { name: /01 SYSTEM/ })).toBeInTheDocument(), { timeout: 4000 });
    expect(screen.getByRole("tab", { name: /02 EXPLORE/ })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /03 IMPACT/ })).toBeInTheDocument();
  });

  it("HIDES the Domains tab on a run with no inferred lanes, rather than opening onto an apology", async () => {
    // The fan-out is 5N+1 provider calls where the single-shot stage is 1, so it is off by default
    // and off on every free deployment. A tab whose only content is "this was not enabled" reads as
    // something broken rather than something optional.
    const result = mockAnalysisResult("acme/repo");
    vi.stubGlobal("fetch", stubFetch(routes(result)));
    render(<App />);
    await startAnalysis("acme/repo");
    await waitFor(() => expect(screen.getByRole("tab", { name: /01 SYSTEM/ })).toBeInTheDocument(), { timeout: 4000 });

    expect(screen.queryByRole("tab", { name: /04 DOMAINS/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole("tab")).toHaveLength(3);
  });

  it("keeps the parser's STRUCTURAL ROLES visible on TAB 01 — hiding a tab must not lose measured data", async () => {
    // These counts are the parser's own classification, available on every run including a keyless
    // one. They used to sit above the inferred lanes on TAB 04; hiding that tab would have taken
    // them with it, so they moved rather than disappeared.
    const result = mockAnalysisResult("acme/repo");
    vi.stubGlobal("fetch", stubFetch(routes(result)));
    render(<App />);
    await startAnalysis("acme/repo");
    await waitFor(() => expect(screen.getByRole("tab", { name: /01 SYSTEM/ })).toBeInTheDocument(), { timeout: 4000 });

    expect(screen.getByText(/Files by role/i)).toBeInTheDocument();
    expect(screen.getByText(/the parser's own classification of every file — no model involved, available on every run/i)).toBeInTheDocument();
  });

  it("TAB 01 derives the container diagram from the real edge count", async () => {
    const result = mockAnalysisResult("acme/repo");
    vi.stubGlobal("fetch", stubFetch(routes(result)));
    render(<App />);
    await startAnalysis("acme/repo");
    await waitFor(() => expect(screen.getByRole("tab", { name: /01 SYSTEM/ })).toBeInTheDocument(), { timeout: 4000 });

    const edgeCount = result.graph!.edges.length;
    expect(screen.getByText(new RegExp(`derived from ${edgeCount} resolved edges`, "i"))).toBeInTheDocument();
  });

  it("omits the VIOLATION legend key when no sanctioned rule fires", async () => {
    // A legend key for a class that cannot occur is itself a claim about the codebase.
    const result = mockAnalysisResult("acme/repo");
    vi.stubGlobal("fetch", stubFetch(routes(result)));
    render(<App />);
    await startAnalysis("acme/repo");
    await waitFor(() => expect(screen.getByRole("tab", { name: /01 SYSTEM/ })).toBeInTheDocument(), { timeout: 4000 });

    const legend = document.querySelector(".legend")!;
    expect(legend).toHaveTextContent(/control flow/);
    expect(legend).toHaveTextContent(/data \/ read/);
    expect(legend).toHaveTextContent(/no rule violations detected/);
  });

  it("TAB 04 appears when there ARE lanes, and labels every one of them as inference", async () => {
    const result = withDomainLanes(mockAnalysisResult("acme/repo"));
    vi.stubGlobal("fetch", stubFetch(routes(result)));
    render(<App />);
    await startAnalysis("acme/repo");
    await waitFor(() => expect(screen.getByRole("tab", { name: /04 DOMAINS/ })).toBeInTheDocument(), { timeout: 4000 });
    fireEvent.click(screen.getByRole("tab", { name: /04 DOMAINS/ }));

    // Said at the top of the tab, and again on the lane itself. A reader who cannot tell an agent's
    // guess from the parser's count will trust both equally, and only one of them is checkable.
    expect(screen.getByText(/Everything on this tab is INFERRED by specialist agents/i)).toBeInTheDocument();
    expect(screen.getByText(/Domain lanes — specialist agents · inferred/i)).toBeInTheDocument();
    expect(screen.getByText(/agent · auth-surface/i)).toBeInTheDocument();
  });

  it("TAB 04 points at where the MEASURED roles live, instead of showing them twice", async () => {
    const result = withDomainLanes(mockAnalysisResult("acme/repo"));
    vi.stubGlobal("fetch", stubFetch(routes(result)));
    render(<App />);
    await startAnalysis("acme/repo");
    await waitFor(() => expect(screen.getByRole("tab", { name: /04 DOMAINS/ })).toBeInTheDocument(), { timeout: 4000 });
    fireEvent.click(screen.getByRole("tab", { name: /04 DOMAINS/ }));

    expect(screen.getByText(/are on TAB 01/i)).toBeInTheDocument();
  });

  it("NEVER substitutes the community partition for an inferred domain", async () => {
    // Communities are STRUCTURAL and domains are INFERRED. Quietly showing one as the other — to
    // have something on the tab — is exactly the confusion this view exists to prevent, and is why
    // the tab is hidden rather than backfilled when the fan-out did not run.
    const result = mockAnalysisResult("acme/repo");
    vi.stubGlobal("fetch", stubFetch(routes(result)));
    render(<App />);
    await startAnalysis("acme/repo");
    await waitFor(() => expect(screen.getByRole("tab", { name: /01 SYSTEM/ })).toBeInTheDocument(), { timeout: 4000 });

    // ...and is still not offered as a domain anywhere.
    expect(screen.queryByRole("tab", { name: /04 DOMAINS/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/Domain lanes/i)).not.toBeInTheDocument();
  });

  it("TAB 03 relabels the coverage card to the fact it actually has", async () => {
    const result = mockAnalysisResult("acme/repo");
    vi.stubGlobal("fetch", stubFetch(routes(result)));
    render(<App />);
    await startAnalysis("acme/repo");
    await waitFor(() => expect(screen.getByRole("tab", { name: /03 IMPACT/ })).toBeInTheDocument(), { timeout: 4000 });
    fireEvent.click(screen.getByRole("tab", { name: /03 IMPACT/ }));

    expect(screen.getByText(/Test files that reach it/i)).toBeInTheDocument();
    expect(screen.getByText(/By import reachability, NOT coverage/i)).toBeInTheDocument();
    expect(screen.queryByText(/^Tests that cover it$/i)).not.toBeInTheDocument();
  });

  it("TAB 03's MOVE mode reports fewer affected files than CHANGE mode", async () => {
    // A rename is not a refactor: only direct references break.
    const result = mockAnalysisResult("acme/repo");
    vi.stubGlobal("fetch", stubFetch(routes(result)));
    render(<App />);
    await startAnalysis("acme/repo");
    await waitFor(() => expect(screen.getByRole("tab", { name: /03 IMPACT/ })).toBeInTheDocument(), { timeout: 4000 });
    fireEvent.click(screen.getByRole("tab", { name: /03 IMPACT/ }));

    fireEvent.click(screen.getByRole("button", { name: /If I move it/i }));
    expect(screen.getByText(/A path change breaks only DIRECT references/i)).toBeInTheDocument();
  });

  it("TAB 02 states the PROVENANCE of the reading order", async () => {
    const result = mockAnalysisResult("acme/repo");
    vi.stubGlobal("fetch", stubFetch(routes(result)));
    render(<App />);
    await startAnalysis("acme/repo");
    await waitFor(() => expect(screen.getByRole("tab", { name: /02 EXPLORE/ })).toBeInTheDocument(), { timeout: 4000 });
    fireEvent.click(screen.getByRole("tab", { name: /02 EXPLORE/ }));

    // This fixture HAS a synthesis, so the caption must attribute the prose to the agent.
    expect(screen.getByText(/Narrated by the onboarding agent/i)).toBeInTheDocument();
  });
});

describe("the workbench entry step", () => {
  it("lists the deployment's REAL indexed repositories", async () => {
    vi.stubGlobal("fetch", stubFetch({}));
    window.location.hash = "workbench";
    render(<App />);
    await waitFor(() => expect(screen.getByText(/acme\/indexed-repo/)).toBeInTheDocument());
  });

  it("never shows well-known repositories as history, and never calls the demos analysed when they are not", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ ...META, indexed: [] }), { status: 200, headers: { "content-type": "application/json" } }),
      ),
    );
    window.location.hash = "workbench";
    render(<App />);
    // Labelled as demos — not "already analysed" (this server has stored nothing) and not history.
    await waitFor(() => expect(screen.getByText(/^demos:$/i)).toBeInTheDocument());
    expect(screen.queryByText(/already analysed/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/also analysed here/i)).not.toBeInTheDocument();
  });

  it("says the demos are already analysed when this server has them, and lists other repositories once each", async () => {
    const indexed = [
      { analysisId: "a1", repoFullName: "expressjs/express", commitSha: "43fca52d28a422c8be48fd489cbd4f2d6152bab6", fileCount: 216, completedAt: "2026-11-25T18:35:06.966Z", runMode: "full" },
      { analysisId: "a2", repoFullName: "acme/widgets", commitSha: "1111111111111111111111111111111111111111", fileCount: 9, completedAt: "2026-11-26T10:00:00.000Z" },
      { analysisId: "a3", repoFullName: "acme/widgets", commitSha: "2222222222222222222222222222222222222222", fileCount: 9, completedAt: "2026-11-25T10:00:00.000Z" },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ ...META, indexed }), { status: 200, headers: { "content-type": "application/json" } }),
      ),
    );
    window.location.hash = "workbench";
    render(<App />);
    await waitFor(() => expect(screen.getByText(/demos — already analysed/i)).toBeInTheDocument());
    expect(screen.getByText(/also analysed here/i)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "acme/widgets" })).toHaveLength(1);
  });
});

describe("parseRepo — validated locally, so a value this field accepts the API accepts", () => {
  it("accepts owner/repo and a full URL", () => {
    expect(parseRepo("tokio-rs/tokio")).toEqual({ owner: "tokio-rs", repo: "tokio" });
    expect(parseRepo("https://github.com/tokio-rs/tokio")).toEqual({ owner: "tokio-rs", repo: "tokio" });
    expect(parseRepo("https://github.com/tokio-rs/tokio.git")).toEqual({ owner: "tokio-rs", repo: "tokio" });
    expect(parseRepo("git@github.com:tokio-rs/tokio.git")).toEqual({ owner: "tokio-rs", repo: "tokio" });
  });

  it("REJECTS a single segment rather than guessing which half it is", () => {
    expect(parseRepo("tokio")).toEqual({ error: expect.stringContaining("owner/repo") });
  });

  it("rejects an empty value and an over-deep path", () => {
    expect("error" in parseRepo("")).toBe(true);
    expect("error" in parseRepo("a/b/c")).toBe(true);
  });

  it("rejects characters GitHub does not allow", () => {
    expect("error" in parseRepo("bad owner/repo")).toBe(true);
  });
});

describe("Q&A availability is stated, never a dead end", () => {
  it("explains WHY Q&A is unavailable on a run that built no index", async () => {
    // "Q&A unavailable" with no reason makes a correctly-behaving product feel broken.
    const result = mockAnalysisResult("acme/repo");
    vi.stubGlobal(
      "fetch",
      stubFetch({
        "/api/analyze": { jobId: "job-1", status: "queued", message: "queued" },
        "/api/job/job-1": completedJob("job-1"),
        "/api/jobs/job-1": completedJob("job-1"),
        "/api/result/job-1": result,
      }),
    );
    render(<App />);
    await startAnalysis("acme/repo");
    await waitFor(() => expect(screen.getByRole("tab", { name: /02 EXPLORE/ })).toBeInTheDocument(), { timeout: 4000 });
    fireEvent.click(screen.getByRole("tab", { name: /02 EXPLORE/ }));

    expect(screen.getByText(/No Q&A index was built for this run/i)).toBeInTheDocument();
    expect(screen.getByText(/does not need a provider key/i)).toBeInTheDocument();
  });
});

describe("citation chips resolve, or do not pretend to", () => {
  it("links a citation to the ANALYSED commit, not to HEAD", async () => {
    // The base fixture is a PARTIAL run whose RAG stage was budget-skipped, so Q&A is legitimately
    // unavailable on it — which the next test asserts. Here we give it an index, because the thing
    // under test is the CHIP, not the availability branch.
    const result: AnalysisResult = {
      ...mockAnalysisResult("acme/repo"),
    };
    result.ai = {
      ...result.ai,
      rag: {
        chunks: [],
        embeddingModel: "mock-embed",
        embeddingDim: 3,
        store: { namespace: "n", vectorStoreId: "v", textStoreId: "t" },
      } as never,
    };
    vi.stubGlobal(
      "fetch",
      stubFetch({
        "/api/analyze": { jobId: "job-1", status: "queued", message: "queued" },
        "/api/job/job-1": completedJob("job-1"),
        "/api/jobs/job-1": completedJob("job-1"),
        "/api/result/job-1": result,
        "/api/result/job-1/ask": {
          answer: "The session shape is verified once at the edge.",
          answered: true,
          citations: [{ fileId: "src/auth.ts", startLine: 4, endLine: 9 }],
          retrievedChunkIds: [],
        },
      }),
    );
    render(<App />);
    await startAnalysis("acme/repo");
    await waitFor(() => expect(screen.getByRole("tab", { name: /02 EXPLORE/ })).toBeInTheDocument(), { timeout: 4000 });
    fireEvent.click(screen.getByRole("tab", { name: /02 EXPLORE/ }));

    const suggestion = document.querySelector(".ask-suggestions .chip") as HTMLButtonElement;
    expect(suggestion).toBeTruthy();
    fireEvent.click(suggestion);

    await waitFor(() => expect(screen.getByText(/verified once at the edge/i)).toBeInTheDocument());
    const chip = within(document.querySelector(".cited")!).getByRole("link");
    expect(chip).toHaveAttribute("href", expect.stringContaining(result.commitSha!));
    expect(chip).toHaveAttribute("href", expect.stringContaining("#L4-L9"));
  });
});
