import { registerIndicator } from "klinecharts";
import { formatCompactUsd, formatSignedPct, formatTokenPrice } from "../format.js";
import { type CandleFillCluster, type ChartUserFill, groupFillsByCandle } from "./markers.js";

export const MVP_USER_OVERLAYS = "MVP_USER_OVERLAYS";

export interface MarkerHit {
  readonly key: string;
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly cluster: CandleFillCluster;
}

export interface MvpChartLayer {
  entryPriceUsd: number | null;
  markPriceUsd: number | null;
  scaleFactor: number;
  mcMode: boolean;
  tfMs: number;
  showMarkers: boolean;
  fills: readonly ChartUserFill[];
  hoverKey: string | null;
  pinnedKey: string | null;
  hits: MarkerHit[];
}

export const mvpChartLayers = new Map<string, MvpChartLayer>();

const FIGURES = "'UNRLZD Figures', 'Schibsted Grotesk', sans-serif";
const ACC = "#50e397";
const SELL = "#ff5d4d";
const PAPER = "#f4f4f2";
const DARK = "#0a0a0a";
const PILL_H = 22;
const BUBBLE_R = 10; // 20px crisp circular diameter

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const circleHitsRect = (cx: number, cy: number, r: number, q: Rect) =>
  cx + r > q.x && cx - r < q.x + q.w && cy + r > q.y && cy - r < q.y + q.h;

function paintEntryLineAndPill(
  ctx: CanvasRenderingContext2D,
  layer: MvpChartLayer,
  yOf: (v: number) => number,
  width: number,
  height: number,
): Rect | null {
  const entry = layer.entryPriceUsd;
  if (!entry || !Number.isFinite(entry) || entry <= 0) return null;

  const scaled = entry * layer.scaleFactor;
  const rawY = yOf(scaled);
  if (!Number.isFinite(rawY)) return null;

  const inPlot = rawY >= 12 && rawY <= height - 10;
  const lineY = Math.round(Math.min(height - 14, Math.max(46, rawY))) + 0.5;
  const pillY = Math.min(height - PILL_H / 2 - 4, Math.max(46, inPlot ? rawY : lineY));

  // Refined dashed horizontal entry line
  ctx.save();
  ctx.globalAlpha = inPlot ? 1 : 0.42;
  ctx.strokeStyle = "rgba(244, 244, 242, 0.42)";
  ctx.lineWidth = 1;
  ctx.setLineDash([5, 4]);
  ctx.beginPath();
  ctx.moveTo(0, inPlot ? Math.round(rawY) + 0.5 : lineY);
  ctx.lineTo(width, inPlot ? Math.round(rawY) + 0.5 : lineY);
  ctx.stroke();
  ctx.setLineDash([]);

  // Paper-white consumer-friendly entry pill: "Your entry · $0.2037  +2.45%"
  const valStr = layer.mcMode ? formatCompactUsd(scaled) : formatTokenPrice(scaled);
  const baseLabel = `Your entry · ${valStr}`;
  let pctStr = "";
  let pctUp = true;
  if (layer.markPriceUsd && layer.markPriceUsd > 0) {
    const pct = ((layer.markPriceUsd - entry) / entry) * 100;
    if (Number.isFinite(pct)) {
      pctUp = pct >= 0;
      pctStr = ` ${formatSignedPct(pct)}`;
    }
  }

  ctx.font = `600 10.5px ${FIGURES}`;
  const baseW = ctx.measureText(baseLabel).width;
  const pctW = pctStr ? ctx.measureText(pctStr).width + 2 : 0;
  const padX = 9;
  const pillW = Math.ceil(baseW + pctW + padX * 2);
  // Desktop plots (>= 540px): right-align pill cleanly near price scale (flagship register.ts style, never covered by draw flyouts).
  // Phone plots (< 540px): left-align pill cleanly matching trenches-390.jpg.
  const pillX = width >= 540 ? Math.max(10, width - pillW - 10) : 10;
  const pillTop = Math.round(pillY - PILL_H / 2);

  // Subtle lift shadow so the pill floats crisply over candles
  ctx.shadowColor = "rgba(0, 0, 0, 0.52)";
  ctx.shadowBlur = 8;
  ctx.shadowOffsetY = 2;
  ctx.fillStyle = PAPER;
  ctx.beginPath();
  ctx.roundRect(pillX, pillTop, pillW, PILL_H, PILL_H / 2);
  ctx.fill();

  ctx.shadowColor = "transparent";
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;

  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillStyle = DARK;
  ctx.fillText(baseLabel, pillX + padX, pillY + 0.5);

  if (pctStr) {
    ctx.fillStyle = pctUp ? "#0b7a42" : "#b82525";
    ctx.fillText(pctStr, pillX + padX + baseW + 2, pillY + 0.5);
  }
  ctx.restore();

  return { x: pillX - 3, y: pillTop - 3, w: pillW + 6, h: PILL_H + 6 };
}

function paintMarkerBubble(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  cluster: CandleFillCluster,
  active: boolean,
): void {
  const isBuy = cluster.side === "buy";
  const fill = isBuy ? ACC : SELL;

  ctx.save();
  // Active / hover outer halo ring
  if (active) {
    ctx.strokeStyle = PAPER;
    ctx.lineWidth = 1.75;
    ctx.beginPath();
    ctx.arc(x, y, r + 3.2, 0, Math.PI * 2);
    ctx.stroke();
  }

  // Soft dark shadow for crisp separation from green/coral candles
  ctx.shadowColor = "rgba(0, 0, 0, 0.58)";
  ctx.shadowBlur = 6;
  ctx.shadowOffsetY = 1;

  // Main 20px circle
  ctx.fillStyle = fill;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();

  ctx.shadowColor = "transparent";
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;

  // 1.5px dark obsidian border ring
  ctx.strokeStyle = DARK;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.stroke();

  // Crisp centered B / S letter
  ctx.fillStyle = DARK;
  ctx.font = `700 10.5px ${FIGURES}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(isBuy ? "B" : "S", x, y + 0.5);

  // Subtle +N count badge if multiple fills landed on the same candle
  if (cluster.count > 1) {
    const tag = `+${cluster.count - 1}`;
    ctx.font = `700 8px ${FIGURES}`;
    const tw = Math.ceil(ctx.measureText(tag).width) + 6;
    const th = 11;
    const bx = x + r * 0.55;
    const by = y - r - 2;
    ctx.fillStyle = "#141414";
    ctx.strokeStyle = "#363636";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(bx, by, tw, th, th / 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = PAPER;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(tag, bx + tw / 2, by + th / 2 + 0.3);
  }
  ctx.restore();
}

export function hitMarkerAt(layer: MvpChartLayer, px: number, py: number): MarkerHit | null {
  for (let i = layer.hits.length - 1; i >= 0; i--) {
    const h = layer.hits[i]!;
    if (Math.hypot(px - h.x, py - h.y) <= h.r + 4) return h;
  }
  return null;
}

let registered = false;

export function registerMvpUserOverlays(): void {
  if (registered) return;
  registered = true;

  const emptyCalc: never[] = [];

  registerIndicator<Record<string, never>, number, { version: number }>({
    name: MVP_USER_OVERLAYS,
    shortName: "",
    series: "price",
    figures: [],
    extendData: { version: 0 },
    calc: () => emptyCalc,
    shouldUpdate: (prev, cur) => ({
      calc: false,
      draw: prev.extendData.version !== cur.extendData.version,
    }),
    createTooltipDataSource: () => ({ name: "", calcParamsText: "", features: [], legends: [] }),
    draw: ({ ctx, chart, bounding, xAxis, yAxis }) => {
      const layer = mvpChartLayers.get(chart.id);
      if (!layer) return false;

      const list = chart.getDataList();
      const { from, to } = chart.getVisibleRange();
      const width = bounding.width;
      const height = bounding.height;
      const yOf = (v: number) => yAxis.convertToPixel(v);

      ctx.save();
      ctx.setLineDash([]);

      // 1. Entry line + white pill (reserve its box so markers never cover it)
      const entryRect = paintEntryLineAndPill(ctx, layer, yOf, width, height);

      // 2. Circular B / S candle markers
      const hits: MarkerHit[] = [];
      if (layer.showMarkers && layer.fills.length > 0 && list.length > 0) {
        const clusters = groupFillsByCandle(layer.fills, list, layer.tfMs);
        const placed: { x: number; y: number; r: number }[] = [];
        const legendRect: Rect = { x: 0, y: 0, w: Math.min(280, width * 0.7), h: 42 };
        const blocked = entryRect ? [legendRect, entryRect] : [legendRect];

        for (const c of clusters) {
          if (c.index < from - 1 || c.index > to + 1) continue;
          const bar = list[c.index];
          if (!bar) continue;

          const cx = xAxis.convertToPixel(c.index);
          if (!Number.isFinite(cx) || cx < -BUBBLE_R || cx > width + BUBBLE_R) continue;
          const bx = Math.min(width - BUBBLE_R - 2, Math.max(BUBBLE_R + 2, cx));

          // Anchor Buy slightly under candle low (or at fill price clamped to candle), Sell above high
          const scaledFill = c.avgPriceUsd * layer.scaleFactor;
          const clampedPrice = Math.min(bar.high, Math.max(bar.low, scaledFill));
          const baseY =
            c.side === "buy"
              ? Math.max(yOf(clampedPrice), yOf(bar.low) + 14)
              : Math.min(yOf(clampedPrice), yOf(bar.high) - 14);
          if (!Number.isFinite(baseY)) continue;

          const clampY = (v: number) => Math.min(height - BUBBLE_R - 4, Math.max(BUBBLE_R + 4, v));
          const step = BUBBLE_R * 2 + 4;
          const offsets =
            c.side === "buy"
              ? [0, step, -step, step * 2, -step * 2]
              : [0, -step, step, -step * 2, step * 2];

          let by = clampY(baseY);
          for (const off of offsets) {
            const ty = clampY(baseY + off);
            const collidesPlaced = placed.some((p) => Math.hypot(p.x - bx, p.y - ty) < (p.r + BUBBLE_R) * 0.95);
            const collidesBlocked = blocked.some((rect) => circleHitsRect(bx, ty, BUBBLE_R, rect));
            if (!collidesPlaced && !collidesBlocked) {
              by = ty;
              break;
            }
          }

          const active = layer.hoverKey === c.key || layer.pinnedKey === c.key;
          paintMarkerBubble(ctx, bx, by, BUBBLE_R, c, active);
          placed.push({ x: bx, y: by, r: BUBBLE_R });
          hits.push({ key: c.key, x: bx, y: by, r: BUBBLE_R, cluster: c });
        }
      }

      ctx.restore();
      layer.hits = hits;

      // Expose test hooks on chart DOM and its host container
      const dom = chart.getDom();
      const target = dom?.closest?.('[data-testid="kline-canvas-host"]') ?? dom;
      if (target) {
        const markerAttr = hits.map((h) => `${h.cluster.side}:${Math.round(h.x)},${Math.round(h.y)}`).join(";");
        if (target.getAttribute("data-user-markers") !== markerAttr) {
          target.setAttribute("data-user-markers", markerAttr);
        }
        const entryAttr = entryRect ? "1" : "0";
        if (target.getAttribute("data-entry-pill") !== entryAttr) {
          target.setAttribute("data-entry-pill", entryAttr);
        }
      }

      return false;
    },
  });
}
