/**
 * An order's path as one field of light. It comes in low from the private side and closes on the enclave, which shows
 * nothing of its inside; on the public side another, brighter light starts at the enclave's own edge. One pulse goes across.
 */
import { useEffect, useRef } from "react";

const PITCH = 6;
/** one order from end to end, in ms: the four steps under it share it */
export const TRIP_MS = 6400;

const ease = (x: number) => {
  const v = Math.min(1, Math.max(0, x));
  return v * v * (3 - 2 * v);
};

export function PathArt() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const color = getComputedStyle(canvas).color;
    let raf = 0;
    const draw = (now: number) => {
      const W = canvas.clientWidth;
      const H = canvas.clientHeight;
      const k = canvas.width / (W || 1);
      ctx.setTransform(k, 0, 0, k, 0, 0);
      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = color;
      const cx = W / 2;
      const cy = H / 2;
      const a = Math.min(H * 0.27, W * 0.13);
      const corner = a * 0.28;
      const t = now / 1000;
      const pulse = calm ? 0.8 : (now % TRIP_MS) / TRIP_MS;
      const cols = Math.ceil(cx / PITCH);
      const rows = Math.ceil(cy / PITCH);
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, W, H);
      ctx.roundRect(cx - a - 3, cy - a - 3, a * 2 + 6, a * 2 + 6, corner + 3);
      ctx.clip("evenodd");
      for (let i = -cols; i <= cols; i++)
        for (let j = -rows; j <= rows; j++) {
          const x = i * PITCH;
          const y = j * PITCH;
          const out = x > 0;
          // from the private side's low light to the public side's, over the enclave's own width
          const open = ease((x / a + 1) / 2);
          // 0 at the enclave, 1 at the picture's side
          const far = Math.max(0, Math.abs(x) - a) / (cx - a);
          const wide = H * (out ? 0.1 + 0.4 * ease(far * 1.1) : 0.13 + 0.3 * ease(far));
          const body = Math.exp(-((y / wide) ** 2) * 1.5);
          const lane = 0.5 + 0.5 * Math.cos((y / wide) * 5.2 + Math.sin(far * 5 - t * 0.5) * 0.7);
          const run = 0.5 + 0.5 * Math.sin(far * 9 * (out ? -1 : 1) + t * 1.5 + y * 0.02);
          const near = Math.exp(-(((x / cx + 1) / 2 - pulse) ** 2) / 0.007);
          const side = 1 - ease((far - 0.7) / 0.3);
          const qx = Math.abs(x) - a + corner;
          const qy = Math.abs(y) - a + corner;
          const d =
            Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - corner;
          const rim = 0.7 * Math.exp(-Math.max(0, d) / (a * 0.22)) * (0.2 + 0.8 * open);
          const v =
            body *
              side *
              (0.4 + 0.6 * lane) *
              (0.8 + 0.2 * run) *
              (0.45 + 1.15 * near) *
              (0.4 + 0.6 * open) +
            rim * (0.45 + 0.55 * near);
          if (v < 0.006) continue;
          ctx.globalAlpha = Math.min(1, 0.1 + v * 1.15);
          ctx.beginPath();
          ctx.arc(cx + x, cy + y, PITCH * 0.47 * Math.sqrt(Math.min(1, v)), 0, 7);
          ctx.fill();
        }
      ctx.restore();
      const line = ctx.createLinearGradient(cx - a, 0, cx + a, 0);
      line.addColorStop(0, "transparent");
      line.addColorStop(1, color);
      ctx.globalAlpha = 0.8;
      ctx.strokeStyle = line;
      ctx.beginPath();
      ctx.roundRect(cx - a, cy - a, a * 2, a * 2, corner);
      ctx.stroke();
      ctx.globalAlpha = 1;
      if (!calm) raf = requestAnimationFrame(draw);
    };
    const fit = new ResizeObserver(() => {
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(canvas.clientWidth * dpr);
      canvas.height = Math.round(canvas.clientHeight * dpr);
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(draw);
    });
    fit.observe(canvas);
    return () => {
      cancelAnimationFrame(raf);
      fit.disconnect();
    };
  }, []);
  return <canvas ref={ref} className="proof-art-path" aria-hidden="true" />;
}
