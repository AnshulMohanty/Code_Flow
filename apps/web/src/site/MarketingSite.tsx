import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { copyWithToast } from "../components/Toast";
import type { AiAvailability, AiChoice } from "../lib/aiMode";
import type { DemoSnapshot } from "../lib/demoSnapshot";
import { buildGraphModel } from "../lib/graphModel";
import { buildHeroGraph } from "../lib/heroGraph";
import { useReveal } from "../lib/motion";
import type { AnalyzeHandler } from "../lib/runLink";
import { count } from "../lib/siteModel";
import type { AnalysisState, AskState } from "../lib/useAnalysis";
import type { MetaState } from "../lib/useMeta";
import type { WakeState } from "../lib/useWake";
import { HeroGraph, type HeroHover } from "./HeroGraph";
import { SectionLanguages } from "./SectionLanguages";
import { SectionMeasured } from "./SectionMeasured";
import { SectionPasses } from "./SectionPasses";
import { SectionProof } from "./SectionProof";
import { SiteNav } from "./SiteNav";
import "./landing.css";

/**
 * THE LANDING PAGE (rebuilt 2026-12-02 to the owner's brief): it shows what CodeFlow does and sends
 * people into the workbench — the one call to action. Analysing a repository, the mode switch and the
 * demos live in the workbench.
 *
 *   hero       the headline, one sentence, "Open the workbench", and a real dependency map in its own
 *              frame (hover or tap a file for what depends on it)
 *   languages  each language CodeFlow parses, scored against its own compiler (README numbers)
 *   how        the six passes, played on scroll over every file of the same analysis
 *   proof      "no citation, no answer", with a reference checker running on that analysis
 *   numbers    measured results, each with its source
 *   end        the workbench again, the offline CLI and the source
 *
 * EVERY PICTURE IS ONE REAL ANALYSIS: the visitor's last run if there is one, otherwise the bundled
 * pre-computed snapshot (lib/demoSnapshot.ts), labelled as such once, by the map. With neither, there
 * is no picture — never a decorative stand-in.
 */

export interface MarketingSiteProps {
  meta: MetaState;
  /** Whether the backend has answered yet. Drives the status dot. */
  wake: WakeState;
  /** The bundled pre-computed analysis, or null when this build has none (or it is still loading). */
  demo: DemoSnapshot | null;
  analysis: AnalysisState;
  ask: AskState;
  onAnalyze: AnalyzeHandler;
  onAsk(question: string): void;
  onOpenWorkbench(): void;
  /** Kept for the App's call signature; the landing page no longer offers the mode switch. */
  mode?: { choice: AiChoice; availability: AiAvailability; onChange(choice: AiChoice): void } | null;
  modeBadge?: { label: string; title: string; ai: boolean } | null;
}

/** The fully offline CLI. Same deterministic pipeline, no server and no key. */
export const OFFLINE_CLI_COMMAND = "npx codeflow-local analyze .";

export const REPOSITORY_URL = "https://github.com/AnshulMohanty/Code_Flow";

const SECTIONS = ["how", "proof", "numbers"] as const;

export function MarketingSite({ wake, demo, analysis, onOpenWorkbench }: MarketingSiteProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [activeSection, setActiveSection] = useState<string | null>(null);
  const [hover, setHover] = useState<HeroHover | null>(null);
  const heroIn = useReveal<HTMLHeadingElement>({ threshold: 0 });
  // THE FIRST PAINT CARRIES THE NAV AND THE HERO ONLY. Everything below the fold mounts in a
  // transition right after (an effect runs after the browser has painted), so a slow phone does not
  // render four sections it cannot see before showing the one it can. Below-the-fold content
  // arriving later cannot shift what is on screen. (Tests see it at once: render() flushes effects.)
  const [belowFold, setBelowFold] = useState(false);
  useEffect(() => {
    startTransition(() => setBelowFold(true));
  }, []);

  // A live run (the visitor's last one) wins over the snapshot; never both at once.
  const live = analysis.result;
  const result = live ?? demo?.result ?? null;
  const isSnapshot = !live && demo !== null;
  const graph = useMemo(() => (result ? buildGraphModel(result) : null), [result]);
  const heroLayout = useMemo(() => (graph && graph.linkCount > 0 ? buildHeroGraph(graph) : null), [graph]);

  const repoName = isSnapshot && demo ? demo.provenance.repoFullName : result ? repoFullName(result) : null;
  const sha = isSnapshot && demo ? demo.provenance.commitSha.slice(0, 7) : result?.commitSha && result.commitSha !== "local" ? result.commitSha.slice(0, 7) : null;
  const label = repoName ? `${repoName}${sha ? ` @ ${sha}` : ""}` : null;
  // The full commit, so any claim on the page can be checked against the exact source it came from.
  const fullSha = isSnapshot && demo ? demo.provenance.commitSha : (result?.commitSha ?? null);
  const commitUrl =
    repoName && repoName.includes("/") && fullSha && /^[0-9a-f]{7,40}$/.test(fullSha)
      ? `https://github.com/${repoName}/tree/${fullSha}`
      : null;

  const activeRef = useRef<string | null>(null);
  activeRef.current = activeSection;

  const navigate = useCallback((section: string) => {
    const target = section === "top" ? rootRef.current : document.getElementById(section);
    target?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) setActiveSection(entry.target.id);
          else if (entry.target.id === activeRef.current) setActiveSection(null);
        }
      },
      { rootMargin: "-45% 0px -45% 0px" },
    );
    for (const id of SECTIONS) {
      const element = document.getElementById(id);
      if (element) observer.observe(element);
    }
    return () => observer.disconnect();
  }, [belowFold]);

  return (
    <div ref={rootRef} className="site lp">
      <SiteNav wake={wake} activeSection={activeSection} onNavigate={navigate} onOpenWorkbench={onOpenWorkbench} />

      {/* ── Hero ─────────────────────────────────────────────────────────── */}
      <header className="lp-hero" id="top">
        <div className="lp-shell lp-hero-grid">
          <div className="lp-hero-copy">
            <h1 className="lp-display" ref={heroIn.ref}>
              <span className="hero-line" data-reveal="clip" data-revealed={heroIn.revealed}>
                See what breaks
              </span>{" "}
              <span className="hero-line" data-reveal="clip" data-revealed={heroIn.revealed} style={{ transitionDelay: "120ms" }}>
                before you <span className="lp-accent">ship it.</span>
              </span>
            </h1>
            <p className="lp-hero-lede" data-reveal="up" data-revealed={heroIn.revealed} style={{ transitionDelay: "300ms" }}>
              CodeFlow reads every import in a repository, maps what depends on what, and shows how far a change will travel.
              When it answers a question, it cites the file and line — or says it can&rsquo;t.
            </p>
            <div className="lp-hero-actions" data-reveal="up" data-revealed={heroIn.revealed} style={{ transitionDelay: "420ms" }}>
              <button type="button" className="lp-btn lp-btn-primary lp-btn-big" data-magnetic="true" onClick={onOpenWorkbench}>
                Open the workbench <span aria-hidden="true">→</span>
              </button>
              <button type="button" className="lp-link" onClick={() => navigate("how")}>
                How it works <span aria-hidden="true">↓</span>
              </button>
            </div>
          </div>

          <figure className="lp-hero-map">
            <div className="lp-map-frame">
              <span className="lp-crop lp-crop-tl" aria-hidden="true" />
              <span className="lp-crop lp-crop-tr" aria-hidden="true" />
              <span className="lp-crop lp-crop-bl" aria-hidden="true" />
              <span className="lp-crop lp-crop-br" aria-hidden="true" />
              {heroLayout ? <HeroGraph layout={heroLayout} onHover={setHover} /> : <p className="lp-map-empty">Loading the map…</p>}
            </div>
            {/* The caption's space is kept before the map loads: the hero is vertically centred, so a
                caption appearing late would move the headline (measured: layout shift 0.017). */}
            {!heroLayout ? <div className="lp-map-caption" aria-hidden="true" /> : null}
            {heroLayout ? (
              <figcaption className="lp-map-caption">
                <p className="lp-map-readout" aria-live="polite">
                  {hover ? (
                    <>
                      <strong>{hover.label}</strong>{" "}
                      {hover.downstream > 0
                        ? `— ${count(hover.downstream)} file${hover.downstream === 1 ? "" : "s"} depend on it, up to ${hover.hops} hop${hover.hops === 1 ? "" : "s"} away.`
                        : "— nothing depends on it."}
                    </>
                  ) : (
                    "Hover or tap a file to see what depends on it."
                  )}
                </p>
                <p className="lp-map-provenance" data-hero-graph-label="true">
                  {repoName}
                  {sha ? (
                    <>
                      {" @ "}
                      {commitUrl ? (
                        <a href={commitUrl} target="_blank" rel="noreferrer" title="The exact commit this map was made from">
                          {sha}
                        </a>
                      ) : (
                        sha
                      )}
                    </>
                  ) : null}{" "}
                  ·{" "}
                  {isSnapshot && demo
                    ? `pre-computed demo (${demo.provenance.generatedAt.slice(0, 10)}, offline), not a live run`
                    : "your last run"}{" "}
                  · {count(heroLayout.drawn)} of {count(heroLayout.total)} files drawn
                </p>
              </figcaption>
            ) : null}
          </figure>
        </div>
      </header>

      {belowFold ? (
        <>
      <SectionLanguages />

      <SectionPasses result={result} label={label} />

      <SectionProof result={result} />

      <SectionMeasured />

      {/* ── End ──────────────────────────────────────────────────────────── */}
      <section className="lp-end" aria-labelledby="lp-end-title">
        <div className="lp-shell">
          <h2 className="lp-end-title" id="lp-end-title">
            Open the workbench<span className="lp-stop">.</span>
          </h2>
          <p className="lp-end-lede">
            Pick a demo or paste a public repository. The map is free; the AI guide and questions are optional.
          </p>
          <button type="button" className="lp-btn lp-btn-light lp-btn-big" data-magnetic="true" onClick={onOpenWorkbench}>
            Open the workbench <span aria-hidden="true">→</span>
          </button>

          <div className="lp-end-cli">
            <span>Or on your own machine, offline, with no key:</span>
            <code>{OFFLINE_CLI_COMMAND}</code>
            <button
              type="button"
              className="lp-copy"
              onClick={() => void copyWithToast(OFFLINE_CLI_COMMAND, "⌗ copied — the same map, on your machine")}
            >
              copy
            </button>
          </div>

          <footer className="lp-footer">
            <span>
              <span aria-hidden="true">⌗</span> CodeFlow
            </span>
            <a href={REPOSITORY_URL} target="_blank" rel="noreferrer">
              Source on GitHub ↗
            </a>
            <span>MIT licence</span>
          </footer>
        </div>
      </section>
        </>
      ) : null}
    </div>
  );
}

function repoFullName(result: { repository: { owner?: string; name: string } }): string {
  return result.repository.owner ? `${result.repository.owner}/${result.repository.name}` : result.repository.name;
}
