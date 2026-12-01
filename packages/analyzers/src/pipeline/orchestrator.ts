import type {
  AiAnalysis,
  AnalysisResult,
  AnalysisResultSlices,
  AnalysisSliceKey,
  AnalysisCacheHandle,
  BudgetHandle,
  PipelineContext,
  PipelineInput,
  PipelineLogger,
  PipelineRunSummary,
  PipelineStage,
  PipelineStageId,
  PipelineStatusReason,
  ProgressEvent,
  RepositoryRef,
  StageEmbeddingTarget,
  StageRunRecord,
  StageStatus,
  EntryPoint,
} from "@codeflow/shared-types";
import { statusReasonOf } from "./errors.js";
import { computeLayers, describeSchedule, STAGE_READS } from "./schedule.js";
import { createSpeculator, isSpeculationSource, type SpeculationStats, type Speculator } from "./speculation.js";
import { deriveIssues } from "./issues.js";
import { deriveSummary } from "./summary.js";

/** A sink for progress events (e.g. the SSE writer in the worker). */
export type PipelineEmitter = (event: ProgressEvent) => void;

/**
 * Looks up a previously-saved AnalysisResult by commit SHA (the Mongo analysis
 * cache). The orchestrator consults this once Ingest has populated ctx.commitSha;
 * a hit short-circuits the run. Distinct from PipelineContext.cache (content/prompt
 * cache). Kept behind an interface so tests can fake it.
 */
export interface CachedAnalysisLookup {
  findCached(input: {
    repositoryRef: RepositoryRef;
    commitSha: string;
    analyzerVersion: string;
  }): Promise<AnalysisResult | null>;
}

export interface RunPipelineOptions {
  /** Authoritative progress sink. Also wired onto ctx.emit for interim events. */
  emit?: PipelineEmitter;
  logger?: PipelineLogger;
  /** Generic content/prompt cache handed to stages via ctx.cache (NOT the Mongo
   *  analysis-by-SHA cache). Defaults to an in-memory no-op. */
  cache?: AnalysisCacheHandle;
  /** Global daily LLM-spend ceiling (Guard 5), handed to AI stages via ctx.budget.
   *  Undefined ⇒ no budget guard (the AI stages call providers unconditionally). */
  budget?: BudgetHandle;
  /** Mongo analysis-by-SHA cache. Checked once Ingest populates ctx.commitSha; a hit
   *  short-circuits the run and returns the cached result. */
  cacheLookup?: CachedAnalysisLookup;
  signal?: AbortSignal;
  /** Injectable clock (ms) for deterministic timing in tests. */
  now?: () => number;
  /**
   * How stages are executed (V3-P5 task 1).
   *
   * `"sequential"` (default) runs them in declared order, one at a time — the behaviour every
   * earlier phase was built and tested against.
   *
   * `"layered"` computes the stage DAG (see `./schedule.js`) and runs the members of each layer
   * CONCURRENTLY. In this pipeline exactly one layer is wider than 1 — `synthesize` ∥ `rag` — and
   * those are the two provider-bound stages, so it is the layer worth having.
   *
   * Opt-in rather than the default, deliberately: this is the deterministic spine, and the
   * invariant is that the same input yields byte-identical slices. Layered execution PRESERVES
   * that — each layer member gets the same FROZEN `ctx.prior`, slices are assigned in declared
   * order, records and events stay in declared order — and a test asserts the two modes produce
   * identical results. But "proven identical" and "the default" are different bars, and the escape
   * hatch costs one line.
   */
  schedule?: "sequential" | "layered";
  /**
   * Speculative prefetch (V3-P5 task 1 — wired V3-FINAL). Default ON.
   *
   * WHAT IT DOES. Once a stage's declared reads are satisfied but before the stage runs, the
   * orchestrator asks that stage (if it implements `StageSpeculationSource`) what it will want, and
   * launches those tasks in the background. The stage then `claim()`s them when it runs. On this
   * pipeline the one that pays for itself is RAG's chunk plan: a pure disk+CPU pass over every
   * source file, which becomes computable the moment `connect` lands and is otherwise paid AFTER
   * `synthesize` has finished waiting on a provider. Computing it during that wait costs wall-clock
   * nothing.
   *
   * WHY IT IS SAFE TO DEFAULT ON, where layered scheduling is not. A speculation is the SAME
   * function over the SAME inputs — the staged value is byte-identical to the one the stage would
   * have computed, which a test asserts by running both ways and comparing the slice. And nothing
   * unvalidated can leak: staged values reach the shared cache only through `commit()`, and only for
   * keys a stage actually asked for. A run that fails rolls back and the cache never sees them.
   *
   * `false` turns it off entirely — no speculator is created, `ctx.speculator` is absent, and every
   * stage computes its own inputs exactly as it did before.
   */
  speculate?: boolean;
  /**
   * Called ONCE with a PREVIEW of the result, the moment every deterministic stage has completed
   * while at least one AI stage has still to finish — so a client can show the map while the guide
   * and the Q&A index are being built. On the hosted demo (2026-12-01, AnshulMohanty/Code_Flow) the
   * map was complete 31 s into a 115 s run, and the visitor saw nothing until the end.
   *
   * Not called for a run with no AI stages (nothing to wait for), a cache hit or an AI-only retry
   * (the map came from the cache, so there is nothing new to show early), or a run whose
   * deterministic part failed or was aborted.
   *
   * The preview says it is unfinished: AI stages are listed "running" (already launched) or
   * "pending", `pipeline.status` is "partial", `pipeline.inProgress` is true, there is no
   * `completedAt`, and `producedBy` lists only the stages that completed.
   *
   * FIRE-AND-FORGET: invoked on a microtask; a throw or rejection is logged and ignored, and the run
   * never waits for it. A preview is a convenience and must not be able to fail or slow a run.
   */
  onDeterministicReady?: (result: AnalysisResult) => void | Promise<void>;
}

export interface PipelineRunResult {
  result: AnalysisResult;
  /** True when Ingest found a cached analysis and short-circuited the run. */
  cached: boolean;
  /**
   * What speculation actually did, when it ran. Absent when `speculate: false` or on a cache
   * short-circuit (nothing was speculated).
   *
   * `hitRate` is the number that decides whether speculating is worth doing at all: a rate near zero
   * means the prediction is wrong and the CPU is being burned for nothing. Reported rather than
   * assumed, because a latency feature nobody measures is a latency feature nobody can retire.
   */
  speculation?: SpeculationStats;
}

const SLICE_VERSION = 1;

/** What a stage returns, as far as the orchestrator's bookkeeping cares. */
type StageResultLike = Awaited<ReturnType<PipelineStage["run"]>>;

/**
 * A launched-but-not-yet-consumed stage. The error is CAPTURED rather than left to reject, so a
 * layer's failure cannot become an unhandled rejection while a sibling is still running — it waits
 * to be rethrown on the consume path, where the existing error contract handles it.
 */
type LaunchedStage =
  | { ok: true; value: StageResultLike; startedAt: number; durationMs: number }
  | { ok: false; error: unknown; startedAt: number; durationMs: number };

/**
 * Run stages in declared order. Assembles the AnalysisResult by per-key slice
 * assignment (never a deep-merge), emits one ProgressEvent per stage, and applies
 * the error contract (see @codeflow/shared-types):
 *   - deterministic stage fails  → run "failed", dependents skipped, partial returned
 *   - AI stage fails             → run "partial", deterministic result intact
 *   - abort signal               → remaining stages skipped
 */
export async function runPipeline(
  stages: readonly PipelineStage[],
  input: PipelineInput,
  options: RunPipelineOptions = {},
): Promise<PipelineRunResult> {
  const now = options.now ?? Date.now;
  const emit = options.emit;
  const logger = options.logger ?? noopLogger;
  const signal = options.signal;

  const runStartedAt = now();
  const slices: Partial<AnalysisResultSlices> = {};
  const records: StageRunRecord[] = [];
  const warnings: string[] = [];

  const cache = options.cache ?? createMemoryCache();
  // Created here, not per stage: staging is per RUN, and a speculator per stage could not stage a
  // value for a LATER stage — which is the only kind of speculation this pipeline has.
  //
  // maxConcurrent 1, deliberately below the module default of 3. The declared task on this pipeline
  // is a full disk+CPU pass over the repository, and running two of those beside `connect` (which is
  // itself parse-bound) would take CPU from the critical path to save time off it. Speculation must
  // never starve the work it is trying to speed up.
  const speculator: Speculator | null =
    options.speculate === false ? null : createSpeculator({ cache, maxConcurrent: 1, logger });

  const ctx: PipelineContext = {
    prior: {},
    cache,
    budget: options.budget,
    logger,
    signal: signal ?? new AbortController().signal,
    emit,
    ...(speculator ? { speculator } : {}),
  };

  /** Real elapsed span per layered stage, captured at launch (see the consume path). */
  const layerDurations = new Map<PipelineStageId, number>();
  let deterministicFailed = false;
  let aiFailed = false;
  let aborted = false;
  let statusReason: PipelineStatusReason | undefined;
  let cacheChecked = false;
  const stageCount = stages.length;
  // Stage IDs already covered by a reused cached result (AI-only retry) — these are NOT
  // re-run; their slices are seeded from the cache. Populated by the cache decision below.
  let coveredStageIds = new Set<PipelineStageId>();

  // --- Pre-Ingest cache decision ---------------------------------------------
  // The cloner resolves the commit SHA only by cloning, so to skip the clone on a hit /
  // AI-only retry the decision MUST happen before Ingest, keyed on the caller-known SHA.
  if (options.cacheLookup && input.requestedCommitSha) {
    const cached = await options.cacheLookup.findCached({
      repositoryRef: input.repositoryRef,
      commitSha: input.requestedCommitSha,
      analyzerVersion: input.analyzerVersion,
    });
    const decision = decideCacheAction(cached, stages);
    if (decision.action === "full-hit") {
      logger.info("Cache full hit (pre-ingest); returning cached result, no stages run.", {
        commitSha: input.requestedCommitSha,
      });
      // Nothing has been speculated yet (no stage has run), but rolling back is unconditional rather
      // than conditional on that staying true — a future reordering must not be able to leak a
      // staged value into the cache on a path that ran no stages.
      speculator?.rollback();
      return { result: decision.result, cached: true };
    }
    if (decision.action === "ai-retry") {
      logger.info("Cache AI-only retry (pre-ingest); seeding deterministic slices, skipping clone.", {
        commitSha: input.requestedCommitSha,
        uncoveredAiStages: [...decision.uncoveredAiStageIds],
      });
      coveredStageIds = coveredStageIdSet(decision.result, stages);
      seedSlicesFromResult(slices, decision.result, coveredStageIds);
      ctx.commitSha = decision.result.commitSha ?? input.requestedCommitSha;
      cacheChecked = true; // do not re-check post-ingest
    }
    // miss → fall through to a normal run; leave cacheChecked false so the post-ingest
    // check can still try by the RESOLVED sha (covers a branch/unknown-sha first analysis).
  }

  // --- Parallel execution by DEPENDENCY READINESS (V3-P5 task 1) --------------
  //
  // A first implementation used pure LAYER BARRIERS and measurably under-parallelised this DAG. The
  // measured layer shape is [1,1,1,1,1,2,1]: `rag` reads only {graph, structure, inventory}, so it
  // becomes ready alongside `analyze` — and a layer barrier then blocks `synthesize` (which needs
  // `metrics`) behind `rag` finishing. That serialises the slow embedding stage against the slow
  // synthesis stage, which is exactly the pair worth overlapping.
  //
  // So a stage is launched as soon as ITS OWN declared reads are satisfied, not when its layer is.
  // On this pipeline that means `rag` starts right after `connect`, `analyze` runs beside it, and
  // `synthesize` launches the moment `metrics` lands — while `rag` is still in flight.
  //
  // DETERMINISM, which is the invariant that had to survive: each stage is launched with a snapshot
  // containing every slice it declared, slices are per-key and written by exactly one stage, and
  // nothing mutates a slice after assignment. So a stage sees identical inputs regardless of WHEN it
  // launched, and results are assigned in declared order. The result is byte-identical to the
  // sequential run — asserted by a test.
  const layered = options.schedule === "layered";
  if (layered) logger.info(`Pipeline schedule: ${describeSchedule(computeLayers(stages))}`);
  const producedBy = new Map<AnalysisSliceKey, PipelineStageId>();
  for (const stage of stages) for (const key of stage.owns) producedBy.set(key, stage.id);
  const ingestPresent = stages.some((stage) => stage.id === "ingest");
  /** Stage ids whose results have been folded into `slices`. */
  const settled = new Set<PipelineStageId>();
  /** Launched-but-not-yet-consumed outcomes, keyed by stage id. */
  const launched = new Map<PipelineStageId, Promise<LaunchedStage>>();

  /** True when every declared read of `stage` is already assigned (and Ingest has run). */
  const readyToLaunch = (stage: PipelineStage): boolean => {
    if (ingestPresent && stage.id !== "ingest" && !settled.has("ingest")) return false;
    for (const key of STAGE_READS[stage.id] ?? []) {
      const producer = producedBy.get(key);
      // A slice nobody in this run produces is not a dependency — the pipeline legitimately runs
      // without the AI stages, and a phantom dependency would deadlock those runs.
      if (!producer || producer === stage.id) continue;
      if (!settled.has(producer)) return false;
    }
    return true;
  };

  /**
   * Launch every not-yet-launched stage whose reads are satisfied.
   *
   * Called AFTER the post-Ingest cache decision rather than immediately after slice assignment,
   * because that decision can seed slices and change `coveredStageIds` — launching before it could
   * start a stage the cache was about to make unnecessary.
   */
  const launchReady = () => {
    if (!layered) return;
    for (const candidate of stages) {
      if (launched.has(candidate.id) || settled.has(candidate.id)) continue;
      if (coveredStageIds.has(candidate.id)) continue;
      if (aborted || signal?.aborted || deterministicFailed) continue;
      // INGEST IS NEVER LAUNCHED, and this is a correctness requirement rather than an optimisation.
      // Ingest is the one stage that MUTATES `ctx` (it resolves `repoPath` and `commitSha`), and a
      // launched stage receives its own `{...ctx, prior}` copy — so a mutation inside a launched
      // Ingest would land on the copy and never reach the stages that need it. Found by the
      // local-first CLI, whose first stage does exactly that; it would equally have broken a hosted
      // run with layered scheduling enabled. Launching Ingest also buys nothing: everything else
      // depends on it, so it is a barrier by construction.
      if (candidate.id === "ingest") continue;
      if (!readyToLaunch(candidate)) continue;
      const snapshot = { ...slices };
      const candidateCtx: PipelineContext = { ...ctx, prior: snapshot };
      const at = now();
      launched.set(
        candidate.id,
        candidate
          .run(input, candidateCtx)
          .then((value) => ({ ok: true as const, value, startedAt: at, durationMs: now() - at }))
          .catch((error: unknown) => ({ ok: false as const, error, startedAt: at, durationMs: now() - at })),
      );
    }
  };

  /** Stage ids whose speculations have already been launched — never speculate the same twice. */
  const speculated = new Set<PipelineStageId>();

  /**
   * Launch the declared speculations of every stage that COULD run but has not started.
   *
   * "Could run but has not started" is the whole window, and it is why this lives in the
   * orchestrator: it is the only place that knows both facts. Called in sequential mode as well as
   * layered — and sequential is where it matters most, because there `rag` runs strictly AFTER
   * `synthesize` has finished waiting on a provider, so the wait is entirely unused.
   */
  const launchSpeculations = () => {
    if (!speculator) return;
    if (aborted || signal?.aborted || deterministicFailed) return;
    for (const candidate of stages) {
      if (speculated.has(candidate.id) || settled.has(candidate.id)) continue;
      if (coveredStageIds.has(candidate.id)) continue;
      // Already in flight (layered) ⇒ the window has closed; it is computing the thing itself now.
      if (launched.has(candidate.id)) continue;
      // Ingest MUTATES ctx, so it cannot be speculated for — same reason it is never launched.
      if (candidate.id === "ingest") continue;
      if (!isSpeculationSource(candidate)) continue;
      if (!readyToLaunch(candidate)) continue;

      speculated.add(candidate.id);
      let tasks;
      try {
        tasks = candidate.speculations({
          // The SAME snapshot the stage will receive, so a speculation cannot be computed from
          // slices the stage itself will not see.
          prior: { ...slices },
          ...(ctx.repoPath !== undefined ? { repoPath: ctx.repoPath } : {}),
          ...(ctx.commitSha !== undefined ? { commitSha: ctx.commitSha } : {}),
        });
      } catch (error) {
        // A declaration that throws is a non-event, like a failed speculation: this is an
        // optimisation asking a question, and it must not be able to fail the run.
        logger.warn(`Speculation declaration for stage "${candidate.id}" threw (ignored).`, {
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      for (const task of tasks) speculator.speculate(task);
      if (tasks.length > 0) {
        logger.info(`Speculating ${tasks.length} task(s) for stage "${candidate.id}": ${tasks.map((task) => task.label).join(", ")}`);
      }
    }
  };

  /** Set once the map preview has been handed out — see `onDeterministicReady`. */
  let previewSent = false;

  /**
   * Hand out the map preview if this is the moment: every deterministic stage ran and completed in
   * THIS run, and an AI stage has still to finish. Built from a COPY of the slices (the project-type
   * reconciliation writes the slice object it is given), so the run's own slices are untouched.
   */
  const maybeSendPreview = () => {
    const hook = options.onDeterministicReady;
    if (!hook || previewSent) return;
    // An AI-only retry seeded the map from the cache: there is nothing new to show early.
    if (coveredStageIds.size > 0) return;
    if (deterministicFailed || aborted || signal?.aborted) return;
    const deterministic = stages.filter((candidate) => candidate.kind === "deterministic");
    const ai = stages.filter((candidate) => candidate.kind === "ai");
    if (deterministic.length === 0 || ai.length === 0) return;
    if (!deterministic.every((candidate) => settled.has(candidate.id))) return;
    const finished = new Set(records.map((record) => record.stage));
    if (ai.every((candidate) => finished.has(candidate.id))) return;

    previewSent = true;
    try {
      const previewSlices: Partial<AnalysisResultSlices> = { ...slices };
      reconcileProjectType(previewSlices, noopLogger);
      const previewSummary: PipelineRunSummary = {
        stages: [
          ...records,
          ...stages
            .filter((candidate) => !finished.has(candidate.id))
            .map((candidate): StageRunRecord => ({
              stage: candidate.id,
              kind: candidate.kind,
              status: launched.has(candidate.id) ? "running" : "pending",
            })),
        ],
        status: "partial",
        inProgress: true,
        ...(statusReason ? { statusReason } : {}),
        startedAt: iso(runStartedAt),
      };
      const preview = assembleResult(input, ctx, previewSlices, previewSummary, [...warnings], now);
      void Promise.resolve()
        .then(() => hook(preview))
        .catch((error: unknown) => {
          logger.warn("Map preview hook failed (ignored; the run continues).", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
    } catch (error) {
      logger.warn("Map preview could not be assembled (ignored; the run continues).", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  for (let i = 0; i < stages.length; i++) {
    const stage = stages[i];
    const stageIndex = i + 1;
    const progress = stageIndex / stageCount;

    // Covered by a reused cached result (AI-only retry): do NOT run — record it completed
    // so the re-stamped producedBy stays honest, and emit a "reused" event. For Ingest this
    // is exactly what avoids the clone on an AI-only retry.
    if (coveredStageIds.has(stage.id)) {
      // A cache-covered stage IS settled: its slice was seeded, so downstream reads are satisfied.
      // Without this an AI-only retry would never launch anything in layered mode.
      settled.add(stage.id);
      records.push({ stage: stage.id, kind: stage.kind, status: "completed" });
      emitEvent(emit, {
        input,
        stage,
        stageIndex,
        stageCount,
        status: "completed",
        progress,
        startedAt: now(),
        durationMs: 0,
        now,
        detail: "Reused from cache.",
      });
      continue;
    }

    // Once aborted or a required stage has failed, every remaining stage is skipped.
    if (aborted || signal?.aborted) {
      aborted = true;
      records.push({ stage: stage.id, kind: stage.kind, status: "skipped" });
      emitEvent(emit, {
        input,
        stage,
        stageIndex,
        stageCount,
        status: "skipped",
        progress,
        startedAt: now(),
        durationMs: 0,
        now,
        detail: "Skipped: pipeline aborted.",
      });
      continue;
    }
    if (deterministicFailed) {
      records.push({ stage: stage.id, kind: stage.kind, status: "skipped" });
      emitEvent(emit, {
        input,
        stage,
        stageIndex,
        stageCount,
        status: "skipped",
        progress,
        startedAt: now(),
        durationMs: 0,
        now,
        detail: "Skipped: an earlier required stage failed.",
      });
      continue;
    }

    // Expose accumulated slices to this stage as a read-only snapshot.
    ctx.prior = { ...slices };
    let startedAt = now();

    try {
      // Launch anything now runnable (including this stage, if it has not started yet). Each
      // launched stage gets its OWN ctx with its own frozen `prior` — never the shared mutable one,
      // or reaching the next stage would reassign `ctx.prior` while an earlier one was mid-await.
      launchReady();
      launchSpeculations();

      const pending = launched.get(stage.id);
      let stageResult: StageResultLike;
      if (pending) {
        launched.delete(stage.id);
        const outcome = await pending;
        // Use the LAUNCH time and the real elapsed span, not the moment we got round to consuming
        // this member — otherwise the second stage of a layer reports a duration near zero and the
        // latency numbers become fiction.
        startedAt = outcome.startedAt;
        layerDurations.set(stage.id, outcome.durationMs);
        // Rethrown here so the existing catch below handles a layered failure identically to a
        // sequential one. One error contract, not two.
        if (!outcome.ok) throw outcome.error;
        stageResult = outcome.value;
      } else {
        stageResult = await stage.run(input, ctx);
      }

      // Per-key slice assignment — NOT a deep merge.
      for (const key of stage.owns) {
        const value = (stageResult.partial as Partial<AnalysisResultSlices>)[key];
        if (value !== undefined) {
          assignSlice(slices, key, value);
        }
      }
      settled.add(stage.id);

      const durationMs = layerDurations.get(stage.id) ?? now() - startedAt;
      records.push({ stage: stage.id, kind: stage.kind, status: "completed", startedAt: iso(startedAt), durationMs });
      emitEvent(emit, {
        input,
        stage,
        stageIndex,
        stageCount,
        status: "completed",
        progress,
        startedAt,
        durationMs,
        now,
        detail: stageResult.event.detail,
        preview: stageResult.event.preview,
        // The stage's PROVIDER USAGE, forwarded (V3-FINAL). The orchestrator rebuilds the emitted
        // event rather than passing the stage's through, so a field it does not copy is a field that
        // never leaves the stage — which is why the measured cost reached nothing before.
        usage: stageResult.event.usage,
      });

      // Post-Ingest cache decision (by the RESOLVED sha) — the fallback for when the SHA
      // was not known upfront (branch / first analysis), so the clone was unavoidable.
      // Same three-way decision; an AI-only retry here still skips parse/graph/metrics.
      if (!cacheChecked && options.cacheLookup && ctx.commitSha) {
        cacheChecked = true;
        const cached = await options.cacheLookup.findCached({
          repositoryRef: input.repositoryRef,
          commitSha: ctx.commitSha,
          analyzerVersion: input.analyzerVersion,
        });
        const decision = decideCacheAction(cached, stages);
        if (decision.action === "full-hit") {
          logger.info("Cache full hit (post-ingest); short-circuiting the pipeline.", { commitSha: ctx.commitSha });
          // ROLLBACK, not commit: a full hit means no stage will run, so nothing staged was ever
          // validated. Committing here would write an unclaimed guess into the shared cache.
          speculator?.rollback();
          return { result: decision.result, cached: true };
        }
        if (decision.action === "ai-retry") {
          logger.info("Cache AI-only retry (post-ingest); seeding deterministic slices, skipping their recompute.", {
            commitSha: ctx.commitSha,
            uncoveredAiStages: [...decision.uncoveredAiStageIds],
          });
          coveredStageIds = coveredStageIdSet(decision.result, stages);
          seedSlicesFromResult(slices, decision.result, coveredStageIds);
        } else if (cached) {
          logger.info("Stale cache (deterministic coverage insufficient); full re-run.", {
            commitSha: ctx.commitSha,
            producedBy: cached.producedBy ?? [],
          });
        }
      }

      // Now that this stage's slice is assigned AND the cache decision has settled, anything whose
      // reads are satisfied can start — while this loop moves on to the next declared stage.
      launchReady();
      launchSpeculations();
      // After the launches, so an AI stage already in flight is reported "running", not "pending".
      maybeSendPreview();
    } catch (error) {
      const durationMs = layerDurations.get(stage.id) ?? now() - startedAt;
      const message = error instanceof Error ? error.message : "Unknown stage error.";
      // Capture a typed guardrail reason (repo-too-large / budget-exhausted) if the stage
      // threw one, so the run summary can carry a distinct, machine-readable cause.
      const reason = statusReasonOf(error);
      if (reason) statusReason = reason;
      records.push({ stage: stage.id, kind: stage.kind, status: "failed", startedAt: iso(startedAt), durationMs, error: message });
      emitEvent(emit, {
        input,
        stage,
        stageIndex,
        stageCount,
        status: "failed",
        progress,
        startedAt,
        durationMs,
        now,
        error: { message },
      });

      if (stage.kind === "deterministic") {
        deterministicFailed = true;
        warnings.push(`Required stage "${stage.id}" failed: ${message}`);
        logger.error(`Required stage failed: ${stage.id}`, { error: message });
      } else {
        aiFailed = true;
        warnings.push(`AI stage "${stage.id}" failed (degraded result): ${message}`);
        logger.warn(`AI stage failed: ${stage.id}`, { error: message });
      }
    }
  }

  if (aborted) {
    warnings.push("Pipeline aborted; remaining stages were skipped.");
  }

  // Explicit reconciliation: fold Inventory's hard-evidence project-type verdict into
  // the SINGLE canonical orientation.projectType. No stage reaches into another's slice
  // — the orchestrator owns this cross-slice resolution. Inventory wins on hard
  // evidence (it only emits a signal then); otherwise Orient's heuristic stands.
  reconcileProjectType(slices, logger);

  const status: PipelineRunSummary["status"] = deterministicFailed
    ? "failed"
    : aborted
      ? "aborted"
      : aiFailed
        ? "partial"
        : "completed";

  const runSummary: PipelineRunSummary = {
    stages: records,
    status,
    ...(statusReason ? { statusReason } : {}),
    startedAt: iso(runStartedAt),
    completedAt: iso(now()),
  };

  // --- Settle speculation -----------------------------------------------------
  // COMMIT promotes only what a stage actually claimed; everything else is discarded. On a failed or
  // aborted run, ROLLBACK: nothing was validated by a real request, so nothing may reach the shared
  // cache. That asymmetry is the whole point of the staging layer — a wrong guess costs the CPU it
  // used and nothing else.
  let speculation: SpeculationStats | undefined;
  if (speculator) {
    speculation =
      deterministicFailed || aborted ? speculator.rollback() : await speculator.commit();
    if (speculation.launched > 0) {
      logger.info(
        `Speculation: ${speculation.hits}/${speculation.launched} claimed ` +
          `(hit rate ${(speculation.hitRate * 100).toFixed(0)}%), ${speculation.discarded} discarded, ` +
          `${speculation.failed} failed.`,
      );
    }
  }

  const result = assembleResult(input, ctx, slices, runSummary, warnings, now);
  return { result, cached: false, ...(speculation ? { speculation } : {}) };
}

/**
 * Reconcile the canonical project type. Inventory emits a `projectTypeSignal` ONLY on
 * hard entry-point evidence (a package.json `bin` ⇒ cli). When present, it overrides
 * Orient's heuristic in place on the single `orientation.projectType` field; otherwise
 * Orient's value stands. Requires both slices — a no-op if either is absent.
 */
function reconcileProjectType(slices: Partial<AnalysisResultSlices>, logger: PipelineLogger): void {
  const signal = slices.inventory?.projectTypeSignal;
  const orientation = slices.orientation;
  if (!signal || !orientation) return;
  if (orientation.projectType === signal.projectType) return;
  logger.info("Reconciled projectType from Inventory hard evidence.", {
    from: orientation.projectType,
    to: signal.projectType,
    evidence: signal.evidence,
  });
  slices.orientation = { ...orientation, projectType: signal.projectType };
}

/** Stage IDs that completed (produced their contribution), sorted + deduped. */
function producedStageIds(pipeline: PipelineRunSummary): PipelineStageId[] {
  const completed = pipeline.stages.filter((record) => record.status === "completed").map((record) => record.stage);
  return [...new Set(completed)].sort();
}

// ── Two-tier cache coverage (the wallet fix) ─────────────────────────────────
// producedBy stays an honest sorted list of completed stages; only the INTERPRETATION
// is two-tier. Partition the configured stages by their first-class `kind`:
//   detCovered = configured.deterministic ⊆ producedBy
//   aiCovered  = configured.ai          ⊆ producedBy
// Decision:
//   detCovered && aiCovered  → FULL HIT  (return cached; run nothing; spend nothing)
//   detCovered && !aiCovered → AI-ONLY RETRY (seed from cache, run only uncovered AI stages)
//   !detCovered              → MISS      (full re-analyze)
// Empty configured.ai ⇒ aiCovered trivially true ⇒ collapses to a deterministic-only hit.
// Reusability keys on DETERMINISTIC completeness: a "partial" run (AI failed, all
// deterministic done) is persisted with det-only producedBy and reused as an AI-retry; a
// "failed" run (a deterministic stage failed) is never persisted, so it always misses.

type CacheAction =
  | { action: "full-hit"; result: AnalysisResult }
  | { action: "ai-retry"; result: AnalysisResult; uncoveredAiStageIds: Set<PipelineStageId> }
  | { action: "miss" };

function decideCacheAction(cached: AnalysisResult | null, configured: readonly PipelineStage[]): CacheAction {
  if (!cached || !cached.producedBy) return { action: "miss" };
  const have = new Set(cached.producedBy);
  const detStages = configured.filter((stage) => stage.kind === "deterministic");
  const aiStages = configured.filter((stage) => stage.kind === "ai");

  const detCovered = detStages.every((stage) => have.has(stage.id));
  if (!detCovered) return { action: "miss" };

  const uncoveredAi = aiStages.filter((stage) => !aiStageReusable(stage, cached, have)).map((stage) => stage.id);
  if (uncoveredAi.length === 0) return { action: "full-hit", result: cached };
  return { action: "ai-retry", result: cached, uncoveredAiStageIds: new Set(uncoveredAi) };
}

/**
 * Is the cached contribution of this AI stage REUSABLE under the current configuration?
 * Presence in `producedBy` is necessary but not always sufficient: RAG also requires
 * embedding-space homogeneity — a cached `result.ai.rag` whose `embeddingModel`/
 * `embeddingDim` differs from the currently-selected stage's target is NOT reusable
 * (would mix vector spaces), so RAG counts as uncovered ⇒ re-embed. Derived from the
 * stage's `embeddingTarget` + the cached slice's existing fields (no new flag).
 */
function aiStageReusable(stage: PipelineStage, cached: AnalysisResult, have: Set<PipelineStageId>): boolean {
  if (!have.has(stage.id)) return false;
  const target = (stage as StageEmbeddingTarget).embeddingTarget;
  if (stage.id === "rag" && target) {
    const rag = cached.ai?.rag;
    if (!rag) return false; // producedBy claims rag but the slice is absent → rebuild
    if (rag.embeddingModel !== target.model || rag.embeddingDim !== target.dim) return false;
  }
  return true;
}

/** The configured stages whose cached contribution is reusable (skipped + seeded on
 *  resume). Deterministic stages key on presence; AI stages also pass `aiStageReusable`
 *  (so a vector-space-mismatched RAG slice is NOT treated as covered). */
function coveredStageIdSet(cached: AnalysisResult, configured: readonly PipelineStage[]): Set<PipelineStageId> {
  const have = new Set(cached.producedBy ?? []);
  const covered = new Set<PipelineStageId>();
  for (const stage of configured) {
    const reusable = stage.kind === "deterministic" ? have.has(stage.id) : aiStageReusable(stage, cached, have);
    if (reusable) covered.add(stage.id);
  }
  return covered;
}

/**
 * Seed the slice accumulator from a cached result (AI-only retry resume). Copies the
 * deterministic slices + any AI sub-slices the cached result already carries; the
 * uncovered AI stage(s) then run off this hydrated `ctx.prior`. This is why an AI-only
 * retry reuses the cached deterministic facts instead of recomputing them.
 */
function seedSlicesFromResult(
  slices: Partial<AnalysisResultSlices>,
  result: AnalysisResult,
  covered: Set<PipelineStageId>,
): void {
  if (result.orientation) slices.orientation = result.orientation;
  if (result.structure) slices.structure = result.structure;
  if (result.inventory) slices.inventory = result.inventory;
  if (result.graph) slices.graph = result.graph;
  if (result.metrics) slices.metrics = result.metrics;
  if (result.summary) slices.summary = result.summary;
  if (result.issues?.length) slices.issues = result.issues;
  // The AI stages are seeded ONLY when covered, so an uncovered slice (e.g. a
  // vector-space-mismatched RAG) is NOT hydrated — it must be rebuilt by the re-run, never
  // returned stale if that re-run fails.
  // (V3-P0 removed `aiProjectSummary`: it had no producer and no consumer — see AiAnalysis.)
  if (covered.has("synthesize") && result.ai?.synthesis) slices.aiSynthesis = result.ai.synthesis;
  if (covered.has("synthesize") && result.ai?.domains) slices.aiDomains = result.ai.domains;
  if (covered.has("rag") && result.ai?.rag) slices.aiRag = result.ai.rag;
}

/** Per-key assignment helper. Keeps the union-keyed write type-safe at the boundary. */
function assignSlice<K extends AnalysisSliceKey>(
  slices: Partial<AnalysisResultSlices>,
  key: K,
  value: AnalysisResultSlices[K],
): void {
  slices[key] = value;
}

/**
 * Assemble the final AnalysisResult. Deterministic slices map onto same-named
 * fields; the `ai*` slices nest under `result.ai`. Required deterministic fields
 * that no stage produced this run get honest empty defaults.
 */
function assembleResult(
  input: PipelineInput,
  ctx: PipelineContext,
  slices: Partial<AnalysisResultSlices>,
  pipeline: PipelineRunSummary,
  warnings: string[],
  now: () => number,
): AnalysisResult {
  return {
    id: input.jobId,
    repository: input.repositoryRef,
    mode: input.mode,
    createdAt: iso(now()),
    commitSha: ctx.commitSha,
    warnings,
    schemaVersion: SLICE_VERSION,
    producedBy: producedStageIds(pipeline),

    // deterministic slices (empty defaults when not yet produced)
    // `summary` is DERIVED from the other slices at assembly (no stage owns it) — see
    // deriveSummary. An explicit slice, if a stage ever produces one, still wins.
    summary: slices.summary ?? deriveSummary(input, slices),
    // `files` is a DERIVED view of the graph's nodes (single FileNode[] home — Connect
    // owns `graph`, not a separate `files` slice). Falls back to any explicit slice.
    files: slices.graph?.nodes ?? slices.files ?? [],
    symbols: slices.symbols ?? [],
    dependencies: slices.dependencies ?? [],
    // `issues` is DERIVED from Analyze's metrics at assembly (no stage owns it), the same
    // pattern `summary` uses. Before V3-P0 it was an always-empty list that the web read in
    // four places — an absent producer rendered as a finding of "no problems".
    issues: slices.issues ?? deriveIssues(slices),
    metrics: slices.metrics ?? emptyMetrics(),
    graph: slices.graph,
    orientation: slices.orientation,
    structure: slices.structure,
    inventory: slices.inventory,
    // Derived from Inventory's detection when no stage set it. It used to be passed through as
    // `slices.entryPoints`, which nothing produces — so every reader of `result.entryPoints` (four
    // web tabs, the MCP graph_facts tool, the supervisor) saw none on every analysis.
    entryPoints: slices.entryPoints ?? deriveEntryPoints(slices),

    // AI slice (clearly separated; assembled from the ai* slice keys)
    ai: buildAi(slices),

    pipeline,
  };
}

/** `inventory.entryPoints` (filePath-keyed) projected onto graph fileIds, deduped, sorted. */
export function deriveEntryPoints(slices: Partial<AnalysisResultSlices>): EntryPoint[] | undefined {
  const detected = slices.inventory?.entryPoints;
  if (!detected) return undefined;
  const nodeIds = slices.graph ? new Set(slices.graph.nodes.map((node) => node.id)) : undefined;
  const byFile = new Map<string, EntryPoint>();
  for (const entry of detected) {
    if (nodeIds && !nodeIds.has(entry.filePath)) continue;
    if (!byFile.has(entry.filePath)) byFile.set(entry.filePath, { fileId: entry.filePath, reason: entry.kind });
  }
  return [...byFile.values()].sort((a, b) => a.fileId.localeCompare(b.fileId));
}

function buildAi(slices: Partial<AnalysisResultSlices>): AiAnalysis | undefined {
  const { aiSynthesis, aiRag, aiDomains } = slices;
  if (!aiSynthesis && !aiRag && !aiDomains) {
    return undefined;
  }
  return {
    synthesis: aiSynthesis,
    rag: aiRag,
    // Omitted rather than set to [] when the fan-out did not run: an empty array would say "no
    // domains were detected", which is a different claim from "no fan-out happened".
    ...(aiDomains && aiDomains.length > 0 ? { domains: aiDomains } : {}),
  };
}

/** Honest empty metrics for a run where Analyze did not (yet) produce a slice. */
function emptyMetrics(): AnalysisResultSlices["metrics"] {
  return {
    perFile: [],
    keyFiles: [],
    hotspots: [],
    cycles: [],
    summary: { fileCount: 0, edgeCount: 0, cycleCount: 0, isolatedFileCount: 0, maxBlastRadius: 0 },
  };
}

interface EmitArgs {
  input: PipelineInput;
  stage: PipelineStage;
  stageIndex: number;
  stageCount: number;
  status: StageStatus;
  progress: number;
  startedAt: number;
  durationMs: number;
  now: () => number;
  detail?: string;
  preview?: ProgressEvent["preview"];
  error?: ProgressEvent["error"];
  /** Provider usage the stage reported. Forwarded verbatim — see the call site. */
  usage?: ProgressEvent["usage"];
}

/** Build the authoritative ProgressEvent (orchestrator owns index/count/progress/timing). */
function emitEvent(emit: PipelineEmitter | undefined, args: EmitArgs): void {
  if (!emit) return;
  const event: ProgressEvent = {
    jobId: args.input.jobId,
    stage: args.stage.id,
    stageIndex: args.stageIndex,
    stageCount: args.stageCount,
    kind: args.stage.kind,
    status: args.status,
    label: args.stage.label,
    detail: args.detail,
    progress: args.progress,
    startedAt: iso(args.startedAt),
    durationMs: args.durationMs,
    preview: args.preview,
    error: args.error,
    ...(args.usage ? { usage: args.usage } : {}),
    emittedAt: iso(args.now()),
  };
  emit(event);
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

const noopLogger: PipelineLogger = {
  info() {},
  warn() {},
  error() {},
};

function createMemoryCache(): AnalysisCacheHandle {
  const store = new Map<string, unknown>();
  return {
    async get<T = unknown>(key: string): Promise<T | null> {
      return (store.has(key) ? (store.get(key) as T) : null);
    },
    async set<T = unknown>(key: string, value: T): Promise<void> {
      store.set(key, value);
    },
  };
}
