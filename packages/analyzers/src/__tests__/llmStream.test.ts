import { afterEach, describe, expect, it, vi } from "vitest";
import { createSseDataDecoder } from "../llm/sseLines.js";
import { createOpenAiClient, readOpenAiStream } from "../llm/llmClient.js";

const encoder = new TextEncoder();

/** A ReadableStream that delivers `text` in pieces of `size` BYTES (so UTF-8 can split mid-char). */
function byteStream(text: string, size: number): ReadableStream<Uint8Array> {
  const bytes = encoder.encode(text);
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + size));
      offset += size;
    },
  });
}

function openAiStream(deltas: string[], usage: Record<string, unknown> | null): string {
  const frames = deltas.map((content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
  if (usage) frames.push(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
  frames.push("data: [DONE]\n\n");
  return frames.join("");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createSseDataDecoder — frames split anywhere", () => {
  it("yields the same data whether the bytes arrive whole or one at a time", () => {
    const text = 'data: {"a":"é"}\r\n\r\n: comment\n\nevent: x\ndata: two\ndata: lines\n\n';
    const whole: string[] = [];
    const wholeDecoder = createSseDataDecoder((data) => whole.push(data));
    wholeDecoder.push(encoder.encode(text));
    wholeDecoder.end();

    const bytes = encoder.encode(text);
    const piecewise: string[] = [];
    const piece = createSseDataDecoder((data) => piecewise.push(data));
    for (const byte of bytes) piece.push(new Uint8Array([byte]));
    piece.end();

    expect(whole).toEqual(['{"a":"é"}', "two\nlines"]);
    expect(piecewise).toEqual(whole);
  });

  it("flushes a final frame that has no trailing blank line", () => {
    const out: string[] = [];
    const sse = createSseDataDecoder((data) => out.push(data));
    sse.push("data: last");
    sse.end();
    expect(out).toEqual(["last"]);
  });
});

describe("readOpenAiStream — the streamed completion", () => {
  const request = { prompt: "q", system: "s" };

  it("forwards every delta, returns the full text and the MEASURED usage, at any chunk size", async () => {
    const usage = { prompt_tokens: 120, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 100 } };
    const text = openAiStream(['{"action":', '"answer","answer":"héllo"', "}"], usage);
    for (const size of [1, 3, 17, 4096]) {
      const deltas: string[] = [];
      const result = await readOpenAiStream(byteStream(text, size), { ...request, onTextDelta: (d) => deltas.push(d) });
      expect(deltas.join("")).toBe('{"action":"answer","answer":"héllo"}');
      expect(result.text).toBe('{"action":"answer","answer":"héllo"}');
      expect(result.usage).toMatchObject({ inputTokens: 120, outputTokens: 7, measured: true, cacheReadTokens: 100 });
    }
  });

  it("falls back to an ESTIMATE (not zero) when the endpoint sends no usage chunk", async () => {
    const result = await readOpenAiStream(byteStream(openAiStream(["{}"], null), 5), { ...request, onTextDelta: () => {} });
    expect(result.usage.measured).toBe(false);
    expect(result.usage.inputTokens).toBeGreaterThan(0);
  });

  it("a throwing listener does not break the completion", async () => {
    const result = await readOpenAiStream(byteStream(openAiStream(["{", "}"], { prompt_tokens: 1, completion_tokens: 1 }), 2), {
      ...request,
      onTextDelta: () => {
        throw new Error("listener bug");
      },
    });
    expect(result.text).toBe("{}");
  });

  it("an empty stream is an error, like an empty non-streamed reply", async () => {
    await expect(readOpenAiStream(byteStream("data: [DONE]\n\n", 4), { ...request, onTextDelta: () => {} })).rejects.toThrow(/no text/);
  });
});

describe("createOpenAiClient — streaming is opt-in", () => {
  it("asks for stream + include_usage only when onTextDelta is given", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        bodies.push(body);
        if (body.stream) {
          return new Response(byteStream(openAiStream(["{", "}"], { prompt_tokens: 3, completion_tokens: 1 }), 4), {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }], usage: { prompt_tokens: 3, completion_tokens: 1 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const client = createOpenAiClient({ apiKey: "k", baseUrl: "http://stub" });

    const plain = await client.complete({ prompt: "p" });
    const deltas: string[] = [];
    const streamed = await client.complete({ prompt: "p", onTextDelta: (d) => deltas.push(d) });

    expect(bodies[0]).not.toHaveProperty("stream");
    expect(bodies[1]).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    // Same result either way — nothing downstream can tell which path ran.
    expect(streamed).toEqual(plain);
    expect(deltas).toEqual(["{", "}"]);
  });
});
