import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { GraphModel } from "../lib/graphModel";
import { placeLabels, radialLayout } from "../lib/radial";
import { RadialGraph } from "./RadialGraph";
import { GraphLegend } from "./GraphLegend";

function model(): GraphModel {
  const ids = ["src/hub.ts", "src/a.ts", "src/b.ts", "lib/c.ts", "lib/d.ts"];
  return {
    nodes: ids.map((id) => ({ id, path: id, name: id, role: "source", centrality: 0, loc: 1, inCycle: false, size: 2 })),
    links: [
      { source: "src/a.ts", target: "src/hub.ts", kind: "import" as never, inCycle: false },
      { source: "src/b.ts", target: "src/hub.ts", kind: "import" as never, inCycle: false },
      { source: "lib/c.ts", target: "lib/d.ts", kind: "import" as never, inCycle: false },
    ],
    nodeCount: 5,
    linkCount: 3,
    unresolvedCount: 0,
    externalCount: 0,
  };
}

const nodeFor = (container: HTMLElement, id: string) =>
  [...container.querySelectorAll(".graph-node")].find((node) => node.getAttribute("aria-label")?.startsWith(id))!;

describe("RadialGraph — click focuses, a modified click opens", () => {
  it("click selects; Ctrl/⌘/Shift-click hands the module to onOpen instead", () => {
    const onSelect = vi.fn();
    const onOpen = vi.fn();
    const { container } = render(<RadialGraph model={model()} selectedId={null} onSelect={onSelect} onOpen={onOpen} />);
    fireEvent.click(nodeFor(container, "src/a.ts"));
    expect(onSelect).toHaveBeenLastCalledWith("src/a.ts");
    fireEvent.click(nodeFor(container, "src/a.ts"), { ctrlKey: true });
    fireEvent.click(nodeFor(container, "src/b.ts"), { metaKey: true });
    fireEvent.click(nodeFor(container, "lib/c.ts"), { shiftKey: true });
    expect(onOpen.mock.calls.map((call) => call[0])).toEqual(["src/a.ts", "src/b.ts", "lib/c.ts"]);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("focus keeps only the module's own links lit, and clicking empty space clears it", () => {
    const onSelect = vi.fn();
    const { container } = render(<RadialGraph model={model()} selectedId="src/hub.ts" onSelect={onSelect} />);
    const hot = container.querySelectorAll('.graph-edge-group[data-hot="true"]');
    expect(hot).toHaveLength(2);
    expect(container.querySelector(".graph-svg")?.getAttribute("data-focused")).toBe("true");
    fireEvent.click(container.querySelector(".graph-bg")!);
    expect(onSelect).toHaveBeenLastCalledWith(null);
  });

  it("keeps the landing card's overlay layout unless asked for the flow layout", () => {
    const { container } = render(<RadialGraph model={model()} selectedId={null} onSelect={() => undefined} caption="c" />);
    expect(container.querySelector(".graph-wrap")?.getAttribute("data-layout")).toBeNull();
    expect(container.querySelector(".graph-board")).toBeNull();
    expect(container.querySelector(".graph-legend")).toBeNull();
  });

  it("explains itself: a legend for position, lines and colour", () => {
    const { container } = render(
      <RadialGraph
        model={model()}
        selectedId={null}
        onSelect={() => undefined}
        layout="flow"
        footer={(areas) => <GraphLegend list={areas.list} hueOf={areas.hueOf} />}
      />,
    );
    expect(container.querySelector(".graph-legend")?.textContent).toMatch(/closer to the centre, bigger = more files import it/);
    expect(container.querySelector(".graph-legend")?.textContent).toMatch(/a line = one file imports the other/);
  });
});

describe("placeLabels — names that never sit on each other or on a dot", () => {
  it("never overlaps a dot, and always names the forced (focused) module", () => {
    const layout = radialLayout(model());
    const placed = placeLabels(layout.nodes, layout.size, 16, { obstacles: layout.nodes });
    for (const [id, anchor] of placed) {
      const node = layout.nodes.find((candidate) => candidate.id === id)!;
      const w = node.label.length * 8.6 + 4;
      const left = anchor === "start" ? node.x + node.radius + 5 : node.x - node.radius - 5 - w;
      for (const other of layout.nodes) {
        if (other.id === id) continue;
        const nearX = Math.max(left, Math.min(other.x, left + w));
        const nearY = Math.max(node.y - 11, Math.min(other.y, node.y + 5));
        expect((other.x - nearX) ** 2 + (other.y - nearY) ** 2).toBeGreaterThanOrEqual((other.radius + 2) ** 2);
      }
    }
    const crowded = layout.nodes.map((node) => ({ ...node, x: layout.size - 3 }));
    const forced = placeLabels(crowded, layout.size, 16, { force: crowded[0].id });
    expect(forced.has(crowded[0].id)).toBe(true);
  });
});
