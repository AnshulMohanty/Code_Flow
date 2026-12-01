import type { AnalysisResult, ProgressEvent } from "@codeflow/shared-types";
import { useCallback, useEffect, useRef, useState } from "react";
import { DAILY_LIMIT_ANALYZE_COPY, DAILY_LIMIT_ASK_COPY } from "./aiMode";
import {
  askRepo,
  askRepoStream,
  canStreamAnswers,
  createAnalysisJob,
  getJob,
  getPreview,
  getResult,
  isDailyLimitError,
  normalizeApiError,
  streamJobEvents,
  type ApiJobProgress,
  type AskCitation,
  type AskResponse,
} from "./apiClient";

/**
 * THE ANALYSIS DRIVER — one hook, used by both surfaces.
 *
 * It owns the whole real lifecycle: enqueue → stream per-stage progress over SSE → fall back to
 * polling if the stream is unavailable → read the terminal result. Both the marketing page's embedded
 * card and the workbench render from the SAME state, because they are two views of one run and
 * duplicating the driver would let them disagree about what is happening.
 *
 * THERE IS NO MOCK PATH. The previous shell had a "Use Mock Data Instead" button that loaded
 * fabricated module names and metrics into every dashboard view — which is a direct violation of the
 * one invariant this product is built on. It is gone, and nothing replaces it: a failed analysis
 * shows the failure.
 *
 * THE MAP ARRIVES BEFORE THE AI. When the deterministic stages finish (the SSE `analyze` event), the
 * worker has saved the map as a preview; it is fetched and shown with `partial: true` while the guide
 * and the Q&A index are still being built, and the final result replaces it. On the hosted demo
 * (2026-12-01) that was ~31 s into a 115 s run. A server without previews answers 404 and the run
 * simply shows at the end, as before.
 *
 * A CACHED ANSWER SKIPS THE STREAM. When the server says the result is already stored, there is
 * nothing to watch: the job and the result are fetched together, straight away.
 *
 * PROGRESS EVENTS ARE MERGED, NOT REPLACED. A late-arriving event for a stage that already reported
 * is ignored rather than overwriting it, so a reconnect that replays the buffer cannot make a
 * finished stage look unfinished.
 */

export type AnalysisPhase = "idle" | "starting" | "running" | "ready" | "failed";

export interface AnalysisState {
  phase: AnalysisPhase;
  jobId: string | null;
  /** Per-stage events seen so far, keyed by stage. Feeds the live pipeline rows. */
  events: Map<string, ProgressEvent>;
  progress: ApiJobProgress | null;
  result: AnalysisResult | null;
  error: string | null;
  /**
   * The API's error code when the failure carried one. `DAILY_LIMIT` is the one the UI branches on:
   * it is not a failure of the product but a cap on AI spend, and the answer to it (Map only) is one
   * click away — so it gets its own copy and an action, not the generic error line.
   */
  errorCode: string | null;
  /** What the user typed, so the workbench can show it while resolving. */
  target: string | null;
  /**
   * True while `result` is the PREVIEW: the map is complete, the AI stages are still running, and
   * the final result will replace it. The UI must not say the AI parts are missing while this holds.
   */
  partial?: boolean;
  /** True while a request is held until a sleeping server answers its wake-up call. */
  waitingForServer?: boolean;
  /** The result came from a CLI result.json opened in this browser, not from this server. */
  local?: boolean;
  /** True while that file is being read and parsed. */
  readingFile?: boolean;
  /** The `withAi` this run was requested with (undefined = not sent). Lets a resolving view say
   *  "map only — not requested" instead of "not configured" before the result arrives. */
  requestedWithAi?: boolean;
  /**
   * True when a run has shown no progress for STALL_MS (2026-12-02). Seen live: a run requested while
   * the service was restarting after a deploy sat on "queued" with nothing to say. The view offers
   * `retry()`; any progress clears it.
   */
  stalled?: boolean;
}

export interface AnalyzeOptions {
  /** See `CreateAnalysisJobInput.withAi`. Undefined ⇒ the field is not sent. */
  withAi?: boolean;
  /** See `CreateAnalysisJobInput.commitSha`: open this stored analysis when there is one. */
  commitSha?: string;
}

/**
 * How often, and how many times, to ask for the preview after the map's stages finish. The worker
 * starts saving it when it emits that event, so the first ask can beat the save; on a 0.1-CPU host a
 * large map takes a moment to write. Asking stops as soon as the run settles.
 */
const PREVIEW_RETRY_MS = 1_000;

/** No stage event and no change in the job's status for this long ⇒ the run is reported stalled. */
export const STALL_MS = 45_000;
const PREVIEW_ATTEMPTS = 15;

export interface AskState {
  question: string | null;
  answer: AskResponse | null;
  busy: boolean;
  error: string | null;
  /**
   * The answer AS IT ARRIVES (2026-12-01): the agent's steps, the prose so far and the citations
   * that have resolved. Present only while `busy` on a server that streams; the final `answer`
   * replaces it. Optional so a state without it means "nothing streamed".
   */
  stream?: AskStream | null;
}

export interface AskStream {
  steps: string[];
  draft: string;
  citations: AskCitation[];
}

/** Narrows the 202 "still pending" body away from a real result. */
function isPending(value: AnalysisResult | { status: "pending"; message: string }): value is { status: "pending"; message: string } {
  return "status" in value && value.status === "pending";
}

const IDLE: AnalysisState = {
  phase: "idle",
  jobId: null,
  events: new Map(),
  progress: null,
  result: null,
  error: null,
  errorCode: null,
  target: null,
};

export function useAnalysis() {
  const [state, setState] = useState<AnalysisState>(IDLE);
  const [ask, setAsk] = useState<AskState>({ question: null, answer: null, busy: false, error: null });

  const sourceRef = useRef<EventSource | null>(null);
  const pollRef = useRef<number | null>(null);
  const activeJobRef = useRef<string | null>(null);
  /** When the running job last showed any sign of life, and the request to repeat on retry. */
  const lastProgressAt = useRef(0);
  const lastRequest = useRef<{ input: { owner: string; repo: string }; options: AnalyzeOptions } | null>(null);
  const settledRef = useRef(false);
  /** The file read in flight; a newer read, run or reset makes an older one's answer stale. */
  const fileTokenRef = useRef<object | null>(null);

  const teardown = useCallback(() => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
    if (sourceRef.current) {
      sourceRef.current.close();
      sourceRef.current = null;
    }
  }, []);

  // Torn down on unmount: an EventSource that outlives its component keeps a connection open and
  // keeps calling setState on something that is gone.
  useEffect(() => teardown, [teardown]);

  const finalize = useCallback(
    async (jobId: string, known?: ApiJobProgress, completed = false) => {
      if (settledRef.current || activeJobRef.current !== jobId) return;
      try {
        // A job the server already reported as completed (a cache answer) fetches its result in
        // parallel with the job record instead of one after the other.
        const early = completed ? getResult(jobId) : null;
        early?.catch(() => undefined);
        const progress = known ?? (await getJob(jobId));
        if (activeJobRef.current !== jobId) return;
        settledRef.current = true;
        teardown();

        if (progress.status === "failed") {
          setState((current) => ({
            ...current,
            phase: "failed",
            progress,
            error: progress.message ?? "The analysis failed.",
          }));
          return;
        }

        const fetched = await (early ?? getResult(jobId));
        if (activeJobRef.current !== jobId) return;
        if (isPending(fetched)) {
          // A completed job whose result is still pending is a real inconsistency, not a retry
          // opportunity — surface it rather than spinning.
          setState((current) => ({ ...current, phase: "failed", progress, error: fetched.message }));
          return;
        }
        setState((current) => ({ ...current, phase: "ready", progress, result: fetched, error: null, partial: false }));
      } catch (error) {
        settledRef.current = true;
        teardown();
        setState((current) => ({ ...current, phase: "failed", error: normalizeApiError(error) }));
      }
    },
    [teardown],
  );

  const startPolling = useCallback(
    (jobId: string) => {
      const tick = async () => {
        try {
          const progress = await getJob(jobId);
          if (activeJobRef.current !== jobId) return;
          setState((current) => {
            if (current.progress?.status !== progress.status || current.progress?.percent !== progress.percent) {
              lastProgressAt.current = Date.now();
            }
            return current.stalled && current.progress?.status !== progress.status
              ? { ...current, progress, stalled: false }
              : { ...current, progress };
          });
          if (progress.status === "completed" || progress.status === "failed") {
            await finalize(jobId, progress);
          }
        } catch (error) {
          teardown();
          setState((current) => ({ ...current, phase: "failed", error: normalizeApiError(error) }));
        }
      };
      void tick();
      pollRef.current = window.setInterval(() => void tick(), 800);
    },
    [finalize, teardown],
  );

  /** Ask for the map preview a few times; the first answer wins, a late one is ignored. */
  const loadPreview = useCallback(async (jobId: string) => {
    for (let attempt = 0; attempt < PREVIEW_ATTEMPTS; attempt++) {
      if (settledRef.current || activeJobRef.current !== jobId) return;
      let preview: AnalysisResult | null = null;
      try {
        preview = await getPreview(jobId);
      } catch {
        return; // A preview is an extra; the final result still arrives.
      }
      if (settledRef.current || activeJobRef.current !== jobId) return;
      if (preview) {
        const map = preview;
        setState((current) =>
          current.jobId === jobId && !current.result ? { ...current, result: map, partial: true } : current,
        );
        return;
      }
      await new Promise((resolve) => window.setTimeout(resolve, PREVIEW_RETRY_MS));
    }
  }, []);

  /**
   * Hold a request until the server is awake. The page calls `analyze` once `/health` answers; until
   * then the workbench says what it is waiting for instead of sending a request into a sleeping
   * container and leaving the visitor watching a spinner with no explanation.
   */
  const queue = useCallback(
    (input: { owner: string; repo: string }) => {
      teardown();
      activeJobRef.current = null;
      fileTokenRef.current = null;
      settledRef.current = false;
      setState({ ...IDLE, phase: "starting", target: `${input.owner}/${input.repo}`, events: new Map(), waitingForServer: true });
      setAsk({ question: null, answer: null, busy: false, error: null });
    },
    [teardown],
  );

  const analyze = useCallback(
    async (input: { owner: string; repo: string }, options: AnalyzeOptions = {}) => {
      teardown();
      fileTokenRef.current = null;
      settledRef.current = false;
      lastRequest.current = { input, options };
      lastProgressAt.current = Date.now();
      const target = `${input.owner}/${input.repo}`;
      setState({
        ...IDLE,
        phase: "starting",
        target,
        events: new Map(),
        ...(options.withAi !== undefined ? { requestedWithAi: options.withAi } : {}),
      });
      setAsk({ question: null, answer: null, busy: false, error: null });

      try {
        const created = await createAnalysisJob({
          mode: "public_hosted",
          owner: input.owner,
          repo: input.repo,
          ...(options.withAi !== undefined ? { withAi: options.withAi } : {}),
          ...(options.commitSha ? { commitSha: options.commitSha } : {}),
        });
        activeJobRef.current = created.jobId;
        setState((current) => ({ ...current, phase: "running", jobId: created.jobId }));

        if (created.cached || created.status === "completed") {
          await finalize(created.jobId, undefined, true);
          return;
        }

        const source = streamJobEvents(created.jobId, {
          onStageEvent: (event) => {
            if (activeJobRef.current !== created.jobId) return;
            lastProgressAt.current = Date.now();
            setState((current) => {
              // MERGE, never replace: a replayed event for a stage that already reported must not
              // make a finished stage look unfinished.
              const next = new Map(current.events);
              const existing = next.get(event.stage);
              const terminal = (status: string) => status === "completed" || status === "failed" || status === "skipped";
              if (!existing || !terminal(existing.status) || terminal(event.status)) next.set(event.stage, event);
              return { ...current, events: next, stalled: false };
            });
            // The map's last stage is done. With AI requested there is more to wait for, so show
            // the map now (a map-only run is about to finish anyway).
            if (event.stage === "analyze" && event.status === "completed" && options.withAi !== false) {
              void loadPreview(created.jobId);
            }
          },
          onDone: () => void finalize(created.jobId),
          onError: () => {
            if (activeJobRef.current === created.jobId && !settledRef.current) startPolling(created.jobId);
          },
        });
        sourceRef.current = source;
        // No EventSource (jsdom, or a build without it) ⇒ poll. The run still works; only the live
        // per-stage stream is lost, and that is a degradation worth having over a dead screen.
        if (!source) startPolling(created.jobId);
      } catch (error) {
        const dailyLimit = isDailyLimitError(error);
        setState((current) => ({
          ...current,
          phase: "failed",
          error: dailyLimit ? DAILY_LIMIT_ANALYZE_COPY : normalizeApiError(error),
          errorCode: dailyLimit ? "DAILY_LIMIT" : null,
        }));
      }
    },
    [finalize, loadPreview, startPolling, teardown],
  );

  /**
   * Open a CLI `result.json` — read and parsed in this browser (a worker), never uploaded. There is
   * no job and no server-side index, so the views work and Ask explains why it cannot.
   */
  const openLocalFile = useCallback(
    async (file: File) => {
      teardown();
      activeJobRef.current = null;
      settledRef.current = true;
      const token = {};
      fileTokenRef.current = token;
      setState({ ...IDLE, phase: "starting", target: file.name, events: new Map(), local: true, readingFile: true });
      setAsk({ question: null, answer: null, busy: false, error: null });
      try {
        // Loaded on demand: only someone opening a file needs the reader (and its worker).
        const { openResultFile } = await import("./openResultFile");
        const result = await openResultFile(file);
        if (fileTokenRef.current !== token) return;
        setState({ ...IDLE, phase: "ready", target: file.name, events: new Map(), result, local: true });
      } catch (error) {
        if (fileTokenRef.current !== token) return;
        setState({
          ...IDLE,
          phase: "failed",
          target: file.name,
          events: new Map(),
          local: true,
          error: error instanceof Error ? error.message : "Could not read that file.",
        });
      }
    },
    [teardown],
  );

  const reset = useCallback(() => {
    teardown();
    activeJobRef.current = null;
    settledRef.current = false;
    setState(IDLE);
    setAsk({ question: null, answer: null, busy: false, error: null });
  }, [teardown]);

  // STREAMED ANSWERS ARE COMMITTED ONCE PER FRAME. Pieces arrive many times a second; rendering
  // each one would re-render the workbench for every token. They collect in `live` and one
  // requestAnimationFrame callback commits whatever arrived since the last paint.
  const askSeqRef = useRef(0);
  const cancelFrameRef = useRef<(() => void) | null>(null);
  const stopFrame = () => {
    cancelFrameRef.current?.();
    cancelFrameRef.current = null;
  };
  useEffect(() => () => cancelFrameRef.current?.(), []);

  const askQuestion = useCallback(
    async (question: string) => {
      const jobId = state.jobId;
      if (!jobId) return;
      // A newer question supersedes an older one still answering: its late result is ignored.
      const seq = ++askSeqRef.current;
      stopFrame();
      setAsk({ question, answer: null, busy: true, error: null, stream: null });

      const live: AskStream = { steps: [], draft: "", citations: [] };
      const commit = () => {
        cancelFrameRef.current = null;
        if (askSeqRef.current !== seq) return;
        const snapshot: AskStream = { steps: [...live.steps], draft: live.draft, citations: [...live.citations] };
        setAsk((current) => (current.busy ? { ...current, stream: snapshot } : current));
      };
      const schedule = () => {
        if (cancelFrameRef.current) return;
        if (typeof requestAnimationFrame === "function") {
          const id = requestAnimationFrame(commit);
          cancelFrameRef.current = () => cancelAnimationFrame(id);
        } else {
          const id = window.setTimeout(commit, 16);
          cancelFrameRef.current = () => window.clearTimeout(id);
        }
      };

      try {
        const answer = canStreamAnswers()
          ? await askRepoStream(jobId, question, {
              onStep: (step) => {
                live.steps.push(step.summary);
                schedule();
              },
              onDelta: (text) => {
                live.draft += text;
                schedule();
              },
              onCitation: (citation: AskCitation) => {
                live.citations.push(citation);
                schedule();
              },
              onReset: () => {
                live.draft = "";
                live.citations = [];
                schedule();
              },
            })
          : await askRepo(jobId, question);
        if (askSeqRef.current !== seq) return;
        stopFrame();
        setAsk({ question, answer, busy: false, error: null, stream: null });
      } catch (error) {
        if (askSeqRef.current !== seq) return;
        stopFrame();
        setAsk({
          question,
          answer: null,
          busy: false,
          error: isDailyLimitError(error) ? DAILY_LIMIT_ASK_COPY : normalizeApiError(error),
          stream: null,
        });
      }
    },
    [state.jobId],
  );

  // THE STALL WATCHDOG: a running job that has said nothing for STALL_MS is reported, not waited on.
  useEffect(() => {
    if (state.phase !== "running") return;
    const timer = window.setInterval(() => {
      if (settledRef.current || !activeJobRef.current) return;
      if (Date.now() - lastProgressAt.current >= STALL_MS) {
        setState((current) => (current.phase === "running" && !current.stalled ? { ...current, stalled: true } : current));
      }
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [state.phase]);

  /** Send the last run's request again (after a stall or a failure). */
  const retry = useCallback(() => {
    const last = lastRequest.current;
    if (last) void analyze(last.input, last.options);
  }, [analyze]);

  return { state, ask, analyze, askQuestion, reset, queue, openLocalFile, retry };
}
