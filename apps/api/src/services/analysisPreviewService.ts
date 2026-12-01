import { isMongoConnected } from "../db/connectMongo.js";
import { AnalysisPreviewModel } from "../db/models/AnalysisPreviewModel.js";

/** Reads a job's map preview; null when there is none. Swappable for the hermetic suite. */
export type AnalysisPreviewReader = (jobId: string) => Promise<Record<string, unknown> | null>;

let readerOverride: AnalysisPreviewReader | null = null;

/** Tests install an in-memory reader; `null` restores the Mongo one. */
export function setAnalysisPreviewReaderForTests(reader: AnalysisPreviewReader | null): void {
  readerOverride = reader;
}

/**
 * The map preview for a job that is still running its AI stages, or null.
 *
 * Null covers every "nothing to show" case alike — not written yet, already deleted because the job
 * finished, expired, or Mongo unreachable — because the caller's answer to all of them is the same:
 * keep waiting for the final result. A failed read is therefore logged and reported as null rather
 * than turned into a 500: the preview is a convenience, and the run it previews is unaffected.
 */
export async function getAnalysisPreview(jobId: string): Promise<Record<string, unknown> | null> {
  if (readerOverride) return readerOverride(jobId);
  if (!isMongoConnected()) return null;
  try {
    const doc = await AnalysisPreviewModel.findOne({ jobId }).lean<{ result?: Record<string, unknown> }>();
    return doc?.result ?? null;
  } catch (error) {
    console.warn(`Map preview read failed for job ${jobId} (reported as not ready): ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
