/**
 * UNRLZD Direction A dot plate (ported from apps/terminal/src/components/share/plate.ts).
 * One dot lattice per card: 9px export pitch (3.6 card units at 2.5x = 1600x900),
 * round paper dots on #0a0a0a ink, no outline or halo.
 */

export const INK = "#0a0a0a";
export const PAPER_RGB = "244,244,242";
const R_MAX = 0.47;
const C_MIN = 0.06;
const EXPORT_PX = 2.5;
export const PITCH = 9 / EXPORT_PX;
const MAP_MAX = 256;

export interface DotMap {
  cols: number;
  rows: number;
  cover: Float32Array;
  dx: Float32Array;
  dy: Float32Array;
}

export interface Figure extends DotMap {
  bleed: string;
  pitch: number;
}

export function decodeMap(rgba: ArrayLike<number>, w: number, h: number): DotMap | null {
  if (!(w > 0 && h > 0 && w <= MAP_MAX && h <= MAP_MAX) || rgba.length < w * h * 4) return null;
  const n = w * h;
  const cover = new Float32Array(n);
  const dx = new Float32Array(n);
  const dy = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = rgba[i * 4] as number;
    cover[i] = v === 0 ? -1 : Math.min(1, Math.max(0, (Math.round(v / 15) - 1) / 15));
    if (v !== 0) {
      dx[i] = ((rgba[i * 4 + 1] as number) - 128) / 254;
      dy[i] = ((rgba[i * 4 + 2] as number) - 128) / 254;
    }
  }
  return { cols: w, rows: h, cover, dx, dy };
}

export async function loadMap(url: string): Promise<DotMap | null> {
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!(w > 0 && h > 0 && w <= MAP_MAX && h <= MAP_MAX)) return null;
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const x = c.getContext("2d", { willReadFrequently: true });
    if (!x) return null;
    x.drawImage(img, 0, 0);
    return decodeMap(x.getImageData(0, 0, w, h).data, w, h);
  } catch {
    return null;
  }
}

const clamp = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smooth = (a: number, b: number, v: number) => {
  const t = clamp((v - a) / (b - a));
  return t * t * (3 - 2 * t);
};

export interface PlateOptions {
  w: number;
  h: number;
  figure: Figure | null;
  cx: number;
}

export interface Plate {
  w: number;
  h: number;
  figure: Figure | null;
  p: number;
  ox: number;
  oy: number;
  cols: number;
  rows: number;
  coverAt(i: number, j: number): number;
  offAt(i: number, j: number): [number, number];
  figBox: { x: number; y: number; w: number; h: number } | null;
  light: { x: number; y: number };
}

export function placeFigure(o: PlateOptions): Plate {
  const { w, h, figure } = o;
  const p = figure?.pitch ?? PITCH;
  const figW = figure ? figure.cols * p : 0;
  const figH = figure ? figure.rows * p : 0;
  const fx0 = figure ? Math.min(w - 4 - figW, o.cx - figW / 2) : 0;
  const fy0 = figure ? (figure.bleed.includes("b") ? h - figH + p : h - 12 - figH) : 0;
  const ox = figure ? fx0 - Math.ceil(fx0 / p) * p : 0;
  const oy = figure ? fy0 - Math.ceil(fy0 / p) * p : 0;
  const ci0 = figure ? Math.round((fx0 - ox) / p) : 0;
  const rj0 = figure ? Math.round((fy0 - oy) / p) : 0;
  return {
    w,
    h,
    figure,
    p,
    ox,
    oy,
    cols: Math.ceil((w - ox) / p),
    rows: Math.ceil((h - oy) / p),
    coverAt(i, j) {
      if (!figure) return -1;
      const c = i - ci0;
      const r = j - rj0;
      if (c < 0 || r < 0 || c >= figure.cols || r >= figure.rows) return -1;
      return figure.cover[r * figure.cols + c] as number;
    },
    offAt(i, j) {
      if (!figure) return [0, 0];
      const k = (j - rj0) * figure.cols + (i - ci0);
      return [figure.dx[k] ?? 0, figure.dy[k] ?? 0];
    },
    figBox: figure ? { x: fx0, y: fy0, w: figW, h: figH } : null,
    light: figure ? { x: fx0 + figW / 2, y: fy0 + figH * 0.3 } : { x: w * 0.75, y: h * 0.45 },
  };
}

function dotBuckets() {
  const buckets = new Map<string, Path2D>();
  return {
    put(rgb: string, a: number, x: number, y: number, r: number) {
      if (a < 0.015 || r < 0.04) return;
      const k = `${rgb}|${Math.round(a * 50)}`;
      let b = buckets.get(k);
      if (!b) {
        b = new Path2D();
        buckets.set(k, b);
      }
      b.moveTo(x + r, y);
      b.arc(x, y, r, 0, Math.PI * 2);
    },
    fill(ctx: CanvasRenderingContext2D) {
      for (const [k, path] of buckets) {
        const [rgb, a] = k.split("|") as [string, string];
        ctx.fillStyle = `rgba(${rgb},${Number(a) / 50})`;
        ctx.fill(path);
      }
    },
  };
}

type Put = ReturnType<typeof dotBuckets>["put"];

function field(pl: Plate, put: Put, x: number, y: number) {
  const dx = x - pl.light.x;
  const dy = (y - pl.light.y) * 1.5;
  const g = Math.exp(-(dx * dx + dy * dy) / (0.3 * pl.w) ** 2);
  const quiet = 0.3 + 0.7 * smooth(250, 400, x);
  put(PAPER_RGB, (0.035 + 0.15 * g) * quiet, x, y, pl.p * (0.15 + 0.1 * g));
}

export function drawField(ctx: CanvasRenderingContext2D, pl: Plate) {
  const { p, ox, oy } = pl;
  const d = dotBuckets();
  for (let j = 0; j < pl.rows; j++)
    for (let i = 0; i < pl.cols; i++) {
      if (pl.coverAt(i, j) >= 0) continue;
      field(pl, d.put, ox + (i + 0.5) * p, oy + (j + 0.5) * p);
    }
  d.fill(ctx);
}

export function drawFigure(
  ctx: CanvasRenderingContext2D,
  pl: Plate,
  ink?: (x: number, y: number) => string,
) {
  if (!pl.figure) return;
  const { p, ox, oy, h } = pl;
  const L = pl.light;
  const mask = new Path2D();
  const d = dotBuckets();
  for (let j = 0; j < pl.rows; j++) {
    let run = -1;
    for (let i = 0; i <= pl.cols; i++) {
      const c = i < pl.cols ? pl.coverAt(i, j) : -1;
      if (c >= 0 && run < 0) run = i;
      if (c < 0 && run >= 0) {
        mask.rect(ox + run * p, oy + j * p - 0.15, (i - run) * p, p + 0.3);
        run = -1;
      }
      if (c < 0) continue;
      const x = ox + (i + 0.5) * p;
      const y = oy + (j + 0.5) * p;
      if (c >= C_MIN) {
        const lift = Math.exp(-((x - L.x) ** 2 + (y - L.y) ** 2) / (300 * 300));
        const fade = 1 - 0.55 * smooth(h - 46, h, y);
        const [ex, ey] = pl.offAt(i, j);
        d.put(
          ink ? ink(x, y) : PAPER_RGB,
          (0.78 + 0.22 * lift) * fade,
          x + ex * p,
          y + ey * p,
          p * (R_MAX - 0.06 + 0.06 * lift) * Math.sqrt(c),
        );
      } else field(pl, d.put, x, y);
    }
  }
  ctx.fillStyle = INK;
  ctx.fill(mask);
  d.fill(ctx);
}

export function vignette(
  ctx: CanvasRenderingContext2D,
  w: number,
  cx: number,
  cy: number,
  a = 0.55,
  inner = 0.3,
) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(1, 0.62);
  const R = w * 0.72;
  const g = ctx.createRadialGradient(0, 0, R * inner, 0, 0, R);
  g.addColorStop(0, "rgba(10,10,10,0)");
  g.addColorStop(1, `rgba(10,10,10,${a})`);
  ctx.fillStyle = g;
  ctx.fillRect(-w * 2, -w * 2, w * 4, w * 4);
  ctx.restore();
}
