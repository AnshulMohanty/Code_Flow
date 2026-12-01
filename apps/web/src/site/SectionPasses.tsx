import type { AnalysisResult } from "@codeflow/shared-types";
import { useEffect, useMemo, useRef, useState } from "react";
import { count } from "../lib/siteModel";
import { prefersReducedMotion } from "../lib/motion";
import { buildPassLayout, type PassFacts, type PassLayout } from "./passesLayout";

/**
 * "SIX PASSES, THEN IT SPEAKS" — the pipeline, played on the reader's scroll.
 *
 * The section is pinned while it scrolls past; scroll progress drives one real analysis through the
 * six stages: files arrive in clone order, grow by their size as they are parsed, gain their real
 * import edges, then move into the dependency map (most depended-on at the centre), and finally the
 * map is labelled and becomes explorable. Every dot is a file of that analysis and every line one of
 * its imports.
 *
 * Under reduced motion nothing is pinned or moving: the finished map is drawn once and the stage list
 * switches the picture to any stage on click.
 */

export interface SectionPassesProps {
  result: AnalysisResult | null;
  /** Which analysis this is, for the caption ("pre-computed demo" or "your last run"). */
  label: string | null;
}

interface Stage {
  name: string;
  does: string;
  fact(facts: PassFacts): string;
}

const STAGES: Stage[] = [
  {
    name: "Clone",
    does: "Every file, at one commit.",
    fact: (f) => `${count(f.files)} files${f.shortSha ? ` at ${f.shortSha}` : ""}`,
  },
  {
    name: "Parse",
    does: "Functions, classes and imports, read from the syntax tree.",
    fact: (f) => (f.symbols !== null ? `${count(f.symbols)} symbols in ${count(f.sourceFiles)} source files` : `${count(f.sourceFiles)} source files`),
  },
  {
    name: "Resolve",
    does: "Each import becomes an edge to the file it really loads.",
    fact: (f) => `${count(f.edges)} file-to-file edges · ${count(f.unresolved)} unresolved`,
  },
  {
    name: "Rank",
    does: "Files move by how much code depends on them — the load-bearing ones to the centre.",
    fact: (f) => (f.topLabel ? `${f.topLabel} reaches ${count(f.topBlast)} files` : "no imports to rank"),
  },
  {
    name: "Index",
    does: "Source and docs (the dashed files) are split into searchable pieces. Needs an AI key.",
    fact: (f) => (f.chunks !== null ? `${count(f.chunks)} pieces indexed` : "skipped here — this map was made offline, with no key"),
  },
  {
    name: "Answer",
    does: "Answers may cite only pieces that were actually retrieved.",
    fact: (f) => (f.guideSteps !== null ? `a ${f.guideSteps}-step reading guide, every step a real file` : "skipped here too — so nothing on this page is generated"),
  },
];

const AREA_HUES = ["#8C4038", "#41626A", "#6B5B45", "#75505C", "#37484F", "#4F4A38", "#5C4E40", "#42504A"];

export function SectionPasses({ result, label }: SectionPassesProps) {
  const layout = useMemo(() => (result ? buildPassLayout(result) : null), [result]);
  const sectionRef = useRef<HTMLElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const progressRef = useRef(0);
  const [still, setStill] = useState(true);
  const [stage, setStage] = useState(0);
  const [focus, setFocus] = useState<{ label: string; detail: string } | null>(null);
  const engineRef = useRef<ReturnType<typeof createEngine> | null>(null);

  useEffect(() => setStill(prefersReducedMotion()), []);

  // Scroll → progress (0..6), one read per frame.
  useEffect(() => {
    if (still) {
      progressRef.current = 6;
      setStage(5);
      engineRef.current?.draw();
      return;
    }
    let frame = 0;
    const measure = () => {
      frame = 0;
      const section = sectionRef.current;
      if (!section) return;
      const rect = section.getBoundingClientRect();
      const travel = Math.max(1, rect.height - window.innerHeight);
      const p = Math.max(0, Math.min(1, -rect.top / travel)) * 6;
      if (Math.abs(p - progressRef.current) > 0.001) {
        progressRef.current = p;
        engineRef.current?.draw();
        setStage(Math.min(5, Math.floor(p)));
      }
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    measure();
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [still]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !layout) return;
    if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const engine = createEngine(canvas, ctx, layout, () => progressRef.current, setFocus);
    engineRef.current = engine;
    engine.draw();
    return () => {
      engine.destroy();
      engineRef.current = null;
    };
  }, [layout]);

  const goTo = (index: number) => {
    if (still) {
      progressRef.current = index + 1;
      setStage(index);
      engineRef.current?.draw();
      return;
    }
    const section = sectionRef.current;
    if (!section) return;
    const top = section.getBoundingClientRect().top + window.scrollY;
    const travel = section.offsetHeight - window.innerHeight;
    window.scrollTo({ top: top + ((index + 0.6) / 6) * travel, behavior: "smooth" });
  };

  const facts = layout?.facts ?? null;

  return (
    <section className="lp-passes" id="how" ref={sectionRef} data-still={still}>
      <div className="lp-passes-pin">
        <div className="lp-passes-copy">
          <p className="lp-kicker">How it works</p>
          <h2 className="lp-h2">
            Six passes,
            <br />
            then it speaks.
          </h2>
          <p className="lp-lede lp-passes-lede">
            The map is built before a single word is said about it. {still ? "Pick a stage" : "Scroll"} to watch this
            repository being read.
          </p>
          <ol className="lp-stages">
            {STAGES.map((item, index) => (
              <li key={item.name} data-state={index < stage ? "done" : index === stage ? "active" : "todo"}>
                <button type="button" onClick={() => goTo(index)} aria-current={index === stage ? "step" : undefined}>
                  <span className="lp-stage-num">{String(index + 1).padStart(2, "0")}</span>
                  <span className="lp-stage-name">{item.name}</span>
                  <span className="lp-stage-does">{item.does}</span>
                  <span className="lp-stage-fact">{facts ? item.fact(facts) : "—"}</span>
                </button>
              </li>
            ))}
          </ol>
        </div>

        <figure className="lp-passes-figure">
          <div className="lp-passes-meter" aria-hidden="true">
            <span className="lp-passes-meter-num">{String(stage + 1).padStart(2, "0")}</span>
            <span className="lp-passes-meter-of">/ 06</span>
            <span className="lp-passes-meter-name">{STAGES[stage].name}</span>
          </div>
          <canvas ref={canvasRef} className="lp-passes-canvas" aria-hidden="true" />
          <figcaption className="lp-passes-caption">
            {focus ? (
              <>
                <strong>{focus.label}</strong> {focus.detail}
              </>
            ) : layout ? (
              <>
                Every dot is a file{label ? ` of ${label}` : ""}, every line one of its imports.{" "}
                <span className="lp-muted">{stage >= 3 ? "Hover or tap a file." : ""}</span>
              </>
            ) : (
              "Loading the map…"
            )}
          </figcaption>
          {/* The stage being shown, in words, for phones (the list is hidden there). */}
          <p className="lp-passes-now" aria-live="polite">
            <span className="lp-stage-name">{STAGES[stage].name}</span> — {facts ? STAGES[stage].fact(facts) : "—"}
          </p>
        </figure>
      </div>
    </section>
  );
}

function createEngine(
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  layout: PassLayout,
  progress: () => number,
  report: (focus: { label: string; detail: string } | null) => void,
) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  let W = 1;
  let H = 1;
  let hover = -1;
  let frame = 0;
  const neighbours = new Map<number, Set<number>>();
  for (const [from, to] of layout.edges) {
    if (!neighbours.has(from)) neighbours.set(from, new Set());
    if (!neighbours.has(to)) neighbours.set(to, new Set());
    neighbours.get(from)!.add(to);
    neighbours.get(to)!.add(from);
  }
  const dependents = new Map<number, number>();
  for (const [, to] of layout.edges) dependents.set(to, (dependents.get(to) ?? 0) + 1);

  const resize = () => {
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    W = rect.width;
    H = rect.height;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    return true;
  };

  const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const clamp = (t: number) => Math.max(0, Math.min(1, t));

  const positions = () => {
    const p = progress();
    const move = ease(clamp(p - 3));
    const scale = Math.min(W, H) * 0.46;
    return layout.nodes.map((node) => ({
      x: W / 2 + (node.gx + (node.rx - node.gx) * move) * scale,
      y: H / 2 + (node.gy + (node.ry - node.gy) * move) * scale,
    }));
  };

  const sizeOf = (index: number, p: number) => {
    const node = layout.nodes[index];
    // Dots shrink with the canvas, so a phone-sized map is not a solid blot.
    const k = Math.max(0.5, Math.min(1, Math.min(W, H) / 620));
    const base = 1.6 * Math.max(0.75, k);
    const byLoc = Math.min(5.5, 1.6 + Math.sqrt(node.loc) / 6) * k;
    const byBlast = Math.min(8.5, 1.8 + Math.sqrt(node.blast) * 0.48) * k;
    if (p < 1) return base;
    if (p < 3) return base + (byLoc - base) * clamp(p - 1);
    return byLoc + (byBlast - byLoc) * ease(clamp(p - 3));
  };

  function paint() {
    frame = 0;
    if (!resize()) return;
    const p = progress();
    const pos = positions();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const n = layout.nodes.length;
    const visibleCount = p < 1 ? Math.floor(n * clamp(p)) : n;
    const edgeCount = p < 2 ? 0 : p < 3 ? Math.floor(layout.edges.length * clamp(p - 2)) : layout.edges.length;
    const focus = p >= 3 && hover >= 0 ? hover : -1;
    const near = focus >= 0 ? neighbours.get(focus) ?? new Set<number>() : null;

    // Rings appear as the map forms.
    const rings = ease(clamp(p - 3));
    if (rings > 0) {
      ctx.strokeStyle = `rgba(22,18,15,${0.06 * rings})`;
      ctx.lineWidth = 1;
      for (const r of [0.12, 0.29, 0.45, 0.61, 0.77, 0.95]) {
        ctx.beginPath();
        ctx.arc(W / 2, H / 2, r * Math.min(W, H) * 0.46, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    // Edges.
    ctx.lineWidth = 0.8;
    for (let k = 0; k < edgeCount; k++) {
      const [from, to] = layout.edges[k];
      const lit = focus >= 0 && (from === focus || to === focus);
      ctx.strokeStyle = lit ? "rgba(124,45,42,0.85)" : focus >= 0 ? "rgba(22,18,15,0.035)" : p < 3 ? "rgba(22,18,15,0.08)" : "rgba(22,18,15,0.11)";
      ctx.lineWidth = lit ? 1.4 : 0.8;
      const a = pos[from];
      const b = pos[to];
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      if (p > 3) {
        // Bundled toward the centre once the map has formed, so it reads as one system.
        const cx = W / 2 + ((a.x + b.x) / 2 - W / 2) * 0.6;
        const cy = H / 2 + ((a.y + b.y) / 2 - H / 2) * 0.6;
        ctx.quadraticCurveTo(cx, cy, b.x, b.y);
      } else {
        ctx.lineTo(b.x, b.y);
      }
      ctx.stroke();
    }

    // Files.
    const colour = clamp(p - 1);
    // The "would be indexed" outlines belong to the Index stage; they fade as the map finishes.
    const indexRing = p < 4 ? 0 : p < 5 ? clamp(p - 4) : 1 - clamp(p - 5) * 0.85;
    for (let i = 0; i < visibleCount; i++) {
      const node = layout.nodes[i];
      const size = sizeOf(i, p);
      const dim = focus >= 0 && i !== focus && !near!.has(i);
      ctx.globalAlpha = dim ? 0.18 : 1;
      ctx.beginPath();
      ctx.arc(pos[i].x, pos[i].y, size, 0, Math.PI * 2);
      ctx.fillStyle = i === focus ? "#7C2D2A" : colour < 1 ? mix("#B8AE9F", AREA_HUES[node.areaIndex % AREA_HUES.length], colour) : AREA_HUES[node.areaIndex % AREA_HUES.length];
      ctx.fill();
      if (indexRing > 0 && (node.role === "source" || node.role === "docs")) {
        ctx.setLineDash([1.5, 2]);
        ctx.strokeStyle = `rgba(124,45,42,${0.4 * indexRing})`;
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.arc(pos[i].x, pos[i].y, size + 2, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }
    ctx.globalAlpha = 1;

    // Labels: the most depended-on files once the map is built, and the focus with its neighbours.
    const labelAlpha = clamp(p - 5);
    const labels: number[] = [];
    if (focus >= 0) labels.push(focus, ...[...near!].sort((a, b) => layout.nodes[b].blast - layout.nodes[a].blast).slice(0, 6));
    else if (labelAlpha > 0) labels.push(...layout.labelled);
    ctx.font = '11px "Martian Mono", ui-monospace, monospace';
    ctx.textBaseline = "middle";
    const placed: Array<{ x: number; y: number; w: number }> = [];
    for (const index of labels) {
      const text = layout.nodes[index].label;
      const w = ctx.measureText(text).width;
      const right = pos[index].x >= W / 2;
      let x = right ? pos[index].x + sizeOf(index, p) + 6 : pos[index].x - sizeOf(index, p) - 6 - w;
      x = Math.max(4, Math.min(W - w - 4, x));
      const y = pos[index].y;
      if (placed.some((box) => x < box.x + box.w + 6 && x + w + 6 > box.x && Math.abs(y - box.y) < 14)) continue;
      placed.push({ x, y, w });
      ctx.globalAlpha = focus >= 0 ? 1 : labelAlpha;
      ctx.fillStyle = "rgba(242,237,227,0.9)";
      ctx.fillRect(x - 3, y - 8, w + 6, 16);
      ctx.fillStyle = index === focus ? "#7C2D2A" : "rgba(22,18,15,0.78)";
      ctx.fillText(text, x, y);
    }
    ctx.globalAlpha = 1;
  }

  const draw = () => {
    if (!frame) frame = requestAnimationFrame(paint);
  };

  const pick = (clientX: number, clientY: number) => {
    if (progress() < 3) return -1;
    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const pos = positions();
    let best = -1;
    let bestDistance = Infinity;
    for (let i = 0; i < pos.length; i++) {
      const d = Math.hypot(pos[i].x - x, pos[i].y - y);
      if (d < bestDistance) {
        bestDistance = d;
        best = i;
      }
    }
    return bestDistance <= 14 ? best : -1;
  };

  const setHover = (index: number) => {
    if (index === hover) return;
    hover = index;
    canvas.style.cursor = index >= 0 ? "pointer" : "default";
    if (index < 0) {
      report(null);
    } else {
      const node = layout.nodes[index];
      const direct = dependents.get(index) ?? 0;
      report({
        label: node.label,
        detail:
          node.blast > 0
            ? `— ${count(node.blast)} file${node.blast === 1 ? "" : "s"} depend on it (${count(direct)} directly).`
            : node.degree > 0
              ? "— nothing depends on it; it only imports."
              : "— no imports either way.",
      });
    }
    draw();
  };

  const onMove = (event: PointerEvent) => {
    if (event.pointerType === "mouse") setHover(pick(event.clientX, event.clientY));
  };
  const onLeave = (event: PointerEvent) => {
    if (event.pointerType === "mouse") setHover(-1);
  };
  const onTap = (event: PointerEvent) => {
    if (event.pointerType === "mouse") return;
    const index = pick(event.clientX, event.clientY);
    setHover(index === hover ? -1 : index);
  };
  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerleave", onLeave);
  canvas.addEventListener("pointerup", onTap);
  const resizeObserver = typeof ResizeObserver !== "undefined" ? new ResizeObserver(draw) : null;
  resizeObserver?.observe(canvas);
  void document.fonts?.ready.then(draw);

  return {
    draw,
    destroy() {
      if (frame) cancelAnimationFrame(frame);
      resizeObserver?.disconnect();
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerleave", onLeave);
      canvas.removeEventListener("pointerup", onTap);
    },
  };
}

function mix(a: string, b: string, t: number): string {
  const pa = parseInt(a.slice(1), 16);
  const pb = parseInt(b.slice(1), 16);
  const ch = (shift: number) => Math.round(((pa >> shift) & 255) + ((((pb >> shift) & 255) - ((pa >> shift) & 255)) * t));
  return `rgb(${ch(16)},${ch(8)},${ch(0)})`;
}
