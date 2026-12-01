import { afterEach, describe, expect, it, vi } from "vitest";
import { createSseFrameParser, type SseFrame } from "./sseFrames";
import { ApiClientError, askRepoStream, isDailyLimitError } from "./apiClient";

function parseAll(text: string, size: number): SseFrame[] {
  const frames: SseFrame[] = [];
  const parser = createSseFrameParser((frame) => frames.push(frame));
  for (let i = 0; i < text.length; i += size) parser.push(text.slice(i, i + size));
  parser.end();
  return frames;
}

describe("createSseFrameParser — frames split anywhere", () => {
  const text =
    'event: step\ndata: {"tool":"search_code"}\n\n: a comment\n\nevent: delta\r\ndata: {"text":"a\\nb"}\r\n\r\ndata: two\ndata: lines\n\nevent: final\ndata: {"answer":"x"}';

  it("yields the same frames at every split size, including a last frame with no blank line", () => {
    const expected: SseFrame[] = [
      { event: "step", data: '{"tool":"search_code"}' },
      { event: "delta", data: '{"text":"a\\nb"}' },
      { event: "message", data: "two\nlines" },
      { event: "final", data: '{"answer":"x"}' },
    ];
    for (let size = 1; size <= text.length; size += 1) expect(parseAll(text, size)).toEqual(expected);
  });
});

const encoder = new TextEncoder();

function sseResponse(frames: string[], pieceSize = 7): Response {
  const bytes = encoder.encode(frames.join(""));
  let offset = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(offset, offset + pieceSize));
      offset += pieceSize;
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const FINAL = { answer: "Auth uses hashing.", answered: true, citations: [{ fileId: "src/auth.ts", startLine: 3, endLine: 18 }], retrievedChunkIds: ["src/auth.ts#3-18"] };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("askRepoStream", () => {
  it("reports steps, prose, resets and citations in order, and resolves with the final answer", async () => {
    let sentAccept: string | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        sentAccept = new Headers(init.headers).get("accept");
        return sseResponse([
          frame("step", { tool: "search_code", summary: 'search_code "auth" → 1 chunk' }),
          frame("delta", { text: "Draft" }),
          frame("reset", {}),
          frame("delta", { text: "Auth uses " }),
          frame("delta", { text: "hashing." }),
          frame("citation", FINAL.citations[0]),
          frame("final", FINAL),
        ]);
      }),
    );
    const seen: string[] = [];
    const answer = await askRepoStream("job-1", "how does auth work?", {
      onStep: (step) => seen.push(`step:${step.summary}`),
      onDelta: (text) => seen.push(`delta:${text}`),
      onReset: () => seen.push("reset"),
      onCitation: (citation) => seen.push(`citation:${citation.fileId}`),
    });
    expect(sentAccept).toBe("text/event-stream");
    expect(seen).toEqual([
      'step:search_code "auth" → 1 chunk',
      "delta:Draft",
      "reset",
      "delta:Auth uses ",
      "delta:hashing.",
      "citation:src/auth.ts",
    ]);
    expect(answer).toEqual(FINAL);
  });

  it("a JSON refusal (the 429 daily limit) is thrown exactly like askRepo, so the UI still recognises it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ error: { code: "DAILY_LIMIT", message: "You have asked today's 25 questions." } }), {
          status: 429,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    const error = await askRepoStream("job-1", "q", {}).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiClientError);
    expect(isDailyLimitError(error)).toBe(true);
  });

  it("an older server's plain JSON answer resolves with no streamed events", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(FINAL), { status: 200, headers: { "content-type": "application/json" } })));
    const onDelta = vi.fn();
    expect(await askRepoStream("job-1", "q", { onDelta })).toEqual(FINAL);
    expect(onDelta).not.toHaveBeenCalled();
  });

  it("an error event, or a stream that ends without a final answer, rejects", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sseResponse([frame("error", { error: { code: "INTERNAL_ERROR", message: "The answer failed. Please try again." } })])));
    await expect(askRepoStream("job-1", "q", {})).rejects.toThrow("The answer failed. Please try again.");

    vi.stubGlobal("fetch", vi.fn(async () => sseResponse([frame("delta", { text: "half" })])));
    await expect(askRepoStream("job-1", "q", {})).rejects.toThrow(/ended before the answer arrived/);
  });
});
