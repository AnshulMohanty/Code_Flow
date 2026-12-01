import type { AnalysisResult } from "@codeflow/shared-types";
import { useMemo, useState } from "react";
import { RadialGraph } from "../components/RadialGraph";
import { AskBlock } from "../components/PipelineCard";
import { FileList } from "../components/FileList";
import { GraphLegend } from "../components/GraphLegend";
import { ModuleSearch } from "../components/ModuleSearch";
import {
  assignLanes,
  buildAdjacency,
  CONTAINER_LANES,
  downstreamCount,
  type ContainerLane,
} from "../lib/architecture";
import type { GraphModel } from "../lib/graphModel";
import { moduleLabel } from "../lib/citation";
import { buildModuleIndex, LANE_MEANING, LANE_SHORT, roleMapOf, type ModuleFacts } from "../lib/moduleIndex";
import { RADIAL_MAX_NODES } from "../lib/radial";
import { count } from "../lib/siteModel";
import { suggestedQuestions } from "../lib/questions";
import type { AskState } from "../lib/useAnalysis";
import "./explore.css";

/**
 * TAB 02 — EXPLORE (redesigned 2026-12-02 on the owner's brief: "the data is there but represented
 * badly, and nobody can tell there is more without scrolling").
 *
 * Two columns. LEFT: the dependency map, drawn large with a legend and lane chips, and Ask under it.
 * RIGHT: "Jump to a module" (a ranked search, not a list of 26,727 names), then either the reading
 * order ("Start here") or — once a module is focused — that module's card: what it is, how many files
 * import it and it imports, how far a change to it reaches, and both lists, each saying how long it is
 * ("Show all N"). Focus is shared: a click on the map, a search result, a reading step or a list row
 * all focus the same module, and Ctrl/⌘/Shift-click (or the card's button) opens it in Impact.
 *
 * THE READING ORDER'S PROVENANCE IS ON SCREEN. With a synthesis, the steps are the onboarding agent's
 * grounded prose; without one, they are the most central files, labelled as centrality. Never mixed.
 */

export interface TabExploreProps {
  result: AnalysisResult;
  graph: GraphModel;
  selectedId: string | null;
  onSelect(fileId: string | null): void;
  ask: AskState;
  onAsk(question: string): void;
  askDisabledReason: string | null;
  /** Open a module in the Impact tab (Ctrl/⌘/Shift-click on the map, the card's button). */
  onOpenImpact?(fileId: string): void;
}

type LaneFilter = ContainerLane | "all";

const START_HERE_SHOWN = 5;

export function TabExplore({
  result,
  graph,
  selectedId,
  onSelect,
  ask,
  onAsk,
  askDisabledReason,
  onOpenImpact,
}: TabExploreProps) {
  const [laneFilter, setLaneFilter] = useState<LaneFilter>("all");

  const roleByPath = useMemo(() => roleMapOf(result), [result]);
  const lanes = useMemo(
    () =>
      assignLanes(
        graph.nodes.map((node) => ({ fileId: node.id, path: node.path, role: roleByPath.get(node.path) ?? node.role })),
        new Set((result.entryPoints ?? []).map((entry) => entry.fileId)),
      ),
    [graph, roleByPath, result],
  );
  const adjacency = useMemo(() => buildAdjacency(graph), [graph]);
  const index = useMemo(() => buildModuleIndex(graph, adjacency, roleByPath, lanes), [graph, adjacency, roleByPath, lanes]);
  const factsById = useMemo(() => new Map(index.map((facts) => [facts.id, facts])), [index]);

  const laneCounts = useMemo(() => {
    const tally = new Map<ContainerLane, number>();
    for (const facts of index) tally.set(facts.lane, (tally.get(facts.lane) ?? 0) + 1);
    return tally;
  }, [index]);
  const laneOptions = useMemo(
    () => ([...CONTAINER_LANES, "unclassified"] as ContainerLane[]).filter((lane) => (laneCounts.get(lane) ?? 0) > 0),
    [laneCounts],
  );

  const filtered = useMemo(() => {
    if (laneFilter === "all") return graph;
    const keep = new Set(index.filter((facts) => facts.lane === laneFilter).map((facts) => facts.id));
    const nodes = graph.nodes.filter((node) => keep.has(node.id));
    const links = graph.links.filter((link) => keep.has(link.source) && keep.has(link.target));
    // `nodeCount` stays the FULL count so the caption can honestly say "N of M".
    return { ...graph, nodes, links, linkCount: links.length };
  }, [graph, index, laneFilter]);

  const steps = useMemo(() => readingSteps(result, graph, adjacency), [result, graph, adjacency]);
  const questions = useMemo(() => suggestedQuestions(result), [result]);
  const selected = selectedId ? (factsById.get(selectedId) ?? null) : null;

  // Picking a module outside the lane on screen widens the map, so the focus is always visible.
  const focusModule = (fileId: string | null) => {
    if (fileId && laneFilter !== "all" && factsById.get(fileId)?.lane !== laneFilter) setLaneFilter("all");
    onSelect(fileId);
  };

  const drawn = Math.min(filtered.nodes.length, RADIAL_MAX_NODES);
  const describe = (fileId: string) => {
    const facts = factsById.get(fileId);
    if (!facts) return "";
    return `${LANE_SHORT[facts.lane]} · used by ${count(facts.importers)} · uses ${count(facts.imports)} · ${count(facts.loc)} LOC`;
  };

  return (
    <div className="xp">
      <div className="xp-main">
        <section className="xp-panel xp-map" aria-labelledby="xp-map-title">
          <header className="xp-head">
            <h3 className="xp-title" id="xp-map-title">
              Dependency map
            </h3>
            <p className="xp-sub">
              Each dot is a file. The closer it sits to the centre, the more of the code depends on it.
            </p>
          </header>
          <div className="xp-lanes chips" role="group" aria-label="Show one part of the system">
            <button
              type="button"
              className="chip"
              data-lane-chip="true"
              aria-pressed={laneFilter === "all"}
              onClick={() => setLaneFilter("all")}
            >
              Everything <span className="chip-count">{count(graph.nodes.length)}</span>
            </button>
            {laneOptions.map((lane) => (
              <button
                key={lane}
                type="button"
                className="chip"
                data-lane-chip="true"
                aria-pressed={laneFilter === lane}
                onClick={() => setLaneFilter(lane)}
                title={LANE_MEANING[lane]}
              >
                {LANE_SHORT[lane]} <span className="chip-count">{count(laneCounts.get(lane) ?? 0)}</span>
              </button>
            ))}
          </div>
          <RadialGraph
            model={filtered}
            selectedId={selectedId}
            onSelect={focusModule}
            {...(onOpenImpact ? { onOpen: onOpenImpact } : {})}
            describe={describe}
            layout="flow"
            footer={(areas) => <GraphLegend list={areas.list} hueOf={areas.hueOf} />}
            caption={
              drawn < filtered.nodes.length
                ? `Showing the ${count(drawn)} most-imported of ${count(filtered.nodes.length)} files${laneFilter === "all" ? "" : ` in ${LANE_SHORT[laneFilter].toLowerCase()}`} — find any other with Jump to a module`
                : `All ${count(filtered.nodes.length)} files${laneFilter === "all" ? "" : ` in ${LANE_SHORT[laneFilter].toLowerCase()}`}`
            }
            readout={
              selected
                ? `${selected.label} — used directly by ${count(selected.importers)} · uses ${count(selected.imports)}`
                : `${count(filtered.links.length)} imports between these files${graph.unresolvedCount > 0 ? ` · ${count(graph.unresolvedCount)} could not be resolved` : ""}`
            }
          />
          <p className="xp-hint">
            <span>Click a dot to focus it</span>
            <span>click it again, or empty space, to clear</span>
            {onOpenImpact ? (
              <span>
                <kbd>Ctrl</kbd>/<kbd>⌘</kbd> or <kbd>Shift</kbd>-click opens it in Impact
              </span>
            ) : null}
          </p>
        </section>

        <section className="xp-panel explore-ask" aria-label="Ask about this repository">
          <AskBlock
            suggestions={questions}
            question={ask.question}
            answer={
              ask.answer ? { text: ask.answer.answer, answered: ask.answer.answered, citations: ask.answer.citations } : null
            }
            busy={ask.busy}
            disabledReason={askDisabledReason}
            onAsk={onAsk}
            result={result}
            stream={ask.stream ?? null}
          />
        </section>
      </div>

      <aside className="xp-side">
        <section className="xp-panel" aria-labelledby="xp-jump-title">
          <h3 className="xp-title" id="xp-jump-title">
            Jump to a module
          </h3>
          <ModuleSearch index={index} selectedId={selectedId} onPick={focusModule} />
        </section>

        {selected ? (
          <ModuleCard
            facts={selected}
            factsById={factsById}
            importers={adjacency.importers.get(selected.id) ?? []}
            imports={adjacency.imports.get(selected.id) ?? []}
            adjacency={adjacency}
            onFocus={focusModule}
            onClear={() => onSelect(null)}
            onOpenImpact={onOpenImpact}
          />
        ) : (
          <StartHere steps={steps.steps} provenance={steps.provenance} selectedId={selectedId} onPick={focusModule} />
        )}
      </aside>
    </div>
  );
}

/** The reading order, compact: number, module, the one-line reason, and how much depends on it. */
function StartHere({
  steps,
  provenance,
  selectedId,
  onPick,
}: {
  steps: ReadingStepView[];
  provenance: string;
  selectedId: string | null;
  onPick(fileId: string): void;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? steps : steps.slice(0, START_HERE_SHOWN);
  return (
    <section className="xp-panel" aria-labelledby="xp-start-title">
      <h3 className="xp-title" id="xp-start-title">
        Start here
        <span className="xp-title-note">{steps.length > 0 ? `${count(steps.length)} files, in reading order` : ""}</span>
      </h3>
      {steps.length === 0 ? (
        <p className="xp-empty">
          No reading order — this run produced neither a synthesis nor centrality metrics, so there is
          nothing to rank.
        </p>
      ) : (
        <ol className="xp-steps">
          {shown.map((step, index) => (
            <li key={step.fileId}>
              <button
                type="button"
                className="xp-step"
                data-pick-module="true"
                aria-pressed={step.fileId === selectedId}
                onClick={() => onPick(step.fileId)}
                title={`${step.fileId} — ${step.reason}`}
              >
                <span className="xp-step-num">{index + 1}</span>
                <span className="xp-step-body">
                  <span className="xp-step-name">{moduleLabel(step.fileId)}</span>
                  <span className="xp-step-why">{step.reason}</span>
                </span>
                <span className="xp-step-meta">{count(step.downstream)} depend on it</span>
              </button>
            </li>
          ))}
        </ol>
      )}
      {steps.length > START_HERE_SHOWN ? (
        <button type="button" className="flist-toggle" onClick={() => setAll((value) => !value)}>
          {all ? "Show the first 5" : `Show all ${count(steps.length)} steps`}
        </button>
      ) : null}
      <p className="provenance xp-provenance">{provenance}</p>
    </section>
  );
}

/** The focused module, in plain words, with both of its neighbour lists. */
function ModuleCard({
  facts,
  factsById,
  importers,
  imports,
  adjacency,
  onFocus,
  onClear,
  onOpenImpact,
}: {
  facts: ModuleFacts;
  factsById: Map<string, ModuleFacts>;
  importers: readonly string[];
  imports: readonly string[];
  adjacency: ReturnType<typeof buildAdjacency>;
  onFocus(fileId: string): void;
  onClear(): void;
  onOpenImpact?(fileId: string): void;
}) {
  // The total only, from the count-only walk (already cached for the reading steps) — the card has no
  // use for the tiers, and building them for a Kubernetes hub cost a focus click ~100 ms at phone speed.
  const dependents = downstreamCount(adjacency, facts.id);
  // Most-imported first: the neighbour a reader should look at next is the one more code relies on.
  const byWeight = (ids: readonly string[]) =>
    [...ids].sort((a, b) => (factsById.get(b)?.importers ?? 0) - (factsById.get(a)?.importers ?? 0) || a.localeCompare(b));
  // How much of the code relies on each neighbour — the reason it is listed first.
  const meta = (fileId: string) => {
    const other = factsById.get(fileId);
    return other ? `used by ${count(other.importers)}` : "";
  };

  return (
    <section className="xp-panel xp-card" aria-labelledby="xp-card-title">
      <button type="button" className="xp-back" onClick={onClear}>
        ← back to Start here
      </button>
      <h3 className="xp-card-title" id="xp-card-title">
        {facts.label}
      </h3>
      <p className="xp-card-path">{facts.id}</p>
      <p className="xp-tags">
        <span className="xp-tag" title={LANE_MEANING[facts.lane]}>
          {LANE_SHORT[facts.lane]}
        </span>
        <span className="xp-tag">{facts.role}</span>
        <span className="xp-tag">{count(facts.loc)} LOC</span>
        {facts.inCycle ? <span className="xp-tag" data-tone="warn">in an import cycle</span> : null}
      </p>
      <dl className="xp-stats">
        <div>
          <dt>files use it directly</dt>
          <dd>{count(facts.importers)}</dd>
        </div>
        <div>
          <dt>files it uses</dt>
          <dd>{count(facts.imports)}</dd>
        </div>
        <div>
          <dt>depend on it, directly or not</dt>
          <dd data-emphasis="true">{count(dependents)}</dd>
        </div>
      </dl>
      {onOpenImpact ? (
        <button type="button" className="xp-cta" onClick={() => onOpenImpact(facts.id)}>
          What would changing it affect? <span aria-hidden="true">→</span>
        </button>
      ) : null}
      <h4 className="xp-list-title">
        Used by
        {importers.length > 0 ? (
          <span className="xp-title-note">
            {count(importers.length)} file{importers.length === 1 ? "" : "s"} import it
          </span>
        ) : null}
      </h4>
      <FileList ids={byWeight(importers)} onPick={onFocus} meta={meta} empty="Nothing imports it — it is a leaf or an entry point." />
      <h4 className="xp-list-title">
        Uses
        {imports.length > 0 ? (
          <span className="xp-title-note">
            {count(imports.length)} file{imports.length === 1 ? "" : "s"} it imports
          </span>
        ) : null}
      </h4>
      <FileList ids={byWeight(imports)} onPick={onFocus} meta={meta} empty="It imports nothing inside this repository." />
    </section>
  );
}

export interface ReadingStepView {
  fileId: string;
  reason: string;
  downstream: number;
}

/**
 * The reading order, with its provenance.
 *
 * AGENT-NARRATED when a synthesis exists: the reasons are the supervisor's own prose, already
 * grounded to real graph nodes at production time. DETERMINISTIC otherwise: the most central files,
 * with centrality stated as the reason rather than narrated. The two are never mixed and the caption
 * always says which one this is — a reader must be able to tell a model's sentence from a metric.
 */
export function readingSteps(
  result: AnalysisResult,
  graph: GraphModel,
  adjacency: ReturnType<typeof buildAdjacency>,
): { steps: ReadingStepView[]; provenance: string } {
  const nodeIds = new Set(graph.nodes.map((node) => node.id));
  const downstreamOf = (fileId: string) => downstreamCount(adjacency, fileId);

  const synthesis = result.ai?.synthesis;
  if (synthesis && synthesis.readingOrder.length > 0) {
    const steps = synthesis.readingOrder
      // Re-grounded on read: a step pointing at a file the graph no longer has must not render.
      .filter((step) => nodeIds.has(step.fileId))
      .slice()
      .sort((a, b) => a.order - b.order)
      .map((step) => ({ fileId: step.fileId, reason: step.reason, downstream: downstreamOf(step.fileId) }));
    const dropped = synthesis.droppedCitations ?? 0;
    return {
      steps,
      provenance:
        `Narrated by the onboarding agent over the deterministic graph — every step cites a module that exists.` +
        (dropped > 0 ? ` ${dropped} ungrounded step${dropped === 1 ? "" : "s"} were dropped.` : ""),
    };
  }

  const keyFiles = (result.metrics?.keyFiles ?? []).filter((fileId) => nodeIds.has(fileId)).slice(0, 6);
  return {
    steps: keyFiles.map((fileId) => ({
      fileId,
      reason: "Among the most-connected files — a lot depends on it, so it shows the shape of the system.",
      downstream: downstreamOf(fileId),
    })),
    provenance:
      "Picked by graph centrality, not narrated: this run has no AI guide, so these are its most-connected files.",
  };
}
