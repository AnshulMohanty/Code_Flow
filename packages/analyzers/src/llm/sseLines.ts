/**
 * Server-sent-event `data:` payloads from a byte stream that can be split ANYWHERE — mid-line,
 * mid-UTF-8 character, between the `\r` and the `\n`. Used by the OpenAI streaming completion.
 *
 * Only `data:` lines matter for a chat-completion stream (`data: {...}` per chunk, `data: [DONE]` at
 * the end); comments (`:`), `event:`/`id:`/`retry:` fields and blank lines are skipped. A frame's
 * data lines are joined with `\n` per the SSE spec, though OpenAI sends one line per frame.
 */
export function createSseDataDecoder(onData: (data: string) => void): { push(bytes: Uint8Array | string): void; end(): void } {
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];

  const flushFrame = () => {
    if (dataLines.length > 0) {
      const data = dataLines.join("\n");
      dataLines = [];
      onData(data);
    }
  };

  const consumeLines = (final: boolean) => {
    let newline = buffer.search(/\r\n|\r|\n/);
    while (newline >= 0) {
      // A lone `\r` at the very end might be the first half of `\r\n`; wait for the next bytes.
      if (!final && buffer[newline] === "\r" && newline === buffer.length - 1) break;
      const line = buffer.slice(0, newline);
      const width = buffer.startsWith("\r\n", newline) ? 2 : 1;
      buffer = buffer.slice(newline + width);
      if (line === "") flushFrame();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
      newline = buffer.search(/\r\n|\r|\n/);
    }
  };

  return {
    push(bytes) {
      buffer += typeof bytes === "string" ? bytes : decoder.decode(bytes, { stream: true });
      consumeLines(false);
    },
    end() {
      buffer += decoder.decode();
      consumeLines(true);
      if (buffer.startsWith("data:")) dataLines.push(buffer.slice(5).replace(/^ /, ""));
      buffer = "";
      flushFrame();
    },
  };
}
