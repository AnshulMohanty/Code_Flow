import { describe, expect, it } from "vitest";
import { createLexicalOverlapReranker } from "@codeflow/retrieval";
import type { LlmClient } from "@codeflow/analyzers";
import { createAnswerScanner, createTurnStreamer } from "../answerStream.js";
import { askAgent, stepSummary } from "../askAgent.js";
import { createGraphTools } from "../tools/graphTools.js";
import { createSearchTool } from "../tools/searchTool.js";
import type { AgentStreamEvent, AgentTool } from "../contracts.js";
import { answerAction, fixtureResult, fixtureStores, mockEmbed, scriptedChat, toolAction, type ScriptEntry } from "./fixtures.js";

/** Feed `text` to a fresh scanner in pieces of `size` characters; collect what it reports. */
function scan(text: string, size: number) {
  const out = { actions: [] as string[], text: "", ids: [] as string[] };
  const scanner = createAnswerScanner({
    onAction: (action) => out.actions.push(action),
    onAnswerText: (piece) => (out.text += piece),
    onCitedChunkId: (id) => out.ids.push(id),
  });
  for (let i = 0; i < text.length; i += size) scanner.push(text.slice(i, i + size));
  return out;
}

describe("createAnswerScanner — the answer's prose, from deltas split anywhere", () => {
  // Escapes of every kind, including a surrogate pair written as two \u escapes.
  const prose = 'Line one\nsays "hi" \\ path/é and 😀 done';
  const json = JSON.stringify({ action: "answer", answer: prose, answered: true, citedChunkIds: ["a.ts#1-2", "b.ts#3-4"], citedFileIds: [] })
    .replace("é", "\\u00e9")
    .replace("😀", "\\ud83d\\ude00");

  it("decodes the same prose, action and ids at every split size", () => {
    for (let size = 1; size <= json.length; size += 1) {
      const out = scan(json, size);
      expect(out.actions).toEqual(["answer"]);
      expect(out.text).toBe(prose);
      expect(out.ids).toEqual(["a.ts#1-2", "b.ts#3-4"]);
    }
  });

  it("never emits half of a surrogate pair at a split", () => {
    const pieces: string[] = [];
    const scanner = createAnswerScanner({ onAction: () => {}, onAnswerText: (p) => pieces.push(p), onCitedChunkId: () => {} });
    for (const char of '{"action":"answer","answer":"x\\ud83d\\ude00y"}') scanner.push(char);
    for (const piece of pieces) {
      const last = piece.charCodeAt(piece.length - 1);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    }
    expect(pieces.join("")).toBe("x😀y");
  });

  it("skips other values, including nested objects with braces and quotes inside strings", () => {
    const tool = JSON.stringify({ action: "tool", tool: "search_code", args: { query: 'a "}{" b', n: [1, { x: "]" }] }, thought: "t" });
    const out = scan(tool, 3);
    expect(out.actions).toEqual(["tool"]);
    expect(out.text).toBe("");
    expect(out.ids).toEqual([]);
  });
});

describe("createTurnStreamer — only an ANSWER turn is shown", () => {
  function run(json: string) {
    const seen = { text: "", ids: [] as string[] };
    const streamer = createTurnStreamer({ onText: (t) => (seen.text += t), onCitedChunkId: (id) => seen.ids.push(id) });
    for (const char of json) streamer.push(char);
    return { ...seen, shown: streamer.shown };
  }

  it("holds prose that arrives BEFORE the action and releases it once the action is answer", () => {
    const out = run('{"answer":"early words","citedChunkIds":["c#1-1"],"action":"answer"}');
    expect(out).toEqual({ text: "early words", ids: ["c#1-1"], shown: true });
  });

  it("drops everything for a tool turn, and reports nothing was shown", () => {
    expect(run(toolAction("search_code", { query: "x" }))).toEqual({ text: "", ids: [], shown: false });
    expect(run('{"answer":"not shown","action":"tool"}')).toEqual({ text: "", ids: [], shown: false });
  });
});

// ── askAgent with onEvent ────────────────────────────────────────────────────

const result = fixtureResult();
const stores = await fixtureStores();
const TOOLS: AgentTool[] = [
  ...createGraphTools(),
  createSearchTool({ ...stores, embeddingClient: mockEmbed(), reranker: createLexicalOverlapReranker() }),
];

/** The scripted chat, but replies are STREAMED to onTextDelta in small pieces when asked to. */
function streamingChat(script: readonly ScriptEntry[], pieceSize = 4): LlmClient {
  const inner = scriptedChat(script);
  return {
    provider: inner.provider,
    model: inner.model,
    async complete(request) {
      const completed = await inner.complete(request);
      if (request.onTextDelta) {
        for (let i = 0; i < completed.text.length; i += pieceSize) request.onTextDelta(completed.text.slice(i, i + pieceSize));
      }
      return completed;
    },
  };
}

const SCRIPT: ScriptEntry[] = [
  toolAction("search_code", { query: "auth service" }),
  answerAction("Auth uses hashing.", { chunkIds: ["src/auth.ts#3-18", "src/ghost.ts#1-1", "src/auth.ts#3-18"] }),
];

describe("askAgent onEvent — steps, prose, grounded chips, then the same final answer", () => {
  it("streams the step, the prose and ONLY grounded citations, and the final equals the non-streaming answer", async () => {
    const events: AgentStreamEvent[] = [];
    const streamed = await askAgent({ question: "how does auth work?", result, chatClient: streamingChat(SCRIPT), tools: TOOLS, onEvent: (e) => events.push(e) });
    const plain = await askAgent({ question: "how does auth work?", result, chatClient: streamingChat(SCRIPT), tools: TOOLS });

    expect(streamed).toEqual(plain);

    const steps = events.filter((e) => e.type === "step");
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ type: "step", tool: "search_code" });
    expect((steps[0] as { summary: string }).summary).toMatch(/^search_code "auth service" → \d+ chunks?$/);

    const prose = events.flatMap((e) => (e.type === "delta" ? [e.text] : [])).join("");
    expect(prose).toBe("Auth uses hashing.");

    // The ghost id was never retrieved and the duplicate collapses — exactly the final grounding.
    const chips = events.flatMap((e) => (e.type === "citation" ? [e.citation] : []));
    expect(chips).toEqual(streamed.citations);

    expect(events.at(-1)).toEqual({ type: "final", answer: streamed });
    expect(events.some((e) => e.type === "reset")).toBe(false);
  });

  it("a listener that throws never breaks the answer", async () => {
    const plain = await askAgent({ question: "how does auth work?", result, chatClient: streamingChat(SCRIPT), tools: TOOLS });
    const answer = await askAgent({
      question: "how does auth work?",
      result,
      chatClient: streamingChat(SCRIPT),
      tools: TOOLS,
      onEvent: () => {
        throw new Error("UI bug");
      },
    });
    expect(answer).toEqual(plain);
  });

  it("takes streamed text back (reset) when that reply turns out not to parse", async () => {
    const events: AgentStreamEvent[] = [];
    await askAgent({
      question: "how does auth work?",
      result,
      chatClient: streamingChat([
        toolAction("search_code", { query: "auth service" }),
        '{"action":"answer","answer":"half a thought', // cut off: unparseable, retried
        answerAction("Auth uses hashing.", { chunkIds: ["src/auth.ts#3-18"] }),
      ]),
      tools: TOOLS,
      onEvent: (e) => events.push(e),
    });
    const kinds = events.map((e) => e.type);
    const reset = kinds.indexOf("reset");
    expect(reset).toBeGreaterThan(-1);
    const after = events.slice(reset + 1).flatMap((e) => (e.type === "delta" ? [e.text] : [])).join("");
    expect(after).toBe("Auth uses hashing.");
  });

  it("does not stream when nobody listens — the request carries no onTextDelta", async () => {
    const chat = scriptedChat(SCRIPT);
    await askAgent({ question: "q", result, chatClient: chat, tools: TOOLS });
    expect(chat.requests.every((request) => request.onTextDelta === undefined)).toBe(true);
  });
});

describe("stepSummary", () => {
  it("names the tool, its main argument and the outcome — never the retrieved text", () => {
    expect(stepSummary("get_callers", { fileId: "src/auth.ts" }, { text: "long text", fileIds: ["a", "b"] })).toBe('get_callers "src/auth.ts" → 2 files');
    expect(stepSummary("search_code", { query: "x" }, { text: "", empty: true })).toBe('search_code "x" → nothing found');
    expect(stepSummary("what_changed", {}, { text: "", error: "boom" })).toBe("what_changed → failed");
  });
});
