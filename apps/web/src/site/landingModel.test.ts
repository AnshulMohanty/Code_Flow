import { describe, expect, it } from "vitest";
import type { AnalysisResult } from "@codeflow/shared-types";
import { mockAnalysisResult } from "../test/fixture";
import { IMPORTS_SCORED, LANGUAGE_SCORES, languageTotals, REPOSITORIES_SCORED } from "./measured";
import { buildPassLayout } from "./passesLayout";
import { buildFileIndex, sampleReferences, verifyReference } from "./verifyRefs";

function withLines(result: AnalysisResult, lines: Record<string, number>): AnalysisResult {
  return { ...result, inventory: { ...(result.inventory ?? { symbols: [], entryPoints: [], symbolCount: 0, loc: {} }), lines } as never };
}

describe("the in-browser reference check (what codeflow-local verify does)", () => {
  const base = mockAnalysisResult("acme/repo");
  const paths = (base.graph?.nodes ?? []).map((node) => node.path);
  const counted = paths[0];
  const uncounted = paths[1];
  const index = buildFileIndex(withLines(base, { [counted]: 40 }));

  it("a real line in a real file is ok", () => {
    expect(verifyReference(`${counted}:12`, index)).toMatchObject({ status: "ok", detail: "Line 12 of 40." });
    expect(verifyReference(`${counted}:10-20`, index)).toMatchObject({ status: "ok", detail: "Lines 10–20 of 40." });
  });

  it("a line past the end is wrong, and says how long the file is", () => {
    expect(verifyReference(`${counted}:9999`, index)).toMatchObject({ status: "wrong", detail: "Line 9,999 is outside the file (40 lines)." });
  });

  it("a file that is not in the repository is wrong", () => {
    expect(verifyReference("src/nowhere.ts:3", index)).toMatchObject({ status: "wrong" });
  });

  it("a real file with no line count in this analysis is 'can't tell' — never guessed either way", () => {
    expect(verifyReference(`${uncounted}:3`, index)).toMatchObject({ status: "unknown" });
  });

  it("accepts the ways people write references, and rejects what is not one", () => {
    expect(verifyReference(`  \`./${counted}:5\`  `, index)).toMatchObject({ path: counted, line: 5, status: "ok" });
    expect(verifyReference("hello world", index)).toBeNull();
  });

  it("the sample has real references, one past the end and one missing file — each judged by the check itself", () => {
    const longer = buildFileIndex(withLines(base, { [paths[0]]: 120, [paths[1]]: 60 }));
    const sample = sampleReferences(longer);
    expect(sample.real.map((ref) => verifyReference(ref, longer)?.status)).toEqual(sample.real.map(() => "ok"));
    expect(verifyReference(sample.pastEnd!, longer)?.status).toBe("wrong");
    expect(verifyReference(sample.missing, longer)?.status).toBe("wrong");
  });
});

describe("the six-passes picture", () => {
  const result = mockAnalysisResult("acme/repo");
  const layout = buildPassLayout(result);

  it("draws every file of the analysis, in both arrangements, inside the frame", () => {
    expect(layout.nodes).toHaveLength(result.graph!.nodes.length);
    for (const node of layout.nodes) {
      for (const value of [node.gx, node.gy, node.rx, node.ry]) expect(Math.abs(value)).toBeLessThanOrEqual(1);
    }
  });

  it("reports the analysis's own counts, not its own re-count", () => {
    expect(layout.facts.files).toBe(result.graph!.nodes.length);
    expect(layout.facts.edges).toBe(result.graph!.edges.length);
  });
});

describe("the measured numbers match the README's own totals", () => {
  it("29 repositories across six language groups", () => {
    expect(REPOSITORIES_SCORED).toBe(29);
    expect(LANGUAGE_SCORES).toHaveLength(6);
    expect(IMPORTS_SCORED).toBe(LANGUAGE_SCORES.reduce((sum, language) => sum + languageTotals(language).imports, 0));
  });
});
