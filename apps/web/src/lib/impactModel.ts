import {
  CONTAINER_LANES,
  hopTieredDependents,
  moveImpact,
  reachesApiSurface,
  safeToChangeAlone,
  type Adjacency,
  type ApiSurfaceReach,
  type ContainerLane,
  type HopTiers,
  type LaneMap,
  type MoveImpact,
  type SafeToChangeAlone,
} from "./architecture";

/**
 * EVERYTHING THE IMPACT TAB SAYS ABOUT ONE MODULE, computed once from the resolved graph.
 *
 * Built on lib/architecture's walks (the same BFS the rest of the workbench uses, cached per graph),
 * plus two views the tab needs that the verdict cards do not: dependents grouped by LANE (which part
 * of the system feels the change) and the FULL list of test files that reach the module — the cards
 * cap their names at four, and "run these" needs all of them.
 *
 * `roleOf` must be O(1) (a Map lookup): the tests list asks it once per dependent, and on Kubernetes
 * a central module has thousands of dependents — a linear find per call was quadratic.
 */
export interface LaneImpact {
  lane: ContainerLane;
  total: number;
  /** Of `total`, how many import the module directly. */
  direct: number;
  /** Nearest first, then by path. */
  fileIds: string[];
  /** Hop distance per file (1–4, 4 meaning 4 or more). */
  hops: Map<string, number>;
}

export interface ImpactReport {
  fileId: string;
  tiers: HopTiers;
  byLane: LaneImpact[];
  tests: { fileIds: string[]; nearestHops: number | null };
  api: ApiSurfaceReach;
  safe: SafeToChangeAlone;
  move: MoveImpact;
}

export function impactReport(
  adjacency: Adjacency,
  lanes: LaneMap,
  roleOf: (fileId: string) => string | undefined,
  fileId: string,
): ImpactReport {
  const tiers = hopTieredDependents(adjacency, fileId);
  const groups = new Map<ContainerLane, LaneImpact>();
  const tests: string[] = [];
  let nearestTest: number | null = null;

  for (const tier of tiers.tiers) {
    for (const id of tier.fileIds) {
      const lane = lanes.byFileId.get(id)?.lane ?? "unclassified";
      let group = groups.get(lane);
      if (!group) groups.set(lane, (group = { lane, total: 0, direct: 0, fileIds: [], hops: new Map() }));
      group.total += 1;
      if (tier.hops === 1) group.direct += 1;
      group.fileIds.push(id);
      group.hops.set(id, tier.hops);
      if (roleOf(id) === "test") {
        tests.push(id);
        nearestTest ??= tier.hops;
      }
    }
  }

  // Lanes in the diagram's top-down order, unclassified last — a stable reading order, not "biggest
  // first", so the same module always reads the same way.
  const order = [...CONTAINER_LANES, "unclassified"] as ContainerLane[];
  const byLane = order.map((lane) => groups.get(lane)).filter((group): group is LaneImpact => Boolean(group));

  return {
    fileId,
    tiers,
    byLane,
    tests: { fileIds: tests, nearestHops: nearestTest },
    api: reachesApiSurface(adjacency, fileId, lanes),
    safe: safeToChangeAlone(tiers),
    move: moveImpact(adjacency, fileId),
  };
}

/** "3 directly · 12 two steps away · …" — the tiers in words, skipping empty ones. */
export function tiersInWords(tiers: HopTiers): string {
  const words = ["directly", "two steps away", "three steps away", "four or more steps away"];
  const parts = tiers.tiers
    .filter((tier) => tier.fileIds.length > 0)
    .map((tier) => `${tier.fileIds.length.toLocaleString("en-US")} ${words[tier.hops - 1]}`);
  return parts.length > 0 ? parts.join(" · ") : "nothing imports it, directly or indirectly";
}
