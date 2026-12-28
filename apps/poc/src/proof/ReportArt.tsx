/**
 * The machine's signed report itself, one dot for each of its 5,010 bytes: the higher the byte, the bigger the dot. It fills
 * in as it is read. One light falls on it, and goes to the bytes a check looks at. Bytes that failed are red.
 */
import { useEffect, useRef } from "react";

/** 71 by 71 holds them all */
const SIDE = 71;
/** how long it takes to fill in, and for the light to move, in ms */
const FILL = 1100;
const MOVE = 700;
/** brightness is drawn in this many steps, so the dots go out in a few fills instead of thousands */
const STEPS = 14;

type Range = readonly [number, number];
/** where the light is, both 0 to 1, and how far it reaches */
type Light = [x: number, y: number, reach: number];
/** more bytes than this are most of it: they are lit by the light alone, or it would be one white block */
const MOST = 1000;
const REST: Light = [0.74, 0.2, 0.62];
function lightOn(marks: readonly Range[] | null): Light {
  if (!marks) return REST;
  const n = marks.reduce((a, [, len]) => a + len, 0);
  // most of the report: from above, over all of it
  if (n > MOST) return [0.7, 0.34, 0.6];
  let y = 0;
  for (const [a, len] of marks) y += (len * (a + len / 2)) / SIDE / SIDE;
  const [a, len] = marks[0] ?? [0, 0];
  return [n > SIDE / 2 ? 0.5 : ((a + len / 2) % SIDE) / SIDE, y / n, 0.34];
}
/** Each part of the report has bytes of its own kind (the certificates are text), so each is spread over the whole range */
function spread(bytes: Uint8Array): Float32Array {
  const out = new Float32Array(bytes.length);
  for (const [a, b] of [
    [0, 1258],
    [1258, 4940],
    [4940, bytes.length],
  ] as const) {
    const part = bytes.subarray(a, b);
    const low = part.reduce((m, x) => Math.min(m, x), 255);
    const high = part.reduce((m, x) => Math.max(m, x), 1);
    for (let i = 0; i < part.length; i++)
      out[a + i] = ((part[i] ?? 0) - low) / Math.max(1, high - low);
  }
  return out;
}
const ease = (x: number) => 1 - (1 - Math.min(1, Math.max(0, x))) ** 3;

export function ReportArt({
  bytes,
  marks,
  bad,
}: {
  bytes: Uint8Array | null;
  /** the bytes to light; null = all alike */
  marks: readonly Range[] | null;
  bad: boolean;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const now = useRef({ bytes, marks, bad, filled: 0, moved: 0, wake: () => {} });
  const n = now.current;
  if (n.bytes !== bytes) Object.assign(n, { bytes, filled: 0 });
  if (n.marks !== marks) Object.assign(n, { marks, moved: 0 });
  n.bad = bad;
  useEffect(() => now.current.wake(), [bytes, marks, bad]);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const css = getComputedStyle(canvas);
    const paper = css.color;
    const red = css.getPropertyValue("--sell");
    let raf = 0;
    let at: Light = lightOn(n.marks);
    let from = at;
    let size: Float32Array | null = null;
    let of: Uint8Array | null = null;
    const draw = (ms: number): void => {
      raf = 0;
      if (!n.filled) n.filled = ms;
      if (!n.moved) {
        n.moved = ms;
        from = at;
      }
      if (of !== n.bytes) {
        of = n.bytes;
        size = of && spread(of);
      }
      const fill = calm ? 1 : (ms - n.filled) / FILL;
      const move = calm ? 1 : ease((ms - n.moved) / MOVE);
      const to = lightOn(n.marks);
      at = from.map((x, i) => x + ((to[i] ?? 0) - x) * move) as Light;
      const [lx, ly, reach] = at;
      const W = canvas.width;
      const pitch = W / SIDE;
      const paths = Array.from({ length: STEPS * 2 }, () => new Path2D());
      const all = (n.marks ?? []).reduce((a, [, len]) => a + len, 0) > MOST;
      const picked = new Uint8Array(SIDE * SIDE);
      for (const [a, len] of n.marks ?? []) picked.fill(1, a, a + len);
      const total = size?.length ?? SIDE * SIDE;
      for (let i = 0; i < total; i++) {
        const cx = ((i % SIDE) + 0.5) / SIDE;
        const cy = (Math.floor(i / SIDE) + 0.5) / SIDE;
        // it is read from the first byte to the last, with a soft edge
        const seen = size ? ease((calm ? 2 : fill) * 1.4 - i / total) : 0;
        const byte = size?.[i] ?? 0;
        const near = Math.exp(-(((cx - lx) ** 2 + (cy - ly) ** 2) / reach ** 2) * 1.6);
        const on = picked[i] === 1;
        const glow = !on ? near * (n.marks ? 0.6 : 0.95) : all ? near : 0.62 + 0.38 * move;
        const v = Math.min(1, glow) * seen;
        const r =
          pitch *
          0.48 *
          Math.sqrt(0.03 + v * (on && !all ? 0.4 + 0.6 * byte : 0.1 + 0.9 * byte * byte));
        const step = Math.min(STEPS - 1, Math.floor(Math.max(0.12, v) * STEPS));
        const p = paths[step + (on && n.bad ? STEPS : 0)];
        p?.moveTo(cx * W + r, cy * W);
        p?.arc(cx * W, cy * W, r, 0, 7);
      }
      ctx.clearRect(0, 0, W, W);
      for (const [i, p] of paths.entries()) {
        ctx.fillStyle = i < STEPS ? paper : red;
        ctx.globalAlpha = ((i % STEPS) + 1) / STEPS;
        ctx.fill(p);
      }
      if (fill < 1.5 || move < 1) raf = requestAnimationFrame(draw);
    };
    n.wake = () => {
      if (!raf) raf = requestAnimationFrame(draw);
    };
    const fit = new ResizeObserver(() => {
      canvas.width = canvas.height = Math.round(
        canvas.clientWidth * (window.devicePixelRatio || 1),
      );
      n.wake();
    });
    fit.observe(canvas);
    return () => {
      cancelAnimationFrame(raf);
      n.wake = () => {};
      fit.disconnect();
    };
  }, [n]);
  return <canvas ref={ref} className="proof-art-report" aria-hidden="true" />;
}
