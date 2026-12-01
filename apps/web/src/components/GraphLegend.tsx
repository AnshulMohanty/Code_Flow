import { count } from "../lib/siteModel";

/** Areas named in the legend; the rest are counted, not named. */
const LEGEND_AREAS = 6;

/**
 * What the Explore map's position, lines and colours mean (2026-12-02). Passed to RadialGraph as its
 * `footer`, so the landing page — which shares that component — does not ship it.
 */
export function GraphLegend({ list, hueOf }: { list: ReadonlyArray<readonly [string, number]>; hueOf(area: string): string }) {
  return (
    <div className="graph-legend">
      <span className="graph-legend-item">
        <span className="graph-legend-dot" aria-hidden="true" />
        closer to the centre, bigger = more files import it
      </span>
      <span className="graph-legend-item">
        <span className="graph-legend-line" aria-hidden="true" />a line = one file imports the other
      </span>
      {list.slice(0, LEGEND_AREAS).map(([area, drawn]) => (
        <span className="graph-legend-item" key={area}>
          <span className="graph-legend-swatch" style={{ background: hueOf(area) }} aria-hidden="true" />
          {area}
          <span className="graph-legend-count">{count(drawn)}</span>
        </span>
      ))}
      {list.length > LEGEND_AREAS ? (
        <span className="graph-legend-item graph-legend-more">+{count(list.length - LEGEND_AREAS)} more areas</span>
      ) : null}
    </div>
  );
}
