import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAnalysis } from "./useAnalysis";
import { AskBlock } from "../components/PipelineCard";
import { mockAnalysisResult } from "../test/fixture";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const encoder = new TextEncoder();
const frame = (event: string, data: unknown) => encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

const FINAL = { answer: "Auth uses hashing.", answered: true, citations: [{ fileId: "src/auth.ts", startLine: 3, endLine: 18 }], retrievedChunkIds: ["src/auth.ts#3-18"] };

let frames: Array<() => void>;
let push: (bytes: Uint8Array) => void;
let close: () => void;

beforeEach(() => {
  frames = [];
  vi.stubGlobal("EventSource", undefined);
  // Animation frames run only when the test says so, so batching is observable.
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    frames.push(cb);
    return frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/analyze")) return json({ jobId: "j1", status: "completed", cached: true }, 202);
      if (url.endsWith("/api/job/j1")) return json({ id: "j1", status: "completed", progress: 1, currentStep: "done", parsedFiles: 1, totalFiles: 1, createdAt: "", updatedAt: "" });
      if (url.includes("/api/result/j1?")) return json({ id: "r", warnings: [], repository: { provider: "github", owner: "a", name: "b" } });
      if (url.endsWith("/api/result/j1/ask")) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            push = (bytes) => controller.enqueue(bytes);
            close = () => controller.close();
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      throw new Error(`unrouted ${url}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const flushFrames = () =>
  act(() => {
    const queued = frames;
    frames = [];
    for (const cb of queued) cb();
  });

describe("useAnalysis.askQuestion — streamed", () => {
  it("collects pieces and commits them ONCE per animation frame, then the final answer replaces the draft", async () => {
    const { result } = renderHook(() => useAnalysis());
    await act(async () => {
      await result.current.analyze({ owner: "a", repo: "b" }, { withAi: true });
    });
    await waitFor(() => expect(result.current.state.phase).toBe("ready"));

    let asking!: Promise<void>;
    act(() => {
      asking = result.current.askQuestion("how does auth work?");
    });
    await waitFor(() => expect(push).toBeDefined());

    await act(async () => {
      push(frame("step", { tool: "search_code", summary: 'search_code "auth" → 1 chunk' }));
      push(frame("delta", { text: "Auth uses " }));
      push(frame("delta", { text: "hashing." }));
      push(frame("citation", FINAL.citations[0]));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    // Four pieces arrived, but nothing is committed until the frame runs — and only ONE is queued.
    expect(result.current.ask.stream ?? null).toBeNull();
    expect(frames).toHaveLength(1);

    flushFrames();
    expect(result.current.ask).toMatchObject({
      busy: true,
      stream: { steps: ['search_code "auth" → 1 chunk'], draft: "Auth uses hashing.", citations: FINAL.citations },
    });

    await act(async () => {
      push(frame("final", FINAL));
      close();
      await asking;
    });
    expect(result.current.ask).toMatchObject({ busy: false, answer: FINAL, stream: null, error: null });
  });
});

describe("AskBlock — the live draft, then the final answer as before", () => {
  const result = mockAnalysisResult();
  const base = { suggestions: [], question: "how does auth work?", disabledReason: null, onAsk: () => {}, result };

  it("while busy shows the steps, the draft with a caret and the resolved chips", () => {
    render(
      <AskBlock
        {...base}
        answer={null}
        busy
        stream={{ steps: ['search_code "auth" → 1 chunk'], draft: "Auth uses", citations: [{ fileId: "src/auth.ts", startLine: 3, endLine: 18 }] }}
      />,
    );
    expect(screen.getByText('search_code "auth" → 1 chunk')).toBeInTheDocument();
    expect(screen.getByText("Auth uses")).toBeInTheDocument();
    expect(document.querySelector(".ask-caret")).not.toBeNull();
    expect(document.querySelector('[data-streaming="true"] .cited')).not.toBeNull();
  });

  it("once the answer lands the draft is gone and the usual answer renders", () => {
    render(
      <AskBlock {...base} busy={false} stream={null} answer={{ text: "Auth uses hashing.", answered: true, citations: [] }} />,
    );
    expect(screen.getByText("Auth uses hashing.")).toBeInTheDocument();
    expect(document.querySelector('[data-streaming="true"]')).toBeNull();
  });
});
