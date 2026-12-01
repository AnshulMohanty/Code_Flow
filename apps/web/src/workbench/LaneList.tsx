import { useDeferredValue, useMemo, useRef, useState, type MouseEvent } from "react";
import { moduleLabel } from "../lib/citation";
import { count } from "../lib/siteModel";

/**
 * EVERY MODULE IN ONE LANE — the "all" behind a lane frame on the System board (2026-12-02).
 *
 * A Kubernetes lane holds up to 13,194 modules, so only the rows in view are drawn (fixed 30 px rows
 * in a fixed-height box, a spacer for the scrollbar's true length). A filter narrows a long lane by
 * path. Selecting a row puts that module on the board with its links, wherever it ranks.
 */

const ROW = 30;
const BOX = 300;
const OVERSCAN = 6;

export function LaneList({
  title,
  note,
  ids,
  downstream,
  selectedId,
  onPick,
  onClose,
}: {
  title: string;
  note: string;
  ids: readonly string[];
  downstream(fileId: string): number;
  selectedId: string | null;
  onPick(fileId: string, event?: MouseEvent): void;
  onClose(): void;
}) {
  const [query, setQuery] = useState("");
  const deferred = useDeferredValue(query);
  const shown = useMemo(() => {
    const needle = deferred.trim().toLowerCase();
    return needle ? ids.filter((id) => id.toLowerCase().includes(needle)) : ids;
  }, [ids, deferred]);
  const [top, setTop] = useState(0);
  const frame = useRef<number | null>(null);
  const box = useRef<HTMLDivElement>(null);

  const first = Math.max(0, Math.floor(top / ROW) - OVERSCAN);
  const last = Math.min(shown.length, Math.ceil((top + BOX) / ROW) + OVERSCAN);

  return (
    <section className="lane-list" aria-label={`All modules in ${title}`}>
      <header className="lane-list-head">
        <div>
          <p className="lane-list-title">
            {title} <span className="sys-dim">· {count(ids.length)} modules, most depended-on first</span>
          </p>
          <p className="lane-list-note">{note}</p>
        </div>
        <button type="button" className="btn btn-ghost" onClick={onClose} aria-label="Close the lane list">
          ✕
        </button>
      </header>
      {ids.length > 12 ? (
        <input
          className="lane-list-filter"
          type="search"
          value={query}
          placeholder="filter this lane by path…"
          aria-label="Filter this lane by path"
          spellCheck={false}
          onChange={(event) => {
            setQuery(event.target.value);
            if (box.current) box.current.scrollTop = 0;
            setTop(0);
          }}
        />
      ) : null}
      <div
        ref={box}
        className="lane-list-box"
        style={{ height: Math.min(BOX, Math.max(ROW, shown.length * ROW)) }}
        onScroll={() => {
          if (frame.current !== null) return;
          frame.current = requestAnimationFrame(() => {
            frame.current = null;
            setTop(box.current?.scrollTop ?? 0);
          });
        }}
        role="list"
      >
        <div style={{ height: shown.length * ROW, position: "relative" }}>
          {shown.slice(first, last).map((id, offset) => (
            <div role="listitem" key={id} style={{ position: "absolute", top: (first + offset) * ROW, left: 0, right: 0 }}>
              <button
                type="button"
                className="lane-list-row"
                aria-pressed={id === selectedId}
                onClick={(event) => onPick(id, event)}
                title={id}
              >
                <span className="lane-list-name">{moduleLabel(id)}</span>
                {/* LRM marks keep the path left-to-right inside the right-to-left clip (see CSS). */}
                <span className="lane-list-path">{`‎${id}‎`}</span>
                <span className="lane-list-blast">↯{count(downstream(id))}</span>
              </button>
            </div>
          ))}
        </div>
        {shown.length === 0 ? <p className="sys-dim lane-list-empty">No module path in this lane contains “{deferred.trim()}”.</p> : null}
      </div>
    </section>
  );
}
