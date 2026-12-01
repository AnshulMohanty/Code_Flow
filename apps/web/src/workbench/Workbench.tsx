import type { AnalysisResult, PipelineStageId, ProgressEvent } from "@codeflow/shared-types";
import { useCallback, useEffect, useMemo, useState, useTransition } from "react";
import { CommandPalette, usePaletteHotkey, type PaletteItem } from "../components/CommandPalette";
import { copyWithToast } from "../components/Toast";
import { ModeBadge } from "../components/ModeSwitch";
import { isMapOnlyRun, mentionsEnvVar, visitorBanners, type AiAvailability, type AiChoice } from "../lib/aiMode";
import { buildGraphModel } from "../lib/graphModel";
import { buildSiteModel, count } from "../lib/siteModel";
import { duration } from "./format";
import { askDisabledReason } from "../lib/askState";
import { RepoField } from "../site/RepoField";
import { DemoStrip } from "../site/DemoStrip";
import type { AnalysisState, AskState } from "../lib/useAnalysis";
import type { MetaState } from "../lib/useMeta";
import { analyzeBlockedReason, type WakeState } from "../lib/useWake";
import { demoCaption, recentRepos, tabFromHash, writeTabToUrl, type AnalyzeHandler } from "../lib/runLink";
import { DEMO_REPOS, demoFullName } from "../lib/demoRepos";
import { hasDomainLanes, TabDomains } from "./TabDomains";
import { TabExplore } from "./TabExplore";
import { TabImpact } from "./TabImpact";
import { TabSystem } from "./TabSystem";
import "./shell.css";

/**
 * SURFACE B — THE WORKBENCH (dark).
 *
 * Three phases, and they are the run's real phases rather than a wizard:
 *   STEP 01  no analysis — point at a repo, with the deployment's REAL indexed list beside it.
 *   STEP 02  a run in progress — the stages as they report, the facts each one finds, the elapsed
 *            time, and a ghost of the map until the real one lands (or, while a sleeping server
 *            wakes, what the request is waiting for).
 *   TABS     ready — 01 SYSTEM · 02 EXPLORE · 03 IMPACT · 04 DOMAINS.
 *
 * The tabs appear only once there is a result, because a tab that opens onto nothing is worse than a
 * tab that is not there. The MAP PREVIEW counts: it arrives when the deterministic stages finish and
 * the tabs open on it while a strip says which AI parts are still being built.
 *
 * THE HEADER IS ONLY NAVIGATION (2026-12-02): wordmark, repository, tabs, the mode, "copy link",
 * ⌘K and the way back. Run details (commit, timings, model, cost) moved to "This run" on TAB 01.
 * The open tab is kept in the URL (`?tab=`), so a refresh or a shared link lands on it.
 */

export type WorkbenchTab = "system" | "explore" | "impact" | "domains";

const TABS: Array<{ id: WorkbenchTab; num: string; label: string }> = [
  { id: "system", num: "01", label: "System" },
  { id: "explore", num: "02", label: "Explore" },
  { id: "impact", num: "03", label: "Impact" },
  { id: "domains", num: "04", label: "Domains" },
];

/**
 * Which tabs this run can actually fill.
 *
 * DOMAINS IS CONDITIONAL. Its content is `result.ai.domains`, produced only by the bounded specialist
 * fan-out — which is 5N+1 provider calls where the single-shot stage is 1, so it is OFF by default
 * and off on every free deployment. A tab that exists only to explain that a feature was not enabled
 * is worse than no tab: it reads as something broken rather than something optional.
 *
 * The parser's structural roles used to live on that tab and now live on TAB 01, so hiding it costs
 * no measured data — which is the only reason hiding it is acceptable here. See TabDomains.tsx.
 */
function visibleTabs(result: AnalysisResult | null): typeof TABS {
  if (!result || hasDomainLanes(result)) return TABS;
  return TABS.filter((tab) => tab.id !== "domains");
}

export interface WorkbenchProps {
  meta: MetaState;
  /** Whether the backend has answered yet. Gates the analyze field — see `EntryStep`. */
  wake: WakeState;
  analysis: AnalysisState;
  ask: AskState;
  onAnalyze: AnalyzeHandler;
  /** Open a CLI result.json in this browser (never uploaded). */
  onOpenFile?(file: File): void;
  /** Send the last run's request again — offered when a run stalls (analysis.stalled). */
  onRetry?(): void;
  onAsk(question: string): void;
  onExit(): void;
  /** The Map only / Map + AI switch, or null when the server does not offer modes. */
  mode?: WorkbenchMode | null;
  modeBadge?: { label: string; title: string; ai: boolean } | null;
}

export type WorkbenchMode = { choice: AiChoice; availability: AiAvailability; onChange(choice: AiChoice): void };

export function Workbench({ meta, wake, analysis, ask, onAnalyze, onOpenFile, onRetry, onAsk, onExit, mode, modeBadge }: WorkbenchProps) {
  // The open tab survives a refresh: it is read from, and written to, the hash (`?tab=`).
  const [tab, setTabNow] = useState<WorkbenchTab>(() =>
    typeof window === "undefined" ? "system" : (tabFromHash(window.location.hash) ?? "system"),
  );
  // TAB SWITCHES ARE TRANSITIONS (2026-12-01). On Kubernetes (26,727 modules) at a phone's CPU speed,
  // rendering a tab took ~300 ms inside the click, so the tap felt dead (INP 296 ms, measured). The
  // button now answers at once (`pendingTab`) and the panel renders right after, dimmed meanwhile.
  const [pendingTab, setPendingTab] = useState<WorkbenchTab | null>(null);
  const [switching, startTabTransition] = useTransition();
  const setTab = useCallback((next: WorkbenchTab) => {
    setPendingTab(next);
    writeTabToUrl(next);
    startTabTransition(() => {
      setTabNow(next);
      setPendingTab(null);
    });
  }, []);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);

  usePaletteHotkey(() => setPaletteOpen(true));

  const result = analysis.result;
  const graph = useMemo(() => (result ? buildGraphModel(result) : null), [result]);
  const model = useMemo(() => (result ? buildSiteModel(result, meta.facts) : null), [result, meta.facts]);

  const tabs = useMemo(() => visibleTabs(result), [result]);

  // A tab that disappears under the user must not leave the panel blank. This cannot happen from the
  // tab bar (the tab is gone before there is a result to hide it for), but it can from a command
  // palette entry or a restored state, so the fallback is real rather than defensive decoration.
  const activeTab: WorkbenchTab = tabs.some((entry) => entry.id === tab) ? tab : "system";

  const jump = useCallback((next: WorkbenchTab, fileId?: string) => {
    setTab(next);
    if (fileId) setSelectedId(fileId);
  }, []);

  const paletteItems = useMemo<PaletteItem[]>(() => {
    const items: PaletteItem[] = tabs.map((entry) => ({
      id: `tab:${entry.id}`,
      label: `${entry.num} ${entry.label}`,
      kind: "tab",
      run: () => setTab(entry.id),
    }));
    items.push({ id: "go:site", label: "Back to the site", kind: "go", run: onExit });
    for (const node of result?.graph?.nodes ?? []) {
      items.push({
        id: `module:${node.id}`,
        label: node.id,
        kind: "module",
        // A module chosen from the palette lands on IMPACT: that is the view where naming one module
        // answers something, and dropping the user on a diagram with a dot highlighted would not.
        run: () => jump("impact", node.id),
      });
    }
    return items;
  }, [result, onExit, jump]);

  const busy = analysis.phase === "starting" || analysis.phase === "running";
  // While the map is a preview, the AI parts are on their way, not missing — no banner may say otherwise.
  const partial = Boolean(analysis.partial && busy);
  // AI IS AN OPT-IN (2026-12-02): after a map-only run on a server that has AI, offer it as a card
  // with one button, instead of a banner telling the visitor to go and find a switch.
  const offerAi = Boolean(
    result &&
      !partial &&
      !analysis.local &&
      analysis.phase === "ready" &&
      isMapOnlyRun(result) &&
      mode?.availability.enabled &&
      result.repository.provider === "github" &&
      result.repository.owner,
  );
  const banners = useMemo(
    () => (partial ? [] : visitorBanners(result).filter((banner) => !(offerAi && banner.reason === "map-only"))),
    [partial, result, offerAi],
  );
  const askReason = result
    ? analysis.local
      ? "Opened from a file: questions run against an index on the server, and this result never left your browser. To ask about a local repository, use the MCP server (README → Ask)."
      : partial
        ? "The Q&A index is still being built — questions open here as soon as it is ready."
        : askDisabledReason(result, ask)
    : null;

  // Memoized so the instant tab-button update (pendingTab) does not re-render the panel it is leaving.
  const panel = useMemo(
    () =>
      result && graph && model ? (
        <>
            {activeTab === "system" ? (
              <TabSystem
                result={result}
                graph={graph}
                selectedId={selectedId}
                onSelect={setSelectedId}
                onOpenImpact={(fileId) => jump("impact", fileId)}
                model={model}
              />
            ) : null}
            {activeTab === "explore" ? (
              <TabExplore
                result={result}
                graph={graph}
                selectedId={selectedId}
                onSelect={setSelectedId}
                ask={ask}
                onAsk={onAsk}
                askDisabledReason={askReason}
                onOpenImpact={(fileId) => jump("impact", fileId)}
              />
            ) : null}
            {activeTab === "impact" ? (
              <TabImpact result={result} graph={graph} selectedId={selectedId} onSelect={setSelectedId} />
            ) : null}
            {activeTab === "domains" ? <TabDomains result={result} graph={graph} onSelect={(id) => jump("impact", id ?? undefined)} /> : null}
        </>
      ) : null,
    [activeTab, result, graph, model, selectedId, ask, onAsk, askReason, jump],
  );

  return (
    <div className="wb dark">
      <header className="wb-bar">
        <span className="nav-brand-mark" aria-hidden="true">
          ⌗
        </span>
        <strong style={{ fontFamily: "var(--display)", letterSpacing: "-0.03em" }}>CodeFlow</strong>
        <span className="wb-repo">
          {result ? model?.repoFullName : (analysis.target ?? "no repository")}
          {analysis.local && analysis.target ? ` · from ${analysis.target}` : ""}
        </span>

        {result ? (
          <div className="wb-tabs" role="tablist" aria-label="Workbench views">
            {tabs.map((entry) => (
              <button
                key={entry.id}
                type="button"
                role="tab"
                className="wb-tab"
                aria-selected={(pendingTab ?? activeTab) === entry.id}
                onClick={() => setTab(entry.id)}
              >
                {entry.num} {entry.label.toUpperCase()}
              </button>
            ))}
          </div>
        ) : null}

        <div className="wb-right">
          <ModeBadge badge={modeBadge ?? null} />
          {result && analysis.phase === "ready" && !analysis.local ? (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => void copyWithToast(window.location.href, "⌗ link copied — it opens this exact analysis")}
              title="Copy a link to this analysis (opens free, in map-only mode)"
            >
              copy link
            </button>
          ) : null}
          <button
            type="button"
            className="wb-icon-btn"
            onClick={() => setPaletteOpen(true)}
            aria-label="Search modules and views (⌘K)"
            title="Search modules and views — ⌘K"
          >
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
              <path d="M10.4 10.4 14 14" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            </svg>
          </button>
          <button type="button" className="btn btn-ghost" onClick={onExit}>
            <span aria-hidden="true">←</span> site
          </button>
        </div>
      </header>

      <main className="wb-main">
        {analysis.phase === "failed" ? (
          <div className="banner" data-tone={analysis.errorCode === "DAILY_LIMIT" ? "partial" : "refused"} role="alert">
            <span className="banner-mark" aria-hidden="true">
              {analysis.errorCode === "DAILY_LIMIT" ? "◐" : "✕"}
            </span>
            <span>{analysis.error ?? "The analysis failed."}</span>
            {analysis.errorCode === "DAILY_LIMIT" && mode ? (
              <button type="button" className="link-btn" onClick={() => mode.onChange("map-only")}>
                Use Map only
              </button>
            ) : null}
          </div>
        ) : null}

        {partial ? <AiProgressStrip analysis={analysis} /> : null}

        {offerAi && result ? (
          <AiOffer
            dailyCap={mode?.availability.dailyAiAnalyses ?? null}
            model={mode?.availability.chatModel ?? null}
            onAdd={() => onAnalyze({ owner: result.repository.owner!, repo: result.repository.name }, { withAi: true })}
          />
        ) : null}

        {/* Honest degradation, carried from the run itself and shown before anything else — in this
            app's own words, one line per reason. The worker's `detail` strings are operator text
            (they can name environment variables) and are never rendered to a visitor. */}
        {banners.map((banner) => (
          <div className="banner" data-tone={banner.tone} key={banner.reason} role="note">
            <span className="banner-mark" aria-hidden="true">
              {banner.tone === "info" ? "⌗" : "◐"}
            </span>
            <span>{banner.text}</span>
          </div>
        ))}

        {!result && !busy ? (
          <EntryStep meta={meta} wake={wake} onAnalyze={onAnalyze} onOpenFile={onOpenFile} error={analysis.error} mode={mode ?? null} />
        ) : !result ? (
          <ResolvingStep analysis={analysis} onRetry={onRetry} />
        ) : graph && model ? (
          <div className="wb-panel" data-switching={pendingTab !== null || switching}>
            {panel}
          </div>
        ) : null}
      </main>

      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} items={paletteItems} />
    </div>
  );
}

/**
 * STEP 01 — "Give me a URL. I'll give you the map."
 *
 * The `also analysed here:` row is the deployment's REAL analysis history from `/api/meta`, newest
 * first, one chip per repository. A
 * hardcoded list of well-known repositories there would be the prototype's sample data shipped as
 * the user's own history — which is the most convincing way a UI can lie.
 */
export function EntryStep({
  meta,
  wake,
  onAnalyze,
  onOpenFile,
  error,
  mode,
}: {
  meta: MetaState;
  wake: WakeState;
  onAnalyze: AnalyzeHandler;
  onOpenFile?(file: File): void;
  error: string | null;
  mode?: WorkbenchMode | null;
}) {
  // One chip per repository (the server lists one per stored commit), minus the demos, which have
  // their own row. Every chip opens a commit the server has already analysed.
  const demoNames = new Set(DEMO_REPOS.map((demo) => demoFullName(demo).toLowerCase()));
  const others = recentRepos(meta.facts?.indexed).filter((entry) => !demoNames.has(entry.repoFullName.toLowerCase()));
  return (
    <div className="wb-entry">
      <p className="wb-step">Step 01 — point at a repo</p>
      <h1 className="display display-entry">
        Give me a URL. I&rsquo;ll give you the map.
      </h1>
      <RepoField onAnalyze={onAnalyze} autoFocus error={error} notReady={analyzeBlockedReason(wake)} mode={mode ?? null} />
      <DemoStrip onAnalyze={onAnalyze} caption={demoCaption(meta.facts?.indexed, DEMO_REPOS.map(demoFullName))} />
      {meta.status === "error" ? (
        // Not "nothing yet": we do not know, because the server did not answer. Saying it has
        // analysed nothing would be a claim about a server we could not reach.
        <p className="wb-recents">
          <span>also analysed here:</span>
          <span className="chip-count">unknown — the server did not answer</span>
        </p>
      ) : others.length > 0 ? (
        <p className="wb-recents">
          <span>also analysed here:</span>
          {others.map((entry) => (
            <button
              key={entry.analysisId}
              type="button"
              className="chip"
              onClick={() => {
                const [owner, repo] = entry.repoFullName.split("/");
                if (owner && repo) onAnalyze({ owner, repo }, { pin: true });
              }}
              title={`${entry.repoFullName} · ${count(entry.fileCount)} files · ${entry.commitSha.slice(0, 7)}`}
            >
              {entry.repoFullName}
            </button>
          ))}
        </p>
      ) : null}
      {onOpenFile ? (
        <p className="wb-recents wb-file">
          <span>or open a CLI result:</span>
          <label className="chip wb-file-chip">
            open result.json
            <input
              type="file"
              accept=".json,application/json"
              className="wb-file-input"
              data-result-file="true"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) onOpenFile(file);
                event.target.value = "";
              }}
            />
          </label>
          <span className="chip-count">
            read in this browser, never uploaded · any size: <code>codeflow-local analyze . --out result.json</code>
          </span>
        </p>
      ) : null}
    </div>
  );
}

/**
 * STEP 02 — A RUN IN PROGRESS (redesigned 2026-12-02).
 *
 * The old screen was six terse rows and a status line ("QUEUED · — · ANALYZER V1.4.0"), and a
 * minute of it felt like nothing happening. It now shows the work: each stage in plain words with
 * its honest status and time, a running clock, the facts each stage reports the moment it finishes
 * (files, languages, functions, imports, routes, cycles — read from the stage events, never
 * guessed), and a ghost of the map that the real one replaces when the preview or result lands.
 *
 * A stage that is never going to run (AI on a map-only run, or not configured) says so instead of
 * spinning. A cached answer usually lands within a few hundred milliseconds, so the screen waits
 * that long before drawing itself rather than flashing. A run with no progress for a while says so
 * calmly and offers to send it again (`analysis.stalled`, `onRetry`).
 */
export function ResolvingStep({ analysis, onRetry }: { analysis: AnalysisState; onRetry?: () => void }) {
  const immediate = Boolean(analysis.waitingForServer || analysis.readingFile);
  const [visible, setVisible] = useState(immediate);
  useEffect(() => {
    if (visible) return;
    const timer = window.setTimeout(() => setVisible(true), HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [visible]);
  const elapsed = useElapsedSeconds();
  const stages = useMemo(() => stageView(analysis), [analysis]);
  const facts = useMemo(() => liveFacts(analysis.events), [analysis.events]);

  if (!visible) return <div className="run-hold" aria-busy="true" />;

  const queued = !analysis.waitingForServer && !analysis.readingFile && analysis.events.size === 0;
  const current = stages.find((stage) => stage.status === "running") ?? stages.find((stage) => stage.status === "next");
  const headline = analysis.waitingForServer
    ? "Waking the server"
    : analysis.readingFile
      ? `Reading ${analysis.target ?? "the file"}`
      : `Mapping ${analysis.target ?? "the repository"}`;
  const sub = analysis.waitingForServer
    ? "It sleeps when nobody is using it. Your request starts by itself the moment it answers."
    : analysis.readingFile
      ? "In this browser — nothing is uploaded."
      : queued
        ? "Waiting for the worker to pick it up — runs go one at a time on this server."
        : current
          ? `${current.label}…`
          : "Finishing up…";

  return (
    <div className="run" aria-live="polite">
      <header className="run-head">
        <div className="run-title">
          <span className="run-pulse" aria-hidden="true" />
          <div>
            <h1 className="display run-headline">{headline}</h1>
            <p className="run-sub">{sub}</p>
          </div>
        </div>
        <p className="run-clock" aria-label={`${elapsed} seconds elapsed`}>
          {formatClock(elapsed)}
        </p>
      </header>

      {analysis.stalled ? (
        <div className="run-stalled" role="status">
          <p>
            <strong>No progress for a while.</strong> The server may have restarted after an update — on the free plan
            that takes a few minutes. Sending the request again is safe; a finished map is never redone.
          </p>
          {onRetry ? (
            <button type="button" className="btn btn-primary" onClick={onRetry}>
              Try again
            </button>
          ) : null}
        </div>
      ) : null}

      {immediate ? null : (
        <div className="run-body">
          <ol className="run-stages" aria-label="What is happening">
            {stages.map((stage) => (
              <li key={stage.stage} className="run-stage" data-status={stage.status}>
                <span className="run-stage-mark" aria-hidden="true" />
                <span className="run-stage-label">{stage.label}</span>
                <span className="run-stage-note">{stage.note}</span>
                <span className="run-stage-time">{stage.time}</span>
              </li>
            ))}
          </ol>

          <div className="run-side">
            <p className="run-side-title">Found so far</p>
            <div className="run-facts">
              {facts.map((fact) => (
                <div className="run-fact" key={fact.label}>
                  <span className="run-fact-value">{fact.value}</span>
                  <span className="run-fact-label">{fact.label}</span>
                </div>
              ))}
              {Array.from({ length: Math.max(0, 6 - facts.length) }, (_, index) => (
                <div className="run-fact run-fact-ghost" key={`ghost-${index}`} aria-hidden="true">
                  <span className="run-fact-value">&nbsp;</span>
                  <span className="run-fact-label">&nbsp;</span>
                </div>
              ))}
            </div>
            <GhostMap />
          </div>
        </div>
      )}
    </div>
  );
}

/** How long a run must last before its progress screen draws (a cached answer lands sooner). */
const HOLD_MS = 350;

function useElapsedSeconds(): number {
  const [started] = useState(() => Date.now());
  const [now, setNow] = useState(started);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return Math.max(0, Math.floor((now - started) / 1000));
}

function formatClock(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** The map's silhouette while it is being built: lane frames with placeholder modules. */
function GhostMap() {
  return (
    <div className="run-ghost" aria-hidden="true">
      {[3, 3, 3, 6, 5, 3].map((boxes, lane) => (
        <div className="run-ghost-lane" key={lane}>
          {Array.from({ length: boxes }, (_, index) => (
            <span className="run-ghost-box" key={index} style={{ animationDelay: `${(lane * 3 + index) * 90}ms` }} />
          ))}
        </div>
      ))}
      <p className="run-ghost-note">the map appears here as soon as the imports are resolved</p>
    </div>
  );
}

/**
 * THE MAP IS HERE; THE AI IS STILL COMING. Shown above the tabs while the result is the preview.
 * Each part is reported from its own live stage event, so "done" means the stage said so.
 */
export function AiProgressStrip({ analysis }: { analysis: AnalysisState }) {
  const part = (stage: string, label: string) => {
    const status = analysis.events.get(stage)?.status;
    const mark = status === "completed" ? "✓" : status === "failed" ? "✕" : status === "skipped" ? "–" : "…";
    return (
      <span className="ai-progress-part" data-status={status ?? "running"} key={stage}>
        {label} {mark}
      </span>
    );
  };
  return (
    <div className="banner ai-progress" data-tone="info" role="status" aria-live="polite">
      <span className="banner-mark ai-progress-pulse" aria-hidden="true">
        ◐
      </span>
      <span>Map ready. The AI parts are still being built and appear here by themselves when they finish.</span>
      <span className="ai-progress-parts">
        {part("synthesize", "guide")}
        {part("rag", "Q&A index")}
      </span>
    </div>
  );
}

/**
 * "ADD AI TO THIS MAP" — the opt-in, offered after a map-only run on a server that has AI. One click
 * runs the same repository again with the guide and the Q&A index (the map itself is reused).
 */
function AiOffer({ dailyCap, model, onAdd }: { dailyCap: number | null; model: string | null; onAdd(): void }) {
  return (
    <section className="ai-offer" aria-label="Add AI to this map">
      <div className="ai-offer-text">
        <p className="ai-offer-title">This is the map only — no AI was used.</p>
        <p className="ai-offer-body">
          Add a plain-English guide to this repository and answers to your questions, each citing the file and line it
          read.
          <span className="ai-offer-fine">
            {" "}
            Runs this repository again with AI{model ? ` (${model})` : ""} · uses credits
            {dailyCap !== null ? ` · ${dailyCap} AI runs a day per visitor` : ""}.
          </span>
        </p>
      </div>
      <button type="button" className="btn btn-primary ai-offer-btn" onClick={onAdd}>
        Add AI guide + Q&amp;A
      </button>
    </section>
  );
}

// ── The run in progress: stages and facts, from the live stage events ────────────────────────

type StageStatus = "done" | "running" | "next" | "waiting" | "skipped" | "failed";

export interface StageView {
  stage: PipelineStageId;
  label: string;
  status: StageStatus;
  note: string;
  time: string;
}

const STAGE_PLAN: Array<{ stage: PipelineStageId; label: string; ai?: boolean }> = [
  { stage: "ingest", label: "Download the code" },
  { stage: "orient", label: "Identify the project" },
  { stage: "map-structure", label: "Map the file tree" },
  { stage: "inventory", label: "Find functions and classes" },
  { stage: "connect", label: "Resolve every import" },
  { stage: "analyze", label: "Measure what depends on what" },
  { stage: "synthesize", label: "Write the AI guide", ai: true },
  { stage: "rag", label: "Build the Q&A index", ai: true },
];

/**
 * Each stage's honest state. A stage the job reported SKIPPED (or an AI stage on a map-only run)
 * says why instead of waiting; the first stage not yet reached is marked "next" only while nothing
 * is running, so the list never claims two things are in progress that are not.
 */
export function stageView(analysis: AnalysisState): StageView[] {
  const skipped = new Set<string>(analysis.progress?.skippedStages ?? []);
  const views: StageView[] = STAGE_PLAN.map(({ stage, label, ai }) => {
    const event = analysis.events.get(stage);
    const notRequested = ai && analysis.requestedWithAi === false;
    if (event?.status === "completed") {
      return { stage, label, status: "done", note: stageNote(stage, event), time: event.durationMs !== undefined ? duration(event.durationMs) : "" };
    }
    if (event?.status === "failed") return { stage, label, status: "failed", note: "did not finish", time: "" };
    if (event?.status === "skipped" || skipped.has(stage) || notRequested) {
      return { stage, label, status: "skipped", note: notRequested ? "not requested — map only" : "not set up on this server", time: "" };
    }
    if (event?.status === "running") return { stage, label, status: "running", note: "", time: "…" };
    return { stage, label, status: "waiting", note: "", time: "" };
  });
  const active = analysis.events.size > 0 && !views.some((view) => view.status === "running");
  if (active) {
    const next = views.find((view) => view.status === "waiting");
    if (next) next.status = "next";
  }
  return views;
}

/** One short fact from a finished stage — its own preview numbers, never a guess. */
function stageNote(stage: PipelineStageId, event: ProgressEvent): string {
  const p = event.preview ?? {};
  const n = (key: string) => (typeof p[key] === "number" ? count(p[key] as number) : null);
  switch (stage) {
    case "ingest":
      return typeof p.commitSha === "string" && p.commitSha ? `commit ${p.commitSha.slice(0, 7)}` : "";
    case "orient":
      return typeof p.languages === "string" && p.languages ? p.languages : "";
    case "map-structure":
      return n("fileCount") ? `${n("fileCount")} files` : "";
    case "inventory":
      return n("symbolCount") ? `${n("symbolCount")} functions and classes` : "";
    case "connect":
      return n("edges") !== null ? `${n("edges")} imports between files` : "";
    case "analyze":
      return n("cycles") !== null ? `${n("cycles")} circular import${p.cycles === 1 ? "" : "s"}` : "";
    case "synthesize":
      return n("readingSteps") ? `${n("readingSteps")}-step reading order` : "";
    case "rag":
      return n("chunkCount") ? `${n("chunkCount")} passages indexed` : "";
    default:
      return event.detail && !mentionsEnvVar(event.detail) ? event.detail : "";
  }
}

/** The facts tiles: each appears the moment the stage that measures it reports. */
export function liveFacts(events: ReadonlyMap<string, ProgressEvent>): Array<{ label: string; value: string }> {
  const out: Array<{ label: string; value: string }> = [];
  const done = (stage: string) => {
    const event = events.get(stage);
    return event?.status === "completed" ? (event.preview ?? {}) : null;
  };
  const num = (value: unknown) => (typeof value === "number" ? count(value) : null);
  const push = (label: string, value: string | null) => {
    if (value !== null && value !== "") out.push({ label, value });
  };
  const orient = done("orient");
  if (orient) {
    const languages = typeof orient.languages === "string" ? orient.languages.split(",").map((part) => part.trim()).filter(Boolean) : [];
    push(languages.length === 1 ? "language" : "languages", languages.length ? languages.slice(0, 3).join(" · ") : null);
  }
  push("files", num(done("map-structure")?.fileCount));
  const inventory = done("inventory");
  push("functions & classes", num(inventory?.symbolCount));
  push("entry points", num(inventory?.entryPoints));
  const connect = done("connect");
  push("imports between files", num(connect?.edges));
  push("outside imports", num(connect?.external));
  // The stage's own count, tests included — so "found", not "endpoints".
  if (connect && typeof connect.routes === "number" && connect.routes > 0) push("HTTP routes found", num(connect.routes));
  const analyze = done("analyze");
  push("circular imports", num(analyze?.cycles));
  push("most files one change reaches", num(analyze?.maxBlastRadius));
  return out;
}
