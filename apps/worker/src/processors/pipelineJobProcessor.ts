import {
  createAnalyzeStage,
  createConnectStage,
  createIngestStage,
  createInventoryStage,
  createMapStructureStage,
  createOrientStage,
  createRagStage,
  createSynthesizeStage,
  lacksAvailableAi,
  runPipeline,
  type CachedAnalysisLookup,
  type EmbeddingClient,
  type LlmClient,
  type RepoCloner,
  type WalkEntry,
} from "@codeflow/analyzers";
import type {
  AnalysisCacheHandle,
  AnalysisJobPayload,
  AnalysisResult,
  BudgetHandle,
  DegradationNotice,
  DegradationReason,
  EventLogStore,
  JobStatus,
  PipelineInput,
  PipelineRunStatus,
  PipelineStage,
  PipelineStageId,
  PipelineStatusReason,
  ProgressPublisher,
  RunMode,
} from "@codeflow/shared-types";
import { createAdaptiveSynthesizeStage, createFanOutSynthesizeStage } from "@codeflow/agents";
import {
  createRecordingTracer,
  renderTrace,
  type PricingTable,
  type TraceExporter,
  type TraceReport,
} from "@codeflow/observability";
import type { ChunkTextStore, VectorStore } from "@codeflow/retrieval";
import type { WorkerAnalysisService } from "../services/workerAnalysisService.js";
import { slimPreviewResult, type AnalysisPreviewStore } from "../services/analysisPreviewStore.js";

export interface PipelineJobDependencies {
  service: WorkerAnalysisService;
  cloner: RepoCloner;
  publisher: ProgressPublisher;
  /** Reads repo-relative files for Orient (manifests + README) and Map-structure (.gitignore). */
  readFile: (repoPath: string, relativePath: string) => Promise<string | null>;
  /** Lists immediate children of a repo-relative dir for Map-structure's tree walk. */
  readDir: (repoPath: string, relativeDir: string) => Promise<WalkEntry[]>;
  /** `git ls-files` of the clone: a tracked file is never dropped by a .gitignore pattern. */
  trackedFiles?: (repoPath: string) => Promise<ReadonlySet<string> | null>;
  /** Guard 1 — measures the cloned tree so Ingest can enforce the repo-size cap. */
  measureRepoSize?: (repoPath: string) => Promise<{ fileCount: number; totalBytes: number }>;
  /** Guard 1 caps (default: MAX_FILES / MAX_BYTES). Size them to the worker's memory — see .env.example. */
  maxRepoFiles?: number;
  maxRepoBytes?: number;
  /** Q&A index chunk cap (MAX_INDEX_CHUNKS). Unset ⇒ no cap. */
  maxIndexChunks?: number;
  /** Embedding batches in flight at once (EMBEDDING_CONCURRENCY). Unset ⇒ the RAG stage's default (3). */
  embeddingConcurrency?: number;
  /** false ⇒ skip the per-chunk embedding cache (EMBEDDING_CACHE=false). Default true. */
  embeddingCache?: boolean;
  /** Guard 5 — global daily LLM-spend ceiling, passed to the AI stages via ctx.budget. */
  budget?: BudgetHandle;
  /** SSE replay buffer (#20): every emitted ProgressEvent + the terminal done is appended
   *  so a late-connecting client can replay from Ingest. Omitted ⇒ no persistence. */
  eventLog?: EventLogStore;
  /** Optional cleanup of the cloned working tree once the run finishes. */
  cleanupRepo?: (repoPath: string) => Promise<void>;
  /**
   * Where the MAP PREVIEW goes (2026-12-01): the result as soon as the deterministic stages finish,
   * while the AI stages still run, so the website can draw the map early (see analysisPreviewStore).
   * Saved best-effort, deleted when the job ends. Omitted ⇒ no preview.
   */
  previewStore?: AnalysisPreviewStore;
  /** LLM client for the Synthesize (AI) stage. When absent, Synthesize is NOT registered
   *  and the pipeline runs deterministic-only (no API key configured ⇒ no AI stage). */
  synthesisClient?: LlmClient;
  /**
   * V3-P4: use the bounded agent FAN-OUT for stage 7 when the analysis has communities.
   *
   * Opt-in rather than the unconditional default, and the reason is cost shape, not doubt: a
   * fan-out is 5N+1 calls where the single-shot stage is 1, which is the right trade for a real
   * onboarding guide and the wrong one for a demo running on a free tier. When enabled the choice
   * is still made at RUN time (see `createAdaptiveSynthesizeStage`), because whether communities
   * exist is not knowable when the stage list is assembled.
   */
  fanOutSynthesis?: boolean;
  /**
   * V3-P5: run independent stages concurrently (readiness-based). Opt-in — it touches the
   * deterministic spine, and the slices are proven byte-identical either way.
   */
  parallelStages?: boolean;
  /** Speculative prefetch (`SPECULATIVE_PREFETCH=true`). Off unless asked for — see workerAnalysisService. */
  speculativePrefetch?: boolean;
  /**
   * V3-P5 observability: prices per model, for the per-run cost figure. INJECTED rather than baked
   * in — prices change, differ per account, and a stale table would report confident wrong money.
   * Absent ⇒ token counts are still reported and `usd` comes back null (never 0, which reads as free).
   */
  pricing?: PricingTable;
  /** Optional trace sink (Langfuse/Helicone/OTel). Absent ⇒ nothing is exported and no code path
   *  can reach a network, which is what "off in tests" means in practice. */
  traceExporter?: TraceExporter;
  /** Called with the finished trace — the seam the hermetic test asserts through. */
  onTrace?(report: TraceReport): void;
  /** Embedding client for the RAG (AI) stage. When absent (no VOYAGE_API_KEY), RAG is NOT
   *  registered and `configured.ai` simply omits it (the P10 coverage partition stays
   *  correct — an ANTHROPIC-only setup runs Synthesize but not RAG). */
  embeddingClient?: EmbeddingClient;
  /**
   * Where the RAG index's vectors + chunk text go (V3-P2). BOTH are required alongside
   * `embeddingClient`: without them there is nowhere to put an index, so RAG is not
   * registered and the run is deterministic-only-plus-synthesis rather than silently
   * building an index nobody can query. Injected, so the suite passes the in-memory pair.
   */
  vectorStore?: VectorStore;
  textStore?: ChunkTextStore;
  /** Persistent cache for AI completions (LLM-output cache). Defaults to the orchestrator's
   *  per-run in-memory cache when omitted. */
  cache?: AnalysisCacheHandle;
  /** Injectable clock (ms) for deterministic timing in tests. */
  now?: () => number;
}

export interface PipelineJobOutcome {
  analysisId?: string;
  cached: boolean;
  status: PipelineRunStatus;
  /** AI stages that never ran because no provider was configured (see skippedAiStages). */
  skippedStages: PipelineStageId[];
  /** How much of the pipeline this run delivered (V3-P0). */
  runMode: RunMode;
  /** Typed reasons for a degraded run, mirrored onto the result + job. */
  degradations: DegradationNotice[];
}

/** Human-readable note per skippable AI stage, appended to result.warnings. */
const AI_STAGE_NOTES: Record<"synthesize" | "rag", string> = {
  synthesize:
    'AI stage "synthesize" was skipped: this server has no chat provider configured (LLM_PROVIDER and its key). The onboarding guide is unavailable; the map is complete.',
  rag: 'AI stage "rag" was skipped: this server has no embedding provider configured (EMBEDDING_PROVIDER and its key). Ask-the-repo Q&A is unavailable; the map is complete.',
};

/** The note for a run where the visitor chose "map only" (2026-11-25): skipped by request, not by
 *  configuration, so it must not tell anyone to set a key. */
const MAP_ONLY_NOTE = "Map-only run: the AI stages (onboarding guide and Q&A index) were not requested, so nothing was spent. The map is complete.";

/**
 * Which AI stages produced nothing because their provider was never configured?
 *
 * A stage counts as skipped only when BOTH its client is absent AND the final result
 * carries no output for it — so a cache hit that already holds an AI slice is never
 * mislabelled "skipped". This is the signal the UI needs to distinguish "still working"
 * from "never going to run"; without it stages 7-8 sit at "pending" forever while the run
 * reports "completed".
 */
function skippedAiStages(deps: PipelineJobDependencies, result: AnalysisResult, withAi: boolean): PipelineStageId[] {
  const skipped: PipelineStageId[] = [];
  if ((!withAi || !deps.synthesisClient) && !result.ai?.synthesis) skipped.push("synthesize");
  if ((!withAi || !deps.embeddingClient) && !result.ai?.rag) skipped.push("rag");
  return skipped;
}

/** The typed reason behind each skippable AI stage, paired with the human note above. */
const AI_STAGE_DEGRADATION: Record<"synthesize" | "rag", DegradationReason> = {
  synthesize: "no-chat-provider",
  rag: "no-embedding-provider",
};

/**
 * Classify the run's delivered SCOPE (V3-P0).
 *
 * A no-key run legitimately reports status "completed" — every stage that existed ran. What
 * it is not is a full analysis, and `runStatus` has no way to say that. `runMode` does, in a
 * form the UI can branch on rather than inferring from prose in `warnings[]`.
 *
 * `budget-exhausted` is included as a degradation reason because the wallet guard produces
 * exactly the same user-visible shape (AI slices missing) from a different cause, and a
 * banner that cannot tell them apart cannot tell the user what to do about it.
 */
function classifyRun(
  skippedStages: PipelineStageId[],
  statusReason: PipelineStatusReason | undefined,
  options: { mapOnly?: boolean; failedAiStages?: PipelineStageId[] } = {},
): { runMode: RunMode; degradations: DegradationNotice[] } {
  const skippedAi = skippedStages.filter((stage): stage is "synthesize" | "rag" => stage === "synthesize" || stage === "rag");
  const degradations: DegradationNotice[] = options.mapOnly
    ? skippedAi.length
      ? [{ reason: "map-only", detail: MAP_ONLY_NOTE }]
      : []
    : skippedAi.map((stage) => ({ reason: AI_STAGE_DEGRADATION[stage], detail: AI_STAGE_NOTES[stage] }));

  // An AI stage that RAN and FAILED (a provider error, an exhausted prepaid credit) leaves the run
  // "partial" with the map intact. Without its own reason it read as a full run in the UI, which then
  // offered a guide and Q&A that did not exist.
  if (options.failedAiStages?.length) {
    degradations.push({
      reason: "ai-unavailable",
      detail: `AI stage${options.failedAiStages.length === 1 ? "" : "s"} ${options.failedAiStages.join(", ")} failed, so ${
        options.failedAiStages.includes("rag") ? "Q&A is unavailable for this run" : "the onboarding guide is unavailable"
      }. The map is complete.`,
    });
  }

  if (statusReason === "budget-exhausted") {
    degradations.push({
      reason: "budget-exhausted",
      detail:
        "The daily LLM budget was exhausted, so the AI stages were skipped. The deterministic analysis is complete; AI output returns when the budget resets (UTC midnight).",
    });
  }

  return { runMode: degradations.length ? "deterministic-only" : "full", degradations };
}

/**
 * Run one analysis job through the pipeline orchestrator
 * ([ingest, orient, map-structure, inventory, connect, analyze]).
 *
 * - Emits each ProgressEvent over the publisher (→ SSE), plus a terminal done event.
 * - Cache hit (orchestrator-detected) → return cached, do NOT re-save.
 * - Cache miss with a usable result (completed/partial) → persist to Mongo keyed on
 *   the resolved commit SHA (the same key the orchestrator's cache lookup reads).
 * - failed/aborted runs are NOT persisted (incomplete data must not poison the cache).
 * - Surfaces the run status onto the job record.
 */
export async function runAnalysisJob(
  payload: AnalysisJobPayload,
  deps: PipelineJobDependencies,
): Promise<PipelineJobOutcome> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  let clonedPath: string | undefined;

  // Wrap the cloner so we can clean up the working tree afterwards (the resolved
  // repoPath lives on ctx, which the caller doesn't see).
  const cloner: RepoCloner = {
    clone: async (request) => {
      const cloned = await deps.cloner.clone(request);
      clonedPath = cloned.repoPath;
      return cloned;
    },
  };

  // `withAi: false` is a "map only" run: the AI stages are not registered at all, so nothing is spent.
  const withAi = payload.withAi !== false;
  const cacheLookup: CachedAnalysisLookup = {
    findCached: async ({ commitSha }) => {
      const cached = await deps.service.findCachedAnalysis({ payload: { ...payload, commitSha }, commitSha });
      if (!cached) return null;
      // A map-only result is a miss for an AI request this worker can serve (re-saved under the same
      // key, so the next AI request is a hit). A map request accepts any result.
      const available = { chat: Boolean(deps.synthesisClient), embeddings: Boolean(deps.embeddingClient && deps.vectorStore && deps.textStore) };
      return withAi && lacksAvailableAi(cached.result, available) ? null : cached.result;
    },
  };

  const input: PipelineInput = {
    jobId: payload.jobId,
    repositoryRef: payload.repositoryRef,
    mode: payload.mode,
    analyzerVersion: payload.analyzerVersion,
    requestedCommitSha: payload.commitSha,
  };

  await deps.service.updateJob(payload.jobId, {
    status: "cloning",
    progress: 0.1,
    currentStep: "Ingesting repository.",
  });

  // --- V3-P5 OBSERVABILITY ---------------------------------------------------
  // One tracer per JOB, not per process: a trace is the unit a human replays, and a process-wide
  // tracer would interleave concurrent jobs into one unreadable tree.
  const tracer = createRecordingTracer({
    traceId: payload.jobId,
    ...(deps.pricing ? { pricing: deps.pricing } : {}),
  });
  const runSpan = tracer.startSpan("run", "run", {
    jobId: payload.jobId,
    repo: `${payload.repositoryRef.owner ?? ""}/${payload.repositoryRef.name}`,
    mode: payload.mode,
    analyzerVersion: payload.analyzerVersion,
  });
  /** Open stage spans, so the emitter can close the right one. */
  const stageSpans = new Map<string, ReturnType<typeof runSpan.child>>();

  // MAP PREVIEW. The orchestrator calls this once, when the map is complete and an AI stage is still
  // running (never for a map-only run or a cache hit). The save is best-effort and never awaited by
  // the run; it is remembered so the cleanup in `finally` runs after it, not racing it.
  const preview: { saving: Promise<void> | null } = { saving: null };
  const previewStore = deps.previewStore;
  const onDeterministicReady = previewStore
    ? (result: AnalysisResult): void => {
        preview.saving = previewStore.save(payload.jobId, slimPreviewResult(result)).catch((error: unknown) => {
          console.warn(
            `[worker] map preview not saved for job ${payload.jobId} (non-fatal): ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }
    : undefined;

  /**
   * Close the run span and hand the trace on. Idempotent, and it NEVER throws: an observability
   * layer that can fail the run it observes is worse than none, and it would fail in exactly the
   * situation you most need the trace.
   */
  let traceFinished = false;
  const finishTrace = async (status: "ok" | "error", error?: string): Promise<void> => {
    if (traceFinished) return;
    traceFinished = true;
    try {
      // Any stage span still open means the run ended mid-stage; ending them keeps the trace
      // COMPLETE so its durations are facts rather than lower bounds.
      for (const [stage, span] of stageSpans) {
        span.addEvent("unfinished", { stage });
        span.end();
      }
      stageSpans.clear();
      runSpan.setStatus(status, error);
      runSpan.end();
      const report = tracer.report();
      deps.onTrace?.(report);
      if (deps.traceExporter) await deps.traceExporter.export(report);
      // Only the header lines: the full span tree belongs in an exporter, not in a worker's stdout.
      console.log(renderTrace(report).split("\n").slice(0, 2).join(" | "));
    } catch (traceError) {
      console.warn(
        `[worker] trace finalisation failed (ignored): ${traceError instanceof Error ? traceError.message : String(traceError)}`,
      );
    }
  };

  try {
    const stages: PipelineStage[] = [
      createIngestStage({
        cloner,
        measureRepoSize: deps.measureRepoSize,
        now,
        ...(deps.maxRepoFiles ? { maxFiles: deps.maxRepoFiles } : {}),
        ...(deps.maxRepoBytes ? { maxBytes: deps.maxRepoBytes } : {}),
      }),
      createOrientStage({ readFile: deps.readFile, now }),
      createMapStructureStage({
        readDir: deps.readDir,
        readFile: deps.readFile,
        ...(deps.trackedFiles ? { trackedFiles: deps.trackedFiles } : {}),
        now,
      }),
      createInventoryStage({ readFile: deps.readFile, now }),
      createConnectStage({ readFile: deps.readFile, now }),
      createAnalyzeStage({ now }),
    ];
    // Synthesize (AI) is registered only when an LLM client is configured (owner's keys).
    // Without it the pipeline runs deterministic-only; with it, an AI failure degrades to
    // "partial" (deterministic slices intact), never "failed".
    if (withAi && deps.synthesisClient) {
      const singleShot = createSynthesizeStage({ client: deps.synthesisClient, now });
      if (deps.fanOutSynthesis) {
        stages.push(
          createAdaptiveSynthesizeStage({
            fanOut: createFanOutSynthesizeStage({ chatClient: deps.synthesisClient, now }),
            singleShot,
            onChoice: (choice, reason) => console.log(`[worker] synthesize path: ${choice} (${reason}).`),
          }),
        );
      } else {
        stages.push(singleShot);
      }
    }
    // RAG (AI, stage 8) registers only when an embedding client is configured. It reuses
    // the same readFile abstraction (disk path) and the same cache handle (both the
    // embedding cache and the SHA-keyed chunk-plan cache live there, namespaced).
    if (withAi && deps.embeddingClient && deps.vectorStore && deps.textStore) {
      stages.push(
        createRagStage({
          client: deps.embeddingClient,
          vectorStore: deps.vectorStore,
          textStore: deps.textStore,
          readFile: deps.readFile,
          ...(deps.maxIndexChunks ? { maxChunks: deps.maxIndexChunks } : {}),
          ...(deps.embeddingConcurrency ? { embedConcurrency: deps.embeddingConcurrency } : {}),
          ...(deps.embeddingCache === false ? { embeddingCache: false } : {}),
          now,
        }),
      );
    }
    const { result: ranResult, cached, speculation } = await runPipeline(stages, input, {
      emit: (event) => {
        // Spans are derived from the EXISTING progress events rather than by instrumenting each
        // stage: the events already carry stage, status, duration and a preview, so a second
        // instrumentation path would be a second thing to keep in step — and it would miss any
        // stage that forgot to call it.
        // COST ATTRIBUTION (V3-FINAL). `recordUsage` had no production call site at all: the
        // recording tracer's headline claim — "cost is MEASURED, not estimated" — reported $0.00 for
        // every run because nothing ever fed it a number.
        //
        // Handled for EVERY event, not just terminal ones, and that is the load-bearing part: an AI
        // stage's terminal event only exists on the success path, so attributing cost only there
        // would report zero for a run that spent money across three rejected attempts and then
        // failed. The stages emit an interim event per provider call carrying its usage.
        //
        // `model` rides `preview` because that is where a flat JSON-safe attribute belongs, and the
        // pricing table is keyed by it; without it `computeCost` reports an UNPRICED total rather
        // than a wrong one.
        if (event.usage) {
          const open = stageSpans.get(event.stage);
          const span = open ?? runSpan.child(`stage:${event.stage}`, "stage", { kind: event.kind });
          // Kept OPEN: an interim event means the stage is still running, and ending its span here
          // would make the trace's durations lower bounds again.
          stageSpans.set(event.stage, span);
          span.recordUsage(event.usage);
          // `model` is set BARE, not namespaced under `preview.`, because that is the attribute
          // `computeCost` looks up in the pricing table. Namespacing it (as every other preview key
          // is) would leave every span unpriced with no visible cause.
          if (typeof event.preview?.model === "string") span.setAttribute("model", event.preview.model);
        }
        if (event.status === "completed" || event.status === "failed" || event.status === "skipped") {
          const open = stageSpans.get(event.stage);
          const span = open ?? runSpan.child(`stage:${event.stage}`, "stage", { kind: event.kind });
          if (event.durationMs !== undefined) span.setAttribute("reportedDurationMs", event.durationMs);
          for (const [key, value] of Object.entries(event.preview ?? {})) {
            if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
              span.setAttribute(`preview.${key}`, value);
            }
          }
          // Same reason as above: the pricing lookup keys on a bare `model`.
          if (typeof event.preview?.model === "string") span.setAttribute("model", event.preview.model);
          // Recorded here too for a stage that reports usage only on its terminal event (RAG, whose
          // spend is one aggregate). `addUsage` sums, so a stage that reported interim usage as well
          // is not double-counted — the terminal event of such a stage carries no `usage`.
          if (event.usage && !open) span.recordUsage(event.usage);
          if (event.status === "failed") span.setStatus("error", event.error?.message ?? "stage failed");
          else if (event.status === "skipped") span.addEvent("skipped", { detail: event.detail ?? "" });
          span.end();
          stageSpans.delete(event.stage);
        }
        void deps.publisher.publishProgress(payload.jobId, event);
        // Persist to the replay buffer (#20) so a late connection still sees this stage.
        void deps.eventLog?.append(payload.jobId, { kind: "progress", jobId: payload.jobId, event });
      },
      cacheLookup,
      cache: deps.cache,
      budget: deps.budget,
      now,
      ...(deps.parallelStages ? { schedule: "layered" as const } : {}),
      speculate: deps.speculativePrefetch === true,
      ...(onDeterministicReady ? { onDeterministicReady } : {}),
    });

    // Speculation onto the run SPAN, so the hit rate is queryable in the trace rather than only
    // greppable in stdout. This is the number that decides whether the prefetch is worth keeping: a
    // rate near zero means the prediction is wrong and the CPU is being burned for nothing.
    if (speculation && speculation.launched > 0) {
      runSpan.setAttributes({
        "speculation.launched": speculation.launched,
        "speculation.hits": speculation.hits,
        "speculation.discarded": speculation.discarded,
        "speculation.failed": speculation.failed,
        "speculation.hitRate": speculation.hitRate,
      });
      runSpan.addEvent("speculation", { claimed: speculation.labels.hit.join(", ") || "(none)" });
    }

    // An unconfigured AI stage is recorded on the result itself (warnings, persisted with
    // the analysis) as well as on the job record below, so the omission survives a reload
    // and a cache hit instead of living only in this process's stdout.
    const skippedStages = skippedAiStages(deps, ranResult, withAi);
    // `warnings` is required by the contract but a cached document persisted by an older
    // analyzer may predate it, so treat it as optional here rather than trusting the type.
    const existingWarnings = ranResult.warnings ?? [];
    // A run whose DETERMINISTIC part failed (too large, clone error) has no map, so the AI notes —
    // which all end "the map is complete" — would be false there. Its own error says what happened.
    const deterministicFailed = ranResult.pipeline?.status === "failed" || ranResult.pipeline?.status === "aborted";
    const notes = (
      deterministicFailed
        ? []
        : withAi
          ? skippedStages.map((stage) => AI_STAGE_NOTES[stage as "synthesize" | "rag"])
          : skippedStages.length
            ? [MAP_ONLY_NOTE]
            : []
    ).filter((note) => note && !existingWarnings.includes(note));
    const withWarnings: AnalysisResult = notes.length
      ? { ...ranResult, warnings: [...existingWarnings, ...notes] }
      : ranResult;

    const status: PipelineRunStatus = cached ? "completed" : withWarnings.pipeline?.status ?? "completed";
    const statusReasonForMode = cached ? undefined : withWarnings.pipeline?.statusReason;

    // MEASURED COST ONTO THE RESULT (V3-FINAL). Read from the tracer, which by now holds every AI
    // stage's provider read-back — the stage spans were ended by the emitter as their events arrived.
    // Attached BEFORE `saveAnalysis`, because a cost computed after persistence is a cost no reader
    // ever sees; that is precisely why nothing durable carried one before.
    //
    // Omitted when nothing was spent, so absent means "not known / nothing spent" and never "free".
    // `usd` stays NULL when a contributing model has no configured price (see `pricingFromEnv`) —
    // visibly incomplete beats confidently wrong, and the TOKENS are measured regardless.
    const runCost = tracer.report().cost;
    const spentSomething = runCost.inputTokens > 0 || runCost.outputTokens > 0;

    // V3-P0: classify the delivered SCOPE, not just the status. A no-key run is a legitimate
    // "completed" that is nonetheless not a full analysis; `runMode` says so in a form the UI
    // can branch on, and it rides the RESULT so it survives persistence and a later cache hit.
    const failedAiStages = cached
      ? []
      : (withWarnings.pipeline?.stages ?? [])
          .filter((stage) => stage.status === "failed" && (stage.stage === "synthesize" || stage.stage === "rag"))
          .map((stage) => stage.stage as PipelineStageId);
    const classified = classifyRun(skippedStages, statusReasonForMode, { mapOnly: !withAi, failedAiStages });
    const runMode = classified.runMode;
    // Same reason as the notes above: on a failed run only a guardrail reason is true (e.g. budget).
    const degradations = deterministicFailed
      ? classified.degradations.filter((notice) => notice.reason === "budget-exhausted")
      : classified.degradations;
    const result: AnalysisResult = {
      ...withWarnings,
      runMode,
      ...(degradations.length ? { degradations } : {}),
      ...(spentSomething ? { cost: runCost } : {}),
    };
    let analysisId = cached ? result.id : undefined;

    const shouldSave = !cached && (status === "completed" || status === "partial");
    if (shouldSave) {
      const saved = await deps.service.saveAnalysis({
        payload: { ...payload, commitSha: result.commitSha ?? payload.commitSha },
        result,
        durationMs: now() - startedAt,
        commitSha: result.commitSha,
      });
      analysisId = saved.analysisId;
    }

    // A guardrail outcome (repo-too-large / budget-exhausted) carries a distinct typed
    // reason so the UI can say "too large" / "at capacity" rather than a generic failure.
    const statusReason = statusReasonForMode;
    // THE REAL CAUSE, PERSISTED. A stage failure does not throw: the orchestrator catches it and
    // RETURNS a summary with status "failed", so this non-throwing path -- not the catch below --
    // is what records a failed run. It previously wrote no `error`, so the exact message ("server
    // certificate verification failed", a provider 401) lived only in the run summary and the API
    // answered "Analysis failed.", the one string that says nothing. `error` is already whitelisted
    // by updateAnalysisJob and is already the fallback for `message`, so surfacing it costs one
    // field and no new contract.
    const failedStage = withWarnings.pipeline?.stages?.find((stage) => stage.status === "failed");
    await deps.service.updateJob(payload.jobId, {
      status: toJobStatus(status),
      runStatus: status,
      ...(statusReason ? { runStatusReason: statusReason } : {}),
      ...(skippedStages.length ? { skippedStages } : {}),
      runMode,
      ...(degradations.length ? { degradations } : {}),
      progress: 1,
      currentStep: cached ? "Cached analysis returned." : `Analysis ${status}.`,
      ...(failedStage?.error ? { error: failedStage.error } : {}),
      analysisId,
      cached,
      commitSha: result.commitSha,
    });

    await deps.eventLog?.append(payload.jobId, { kind: "done", jobId: payload.jobId, status });
    await deps.publisher.publishDone(payload.jobId, status);
    await finishTrace(status === "failed" ? "error" : "ok", status === "failed" ? "run failed" : undefined);
    return { analysisId, cached, status, skippedStages, runMode, degradations };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown analysis error.";
    // The trace is finished on the FAILURE path too. A tracer that only reported successful runs
    // would be blind to exactly the runs anyone wants to look at.
    await finishTrace("error", message);
    await deps.service.updateJob(payload.jobId, {
      status: "failed",
      runStatus: "failed",
      progress: 0,
      currentStep: "Analysis failed.",
      error: message,
    });
    await deps.eventLog?.append(payload.jobId, { kind: "done", jobId: payload.jobId, status: "failed" });
    await deps.publisher.publishDone(payload.jobId, "failed");
    throw error;
  } finally {
    // The final result (or the failure) supersedes the preview. After `done` was published, so the
    // client is never kept waiting on it; only when a save was started, so a map-only run or a cache
    // hit costs no extra round trip. The TTL index removes any preview this misses.
    if (preview.saving && previewStore) {
      await preview.saving;
      await previewStore.remove(payload.jobId).catch((error: unknown) => {
        console.warn(
          `[worker] map preview not deleted for job ${payload.jobId} (non-fatal; it expires): ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
    if (clonedPath && deps.cleanupRepo) {
      await deps.cleanupRepo(clonedPath).catch(() => undefined);
    }
  }
}

/** Job lifecycle enum has no partial/aborted; map run status onto completed/failed. */
function toJobStatus(status: PipelineRunStatus): JobStatus {
  return status === "failed" || status === "aborted" ? "failed" : "completed";
}
