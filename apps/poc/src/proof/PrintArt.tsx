/** Two fingerprints, one over the other, a dot for each of its characters: alike, the rows are the same; where they part, both are red. */
import { useEffect, useRef } from "react";

const ROW = 15;
/** the longest print, so both kinds are drawn as fine */
const MOST = 96;
/** a print that is not there: as long as the shorter kind, all of it faint */
const NONE = Array.from({ length: 64 }, () => 0);
export function PrintArt({ one, two }: { one: string; two: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const css = getComputedStyle(canvas);
    const rows = [one, two].map((h) => (h ? [...h].map((x) => Number.parseInt(x, 16) / 15) : NONE));
    const both = one !== "" && two !== "";
    const draw = () => {
      const dpr = window.devicePixelRatio || 1;
      const W = canvas.clientWidth;
      canvas.width = Math.round(W * dpr);
      canvas.height = ROW * 2 * dpr;
      ctx.scale(dpr, dpr);
      const pitch = W / MOST;
      for (const [j, row] of rows.entries())
        for (const [i, v] of row.entries()) {
          ctx.fillStyle =
            !both || rows[0]?.[i] === rows[1]?.[i] ? css.color : css.getPropertyValue("--sell");
          ctx.globalAlpha = 0.3 + 0.7 * v;
          ctx.beginPath();
          ctx.arc(
            (i + 0.5) * pitch,
            (j + 0.5) * ROW,
            pitch * 0.48 * Math.sqrt(0.1 + 0.9 * v),
            0,
            7,
          );
          ctx.fill();
        }
    };
    const fit = new ResizeObserver(draw);
    fit.observe(canvas);
    return () => fit.disconnect();
  }, [one, two]);
  return <canvas ref={ref} className="proof-art-print" style={{ height: ROW * 2 }} aria-hidden="true" />;
}
