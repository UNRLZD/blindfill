/** The glass under a card: put <Pane /> first inside it. Nothing at all where glass is off (phones, no WebGL). */
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { nextBackdrop, readBackdrop, watchBackdrop } from "./backdrop.js";
import { GlassEngine } from "./glassEngine.js";

let engine: GlassEngine | null = null;
const listeners = new Set<() => void>();
const setEngine = (next: GlassEngine | null) => {
  engine = next;
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

/** a phone keeps solid cards: they fill the screen, so the light behind them would hardly show */
const WIDE = "(min-width: 640px)";

/** Mount once. Runs the picture and the glass while the window is wide enough, and marks the page, so both show. */
export function GlassHost() {
  const [wide, setWide] = useState(() => window.matchMedia(WIDE).matches);
  const wall = useRef<HTMLCanvasElement>(null);
  const backdrop = useSyncExternalStore(watchBackdrop, readBackdrop, readBackdrop);
  useEffect(() => {
    const mq = window.matchMedia(WIDE);
    const onChange = () => setWide(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  useLayoutEffect(() => {
    if (!wide) return;
    const made = GlassEngine.make();
    if (!made) return;
    const off = () => {
      delete document.documentElement.dataset.glass;
      delete document.documentElement.dataset.backdrop;
      setEngine(null);
    };
    made.onLost = off;
    document.documentElement.dataset.glass = "";
    setEngine(made);
    return () => {
      off();
      made.stop();
    };
  }, [wide]);
  // the page is black until the picture is in, and stays so when it cannot be had
  useEffect(() => {
    const on = engine;
    if (!wide || !on) return;
    let live = true;
    fetch(backdrop)
      .then((r) => r.blob())
      .then(createImageBitmap)
      .then((pic) => {
        if (live) {
          on.wall = wall.current;
          on.picture(pic);
          document.documentElement.dataset.backdrop = "";
        }
        pic.close();
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [wide, backdrop]);
  return wide ? <canvas ref={wall} data-wall="" aria-hidden="true" /> : null;
}

export function Pane() {
  const ref = useRef<HTMLCanvasElement>(null);
  const on = useSyncExternalStore(
    subscribe,
    () => engine,
    () => null,
  );
  useEffect(() => (on && ref.current ? on.add(ref.current) : undefined), [on]);
  return on ? <canvas ref={ref} data-pane="" aria-hidden="true" /> : null;
}

/** Swaps the picture behind the page; shown only where there is one (look.css). */
export function BackdropButton() {
  const backdrop = useSyncExternalStore(watchBackdrop, readBackdrop, readBackdrop);
  return (
    <button
      type="button"
      className="bg-switch"
      aria-label="Change background"
      title="Change background"
      data-testid="bg-switch"
      style={{ backgroundImage: `url("${backdrop}")` }}
      onClick={nextBackdrop}
    />
  );
}
