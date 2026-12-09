/**
 * Official UNRLZD Direction A share-card casts (ported from apps/terminal/src/components/share/cast.ts).
 * 16 meme figures + 12 original UNRLZD crew figures, each a dot map under /share-art/ (9 px pitch).
 * Fetched on demand only when the Share modal opens or a character tile is picked.
 */
import { type DotMap, type Figure, PITCH, loadMap } from "./plate.js";

export type CastSet = "memes" | "anime";
export type Mood = "win" | "loss" | "flat";

export interface CastMember {
  readonly id: string;
  readonly name: string;
  /** memes: the result mood it fits; crew: its subtitle */
  readonly note: string;
  /** picture edges that cut the figure: l r t b */
  readonly bleed: string;
}

const m = (id: string, name: string, note: Mood, bleed: string): CastMember => ({
  id,
  name,
  note,
  bleed,
});

const a = (id: string, name: string, note: string, bleed: string): CastMember => ({
  id,
  name,
  note,
  bleed,
});

export const MEMES: readonly CastMember[] = [
  m("m01", "Gigachad", "win", "rb"),
  m("m02", "Absolute Cinema", "win", "lrb"),
  m("m03", "Stonks", "win", "b"),
  m("m04", "Swole Doge", "win", ""),
  m("m05", "Laser eyes", "win", "lb"),
  m("m06", "Spliff", "win", "rtb"),
  m("m07", "Wow", "win", "b"),
  m("m08", "Doge", "win", "rb"),
  m("m09", "Dump it", "loss", "rb"),
  m("m10", "Keep digging", "loss", ""),
  m("m11", "Give up", "loss", ""),
  m("m12", "Pink wojak", "loss", ""),
  m("m13", "Harold", "loss", "b"),
  m("m14", "Cheems", "loss", ""),
  m("m15", "SBF", "loss", "lrtb"),
  m("m16", "Waiting skeleton", "flat", ""),
];

export const CREW: readonly CastMember[] = [
  a("a01", "Vesper", "Perfect entry", "lb"),
  a("a02", "Don Toro", "Whale", "lrb"),
  a("a03", "Ronin", "Diamond hands", "tb"),
  a("a04", "Kaze", "Send it", "rb"),
  a("a05", "Mochi", "All in", "rb"),
  a("a06", "Toast", "Cooked", "rb"),
  a("a07", "Ame", "Cope", "rb"),
  a("a08", "Mira", "Smart money", "lrtb"),
  a("a09", "Taka", "Up only", "lrb"),
  a("a10", "Oba", "OG", "b"),
  a("a11", "Juno", "We're back", "b"),
  a("a12", "Kenta", "Paper hands", "b"),
];

export const castOf = (set: CastSet): readonly CastMember[] => (set === "memes" ? MEMES : CREW);

export const NONE = "none";

export const mapSrc = (set: CastSet, id: string): string => `/share-art/${set}/${id}.png`;
export const thumbSrc = (set: CastSet, id: string): string => `/share-art/${set}/${id}-thumb.png`;

/** The label of a pick: the meme's name; the crew's "Name · Subtitle". */
export function pickLabel(set: CastSet, id: string): string {
  const c = castOf(set).find((x) => x.id === id);
  return c ? (set === "anime" ? `${c.name} · ${c.note}` : c.name) : "None";
}

/** The result's mood: under 1% either way is flat. */
export const moodOf = (pnlPct: number): Mood =>
  Math.abs(pnlPct) < 1 ? "flat" : pnlPct > 0 ? "win" : "loss";

/** First open picks the meme that fits the result (win -> Gigachad, loss -> Dump it, flat -> Waiting skeleton). */
export const defaultMeme = (pnlPct: number): string =>
  (MEMES.find((x) => x.note === moodOf(pnlPct)) ?? MEMES[0]!).id;

const KEY = (set: CastSet) => `unrlzd.share.char.${set}`;
const SET_KEY = "unrlzd.share.castSet";

export function savedCastSet(): CastSet {
  try {
    const v = localStorage.getItem(SET_KEY);
    return v === "anime" ? "anime" : "memes";
  } catch {
    return "memes";
  }
}

export function saveCastSet(set: CastSet): void {
  try {
    localStorage.setItem(SET_KEY, set);
  } catch {
    // private mode / blocked storage
  }
}

export function savedPick(set: CastSet): string | null {
  try {
    const v = localStorage.getItem(KEY(set));
    return v === NONE || castOf(set).some((x) => x.id === v) ? v : null;
  } catch {
    return null;
  }
}

export function savePick(set: CastSet, id: string): void {
  try {
    localStorage.setItem(KEY(set), id);
  } catch {
    // private mode / blocked storage
  }
}

const figures = new Map<string, Promise<Figure | null>>();

/** A cast member's dot map with its bleed and pitch; null for None, unknown id, or fetch failure. */
export function loadFigure(set: CastSet, id: string): Promise<Figure | null> {
  if (id === NONE) return Promise.resolve(null);
  const row = castOf(set).find((x) => x.id === id);
  if (!row) return Promise.resolve(null);
  const k = `${set}/${id}`;
  let f = figures.get(k);
  if (!f) {
    f = loadMap(mapSrc(set, id)).then((map: DotMap | null) =>
      map ? { ...map, bleed: row.bleed, pitch: PITCH } : null,
    );
    void f.then((r) => r === null && figures.delete(k));
    figures.set(k, f);
  }
  return f;
}
