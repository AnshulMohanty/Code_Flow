import type { AnalysisResult } from "@codeflow/shared-types";
import { areaOf, heroLabel } from "../lib/heroGraph";

/**
 * THE "SIX PASSES" PICTURE — every file of one real analysis, in two arrangements:
 *
 *   grid    the repository as it is cloned: every file, in path order, so folders sit together
 *   radial  the repository as it is understood: files that much of the code depends on at the
 *           centre (rank of blast radius), each folder a wedge, files nothing imports on the rim
 *
 * The section moves every file from one to the other as the reader scrolls. Nothing is invented:
 * positions come from paths and from the analysis's own blast-radius numbers.
 */

export interface PassNode {
  id: string;
  label: string;
  area: string;
  areaIndex: number;
  role: string;
  loc: number;
  /** Files that depend on this one, directly or not (metrics.perFile.blastRadius). */
  blast: number;
  degree: number;
  /** Grid position, normalised to roughly [-1, 1]. */
  gx: number;
  gy: number;
  /** Radial position, normalised to [-1, 1]. */
  rx: number;
  ry: number;
}

export interface PassLayout {
  nodes: PassNode[];
  /** Index pairs: importer → imported. */
  edges: Array<[number, number]>;
  areas: string[];
  /** Indices of the files labelled once the map is built — most depended-on first. */
  labelled: number[];
  facts: PassFacts;
}

export interface PassFacts {
  files: number;
  shortSha: string | null;
  symbols: number | null;
  sourceFiles: number;
  edges: number;
  unresolved: number;
  topLabel: string | null;
  topBlast: number;
  chunks: number | null;
  guideSteps: number | null;
}

const RINGS = 5;

export function buildPassLayout(result: AnalysisResult): PassLayout {
  const fileNodes = [...(result.graph?.nodes ?? result.files ?? [])].sort((a, b) => a.path.localeCompare(b.path));
  const roleByPath = new Map((result.structure?.files ?? []).map((file) => [file.path, file.role as string]));
  const blastById = new Map((result.metrics?.perFile ?? []).map((metric) => [metric.fileId, metric.blastRadius ?? 0]));
  const loc = result.inventory?.loc ?? {};

  const indexById = new Map(fileNodes.map((node, i) => [node.id, i]));
  const degree = new Array<number>(fileNodes.length).fill(0);
  const edges: Array<[number, number]> = [];
  const seen = new Set<string>();
  for (const edge of result.graph?.edges ?? []) {
    const from = indexById.get(edge.from);
    const to = indexById.get(edge.to);
    if (from === undefined || to === undefined || from === to) continue;
    const key = `${from}>${to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push([from, to]);
    degree[from] += 1;
    degree[to] += 1;
  }

  const areaCount = new Map<string, number>();
  for (const node of fileNodes) areaCount.set(areaOf(node.path), (areaCount.get(areaOf(node.path)) ?? 0) + 1);
  const areas = [...areaCount.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([area]) => area);
  const areaIndex = new Map(areas.map((area, i) => [area, i]));

  // Grid: path order, a little wider than tall.
  const n = fileNodes.length;
  const cols = Math.max(1, Math.ceil(Math.sqrt(n * 1.3)));
  const rows = Math.max(1, Math.ceil(n / cols));
  const span = Math.max(cols, rows);

  const nodes: PassNode[] = fileNodes.map((node, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    return {
      id: node.id,
      label: heroLabel(node.path),
      area: areaOf(node.path),
      areaIndex: areaIndex.get(areaOf(node.path)) ?? 0,
      role: roleByPath.get(node.path) ?? node.layer ?? "other",
      loc: loc[node.path] ?? node.lines ?? 0,
      blast: blastById.get(node.id) ?? 0,
      degree: degree[i],
      gx: ((col - (cols - 1) / 2) / span) * 1.9,
      gy: ((row - (rows - 1) / 2) / span) * 1.9,
      rx: 0,
      ry: 0,
    };
  });

  // Radial: connected files ranked by blast radius into five rings (an outer ring holds more, as its
  // circumference does); files with no imports either way form the rim.
  const connected = nodes.map((_, i) => i).filter((i) => nodes[i].degree > 0);
  const isolated = nodes.map((_, i) => i).filter((i) => nodes[i].degree === 0);
  const ranked = [...connected].sort(
    (a, b) => nodes[b].blast - nodes[a].blast || nodes[b].degree - nodes[a].degree || nodes[a].id.localeCompare(nodes[b].id),
  );
  // Each ring takes a share growing faster than its circumference (radius^1.5): the inner rings
  // hold the most depended-on files, which are also drawn largest, so they get the most room —
  // otherwise they pile into solid arcs.
  const radii = [0.12, 0.29, 0.45, 0.61, 0.77, 0.95];
  const weights = radii.slice(0, RINGS).map((r) => Math.pow(r, 1.5));
  const weightSum = weights.reduce((sum, w) => sum + w, 0);
  const rings: number[][] = [];
  let cursor = 0;
  for (let ring = 0; ring < RINGS; ring++) {
    const size = ring === RINGS - 1 ? ranked.length - cursor : Math.max(1, Math.round((ranked.length * weights[ring]) / weightSum));
    rings.push(ranked.slice(cursor, cursor + size));
    cursor += size;
  }
  rings.push(isolated);
  rings.forEach((members, ring) => {
    const ordered = [...members].sort((a, b) => nodes[a].areaIndex - nodes[b].areaIndex || nodes[a].id.localeCompare(nodes[b].id));
    ordered.forEach((index, k) => {
      const angle = (ordered.length === 1 ? 0 : (k / ordered.length) * Math.PI * 2) - Math.PI / 2 + ring * 0.21;
      nodes[index].rx = Math.cos(angle) * radii[ring];
      nodes[index].ry = Math.sin(angle) * radii[ring];
    });
  });

  const labelled = ranked.slice(0, 14);
  const top = ranked[0] !== undefined ? nodes[ranked[0]] : null;
  const rag = result.ai?.rag;
  const synthesis = result.ai?.synthesis;
  return {
    nodes,
    edges,
    areas,
    labelled,
    facts: {
      files: n,
      shortSha: result.commitSha && result.commitSha !== "local" ? result.commitSha.slice(0, 7) : null,
      symbols: result.inventory?.symbolCount ?? null,
      sourceFiles: nodes.filter((node) => node.role === "source").length,
      // The analysis's own count (a value and a type import between the same two files are two
      // edges there, one line here) — the same figure the workbench and the hero report.
      edges: (result.graph?.edges ?? []).filter((edge) => indexById.has(edge.from) && indexById.has(edge.to)).length,
      unresolved: result.graph?.resolution?.unresolved ?? 0,
      topLabel: top?.label ?? null,
      topBlast: top?.blast ?? 0,
      chunks: rag ? (rag.chunkCount ?? rag.chunks?.length ?? null) : null,
      guideSteps: synthesis?.readingOrder?.length ?? null,
    },
  };
}
