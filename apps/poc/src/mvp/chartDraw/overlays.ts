import {
  type DeepPartial,
  type OverlayFigure,
  type OverlayStyle,
  registerOverlay,
} from "klinecharts";
import { FIB_LEVELS, measureLabel, measureUp } from "./tools.js";

const FIGURES = "'UNRLZD Figures', 'Schibsted Grotesk', sans-serif";
const UI = "'Schibsted Grotesk', system-ui, -apple-system, sans-serif";

const PAPER = "244,244,242";
const ACC = "#50e397";
const ACC_RGB = "80,227,151";
const SELL = "#ff5d4d";
const SELL_RGB = "255, 93, 77";
const BLUE = "#5b8cff";
const BLUE_RGB = "91,140,255";
const BG_PAGE = "#0a0a0a";
const BG_FLOAT = "#141414";
const BORDER_STRONG = "#2a2a2a";
const TEXT_1 = "#f4f4f2";
const TEXT_2 = "#a3a3a3";

const rgba = (rgb: string, a: number) => `rgba(${rgb},${a})`;

export function drawStyles(): DeepPartial<OverlayStyle> {
  return {
    point: {
      color: BLUE,
      borderColor: rgba(BLUE_RGB, 0.35),
      borderSize: 1,
      radius: 4,
      activeColor: BLUE,
      activeBorderColor: rgba(BLUE_RGB, 0.4),
      activeBorderSize: 3,
      activeRadius: 5,
    },
    line: { style: "solid", smooth: false, color: rgba(PAPER, 0.9), size: 1.1, dashedValue: [4, 4] },
    rect: {
      style: "stroke_fill",
      color: rgba(PAPER, 0.06),
      borderColor: rgba(PAPER, 0.9),
      borderSize: 1,
      borderRadius: 0,
      borderStyle: "solid",
      borderDashedValue: [4, 4],
    },
    polygon: {
      style: "stroke_fill",
      color: rgba(PAPER, 0.06),
      borderColor: rgba(PAPER, 0.9),
      borderSize: 1,
      borderStyle: "solid",
      borderDashedValue: [4, 4],
    },
    circle: {
      style: "stroke_fill",
      color: rgba(PAPER, 0.06),
      borderColor: rgba(PAPER, 0.9),
      borderSize: 1,
      borderStyle: "solid",
      borderDashedValue: [4, 4],
    },
    arc: { style: "solid", color: rgba(PAPER, 0.9), size: 1, dashedValue: [4, 4] },
    text: {
      style: "fill",
      color: BG_PAGE,
      size: 11,
      family: FIGURES,
      weight: 600,
      borderStyle: "solid",
      borderDashedValue: [2, 2],
      borderSize: 0,
      borderRadius: 5,
      borderColor: TEXT_1,
      paddingLeft: 6,
      paddingRight: 6,
      paddingTop: 3,
      paddingBottom: 3,
      backgroundColor: TEXT_1,
    },
  };
}

const box = (a: { x: number; y: number }, b: { x: number; y: number }) => ({
  x: Math.min(a.x, b.x),
  y: Math.min(a.y, b.y),
  width: Math.abs(b.x - a.x),
  height: Math.abs(b.y - a.y),
});

export function noteText(extendData: unknown): string {
  const t = (extendData as { text?: unknown } | null | undefined)?.text;
  return typeof t === "string" && t.trim() ? t : "Note";
}

let registered = false;

export function registerMvpDrawOverlays(): void {
  if (registered) return;
  registered = true;

  registerOverlay({
    name: "mvpRect",
    totalStep: 3,
    needDefaultPointFigure: true,
    createPointFigures: ({ coordinates }) => {
      const [a, b] = coordinates;
      if (!a || !b) return [];
      return [{ type: "rect", attrs: box(a, b) }];
    },
  });

  registerOverlay({
    name: "mvpMeasure",
    totalStep: 3,
    needDefaultPointFigure: true,
    createPointFigures: ({ coordinates, overlay }) => {
      const [a, b] = coordinates;
      const [pa, pb] = overlay.points;
      if (!a || !b || !pa || !pb) return [];
      const up = measureUp(pa, pb);
      const rgb = up ? ACC_RGB : SELL_RGB;
      const col = up ? ACC : SELL;
      const r = box(a, b);
      const cx = r.x + r.width / 2;
      const head = up ? -5 : 5;
      const mcMode = Boolean((overlay.extendData as { mcMode?: boolean } | null | undefined)?.mcMode);
      const figs: OverlayFigure[] = [
        {
          type: "rect",
          attrs: r,
          styles: { style: "stroke_fill", color: rgba(rgb, 0.13), borderColor: rgba(rgb, 0.65) },
        },
        {
          type: "line",
          attrs: {
            coordinates: [
              { x: cx, y: a.y },
              { x: cx, y: b.y },
            ],
          },
          styles: { color: col, size: 1.2 },
          ignoreEvent: true,
        },
        {
          type: "polygon",
          attrs: {
            coordinates: [
              { x: cx, y: b.y },
              { x: cx - 4, y: b.y - head },
              { x: cx + 4, y: b.y - head },
            ],
          },
          styles: { style: "fill", color: col },
          ignoreEvent: true,
        },
      ];
      const label = measureLabel(pa, pb, mcMode);
      if (label) {
        figs.push({
          type: "text",
          attrs: {
            x: cx,
            y: up ? r.y - 5 : r.y + r.height + 5,
            text: label,
            align: "center",
            baseline: up ? "bottom" : "top",
          },
          styles: {
            color: BG_PAGE,
            backgroundColor: col,
            weight: 600,
            borderRadius: 5,
            paddingLeft: 7,
            paddingRight: 7,
            paddingTop: 3,
            paddingBottom: 3,
          },
          ignoreEvent: true,
        });
      }
      return figs;
    },
  });

  registerOverlay({
    name: "mvpText",
    totalStep: 2,
    needDefaultPointFigure: false,
    createPointFigures: ({ coordinates, overlay }) => {
      const [a] = coordinates;
      if (!a) return [];
      return [
        {
          type: "text",
          attrs: { x: a.x, y: a.y, text: noteText(overlay.extendData), baseline: "bottom" },
          styles: {
            style: "stroke_fill",
            color: TEXT_1,
            backgroundColor: BG_FLOAT,
            borderColor: BORDER_STRONG,
            borderSize: 1,
            borderRadius: 6,
            size: 12,
            family: UI,
            weight: 500,
            paddingLeft: 7,
            paddingRight: 7,
            paddingTop: 4,
            paddingBottom: 4,
          },
        },
      ];
    },
  });

  for (const [name, up] of [
    ["mvpArrowUp", true],
    ["mvpArrowDown", false],
  ] as const) {
    registerOverlay({
      name,
      totalStep: 2,
      needDefaultPointFigure: false,
      createPointFigures: ({ coordinates }) => {
        const [a] = coordinates;
        if (!a) return [];
        const d = up ? 1 : -1;
        const tip = a.y + d * 2;
        const col = up ? ACC : SELL;
        return [
          {
            type: "polygon",
            attrs: {
              coordinates: [
                { x: a.x, y: tip },
                { x: a.x + 7, y: tip + d * 8 },
                { x: a.x + 3, y: tip + d * 8 },
                { x: a.x + 3, y: tip + d * 16 },
                { x: a.x - 3, y: tip + d * 16 },
                { x: a.x - 3, y: tip + d * 8 },
                { x: a.x - 7, y: tip + d * 8 },
              ],
            },
            styles: { style: "fill", color: col },
          },
        ];
      },
    });
  }

  registerOverlay({
    name: "mvpFib",
    totalStep: 3,
    needDefaultPointFigure: true,
    createPointFigures: ({ coordinates, bounding }) => {
      const [a, b] = coordinates;
      if (!a || !b) return [];
      const x0 = Math.min(a.x, b.x);
      const lines: { coordinates: { x: number; y: number }[] }[] = [];
      const texts: { x: number; y: number; text: string; baseline: CanvasTextBaseline }[] = [];
      for (const lv of FIB_LEVELS) {
        const y = b.y + (a.y - b.y) * lv;
        lines.push({
          coordinates: [
            { x: x0, y },
            { x: bounding.width, y },
          ],
        });
        const pctStr = `${(lv * 100).toFixed(1).replace(/\.0$/, "")}%`;
        texts.push({
          x: x0 + 4,
          y: y - 2,
          text: pctStr,
          baseline: "bottom",
        });
      }
      return [
        { type: "line", attrs: lines, styles: { color: rgba(PAPER, 0.72), size: 1 } },
        {
          type: "rect",
          attrs: box({ x: x0, y: a.y }, { x: bounding.width, y: b.y }),
          styles: { style: "fill", color: rgba(PAPER, 0.04) },
          ignoreEvent: true,
        },
        {
          type: "text",
          attrs: texts,
          styles: {
            color: TEXT_2,
            backgroundColor: "transparent",
            size: 10.5,
            family: FIGURES,
            paddingLeft: 2,
            paddingRight: 2,
            paddingTop: 0,
            paddingBottom: 0,
          },
          ignoreEvent: true,
        },
      ];
    },
  });
}
