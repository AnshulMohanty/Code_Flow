import { useMemo, useState, type ReactNode } from "react";
import type { GraphModel } from "../lib/graphModel";
import { edgeKey, placeLabels, RADIAL_FOCUS_LABELS, radialFocus, radialLayout } from "../lib/radial";
import { areaOf } from "../lib/heroGraph";
import { moduleLabel } from "../lib/citation";
import { count } from "../lib/siteModel";

/** The design's muted hues, by AREA (package or top-level directory) — a fact from the path. */
const AREA_HUES = ["#8C4038", "#41626A", "#6B5B45", "#75505C", "#37484F", "#4F4A38", "#5C4E40", "#42504A"];

/**
 * THE RADIAL DEPENDENCY GRAPH — "THE CLOSER TO THE CENTRE, THE MORE FILES DEPEND ON IT".
 *
 * Every dot is a real module from the resolved import graph; every line is a real edge between two
 * real nodes (the model already dropped dangling ones). Nothing here is generated, sampled or
 * padded — so an empty repository draws an EMPTY state rather than a decorative graph.
 *
 * READABLE AND USABLE (2026-12-02, the owner's brief). It is drawn larger, with its caption and its
 * readout in the flow above and below it rather than floating over the dots, and with a legend that
 * says what position, colour and lines mean. HOVER previews a module's neighbourhood; CLICK focuses
 * it — only its own links stay drawn and as many neighbour names as fit are labelled, never on top of
 * each other; clicking it again or the empty board clears the focus. CTRL/⌘-CLICK or SHIFT-CLICK
 * (Shift+Enter from the keyboard) hands the module to `onOpen` — the Impact tab — and the hint under
 * the graph says so.
 *
 * The count in the caption is the FULL node count, and it says so when fewer are drawn.
 */

export interface RadialGraphProps {
  model: GraphModel;
  /** The selected module, or null. Its one-hop neighbourhood lights up. */
  selectedId: string | null;
  onSelect(fileId: string | null): void;
  /** Ctrl/⌘-click, Shift-click or Shift+Enter on a module. Omitted ⇒ those just select. */
  onOpen?(fileId: string): void;
  /** One line of facts for a module, shown in the hover tip (e.g. whole-repository import counts). */
  describe?(fileId: string): string;
  /** Extra facts about the selection, rendered under the graph. */
  readout?: string | null;
  /** Rendered above the graph. */
  caption?: string;
  /**
   * Rendered under the graph with the areas drawn (most dots first) and their colours — the
   * Explore tab passes its legend (components/GraphLegend). A prop rather than built in, so the
   * landing page, which shares this component, does not carry the legend in its bundle.
   */
  footer?: (areas: { list: ReadonlyArray<readonly [string, number]>; hueOf(area: string): string }) => ReactNode;
  /**
   * "flow" (the workbench's Explore tab): caption and readout above and below the board, a square
   * board, node hover tips; styled by workbench/explore.css. "overlay" (default — the landing page's
   * pipeline card): caption and readout float over the graph, exactly as before.
   */
  layout?: "overlay" | "flow";
  /**
   * The design's "graph easing into place". False holds every node pushed out along its own spoke
   * with the edges undrawn; flipping it to true lets CSS ease them home. Omitted ⇒ always assembled.
   */
  assembled?: boolean;
}

export function RadialGraph({
  model,
  selectedId,
  onSelect,
  onOpen,
  describe,
  readout,
  caption,
  footer,
  layout: layoutMode = "overlay",
  assembled = true,
}: RadialGraphProps) {
  const flow = layoutMode === "flow";
  // Layout follows the SELECTION only — hovering must never move a dot.
  const layout = useMemo(() => radialLayout(model, undefined, selectedId ?? null), [model, selectedId]);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const highlightId = hoverId ?? selectedId;
  const focus = useMemo(() => radialFocus(model, highlightId), [model, highlightId]);

  const areas = useMemo(() => {
    const tally = new Map<string, number>();
    for (const node of layout.nodes) tally.set(areaOf(node.id), (tally.get(areaOf(node.id)) ?? 0) + 1);
    return [...tally.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [layout]);
  const hueOfArea = useMemo(() => {
    const order = areas.map(([area]) => area);
    return (area: string) => AREA_HUES[Math.min(Math.max(0, order.indexOf(area)), AREA_HUES.length - 1)];
  }, [areas]);
  const hueOf = (id: string) => hueOfArea(areaOf(id));

  // Which nodes are named, and on which side. At rest: the layout's own (most foundational that fit).
  // Focused: the module first — always named — then its neighbours, most-imported first, as fit.
  const labelled = useMemo(() => {
    if (!highlightId) {
      return new Map(layout.nodes.filter((node) => node.labelled).map((node) => [node.id, node.labelAnchor] as const));
    }
    const centre = layout.nodes.find((node) => node.id === highlightId);
    const neighbours = layout.nodes
      .filter((node) => node.id !== highlightId && focus.nodes.has(node.id))
      .sort((a, b) => b.fanIn - a.fanIn || a.id.localeCompare(b.id));
    const hot = layout.nodes.filter((node) => focus.nodes.has(node.id));
    return placeLabels(centre ? [centre, ...neighbours] : neighbours, layout.size, RADIAL_FOCUS_LABELS, {
      obstacles: hot,
      force: highlightId,
    });
  }, [layout, highlightId, focus]);

  const [tip, setTip] = useState<{ title: string; body: string; x: number; y: number } | null>(null);

  if (model.nodes.length === 0) {
    return (
      <div className="graph-wrap" data-layout={flow ? "flow" : undefined}>
        <div className="graph-empty">
          <span>NO RESOLVED MODULES</span>
          <span>
            This run produced no dependency graph, so there is nothing to draw. The pipeline rows say
            which stage stopped.
          </span>
        </div>
      </div>
    );
  }

  const focused = highlightId !== null;
  const activate = (fileId: string, modifier: boolean) => {
    if (modifier && onOpen) {
      onOpen(fileId);
      return;
    }
    onSelect(fileId === selectedId ? null : fileId);
  };

  const svg = (
        <svg
          className="graph-svg"
          viewBox={`0 0 ${layout.size} ${layout.size}`}
          preserveAspectRatio="xMidYMid meet"
          data-focused={focused}
          data-assembled={assembled}
          role="img"
          aria-label={`Dependency graph: ${count(model.nodeCount)} modules, ${count(model.linkCount)} resolved edges. The closer a module is to the centre, the more files depend on it.`}
          onMouseLeave={() => {
            setHoverId(null);
            setTip(null);
          }}
        >
          {/* The empty board: clicking it clears the focus. */}
          <rect className="graph-bg" x={0} y={0} width={layout.size} height={layout.size} fill="transparent" onClick={() => onSelect(null)} />
          {/* Guide rings: each is a band of "how much depends on this". */}
          {layout.rings.map((radius, index) => (
            <circle key={index} className="graph-ring" cx={layout.size / 2} cy={layout.size / 2} r={radius} aria-hidden="true" />
          ))}

          {layout.edges.map((edge, index) => {
            const key = edgeKey(edge.from, edge.to);
            const hot = focus.edges.has(key);
            return (
              // Indexed: a file can import another twice (a value import and a type import), which
              // are two real edges with the same endpoints.
              <g key={`${index}:${key}`} data-hot={hot ? "true" : undefined} className="graph-edge-group">
                <path className="graph-edge" d={edge.path} pathLength={1} data-hot={hot ? "true" : undefined} />
                <path className="graph-flow" d={edge.path} aria-hidden="true" />
                <path
                  className="graph-edge-hit"
                  d={edge.path}
                  onMouseMove={(event) =>
                    setTip({
                      title: `${moduleLabel(edge.from)} → ${moduleLabel(edge.to)}`,
                      body: `${moduleLabel(edge.from)} imports ${moduleLabel(edge.to)}`,
                      x: event.clientX,
                      y: event.clientY,
                    })
                  }
                  onMouseLeave={() => setTip(null)}
                />
              </g>
            );
          })}

          {layout.nodes.map((node) => {
            const hot = focus.nodes.has(node.id);
            const isFocus = node.id === highlightId;
            const anchor = labelled.get(node.id);
            return (
              <g
                key={node.id}
                className="graph-node"
                data-hot={hot ? "true" : undefined}
                data-focus={isFocus ? "true" : undefined}
                style={
                  {
                    "--dx": `${((node.x - layout.size / 2) * (0.55 + (node.ring % 3) * 0.08)).toFixed(1)}px`,
                    "--dy": `${((node.y - layout.size / 2) * (0.55 + (node.ring % 3) * 0.08)).toFixed(1)}px`,
                    "--delay": `${(4 - node.ring) * 58}ms`,
                  } as React.CSSProperties
                }
                onClick={(event) => activate(node.id, event.metaKey || event.ctrlKey || event.shiftKey)}
                onMouseEnter={(event) => {
                  setHoverId(node.id);
                  if (!flow) return;
                  setTip({
                    title: node.id,
                    body: describe ? describe(node.id) : `${count(node.fanIn)} import it · imports ${count(node.fanOut)}`,
                    x: event.clientX,
                    y: event.clientY,
                  });
                }}
                onMouseMove={(event) => setTip((current) => (current ? { ...current, x: event.clientX, y: event.clientY } : current))}
                onMouseLeave={() => {
                  setHoverId(null);
                  setTip(null);
                }}
                role="button"
                tabIndex={0}
                aria-pressed={node.id === selectedId}
                aria-label={`${node.id} — ${count(node.fanIn)} importers, ${count(node.fanOut)} imports. Enter focuses it${onOpen ? "; Shift+Enter opens it in Impact" : ""}.`}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    activate(node.id, event.shiftKey);
                  }
                }}
              >
                <circle
                  className="graph-node-dot"
                  cx={node.x}
                  cy={node.y}
                  r={isFocus ? node.radius + 2.4 : hot ? node.radius + 1.2 : node.radius}
                  fill={isFocus ? "var(--rust)" : hueOf(node.id)}
                />
                {/* A generous invisible hit area: a 3px click target makes the graph unusable on a trackpad. */}
                <circle cx={node.x} cy={node.y} r={Math.max(10, node.radius + 6)} fill="transparent" />
                {anchor ? (
                  <text
                    className="graph-label"
                    x={anchor === "start" ? node.x + node.radius + 5 : node.x - node.radius - 5}
                    y={node.y + 4}
                    textAnchor={anchor}
                  >
                    {node.label}
                  </text>
                ) : null}
              </g>
            );
          })}
        </svg>
  );

  if (!flow) {
    // The landing page's pipeline card: the overlay layout it was designed with.
    return (
      <div className="graph-wrap">
        {caption ? <p className="graph-caption">{caption}</p> : null}
        {svg}
        {readout ? <p className="graph-readout">{readout}</p> : null}
        {tip ? (
          <span className="graph-tip" aria-hidden="true" style={{ left: tip.x, top: tip.y }}>
            {tip.title}
          </span>
        ) : null}
      </div>
    );
  }

  return (
    <div className="graph-wrap" data-layout="flow">
      {caption ? <p className="graph-caption">{caption}</p> : null}
      <div className="graph-board">{svg}</div>
      {readout ? <p className="graph-readout">{readout}</p> : null}
      {footer ? footer({ list: areas, hueOf: hueOfArea }) : null}
      {tip ? (
        <span className="graph-tip" role="tooltip" style={{ left: tip.x, top: tip.y }}>
          <span className="graph-tip-title">{tip.title}</span>
          <span className="graph-tip-body">{tip.body}</span>
        </span>
      ) : null}
    </div>
  );
}
