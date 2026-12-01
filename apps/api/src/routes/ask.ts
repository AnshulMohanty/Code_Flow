import { Router, type Request, type RequestHandler, type Response } from "express";
import type { AgentStreamEvent } from "@codeflow/agents";
import { BudgetExceededError, type RagAnswer } from "@codeflow/analyzers";
import { getAnalysisJob } from "../services/analysisJobService.js";
import { getAnalysisById } from "../services/analysisCacheService.js";
import { getAskHandler } from "../services/ragQaService.js";
import { recordAnswerLatency } from "../services/answerLatency.js";
import { ApiError } from "../middleware/errorHandler.js";
import type { DailyCaps } from "../middleware/dailyCap.js";
import { asyncHandler } from "../utils/asyncHandler.js";

/**
 * The Ask response: a grounded `RagAnswer`, plus honest flags for the no-index / at-capacity
 * states (the UI branches on these instead of treating them as errors).
 *
 * V3-P3 widened this ADDITIVELY rather than replacing it: the agent's answer is a superset of
 * `RagAnswer`, so the existing UI keeps working untouched and the new fields (`sessionId`,
 * `citedFiles`, `trace`) are there for a client that wants them. An agent that forced a new
 * response shape would have made this phase a frontend change as well.
 */
export type AskResponse = RagAnswer & {
  unavailable?: boolean;
  atCapacity?: boolean;
  /** Echoed back so the client can continue the conversation. */
  sessionId?: string;
  /** File-level citations the agent grounded but that are not line ranges. */
  citedFiles?: string[];
  /** Per-turn agent trace, when the agent path ran. Plain data. */
  trace?: unknown;
};

/**
 * Ask-the-repo endpoint (P18). `POST /api/result/:id/ask` loads the stored analysis + its
 * `ai.rag` index and answers the question grounded ONLY in retrieved code. Wallet-guarded:
 * per-IP rate limit (429) + the daily budget (honest "demo at capacity"). 404 for an unknown
 * job; a clear "Q&A unavailable" (not 500) when the run built no index.
 *
 * STREAMED when the client sends `Accept: text/event-stream` (2026-12-01): server-sent events
 *   `step`     { tool, summary }            after each agent tool call
 *   `delta`    { text }                     a piece of the answer's prose
 *   `citation` { fileId, startLine, endLine } a cited chunk that resolved (same rule as the final)
 *   `reset`    {}                           drop the streamed text — that reply is being retried
 *   `final`    <exactly the JSON body a non-streaming request gets>   — the authority
 *   `error`    { error: { code, message } } the answer failed after the stream opened
 * Every check that can REFUSE (validation, unknown job, the per-minute and daily limits) runs
 * before the stream opens, so those keep their HTTP status and JSON envelope. A cached answer,
 * "unavailable" and "at capacity" are a single `final`. Any other client gets today's JSON.
 */
export function askRouter(rateLimit: RequestHandler, dailyCaps?: DailyCaps): Router {
  const router = Router();

  router.post(
    "/api/result/:id/ask",
    rateLimit,
    asyncHandler(async (req, res) => {
      const jobId = String(req.params.id);
      const question = typeof req.body?.question === "string" ? req.body.question.trim() : "";
      if (!question) {
        throw new ApiError(400, "INVALID_REQUEST", "A non-empty `question` is required.");
      }
      // RUNTIME validation at an untrusted external boundary (an API body), same rule as
      // `question` above. A session id is used as a STORE KEY, so it is length- and
      // charset-checked rather than trusted: an unbounded key is a memory-exhaustion vector, and
      // a key containing separators could collide with another namespace in a shared Redis.
      const sessionId = readSessionId(req.body?.sessionId);
      const sse = wantsEventStream(req) ? createSse(req, res) : null;
      /** The response body, as JSON or as the stream's single `final` event. */
      const reply = (body: AskResponse) => {
        if (!sse) {
          res.json(body);
          return;
        }
        sse.send("final", body);
        sse.end();
      };

      const job = await getAnalysisJob(jobId); // 404 (JSON) if the job is unknown
      const unavailable = (message: string): AskResponse => ({ answer: message, answered: false, citations: [], retrievedChunkIds: [], unavailable: true });

      if (!job.analysisId) {
        reply(unavailable("Q&A is unavailable: this analysis is not ready yet."));
        return;
      }
      const cached = await getAnalysisById(job.analysisId);
      if (!cached) {
        throw new ApiError(404, "NOT_FOUND", `Analysis result not found: ${job.analysisId}`, { analysisId: job.analysisId });
      }
      if (!cached.result.ai?.rag) {
        reply(unavailable("Q&A is unavailable for this analysis (no searchable index was built — e.g. a deterministic-only or partial run)."));
        return;
      }

      // Charged only for a question that will reach the model: the "unavailable" answers above are
      // free, so they do not use up a visitor's daily questions.
      if (dailyCaps) {
        const cap = await dailyCaps.consume("question", req.ip ?? "unknown");
        if (!cap.allowed) {
          throw new ApiError(
            429,
            "DAILY_LIMIT",
            `You have asked today's ${cap.limit} questions. Questions reset at midnight UTC; the map stays available.`,
            { limit: cap.limit, resetAt: cap.resetAt },
          );
        }
      }

      // From here on nothing refuses the request, so a streaming client gets its headers now and
      // sees the first step as soon as the agent takes it.
      sse?.open();
      try {
        const startedAt = Date.now();
        const answer = await getAskHandler()({
          result: cached.result,
          question,
          analysisId: job.analysisId,
          ...(sessionId ? { sessionId } : {}),
          // The agent's own `final` is not forwarded: the route sends its body, with `sessionId`.
          ...(sse ? { onEvent: (event: AgentStreamEvent) => forwardAgentEvent(sse, event) } : {}),
        });
        // MEASURED HERE because this is the only place that knows (V3-FINAL). Only an ANSWERED
        // response is sampled: a refusal is fast because it does no work, and letting refusals into
        // the window would make the p50 improve the more often the service failed to answer.
        if (answer.answered) recordAnswerLatency(Date.now() - startedAt);
        reply({ ...answer, ...(sessionId ? { sessionId } : {}) } satisfies AskResponse);
      } catch (error) {
        if (error instanceof BudgetExceededError) {
          const atCapacity: AskResponse = {
            answer: "Demo at capacity — the daily AI budget has been reached. Please try again later.",
            answered: false,
            citations: [],
            retrievedChunkIds: [],
            atCapacity: true,
          };
          reply(atCapacity);
          return;
        }
        if (!sse) throw error;
        // The stream is open, so the JSON error handler can no longer answer: say it in the stream.
        // The detail goes to the log, not to the visitor.
        console.error(`[codeflow] streamed answer failed: ${error instanceof Error ? error.message : String(error)}`);
        sse.send("error", { error: { code: "INTERNAL_ERROR", message: "The answer failed. Please try again." } });
        sse.end();
      }
    }),
  );

  return router;
}

function wantsEventStream(req: Request): boolean {
  return (req.get("accept") ?? "").includes("text/event-stream");
}

interface SseWriter {
  open(): void;
  send(event: string, data: unknown): void;
  end(): void;
}

/**
 * One server-sent-event response. Opened lazily (so a refusal before it still gets a JSON status),
 * and safe after the client has gone: writes stop instead of throwing on a closed socket.
 */
function createSse(_req: Request, res: Response): SseWriter {
  let opened = false;
  let closed = false;
  // The RESPONSE's close, not the request's: express.json() has already read this POST's body, so
  // the request stream emitted its own "close" before this handler ran and would never signal the
  // visitor leaving. The response closes when the connection does (or when we end it).
  res.on("close", () => {
    closed = true;
  });
  const open = () => {
    if (opened) return;
    opened = true;
    res.status(200);
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    // Same reason as the job-events stream: a buffering proxy would deliver it all at the end.
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();
  };
  return {
    open,
    send(event, data) {
      open();
      if (closed || res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    end() {
      open();
      if (!res.writableEnded) res.end();
    },
  };
}

/** The agent's events, minus its `final` (the route sends its own body as `final`). */
function forwardAgentEvent(sse: SseWriter, event: AgentStreamEvent): void {
  switch (event.type) {
    case "step":
      sse.send("step", { tool: event.tool, summary: event.summary });
      return;
    case "delta":
      sse.send("delta", { text: event.text });
      return;
    case "citation":
      sse.send("citation", event.citation);
      return;
    case "reset":
      sse.send("reset", {});
      return;
    case "final":
      return;
  }
}

/** Max characters of a client-supplied session id. Long enough for a UUID, bounded because the
 *  value becomes a store key. */
const MAX_SESSION_ID_LENGTH = 64;

/**
 * Validate a client-supplied session id, or return undefined for a fresh (stateless) ask.
 *
 * Rejecting rather than sanitising: silently rewriting a bad id would give the client a session it
 * cannot address again, which is a worse outcome than being told the id was invalid.
 */
function readSessionId(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") {
    throw new ApiError(400, "INVALID_REQUEST", "`sessionId` must be a string when present.");
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_SESSION_ID_LENGTH || !/^[A-Za-z0-9._-]+$/.test(trimmed)) {
    throw new ApiError(
      400,
      "INVALID_REQUEST",
      `\`sessionId\` must be at most ${MAX_SESSION_ID_LENGTH} characters of [A-Za-z0-9._-].`,
    );
  }
  return trimmed;
}
