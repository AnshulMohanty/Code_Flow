import type { AnalysisResult } from "@codeflow/shared-types";
import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import {
  ARCHITECTURE_RULES,
  CONTAINER_LANES,
  LANE_LABELS,
  assignLanes,
  buildAdjacency,
  classifyEdges,
  downstreamCount,
  hopTieredDependents,
  type Adjacency,
  type ContainerLane,
  type LaneMap,
  type LaneMatch,
} from "../lib/architecture";
import { BOARD_H, BOARD_W, buildSystemDiagram, placeLabels, rankLanes, type SystemDiagram } from "../lib/systemDiagram";
import { edgeKey } from "../lib/radial";
import { heroLabel } from "../lib/heroGraph";
import type { GraphModel } from "../lib/graphModel";
import { citationUrl, moduleLabel } from "../lib/citation";
import { count, type SiteModel } from "../lib/siteModel";
import { duration } from "./format";
import { LaneList } from "./LaneList";
import "./system.css";

/**
 * TAB 01 — SYSTEM: the whole repository as layers, and any one module in context.
 *
 * REDESIGNED 2026-12-02 for the owner's brief: a junior developer should be able to read it cold, a
 * senior one should get real inputs from it.
 *
 *   THE BOARD   the routed C4 drawing (the design the owner kept). Each lane frame shows its most
 *               depended-on modules; "all N" opens the whole lane as a list, so every module is
 *               reachable. A CLICK selects a module and keeps only its links lit (what hover used to
 *               do, but sticky); ⌘/Ctrl- or Shift-click opens it on IMPACT. The selection and its
 *               neighbours are always placed on the board (`pinned`), wherever they rank.
 *   THE KEY     what the lanes are, what the two line styles mean, what ↯ counts — in plain words.
 *   THE CARD    the selected module: where it is, why it sits in its lane, what it imports, what
 *               imports it, how far a change to it reaches, and a link to the analysed source.
 *   THE FACTS   what a developer needs from a map: where execution starts, what is load-bearing,
 *               cycles, files nothing imports, outside packages, HTTP routes, languages, unresolved
 *               imports, tests, files by role, and the run itself. Every number is read off the
 *               result; a section with nothing in it says so instead of disappearing.
 *
 * ↯ IS THE ANALYSER'S OWN NUMBER (`metrics.perFile[].blastRadius`, transitive dependents). It equals
 * the walk the Impact tab does (checked 2026-12-02: 216/216 express, 483/483 CodeFlow, 3,000/3,000
 * sampled Kubernetes modules) and costs nothing to read, so ranking 26,727 modules no longer means
 * 26,727 graph walks on load. The walk remains the fallback for a result without metrics.
 *
 * THE VIOLATION CLASS IS OWNER-DEFINED: two rules, no others (see architecture.ts).
 */

export interface TabSystemProps {
  result: AnalysisResult;
  graph: GraphModel;
  selectedId: string | null;
  onSelect(fileId: string | null): void;
  /** ⌘/Ctrl- or Shift-click: open the module on TAB 03. */
  onOpenImpact?(fileId: string): void;
  /** The run's facts (commit, timings, cost), shown in "This run". */
  model?: SiteModel | null;
}

/** Plain one-liners for the lanes, matching the rules in architecture.ts (assignLane). */
export const LANE_PLAIN: Record<ContainerLane, string> = {
  "clients-entry": "Where things start: entry points, command-line tools, scripts, workers — and tests.",
  "edge-transport": "How requests come in: servers, routes, controllers, handlers, middleware.",
  application: "What users and callers touch: APIs, pages, views, components, hooks.",
  "domain-engine": "The core logic: services, engines, parsers. Source code with no other home lands here.",
  "data-configuration": "Data and settings: models, schemas, storage, queues and config files.",
  "platform-libraries": "Shared helpers with no business logic: utils, lib, logging, shared code.",
  unclassified: "Files no rule placed — mostly docs, assets and other non-source files.",
};

/** How many neighbours of the selection are placed on the board beside it. */
const PINNED_NEIGHBOURS = 8;

export function TabSystem({ result, graph, selectedId, onSelect, onOpenImpact, model }: TabSystemProps) {
  const roleByPath = useMemo(
    () => new Map((result.structure?.files ?? []).map((file) => [file.path, file.role as string])),
    [result],
  );
  const entryPointIds = useMemo(() => new Set((result.entryPoints ?? []).map((entry) => entry.fileId)), [result]);

  const lanes = useMemo(
    () =>
      assignLanes(
        graph.nodes.map((node) => ({ fileId: node.id, path: node.path, role: roleByPath.get(node.path) ?? node.role })),
        entryPointIds,
      ),
    [graph, roleByPath, entryPointIds],
  );
  const classified = useMemo(() => classifyEdges(graph, lanes), [graph, lanes]);
  const adjacency = useMemo(() => buildAdjacency(graph), [graph]);

  // ↯ — the analyser's stored transitive-dependent count, the graph walk only as a fallback.
  const downstream = useMemo(() => {
    const stored = new Map((result.metrics?.perFile ?? []).map((file) => [file.fileId, file.blastRadius]));
    return (fileId: string) => stored.get(fileId) ?? downstreamCount(adjacency, fileId);
  }, [result, adjacency]);

  const ranked = useMemo(() => rankLanes(lanes, downstream), [lanes, downstream]);

  const specifiers = useMemo(() => {
    // One specifier per pair; a value import wins over a type-only one (it is the one that loads).
    const map = new Map<string, { specifier?: string; typeOnly?: boolean }>();
    for (const edge of result.graph?.edges ?? []) {
      const key = edgeKey(edge.from, edge.to);
      const existing = map.get(key);
      if (!existing || (existing.typeOnly && !edge.typeOnly)) map.set(key, { specifier: edge.specifier, typeOnly: edge.typeOnly });
    }
    return map;
  }, [result]);

  const nodeIds = useMemo(() => new Set(graph.nodes.map((node) => node.id)), [graph]);
  const selected = selectedId && nodeIds.has(selectedId) ? selectedId : null;

  // The selection and its most depended-on neighbours are always on the board.
  const pinned = useMemo(() => {
    if (!selected) return undefined;
    const neighbours = [...(adjacency.imports.get(selected) ?? []), ...(adjacency.importers.get(selected) ?? [])];
    const top = [...new Set(neighbours)].sort((a, b) => downstream(b) - downstream(a) || a.localeCompare(b)).slice(0, PINNED_NEIGHBOURS);
    return new Set([selected, ...top]);
  }, [selected, adjacency, downstream]);

  const diagram = useMemo(
    () =>
      buildSystemDiagram({
        lanes,
        edges: classified.edges,
        downstream,
        ranked,
        ...(pinned ? { pinned } : {}),
        specifier: (from, to) => specifiers.get(edgeKey(from, to)),
      }),
    [lanes, classified, downstream, ranked, pinned, specifiers],
  );

  const [openLane, setOpenLane] = useState<ContainerLane | null>(null);

  // Esc clears the selection (unless a dialog — the ⌘K palette — has the key).
  useEffect(() => {
    if (!selected) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || document.querySelector("[role=dialog]")) return;
      onSelect(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected, onSelect]);

  if (graph.nodes.length === 0) {
    return (
      <div className="empty">
        <p className="empty-title">No map for this run</p>
        <p className="empty-body">
          No dependency graph was resolved, so there is nothing to lay out. The run&rsquo;s stages say where it
          stopped.
        </p>
      </div>
    );
  }

  const present: ContainerLane[] = [...CONTAINER_LANES, "unclassified" as ContainerLane].filter(
    (lane, index, all) => all.indexOf(lane) === index && (lanes.byLane.get(lane)?.length ?? 0) > 0,
  );
  const pick = (fileId: string, event?: MouseEvent) => {
    if (event && (event.metaKey || event.ctrlKey || event.shiftKey) && onOpenImpact) onOpenImpact(fileId);
    else onSelect(fileId === selected ? null : fileId);
  };

  return (
    <div className="sys">
      <p className="wb-step">
        System · how the code is layered · derived from {count(graph.linkCount)} resolved edges
      </p>
      <div className="wb-head">
        <h2 className="display display-m">{repoName(result)} — as built</h2>
        <p className="wb-head-note">
          {count(graph.nodeCount)} modules · {present.length} lanes
        </p>
      </div>

      <div className="legend sys-legend">
        <span className="legend-item">
          <span className="legend-mark" aria-hidden="true" /> control flow — imports code that does the work
        </span>
        <span className="legend-item">
          <span className="legend-mark" data-kind="data" aria-hidden="true" /> data / read — imports data, config or a shared helper
        </span>
        <span className="legend-item">
          <span className="sys-legend-blast" aria-hidden="true">
            ↯
          </span>{" "}
          files that would be affected if it changed
        </span>
        {classified.counts.violation > 0 ? (
          <span className="legend-item" style={{ color: "var(--refused)" }}>
            <span className="legend-mark" data-kind="violation" aria-hidden="true" /> breaks a layering rule (
            {count(classified.counts.violation)})
          </span>
        ) : (
          <span className="legend-item">no rule violations detected</span>
        )}
      </div>

      <SystemBoard diagram={diagram} selectedId={selected} onPick={pick} onClear={() => onSelect(null)} onOpenLane={setOpenLane} />
      {selected ? (
        <SelectionBar
          fileId={selected}
          lane={lanes.byFileId.get(selected)?.lane ?? null}
          affected={downstream(selected)}
          imports={adjacency.imports.get(selected)?.length ?? 0}
          importers={adjacency.importers.get(selected)?.length ?? 0}
          onOpenImpact={onOpenImpact ? () => onOpenImpact(selected) : undefined}
          onClear={() => onSelect(null)}
        />
      ) : null}
      <p className="sys-hint">
        {selected ? (
          <>
            Showing what <strong>{moduleLabel(selected)}</strong> connects to. Click it again or press Esc to clear ·{" "}
            <kbd>⌘</kbd>/<kbd>Ctrl</kbd>- or <kbd>Shift</kbd>-click opens a module&rsquo;s impact.
          </>
        ) : (
          <>
            Click a module to see what it connects to · <kbd>⌘</kbd>/<kbd>Ctrl</kbd>- or <kbd>Shift</kbd>-click opens
            its impact · &ldquo;all&rdquo; on a lane lists every module in it.
          </>
        )}
      </p>

      {selected ? (
        <ModuleCard
          result={result}
          graph={graph}
          fileId={selected}
          lanes={lanes}
          roleByPath={roleByPath}
          entryPointIds={entryPointIds}
          adjacency={adjacency}
          downstream={downstream}
          onSelect={(id) => onSelect(id)}
          onClose={() => onSelect(null)}
          onOpenImpact={onOpenImpact}
        />
      ) : null}

      <section className="sys-lanes" aria-label="The lanes">
        <h3 className="sys-section-title">What the lanes mean</h3>
        <div className="sys-lane-grid">
          {present.map((lane) => (
            <button
              type="button"
              key={lane}
              className="sys-lane"
              aria-expanded={openLane === lane}
              onClick={() => setOpenLane(openLane === lane ? null : lane)}
            >
              <span className="sys-lane-top">
                <span className="sys-lane-name" data-lane={lane}>
                  {LANE_LABELS[lane]}
                </span>
                <span className="sys-lane-count">{count(lanes.byLane.get(lane)?.length ?? 0)}</span>
              </span>
              <span className="sys-lane-plain">{LANE_PLAIN[lane]}</span>
            </button>
          ))}
        </div>
        {openLane ? (
          <LaneList
            title={LANE_LABELS[openLane]}
            note={LANE_PLAIN[openLane]}
            ids={ranked.get(openLane) ?? []}
            downstream={downstream}
            selectedId={selected}
            onPick={pick}
            onClose={() => setOpenLane(null)}
          />
        ) : null}
      </section>

      <DevFacts
        result={result}
        graph={graph}
        roleByPath={roleByPath}
        entryPointIds={entryPointIds}
        adjacency={adjacency}
        downstream={downstream}
        model={model ?? null}
        onPick={pick}
      />
    </div>
  );
}

// ── The board ────────────────────────────────────────────────────────────────────────────────

const LANE_HUES: Record<ContainerLane, string> = {
  "clients-entry": "#6B5B45",
  "edge-transport": "#8C4038",
  application: "#41626A",
  "domain-engine": "#37484F",
  "data-configuration": "#4F4A38",
  "platform-libraries": "#42504A",
  unclassified: "#4A423C",
};

/**
 * The routed board. Hover previews a module's links; a click keeps them (sticky) until the same
 * module, an empty part of the board or Esc clears it. Boxes are real buttons, so it is keyboard-
 * operable; ⌘/Ctrl/Shift with Enter or a click opens IMPACT.
 */
function SystemBoard({
  diagram,
  selectedId,
  onPick,
  onClear,
  onOpenLane,
}: {
  diagram: SystemDiagram;
  selectedId: string | null;
  onPick(fileId: string, event?: MouseEvent): void;
  onClear(): void;
  onOpenLane(lane: ContainerLane): void;
}) {
  const [hovered, setHovered] = useState<string | null>(null);
  const onBoard = (id: string | null) => (id && diagram.boxes.some((box) => box.id === id) ? id : null);
  // A selection is sticky: hover only previews when nothing is selected.
  const focus = onBoard(selectedId) ?? onBoard(hovered);
  const visible = useMemo(
    () => (focus ? diagram.links.filter((link) => link.from === focus || link.to === focus) : diagram.links.filter((link) => link.primary)),
    [diagram, focus],
  );
  const labels = useMemo(() => placeLabels(diagram, visible), [diagram, visible]);
  const labelByLink = new Map(labels.map((label) => [`${label.from}>${label.to}`, label]));
  const linked = new Set<string>();
  if (focus) {
    linked.add(focus);
    for (const link of visible) {
      linked.add(link.from);
      linked.add(link.to);
    }
  }
  const pct = (value: number, of: number) => `${((value / of) * 100).toFixed(3)}%`;
  const primaryCount = diagram.links.filter((link) => link.primary).length;

  return (
    <div className="sysmap-wrap">
      <div className="sysmap-scroll">
        <div
          className="sysmap"
          data-focus={focus !== null}
          onClick={(event) => {
            if (event.target === event.currentTarget && selectedId) onClear();
          }}
        >
          <svg viewBox={`0 0 ${BOARD_W} ${BOARD_H}`} preserveAspectRatio="none" aria-hidden="true" className="sysmap-svg">
            {diagram.groups.map((group) => (
              <rect key={group.lane} className="sysmap-frame" x={group.x} y={group.y} width={group.w} height={group.h} rx={4} />
            ))}
            {visible.map((link) => (
              <g key={`${link.from}>${link.to}`} className="sysmap-link" data-class={link.cls} data-isolated={focus !== null}>
                <path d={link.d} />
                <circle cx={link.head.x} cy={link.head.y} r={3} />
              </g>
            ))}
          </svg>

          {diagram.groups.map((group) => (
            <div
              key={group.lane}
              className="sysmap-group-title"
              style={{ left: pct(group.x + 10, BOARD_W), top: pct(group.y + 8, BOARD_H), width: pct(group.w - 20, BOARD_W) }}
              title={LANE_PLAIN[group.lane]}
            >
              <span>{LANE_LABELS[group.lane]}</span>
              {group.shown < group.total ? (
                <button type="button" className="sysmap-group-all" onClick={() => onOpenLane(group.lane)}>
                  {count(group.shown)} of {count(group.total)} · all
                </button>
              ) : (
                <span className="sysmap-group-meta">{count(group.total)}</span>
              )}
            </div>
          ))}

          {visible.map((link) => {
            const label = labelByLink.get(`${link.from}>${link.to}`);
            if (!label) return null;
            return (
              <span
                key={`label:${link.from}>${link.to}`}
                className="sysmap-label"
                data-class={link.cls}
                data-isolated={focus !== null}
                style={{ left: pct(label.x, BOARD_W), top: pct(label.y, BOARD_H) }}
                aria-hidden="true"
              >
                {link.label}
              </span>
            );
          })}

          {diagram.boxes.map((box) => {
            const isFocus = box.id === focus;
            const dimmed = focus !== null && !linked.has(box.id);
            return (
              <button
                type="button"
                key={box.id}
                className="sysmap-box"
                data-focus={isFocus}
                data-dim={dimmed}
                data-selected={box.id === selectedId}
                aria-pressed={box.id === selectedId}
                style={{
                  left: pct(box.x, BOARD_W),
                  top: pct(box.y, BOARD_H),
                  width: pct(box.w, BOARD_W),
                  height: pct(box.h, BOARD_H),
                  borderLeftColor: LANE_HUES[box.lane],
                }}
                onMouseEnter={() => setHovered(box.id)}
                onMouseLeave={() => setHovered(null)}
                onClick={(event) => onPick(box.id, event)}
                title={`${box.id} — ${count(box.downstream)} files affected if it changed`}
                aria-label={`${box.id}: ${count(box.downstream)} files affected if it changed. Select to show its links.`}
              >
                <span className="sysmap-box-top">
                  <span className="sysmap-box-name">{heroLabel(box.id)}</span>
                  <span className="sysmap-box-blast" data-heavy={box.downstream >= 12}>
                    ↯{count(box.downstream)}
                  </span>
                </span>
                {/* The box clips from the LEFT (direction: rtl keeps the file name visible); the LRM
                    marks keep the path itself left-to-right, or a leading dot jumps to the end. */}
                <span className="sysmap-box-sub">{`‎${box.id}‎`}</span>
              </button>
            );
          })}
        </div>
      </div>
      <p className="sysmap-notes">
        <span>
          {focus
            ? `${count(visible.length)} link${visible.length === 1 ? "" : "s"} of ${heroLabel(focus)} among the modules on the board`
            : `${count(primaryCount)} of ${count(diagram.candidateCount)} links between the modules on the board are drawn`}
        </span>
        <span>labels are the import as written in the code</span>
      </p>
    </div>
  );
}

// ── The selected module ──────────────────────────────────────────────────────────────────────

/**
 * The selection, always in sight: it sits under the board and sticks to the bottom of the screen
 * while the board is in view, so a click on a module answers at once even when the board fills the
 * screen. "Details" scrolls to the full card below.
 */
function SelectionBar({
  fileId,
  lane,
  affected,
  imports,
  importers,
  onOpenImpact,
  onClear,
}: {
  fileId: string;
  lane: ContainerLane | null;
  affected: number;
  imports: number;
  importers: number;
  onOpenImpact?: () => void;
  onClear(): void;
}) {
  const reduce = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  return (
    <div className="sys-selbar" role="status" aria-live="polite">
      <span className="sys-selbar-name" title={fileId}>
        {moduleLabel(fileId)}
      </span>
      {lane ? <span className="sys-selbar-lane">{LANE_LABELS[lane].toLowerCase()}</span> : null}
      <span className="sys-selbar-fact">
        <strong>↯ {count(affected)}</strong> affected
      </span>
      <span className="sys-selbar-fact">
        imports <strong>{count(imports)}</strong> · imported by <strong>{count(importers)}</strong>
      </span>
      <span className="sys-selbar-actions">
        <button
          type="button"
          className="link-btn"
          onClick={() => document.getElementById("sys-card")?.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" })}
        >
          details ↓
        </button>
        {onOpenImpact ? (
          <button type="button" className="btn btn-ghost" onClick={onOpenImpact}>
            Open impact →
          </button>
        ) : null}
        <button type="button" className="btn btn-ghost" onClick={onClear} aria-label="Clear the selection">
          ✕
        </button>
      </span>
    </div>
  );
}

const LIST_PREVIEW = 10;
const LIST_MAX = 400;

function ModuleCard({
  result,
  graph,
  fileId,
  lanes,
  roleByPath,
  entryPointIds,
  adjacency,
  downstream,
  onSelect,
  onClose,
  onOpenImpact,
}: {
  result: AnalysisResult;
  graph: GraphModel;
  fileId: string;
  lanes: LaneMap;
  roleByPath: Map<string, string>;
  entryPointIds: ReadonlySet<string>;
  adjacency: Adjacency;
  downstream(fileId: string): number;
  onSelect(fileId: string): void;
  onClose(): void;
  onOpenImpact?(fileId: string): void;
}) {
  // Narrow screens have no board: a module picked from a lane list lower down the page would open
  // its card above, out of sight — so the card scrolls itself into view there.
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia?.("(max-width: 900px)").matches) return;
    document.getElementById("sys-card")?.scrollIntoView({ block: "start" });
  }, [fileId]);
  const node = graph.nodes.find((candidate) => candidate.id === fileId);
  const file = result.graph?.nodes.find((candidate) => candidate.id === fileId);
  const assignment = lanes.byFileId.get(fileId);
  const imports = adjacency.imports.get(fileId) ?? [];
  const importers = adjacency.importers.get(fileId) ?? [];
  const tiers = hopTieredDependents(adjacency, fileId);
  const affected = downstream(fileId);
  const source = citationUrl({ fileId }, { repository: result.repository, commitSha: result.commitSha ?? null });
  const role = roleByPath.get(node?.path ?? fileId) ?? node?.role ?? "unknown";
  const inCycle = (result.metrics?.cycles ?? []).some((cycle) => cycle.files.includes(fileId));

  return (
    <section className="sys-card" id="sys-card" aria-label={`Module ${fileId}`}>
      <header className="sys-card-head">
        <div className="sys-card-title">
          <h3 className="display">{moduleLabel(fileId)}</h3>
          <p className="sys-card-path">
            {fileId}
            {source ? (
              <>
                {" · "}
                <a href={source} target="_blank" rel="noreferrer">
                  view source ↗
                </a>
              </>
            ) : null}
          </p>
        </div>
        <div className="sys-card-actions">
          {onOpenImpact ? (
            <button type="button" className="btn btn-ghost" onClick={() => onOpenImpact(fileId)}>
              Open impact →
            </button>
          ) : null}
          <button type="button" className="btn btn-ghost" onClick={onClose} aria-label="Clear the selection">
            ✕
          </button>
        </div>
      </header>

      <dl className="sys-card-facts">
        <div>
          <dt>lane</dt>
          <dd>
            {assignment ? LANE_LABELS[assignment.lane].toLowerCase() : "—"}
            {assignment ? <span className="sys-dim"> · {describeMatch(assignment.matchedBy)}</span> : null}
          </dd>
        </div>
        <div>
          <dt>role</dt>
          <dd>{role}</dd>
        </div>
        {file?.language && file.language !== "Unknown" ? (
          <div>
            <dt>language</dt>
            <dd>{file.language}</dd>
          </div>
        ) : null}
        <div>
          <dt>lines of code</dt>
          <dd>{count(node?.loc ?? file?.lines ?? 0)}</dd>
        </div>
        {file?.symbolCount !== undefined ? (
          <div>
            <dt>functions &amp; classes</dt>
            <dd>{count(file.symbolCount)}</dd>
          </div>
        ) : null}
        <div>
          <dt>entry point</dt>
          <dd>{entryPointIds.has(fileId) ? "yes — execution can start here" : "no"}</dd>
        </div>
        {inCycle ? (
          <div>
            <dt>cycle</dt>
            <dd className="sys-warn">part of a circular import</dd>
          </div>
        ) : null}
      </dl>

      <div className="sys-reach">
        <p className="sys-reach-big">
          <span className="sys-reach-num">↯ {count(affected)}</span>{" "}
          {affected === 1 ? "file would be affected if this changed" : "files would be affected if this changed"}
        </p>
        {affected > 0 ? (
          <p className="sys-reach-tiers">
            {tiers.tiers.map((tier) => (
              <span key={tier.hops}>
                {tier.hops === 4 ? "4+ hops" : `${tier.hops} hop${tier.hops === 1 ? "" : "s"}`} <strong>{count(tier.fileIds.length)}</strong>
              </span>
            ))}
          </p>
        ) : (
          <p className="sys-reach-tiers">Nothing imports it, directly or indirectly.</p>
        )}
      </div>

      <div className="sys-card-lists">
        <LinkList title="It imports" ids={imports} downstream={downstream} onSelect={onSelect} empty="nothing in this repository" />
        <LinkList title="Imported by" ids={importers} downstream={downstream} onSelect={onSelect} empty="nothing in this repository" />
      </div>
    </section>
  );
}

function LinkList({
  title,
  ids,
  downstream,
  onSelect,
  empty,
}: {
  title: string;
  ids: readonly string[];
  downstream(fileId: string): number;
  onSelect(fileId: string): void;
  empty: string;
}) {
  const [all, setAll] = useState(false);
  const sorted = useMemo(() => [...ids].sort((a, b) => downstream(b) - downstream(a) || a.localeCompare(b)), [ids, downstream]);
  const shown = all ? sorted.slice(0, LIST_MAX) : sorted.slice(0, LIST_PREVIEW);
  return (
    <div className="sys-list">
      <p className="sys-list-title">
        {title} <span className="sys-dim">{count(ids.length)}</span>
      </p>
      {ids.length === 0 ? (
        <p className="sys-dim sys-list-empty">{empty}</p>
      ) : (
        <ul className="sys-list-items" data-all={all}>
          {shown.map((id) => (
            <li key={id}>
              <button type="button" onClick={() => onSelect(id)} title={id}>
                <span className="sys-list-name">{moduleLabel(id)}</span>
                <span className="sys-list-meta">↯{count(downstream(id))}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {sorted.length > LIST_PREVIEW ? (
        <button type="button" className="link-btn sys-list-more" onClick={() => setAll(!all)}>
          {all
            ? "show fewer"
            : `show all ${count(sorted.length)}${sorted.length > LIST_MAX ? ` (first ${count(LIST_MAX)})` : ""}`}
        </button>
      ) : null}
    </div>
  );
}

// ── What a developer needs from the map ──────────────────────────────────────────────────────

const FACT_PREVIEW = 6;

function DevFacts({
  result,
  graph,
  roleByPath,
  entryPointIds,
  adjacency,
  downstream,
  model,
  onPick,
}: {
  result: AnalysisResult;
  graph: GraphModel;
  roleByPath: Map<string, string>;
  entryPointIds: ReadonlySet<string>;
  adjacency: Adjacency;
  downstream(fileId: string): number;
  model: SiteModel | null;
  onPick(fileId: string, event?: MouseEvent): void;
}) {
  const facts = useMemo(() => {
    const roleOf = (id: string, path: string) => roleByPath.get(path) ?? roleByPath.get(id);
    const nodes = graph.nodes;
    const loadBearing = [...nodes]
      .map((node) => ({ id: node.id, n: downstream(node.id) }))
      .filter((entry) => entry.n > 0)
      .sort((a, b) => b.n - a.n || a.id.localeCompare(b.id))
      .slice(0, 8);
    const orphans = nodes
      .filter(
        (node) =>
          roleOf(node.id, node.path) === "source" &&
          !entryPointIds.has(node.id) &&
          (adjacency.importers.get(node.id)?.length ?? 0) === 0,
      )
      .sort((a, b) => b.loc - a.loc || a.id.localeCompare(b.id));
    const languages = new Map<string, number>();
    for (const file of result.graph?.nodes ?? []) {
      if (!file.language || file.language === "Unknown") continue;
      languages.set(file.language, (languages.get(file.language) ?? 0) + 1);
    }
    const roles = new Map<string, number>();
    for (const file of result.structure?.files ?? []) roles.set(file.role, (roles.get(file.role) ?? 0) + 1);
    const testDirs = new Map<string, number>();
    for (const file of result.structure?.files ?? []) {
      if (file.role !== "test") continue;
      const dir = file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : ".";
      testDirs.set(dir, (testDirs.get(dir) ?? 0) + 1);
    }
    return {
      loadBearing,
      orphans,
      languages: [...languages.entries()].sort((a, b) => b[1] - a[1]),
      roles: [...roles.entries()].sort((a, b) => b[1] - a[1]),
      tests: roles.get("test") ?? 0,
      testDirs: [...testDirs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4),
    };
  }, [graph, result, roleByPath, entryPointIds, adjacency, downstream]);

  const entries = result.entryPoints ?? [];
  const cycles = result.metrics?.cycles ?? [];
  const externals = result.graph?.resolution.externalModules ?? [];
  // Routes declared in test files are real code but not the service's surface (express: 1,338
  // routes found, most of them in its tests and examples' tests) — listed apart, counted honestly.
  const allRoutes = result.graph?.routes ?? [];
  const routes = allRoutes.filter((route) => roleByPath.get(route.fileId) !== "test");
  const testRoutes = allRoutes.length - routes.length;
  const unresolved = result.graph?.resolution.unresolvedImports ?? [];
  const linkTo = (fileId: string, line?: number) =>
    citationUrl({ fileId, ...(line !== undefined ? { startLine: line } : {}) }, { repository: result.repository, commitSha: result.commitSha ?? null });
  const maxLanguage = facts.languages[0]?.[1] ?? 1;

  return (
    <section className="sys-facts" aria-label="What the map says">
      <h3 className="sys-section-title">What the map says</h3>
      <div className="sys-fact-grid">
        <Fact title="Start here" value={entries.length} note="Files where execution begins — a main, a server, a CLI, a package root.">
          <ModuleRows ids={entries.map((entry) => entry.fileId)} meta={(id) => entries.find((entry) => entry.fileId === id)?.reason ?? ""} onPick={onPick} />
        </Fact>

        <Fact title="Load-bearing" note="The modules the most files depend on (↯ = files affected by a change). Change these carefully.">
          <ModuleRows ids={facts.loadBearing.map((entry) => entry.id)} meta={(id) => `↯${count(downstream(id))}`} onPick={onPick} />
        </Fact>

        <Fact title="Circular imports" value={cycles.length} note={cycles.length ? "Files that import each other in a loop — a change anywhere in a loop can reach all of it." : "None — no file imports itself back through others."}>
          {cycles.slice(0, 4).map((cycle, index) => (
            <p className="sys-cycle" key={index}>
              {cycle.files.slice(0, 5).map((id, step) => (
                <span key={id}>
                  {step > 0 ? <span className="sys-dim"> → </span> : null}
                  <button type="button" className="sys-inline" onClick={(event) => onPick(id, event)} title={id}>
                    {moduleLabel(id)}
                  </button>
                </span>
              ))}
              {cycle.files.length > 5 ? <span className="sys-dim"> → … {count(cycle.files.length - 5)} more</span> : <span className="sys-dim"> → ↺</span>}
            </p>
          ))}
          {cycles.length > 4 ? <p className="sys-dim sys-fact-more">+ {count(cycles.length - 4)} more loops</p> : null}
        </Fact>

        <Fact
          title="Nothing imports these"
          value={facts.orphans.length}
          note="Source files no other file imports and that are not entry points. Worth a look — not proof they are unused (a framework may load them by name)."
        >
          <ModuleRows ids={facts.orphans.map((node) => node.id)} meta={(id) => `${count(graph.nodes.find((node) => node.id === id)?.loc ?? 0)} LOC`} onPick={onPick} />
        </Fact>

        <Fact title="Outside packages" value={externals.length} note="Libraries and built-ins the code imports from outside the repository.">
          <p className="sys-chips">
            {externals.slice(0, 24).map((name) => (
              <span className="sys-chip" key={name}>
                {name}
              </span>
            ))}
            {externals.length > 24 ? <span className="sys-chip-more">+ {count(externals.length - 24)} more</span> : null}
          </p>
        </Fact>

        <Fact
          title="HTTP routes"
          value={routes.length}
          note={
            routes.length
              ? `Endpoints found in the code, exactly as written${testRoutes ? ` — plus ${count(testRoutes)} declared in test files` : ""}.`
              : testRoutes
                ? `None outside the tests (${count(testRoutes)} declared in test files).`
                : "None found (Express, Flask and FastAPI routes are recognised)."
          }
        >
          {routes.length ? (
            <ul className="sys-routes">
              {routes.slice(0, 8).map((route) => {
                const href = linkTo(route.fileId, route.line);
                return (
                  <li key={`${route.fileId}:${route.line}:${route.method}:${route.path}`}>
                    <span className="sys-route-method">{route.method}</span>
                    <span className="sys-route-path">{route.path}</span>
                    {href ? (
                      <a className="sys-dim" href={href} target="_blank" rel="noreferrer" title={`${route.fileId}:${route.line}`}>
                        {moduleLabel(route.fileId)}:{route.line}
                      </a>
                    ) : (
                      <span className="sys-dim">
                        {moduleLabel(route.fileId)}:{route.line}
                      </span>
                    )}
                  </li>
                );
              })}
              {routes.length > 8 ? <li className="sys-dim">+ {count(routes.length - 8)} more</li> : null}
            </ul>
          ) : null}
        </Fact>

        <Fact title="Languages" value={facts.languages.length} note="Files the parser read, by language.">
          <ul className="sys-bars">
            {facts.languages.slice(0, 6).map(([language, files]) => (
              <li key={language}>
                <span className="sys-bar-label">{language}</span>
                <span className="sys-bar" aria-hidden="true">
                  <span style={{ width: `${Math.max(3, (files / maxLanguage) * 100)}%` }} />
                </span>
                <span className="sys-bar-num">{count(files)}</span>
              </li>
            ))}
          </ul>
        </Fact>

        <Fact title="Unresolved imports" value={unresolved.length} note={unresolved.length ? "Relative imports that point at no file in the repository — often generated code or a file that is not committed." : "None — every relative import resolved to a real file."}>
          {unresolved.slice(0, 5).map((entry) => (
            <p className="sys-unresolved" key={`${entry.from}>${entry.specifier}`}>
              <button type="button" className="sys-inline" onClick={(event) => onPick(entry.from, event)} title={entry.from}>
                {moduleLabel(entry.from)}
              </button>
              <span className="sys-dim"> imports </span>
              <code>{entry.specifier}</code>
            </p>
          ))}
          {unresolved.length > 5 ? <p className="sys-dim sys-fact-more">+ {count(unresolved.length - 5)} more</p> : null}
        </Fact>

        <Fact title="Tests" value={facts.tests} note={facts.tests ? "Test files, and where most of them live." : "No test files found by the parser."}>
          <ul className="sys-bars">
            {facts.testDirs.map(([dir, files]) => (
              <li key={dir}>
                <span className="sys-bar-label" title={dir}>
                  {dir}
                </span>
                <span className="sys-bar-num">{count(files)}</span>
              </li>
            ))}
          </ul>
        </Fact>

        <Fact title="Files by role" value={facts.roles.reduce((sum, [, n]) => sum + n, 0)} valueLabel="files" note="The parser's own classification of every file — no model involved, available on every run.">
          <p className="sys-chips">
            {facts.roles.map(([role, files]) => (
              <span className="sys-chip" key={role}>
                {role} <strong>{count(files)}</strong>
              </span>
            ))}
          </p>
        </Fact>

        <RunFact result={result} model={model} />
      </div>
    </section>
  );
}

function Fact({ title, value, valueLabel, note, children }: { title: string; value?: number; valueLabel?: string; note: string; children?: ReactNode }) {
  return (
    <article className="sys-fact">
      <header className="sys-fact-head">
        <h4>{title}</h4>
        {value !== undefined ? (
          <p className="sys-fact-value">
            {count(value)}
            {valueLabel ? <span className="sys-dim"> {valueLabel}</span> : null}
          </p>
        ) : null}
      </header>
      <p className="sys-fact-note">{note}</p>
      {children}
    </article>
  );
}

function ModuleRows({ ids, meta, onPick }: { ids: readonly string[]; meta(id: string): string; onPick(fileId: string, event?: MouseEvent): void }) {
  const [all, setAll] = useState(false);
  const shown = all ? ids.slice(0, LIST_MAX) : ids.slice(0, FACT_PREVIEW);
  if (ids.length === 0) return null;
  return (
    <>
      <ul className="sys-rows">
        {shown.map((id) => (
          <li key={id}>
            <button type="button" onClick={(event) => onPick(id, event)} title={id}>
              <span className="sys-list-name">{moduleLabel(id)}</span>
              <span className="sys-list-meta">{meta(id)}</span>
            </button>
          </li>
        ))}
      </ul>
      {ids.length > FACT_PREVIEW ? (
        <button type="button" className="link-btn sys-fact-more" onClick={() => setAll(!all)}>
          {all ? "show fewer" : `show all ${count(ids.length)}`}
        </button>
      ) : null}
    </>
  );
}

function RunFact({ result, model }: { result: AnalysisResult; model: SiteModel | null }) {
  const commit = result.commitSha && /^[0-9a-f]{7,40}$/.test(result.commitSha) ? result.commitSha : null;
  const tree =
    commit && result.repository.provider === "github" && result.repository.owner
      ? `https://github.com/${encodeURIComponent(result.repository.owner)}/${encodeURIComponent(result.repository.name)}/tree/${commit}`
      : null;
  const stages = result.pipeline?.stages ?? [];
  const mapMs = stages.filter((stage) => stage.kind === "deterministic" && stage.durationMs !== undefined).reduce((sum, stage) => sum + (stage.durationMs ?? 0), 0);
  const aiMs = stages.filter((stage) => stage.kind === "ai" && stage.status === "completed" && stage.durationMs !== undefined).reduce((sum, stage) => sum + (stage.durationMs ?? 0), 0);
  const cost = model?.numbers.costPerIndex;
  const ai = Boolean(result.ai?.synthesis || result.ai?.rag);
  return (
    <article className="sys-fact">
      <header className="sys-fact-head">
        <h4>This run</h4>
      </header>
      <dl className="sys-run">
        <div>
          <dt>commit</dt>
          <dd>
            {commit ? (
              tree ? (
                <a href={tree} target="_blank" rel="noreferrer">
                  {commit.slice(0, 7)} ↗
                </a>
              ) : (
                commit.slice(0, 7)
              )
            ) : (
              (result.commitSha ?? "—")
            )}
          </dd>
        </div>
        <div>
          <dt>analysed</dt>
          <dd>{result.createdAt ? new Date(result.createdAt).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "—"}</dd>
        </div>
        <div>
          <dt>map built in</dt>
          <dd>{mapMs > 0 ? duration(mapMs) : "—"}</dd>
        </div>
        <div>
          <dt>AI</dt>
          <dd>{ai ? `guide${result.ai?.rag ? " + Q&A" : ""}${aiMs > 0 ? ` · ${duration(aiMs)}` : ""}` : "not used — map only"}</dd>
        </div>
        {cost && cost.value !== null ? (
          <div>
            <dt>AI cost</dt>
            <dd>
              ${cost.value.toFixed(4)} {cost.measured === false ? "estimated" : "measured"}
            </dd>
          </div>
        ) : null}
      </dl>
    </article>
  );
}

/** The human form of a lane match. This is what makes the assignment auditable rather than magic. */
export function describeMatch(match: LaneMatch): string {
  switch (match.kind) {
    case "role":
      return `role: ${match.detail}`;
    case "entry-point":
      return "detected entry point";
    case "path-token":
      return `folder /${match.detail}/`;
    case "default-source":
      return "source with no lane folder — core logic by default";
    case "unclassified":
      return "no rule placed it";
  }
}

function repoName(result: AnalysisResult): string {
  const repo = result.repository;
  return repo.owner ? `${repo.owner}/${repo.name}` : repo.name;
}
