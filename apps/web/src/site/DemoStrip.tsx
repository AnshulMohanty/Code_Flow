import { DEMO_REPOS, demoFullName, type DemoRepo } from "../lib/demoRepos";
import type { AnalyzeHandler } from "../lib/runLink";

/**
 * THE CURATED DEMO STRIP — four repositories that are already in the analysis cache.
 *
 * WHY IT IS HERE. A first-time visitor arrives at a static page and a backend that may be asleep for
 * another thirty seconds. "Paste a URL and wait" is where people leave. These four have been
 * pre-warmed (scripts/prewarm-demos.mjs), so clicking one is a cache hit rather than a clone, a
 * parse and two provider stages.
 *
 * THEY STAY CLICKABLE WHILE THE BACKEND IS WAKING, and that is the one way they differ from the
 * analyze field beside it. A click during the wake-up is held and sent the moment the server answers
 * (see App), so one click is enough. Each is PINNED to a commit the server has already analysed
 * (lib/runLink), so a push to the demo repository does not turn the click into a fresh, paid run.
 *
 * THE COPY UNDER EACH ONE IS A FACT ABOUT THE REPOSITORY, not a sales line. These are real projects
 * a reader may know, and telling them "one file, heavily commented" says something checkable;
 * telling them "blazing fast insights" does not.
 */

export interface DemoStripProps {
  onAnalyze: AnalyzeHandler;
  /** Which one is currently on screen, if any — so the strip shows the selection. */
  activeFullName?: string | null;
  /** Rendered above the buttons. The caller decides the framing. */
  caption?: string;
}

export function DemoStrip({ onAnalyze, activeFullName, caption }: DemoStripProps) {
  return (
    <div className="demo-strip">
      <p className="demo-strip-caption">{caption ?? "demos:"}</p>
      <div className="demo-strip-items">
        {DEMO_REPOS.map((demo) => (
          <DemoButton
            key={demoFullName(demo)}
            demo={demo}
            active={activeFullName === demoFullName(demo)}
            onSelect={() => onAnalyze({ owner: demo.owner, repo: demo.repo }, { pin: true })}
          />
        ))}
      </div>
    </div>
  );
}

function DemoButton({ demo, active, onSelect }: { demo: DemoRepo; active: boolean; onSelect(): void }) {
  return (
    <button
      type="button"
      className="demo-item"
      onClick={onSelect}
      aria-current={active}
      data-language={demo.language}
      title={`${demo.note} (${demo.language})`}
    >
      <span className="demo-item-label">{demo.label}</span>
      {/* The fact about the repository, for a screen reader; sighted readers get it on hover. */}
      <span className="demo-item-note sr-only">
        {" "}
        — {demo.note} {demo.language}.
      </span>
    </button>
  );
}
