import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { NAV_LINKS, SiteNav } from "./SiteNav";
import type { WakeState } from "../lib/useWake";

/**
 * The landing nav: wordmark, three anchors, ONE status dot and ONE way in. The dot reads the real
 * `GET /health` outcome and says so in words (label and tooltip) — green only when the server has
 * actually answered.
 */

function wakeState(status: WakeState["status"]): WakeState {
  return { status, attempts: 1, reachable: status === "ready" };
}

function nav(wake: WakeState, handlers: { onNavigate?: (id: string) => void; onOpenWorkbench?: () => void } = {}) {
  render(
    <SiteNav
      wake={wake}
      activeSection={null}
      onNavigate={handlers.onNavigate ?? (() => {})}
      onOpenWorkbench={handlers.onOpenWorkbench ?? (() => {})}
    />,
  );
  return document.querySelector(".lp-status")!;
}

describe("the landing nav", () => {
  it("has the wordmark, at most three anchors and one call to action — no clock, version or ⌘K", () => {
    nav(wakeState("ready"));
    expect(screen.getByRole("button", { name: /CodeFlow/ })).toBeInTheDocument();
    expect(NAV_LINKS.length).toBeLessThanOrEqual(3);
    for (const link of NAV_LINKS) expect(screen.getByRole("button", { name: link.label })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Open workbench/ })).toBeInTheDocument();
    const text = document.querySelector(".lp-nav")!.textContent ?? "";
    expect(text).not.toMatch(/⌘K|Cartograph|v\d+\.\d+|\d\d:\d\d:\d\dZ/);
  });

  it("navigates and opens the workbench", () => {
    const onNavigate = vi.fn();
    const onOpenWorkbench = vi.fn();
    nav(wakeState("ready"), { onNavigate, onOpenWorkbench });
    fireEvent.click(screen.getByRole("button", { name: NAV_LINKS[0].label }));
    expect(onNavigate).toHaveBeenCalledWith(NAV_LINKS[0].id);
    fireEvent.click(screen.getByRole("button", { name: /Open workbench/ }));
    expect(onOpenWorkbench).toHaveBeenCalled();
  });
});

describe("the status dot reports the real /health outcome", () => {
  it("waking — not green, and it says why", () => {
    const dot = nav(wakeState("waking"));
    expect(dot.getAttribute("data-wake")).toBe("waking");
    expect(dot.getAttribute("aria-label")).toMatch(/waking up — it sleeps when nobody is using it/i);
  });

  it("ready — green only once /health has answered", () => {
    const dot = nav(wakeState("ready"));
    expect(dot.getAttribute("data-wake")).toBe("ready");
    expect(dot.getAttribute("aria-label")).toBe("Server ready");
  });

  it("offline — never green talking to nothing, and it says the page keeps checking", () => {
    const dot = nav(wakeState("offline"));
    expect(dot.getAttribute("data-wake")).toBe("offline");
    expect(dot.getAttribute("aria-label")).toMatch(/not answering yet — still checking/i);
  });
});
