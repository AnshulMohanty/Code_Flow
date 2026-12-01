import type { AnalysisResult } from "@codeflow/shared-types";

/**
 * `?view=web` — the result minus the three fields the website never reads.
 *
 * Measured on the live demo (2026-12-01): AnshulMohanty/Code_Flow's result is 2.5 MB of JSON, and
 * 75% of it is `ai.rag.chunks` (4,000 index records; the site shows only their count),
 * `inventory.symbols` (the site shows only `symbolCount`) and `graph.cpgEdges` (no view draws them).
 * Without them it is 0.64 MB. The full result stays the default for the CLI, the MCP server and any
 * other client, so nothing that reads those fields changes.
 *
 * The emptied arrays are not a claim about the repository: `chunkCount` and `symbolCount` still carry
 * the real counts, and the response says which view it is (`X-CodeFlow-View`).
 */
export type ResultView = "full" | "web";

export function resultViewFrom(value: unknown): ResultView {
  return value === "web" ? "web" : "full";
}

/** Mongo projection that leaves the web view's dropped fields on the database server. */
export const WEB_VIEW_PROJECTION: Readonly<Record<string, 0>> = {
  "result.ai.rag.chunks": 0,
  "result.inventory.symbols": 0,
  "result.graph.cpgEdges": 0,
};

/** Overflowed fields the web view does not need re-attached (see analysisOverflow.ts). */
export const WEB_VIEW_SKIPPED_OVERFLOW = ["graph.cpgEdges"] as const;

export function toWebView(result: AnalysisResult): AnalysisResult {
  const out: AnalysisResult = { ...result };
  if (result.inventory) {
    out.inventory = { ...result.inventory, symbols: [] };
  }
  if (result.graph) {
    const { cpgEdges: _dropped, ...graph } = result.graph;
    out.graph = graph;
  }
  const rag = result.ai?.rag;
  if (result.ai && rag) {
    out.ai = { ...result.ai, rag: { ...rag, chunks: [], chunkCount: rag.chunkCount ?? rag.chunks?.length ?? 0 } };
  }
  return out;
}
