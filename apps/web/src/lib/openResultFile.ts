import type { AnalysisResult } from "@codeflow/shared-types";
import { parseResultText } from "./resultFile";

/** Read a CLI result.json: in a worker where there is one, on this thread otherwise (tests). */
export function openResultFile(file: File): Promise<AnalysisResult> {
  if (typeof Worker === "undefined") return file.text().then(parseResultText);
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./resultFile.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (event: MessageEvent<{ ok: true; result: AnalysisResult } | { ok: false; error: string }>) => {
      worker.terminate();
      if (event.data.ok) resolve(event.data.result);
      else reject(new Error(event.data.error));
    };
    worker.onerror = (event) => {
      worker.terminate();
      reject(new Error(event.message || "Could not read that file."));
    };
    worker.postMessage(file);
  });
}
