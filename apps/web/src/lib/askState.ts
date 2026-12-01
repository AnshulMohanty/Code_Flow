import type { AnalysisResult } from "@codeflow/shared-types";
import { BUDGET_COPY, isMapOnlyRun } from "./aiMode";
import type { AskState } from "./useAnalysis";

// Shared by the landing page and the workbench. It lived in site/MarketingSite.tsx, which made the
// workbench import the whole landing page; here, each surface can be its own bundle (2026-12-01).

/**
 * Why the Ask block is unavailable, in the user's terms — or null when it works.
 *
 * Each branch is a real state the API distinguishes, and each says what would change it. "Q&A
 * unavailable" with no reason is the kind of dead end that makes a product feel broken when it is
 * actually behaving correctly.
 */
export function askDisabledReason(result: AnalysisResult, ask: AskState): string | null {
  if (ask.error) return ask.error;
  if (ask.answer?.atCapacity) return BUDGET_COPY;
  if (ask.answer?.unavailable) return ask.answer.answer;
  if (!result.ai?.rag && isMapOnlyRun(result)) {
    return "Map only run — no Q&A index was built, so there is nothing to ask against. Switch to Map + AI and analyze again to ask questions.";
  }
  if (!result.ai?.rag) {
    return "No Q&A index was built for this run, so there is nothing to ask against. The map above is the deterministic pass, which does not need a provider key.";
  }
  return null;
}
