import type { GraphModel, GraphModelNode } from "./graphModel";
import { heroLabel } from "./heroGraph";

/**
 * RADIAL LAYOUT — "RINGS = HOW FOUNDATIONAL" (V3-FINAL).
 *
 * THE ONE IDEA the design's caption states, and the layout has to earn it: a module's DISTANCE FROM
 * THE CENTRE is how foundational it is. Foundational means "much depends on it" — high fan-in — so
 * the most-depended-upon modules sit at the middle and leaves sit on the rim. That makes the picture
 * answer a question at a glance ("what is load-bearing here?") instead of being a hairball.
 *
 * WHY NOT A FORCE SIMULATION. The previous UI used `react-force-graph-2d`, which produces a
 * physically pleasing layout — but its positions are NON-DETERMINISTIC and encode nothing: two loads
 * of the same repository give two different pictures, and neither says which module is foundational.
 * A radial layout is a pure function of the graph, so the same analysis always draws the same map and
 * a reader can compare two runs. Reproducibility is worth more here than prettiness, and dropping the
 * dependency took ~90 kB of canvas + physics out of the bundle.
 *
 * DETERMINISM, precisely: ring by fan-in RANK (not raw fan-in, so one enormous hub cannot flatten
 * every other ring), angle by position in a stably-sorted order within the ring. No RNG, no clock,
 * no iteration-order dependence.
 */

export interface RadialNode {
  id: string;
  label: string;
  /** 0 = centre ring. */
  ring: number;
  /** Radians. */
  angle: number;
  x: number;
  y: number;
  /** Dot radius, from fan-in — so the two encodings agree rather than competing. */
  radius: number;
  fanIn: number;
  fanOut: number;
  role: string;
  /** Shown as a text label. Only the most foundational few get one; the rest would be unreadable. */
  labelled: boolean;
  /** Which side of the dot the label sits on: outward from the centre, so labels fan out. */
  labelAnchor: "start" | "end";
}

export interface RadialEdge {
  from: string;
  to: string;
  /** Path from `from` to `to`, curved toward the centre so bundles read as flows. */
  path: string;
}

export interface RadialLayout {
  nodes: RadialNode[];
  edges: RadialEdge[];
  /** Ring radii, for drawing the guide circles. */
  rings: number[];
  /** Layout box; the SVG uses this as its viewBox. */
  size: number;
}

/** Rings, including the centre. More than this and the outer rings crowd. */
export const RADIAL_RINGS = 5;
/** How many nodes get a text label. The most foundational ones that have room — the rest are dots. */
export const RADIAL_LABELS = 12;
/** Labels while a module is focused: the module and as many neighbours as fit. */
export const RADIAL_FOCUS_LABELS = 16;
/** Nodes drawn. Beyond this the picture stops being readable; the count shown is always the FULL
 *  one, so "31 modules" never becomes "31 modules, some of which we drew". */
export const RADIAL_MAX_NODES = 64;
/** At most this many of a focused module's direct neighbours are swapped in beside it. */
export const RADIAL_FOCUS_NEIGHBOURS = 24;

/**
 * `focus` (the selected module) is always drawn, with up to RADIAL_FOCUS_NEIGHBOURS of its direct
 * neighbours, in place of the lowest-ranked nodes. On a repository larger than the cap (Kubernetes:
 * 26,558 files) that is what makes ANY module reachable in the picture: find it in the list, and the
 * graph shows it in its neighbourhood. Without a focus, or when everything fits, nothing changes.
 */
export function radialLayout(model: GraphModel, size = 560, focus: string | null = null): RadialLayout {
  const centre = size / 2;
  const maxRadius = centre * 0.86;

  const { fanIn, fanOut, ranked, neighbours } = graphIndex(model);
  const drawn = pickDrawn(ranked, neighbours, focus);

  // Ring by RANK. Rank rather than raw fan-in because one hub with 200 importers would otherwise put
  // every other module on the rim and the rings would encode nothing. Ring k takes a share
  // proportional to k+1: an outer ring has more circumference, so equal bands would crowd the
  // centre into one blot and leave the rim sparse.
  const weightSum = (RADIAL_RINGS * (RADIAL_RINGS + 1)) / 2;
  const byRing = new Map<number, GraphModelNode[]>();
  let cursor = 0;
  for (let ring = 0; ring < RADIAL_RINGS && cursor < drawn.length; ring++) {
    const size = ring === RADIAL_RINGS - 1 ? drawn.length - cursor : Math.max(1, Math.round((drawn.length * (ring + 1)) / weightSum));
    byRing.set(ring, drawn.slice(cursor, cursor + size));
    cursor += size;
  }

  const nodes: RadialNode[] = [];
  const position = new Map<string, { x: number; y: number }>();

  for (const [ring, members] of [...byRing.entries()].sort((a, b) => a[0] - b[0])) {
    // The centre ring sits at a small non-zero radius: stacking several nodes at the exact centre
    // would overlap them into one dot and lose the thing the middle is meant to show.
    const radius = ringRadius(ring, maxRadius);
    members.forEach((node, index) => {
      // A per-ring angular offset so adjacent rings do not line up into visual spokes.
      const angle = (index / members.length) * Math.PI * 2 - Math.PI / 2 + ring * 0.35;
      const x = centre + Math.cos(angle) * radius;
      const y = centre + Math.sin(angle) * radius;
      position.set(node.id, { x, y });
      const inbound = fanIn.get(node.id) ?? 0;
      nodes.push({
        id: node.id,
        label: heroLabel(node.path),
        ring,
        angle,
        x,
        y,
        radius: 4 + Math.min(6, Math.sqrt(inbound) * 1.6),
        fanIn: inbound,
        fanOut: fanOut.get(node.id) ?? 0,
        role: node.role,
        labelled: false,
        labelAnchor: Math.cos(angle) >= 0 ? "start" : "end",
      });
    });
  }

  // Labels: the most foundational nodes, in rank order, each only if its label box clears every
  // label already placed — a pile of overlapping names in the centre reads as nothing at all.
  for (const [id, anchor] of placeLabels(nodes, size, RADIAL_LABELS, { obstacles: nodes })) {
    const node = nodes.find((candidate) => candidate.id === id);
    if (node) {
      node.labelled = true;
      node.labelAnchor = anchor;
    }
  }

  const drawnIds = new Set(nodes.map((node) => node.id));
  const edges: RadialEdge[] = model.links
    .filter((link) => drawnIds.has(link.source) && drawnIds.has(link.target))
    .map((link) => {
      const from = position.get(link.source)!;
      const to = position.get(link.target)!;
      // A quadratic curve whose control point is pulled toward the centre. Straight chords across a
      // radial layout cross each other into noise; curving inward makes bundles of edges that share
      // a destination read as one flow, which is the shape a dependency graph actually has.
      const midX = (from.x + to.x) / 2;
      const midY = (from.y + to.y) / 2;
      const controlX = midX + (centre - midX) * 0.45;
      const controlY = midY + (centre - midY) * 0.45;
      return {
        from: link.source,
        to: link.target,
        path: `M${round(from.x)},${round(from.y)} Q${round(controlX)},${round(controlY)} ${round(to.x)},${round(to.y)}`,
      };
    });

  const rings = [...byRing.keys()].map((ring) => ringRadius(ring, maxRadius));

  return { nodes, edges, rings, size };
}

/**
 * Which of `candidates` get a text label, in the order given: each one only if its label box clears
 * every label already placed (and the board's edge). Used for the resting labels (most foundational
 * first) and for a focused module (the module first, then its neighbours) — so focusing a hub with
 * thirty neighbours labels the ones that fit instead of printing thirty names on top of each other.
 */
export function placeLabels(
  candidates: readonly RadialNode[],
  size: number,
  max: number,
  options: { obstacles?: readonly RadialNode[]; force?: string | null } = {},
): Map<string, "start" | "end"> {
  const boxes: Array<{ left: number; right: number; top: number; bottom: number }> = [];
  const placed = new Map<string, "start" | "end">();
  const obstacles = options.obstacles ?? [];
  // Layout units: the graph's labels are 13px Martian Mono, ~8.6 units a character; a line is ~16
  // units tall around the dot's centre line (the text sits on node.y + 4).
  const boxFor = (node: RadialNode, anchor: "start" | "end") => {
    const w = node.label.length * 8.6 + 4;
    const left = anchor === "start" ? node.x + node.radius + 5 : node.x - node.radius - 5 - w;
    return { left, right: left + w, top: node.y - 11, bottom: node.y + 5 };
  };
  const hitsDot = (box: { left: number; right: number; top: number; bottom: number }, self: string) =>
    obstacles.some((other) => {
      if (other.id === self) return false;
      const nearX = Math.max(box.left, Math.min(other.x, box.right));
      const nearY = Math.max(box.top, Math.min(other.y, box.bottom));
      return (other.x - nearX) ** 2 + (other.y - nearY) ** 2 < (other.radius + 2) ** 2;
    });
  const clear = (box: { left: number; right: number; top: number; bottom: number }, self: string) =>
    box.left > 2 &&
    box.right < size - 2 &&
    boxes.every((other) => box.right + 6 < other.left || box.left > other.right + 6 || box.bottom + 2 < other.top || box.top > other.bottom + 2) &&
    !hitsDot(box, self);

  for (const node of candidates) {
    if (placed.size >= max) break;
    const opposite: "start" | "end" = node.labelAnchor === "start" ? "end" : "start";
    // The side facing outward first; the other side when it does not fit (a node near the rim).
    const sides: Array<"start" | "end"> = [node.labelAnchor, opposite];
    const anchor = sides.find((side) => clear(boxFor(node, side), node.id));
    if (anchor) {
      boxes.push(boxFor(node, anchor));
      placed.set(node.id, anchor);
    } else if (node.id === options.force) {
      // The focused module is always named, on whichever side has more room.
      const side: "start" | "end" = node.x > size / 2 ? "end" : "start";
      boxes.push(boxFor(node, side));
      placed.set(node.id, side);
    }
  }
  return placed;
}

/** Ring 0 sits off the exact centre so its few nodes do not stack into one dot. */
function ringRadius(ring: number, maxRadius: number): number {
  return ring === 0 ? maxRadius * 0.17 : maxRadius * (0.17 + (0.83 * ring) / (RADIAL_RINGS - 1));
}

/** One decimal. Keeps the emitted path short and — more usefully — byte-identical across runs. */
function round(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Which nodes and edges light up when one module is selected: the module, everything that imports it,
 * and everything it imports. One hop, deliberately — a transitive highlight on a central module
 * lights the whole graph and tells a reader nothing.
 */
export function radialFocus(model: GraphModel, fileId: string | null): { nodes: Set<string>; edges: Set<string> } {
  if (!fileId) return { nodes: new Set(), edges: new Set() };
  const nodes = new Set<string>([fileId]);
  const edges = new Set<string>();
  // From the per-model index: the module's own links, not a pass over every link in the repository
  // (this runs on every hover).
  for (const link of graphIndex(model).links.get(fileId) ?? []) {
    nodes.add(link.source);
    nodes.add(link.target);
    edges.add(edgeKey(link.source, link.target));
  }
  return { nodes, edges };
}

/**
 * Separator for the edge key. NUL, because it is the one character a repo-relative POSIX path cannot
 * contain -- so `a|b` and `a` + `|b` can never collide into the same key and light the wrong edge.
 *
 * Built with `String.fromCharCode(0)` rather than embedded as a literal control byte. A raw 0x00 in
 * the source makes every tool treat the file as BINARY -- grep skips it, a diff refuses to show it,
 * and a copy-paste can silently drop the byte. That exact mistake was in the observability tracer
 * and was fixed the same way; this avoids repeating it.
 */
const EDGE_KEY_SEPARATOR = String.fromCharCode(0);

export function edgeKey(from: string, to: string): string {
  return `${from}${EDGE_KEY_SEPARATOR}${to}`;
}

interface GraphIndex {
  fanIn: Map<string, number>;
  fanOut: Map<string, number>;
  /** Most foundational first; ties by file id, so every position is identical across runs. */
  ranked: GraphModelNode[];
  /** Direct neighbours (either direction) per module, and the links touching it. */
  neighbours: Map<string, Set<string>>;
  links: Map<string, GraphModel["links"]>;
}

const GRAPH_INDEX = new WeakMap<GraphModel, GraphIndex>();

/**
 * Fan-in/out, the ranking and a neighbour index — computed ONCE per model (2026-12-02). They used to
 * be rebuilt on every focus: on Kubernetes (26,727 modules, 77,119 links) that was a full sort and two
 * passes over every link per click, and focusing a module at a phone's CPU speed took 184 ms.
 */
function graphIndex(model: GraphModel): GraphIndex {
  const cached = GRAPH_INDEX.get(model);
  if (cached) return cached;
  const fanIn = new Map<string, number>();
  const fanOut = new Map<string, number>();
  const neighbours = new Map<string, Set<string>>();
  const links = new Map<string, GraphModel["links"]>();
  for (const node of model.nodes) {
    fanIn.set(node.id, 0);
    fanOut.set(node.id, 0);
  }
  const touch = (id: string, other: string, link: GraphModel["links"][number]) => {
    let set = neighbours.get(id);
    if (!set) neighbours.set(id, (set = new Set()));
    set.add(other);
    let list = links.get(id);
    if (!list) links.set(id, (list = []));
    list.push(link);
  };
  for (const link of model.links) {
    fanIn.set(link.target, (fanIn.get(link.target) ?? 0) + 1);
    fanOut.set(link.source, (fanOut.get(link.source) ?? 0) + 1);
    touch(link.source, link.target, link);
    if (link.target !== link.source) touch(link.target, link.source, link);
  }
  const ranked = [...model.nodes].sort((a, b) => (fanIn.get(b.id) ?? 0) - (fanIn.get(a.id) ?? 0) || a.id.localeCompare(b.id));
  const index = { fanIn, fanOut, ranked, neighbours, links };
  GRAPH_INDEX.set(model, index);
  return index;
}

/** The top of the ranking, with the focus and its neighbours swapped in when they are not already. */
function pickDrawn(ranked: GraphModelNode[], neighbourIndex: Map<string, Set<string>>, focus: string | null): GraphModelNode[] {
  const top = ranked.slice(0, RADIAL_MAX_NODES);
  if (!focus || ranked.length <= RADIAL_MAX_NODES) return top;
  const topIds = new Set(top.map((node) => node.id));
  const neighbours = neighbourIndex.get(focus) ?? new Set<string>();
  const focusNode = ranked.find((node) => node.id === focus);
  if (!focusNode) return top;
  const extra = [
    ...(topIds.has(focus) ? [] : [focusNode]),
    ...ranked.filter((node) => neighbours.has(node.id) && !topIds.has(node.id) && node.id !== focus),
  ].slice(0, RADIAL_FOCUS_NEIGHBOURS + 1);
  if (extra.length === 0) return top;
  const rank = new Map(ranked.map((node, index) => [node.id, index]));
  return [...top.slice(0, RADIAL_MAX_NODES - extra.length), ...extra].sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
}
