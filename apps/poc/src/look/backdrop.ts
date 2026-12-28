/** The two pictures behind the page, from a tablet up; the first is the one it opens with. The choice stays on this device. */
import prism from "./backdrops/prism.webp";
import smoke from "./backdrops/smoke.webp";

const PICTURES = [{ name: "prism", url: prism }, { name: "smoke", url: smoke }];
const KEY = "unrlzd:backdrop";
const listeners = new Set<() => void>();

const saved = (): number => {
  try {
    return PICTURES.findIndex((p) => p.name === localStorage.getItem(KEY));
  } catch {
    return -1;
  }
};
let at = Math.max(0, saved());

export const readBackdrop = (): string => PICTURES[at]!.url;
export const watchBackdrop = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};
export function nextBackdrop(): void {
  at = (at + 1) % PICTURES.length;
  try {
    localStorage.setItem(KEY, PICTURES[at]!.name);
  } catch {
    // no storage: the choice lasts until the page closes
  }
  for (const l of listeners) l();
}
