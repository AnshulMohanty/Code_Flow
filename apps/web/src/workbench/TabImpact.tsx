import type { AnalysisResult } from "@codeflow/shared-types";
import { useCallback, useMemo, useState } from "react";
import { FileList } from "../components/FileList";
import { ModuleSearch } from "../components/ModuleSearch";
import { assignLanes, buildAdjacency, SAFE_TO_CHANGE_MAX_AFFECTED, type HopTiers } from "../lib/architecture";
import type { GraphModel } from "../lib/graphModel";
import { moduleLabel } from "../lib/citation";
import { impactReport, tiersInWords } from "../lib/impactModel";
import { buildModuleIndex, LANE_MEANING, LANE_SHORT, mostImported, roleMapOf } from "../lib/moduleIndex";
import { count } from "../lib/siteModel";
import "./explore.css";
import "./impact.css";

/**
 * TAB 03 — IMPACT (redesigned 2026-12-02 on the owner's brief: "simple enough, and genuinely useful").
 *
 * Pick a module, and the tab answers in plain words: how many files a change could affect, and how
 * far away they are (a stacked bar: directly, 2, 3, 4+ steps); then three verdicts — does it reach the
 * API surface, which test files reach it ("run these"), is it safe to change in one go — and then
 * WHERE the effect lands, grouped by part of the system, each list saying how long it is.
 *
 * TWO QUESTIONS, A TOGGLE. Changing a module's BEHAVIOUR ripples transitively; changing its PATH
 * breaks only the files that name it. Reporting one number for both would inflate a rename into a
 * refactor.
 *
 * THE TEST CARD SAYS "BY IMPORT, NOT COVERAGE". There is no coverage data here; what is exact is which
 * test files reach the module over the resolved import graph, and the card says so.
 */

export interface TabImpactProps {
  result: AnalysisResult;
  graph: GraphModel;
  selectedId: string | null;
  onSelect(fileId: string | null): void;
}

type Mode = "change" | "move";

const HOP_WORDS: Record<number, string> = { 1: "directly", 2: "2 steps", 3: "3 steps", 4: "4+ steps" };

export function TabImpact({ result, graph, selectedId, onSelect }: TabImpactProps) {
  const [mode, setMode] = useState<Mode>("change");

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
  // O(1): the test list asks it once per dependent (thousands on a Kubernetes hub).
  const roleOf = useCallback((fileId: string) => factsById.get(fileId)?.role, [factsById]);
  const quickPicks = useMemo(() => mostImported(index, 6), [index]);

  // Default to the most central module, so the tab answers something on arrival. A real pick from
  // real metrics, not a hardcoded example.
  const fallback = result.metrics?.keyFiles?.find((fileId) => factsById.has(fileId)) ?? graph.nodes[0]?.id ?? null;
  const active = selectedId && factsById.has(selectedId) ? selectedId : fallback;
  const report = useMemo(
    () => (active ? impactReport(adjacency, lanes, roleOf, active) : null),
    [adjacency, lanes, roleOf, active],
  );

  if (graph.nodes.length === 0 || !active || !report) {
    return (
      <div className="empty">
        <p className="empty-title">Nothing to simulate</p>
        <p className="empty-body">This run resolved no dependency graph, so there is no blast radius to compute.</p>
      </div>
    );
  }

  const facts = factsById.get(active)!;
  const { tiers, move, api, safe, tests } = report;
  const hopOf = (fileId: string) => {
    for (const group of report.byLane) {
      const hops = group.hops.get(fileId);
      if (hops !== undefined) return HOP_WORDS[hops];
    }
    return "";
  };

  return (
    <div className="ip">
      <aside className="xp-panel ip-pick" aria-labelledby="ip-pick-title">
        <h3 className="xp-title" id="ip-pick-title">
          Pick a module
        </h3>
        <ModuleSearch
          index={index}
          selectedId={active}
          onPick={onSelect}
          quickPicks={quickPicks}
          quickTitle="Most imported — a good place to start"
          placeholder={`Search ${count(index.length)} modules by path`}
        />
      </aside>

      <div className="ip-main">
        <section className="xp-panel ip-answer" aria-labelledby="ip-module">
          <p className="ip-kicker">If you {mode === "change" ? "change" : "move or rename"}</p>
          <h2 className="ip-module" id="ip-module">
            {facts.label}
          </h2>
          <p className="xp-card-path">{facts.id}</p>
          <p className="xp-tags">
            <span className="xp-tag" title={LANE_MEANING[facts.lane]}>
              {LANE_SHORT[facts.lane]}
            </span>
            <span className="xp-tag">{facts.role}</span>
            <span className="xp-tag">{count(facts.loc)} LOC</span>
          </p>

          <div className="toggle" role="group" aria-label="What kind of change">
            <button type="button" aria-pressed={mode === "change"} onClick={() => setMode("change")}>
              If I change it
            </button>
            <button type="button" aria-pressed={mode === "move"} onClick={() => setMode("move")}>
              If I move it
            </button>
          </div>

          {mode === "change" ? (
            <>
              <p className="ip-big">
                <span className="ip-num">{count(tiers.total)}</span> file{tiers.total === 1 ? "" : "s"} could be affected
              </p>
              <p className="ip-sub">{tiersInWords(tiers)}</p>
              <TierBar tiers={tiers} />
            </>
          ) : (
            <>
              <p className="ip-big">
                <span className="ip-num">{count(move.filesToEdit)}</span> file{move.filesToEdit === 1 ? "" : "s"} need an edit
              </p>
              <p className="ip-sub">
                A path change breaks only DIRECT references, so the {count(tiers.total)} module
                {tiers.total === 1 ? "" : "s"} in the change-impact radius are unaffected by a move.
                {move.ownImports.length > 0
                  ? ` This module's own ${count(move.ownImports.length)} import${move.ownImports.length === 1 ? "" : "s"} are relative and change with it.`
                  : ""}
              </p>
              <h4 className="xp-list-title">
                Files that name it directly <span className="xp-title-note">{count(move.directImporters.length)}</span>
              </h4>
              <FileList ids={move.directImporters} onPick={onSelect} initial={8} empty="Nothing names this module directly — moving it breaks no import." />
            </>
          )}
        </section>

        <section className="ip-verdicts" aria-label="Verdicts">
          <div className="ip-verdict" data-tone={safe.safe ? "ok" : "warn"}>
            <p className="ip-verdict-label">Safe to change alone</p>
            <p className="ip-verdict-value">
              <span aria-hidden="true">{safe.safe ? "✓" : "!"}</span> {safe.safe ? "Yes" : "No — stage it"}
            </p>
            <p className="ip-verdict-note">
              {safe.affected === 0
                ? "Nothing depends on it."
                : `${count(safe.affected)} module${safe.affected === 1 ? "" : "s"} depend on it. Up to ${SAFE_TO_CHANGE_MAX_AFFECTED} is treated as reviewable in one change — a judgement; the count is exact.`}
            </p>
          </div>

          <div className="ip-verdict" data-tone={api.reaches ? "warn" : "ok"}>
            <p className="ip-verdict-label">Reaches the API surface</p>
            <p className="ip-verdict-value">
              <span aria-hidden="true">{api.reaches ? "!" : "✓"}</span> {api.reaches ? "Yes" : "No — internal"}
            </p>
            <p className="ip-verdict-note">
              {api.reaches
                ? `Something outside the repository could notice: ${api.via.map(moduleLabel).join(", ")}${api.nearestHops ? ` (nearest ${api.nearestHops} step${api.nearestHops === 1 ? "" : "s"} away)` : " (it is on the surface itself)"}.`
                : "No file in the application / API lane depends on it, at any distance."}
            </p>
          </div>

          <div className="ip-verdict" data-tone={tests.fileIds.length > 0 ? "ok" : "unknown"}>
            <p className="ip-verdict-label">Test files that reach it</p>
            <p className="ip-verdict-value">
              <span aria-hidden="true">{tests.fileIds.length > 0 ? "✓" : "—"}</span>{" "}
              {tests.fileIds.length > 0
                ? `${count(tests.fileIds.length)} — run these`
                : "none reach it"}
            </p>
            {tests.fileIds.length > 0 ? (
              <FileList ids={tests.fileIds} onPick={onSelect} initial={4} meta={hopOf} />
            ) : null}
            <p className="ip-verdict-note">
              By import reachability, NOT coverage — this analysis has no coverage data, and an import does
              not prove a code path is exercised.
            </p>
          </div>
        </section>

        {mode === "change" ? (
          <section className="xp-panel ip-groups" aria-labelledby="ip-groups-title">
            <h3 className="xp-title" id="ip-groups-title">
              Where the effect lands
              <span className="xp-title-note">by part of the system · pick a file to see its own impact</span>
            </h3>
            {report.byLane.length === 0 ? (
              <p className="xp-empty">Nothing depends on {facts.label}, so a change stays inside it.</p>
            ) : (
              <div className="ip-lanes">
                {report.byLane.map((group) => (
                  <div className="ip-lane" key={group.lane}>
                    <p className="ip-lane-head" title={LANE_MEANING[group.lane]}>
                      <span className="ip-lane-name">{LANE_SHORT[group.lane]}</span>
                      <span className="ip-lane-count">
                        {count(group.total)} file{group.total === 1 ? "" : "s"}
                        {group.direct > 0 ? ` · ${count(group.direct)} directly` : ""}
                      </span>
                    </p>
                    <FileList
                      ids={group.fileIds}
                      onPick={onSelect}
                      initial={5}
                      meta={(fileId) => HOP_WORDS[group.hops.get(fileId) ?? 4]}
                    />
                  </div>
                ))}
              </div>
            )}
          </section>
        ) : null}
      </div>
    </div>
  );
}

/** The tiers as one stacked bar — the share of the effect at each distance — with its key. */
function TierBar({ tiers }: { tiers: HopTiers }) {
  if (tiers.total === 0) return <p className="ip-sub">A change to it stays inside it.</p>;
  return (
    <div className="ip-bar-wrap">
      <div className="ip-bar" role="img" aria-label={tiersInWords(tiers)}>
        {tiers.tiers
          .filter((tier) => tier.fileIds.length > 0)
          .map((tier) => (
            <span
              key={tier.hops}
              className="ip-bar-seg"
              data-hops={tier.hops}
              style={{ flexGrow: tier.fileIds.length }}
              title={`${count(tier.fileIds.length)} ${HOP_WORDS[tier.hops]}`}
            />
          ))}
      </div>
      <p className="ip-bar-key">
        {tiers.tiers.map((tier) => (
          <span key={tier.hops} className="ip-bar-key-item" data-empty={tier.fileIds.length === 0}>
            <span className="ip-bar-swatch" data-hops={tier.hops} aria-hidden="true" />
            {HOP_WORDS[tier.hops]} <strong>{count(tier.fileIds.length)}</strong>
          </span>
        ))}
      </p>
    </div>
  );
}
