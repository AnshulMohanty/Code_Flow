import type { AnalysisResult } from "@codeflow/shared-types";
import { useEffect, useMemo, useState } from "react";
import { prefersReducedMotion, useReveal } from "../lib/motion";
import { buildFileIndex, sampleReferences, verifyReference, type RefVerdict } from "./verifyRefs";

/**
 * "NO CITATION, NO ANSWER" — the rule, and a way to watch the same check work.
 *
 * Left: how an answer is grounded (README → "The one claim worth checking"). Right: a reference
 * checker running in this browser on the analysis this page shows — the check `codeflow-local verify`
 * runs on any text. The sample references are picked from that analysis (two real, one past the end
 * of a real file, one file that does not exist), and the reader can type their own. No AI answer is
 * shown or implied: this page's analysis was made offline and has none.
 */

export interface SectionProofProps {
  result: AnalysisResult | null;
}

const MARK: Record<RefVerdict["status"], string> = { ok: "✓", wrong: "✕", unknown: "◐" };
const WORD: Record<RefVerdict["status"], string> = { ok: "real", wrong: "wrong", unknown: "can’t tell" };

export function SectionProof({ result }: SectionProofProps) {
  const index = useMemo(() => (result ? buildFileIndex(result) : null), [result]);
  const samples = useMemo(() => {
    if (!index) return [];
    const picked = sampleReferences(index);
    return [...picked.real, ...(picked.pastEnd ? [picked.pastEnd] : []), picked.missing]
      .map((ref) => verifyReference(ref, index))
      .filter((verdict): verdict is RefVerdict => verdict !== null);
  }, [index]);
  const reveal = useReveal<HTMLDivElement>({ threshold: 0.3 });
  const [checked, setChecked] = useState(0);
  const [typed, setTyped] = useState("");
  const typedVerdict = useMemo(() => (index && typed.trim() ? verifyReference(typed, index) : null), [index, typed]);
  const examples = useMemo(() => {
    if (!index) return [];
    return [...index.files.entries()]
      .filter((entry): entry is [string, number] => typeof entry[1] === "number" && entry[1] > 30)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([path, lines]) => `${path}:${Math.round(lines / 2)}`);
  }, [index]);

  // The rows are checked one after another once the card is on screen — a stamp, not a fade.
  useEffect(() => {
    if (!reveal.revealed || samples.length === 0) return;
    if (prefersReducedMotion()) {
      setChecked(samples.length);
      return;
    }
    let step = 0;
    const timer = window.setInterval(() => {
      step += 1;
      setChecked(step);
      if (step >= samples.length) window.clearInterval(timer);
    }, 420);
    return () => window.clearInterval(timer);
  }, [reveal.revealed, samples.length]);

  return (
    <section className="lp-proof" id="proof" aria-labelledby="lp-proof-title">
      <div className="lp-shell lp-proof-grid">
        <div className="lp-proof-copy">
          <p className="lp-kicker">The rule</p>
          <h2 className="lp-h2" id="lp-proof-title">
            No citation,
            <br />
            no answer<span className="lp-stop">.</span>
          </h2>
          <ol className="lp-proof-steps">
            <li>
              <span className="lp-proof-step-num">1</span>
              The model is shown pieces of code it searched for, each with an id.
            </li>
            <li>
              <span className="lp-proof-step-num">2</span>
              It may cite only those ids — nothing else it writes counts as a source.
            </li>
            <li>
              <span className="lp-proof-step-num">3</span>
              CodeFlow turns each id into the file and lines it came from. A line number the model makes up has nowhere to
              go; an answer left with no source is refused.
            </li>
          </ol>
        </div>

        <div className="lp-check" ref={reveal.ref}>
          <p className="lp-check-title">
            Check a code reference <span className="lp-muted">— in your browser, against the map above</span>
          </p>
          <p className="lp-check-sub">Four places a pull-request description might name:</p>
          <ul className="lp-check-list">
            {samples.length === 0 ? <li className="lp-check-row">Loading the map…</li> : null}
            {samples.map((verdict, row) => (
              <li className="lp-check-row" key={`${row}:${verdict.ref}`} data-status={row < checked ? verdict.status : "pending"}>
                <code className="lp-check-ref">{verdict.ref}</code>
                <span className="lp-check-mark" aria-hidden="true">
                  {row < checked ? MARK[verdict.status] : "·"}
                </span>
                <span className="lp-check-detail">
                  {row < checked ? (
                    <>
                      <strong>{WORD[verdict.status]}</strong> {verdict.detail}
                    </>
                  ) : (
                    "checking…"
                  )}
                </span>
              </li>
            ))}
          </ul>

          <label className="lp-check-try">
            <span>Try one</span>
            <input
              type="text"
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              placeholder={examples[0] ?? "path/to/file.ts:42"}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              aria-describedby="lp-check-result"
            />
          </label>
          <p className="lp-check-result" id="lp-check-result" data-status={typedVerdict?.status ?? "idle"} aria-live="polite">
            {typedVerdict ? (
              <>
                <span aria-hidden="true">{MARK[typedVerdict.status]}</span> <strong>{WORD[typedVerdict.status]}</strong>{" "}
                {typedVerdict.detail}
              </>
            ) : typed.trim() ? (
              "Write it as path/to/file.ext or path/to/file.ext:line."
            ) : (
              <>
                {examples.map((example) => (
                  <button key={example} type="button" className="lp-check-example" onClick={() => setTyped(example)}>
                    {example}
                  </button>
                ))}
              </>
            )}
          </p>
          <p className="lp-source">
            The same check as <code>codeflow-local verify</code>, which marks every reference in any text. It proves a reference
            points at something real — not that the sentence around it is right.
          </p>
        </div>
      </div>
    </section>
  );
}
