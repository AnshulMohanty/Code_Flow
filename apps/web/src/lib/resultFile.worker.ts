import { parseResultText } from "./resultFile";

// Parse (and slim) a result.json off the main thread. The page receives only the slimmed object.
const scope = self as unknown as { onmessage: ((event: MessageEvent<File>) => void) | null; postMessage(message: unknown): void };

scope.onmessage = async (event) => {
  try {
    const result = parseResultText(await event.data.text());
    scope.postMessage({ ok: true, result });
  } catch (error) {
    scope.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
};
