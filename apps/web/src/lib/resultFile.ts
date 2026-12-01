import type { AnalysisResult } from "@codeflow/shared-types";

/**
 * A `result.json` FROM THE CLI, OPENED IN THE WORKBENCH (2026-12-01).
 *
 * `codeflow-local analyze <repo> --out result.json` maps a repository of any size offline (the hosted
 * demo caps at 3,000 files; Kubernetes is 26,727 modules). Opening that file here shows the same
 * views without uploading anything: the file is read in this browser, in a worker (resultFile.worker),
 * so even a 125 MB result never freezes the page while it is parsed.
 *
 * What the views never read is dropped before the result reaches the page — the same fields the API's
 * `?view=web` drops (symbols, call edges, Q&A chunk records; counts kept) plus `files`, which the
 * site reads only when `graph.nodes` is missing.
 */

export class ResultFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResultFileError";
  }
}

export const NOT_A_RESULT =
  "That is not a CodeFlow result.json (it has no dependency graph). Make one with `codeflow-local analyze <repo> --out result.json`.";

export function validateResult(value: unknown): AnalysisResult {
  const candidate = value as { graph?: { nodes?: unknown }; summary?: unknown } | null;
  if (!candidate || typeof candidate !== "object" || !candidate.graph || !Array.isArray(candidate.graph.nodes) || !candidate.summary) {
    throw new ResultFileError(NOT_A_RESULT);
  }
  return candidate as unknown as AnalysisResult;
}

export function slimResult(result: AnalysisResult): AnalysisResult {
  const out: AnalysisResult = { ...result };
  if (result.inventory) out.inventory = { ...result.inventory, symbols: [] };
  if (result.graph) {
    const { cpgEdges: _dropped, ...graph } = result.graph;
    out.graph = graph;
    if (graph.nodes?.length) out.files = [];
  }
  const rag = result.ai?.rag;
  if (result.ai && rag) {
    out.ai = { ...result.ai, rag: { ...rag, chunks: [], chunkCount: rag.chunkCount ?? rag.chunks?.length ?? 0 } };
  }
  return out;
}

export function parseResultText(text: string): AnalysisResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ResultFileError("That file is not valid JSON, so it is not a CodeFlow result.json.");
  }
  return slimResult(validateResult(value));
}
