/**
 * READING THE AGENT'S ANSWER WHILE IT IS STILL BEING WRITTEN (2026-12-01).
 *
 * Every agent turn is ONE JSON object — `{"action":"tool",…}` or `{"action":"answer","answer":
 * "<prose>","citedChunkIds":[…],…}` — streamed token by token. This scanner reads that object
 * incrementally, from deltas split anywhere (mid-key, mid-escape, mid-`\uXXXX`), and reports three
 * things as soon as they are certain:
 *
 *   - the `action` value, once its string closes;
 *   - the decoded prose of `answer`, piece by piece;
 *   - each `citedChunkIds` entry, once its string closes.
 *
 * Everything else is skipped without being decoded. It is deliberately NOT a JSON parser: the
 * finished text is still parsed by `parseAgentAction`, which stays the authority — this only lets a
 * visitor watch the answer arrive. A malformed stream simply stops reporting.
 */

export interface AnswerScannerCallbacks {
  onAction(action: string): void;
  onAnswerText(text: string): void;
  onCitedChunkId(id: string): void;
}

type State =
  | "seek"
  | "expectKey"
  | "key"
  | "expectColon"
  | "expectValue"
  | "string"
  | "idArray"
  | "idArraySkip"
  | "skipNested"
  | "skipLiteral"
  | "done";

type StringMode = "action" | "answer" | "id" | "skip";

const SIMPLE_ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", '"': '"', "\\": "\\", "/": "/" };

export function createAnswerScanner(callbacks: AnswerScannerCallbacks): { push(delta: string): void } {
  let state: State = "seek";
  let key = "";
  let keyEscape = false;
  let mode: StringMode = "skip";
  let inArray = false;
  let value = "";
  let escape = false;
  let unicode: string | null = null; // hex digits collected after `\u`
  let heldSurrogate = ""; // a high surrogate waiting for its pair, so a delta never ends mid-character
  let nestedDepth = 0;
  let nestedInString = false;
  let nestedEscape = false;

  const appendDecoded = (unit: string, out: { text: string }) => {
    const code = unit.charCodeAt(0);
    if (mode !== "answer") {
      value += unit;
      return;
    }
    // Only a LONE high surrogate (from a `\uD83D` escape) waits for its pair; a literal emoji
    // arrives as one two-unit character and goes straight out.
    if (unit.length === 1 && code >= 0xd800 && code <= 0xdbff) {
      heldSurrogate = unit;
      return;
    }
    out.text += heldSurrogate + unit;
    heldSurrogate = "";
  };

  const endString = (out: { text: string }) => {
    if (mode === "answer") {
      out.text += heldSurrogate;
      heldSurrogate = "";
    } else if (mode === "action") {
      callbacks.onAction(value);
    } else if (mode === "id") {
      callbacks.onCitedChunkId(value);
    }
    value = "";
    state = inArray ? "idArray" : "expectKey";
  };

  return {
    push(delta: string) {
      const out = { text: "" };
      const flush = () => {
        if (out.text) {
          callbacks.onAnswerText(out.text);
          out.text = "";
        }
      };

      for (const char of delta) {
        switch (state) {
          case "seek":
            if (char === "{") state = "expectKey";
            break;

          case "expectKey":
            if (char === '"') {
              state = "key";
              key = "";
              keyEscape = false;
            } else if (char === "}") {
              state = "done";
            }
            break;

          case "key":
            if (keyEscape) {
              key += char;
              keyEscape = false;
            } else if (char === "\\") {
              keyEscape = true;
            } else if (char === '"') {
              state = "expectColon";
            } else {
              key += char;
            }
            break;

          case "expectColon":
            if (char === ":") state = "expectValue";
            break;

          case "expectValue":
            if (/\s/.test(char)) break;
            if (char === '"') {
              mode = key === "action" ? "action" : key === "answer" ? "answer" : "skip";
              inArray = false;
              value = "";
              escape = false;
              unicode = null;
              state = "string";
            } else if (char === "[" && key === "citedChunkIds") {
              state = "idArray";
            } else if (char === "[" || char === "{") {
              nestedDepth = 1;
              nestedInString = false;
              nestedEscape = false;
              state = "skipNested";
            } else {
              state = "skipLiteral";
            }
            break;

          case "string":
            if (unicode !== null) {
              unicode += char;
              if (unicode.length === 4) {
                const code = Number.parseInt(unicode, 16);
                unicode = null;
                if (!Number.isNaN(code)) appendDecoded(String.fromCharCode(code), out);
              }
            } else if (escape) {
              escape = false;
              if (char === "u") unicode = "";
              else appendDecoded(SIMPLE_ESCAPES[char] ?? char, out);
            } else if (char === "\\") {
              escape = true;
            } else if (char === '"') {
              endString(out);
            } else {
              appendDecoded(char, out);
            }
            break;

          case "idArray":
            if (char === '"') {
              mode = "id";
              inArray = true;
              value = "";
              escape = false;
              unicode = null;
              state = "string";
            } else if (char === "]") {
              inArray = false;
              state = "expectKey";
            } else if (!/[\s,]/.test(char)) {
              state = "idArraySkip";
            }
            break;

          case "idArraySkip":
            if (char === ",") state = "idArray";
            else if (char === "]") {
              inArray = false;
              state = "expectKey";
            }
            break;

          case "skipNested":
            if (nestedInString) {
              if (nestedEscape) nestedEscape = false;
              else if (char === "\\") nestedEscape = true;
              else if (char === '"') nestedInString = false;
            } else if (char === '"') {
              nestedInString = true;
            } else if (char === "[" || char === "{") {
              nestedDepth += 1;
            } else if (char === "]" || char === "}") {
              nestedDepth -= 1;
              if (nestedDepth === 0) state = "expectKey";
            }
            break;

          case "skipLiteral":
            if (char === ",") state = "expectKey";
            else if (char === "}") state = "done";
            break;

          case "done":
            break;
        }
      }
      flush();
    },
  };
}

/**
 * One turn's stream, GATED on the action: text and ids that arrive before `"action"` is known are
 * held, released if it turns out to be `"answer"`, and dropped (with nothing ever shown) if it is a
 * tool call. Returns whether anything was shown, so the caller can retract it if the turn is not
 * the final answer after all (an unparseable reply that will be retried).
 */
export function createTurnStreamer(sink: { onText(text: string): void; onCitedChunkId(id: string): void }) {
  let action: string | null = null;
  let held: Array<{ kind: "text" | "id"; value: string }> = [];
  let shown = false;

  const release = (kind: "text" | "id", value: string) => {
    shown = true;
    if (kind === "text") sink.onText(value);
    else sink.onCitedChunkId(value);
  };

  const scanner = createAnswerScanner({
    onAction(value) {
      if (action !== null) return;
      action = value;
      if (action === "answer") for (const item of held) release(item.kind, item.value);
      held = [];
    },
    onAnswerText(text) {
      if (action === null) held.push({ kind: "text", value: text });
      else if (action === "answer") release("text", text);
    },
    onCitedChunkId(id) {
      if (action === null) held.push({ kind: "id", value: id });
      else if (action === "answer") release("id", id);
    },
  });

  return {
    push: (delta: string) => scanner.push(delta),
    get shown() {
      return shown;
    },
  };
}
