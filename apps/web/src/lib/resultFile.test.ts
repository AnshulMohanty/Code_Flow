import { describe, expect, it } from "vitest";
import { NOT_A_RESULT, parseResultText, slimResult, validateResult } from "./resultFile";

const minimal = {
  summary: { files: 2 },
  files: [{ id: "a.ts" }],
  graph: { nodes: [{ id: "a.ts" }, { id: "b.ts" }], edges: [], cpgEdges: [{ from: "a.ts", to: "b.ts" }] },
  inventory: { symbols: [{ name: "x" }], symbolCount: 1, entryPoints: [], loc: {} },
  ai: { rag: { chunks: [{ id: "c" }], chunkCount: 1, embeddingModel: "m", embeddingDim: 3 } },
};

describe("result.json from the CLI", () => {
  it("drops what the views never read and keeps the counts", () => {
    const slim = slimResult(validateResult(structuredClone(minimal)));
    expect(slim.inventory).toMatchObject({ symbols: [], symbolCount: 1 });
    expect(slim.graph?.cpgEdges).toBeUndefined();
    expect(slim.graph?.nodes).toHaveLength(2);
    expect(slim.files).toEqual([]);
    expect(slim.ai?.rag).toMatchObject({ chunks: [], chunkCount: 1 });
  });

  it("refuses JSON that is not a CodeFlow result, and text that is not JSON", () => {
    expect(() => parseResultText(JSON.stringify({ hello: "world" }))).toThrow(NOT_A_RESULT);
    expect(() => parseResultText("{ not json")).toThrow(/not valid JSON/);
  });

  it("does not modify the object it was given", () => {
    const input = structuredClone(minimal);
    slimResult(validateResult(input));
    expect(input.inventory.symbols).toHaveLength(1);
    expect(input.graph.cpgEdges).toHaveLength(1);
  });
});
