import type { ReactNode } from "react";
import { useCountUp, useReveal } from "../lib/motion";
import { count } from "../lib/siteModel";
import { AGENT_BENCHMARK, KUBERNETES_SPEED, LANGUAGE_SCORES, LOAD_TEST, TEST_SELECTION, WEBSITE } from "./measured";

/**
 * "MEASURED, NOT MARKETED" — results, each with the measurement behind it and where it is written
 * down. Numbers count up and bars fill when the grid scrolls in (instantly under reduced motion);
 * every figure is read from ./measured.ts, which copies them from README.md and docs/perf/README.md.
 */

const k8s = LANGUAGE_SCORES.find((language) => language.id === "go")!.repos[0];

export function SectionMeasured() {
  const grid = useReveal<HTMLDivElement>({ threshold: 0.12 });
  const on = grid.revealed;
  const totalFailing = TEST_SELECTION.suites.reduce((sum, suite) => sum + suite.failing, 0);
  const totalMissed = TEST_SELECTION.suites.reduce((sum, suite) => sum + suite.missed, 0);
  const slowestRun = Math.max(...KUBERNETES_SPEED.runs.map((run) => run.seconds));
  const fastestWorkers = Math.max(...LOAD_TEST.workers.map((row) => row.jobsPerMinute));

  return (
    <section className="lp-measured" id="numbers" aria-labelledby="lp-measured-title">
      <div className="lp-shell">
        <p className="lp-kicker">Numbers</p>
        <h2 className="lp-h2" id="lp-measured-title">
          Measured, not marketed<span className="lp-stop">.</span>
        </h2>

        <div className="lp-bento" ref={grid.ref} data-revealed={on}>
          <Card
            wide
            source="README.md · Go accuracy table, measured 2026-11-16"
            side={
              <>
                <p className="lp-card-say">
                  imports in Kubernetes — 40 Go modules, <code>replace</code> directives and a staging tree — each compared with
                  where the Go toolchain itself (<code>go list</code>) says it goes.
                </p>
                <div className="lp-card-pair">
                  <p>
                    <strong>0</strong>wrong
                  </p>
                  <p>
                    <strong>0</strong>missed
                  </p>
                </div>
              </>
            }
          >
            <Big value={k8s.imports} active={on} />
          </Card>

          <Card source={TEST_SELECTION.source}>
            <p className="lp-card-big">
              <Count value={totalMissed} active={on} /> <span className="lp-card-of">of {count(totalFailing)}</span>
            </p>
            <p className="lp-card-say">test failures missed when CodeFlow chooses which tests a change needs.</p>
            <Bars
              active={on}
              rows={TEST_SELECTION.suites.map((suite) => ({
                label: `${suite.suite.replace("packages/", "")}: skipped`,
                value: suite.skipped,
                max: 100,
                text: `${suite.skipped}%`,
              }))}
            />
          </Card>

          <Card source={AGENT_BENCHMARK.source}>
            <p className="lp-card-big">
              {AGENT_BENCHMARK.costDrop}
              <span className="lp-card-unit">% less</span>
            </p>
            <p className="lp-card-say">
              spent by an AI coding agent answering “what breaks if this changes?” with CodeFlow — in 3 turns instead of 6, equally
              accurate.
            </p>
            <Bars
              active={on}
              rows={AGENT_BENCHMARK.rows.flatMap((row) => {
                const name = row.repo.split(" ")[0];
                return [
                  { label: `${name}, alone`, value: row.aloneCost, max: 0.4, text: `$${row.aloneCost.toFixed(3)}`, muted: true },
                  { label: `${name}, with CodeFlow`, value: row.withCost, max: 0.4, text: `$${row.withCost.toFixed(3)}` },
                ];
              })}
            />
          </Card>

          <Card source={KUBERNETES_SPEED.source}>
            <p className="lp-card-big">
              <Count value={20.7} decimals={1} active={on} />
              <span className="lp-card-unit">s</span>
            </p>
            <p className="lp-card-say">to map all of Kubernetes on a laptop, offline. A re-run parses only what changed.</p>
            <Bars
              active={on}
              rows={KUBERNETES_SPEED.runs.map((run) => ({ label: run.label, value: run.seconds, max: slowestRun, text: `${run.seconds} s` }))}
            />
          </Card>

          <Card source={LOAD_TEST.source}>
            <p className="lp-card-big">
              <Count value={LOAD_TEST.errors} active={on} />
              <span className="lp-card-unit"> errors</span>
            </p>
            <p className="lp-card-say">
              in {count(LOAD_TEST.requests)} requests while {LOAD_TEST.repositories} repositories were analysed at once. More workers,
              more throughput:
            </p>
            <Bars
              active={on}
              rows={LOAD_TEST.workers.map((row) => ({
                label: `${row.workers} worker${row.workers === 1 ? "" : "s"}`,
                value: row.jobsPerMinute,
                max: fastestWorkers,
                text: `${row.jobsPerMinute} jobs/min`,
              }))}
            />
          </Card>

          <Card
            wide
            source={WEBSITE.source}
            side={
              <Bars
                active={on}
                rows={[
                  { label: "drawing every row", value: WEBSITE.elementsAll, max: WEBSITE.elementsAll, text: count(WEBSITE.elementsAll), muted: true },
                  { label: "drawing what is on screen", value: WEBSITE.elementsVirtualized, max: WEBSITE.elementsAll, text: count(WEBSITE.elementsVirtualized) },
                ]}
              />
            }
          >
            <p className="lp-card-big">
              <Count value={WEBSITE.elementsVirtualized} active={on} />
            </p>
            <p className="lp-card-say">
              page elements to show all {count(WEBSITE.modules)} Kubernetes modules in this site&rsquo;s workbench, instead of{" "}
              {count(WEBSITE.elementsAll)} — the browser draws only the rows on screen.
            </p>
          </Card>

          <Card source={WEBSITE.source}>
            <p className="lp-card-big">{WEBSITE.clsAfter}</p>
            <p className="lp-card-say">
              layout shift while this site&rsquo;s first screen loads on a slowed-down phone, down from {WEBSITE.clsBefore}. Nothing jumps.
            </p>
            <Bars
              active={on}
              rows={[
                { label: "before", value: WEBSITE.clsBefore, max: WEBSITE.clsBefore, text: String(WEBSITE.clsBefore), muted: true },
                { label: "after", value: WEBSITE.clsAfter, max: WEBSITE.clsBefore, text: String(WEBSITE.clsAfter) },
              ]}
            />
          </Card>
        </div>
      </div>
    </section>
  );
}

function Card({ children, source, wide, side }: { children: ReactNode; source: string; wide?: boolean; side?: ReactNode }) {
  if (side) {
    return (
      <article className="lp-card" data-wide={wide ? "true" : undefined}>
        <div className="lp-card-side">{children}</div>
        <div className="lp-card-side">
          {side}
          <p className="lp-source">{source}</p>
        </div>
      </article>
    );
  }
  return (
    <article className="lp-card" data-wide={wide ? "true" : undefined}>
      {children}
      <p className="lp-source">{source}</p>
    </article>
  );
}

function Count({ value, active, decimals = 0 }: { value: number; active: boolean; decimals?: number }) {
  const shown = useCountUp(value, { active, durationMs: 1400 });
  const n = shown ?? value;
  return <>{decimals ? n.toFixed(decimals) : count(Math.round(n))}</>;
}

function Big({ value, active }: { value: number; active: boolean }) {
  return (
    <p className="lp-card-huge">
      <Count value={value} active={active} />
    </p>
  );
}

function Bars({
  rows,
  active,
}: {
  rows: Array<{ label: string; value: number; max: number; text: string; muted?: boolean }>;
  active: boolean;
}) {
  return (
    <ul className="lp-bars">
      {rows.map((row, index) => (
        <li key={row.label} data-muted={row.muted ? "true" : undefined}>
          <span className="lp-bar-label">{row.label}</span>
          <span className="lp-bar-track" aria-hidden="true">
            <span
              className="lp-bar-fill"
              style={{ width: active ? `${Math.max(1.5, (row.value / row.max) * 100)}%` : "0%", transitionDelay: `${index * 90}ms` }}
            />
          </span>
          <span className="lp-bar-value">{row.text}</span>
        </li>
      ))}
    </ul>
  );
}
