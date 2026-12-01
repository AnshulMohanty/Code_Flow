import { useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { count } from "../lib/siteModel";
import { moduleLabel } from "../lib/citation";

/**
 * EVERY MODULE, SEARCHABLE, AT ANY SIZE (2026-12-01).
 *
 * The lists used to stop at 80 rows. Kubernetes has 26,558 files: rendering all of them as buttons
 * is ~80,000 DOM nodes, so this draws only the rows in view (plus a few either side) inside a box of
 * fixed height, and a spacer gives the scrollbar its true length. Rows are a fixed height, which is
 * what makes "which rows are visible" one division instead of a measurement.
 *
 * The search filters by path. `useDeferredValue` keeps typing ahead of the filtering on a slow
 * device: the input updates at once and the list catches up in the next render React can spare.
 */

/** Must match `.vlist-row` in styles.css. */
export const MODULE_ROW_HEIGHT = 28;
const OVERSCAN = 8;

export interface ModuleListProps<T extends { id: string }> {
  items: readonly T[];
  selectedId: string | null;
  onSelect(id: string): void;
  /** Right-hand detail for a row (e.g. LOC). */
  meta?: (item: T) => ReactNode;
  /** Height of the scroll box in px. */
  height?: number;
  /** What the search box says. */
  placeholder?: string;
}

export function ModuleList<T extends { id: string }>({
  items,
  selectedId,
  onSelect,
  meta,
  height = 340,
  placeholder = "find a module…",
}: ModuleListProps<T>) {
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const shown = useMemo(() => {
    const needle = deferredQuery.trim().toLowerCase();
    return needle ? items.filter((item) => item.id.toLowerCase().includes(needle)) : items;
  }, [items, deferredQuery]);

  const boxRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const frame = useRef<number | null>(null);

  // One state update per frame, however fast the wheel or the finger.
  const onScroll = () => {
    if (frame.current !== null) return;
    const schedule = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (cb: () => void) => window.setTimeout(cb, 16);
    frame.current = schedule(() => {
      frame.current = null;
      setScrollTop(boxRef.current?.scrollTop ?? 0);
    }) as number;
  };
  useEffect(
    () => () => {
      if (frame.current !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame.current);
    },
    [],
  );

  // A new search starts at the top.
  useEffect(() => {
    if (boxRef.current) boxRef.current.scrollTop = 0;
    setScrollTop(0);
  }, [deferredQuery]);

  // A module selected elsewhere (the graph, ⌘K) scrolls into view if it is in the list.
  useEffect(() => {
    const box = boxRef.current;
    if (!box || !selectedId) return;
    const index = shown.findIndex((item) => item.id === selectedId);
    if (index < 0) return;
    const top = index * MODULE_ROW_HEIGHT;
    if (top < box.scrollTop || top + MODULE_ROW_HEIGHT > box.scrollTop + height) {
      box.scrollTop = Math.max(0, top - height / 2 + MODULE_ROW_HEIGHT / 2);
      setScrollTop(box.scrollTop);
    }
    // Only when the selection changes — not on every filter keystroke.
  }, [selectedId]);

  const first = Math.max(0, Math.floor(scrollTop / MODULE_ROW_HEIGHT) - OVERSCAN);
  const last = Math.min(shown.length, Math.ceil((scrollTop + height) / MODULE_ROW_HEIGHT) + OVERSCAN);
  const rows = shown.slice(first, last);

  return (
    <div className="vlist">
      <input
        className="vlist-search"
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={placeholder}
        aria-label="Find a module by path"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        data-list-search="true"
      />
      <p className="vlist-count" aria-live="polite">
        {deferredQuery.trim() ? `${count(shown.length)} of ${count(items.length)}` : `${count(items.length)} modules`}
      </p>
      <div
        ref={boxRef}
        className="vlist-box"
        style={{ height }}
        onScroll={onScroll}
        data-virtual-list="true"
        role="list"
        aria-label="Modules"
      >
        <div style={{ height: shown.length * MODULE_ROW_HEIGHT, position: "relative" }}>
          {rows.map((item, offset) => (
            <div role="listitem" key={item.id} style={{ position: "absolute", top: (first + offset) * MODULE_ROW_HEIGHT, left: 0, right: 0 }}>
              <button
                type="button"
                className="mod-row vlist-row"
                data-pick-module="true"
                aria-pressed={item.id === selectedId}
                onClick={() => onSelect(item.id)}
                title={item.id}
              >
                <span className="mod-name">{moduleLabel(item.id)}</span>
                {meta ? meta(item) : null}
              </button>
            </div>
          ))}
        </div>
        {shown.length === 0 ? <p className="vlist-empty">No module path contains “{deferredQuery.trim()}”.</p> : null}
      </div>
    </div>
  );
}
