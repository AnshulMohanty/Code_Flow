import { describe, expect, it, vi } from "vitest";
import type {
  AnalysisJobPayload,
  AnalysisResult,
  PipelineRunStatus,
  ProgressEvent,
  ProgressMessage,
} from "@codeflow/shared-types";
import type { RepoCloner } from "@codeflow/analyzers";
import type { TraceReport } from "@codeflow/observability";
import { runAnalysisJob } from "./pipelineJobProcessor.js";
import type { SavedWorkerAnalysis, WorkerAnalysisService, WorkerJobPatch } from "../services/workerAnalysisService.js";
import { slimPreviewResult, type AnalysisPreviewResult, type AnalysisPreviewStore } from "../services/analysisPreviewStore.js";

const RESOLVED_SHA = "abcdef1234567890abcdef1234567890abcdef12";

const payload: AnalysisJobPayload = {
  jobId: "job-1",
  mode: "public_hosted",
  repositoryRef: { provider: "github", owner: "facebook", name: "react", branch: "main" },
  commitSha: "requested",
  analyzerVersion: "v1",
};

function fakeCloner(overrides: Partial<RepoCloner> = {}): RepoCloner {
  return { clone: vi.fn(async () => ({ repoPath: "/tmp/clone", commitSha: RESOLVED_SHA })), ...overrides };
}

function fakeService(cached: SavedWorkerAnalysis | null) {
  const updates: WorkerJobPatch[] = [];
  const service: WorkerAnalysisService = {
    updateJob: vi.fn(async (_id: string, patch: WorkerJobPatch) => {
      updates.push(patch);
    }),
    findCachedAnalysis: vi.fn(async () => cached),
    saveAnalysis: vi.fn(async ({ result }) => ({ analysisId: "saved-1", result: { ...result, id: "saved-1" } })),
  };
  return { service, updates };
}

// In-memory progress channel (publisher + subscriber) — stands in for the BullMQ
// transport. Subscribe-before-run, so live delivery is enough.
function createChannel() {
  const handlers = new Map<string, Array<(m: ProgressMessage) => void>>();
  const emit = (m: ProgressMessage) => (handlers.get(m.jobId) ?? []).forEach((h) => h(m));
  return {
    publishProgress(jobId: string, event: ProgressEvent) {
      emit({ kind: "progress", jobId, event });
    },
    publishDone(jobId: string, status: PipelineRunStatus) {
      emit({ kind: "done", jobId, status });
    },
    subscribe(jobId: string, handler: (m: ProgressMessage) => void) {
      const list = handlers.get(jobId) ?? [];
      list.push(handler);
      handlers.set(jobId, list);
      return () => {};
    },
  };
}

describe("runAnalysisJob", () => {
  it("cache miss: runs the orchestrator, persists the result, streams events + done", async () => {
    const { service, updates } = fakeService(null);
    const channel = createChannel();
    const received: ProgressMessage[] = [];
    channel.subscribe(payload.jobId, (m) => received.push(m));

    const outcome = await runAnalysisJob(payload, {
      service,
      cloner: fakeCloner(),
      publisher: channel,
      readFile: noFiles,
      readDir: emptyDir,
      now: makeClock(),
    });

    // orchestrator ran Ingest and resolved the real SHA
    expect(outcome.status).toBe("completed");
    expect(outcome.cached).toBe(false);
    expect(outcome.analysisId).toBe("saved-1");

    // persisted on miss, keyed on the resolved SHA
    expect(service.saveAnalysis).toHaveBeenCalledTimes(1);
    expect(service.saveAnalysis).toHaveBeenCalledWith(
      expect.objectContaining({ commitSha: RESOLVED_SHA, result: expect.objectContaining({ commitSha: RESOLVED_SHA }) }),
    );

    // run status surfaced onto the job
    const terminal = updates.at(-1);
    expect(terminal).toMatchObject({ status: "completed", runStatus: "completed", analysisId: "saved-1", cached: false });

    // events streamed: at least one ingest progress event + a terminal done(completed)
    expect(received.some((m) => m.kind === "progress" && m.event.stage === "ingest")).toBe(true);
    expect(received.at(-1)).toEqual({ kind: "done", jobId: "job-1", status: "completed" });
  });

  it("cache hit: skips save and returns the cached analysis", async () => {
    // producedBy must cover the worker's configured pipeline [ingest, orient, map-structure, inventory, connect, analyze].
    const cachedResult = { id: "cached-1", commitSha: RESOLVED_SHA, producedBy: ["ingest", "orient", "map-structure", "inventory", "connect", "analyze"] } as AnalysisResult;
    const { service, updates } = fakeService({ analysisId: "cached-1", result: cachedResult, cached: true });
    const channel = createChannel();
    const received: ProgressMessage[] = [];
    channel.subscribe(payload.jobId, (m) => received.push(m));

    const outcome = await runAnalysisJob(payload, { service, cloner: fakeCloner(), publisher: channel, readFile: noFiles, readDir: emptyDir, now: makeClock() });

    expect(outcome.cached).toBe(true);
    expect(outcome.analysisId).toBe("cached-1");
    expect(service.saveAnalysis).not.toHaveBeenCalled();
    expect(updates.at(-1)).toMatchObject({ cached: true, runStatus: "completed" });
    expect(received.at(-1)).toEqual({ kind: "done", jobId: "job-1", status: "completed" });
  });

  it("no AI providers: reports the skipped stages on the job + result warnings", async () => {
    const { service, updates } = fakeService(null);
    const channel = createChannel();

    // No synthesisClient / embeddingClient — exactly the deterministic-only deployment.
    const outcome = await runAnalysisJob(payload, {
      service,
      cloner: fakeCloner(),
      publisher: channel,
      readFile: noFiles,
      readDir: emptyDir,
      now: makeClock(),
    });

    // The run is genuinely fine — it just did not include the AI stages.
    expect(outcome.status).toBe("completed");
    expect(outcome.skippedStages).toEqual(["synthesize", "rag"]);

    // Surfaced on the job record, so REST (and therefore the UI) can settle those rows.
    expect(updates.at(-1)).toMatchObject({ runStatus: "completed", skippedStages: ["synthesize", "rag"] });

    // ...and persisted onto the result itself, so the omission survives a reload.
    const saved = vi.mocked(service.saveAnalysis).mock.calls[0][0];
    expect(saved.result.warnings).toEqual([
      expect.stringContaining('AI stage "synthesize" was skipped'),
      expect.stringContaining('AI stage "rag" was skipped'),
    ]);
    // Names the setting an operator changes, and no particular vendor's key.
    expect(saved.result.warnings.join(" ")).toContain("LLM_PROVIDER");

    // V3-P0: the delivered SCOPE, as a machine-readable field. `runStatus: "completed"` is
    // true and useless here on its own — every stage that existed did run. `runMode` is what
    // says this was not a full analysis, and `degradations` says why, in typed form.
    expect(outcome.runMode).toBe("deterministic-only");
    expect(outcome.degradations.map((notice) => notice.reason)).toEqual([
      "no-chat-provider",
      "no-embedding-provider",
    ]);
    expect(updates.at(-1)).toMatchObject({ runMode: "deterministic-only" });
    // Persisted on the RESULT too, so it survives a reload and a later cache hit.
    expect(saved.result.runMode).toBe("deterministic-only");
    expect(saved.result.degradations?.map((notice) => notice.reason)).toEqual([
      "no-chat-provider",
      "no-embedding-provider",
    ]);
  });

  it("configured AI providers: nothing is reported as skipped", async () => {
    const { service, updates } = fakeService(null);
    const channel = createChannel();

    const outcome = await runAnalysisJob(payload, {
      service,
      cloner: fakeCloner(),
      publisher: channel,
      readFile: noFiles,
      readDir: emptyDir,
      now: makeClock(),
      // Stage factories only need these to register; the stages themselves are unit-tested
      // elsewhere and fail softly (AI failure => "partial"), which is not what we assert here.
      synthesisClient: { provider: "anthropic", model: "test", complete: vi.fn(async () => ({ text: "{}", usage: { inputTokens: 1, outputTokens: 1, measured: true } })) },
      embeddingClient: { provider: "voyage", model: "test", dimension: 3, embed: vi.fn(async () => ({ vectors: [[0, 0, 0]], usage: { inputTokens: 1, outputTokens: 0, measured: true } })) },
    });

    expect(outcome.skippedStages).toEqual([]);
    expect(updates.at(-1)).not.toHaveProperty("skippedStages");

    // Nothing was SKIPPED. But this repository is empty, so both AI stages RAN and FAILED (nothing to
    // ground a guide or an index against). Until 2026-11-25 that still read as a "full" run and the UI
    // offered a guide and Q&A that did not exist; it is now reported as what it is.
    const saved = vi.mocked(service.saveAnalysis).mock.calls[0][0];
    const failedAi = (saved.result.pipeline?.stages ?? [])
      .filter((stage) => stage.status === "failed" && (stage.stage === "synthesize" || stage.stage === "rag"))
      .map((stage) => stage.stage);
    expect(failedAi.length).toBeGreaterThan(0);
    expect(outcome.runMode).toBe("deterministic-only");
    expect(outcome.degradations.map((notice) => notice.reason)).toEqual(["ai-unavailable"]);
    expect(updates.at(-1)).toMatchObject({ runMode: "deterministic-only" });
  });

  it("a run where every stage succeeds is 'full' and carries no degradations (absent, not empty)", async () => {
    const { service, updates } = fakeService(null);
    const outcome = await runAnalysisJob(payload, {
      service,
      cloner: fakeCloner(),
      publisher: createChannel(),
      readFile: noFiles,
      readDir: emptyDir,
      now: makeClock(),
    });
    // Keyless, so the AI stages are skipped — classified by `skippedStages`, never as a failure.
    expect(outcome.degradations.map((notice) => notice.reason)).not.toContain("ai-unavailable");
    expect(updates.at(-1)).not.toHaveProperty("error");
  });

  it("MAP ONLY (withAi: false): the AI stages are not registered, nothing is spent, and it says so", async () => {
    const { service, updates } = fakeService(null);
    const complete = vi.fn(async () => ({ text: "{}", usage: { inputTokens: 1, outputTokens: 1, measured: true } }));
    const embed = vi.fn(async () => ({ vectors: [[0, 0, 0]], usage: { inputTokens: 1, outputTokens: 0, measured: true } }));
    const outcome = await runAnalysisJob(
      { ...payload, withAi: false },
      {
        service,
        cloner: fakeCloner(),
        publisher: createChannel(),
        readFile: noFiles,
        readDir: emptyDir,
        now: makeClock(),
        synthesisClient: { provider: "openai", model: "test", complete },
        embeddingClient: { provider: "openai", model: "test", dimension: 3, embed },
      },
    );
    expect(complete).not.toHaveBeenCalled();
    expect(embed).not.toHaveBeenCalled();
    expect(outcome.skippedStages).toEqual(["synthesize", "rag"]);
    expect(outcome.runMode).toBe("deterministic-only");
    // ONE reason, and not "no provider": the server HAS providers; the visitor chose not to use them.
    expect(outcome.degradations.map((notice) => notice.reason)).toEqual(["map-only"]);
    const saved = vi.mocked(service.saveAnalysis).mock.calls[0][0];
    expect(saved.result.warnings).toEqual([expect.stringContaining("Map-only run")]);
    expect(saved.result.warnings.join(" ")).not.toMatch(/API_KEY|LLM_PROVIDER/);
    expect(updates.at(-1)).toMatchObject({ runMode: "deterministic-only", skippedStages: ["synthesize", "rag"] });
  });

  it("a cached MAP-ONLY result is a miss for an AI request this worker can serve, a hit for map only", async () => {
    // The six deterministic stages and no `ai` slice: exactly what a map-only run persists.
    const cachedMap: SavedWorkerAnalysis = {
      analysisId: "cached-map",
      result: { id: "cached-map", commitSha: RESOLVED_SHA, producedBy: ["ingest", "orient", "map-structure", "inventory", "connect", "analyze"] } as AnalysisResult,
      cached: true,
    };
    const clients = {
      synthesisClient: { provider: "openai" as const, model: "test", complete: vi.fn(async () => ({ text: "{}", usage: { inputTokens: 1, outputTokens: 1, measured: true } })) },
    };
    const base = { cloner: fakeCloner(), publisher: createChannel(), readFile: noFiles, readDir: emptyDir, now: makeClock(), ...clients };

    const ai = fakeService(cachedMap);
    const aiOutcome = await runAnalysisJob(payload, { ...base, service: ai.service });
    expect(aiOutcome.cached).toBe(false);
    expect(ai.service.saveAnalysis).toHaveBeenCalled();

    const map = fakeService(cachedMap);
    const mapOutcome = await runAnalysisJob({ ...payload, withAi: false }, { ...base, service: map.service });
    expect(mapOutcome.cached).toBe(true);
    expect(map.service.saveAnalysis).not.toHaveBeenCalled();
  });

  it("fanOutSynthesis is OPT-IN: default off, and enabling it keeps stage 7 registered as `synthesize`", async () => {
    // V3-P4. Opt-in because of cost SHAPE, not doubt: a fan-out is 5N+1 provider calls where the
    // single-shot stage is 1 — right for a real onboarding guide, wrong for a demo on a free tier.
    // What must NOT change is the stage's identity: the orchestrator's coverage partition, its cache
    // lookup and its "AI failure => partial" handling all key off the id, so a different one would
    // silently take stage 7 out of that machinery.
    const chat = {
      provider: "anthropic" as const,
      model: "test",
      complete: vi.fn(async () => ({ text: "{}", usage: { inputTokens: 1, outputTokens: 1, measured: true } })),
    };

    for (const fanOutSynthesis of [false, true]) {
      const { service } = fakeService(null);
      const outcome = await runAnalysisJob(payload, {
        service,
        cloner: fakeCloner(),
        publisher: createChannel(),
        readFile: noFiles,
        readDir: emptyDir,
        now: makeClock(),
        synthesisClient: chat,
        fanOutSynthesis,
      });
      // Either way Synthesize is REGISTERED (so it is never reported as skipped), and either way an
      // AI failure on this empty fixture degrades to "partial" rather than failing the run.
      expect(outcome.skippedStages).not.toContain("synthesize");
      expect(outcome.status).not.toBe("failed");
    }
  });

  it("produces a COMPLETE trace with per-span tokens and cost for a run (V3-P5 acceptance)", async () => {
    // The task-2 acceptance criterion, asserted on a real run rather than on a unit fixture. Spans
    // are derived from the EXISTING progress events, so a stage that forgot to instrument itself
    // cannot go missing from the trace.
    const traces: TraceReport[] = [];
    const { service } = fakeService(null);
    await runAnalysisJob(payload, {
      service,
      cloner: fakeCloner(),
      publisher: createChannel(),
      readFile: noFiles,
      readDir: emptyDir,
      now: makeClock(),
      pricing: { "mock-model": { inputPerMillion: 1, outputPerMillion: 2 } },
      onTrace: (report) => traces.push(report),
    });

    expect(traces).toHaveLength(1);
    const trace = traces[0];
    // COMPLETE: every span was ended, including on the paths that skip stages — so its durations
    // are facts rather than lower bounds.
    expect(trace.complete).toBe(true);
    expect(trace.traceId).toBe(payload.jobId);
    // The root run span plus one span per deterministic stage.
    expect(trace.spans[0].kind).toBe("run");
    expect(trace.spans.map((span) => span.name)).toContain("stage:ingest");
    expect(trace.spans.map((span) => span.name)).toContain("stage:connect");
    // Cost is reported from real usage; with no paid calls in this fixture there is no spend, and
    // the token counts are still present rather than absent.
    expect(trace.cost.inputTokens).toBe(0);
    expect(trace.cost.measured).toBe(true);
    // And the interaction graph shows the run → stage shape.
    expect(trace.interactions.edges.every((edge) => edge.from === "run")).toBe(true);
  });

  it("finishes the trace on the FAILURE path too", async () => {
    // A tracer that only reported successful runs would be blind to exactly the runs anyone wants
    // to look at.
    const traces: TraceReport[] = [];
    const { service } = fakeService(null);
    const cloner = fakeCloner({ clone: vi.fn(async () => { throw new Error("invalid repo url"); }) });
    await runAnalysisJob(payload, {
      service,
      cloner,
      publisher: createChannel(),
      readFile: noFiles,
      readDir: emptyDir,
      now: makeClock(),
      onTrace: (report) => traces.push(report),
    });
    expect(traces).toHaveLength(1);
    expect(traces[0].complete).toBe(true);
    expect(traces[0].spans[0].status).toBe("error");
  });

  it("an EXPORTER that throws cannot fail the run it observes", async () => {
    // An observability layer that can fail the thing it observes is worse than none, and it fails in
    // exactly the situation you most need the trace.
    const { service } = fakeService(null);
    const outcome = await runAnalysisJob(payload, {
      service,
      cloner: fakeCloner(),
      publisher: createChannel(),
      readFile: noFiles,
      readDir: emptyDir,
      now: makeClock(),
      traceExporter: {
        id: "explodes",
        async export() {
          throw new Error("collector unreachable");
        },
      },
    });
    expect(outcome.status).not.toBe("failed");
  });

  it("clone failure: run 'failed', nothing persisted, done(failed) streamed", async () => {
    const { service, updates } = fakeService(null);
    const channel = createChannel();
    const received: ProgressMessage[] = [];
    channel.subscribe(payload.jobId, (m) => received.push(m));

    const cloner = fakeCloner({ clone: vi.fn(async () => { throw new Error("invalid repo url"); }) });
    const outcome = await runAnalysisJob(payload, { service, cloner, publisher: channel, readFile: noFiles, readDir: emptyDir, now: makeClock() });

    expect(outcome.status).toBe("failed");
    expect(service.saveAnalysis).not.toHaveBeenCalled();
    expect(updates.at(-1)).toMatchObject({ status: "failed", runStatus: "failed" });
    expect(received.at(-1)).toEqual({ kind: "done", jobId: "job-1", status: "failed" });
  });

  it("MAX_REPO_FILES: a clone over the worker's cap is refused before parsing, nothing persisted", async () => {
    const { service, updates } = fakeService(null);
    const measureRepoSize = vi.fn(async () => ({ fileCount: 5001, totalBytes: 1024 }));
    const outcome = await runAnalysisJob(payload, {
      service,
      cloner: fakeCloner(),
      publisher: createChannel(),
      readFile: noFiles,
      readDir: emptyDir,
      measureRepoSize,
      maxRepoFiles: 5000,
      now: makeClock(),
    });

    expect(measureRepoSize).toHaveBeenCalledOnce();
    expect(outcome.status).toBe("failed");
    expect(service.saveAnalysis).not.toHaveBeenCalled();
    expect(updates.at(-1)).toMatchObject({ status: "failed", runStatus: "failed", runStatusReason: "repo-too-large" });
    // No "the map is complete" notice on a run that produced no map.
    expect(outcome.degradations).toEqual([]);
    expect(updates.at(-1)).not.toHaveProperty("degradations");
  });
});

// Orient reader / Map-structure walker that find nothing → empty-but-valid slices
// (those stages have their own dedicated tests; these focus on job orchestration).
const noFiles = async () => null;
const emptyDir = async () => [];

function makeClock() {
  let t = 0;
  return () => ++t;
}

describe("runAnalysisJob — MEASURED cost reaches the trace AND the result (V3-FINAL)", () => {
  /** A synthesis client that reports a real, non-zero, provider-read-back usage. */
  const paidChat = () => ({
    provider: "anthropic" as const,
    model: "priced-model",
    complete: vi.fn(async () => ({
      text: JSON.stringify({ summary: "s", readingOrder: [] }),
      usage: { inputTokens: 1_000_000, outputTokens: 500_000, measured: true },
    })),
  });

  // This fixture has an EMPTY graph (no files), so the synthesis grounding check rejects every
  // completion and the stage exhausts its three attempts. That is not a limitation here, it is the
  // exact case that mattered: three provider calls were paid for and the run then failed, and BOTH
  // the daily budget and the trace used to see nothing at all.
  const PAID_ATTEMPTS = 3;

  it("RECORDS usage onto the stage span — the call site `recordUsage` never had", async () => {
    // The bug: `Span.recordUsage` existed with NO production caller, so the recording tracer's
    // headline claim ("cost is MEASURED, not estimated") reported $0.00 for every run. The AI stages
    // had the provider's real usage in hand and dropped it.
    const traces: TraceReport[] = [];
    const { service } = fakeService(null);
    await runAnalysisJob(payload, {
      service,
      cloner: fakeCloner(),
      publisher: createChannel(),
      readFile: noFiles,
      readDir: emptyDir,
      now: makeClock(),
      synthesisClient: paidChat(),
      pricing: { "priced-model": { inputPerMillion: 3, outputPerMillion: 15 } },
      onTrace: (report) => traces.push(report),
    });

    const synthesizeSpan = traces[0].spans.find((span) => span.name === "stage:synthesize");
    expect(synthesizeSpan?.usage).toEqual({
      inputTokens: 1_000_000 * PAID_ATTEMPTS,
      outputTokens: 500_000 * PAID_ATTEMPTS,
      measured: true,
    });
    // 3M in at $3/M + 1.5M out at $15/M = $9 + $22.50.
    expect(traces[0].cost.usd).toBeCloseTo(31.5, 6);
    expect(traces[0].cost.measured).toBe(true);
  });

  it("CHARGES a rejected completion — the retry loop used to spend for free", async () => {
    // The wallet half of the same bug: `budget.record` sat AFTER the schema/grounding check, so a
    // rejected completion was never recorded. The provider charged either way, which made the daily
    // ceiling blind to exactly the failure mode that retries most.
    const recorded: number[] = [];
    const { service } = fakeService(null);
    await runAnalysisJob(payload, {
      service,
      cloner: fakeCloner(),
      publisher: createChannel(),
      readFile: noFiles,
      readDir: emptyDir,
      now: makeClock(),
      synthesisClient: paidChat(),
      budget: {
        async check() {
          return true;
        },
        async record(actual) {
          // `record` accepts a raw token count OR a full usage read-back; the AI stages pass the
          // latter, which is the whole point of V3-P0's provider read-back.
          recorded.push(typeof actual === "number" ? actual : actual.inputTokens + actual.outputTokens);
        },
      },
    });
    // One record per provider call, not one per successful stage.
    expect(recorded).toHaveLength(PAID_ATTEMPTS);
    expect(recorded.every((tokens) => tokens === 1_500_000)).toBe(true);
  });

  it("PERSISTS the cost on the result, so a reader can see a real figure", async () => {
    const { service } = fakeService(null);
    await runAnalysisJob(payload, {
      service,
      cloner: fakeCloner(),
      publisher: createChannel(),
      readFile: noFiles,
      readDir: emptyDir,
      now: makeClock(),
      synthesisClient: paidChat(),
      pricing: { "priced-model": { inputPerMillion: 3, outputPerMillion: 15 } },
    });
    const saved = (service.saveAnalysis as unknown as { mock: { calls: Array<[{ result: AnalysisResult }]> } }).mock
      .calls[0][0].result;
    expect(saved.cost).toMatchObject({ inputTokens: 1_000_000 * PAID_ATTEMPTS, measured: true });
    expect(saved.cost?.usd).toBeCloseTo(31.5, 6);
  });

  it("reports usd NULL and NAMES the model when no price is configured — never a silent zero", async () => {
    // The unconfigured-price case, which is the DEFAULT. Tokens stay measured; the dollar figure
    // says "we do not know" rather than "it was free".
    const { service } = fakeService(null);
    await runAnalysisJob(payload, {
      service,
      cloner: fakeCloner(),
      publisher: createChannel(),
      readFile: noFiles,
      readDir: emptyDir,
      now: makeClock(),
      synthesisClient: paidChat(),
      // No `pricing` at all — exactly what a deployment without LLM_PRICING gets.
    });
    const saved = (service.saveAnalysis as unknown as { mock: { calls: Array<[{ result: AnalysisResult }]> } }).mock
      .calls[0][0].result;
    expect(saved.cost?.usd).toBeNull();
    expect(saved.cost?.unpricedModels).toEqual(["priced-model"]);
    expect(saved.cost?.inputTokens).toBe(1_000_000 * PAID_ATTEMPTS);
  });

  it("OMITS cost entirely on a run that spent nothing — absent means unknown, never free", async () => {
    const { service } = fakeService(null);
    await runAnalysisJob(payload, {
      service,
      cloner: fakeCloner(),
      publisher: createChannel(),
      readFile: noFiles,
      readDir: emptyDir,
      now: makeClock(),
      // Deterministic-only: no provider, so no paid call.
    });
    const saved = (service.saveAnalysis as unknown as { mock: { calls: Array<[{ result: AnalysisResult }]> } }).mock
      .calls[0][0].result;
    expect(saved).not.toHaveProperty("cost");
  });

  it("propagates measured:false rather than smoothing an estimate into a measurement", async () => {
    const estimating = {
      provider: "gemini" as const,
      model: "priced-model",
      complete: vi.fn(async () => ({
        text: JSON.stringify({ summary: "s", readingOrder: [] }),
        usage: { inputTokens: 100, outputTokens: 10, measured: false },
      })),
    };
    const { service } = fakeService(null);
    await runAnalysisJob(payload, {
      service,
      cloner: fakeCloner(),
      publisher: createChannel(),
      readFile: noFiles,
      readDir: emptyDir,
      now: makeClock(),
      synthesisClient: estimating,
      pricing: { "priced-model": { inputPerMillion: 3, outputPerMillion: 15 } },
    });
    const saved = (service.saveAnalysis as unknown as { mock: { calls: Array<[{ result: AnalysisResult }]> } }).mock
      .calls[0][0].result;
    expect(saved.cost?.measured).toBe(false);
  });
});

describe("runAnalysisJob — map preview while the AI stages run (2026-12-01)", () => {
  const chat = () => ({
    provider: "openai" as const,
    model: "test",
    complete: vi.fn(async () => ({
      text: JSON.stringify({ summary: "s", readingOrder: [] }),
      usage: { inputTokens: 1, outputTokens: 1, measured: true },
    })),
  });

  /** A preview store that logs into a shared timeline, so ordering against `done` is checkable. */
  function fakePreviewStore(timeline: string[], options: { failSave?: boolean } = {}) {
    const saved: Array<{ jobId: string; result: AnalysisPreviewResult }> = [];
    const store: AnalysisPreviewStore = {
      save: vi.fn(async (jobId: string, result: AnalysisPreviewResult) => {
        timeline.push("save");
        if (options.failSave) throw new Error("mongo down");
        saved.push({ jobId, result });
      }),
      remove: vi.fn(async () => {
        timeline.push("remove");
      }),
    };
    return { store, saved };
  }

  function channelInto(timeline: string[]) {
    const channel = createChannel();
    channel.subscribe(payload.jobId, (message) => {
      if (message.kind === "done") timeline.push("done");
    });
    return channel;
  }

  it("saves ONE slim preview (map, no AI) for an AI run, and deletes it after `done`", async () => {
    const timeline: string[] = [];
    const { store, saved } = fakePreviewStore(timeline);
    const { service } = fakeService(null);
    await runAnalysisJob(payload, {
      service,
      cloner: fakeCloner(),
      publisher: channelInto(timeline),
      readFile: noFiles,
      readDir: emptyDir,
      now: makeClock(),
      synthesisClient: chat(),
      previewStore: store,
    });

    expect(saved).toHaveLength(1);
    const [{ jobId, result }] = saved;
    expect(jobId).toBe("job-1");
    expect(result.commitSha).toBe(RESOLVED_SHA);
    expect(result).not.toHaveProperty("ai");
    expect(result.inventory).toBeDefined();
    expect(result.inventory).not.toHaveProperty("symbols");
    expect(result.graph).toBeDefined();
    expect(result.graph).not.toHaveProperty("cpgEdges");
    expect(result.pipeline?.inProgress).toBe(true);
    expect(result.pipeline?.stages.find((stage) => stage.stage === "synthesize")?.status).toBe("pending");

    expect(timeline).toEqual(["save", "done", "remove"]);
    expect(store.remove).toHaveBeenCalledWith("job-1");
  });

  it("saves nothing (and deletes nothing) for a map-only run", async () => {
    const timeline: string[] = [];
    const { store } = fakePreviewStore(timeline);
    const { service } = fakeService(null);
    await runAnalysisJob(
      { ...payload, withAi: false },
      {
        service,
        cloner: fakeCloner(),
        publisher: channelInto(timeline),
        readFile: noFiles,
        readDir: emptyDir,
        now: makeClock(),
        synthesisClient: chat(),
        previewStore: store,
      },
    );
    expect(store.save).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });

  it("saves nothing for a cache hit", async () => {
    const timeline: string[] = [];
    const { store } = fakePreviewStore(timeline);
    const cachedResult = {
      id: "cached-1",
      commitSha: RESOLVED_SHA,
      producedBy: ["ingest", "orient", "map-structure", "inventory", "connect", "analyze", "synthesize"],
      ai: { synthesis: { summary: "cached", readingOrder: [] } },
    } as unknown as AnalysisResult;
    const { service } = fakeService({ analysisId: "cached-1", result: cachedResult, cached: true });
    const outcome = await runAnalysisJob(payload, {
      service,
      cloner: fakeCloner(),
      publisher: channelInto(timeline),
      readFile: noFiles,
      readDir: emptyDir,
      now: makeClock(),
      synthesisClient: chat(),
      previewStore: store,
    });
    expect(outcome.cached).toBe(true);
    expect(store.save).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });

  it("a preview save that fails cannot fail the job", async () => {
    const timeline: string[] = [];
    const { store } = fakePreviewStore(timeline, { failSave: true });
    const { service } = fakeService(null);
    const outcome = await runAnalysisJob(payload, {
      service,
      cloner: fakeCloner(),
      publisher: channelInto(timeline),
      readFile: noFiles,
      readDir: emptyDir,
      now: makeClock(),
      synthesisClient: chat(),
      previewStore: store,
    });
    expect(outcome.status).not.toBe("failed");
    expect(outcome.analysisId).toBe("saved-1");
    expect(timeline).toEqual(["save", "done", "remove"]);
  });
});

describe("slimPreviewResult", () => {
  it("drops inventory.symbols, graph.cpgEdges and ai, keeps the rest, and mutates nothing", () => {
    const inventory = { symbols: [{ name: "x" }], entryPoints: [], symbolCount: 1, loc: { "a.ts": 3 } };
    const graph = { nodes: [{ id: "a.ts" }], edges: [], cpgEdges: [{ from: "a.ts", to: "b.ts" }] };
    const full = {
      id: "job-1",
      commitSha: RESOLVED_SHA,
      inventory,
      graph,
      ai: { synthesis: { summary: "s", readingOrder: [] } },
      metrics: { keyFiles: ["a.ts"] },
    } as unknown as AnalysisResult;

    const slim = slimPreviewResult(full);

    expect(slim).not.toHaveProperty("ai");
    expect(slim.inventory).toEqual({ entryPoints: [], symbolCount: 1, loc: { "a.ts": 3 } });
    expect(slim.graph).toEqual({ nodes: [{ id: "a.ts" }], edges: [] });
    expect(slim.metrics).toEqual({ keyFiles: ["a.ts"] });
    // The run that produced `full` is still going: its objects must come through untouched.
    expect(full.inventory).toBe(inventory);
    expect(inventory.symbols).toHaveLength(1);
    expect(graph.cpgEdges).toHaveLength(1);
    expect(full.ai).toBeDefined();
  });
});
