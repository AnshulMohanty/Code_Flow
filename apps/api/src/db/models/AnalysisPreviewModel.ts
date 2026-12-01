import mongoose from "mongoose";

const { Schema, model, models } = mongoose;

/**
 * The map preview the worker writes when the deterministic stages finish and the AI stages are still
 * running (2026-12-01). The API only READS it (`GET /api/job/:id/preview`); the worker owns writing
 * and deleting it. See apps/worker/src/services/analysisPreviewStore.ts.
 *
 * The schema is the worker's, field for field: with RUN_WORKER_IN_PROCESS both register the model in
 * one process, and `models.AnalysisPreview ||` makes whichever loads first the one in use.
 */
const analysisPreviewSchema = new Schema(
  {
    jobId: { type: String, required: true, unique: true },
    result: { type: Schema.Types.Mixed, required: true },
    createdAt: { type: Date, required: true },
  },
  { strict: true },
);
analysisPreviewSchema.index({ createdAt: 1 }, { expireAfterSeconds: 6 * 60 * 60 });

export const AnalysisPreviewModel =
  models.AnalysisPreview || model("AnalysisPreview", analysisPreviewSchema, "analysis_previews");
