import type { AnalysisResult } from "@codeflow/shared-types";
import type { Adjacency, ContainerLane, LaneMap } from "./architecture";
import { moduleLabel } from "./citation";
import type { GraphModel } from "./graphModel";

/**
 * ONE ROW OF FACTS PER MODULE, built once per graph, so the workbench's jump-to search, the module
 * card and the impact picker all read the same numbers — and so a 26,727-module repository is
 * searched with one pass over precomputed lowercase strings rather than re-deriving them per key.
 *
 * Every field is a fact from the analysis: the path, the parser's role, the lane the architecture
 * view assigned, real LOC, and the DIRECT importer/import counts from the resolved graph.
 */
export interface ModuleFacts {
  id: string;
  path: string;
  /** `dir/file` without the extension — what the views print. */
  label: string;
  role: string;
  lane: ContainerLane;
  loc: number;
  /** Files that import this one directly. */
  importers: number;
  /** Files this one imports directly. */
  imports: number;
  inCycle: boolean;
  /** Lowercased, for search. */
  needle: string;
  /** Lowercased file name, for search ranking. */
  base: string;
}

export function roleMapOf(result: AnalysisResult): Map<string, string> {
  return new Map((result.structure?.files ?? []).map((file) => [file.path, file.role as string]));
}

/**
 * One index per graph: Explore and Impact both ask, and on Kubernetes building it is a pass over
 * 26,727 modules. Keyed on the graph object — the roles and lanes passed in are derived from the same
 * result the graph was, identically in both tabs.
 */
const INDEX_CACHE = new WeakMap<GraphModel, ModuleFacts[]>();

export function buildModuleIndex(graph: GraphModel, adjacency: Adjacency, roleByPath: Map<string, string>, lanes: LaneMap): ModuleFacts[] {
  const cached = INDEX_CACHE.get(graph);
  if (cached) return cached;
  const built = computeModuleIndex(graph, adjacency, roleByPath, lanes);
  INDEX_CACHE.set(graph, built);
  return built;
}

function computeModuleIndex(graph: GraphModel, adjacency: Adjacency, roleByPath: Map<string, string>, lanes: LaneMap): ModuleFacts[] {
  return graph.nodes.map((node) => {
    const needle = node.id.toLowerCase();
    return {
      id: node.id,
      path: node.path,
      label: moduleLabel(node.id),
      role: roleByPath.get(node.path) ?? node.role,
      lane: lanes.byFileId.get(node.id)?.lane ?? "unclassified",
      loc: node.loc,
      importers: adjacency.importers.get(node.id)?.length ?? 0,
      imports: adjacency.imports.get(node.id)?.length ?? 0,
      inCycle: node.inCycle,
      needle,
      base: needle.slice(needle.lastIndexOf("/") + 1),
    };
  });
}

/**
 * Modules whose path contains every word of the query, best first: a file name that STARTS with the
 * query, then a file name containing it, then anywhere in the path; ties go to the module more files
 * import (the one a reader is more likely after), then the path. `total` is every match, so the view
 * can say how many it is not showing.
 */
export function searchModules(index: readonly ModuleFacts[], query: string, limit = 8): { matches: ModuleFacts[]; total: number } {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return { matches: [], total: 0 };
  const first = words[0];
  const scored: Array<{ facts: ModuleFacts; score: number }> = [];
  for (const facts of index) {
    if (!words.every((word) => facts.needle.includes(word))) continue;
    const score = facts.base.startsWith(first) ? 0 : facts.base.includes(first) ? 1 : 2;
    scored.push({ facts, score });
  }
  scored.sort((a, b) => a.score - b.score || b.facts.importers - a.facts.importers || a.facts.id.localeCompare(b.facts.id));
  return { matches: scored.slice(0, limit).map((entry) => entry.facts), total: scored.length };
}

/** The modules most files import directly — a real, cheap ranking (no transitive walk per module). */
export function mostImported(index: readonly ModuleFacts[], limit = 6): ModuleFacts[] {
  return [...index]
    .filter((facts) => facts.importers > 0)
    .sort((a, b) => b.importers - a.importers || a.id.localeCompare(b.id))
    .slice(0, limit);
}

/** Lane names in plain words, for chips and tags (LANE_LABELS is the diagram's capitalised form). */
export const LANE_SHORT: Record<ContainerLane, string> = {
  "clients-entry": "Entry points",
  "edge-transport": "Transport",
  application: "Application / API",
  "domain-engine": "Domain logic",
  "data-configuration": "Data & config",
  "platform-libraries": "Shared libraries",
  unclassified: "Other",
};

/** What each lane means, in one line, for a tooltip or a legend. */
export const LANE_MEANING: Record<ContainerLane, string> = {
  "clients-entry": "where execution starts: CLIs, mains, entry files",
  "edge-transport": "HTTP, routing, controllers — how requests come in",
  application: "the API surface: what something outside the repository can call",
  "domain-engine": "the business logic the rest of the code serves",
  "data-configuration": "storage, models, configuration",
  "platform-libraries": "shared utilities with no domain code",
  unclassified: "files whose path names no known layer",
};
