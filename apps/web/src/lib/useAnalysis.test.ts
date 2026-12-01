import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STALL_MS, useAnalysis } from "./useAnalysis";

// jsdom has no EventSource; this fake lets a test push the server's SSE frames by hand.
class FakeEventSource {
  static all: FakeEventSource[] = [];
  url: string;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, Array<(e: { data: string }) => void>>();
  constructor(url: string) {
    this.url = url;
    FakeEventSource.all.push(this);
  }
  addEventListener(type: string, cb: (e: { data: string }) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), cb]);
  }
  emit(type: string, data: unknown) {
    for (const cb of this.listeners.get(type) ?? []) cb({ data: JSON.stringify(data) });
  }
  close() {}
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function job(id: string, status: string) {
  return { id, jobId: id, status, progress: 1, currentStep: status, parsedFiles: 1, totalFiles: 1, createdAt: "", updatedAt: "" };
}

const MAP = { id: "preview", warnings: [], repository: { provider: "github", owner: "a", name: "b" } };
const FINAL = { id: "final", warnings: [], runMode: "full", repository: { provider: "github", owner: "a", name: "b" } };

let calls: Array<{ url: string; body?: unknown }>;

beforeEach(() => {
  calls = [];
  FakeEventSource.all = [];
  vi.stubGlobal("EventSource", FakeEventSource);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function stub(routes: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
      return routes(url, init);
    }),
  );
}

describe("useAnalysis — the run driver", () => {
  it("a cached answer skips the stream and fetches the slim web view straight away", async () => {
    stub((url) => {
      if (url.endsWith("/api/analyze")) return json({ jobId: "j1", status: "completed", cached: true, analysisId: "x" }, 202);
      if (url.includes("/api/result/j1")) return json(FINAL);
      if (url.endsWith("/api/job/j1")) return json(job("j1", "completed"));
      throw new Error(`unrouted ${url}`);
    });
    const { result } = renderHook(() => useAnalysis());
    await act(async () => {
      await result.current.analyze({ owner: "a", repo: "b" }, { withAi: true, commitSha: "a".repeat(40) });
    });
    await waitFor(() => expect(result.current.state.phase).toBe("ready"));
    expect(FakeEventSource.all).toHaveLength(0);
    expect(result.current.state.result).toMatchObject({ id: "final" });
    expect(calls.find((call) => call.url.endsWith("/api/analyze"))?.body).toMatchObject({ withAi: true, commitSha: "a".repeat(40) });
    expect(calls.some((call) => call.url.includes("/api/result/j1?view=web"))).toBe(true);
  });

  it("shows the map preview when the map's stages finish, then replaces it with the final result", async () => {
    let previewReady = false;
    stub((url) => {
      if (url.endsWith("/api/analyze")) return json({ jobId: "j2", status: "queued", cached: false }, 202);
      if (url.endsWith("/api/job/j2/preview")) return previewReady ? json(MAP) : json({ error: { code: "PREVIEW_NOT_READY", message: "not yet" } }, 404);
      if (url.endsWith("/api/job/j2")) return json(job("j2", "completed"));
      if (url.includes("/api/result/j2")) return json(FINAL);
      throw new Error(`unrouted ${url}`);
    });
    const { result } = renderHook(() => useAnalysis());
    await act(async () => {
      await result.current.analyze({ owner: "a", repo: "b" }, { withAi: true });
    });
    const source = FakeEventSource.all[0];
    expect(source).toBeDefined();

    previewReady = true;
    act(() => source.emit("progress", { jobId: "j2", stage: "analyze", status: "completed", kind: "deterministic" }));
    await waitFor(() => expect(result.current.state.result).toMatchObject({ id: "preview" }));
    expect(result.current.state.partial).toBe(true);
    expect(result.current.state.phase).toBe("running");

    act(() => source.emit("done", { jobId: "j2", status: "completed" }));
    await waitFor(() => expect(result.current.state.phase).toBe("ready"));
    expect(result.current.state.result).toMatchObject({ id: "final" });
    expect(result.current.state.partial).toBe(false);
  });

  it("does not ask for a preview on a map-only run (it is about to finish anyway)", async () => {
    stub((url) => {
      if (url.endsWith("/api/analyze")) return json({ jobId: "j3", status: "queued", cached: false }, 202);
      throw new Error(`unrouted ${url}`);
    });
    const { result } = renderHook(() => useAnalysis());
    await act(async () => {
      await result.current.analyze({ owner: "a", repo: "b" }, { withAi: false });
    });
    act(() => FakeEventSource.all[0].emit("progress", { jobId: "j3", stage: "analyze", status: "completed", kind: "deterministic" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls.some((call) => call.url.includes("/preview"))).toBe(false);
  });

  it("queue() holds a request with a visible waiting state and sends nothing", () => {
    stub(() => {
      throw new Error("nothing should be fetched");
    });
    const { result } = renderHook(() => useAnalysis());
    act(() => result.current.queue({ owner: "a", repo: "b" }));
    expect(result.current.state).toMatchObject({ phase: "starting", target: "a/b", waitingForServer: true });
    expect(calls).toHaveLength(0);
  });

  it("opens a CLI result.json in the browser: ready, marked local, no request sent", async () => {
    stub(() => {
      throw new Error("nothing should be fetched");
    });
    const file = new File([JSON.stringify({ summary: { files: 1 }, graph: { nodes: [{ id: "a.go" }], edges: [] } })], "result.json");
    const { result } = renderHook(() => useAnalysis());
    await act(async () => {
      await result.current.openLocalFile(file);
    });
    expect(result.current.state).toMatchObject({ phase: "ready", local: true, target: "result.json" });
    expect(calls).toHaveLength(0);
  });

  it("reports a file that is not a result, in plain words", async () => {
    stub(() => {
      throw new Error("nothing should be fetched");
    });
    const { result } = renderHook(() => useAnalysis());
    await act(async () => {
      await result.current.openLocalFile(new File(["{}"], "package.json"));
    });
    expect(result.current.state.phase).toBe("failed");
    expect(result.current.state.error).toMatch(/not a CodeFlow result\.json/);
  });

  it("reports a run with no progress for STALL_MS as stalled, and retry() sends the request again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let posts = 0;
      stub((url) => {
        if (url.endsWith("/api/analyze")) {
          posts += 1;
          return json({ jobId: `j${posts}`, status: "queued", cached: false }, 202);
        }
        throw new Error(`unrouted ${url}`);
      });
      const { result } = renderHook(() => useAnalysis());
      await act(async () => {
        await result.current.analyze({ owner: "a", repo: "b" }, { withAi: false });
      });
      expect(result.current.state.stalled).toBeFalsy();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(STALL_MS + 6_000);
      });
      expect(result.current.state.stalled).toBe(true);
      await act(async () => {
        result.current.retry();
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(posts).toBe(2);
      expect(result.current.state.stalled).toBeFalsy();
    } finally {
      vi.useRealTimers();
    }
  });
});
