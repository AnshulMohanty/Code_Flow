/**
 * Server-sent-event frames from a text stream that can be split ANYWHERE — mid-line, between the
 * `\r` and the `\n`, between two frames. `EventSource` does this for GET streams; a streamed answer
 * is a POST, so it is read with `fetch` and parsed here.
 *
 * A frame is its `event:` name (default "message") and its `data:` lines joined with `\n`. Comments
 * (`:`), `id:` and `retry:` are ignored. A frame is delivered at its terminating blank line, and one
 * still open when the stream ends is delivered by `end()`.
 */
export interface SseFrame {
  event: string;
  data: string;
}

export function createSseFrameParser(onFrame: (frame: SseFrame) => void): { push(text: string): void; end(): void } {
  let buffer = "";
  let event = "message";
  let data: string[] = [];
  let hasField = false;

  const dispatch = () => {
    if (hasField && data.length > 0) onFrame({ event, data: data.join("\n") });
    event = "message";
    data = [];
    hasField = false;
  };

  const line = (text: string) => {
    if (text === "") {
      dispatch();
      return;
    }
    if (text.startsWith(":")) return;
    const colon = text.indexOf(":");
    const field = colon === -1 ? text : text.slice(0, colon);
    const value = colon === -1 ? "" : text.slice(colon + 1).replace(/^ /, "");
    if (field === "event") {
      event = value || "message";
      hasField = true;
    } else if (field === "data") {
      data.push(value);
      hasField = true;
    }
  };

  const consume = (final: boolean) => {
    for (;;) {
      const index = buffer.search(/\r\n|\r|\n/);
      if (index < 0) break;
      // A lone `\r` at the very end may be half of `\r\n`; wait for the next piece.
      if (!final && buffer[index] === "\r" && index === buffer.length - 1) break;
      const width = buffer.startsWith("\r\n", index) ? 2 : 1;
      line(buffer.slice(0, index));
      buffer = buffer.slice(index + width);
    }
  };

  return {
    push(text) {
      buffer += text;
      consume(false);
    },
    end() {
      consume(true);
      if (buffer) line(buffer);
      buffer = "";
      dispatch();
    },
  };
}
