import { useDeferredValue, useId, useMemo, useState, type KeyboardEvent } from "react";
import { LANE_SHORT, searchModules, type ModuleFacts } from "../lib/moduleIndex";
import { count } from "../lib/siteModel";

/**
 * JUMP TO A MODULE — type part of a path, pick a result, and the view focuses it (2026-12-02).
 *
 * It replaces the plain virtualized list of every module, which the owner found useless: a list of
 * 26,727 names says nothing about any of them. Each result here carries the facts a reader picks by —
 * its layer, its role, how many files import it — and the best matches come first (file name starts
 * with what you typed, then contains it, then anywhere in the path; ties to the more-imported file).
 *
 * Keyboard: ↑/↓ move, Enter picks, Esc clears. The match count is always shown, so "8 results" never
 * hides that 140 matched.
 */
export interface ModuleSearchProps {
  index: readonly ModuleFacts[];
  selectedId: string | null;
  onPick(fileId: string): void;
  placeholder?: string;
  /** Shown while the box is empty, under `quickTitle` (e.g. the most-imported modules). */
  quickPicks?: readonly ModuleFacts[];
  quickTitle?: string;
  limit?: number;
}

export function ModuleSearch({ index, selectedId, onPick, placeholder, quickPicks, quickTitle, limit = 8 }: ModuleSearchProps) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const deferred = useDeferredValue(query);
  const listId = useId();
  const { matches, total } = useMemo(() => searchModules(index, deferred, limit), [index, deferred, limit]);
  const searching = deferred.trim().length > 0;
  const rows = searching ? matches : (quickPicks ?? []);

  const pick = (fileId: string) => {
    onPick(fileId);
    setQuery("");
    setCursor(0);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setCursor((value) => Math.min(rows.length - 1, value + 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setCursor((value) => Math.max(0, value - 1));
    } else if (event.key === "Enter" && rows[cursor]) {
      event.preventDefault();
      pick(rows[cursor].id);
    } else if (event.key === "Escape") {
      setQuery("");
      setCursor(0);
    }
  };

  return (
    <div className="msearch">
      <input
        className="msearch-input"
        type="search"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setCursor(0);
        }}
        onKeyDown={onKeyDown}
        placeholder={placeholder ?? `Jump to a module — ${count(index.length)} to search`}
        aria-label="Jump to a module by path"
        aria-controls={listId}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        data-module-search="true"
      />
      {searching ? (
        <p className="msearch-count" aria-live="polite">
          {total === 0
            ? `No module path contains “${deferred.trim()}”.`
            : total > rows.length
              ? `${count(total)} matches — showing the best ${rows.length}; keep typing to narrow`
              : `${count(total)} match${total === 1 ? "" : "es"}`}
        </p>
      ) : quickPicks && quickPicks.length > 0 && quickTitle ? (
        <p className="msearch-count">{quickTitle}</p>
      ) : null}
      {rows.length > 0 ? (
        <ul className="msearch-list" id={listId} aria-label={searching ? "Matching modules" : quickTitle} data-quick={searching ? undefined : "true"}>
          {rows.map((facts, index) => (
            <li key={facts.id}>
              <button
                type="button"
                className="msearch-row"
                data-pick-module="true"
                data-cursor={index === cursor && searching ? "true" : undefined}
                aria-pressed={facts.id === selectedId}
                onClick={() => pick(facts.id)}
                onMouseEnter={() => setCursor(index)}
                title={facts.id}
              >
                <span className="msearch-name">{facts.label}</span>
                <span className="msearch-meta">
                  {LANE_SHORT[facts.lane]} · {facts.role} · used by {count(facts.importers)}
                </span>
                <span className="msearch-path">{facts.id}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
