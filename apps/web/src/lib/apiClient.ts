import type {
  AnalysisMode,
  AnalysisResult,
  DegradationNotice,
  JobStatus,
  PipelineRunStatus,
  PipelineStageId,
  PipelineStatusReason,
  ProgressEvent,
  RunMode,
} from "@codeflow/shared-types";
import { createSseFrameParser } from "./sseFrames";

// API base URL resolution, in priority order:
//   1. window.__CODEFLOW_CONFIG__.apiBaseUrl — RUNTIME-injected by the web container's entrypoint
//      (from $API_BASE_URL), so ONE built image works across environments (not baked at build).
//   2. VITE_API_BASE_URL — dev/build-time fallback.
//   3. localhost default.
declare global {
  interface Window {
    __CODEFLOW_CONFIG__?: { apiBaseUrl?: string };
  }
}
const runtimeApiBaseUrl = typeof window !== "undefined" ? window.__CODEFLOW_CONFIG__?.apiBaseUrl : undefined;
export const API_BASE_URL = runtimeApiBaseUrl || import.meta.env.VITE_API_BASE_URL || "http://localhost:4000";

export interface CreateAnalysisJobInput {
  mode: AnalysisMode;
  owner?: string;
  repo?: string;
  branch?: string;
  repoUrl?: string;
  /**
   * The visitor's mode. `false` = "Map only": the deterministic stages, nothing spent. `true` asks
   * for the AI stages too (the server still runs them only if it has a provider). Omitted entirely
   * for a server that does not report modes, so the request is exactly what it was before.
   */
  withAi?: boolean;
  /**
   * Open the analysis of THIS commit when one is stored (demo buttons and shared links send it).
   * The server then answers from its cache without queueing. A commit with no stored result is
   * analysed at the repository's current commit, as a request without one would be.
   */
  commitSha?: string;
}

export interface CreateAnalysisJobResponse {
  jobId: string;
  status: string;
  message: string;
  cached?: boolean;
  analysisId?: string;
}

export interface ApiJobProgress {
  id: string;
  jobId?: string;
  status: JobStatus;
  progress: number;
  percent?: number;
  currentStep: string;
  parsedFiles: number;
  totalFiles: number;
  message?: string;
  /** Terminal pipeline outcome (the #19 fix) — REST answers "what happened" on reconnect. */
  runStatus?: PipelineRunStatus;
  runStatusReason?: PipelineStatusReason;
  /** Stages that never ran because they were not configured (unconfigured AI providers).
   *  Without this the panel cannot tell "still working" from "never going to run". */
  skippedStages?: PipelineStageId[];
  /** V3-P0 honest-degradation signals (see RunMode / DegradationNotice). */
  runMode?: RunMode;
  degradations?: DegradationNotice[];
  createdAt: string;
  updatedAt: string;
}

/** The SSE terminal `done` frame payload. */
export interface JobDoneEvent {
  jobId: string;
  status: PipelineRunStatus;
}

export interface PendingResultResponse {
  status: "pending";
  jobId: string;
  message: string;
}

export interface ApiErrorPayload {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

export interface JobEventHandlers {
  /** One authoritative ProgressEvent per stage (the real P1 contract shape). */
  onStageEvent?: (event: ProgressEvent) => void;
  /** Terminal frame carrying the run status (reason comes from REST — see getJob). */
  onDone?: (done: JobDoneEvent) => void;
  onError?: (error: Error) => void;
}

export async function createAnalysisJob(input: CreateAnalysisJobInput): Promise<CreateAnalysisJobResponse> {
  return requestJson<CreateAnalysisJobResponse>("/api/analyze", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(input),
  });
}

export function getJob(jobId: string): Promise<ApiJobProgress> {
  return requestJson<ApiJobProgress>(`/api/job/${encodeURIComponent(jobId)}`);
}

/**
 * `?view=web`: the result without the three fields this site never reads (the Q&A index's chunk
 * records, the full symbol list and the call edges) — 75% of the bytes on the largest demo. A server
 * that predates the view ignores the parameter and sends the full result, which renders the same.
 */
export function getResult(jobId: string): Promise<AnalysisResult | PendingResultResponse> {
  return requestJson<AnalysisResult | PendingResultResponse>(`/api/result/${encodeURIComponent(jobId)}?view=web`);
}

/**
 * The map of a run whose AI stages are still going, or null when there is none (yet). The worker
 * saves it the moment the deterministic stages finish; a 404 just means "not yet" or "not on this
 * server", and the full result still arrives at the end either way.
 */
export async function getPreview(jobId: string): Promise<AnalysisResult | null> {
  try {
    return await requestJson<AnalysisResult>(`/api/job/${encodeURIComponent(jobId)}/preview`);
  } catch (error) {
    if (error instanceof ApiClientError && error.status === 404) return null;
    throw error;
  }
}

export interface AskCitation {
  fileId: string;
  startLine: number;
  endLine: number;
}

/** The Ask-the-repo response (mirrors the API `RagAnswer` + honest no-index/at-capacity flags). */
export interface AskResponse {
  answer: string;
  answered: boolean;
  citations: AskCitation[];
  retrievedChunkIds: string[];
  droppedCitations?: { count: number; ids: string[] };
  /** No searchable index for this analysis (deterministic-only / partial run). */
  unavailable?: boolean;
  /** Daily AI budget reached. */
  atCapacity?: boolean;
}

/** Ask a grounded question about a completed analysis. Throws ApiClientError (status 429) when
 *  rate-limited so the UI can show "slow down". */
export function askRepo(jobId: string, question: string): Promise<AskResponse> {
  return requestJson<AskResponse>(`/api/result/${encodeURIComponent(jobId)}/ask`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question }),
  });
}

/** What a streamed answer reports before its final answer arrives. */
export interface AskStreamHandlers {
  /** One agent step, e.g. `search_code "auth" → 6 chunks`. */
  onStep?(step: { tool: string; summary: string }): void;
  /** A piece of the answer's prose. */
  onDelta?(text: string): void;
  /** A cited range that resolved against what the agent retrieved. */
  onCitation?(citation: AskCitation): void;
  /** The streamed text so far was not the answer (that reply is being retried) — clear it. */
  onReset?(): void;
}

/** True when this browser can read a `fetch` body as it arrives. */
export function canStreamAnswers(): boolean {
  return (
    typeof ReadableStream !== "undefined" &&
    typeof TextDecoder !== "undefined" &&
    typeof Response !== "undefined" &&
    "body" in Response.prototype
  );
}

/**
 * Ask, and watch the answer arrive (2026-12-01). The server streams the agent's steps, the answer's
 * prose and each resolved citation, then the `final` answer — which is what this resolves with, and
 * which is byte-for-byte the body `askRepo` would have returned. So a caller that only awaits the
 * result gets exactly today's behaviour.
 *
 * A JSON response — an older server, or any refusal before the stream opens (400, 404, the 429
 * daily limit) — is handled exactly like `askRepo`, so `isDailyLimitError` keeps working.
 */
export async function askRepoStream(
  jobId: string,
  question: string,
  handlers: AskStreamHandlers,
  signal?: AbortSignal,
): Promise<AskResponse> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/api/result/${encodeURIComponent(jobId)}/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify({ question }),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiClientError(UNREACHABLE_COPY, { cause: error });
  }

  const type = response.headers.get("content-type") ?? "";
  if (!type.includes("text/event-stream") || !response.body) {
    return readJsonResponse<AskResponse>(response);
  }

  let final: AskResponse | null = null;
  let failure: ApiClientError | null = null;
  const parser = createSseFrameParser(({ event, data }) => {
    let payload: unknown;
    try {
      payload = JSON.parse(data);
    } catch {
      return;
    }
    switch (event) {
      case "step":
        handlers.onStep?.(payload as { tool: string; summary: string });
        return;
      case "delta":
        handlers.onDelta?.((payload as { text: string }).text);
        return;
      case "citation":
        handlers.onCitation?.(payload as AskCitation);
        return;
      case "reset":
        handlers.onReset?.();
        return;
      case "final":
        final = payload as AskResponse;
        return;
      case "error":
        failure = new ApiClientError(
          isApiErrorPayload(payload) ? payload.error.message : "The answer failed. Please try again.",
          { status: 500, payload },
        );
        return;
    }
  });

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) parser.push(decoder.decode(value, { stream: true }));
  }
  parser.push(decoder.decode());
  parser.end();

  if (failure) throw failure;
  if (!final) throw new ApiClientError("The answer stream ended before the answer arrived. Please try again.");
  return final;
}

export function streamJobEvents(jobId: string, handlers: JobEventHandlers): EventSource | null {
  if (typeof EventSource === "undefined") {
    return null;
  }

  const source = new EventSource(`${API_BASE_URL}/api/job/${encodeURIComponent(jobId)}/events`);

  source.addEventListener("progress", (event) => {
    handlers.onStageEvent?.(JSON.parse((event as MessageEvent).data) as ProgressEvent);
  });

  source.addEventListener("done", (event) => {
    handlers.onDone?.(JSON.parse((event as MessageEvent).data) as JobDoneEvent);
    source.close();
  });

  source.onerror = () => {
    handlers.onError?.(new Error(`Could not reach CodeFlow API at ${API_BASE_URL}.`));
    source.close();
  };

  return source;
}

/**
 * What a visitor reads when the server cannot be reached. It used to name a source folder and a
 * "mock local mode" that no longer exists, which is advice for a developer shown to everyone else.
 */
export const UNREACHABLE_COPY =
  "Could not reach the CodeFlow server. It may still be waking up or offline — try again in a minute.";

export function normalizeApiError(error: unknown): string {
  if (error instanceof ApiClientError) {
    return error.message;
  }

  if (error instanceof TypeError) {
    return UNREACHABLE_COPY;
  }

  if (error instanceof Error) {
    return error.message;
  }

  return "CodeFlow API request failed.";
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, init);
  } catch (error) {
    throw new ApiClientError(UNREACHABLE_COPY, { cause: error });
  }
  return readJsonResponse<T>(response);
}

/** A JSON response, or an ApiClientError carrying the API's status and error envelope. */
async function readJsonResponse<T>(response: Response): Promise<T> {
  const data = (await response.json().catch(() => null)) as T | ApiErrorPayload | null;
  if (!response.ok && response.status !== 202) {
    const message = isApiErrorPayload(data)
      ? data.error.message
      : `CodeFlow API request failed with status ${response.status}.`;
    throw new ApiClientError(message, { status: response.status, payload: data });
  }
  return data as T;
}

function isApiErrorPayload(value: unknown): value is ApiErrorPayload {
  return typeof value === "object" && value !== null && "error" in value;
}

/** The API's machine-readable error code (`{ error: { code } }`), when the response carried one. */
export function apiErrorCode(error: unknown): string | null {
  if (!(error instanceof ApiClientError)) return null;
  return isApiErrorPayload(error.payload) ? error.payload.error.code : null;
}

/** A 429 the server attributes to the per-visitor DAILY cap — distinct from a per-minute rate limit. */
export function isDailyLimitError(error: unknown): boolean {
  return apiErrorCode(error) === "DAILY_LIMIT";
}

export class ApiClientError extends Error {
  readonly status?: number;
  readonly payload?: unknown;

  constructor(message: string, options: { status?: number; payload?: unknown; cause?: unknown } = {}) {
    super(message);
    this.name = "ApiClientError";
    this.status = options.status;
    this.payload = options.payload;
    if (options.cause) {
      this.cause = options.cause;
    }
  }
}
