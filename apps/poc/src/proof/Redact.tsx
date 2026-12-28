/** A value that dissolves into dots when it can't be seen: its own letters turn to dots first, then spread out until nothing is left to read. */
import { type ReactNode, useEffect, useRef } from "react";

const PITCH = 4;
const MS = 620;
const TALL = 28;
/** the same scatter each time, so a hidden value rests still */
const noise = (i: number) => {
  const x = Math.sin(i * 127.1) * 43758.5453;
  return x - Math.floor(x);
};
const mix = (a: number, b: number, t: number) => a + (b - a) * Math.min(1, Math.max(0, t));

export function Redact({
  text,
  hidden,
  delay = 0,
  children,
}: {
  text: string;
  hidden: boolean;
  /** ms before it goes, so the fields go one after the other */
  delay?: number;
  children?: ReactNode;
}) {
  const box = useRef<HTMLSpanElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const at = useRef(hidden ? 1 : 0);
  useEffect(() => {
    const c = canvas.current;
    const ctx = c?.getContext("2d");
    const words = box.current;
    if (!c || !ctx || !words) return;
    const W = c.clientWidth;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(W * dpr);
    c.height = Math.round(TALL * dpr);
    const cols = Math.floor(W / PITCH);
    // on a card that is not on screen there is nothing to draw
    if (cols < 1) return;
    const rows = Math.floor(TALL / PITCH);
    // how much ink of the letters is under each dot
    const css = getComputedStyle(words);
    const ink = new OffscreenCanvas(cols * PITCH, rows * PITCH).getContext("2d", {
      willReadFrequently: true,
    });
    if (!ink) return;
    ink.font = `${css.fontWeight} ${css.fontSize} ${css.fontFamily}`;
    ink.textBaseline = "middle";
    ink.fillText(text, 0, (rows * PITCH) / 2);
    const px = ink.getImageData(0, 0, cols * PITCH, rows * PITCH).data;
    const cover = Array.from({ length: cols * rows }, (_, i) => {
      let sum = 0;
      for (let y = 0; y < PITCH; y++)
        for (let x = 0; x < PITCH; x++)
          sum +=
            px[
              ((Math.floor(i / cols) * PITCH + y) * cols * PITCH + (i % cols) * PITCH + x) * 4 + 3
            ] ?? 0;
      return sum / 255 / PITCH / PITCH;
    });
    const color = css.color;
    const draw = (t: number) => {
      at.current = t;
      words.style.opacity = String(1 - Math.min(1, t * 4));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, TALL);
      if (t <= 0) return;
      ctx.fillStyle = color;
      ctx.globalAlpha = Math.min(1, t * 5) * mix(1, 0.42, (t - 0.25) / 0.75);
      ctx.beginPath();
      for (let i = 0; i < cols * rows; i++) {
        // it spreads from the first letter to the last
        const go = (t - 0.15 - 0.35 * ((i % cols) / cols)) / 0.5;
        const v = mix(cover[i] ?? 0, 0.1 + 0.5 * noise(i), go);
        if (v < 0.03) continue;
        const r = PITCH * 0.46 * Math.sqrt(Math.min(1, v));
        const x = ((i % cols) + 0.5) * PITCH;
        const y = (Math.floor(i / cols) + 0.5) * PITCH;
        ctx.moveTo(x + r, y);
        ctx.arc(x, y, r, 0, 7);
      }
      ctx.fill();
    };
    const from = at.current;
    const to = hidden ? 1 : 0;
    if (from === to || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      draw(to);
      return;
    }
    let raf = 0;
    const start = performance.now() + delay;
    const step = (now: number) => {
      const x = Math.min(1, Math.max(0, (now - start) / MS));
      draw(mix(from, to, x < 0.5 ? 2 * x * x : 1 - (2 - 2 * x) ** 2 / 2));
      if (x < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [text, hidden, delay]);
  return (
    <span className="redact">
      <span ref={box} className="redact-words" aria-hidden={hidden} inert={hidden}>
        {children ?? text}
      </span>
      <canvas ref={canvas} aria-hidden="true" />
      {hidden && <span className="redact-said">Not visible</span>}
    </span>
  );
}
