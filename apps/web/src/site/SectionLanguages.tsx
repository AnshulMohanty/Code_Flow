import { useState } from "react";
import { useReveal } from "../lib/motion";
import { count } from "../lib/siteModel";
import { IMPORTS_SCORED, LANGUAGE_SCORES, languageTotals, REPOSITORIES_SCORED, SCORES_SOURCE } from "./measured";

/**
 * CHECKED AGAINST EACH LANGUAGE'S OWN COMPILER — the languages CodeFlow parses, each with the
 * toolchain its import graph is scored against and the measured result (README.md). It replaces a
 * scrolling ribbon of language names: a name says a language is "supported"; a score says how well.
 */

/** As README.md prints them: "100%", otherwise two decimals ("99.90%"). */
const pct = (value: number) => (value === 100 ? "100%" : `${value.toFixed(2)}%`);

export function SectionLanguages() {
  const [open, setOpen] = useState(LANGUAGE_SCORES[0].id);
  const reveal = useReveal<HTMLDivElement>({ threshold: 0.15 });
  const active = LANGUAGE_SCORES.find((language) => language.id === open) ?? LANGUAGE_SCORES[0];
  const biggest = Math.max(...active.repos.map((repo) => repo.imports));
  return (
    <section className="lp-langs" id="languages" aria-labelledby="lp-langs-title">
      <div className="lp-shell">
        <div className="lp-langs-head">
          <h2 className="lp-h3" id="lp-langs-title">
            Checked against each language&rsquo;s own compiler.
          </h2>
          <p className="lp-lede">
            {REPOSITORIES_SCORED} open-source repositories, {count(IMPORTS_SCORED)} imports. Each one CodeFlow resolved was
            compared with what the language&rsquo;s own toolchain resolves.
          </p>
        </div>

        <div className="lp-langs-grid" ref={reveal.ref} data-revealed={reveal.revealed} role="tablist" aria-label="Languages">
          {LANGUAGE_SCORES.map((language, index) => {
            const totals = languageTotals(language);
            return (
              <button
                key={language.id}
                type="button"
                role="tab"
                aria-selected={language.id === open}
                aria-controls="lp-langs-panel"
                className="lp-lang"
                style={{ transitionDelay: `${index * 60}ms` }}
                onClick={() => setOpen(language.id)}
              >
                <span className="lp-lang-name">{language.name}</span>
                <span className="lp-lang-vs">vs {language.versus}</span>
                <span className="lp-lang-big">{pct(totals.minPrecision)}</span>
                <span className="lp-lang-small">precision, worst of {language.repos.length} repos</span>
                {/* One bar per repository, by how many imports it has (square root, so the small ones show). */}
                <span className="lp-lang-bars" aria-hidden="true">
                  {language.repos.map((repo) => (
                    <span
                      key={repo.repo}
                      style={{ ["--fill" as string]: `${Math.max(8, Math.sqrt(repo.imports / Math.max(...language.repos.map((r) => r.imports))) * 100)}%` }}
                    />
                  ))}
                </span>
              </button>
            );
          })}
        </div>

        <div className="lp-langs-panel" id="lp-langs-panel" role="tabpanel" aria-label={`${active.name} repositories`}>
          <table className="lp-langs-table">
            <thead>
              <tr>
                <th scope="col">Repository</th>
                <th scope="col">Imports</th>
                <th scope="col">Precision</th>
                <th scope="col">Recall</th>
              </tr>
            </thead>
            <tbody>
              {active.repos.map((repo) => (
                <tr key={repo.repo}>
                  <th scope="row">{repo.repo}</th>
                  <td>
                    <span className="lp-langs-volume" style={{ ["--w" as string]: `${Math.max(2, (repo.imports / biggest) * 100)}%` }} />
                    {count(repo.imports)}
                  </td>
                  <td>{pct(repo.precision)}</td>
                  <td>{pct(repo.recall)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="lp-source">{SCORES_SOURCE}</p>
        </div>
      </div>
    </section>
  );
}
