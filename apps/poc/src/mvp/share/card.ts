/**
 * Official UNRLZD Direction A "Gallery" PnL share card renderer.
 * 640x360 card units rendered at 2.5x = 1600x900 crisp PNG export:
 * - Pure dot-matrix UNRLZD wordmark (exact crop at x=44.0, zero leading '$')
 * - Real circular token logo (fetched via /v1/logo-proxy with direct CORS fallback)
 * - Real chain SVG icon (no redundant chain text pill)
 * - Cap-hung Chivo Mono hero %
 * - Hairline price chart with B/S entry/exit markers
 * - confidential.unrlzd.near bottom-left signature
 */
import { logoProxyUrl } from "../../api.js";
import { LOGO, loadLogo } from "./brand.js";
import { type Figure, INK, PAPER_RGB, drawField, drawFigure, placeFigure, vignette } from "./plate.js";

export { LOGO, loadLogo };

export const CARD_W = 640;
export const CARD_H = 360;
export const CARD_SCALE = 2.5;
export const M = 44;

const UI = "'Schibsted Grotesk', system-ui, sans-serif";
const NUM = "'Chivo Mono', ui-monospace, monospace";
const ACC = "#50e397";
const ACC_RGB = "80,227,151";
const SELL = "#f16a6a";
const SELL_RGB = "241,106,106";
const TEXT_1 = "#f4f4f2";
const TEXT_2 = "#a3a3a3";
const TEXT_3 = "#6e6e6e";

const chainIconCache = new Map<string, Promise<HTMLImageElement | null>>();

export function loadLocalSvg(src: string): Promise<HTMLImageElement | null> {
  let p = chainIconCache.get(src);
  if (!p) {
    p = new Promise((res) => {
      const img = new Image();
      img.decoding = "async";
      img.onload = () => res(img);
      img.onerror = () => res(null);
      img.src = src;
    });
    chainIconCache.set(src, p);
  }
  return p;
}

export const CARD_FONTS = [
  `600 96px ${NUM}`,
  `600 64px ${NUM}`,
  `600 15px ${UI}`,
  `500 13px ${NUM}`,
  `500 9px ${UI}`,
  `400 10px ${NUM}`,
];

export interface ShareMark {
  readonly i: number;
  readonly side: "B" | "S";
}

export interface ShareStat {
  readonly label: string;
  readonly value: string;
}

export interface ShareCardView {
  readonly symbol: string;
  readonly pill: "OPEN" | "CLOSED";
  readonly up: boolean;
  readonly pct: string;
  readonly pnl: string | null;
  readonly pnlSub: string | null;
  readonly stats: readonly ShareStat[];
}

export interface CardAssets {
  readonly icon: CanvasImageSource | null;
  readonly chainIcon: CanvasImageSource | null;
  readonly path: readonly number[] | null;
  readonly marks: readonly ShareMark[];
  readonly figure: Figure | null;
  readonly logo: CanvasImageSource | null;
}

function symbolHue(sym: string): number {
  let h = 2166136261;
  for (let i = 0; i < sym.length; i++) {
    h ^= sym.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h) % 360;
}

function ellipsize(ctx: CanvasRenderingContext2D, text: string, max: number): string {
  if (ctx.measureText(text).width <= max) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(`${t}...`).width > max) t = t.slice(0, -1);
  return `${t}...`;
}

/** Draws pure dot-matrix "UNRLZD" (without '$') at 1:1 export pixels. */
export function drawLogo(
  ctx: CanvasRenderingContext2D,
  img: CanvasImageSource | null,
  x: number,
  y: number,
): void {
  if (!img) return;
  const px = Math.round(x * CARD_SCALE);
  const py = Math.round(y * CARD_SCALE - LOGO.topDotY);
  ctx.drawImage(
    img,
    LOGO.sx,
    0,
    LOGO.sw,
    LOGO.h,
    px / CARD_SCALE,
    py / CARD_SCALE,
    LOGO.sw / CARD_SCALE,
    LOGO.h / CARD_SCALE,
  );
}

const cap = (ctx: CanvasRenderingContext2D, font: string): number => {
  ctx.font = font;
  return ctx.measureText("H").actualBoundingBoxAscent;
};

/** Cap-hung hero % in Chivo Mono with centered sign, matching UNRLZD Direction A. */
export function drawHero(
  ctx: CanvasRenderingContext2D,
  s: string,
  x: number,
  y: number,
  size: number,
  maxW: number,
  color: string,
): void {
  const weight = 600;
  const track = -0.045;
  const pct = 0.52;
  const sg = 0.8;
  const sign = /^[+−-]/.test(s) ? s.slice(0, 1) : "";
  const hasPct = s.endsWith("%");
  const body = s.slice(sign.length, hasPct ? -1 : undefined);

  const lay = (n: number) => {
    ctx.letterSpacing = "0px";
    ctx.font = `${weight} ${n * sg}px ${NUM}`;
    const sw = sign ? ctx.measureText(sign).width + n * 0.03 : 0;
    ctx.font = `${weight} ${n}px ${NUM}`;
    ctx.letterSpacing = `${track}em`;
    const bw = ctx.measureText(body).width;
    ctx.letterSpacing = "0px";
    ctx.font = `${weight} ${n * pct}px ${NUM}`;
    const pw = hasPct ? ctx.measureText("%").width + n * 0.035 : 0;
    return { sw, bw, pw, w: sw + bw + pw };
  };

  let n = size;
  while (n > 30 && lay(n).w > maxW) n -= 1;
  const L = lay(n);
  const c1 = cap(ctx, `${weight} ${n}px ${NUM}`);

  ctx.fillStyle = color;
  ctx.font = `${weight} ${n * sg}px ${NUM}`;
  if (sign) ctx.fillText(sign, x, y - (c1 * (1 - sg)) / 2);
  ctx.font = `${weight} ${n}px ${NUM}`;
  ctx.letterSpacing = `${track}em`;
  ctx.fillText(body, x + L.sw, y);
  ctx.letterSpacing = "0px";
  if (hasPct) {
    const c2 = cap(ctx, `${weight} ${n * pct}px ${NUM}`);
    ctx.fillText("%", x + L.sw + L.bw + n * 0.035, y - c1 + c2);
  }
}

function pill(ctx: CanvasRenderingContext2D, text: string, x: number, yMid: number): number {
  const fs = 7;
  const h = 14;
  ctx.font = `600 ${fs}px ${UI}`;
  ctx.letterSpacing = "0.14em";
  const w = ctx.measureText(text).width - fs * 0.14 + 12;
  ctx.beginPath();
  ctx.roundRect(x + 0.3, yMid - h / 2 + 0.3, w - 0.6, h - 0.6, h / 2);
  ctx.strokeStyle = `rgba(${PAPER_RGB},0.26)`;
  ctx.lineWidth = 0.6;
  ctx.stroke();
  ctx.fillStyle = TEXT_2;
  ctx.fillText(text, x + 6, yMid + fs * 0.36);
  ctx.letterSpacing = "0px";
  return w;
}

function avatar(
  ctx: CanvasRenderingContext2D,
  sym: string,
  icon: CanvasImageSource | null,
  x: number,
  y: number,
  d: number,
) {
  const r = d / 2;
  ctx.save();
  ctx.beginPath();
  ctx.arc(x + r, y + r, r, 0, Math.PI * 2);
  ctx.clip();
  if (icon) {
    ctx.drawImage(icon, x, y, d, d);
  } else {
    const a = symbolHue(sym);
    const b = (a + 70) % 360;
    const g = ctx.createConicGradient((a * Math.PI) / 180 - Math.PI / 2, x + d * 0.35, y + d * 0.3);
    g.addColorStop(0, `hsl(${a}, 42%, 44%)`);
    g.addColorStop(1 / 3, `hsl(${b}, 32%, 24%)`);
    g.addColorStop(2 / 3, `hsl(${a}, 38%, 34%)`);
    g.addColorStop(1, `hsl(${a}, 42%, 44%)`);
    ctx.fillStyle = g;
    ctx.fillRect(x, y, d, d);
    ctx.fillStyle = TEXT_1;
    ctx.font = `700 ${d * 0.38}px ${NUM}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(sym.slice(0, 2).toUpperCase(), x + r, y + r + 0.5);
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
  }
  ctx.restore();
  ctx.beginPath();
  ctx.arc(x + r, y + r, r - 0.3, 0, Math.PI * 2);
  ctx.strokeStyle = `rgba(${PAPER_RGB},0.18)`;
  ctx.lineWidth = 0.6;
  ctx.stroke();
}

/** Token avatar + symbol + actual chain SVG logo + OPEN/CLOSED hairline pill (zero chain text pill). */
function tokenRow(
  ctx: CanvasRenderingContext2D,
  v: ShareCardView,
  icon: CanvasImageSource | null,
  chainIcon: CanvasImageSource | null,
  x: number,
  yMid: number,
) {
  const d = 21;
  const fs = 15;
  avatar(ctx, v.symbol, icon, x, yMid - d / 2, d);
  ctx.font = `600 ${fs}px ${UI}`;
  ctx.letterSpacing = "-0.01em";
  ctx.fillStyle = TEXT_1;
  const sx = x + d + 8;
  const sym = ellipsize(ctx, v.symbol, 130);
  ctx.fillText(sym, sx, yMid + cap(ctx, `600 ${fs}px ${UI}`) / 2);
  const sw = ctx.measureText(sym).width;
  ctx.letterSpacing = "0px";

  let cursorX = sx + sw + 8;
  if (chainIcon) {
    const cd = 14;
    ctx.save();
    ctx.beginPath();
    ctx.arc(cursorX + cd / 2, yMid, cd / 2, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(chainIcon, cursorX, yMid - cd / 2, cd, cd);
    ctx.restore();
    ctx.beginPath();
    ctx.arc(cursorX + cd / 2, yMid, cd / 2 - 0.3, 0, Math.PI * 2);
    ctx.strokeStyle = `rgba(${PAPER_RGB},0.22)`;
    ctx.lineWidth = 0.6;
    ctx.stroke();
    cursorX += cd + 7;
  }
  pill(ctx, v.pill, cursorX, yMid);
}

function amounts(ctx: CanvasRenderingContext2D, v: ShareCardView, x: number, y: number) {
  if (v.pnl === null) return;
  const fs = 13;
  ctx.font = `500 ${fs}px ${NUM}`;
  ctx.fillStyle = TEXT_1;
  ctx.fillText(v.pnl, x, y);
  if (v.pnlSub !== null) {
    const w = ctx.measureText(v.pnl).width;
    ctx.fillStyle = TEXT_3;
    ctx.fillText(v.pnlSub, x + w + fs * 0.85, y);
  }
}

function stats(ctx: CanvasRenderingContext2D, list: readonly ShareStat[], x: number, y: number) {
  let cx = x;
  for (const s of list) {
    ctx.font = `500 8.5px ${UI}`;
    ctx.letterSpacing = "0.02em";
    ctx.fillStyle = TEXT_3;
    ctx.fillText(s.label, cx, y);
    ctx.letterSpacing = "0px";
    ctx.font = `500 13px ${NUM}`;
    ctx.fillStyle = TEXT_1;
    ctx.fillText(s.value, cx, y + 15);
    cx += Math.max(84, ctx.measureText(s.value).width + 18);
  }
}

function site(ctx: CanvasRenderingContext2D, text: string, x: number, y: number) {
  ctx.font = `400 10px ${NUM}`;
  ctx.letterSpacing = "0.02em";
  ctx.fillStyle = TEXT_3;
  ctx.fillText(text, x, y);
  ctx.letterSpacing = "0px";
}

function hairChart(
  ctx: CanvasRenderingContext2D,
  path: readonly number[],
  marks: readonly ShareMark[],
  open: boolean,
  box: { x: number; y: number; w: number; h: number },
  col: string,
  rgb: string,
) {
  const mn = Math.min(...path);
  const mx = Math.max(...path);
  const span = mx - mn || 1;
  const X = (i: number) => box.x + (i / (path.length - 1)) * box.w;
  const Y = (v: number) => box.y + box.h - ((v - mn) / span) * box.h;
  const e = Y(path[0] as number);

  ctx.save();
  ctx.setLineDash([0.01, 3]);
  ctx.lineCap = "round";
  ctx.strokeStyle = `rgba(${PAPER_RGB},0.28)`;
  ctx.lineWidth = 0.9;
  ctx.beginPath();
  ctx.moveTo(box.x, e);
  ctx.lineTo(box.x + box.w, e);
  ctx.stroke();
  ctx.restore();

  ctx.beginPath();
  for (const [i, v] of path.entries()) {
    if (i) ctx.lineTo(X(i), Y(v));
    else ctx.moveTo(X(i), Y(v));
  }
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.strokeStyle = col;
  ctx.lineWidth = 1.3;
  ctx.stroke();

  for (const m of marks) {
    const x = X(m.i);
    const y = Y(path[m.i] as number);
    ctx.beginPath();
    ctx.arc(x, y, 5.6, 0, Math.PI * 2);
    ctx.fillStyle = INK;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(x, y, 4.6, 0, Math.PI * 2);
    ctx.fillStyle = m.side === "B" ? ACC : SELL;
    ctx.fill();
    ctx.font = `700 5.6px ${UI}`;
    ctx.fillStyle = INK;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(m.side, x, y + 0.3);
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
  }

  if (open) {
    const x = X(path.length - 1);
    const y = Y(path[path.length - 1] as number);
    ctx.beginPath();
    ctx.arc(x, y, 5.5, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(${rgb},0.22)`;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(x, y, 2.6, 0, Math.PI * 2);
    ctx.fillStyle = col;
    ctx.fill();
  }
}

export const LAYOUT = {
  logo: { x: M, y: 40 },
  token: { x: M, yMid: 88 },
  hero: { x: M - 3, y: 194, size: 92, maxW: 292 },
  amounts: { x: M, y: 222 },
  chart: { x: M + 2, y: 238, h: 24, maxRight: 300 },
  stats: { x: M, y: 284 },
  site: { x: M, y: CARD_H - 40 },
  figureCx: 476,
} as const;

export function drawTradeCard(ctx: CanvasRenderingContext2D, v: ShareCardView, a: CardAssets) {
  const col = v.up ? ACC : SELL;
  const rgb = v.up ? ACC_RGB : SELL_RGB;
  ctx.save();
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  ctx.fillStyle = INK;
  ctx.fillRect(0, 0, CARD_W, CARD_H);

  const pl = placeFigure({ w: CARD_W, h: CARD_H, figure: a.figure, cx: LAYOUT.figureCx });
  drawField(ctx, pl);
  drawFigure(ctx, pl);
  vignette(ctx, CARD_W, pl.light.x - 40, pl.light.y + 30);

  drawLogo(ctx, a.logo, LAYOUT.logo.x, LAYOUT.logo.y);
  tokenRow(ctx, v, a.icon, a.chainIcon, LAYOUT.token.x, LAYOUT.token.yMid);
  drawHero(ctx, v.pct, LAYOUT.hero.x, LAYOUT.hero.y, LAYOUT.hero.size, LAYOUT.hero.maxW, col);
  amounts(ctx, v, LAYOUT.amounts.x, LAYOUT.amounts.y);

  if (a.path && a.path.length >= 2) {
    const right = Math.min(LAYOUT.chart.maxRight, (pl.figBox?.x ?? 400) - 20);
    const marks = a.marks.filter((m) => m.i >= 0 && m.i < a.path!.length);
    hairChart(
      ctx,
      a.path,
      marks,
      v.pill === "OPEN",
      { x: LAYOUT.chart.x, y: LAYOUT.chart.y, w: Math.max(120, right - LAYOUT.chart.x), h: LAYOUT.chart.h },
      col,
      rgb,
    );
  }

  stats(ctx, v.stats, LAYOUT.stats.x, LAYOUT.stats.y);
  site(ctx, "confidential.unrlzd.near", LAYOUT.site.x, LAYOUT.site.y);
  ctx.restore();
}

export function canvasPng(c: HTMLCanvasElement): Promise<Blob> {
  return new Promise((res, rej) =>
    c.toBlob((b) => (b ? res(b) : rej(new Error("Could not render PNG"))), "image/png"),
  );
}

async function fetchAsUntaintedImage(url: string): Promise<HTMLImageElement | null> {
  try {
    const r = await fetch(url, { mode: "cors", credentials: "omit", cache: "no-store" });
    if (!r.ok) return null;
    const blob = await r.blob();
    if (!blob.type.startsWith("image/") && !blob.size) return null;
    const svg = blob.type.includes("svg");
    const dataUrl = await new Promise<string>((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(String(fr.result));
      fr.onerror = () => rej(fr.error);
      fr.readAsDataURL(blob);
    });
    return await new Promise<HTMLImageElement | null>((res) => {
      const img = new Image();
      img.decoding = "async";
      img.onload = () => res(img.naturalWidth > 0 || svg ? img : null);
      img.onerror = () => res(null);
      img.src = dataUrl;
    });
  } catch {
    return null;
  }
}

/**
 * Loads the token's real logo untainted onto the canvas:
 * 1) Solver's /v1/logo-proxy (CORS-safe, strips cross-origin taint)
 * 2) Direct CORS fetch fallback (e.g. data: URI or CORS-enabled CDN)
 */
export async function loadIcon(src: string | null | undefined): Promise<HTMLImageElement | null> {
  if (!src) return null;
  if (src.startsWith("data:") || src.startsWith("/")) {
    return new Promise((res) => {
      const img = new Image();
      img.decoding = "async";
      img.onload = () => res(img.naturalWidth > 0 || src.includes("svg") ? img : null);
      img.onerror = () => res(null);
      img.src = src;
    });
  }
  const proxied = await fetchAsUntaintedImage(logoProxyUrl(src));
  if (proxied) return proxied;
  return fetchAsUntaintedImage(src);
}

export function downloadBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
