import { useState, type ReactNode } from "react";
import { moduleLabel } from "../lib/citation";
import { count } from "../lib/siteModel";
import { ModuleList } from "./ModuleList";

/**
 * A list of files that says how long it is (2026-12-02). The first few show; the rest are one click
 * away behind "Show all N", never hidden inside a box nobody knows scrolls. Long expansions (over 60)
 * are virtualized, so a Kubernetes module with thousands of dependents stays a bounded page.
 */
export interface FileListProps {
  ids: readonly string[];
  onPick(fileId: string): void;
  /** Rows before "Show all". */
  initial?: number;
  /** Right-hand fact for a row (e.g. its hop distance). */
  meta?: (fileId: string) => ReactNode;
  empty?: string;
  selectedId?: string | null;
}

const VIRTUAL_OVER = 60;

export function FileList({ ids, onPick, initial = 6, meta, empty, selectedId = null }: FileListProps) {
  const [open, setOpen] = useState(false);
  if (ids.length === 0) return empty ? <p className="flist-empty">{empty}</p> : null;
  const more = ids.length - initial;

  if (open && ids.length > VIRTUAL_OVER) {
    return (
      <div className="flist" data-open="true">
        <ModuleList
          items={ids.map((id) => ({ id }))}
          selectedId={selectedId}
          onSelect={onPick}
          height={300}
          placeholder={`filter these ${count(ids.length)}…`}
          meta={meta ? (item) => <span className="flist-meta">{meta(item.id)}</span> : undefined}
        />
        <button type="button" className="flist-toggle" onClick={() => setOpen(false)}>
          Show fewer
        </button>
      </div>
    );
  }

  const shown = open ? ids : ids.slice(0, initial);
  return (
    <div className="flist" data-open={open}>
      <ul className="flist-rows">
        {shown.map((id) => (
          <li key={id}>
            <button
              type="button"
              className="flist-row"
              data-pick-module="true"
              aria-pressed={id === selectedId}
              onClick={() => onPick(id)}
              title={id}
            >
              <span className="flist-name">{moduleLabel(id)}</span>
              {meta ? <span className="flist-meta">{meta(id)}</span> : null}
            </button>
          </li>
        ))}
      </ul>
      {more > 0 ? (
        <button type="button" className="flist-toggle" onClick={() => setOpen((value) => !value)}>
          {open ? "Show fewer" : `Show all ${count(ids.length)} (${count(more)} more)`}
        </button>
      ) : null}
    </div>
  );
}
