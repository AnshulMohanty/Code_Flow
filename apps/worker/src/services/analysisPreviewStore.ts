import type { AnalysisResult } from "@codeflow/shared-types";
import mongoose from "mongoose";

const { Schema, model, models } = mongoose;

/**
 * THE MAP PREVIEW (2026-12-01).
 *
 * On the hosted demo a full analysis of AnshulMohanty/Code_Flow took 115 s, and the map was complete
 * after 31 s: the other 84 s were the AI guide and the Q&A index. The website showed nothing until
 * the end. The orchestrator now hands out the result the moment the deterministic stages finish
 * (`onDeterministicReady`); the worker stores it here and the API serves it at
 * `GET /api/job/:id/preview`, so the website can draw the map while the AI stages run.
 *
 * A SEPARATE COLLECTION, not the analyses cache: a preview is unfinished by definition, and writing it
 * where finished analyses live would let a cache lookup return it as if it were one. Keyed by job, so
 * nothing but the job that produced it can find it.
 *
 * Deleted when the job finishes (the final result supersedes it). The TTL index is the backstop for a
 * worker that died mid-run and never got to delete its own.
 */

/** How long an orphaned preview lives before Mongo's TTL monitor removes it. */
export const ANALYSIS_PREVIEW_TTL_SECONDS = 6 * 60 * 60;

/** The stored preview: the result minus what the website never reads, and minus the AI it lacks. */
export type AnalysisPreviewResult = Omit<AnalysisResult, "ai" | "inventory" | "graph"> & {
  inventory?: Omit<NonNullable<AnalysisResult["inventory"]>, "symbols">;
  graph?: Omit<NonNullable<AnalysisResult["graph"]>, "cpgEdges">;
};

export interface AnalysisPreviewStore {
  save(jobId: string, result: AnalysisPreviewResult): Promise<void>;
  remove(jobId: string): Promise<void>;
}

/**
 * Drop the heavy fields the website never reads: `inventory.symbols` (619 KB of the 2.5 MB Code_Flow
 * result, measured 2026-12-01) and `graph.cpgEdges` (180 KB), plus `ai`, which a preview does not
 * have yet. Builds new objects rather than deleting: the preview shares its slice objects with the run
 * that is still going, and mutating them would change the final result.
 */
export function slimPreviewResult(result: AnalysisResult): AnalysisPreviewResult {
  const { ai: _ai, inventory, graph, ...rest } = result;
  const slim: AnalysisPreviewResult = { ...rest };
  if (inventory) {
    const { symbols: _symbols, ...kept } = inventory;
    slim.inventory = kept;
  }
  if (graph) {
    const { cpgEdges: _cpgEdges, ...kept } = graph;
    slim.graph = kept;
  }
  return slim;
}

const analysisPreviewSchema = new Schema(
  {
    jobId: { type: String, required: true, unique: true },
    /** Mixed: the analyzer's own type, as in the analyses collection. */
    result: { type: Schema.Types.Mixed, required: true },
    createdAt: { type: Date, required: true },
  },
  { strict: true },
);
analysisPreviewSchema.index({ createdAt: 1 }, { expireAfterSeconds: ANALYSIS_PREVIEW_TTL_SECONDS });

// `models.X ||`: with RUN_WORKER_IN_PROCESS the API registers the same model in the same process.
const AnalysisPreviewModel =
  models.AnalysisPreview || model("AnalysisPreview", analysisPreviewSchema, "analysis_previews");

/** Mongo-backed store. Without a live connection both calls are no-ops: a preview is a convenience. */
export function createMongoAnalysisPreviewStore(): AnalysisPreviewStore {
  const connected = () => mongoose.connection.readyState === 1;
  return {
    async save(jobId, result) {
      if (!connected()) return;
      await AnalysisPreviewModel.updateOne(
        { jobId },
        { $set: { jobId, result, createdAt: new Date() } },
        { upsert: true },
      );
    },
    async remove(jobId) {
      if (!connected()) return;
      await AnalysisPreviewModel.deleteOne({ jobId });
    },
  };
}
