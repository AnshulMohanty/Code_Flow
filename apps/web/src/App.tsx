import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Cursor } from "./components/Cursor";
import { Toast } from "./components/Toast";
import { aiAvailability, effectiveChoice, modeBadge, withAiFor, type AiChoice } from "./lib/aiMode";
import { MarketingSite } from "./site/MarketingSite";
import { useAnalysis } from "./lib/useAnalysis";
import { useMeta } from "./lib/useMeta";
import { useDemoSnapshot } from "./lib/useDemoSnapshot";
import { useWake } from "./lib/useWake";
import { parseRunHash, pinnedCommit, runHash, tabFromHash, withTab, type RepoInput, type RunHow, type SharedRun } from "./lib/runLink";

/**
 * TWO SURFACES, ONE RUN.
 *
 * The marketing site (paper/light) and the workbench (dark) are different views of the SAME analysis
 * state: `useAnalysis` lives here and is passed down, so a run started on the landing page is the run
 * the workbench opens onto. Duplicating the driver per surface would let the two disagree about what
 * is happening, which is the bug a user notices first.
 *
 * The surface is reflected in the URL hash so a workbench view survives a reload and can be linked.
 * A finished run writes its repository and commit there too (`#workbench/owner/repo@sha`, see
 * lib/runLink), so the address bar is always a link to exactly what is on screen. Opening such a
 * link runs in MAP-ONLY mode — free and never capped — so a shared link cannot spend anyone's AI
 * allowance; a stored commit comes back from the cache with its AI parts anyway.
 *
 * A REQUEST MADE WHILE THE SERVER SLEEPS IS HELD, not sent. The free plan sleeps when idle; a demo
 * click (or a shared link) during the wake-up is queued and goes out the moment `/health` answers,
 * with the workbench saying what it is waiting for.
 *
 * WAKE-ON-VISIT LIVES HERE, at the top, for the same reason `useAnalysis` does: there is ONE backend
 * and both surfaces need the same answer about whether it is awake. Calling it per-surface would
 * send a second wake burst every time a user crossed between them — at exactly the moment a cold
 * container is least able to absorb one.
 *
 * `useMeta` takes the wake status as its refetch signal. That is not decoration: on a free tier the
 * first /api/meta of a visit lands while the backend is still asleep and fails, and without a signal
 * to retry on, the chrome would report OFFLINE for the whole session even after the backend woke.
 *
 * `<Cursor />` is mounted HERE, above the surface switch, for the same reason the state is: it is a
 * property of the page, not of either surface, and remounting it on every crossing would restart
 * its trail from the origin. It renders nothing at all without a fine pointer or under reduced
 * motion.
 *
 * THE MODE (Map only / Map + AI) LIVES HERE TOO. It is one choice the visitor makes, shown in three
 * places — the hero switch, the workbench switch and the badge in both headers — and three copies
 * would disagree the first time someone flipped one of them. The server's `/api/meta` decides what
 * is possible; the visitor's pick decides what is asked for; the result says what actually ran.
 */

type Surface = "site" | "workbench";

/**
 * THE WORKBENCH IS ITS OWN BUNDLE (2026-12-01). Every landing-page visitor used to download all four
 * workbench tabs in the entry file, and the measured first paint on a throttled phone waited on that
 * file. It is fetched once, the first time anything asks: when the landing page goes idle, when a
 * visitor points at a way in, or when they arrive on it — so a demo click almost never waits for it.
 */
const loadWorkbench = (() => {
  let pending: Promise<typeof import("./workbench/Workbench")> | null = null;
  return () => (pending ??= import("./workbench/Workbench"));
})();
const Workbench = lazy(() => loadWorkbench().then((module) => ({ default: module.Workbench })));

/** Fetch the workbench bundle when the main thread is idle (or after a short delay without the API). */
function usePrefetchWorkbench() {
  useEffect(() => {
    const idle = (window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number })
      .requestIdleCallback;
    if (idle) {
      idle(() => void loadWorkbench(), { timeout: 4_000 });
      return;
    }
    const timer = window.setTimeout(() => void loadWorkbench(), 2_500);
    return () => window.clearTimeout(timer);
  }, []);
}

/** Shown for the moment the workbench bundle is still arriving — the same dark frame it opens into. */
function WorkbenchLoading() {
  return (
    <div className="wb dark" aria-busy="true">
      <header className="wb-bar">
        <span className="nav-brand-mark" aria-hidden="true">
          ⌗
        </span>
        <strong style={{ fontFamily: "var(--display)", letterSpacing: "-0.03em" }}>CodeFlow</strong>
        <span className="wb-repo">opening the workbench…</span>
      </header>
    </div>
  );
}

export function App() {
  const wake = useWake();
  const meta = useMeta(wake.status);
  // Lazily fetched as its own chunk, so it costs the entry bundle nothing — see useDemoSnapshot.
  const demo = useDemoSnapshot();
  const { state, ask, analyze, askQuestion, queue, openLocalFile, retry } = useAnalysis();
  usePrefetchWorkbench();
  const [surface, setSurface] = useState<Surface>(() => readSurface());
  // A run asked for before the server could take it (asleep, or meta not read yet for pinning).
  const [pending, setPending] = useState<{ input: RepoInput; how: RunHow; shared?: SharedRun } | null>(() => {
    const shared = typeof window === "undefined" ? null : parseRunHash(window.location.hash);
    return shared ? { input: shared, how: {}, shared } : null;
  });
  const availability = useMemo(() => aiAvailability(meta), [meta]);
  const [picked, setPicked] = useState<AiChoice | null>(null);
  const choice = effectiveChoice(picked, availability);
  const badge = modeBadge(choice, availability);
  const mode = availability.offerSwitch ? { choice, availability, onChange: setPicked } : null;
  const send = useCallback(
    (input: RepoInput, how: RunHow = {}, shared?: SharedRun) => {
      if (shared) return analyze(input, { withAi: false, ...(shared.commitSha ? { commitSha: shared.commitSha } : {}) });
      const withAi = how.withAi ?? withAiFor(choice, availability);
      const commitSha = how.pin ? pinnedCommit(meta.facts?.indexed, `${input.owner}/${input.repo}`, withAi !== false) : undefined;
      return analyze(input, { withAi, ...(commitSha ? { commitSha } : {}) });
    },
    [analyze, choice, availability, meta.facts],
  );

  // Ready = the server answered /health, and (for a pinned demo) /api/meta has been read, so the pin
  // is known. An OFFLINE server is not waited for: the request goes out and fails with its own copy.
  const canSend = wake.status !== "waking" && meta.status !== "loading";

  const runAnalysis = useCallback(
    (input: RepoInput, how: RunHow = {}) => {
      if (!canSend) {
        queue(input);
        setPending({ input, how });
        return;
      }
      void send(input, how);
    },
    [canSend, queue, send],
  );

  useEffect(() => {
    if (!pending) return;
    if (!canSend) {
      // A shared link opened on a sleeping server shows the same "waiting" state a click does.
      if (state.phase === "idle") queue(pending.input);
      return;
    }
    setPending(null);
    void send(pending.input, pending.how, pending.shared);
  }, [pending, canSend, send, queue, state.phase]);

  // The address bar follows the run on screen, so copying it shares exactly this analysis.
  const lastHash = useRef<string | null>(null);
  useEffect(() => {
    // A file opened locally has no server-side run to link to.
    if (surface !== "workbench" || state.phase !== "ready" || !state.result || state.local) return;
    const repository = state.result.repository;
    const owner = repository.owner;
    const repo = repository.name;
    if (!owner || !repo) return;
    // Keep the open tab (?tab=…) the workbench wrote, so a refresh lands on it.
    const tab = tabFromHash(window.location.hash);
    const base = runHash({ owner, repo, ...(state.result.commitSha ? { commitSha: state.result.commitSha } : {}) });
    const hash = tab ? withTab(base, tab) : base;
    if (hash === lastHash.current || window.location.hash === hash) return;
    lastHash.current = hash;
    // Keep the history entry's state (`fromSite`), so Back still knows where this entry came from.
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}${hash}`);
  }, [surface, state.phase, state.result, state.local]);

  // Keep the hash and the surface in step, in both directions, so Back works.
  useEffect(() => {
    const onHashChange = () => {
      setSurface(readSurface());
      // A run link pasted into this tab (or reached with Back/Forward) opens that run. The page's own
      // address updates use replaceState, which does not fire this event.
      const shared = parseRunHash(window.location.hash);
      if (shared) setPending({ input: shared, how: {}, shared });
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  /**
   * BACK MUST DO WHAT A VISITOR EXPECTS (2026-12-02). Entering the workbench from the site pushes an
   * entry marked `fromSite`, so the browser's Back returns to the site. "← site" then steps BACK to
   * that entry rather than adding one; arriving straight on a workbench link (no site entry behind
   * it) it pushes the site instead, so Back returns to the workbench. It used to REPLACE the entry,
   * which made Back after "← site" leave the app altogether.
   */
  const go = useCallback((next: Surface) => {
    if (next === "workbench") void loadWorkbench();
    if (next === "workbench") {
      setSurface("workbench");
      if (!window.location.hash.startsWith("#workbench")) {
        window.history.pushState({ ...(window.history.state ?? {}), fromSite: true }, "", `${window.location.pathname}${window.location.search}#workbench`);
      }
    } else if ((window.history.state as { fromSite?: boolean } | null)?.fromSite) {
      window.history.back(); // the hashchange that follows switches the surface
    } else {
      setSurface("site");
      if (window.location.hash) window.history.pushState(null, "", `${window.location.pathname}${window.location.search}`);
    }
    window.scrollTo({ top: 0 });
  }, []);

  // Starting an analysis from the landing page moves the user to the workbench, which is where the
  // run is actually watchable. The card on the marketing page still fills in — it is the same state.
  const analyzeAndOpen = useCallback(
    (input: RepoInput, how?: RunHow) => {
      runAnalysis(input, how);
      go("workbench");
    },
    [runAnalysis, go],
  );

  if (surface === "workbench") {
    return (
      <>
        <Cursor active={false} />
        <Suspense fallback={<WorkbenchLoading />}>
        <Workbench
          meta={meta}
          wake={wake}
          analysis={state}
          ask={ask}
          onAnalyze={runAnalysis}
          onOpenFile={(file) => void openLocalFile(file)}
          onRetry={retry}
          onAsk={(question) => void askQuestion(question)}
          onExit={() => go("site")}
          mode={mode}
          modeBadge={badge}
        />
        </Suspense>
        <Toast />
      </>
    );
  }

  return (
    <>
      <Cursor />
      <MarketingSite
        meta={meta}
        wake={wake}
        demo={demo}
        analysis={state}
        ask={ask}
        onAnalyze={analyzeAndOpen}
        onAsk={(question) => void askQuestion(question)}
        onOpenWorkbench={() => go("workbench")}
        mode={mode}
        modeBadge={badge}
      />
      <Toast />
    </>
  );
}

function readSurface(): Surface {
  if (typeof window === "undefined") return "site";
  const hash = window.location.hash.replace(/^#/, "");
  return hash === "workbench" || hash.startsWith("workbench/") || hash.startsWith("workbench?") ? "workbench" : "site";
}
