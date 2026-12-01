import type { AnalysisResult } from "@codeflow/shared-types";

/**
 * THE REFERENCE CHECK, IN THE BROWSER — what `codeflow-local verify` does, on the analysis this page
 * is showing. A reference is a path with an optional line or line range (`apps/api/src/app.ts:61`,
 * `src/x.ts:10-20`). It is:
 *
 *   ok       the file is in the repository and the line(s) are inside it
 *   wrong    there is no such file, or the line is past the end of the file
 *   unknown  the file exists but this analysis holds no physical line count for it (only parsed
 *            source files have one), so the line cannot be checked either way
 *
 * Line counts are PHYSICAL lines (`inventory.lines`), the same count the CLI uses. It proves a
 * reference points at something real — not that the sentence around it describes that code.
 */

export type RefStatus = "ok" | "wrong" | "unknown";

export interface RefVerdict {
  /** The reference as written. */
  ref: string;
  path: string;
  line: number | null;
  endLine: number | null;
  status: RefStatus;
  /** One plain sentence: what was checked and what was found. */
  detail: string;
}

export interface FileIndex {
  /** Repo-relative path → physical line count, or null when the analysis has none for it. */
  files: Map<string, number | null>;
}

export function buildFileIndex(result: AnalysisResult): FileIndex {
  const lines = (result.inventory as { lines?: Record<string, number> } | undefined)?.lines ?? {};
  const files = new Map<string, number | null>();
  for (const node of result.graph?.nodes ?? result.files ?? []) {
    files.set(node.path, typeof lines[node.path] === "number" ? lines[node.path] : null);
  }
  return { files };
}

const REF = /^\s*`?\.?\/?([A-Za-z0-9_@.\-/]+?)(?::(\d+)(?:\s*[-–]\s*(\d+))?)?`?\s*$/;

export function verifyReference(raw: string, index: FileIndex): RefVerdict | null {
  const match = raw.match(REF);
  if (!match) return null;
  const path = match[1].replace(/^\.\//, "");
  const line = match[2] ? Number(match[2]) : null;
  const endLine = match[3] ? Number(match[3]) : null;
  const base = { ref: raw.trim(), path, line, endLine };

  if (!index.files.has(path)) {
    return { ...base, status: "wrong", detail: `No file "${path}" in this repository.` };
  }
  const length = index.files.get(path) ?? null;
  if (line === null) {
    return { ...base, status: "ok", detail: length === null ? "The file exists." : `The file exists (${length.toLocaleString("en-US")} lines).` };
  }
  if (length === null) {
    return { ...base, status: "unknown", detail: "The file exists, but this analysis has no line count for it, so the line cannot be checked." };
  }
  const last = endLine ?? line;
  if (line < 1 || last < line) {
    return { ...base, status: "wrong", detail: "That is not a valid line range." };
  }
  if (last > length) {
    return { ...base, status: "wrong", detail: `Line ${last.toLocaleString("en-US")} is outside the file (${length.toLocaleString("en-US")} lines).` };
  }
  return {
    ...base,
    status: "ok",
    detail: endLine !== null ? `Lines ${line}–${endLine} of ${length.toLocaleString("en-US")}.` : `Line ${line} of ${length.toLocaleString("en-US")}.`,
  };
}

/**
 * References for the sample passage, picked from THIS analysis so the page works for any result:
 * two real lines in real files, one line past the end of a real file, and one file that does not
 * exist. The prose around them is a sample; only the references are being checked.
 */
export function sampleReferences(index: FileIndex): { real: string[]; pastEnd: string | null; missing: string } {
  const counted = [...index.files.entries()]
    .filter((entry): entry is [string, number] => typeof entry[1] === "number" && entry[1] >= 20)
    .sort((a, b) => a[0].localeCompare(b[0]));
  const pick = (needle: RegExp) => counted.find(([path]) => needle.test(path)) ?? null;
  const first = pick(/(^|\/)app\.(ts|js|py|go)$/) ?? counted[0] ?? null;
  const second = pick(/(^|\/)(index|__init__|main)\.(ts|js|py|go)$/) ?? counted[1] ?? null;
  const real = [first, second]
    .filter((entry): entry is [string, number] => entry !== null)
    .map(([path, length]) => `${path}:${Math.max(1, Math.min(length, Math.round(length / 3)))}`);
  const longest = counted.length ? counted.reduce((a, b) => (b[1] > a[1] ? b : a)) : null;
  const pastEnd = longest ? `${longest[0]}:${longest[1] < 9_999 ? 9_999 : longest[1] + 1_000}` : null;
  const missingBase = first ? first[0].replace(/[^/]+$/, "") : "src/";
  return { real, pastEnd, missing: `${missingBase}loader.ts:12` };
}
