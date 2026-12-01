import type { ProgressEvent } from "@codeflow/shared-types";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGraphModel } from "../lib/graphModel";
import { buildAdjacency, assignLanes } from "../lib/architecture";
import { rankLanes, shownMembers } from "../lib/systemDiagram";
import type { AnalysisState } from "../lib/useAnalysis";
import { mockAnalysisResult, mockProgressEvents } from "../test/fixture";
import { liveFacts, ResolvingStep, stageView } from "./Workbench";
import { TabSystem } from "./TabSystem";

function state(overrides: Partial<AnalysisState> = {}): AnalysisState {
  return {
    phase: "running",
    jobId: "job-1",
    events: new Map(),
    progress: null,
    result: null,
    error: null,
    errorCode: null,
    target: "acme/repo",
    ...overrides,
  };
}

function eventsOf(list: ProgressEvent[]): Map<string, ProgressEvent> {
  return new Map(list.map((event) => [event.stage, event]));
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the run in progress — stages and facts come from the stage events", () => {
  it("says an AI stage was not requested on a map-only run, instead of waiting for it", () => {
    const views = stageView(state({ requestedWithAi: false, events: eventsOf(mockProgressEvents().slice(0, 2)) }));
    const guide = views.find((view) => view.stage === "synthesize")!;
    expect(guide).toMatchObject({ status: "skipped", note: "not requested — map only" });
    expect(views.find((view) => view.stage === "ingest")).toMatchObject({ status: "done", note: "commit mocksha" });
    // Nothing is running, so the first stage not yet reached is marked as next — and only that one.
    expect(views.filter((view) => view.status === "next").map((view) => view.stage)).toEqual(["map-structure"]);
  });

  it("shows each fact only once the stage that measures it has reported", () => {
    const facts = liveFacts(eventsOf(mockProgressEvents().slice(0, 4)));
    expect(facts).toEqual([
      { label: "language", value: "TypeScript" },
      { label: "files", value: "4" },
      { label: "functions & classes", value: "5" },
      { label: "entry points", value: "1" },
    ]);
    expect(liveFacts(new Map())).toEqual([]);
  });

  it("does not flash for a cached answer: nothing is drawn for the first few hundred ms", () => {
    vi.useFakeTimers();
    render(<ResolvingStep analysis={state()} />);
    expect(screen.queryByText(/Mapping acme\/repo/)).not.toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(screen.getByText(/Mapping acme\/repo/)).toBeInTheDocument();
    expect(screen.getByText(/Waiting for the worker to pick it up/)).toBeInTheDocument();
  });

  it("a stalled run says so calmly and offers to send it again", () => {
    vi.useFakeTimers();
    const onRetry = vi.fn();
    render(<ResolvingStep analysis={state({ stalled: true })} onRetry={onRetry} />);
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(screen.getByText(/No progress for a while/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Try again/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("waiting for a sleeping server is explained at once, without a stage list", () => {
    render(<ResolvingStep analysis={state({ waitingForServer: true, phase: "starting" })} />);
    expect(screen.getByText("Waking the server")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: /What is happening/ })).not.toBeInTheDocument();
  });
});

describe("TAB 01 — the system map", () => {
  function renderSystem(overrides: { selectedId?: string | null } = {}) {
    const result = mockAnalysisResult("acme/repo");
    const graph = buildGraphModel(result);
    const onSelect = vi.fn();
    const onOpenImpact = vi.fn();
    const view = render(
      <TabSystem result={result} graph={graph} selectedId={overrides.selectedId ?? null} onSelect={onSelect} onOpenImpact={onOpenImpact} />,
    );
    return { ...view, onSelect, onOpenImpact, result, graph };
  }

  it("a click SELECTS a module (sticky); ⌘/Ctrl- or Shift-click opens its impact instead", () => {
    const { onSelect, onOpenImpact } = renderSystem();
    const box = screen.getByRole("button", { name: /^src\/auth\.ts:/ });
    fireEvent.click(box);
    expect(onSelect).toHaveBeenCalledWith("src/auth.ts");
    expect(onOpenImpact).not.toHaveBeenCalled();
    fireEvent.click(box, { ctrlKey: true });
    fireEvent.click(box, { shiftKey: true });
    fireEvent.click(box, { metaKey: true });
    expect(onOpenImpact).toHaveBeenCalledTimes(3);
    expect(onOpenImpact).toHaveBeenCalledWith("src/auth.ts");
  });

  it("the selected module gets a card: what it imports, what imports it, how far a change reaches", () => {
    renderSystem({ selectedId: "src/auth.ts" });
    const card = screen.getByRole("region", { name: "Module src/auth.ts" });
    expect(within(card).getByText(/file would be affected if this changed/)).toBeInTheDocument();
    expect(within(card).getByText("Imported by")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: /^src\/index/ })).toBeInTheDocument();
    // Pinned to the analysed commit, so the lines are the lines that were analysed.
    expect(within(card).getByRole("link", { name: /view source/ })).toHaveAttribute(
      "href",
      "https://github.com/acme/repo/blob/mocksha0000000000000000000000000000abcd/src/auth.ts",
    );
  });

  it("explains the lanes in plain words and lists every module of a lane on request", () => {
    renderSystem();
    expect(screen.getByText(/The core logic: services, engines, parsers/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /DOMAIN & ENGINE/ }));
    const list = screen.getByRole("region", { name: /All modules in DOMAIN & ENGINE/ });
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);
  });

  it("states what the map says, from the result's own fields", () => {
    renderSystem();
    const facts = screen.getByRole("region", { name: "What the map says" });
    expect(within(facts).getByText("Start here")).toBeInTheDocument();
    expect(within(facts).getByText("Circular imports")).toBeInTheDocument();
    expect(within(facts).getByText(/None — no file imports itself back/)).toBeInTheDocument();
    expect(within(facts).getByText("This run")).toBeInTheDocument();
  });
});

describe("the board can show any module", () => {
  it("swaps pinned modules into a full lane, in ranking order, without growing it", () => {
    const ranked = ["a", "b", "c", "d", "e", "f"];
    expect(shownMembers(ranked, 3)).toEqual(["a", "b", "c"]);
    expect(shownMembers(ranked, 3, new Set(["f"]))).toEqual(["a", "b", "f"]);
    expect(shownMembers(ranked, 3, new Set(["b", "e", "f"]))).toEqual(["b", "e", "f"]);
    expect(shownMembers(ranked, 3, new Set(["zzz"]))).toEqual(["a", "b", "c"]);
  });

  it("ranks a lane by how much depends on each module", () => {
    const result = mockAnalysisResult("acme/repo");
    const graph = buildGraphModel(result);
    const lanes = assignLanes(graph.nodes.map((node) => ({ fileId: node.id, path: node.path, role: node.role })));
    const blast = new Map(result.metrics.perFile.map((file) => [file.fileId, file.blastRadius]));
    const ranked = rankLanes(lanes, (id) => blast.get(id) ?? 0);
    expect(ranked.get("domain-engine")).toEqual(["src/auth.ts", "src/db.ts", "src/index.ts"]);
    expect(buildAdjacency(graph).importers.get("src/auth.ts")).toEqual(["src/index.ts"]);
  });
});
