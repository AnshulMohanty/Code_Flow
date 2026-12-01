import { describe, expect, it } from "vitest";
import { assignLanes, buildAdjacency } from "./architecture";
import type { GraphModel } from "./graphModel";
import { buildModuleIndex, mostImported, searchModules } from "./moduleIndex";
import { impactReport, tiersInWords } from "./impactModel";

function model(ids: string[], links: Array<[string, string]>): GraphModel {
  return {
    nodes: ids.map((id) => ({ id, path: id, name: id.split("/").pop()!, role: id.startsWith("test/") ? "test" : "source", centrality: 0, loc: 10, inCycle: false, size: 2 })),
    links: links.map(([source, target]) => ({ source, target, kind: "import" as never, inCycle: false })),
    nodeCount: ids.length,
    linkCount: links.length,
    unresolvedCount: 0,
    externalCount: 0,
  };
}

// src/util.ts is imported by three files; test/util.test.ts reaches it; api/routes.ts is the surface.
const graph = model(
  ["src/util.ts", "src/core.ts", "src/utilities/format.ts", "api/routes.ts", "test/util.test.ts", "src/lonely.ts"],
  [
    ["src/core.ts", "src/util.ts"],
    ["src/utilities/format.ts", "src/util.ts"],
    ["api/routes.ts", "src/core.ts"],
    ["test/util.test.ts", "src/util.ts"],
  ],
);
const adjacency = buildAdjacency(graph);
const roles = new Map(graph.nodes.map((node) => [node.path, node.role]));
const lanes = assignLanes(graph.nodes.map((node) => ({ fileId: node.id, path: node.path, role: node.role })));
const index = buildModuleIndex(graph, adjacency, roles, lanes);

describe("searchModules — jump to a module", () => {
  it("ranks a file name that starts with the query first, then the more-imported file", () => {
    const { matches, total } = searchModules(index, "util");
    expect(total).toBe(3);
    expect(matches.map((facts) => facts.id)).toEqual(["src/util.ts", "test/util.test.ts", "src/utilities/format.ts"]);
  });

  it("needs every word, in any order, and reports the full match count beyond the limit", () => {
    expect(searchModules(index, "format utilities").matches.map((facts) => facts.id)).toEqual(["src/utilities/format.ts"]);
    const limited = searchModules(index, "s", 2);
    expect(limited.matches).toHaveLength(2);
    expect(limited.total).toBe(6);
    expect(searchModules(index, "   ").total).toBe(0);
  });

  it("carries real direct counts", () => {
    const util = index.find((facts) => facts.id === "src/util.ts")!;
    expect(util).toMatchObject({ importers: 3, imports: 0 });
    expect(mostImported(index, 1)[0].id).toBe("src/util.ts");
    expect(mostImported(index).some((facts) => facts.id === "src/lonely.ts")).toBe(false);
  });
});

describe("impactReport — what a change reaches", () => {
  it("groups every dependent by lane, lists ALL test files that reach it, and states the tiers in words", () => {
    const report = impactReport(adjacency, lanes, (id) => roles.get(id), "src/util.ts");
    expect(report.tiers.total).toBe(4);
    const grouped = report.byLane.flatMap((group) => group.fileIds).sort();
    expect(grouped).toEqual(["api/routes.ts", "src/core.ts", "src/utilities/format.ts", "test/util.test.ts"]);
    expect(report.byLane.reduce((sum, group) => sum + group.total, 0)).toBe(4);
    expect(report.tests).toEqual({ fileIds: ["test/util.test.ts"], nearestHops: 1 });
    expect(tiersInWords(report.tiers)).toBe("3 directly · 1 two steps away");
    const routesGroup = report.byLane.find((group) => group.fileIds.includes("api/routes.ts"))!;
    expect(routesGroup.hops.get("api/routes.ts")).toBe(2);
  });

  it("says so when nothing depends on the module", () => {
    const report = impactReport(adjacency, lanes, (id) => roles.get(id), "src/lonely.ts");
    expect(report.byLane).toEqual([]);
    expect(tiersInWords(report.tiers)).toMatch(/nothing imports it/);
    expect(report.safe.safe).toBe(true);
  });
});
