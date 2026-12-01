import { describe, expect, it } from "vitest";
import type { GraphModel } from "./graphModel";
import { RADIAL_MAX_NODES, radialLayout } from "./radial";

// A hub with 100 importers (so it ranks first), and a leaf pair far down the ranking.
function bigModel(): GraphModel {
  const nodes = Array.from({ length: 200 }, (_, i) => ({ id: `m${String(i).padStart(3, "0")}.ts`, path: `src/m${i}.ts` }));
  const links = nodes.slice(1, 101).map((node) => ({ source: node.id, target: nodes[0].id }));
  links.push({ source: "m199.ts", target: "m198.ts" });
  return { nodes, links } as unknown as GraphModel;
}

describe("radialLayout focus", () => {
  it("draws at most the cap", () => {
    expect(radialLayout(bigModel()).nodes).toHaveLength(RADIAL_MAX_NODES);
  });

  it("always draws a selected module and its neighbours, still within the cap", () => {
    const model = bigModel();
    const plain = radialLayout(model).nodes.map((node) => node.id);
    expect(plain).not.toContain("m199.ts");
    const focused = radialLayout(model, undefined, "m199.ts").nodes.map((node) => node.id);
    expect(focused).toContain("m199.ts");
    expect(focused).toContain("m198.ts");
    expect(focused).toHaveLength(RADIAL_MAX_NODES);
  });
});
