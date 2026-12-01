import type { WakeState } from "../lib/useWake";

/**
 * THE LANDING NAV — wordmark, three anchors, one status dot, one way in (2026-12-02).
 *
 * It used to carry a mode badge, a pill with the server's version and a ticking UTC clock, a ⌘K key
 * and the CTA, crowding into each other at laptop widths. What a visitor needs from a nav is where
 * things are and how to get into the product; whether the server is awake is one dot, with the
 * sentence behind it in its label and tooltip.
 *
 * The dot reads the real `GET /health` outcome (useWake), never the meta fetch:
 *   waking   amber — asleep and being woken (a free host sleeps when idle)
 *   ready    green — /health answered
 *   offline  grey  — not answering yet; the page keeps checking and recovers by itself
 */

export interface SiteNavProps {
  wake: WakeState;
  activeSection: string | null;
  onNavigate(section: string): void;
  onOpenWorkbench(): void;
}

export const NAV_LINKS = [
  { id: "how", label: "How it works" },
  { id: "proof", label: "The rule" },
  { id: "numbers", label: "Numbers" },
] as const;

export function statusSentence(wake: WakeState): string {
  if (wake.status === "ready") return "Server ready";
  if (wake.status === "waking") return "Server waking up — it sleeps when nobody is using it";
  return "Server not answering yet — still checking";
}

export function SiteNav({ wake, activeSection, onNavigate, onOpenWorkbench }: SiteNavProps) {
  const sentence = statusSentence(wake);
  return (
    <nav className="lp-nav" aria-label="Primary">
      <button type="button" className="lp-brand" onClick={() => onNavigate("top")}>
        <span className="lp-brand-mark" aria-hidden="true">
          ⌗
        </span>
        CodeFlow
      </button>

      <div className="lp-nav-links">
        {NAV_LINKS.map((link) => (
          <button
            key={link.id}
            type="button"
            className="lp-nav-link"
            aria-current={activeSection === link.id ? "true" : undefined}
            onClick={() => onNavigate(link.id)}
          >
            {link.label}
          </button>
        ))}
      </div>

      <div className="lp-nav-right">
        <span className="lp-status" data-wake={wake.status} role="status" aria-label={sentence} title={sentence}>
          <span className="lp-status-dot" aria-hidden="true" />
        </span>
        <button type="button" className="lp-btn lp-btn-primary lp-nav-cta" data-magnetic="true" onClick={onOpenWorkbench}>
          Open workbench <span aria-hidden="true">→</span>
        </button>
      </div>
    </nav>
  );
}
