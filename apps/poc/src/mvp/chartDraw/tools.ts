import { MINUS, formatCompactUsd, formatTokenPrice } from "../format.js";

export type CrossMode = "cross" | "dot" | "arrow";
export const CROSS_MODES: readonly { readonly id: CrossMode; readonly label: string }[] = [
  { id: "cross", label: "Cross" },
  { id: "dot", label: "Dot" },
  { id: "arrow", label: "Arrow" },
];

export type MagnetMode = "normal" | "weak_magnet" | "strong_magnet";
export const MAGNET_CYCLE: readonly MagnetMode[] = ["normal", "weak_magnet", "strong_magnet"];

export function nextMagnet(m: MagnetMode): MagnetMode {
  const i = MAGNET_CYCLE.indexOf(m);
  return MAGNET_CYCLE[(i + 1) % MAGNET_CYCLE.length]!;
}

export const MAGNET_LABEL: Record<MagnetMode, string> = {
  normal: "Magnet: Off",
  weak_magnet: "Magnet: Weak",
  strong_magnet: "Magnet: Strong",
};

export type ToolGroup = "lines" | "shapes" | "marks";

export type DrawIconKey =
  | "trend"
  | "ray"
  | "extended"
  | "hline"
  | "hray"
  | "vline"
  | "channel"
  | "fib"
  | "rect"
  | "measure"
  | "text"
  | "arrowUp"
  | "arrowDown";

export interface DrawTool {
  readonly id: string;
  readonly overlay: string;
  readonly label: string;
  readonly icon: DrawIconKey;
  readonly group: ToolGroup;
  readonly pointsNeeded: 1 | 2 | 3;
}

export const DRAW_GROUP = "mvp-draw";

export const CUSTOM_OVERLAYS = [
  "mvpRect",
  "mvpMeasure",
  "mvpText",
  "mvpArrowUp",
  "mvpArrowDown",
  "mvpFib",
] as const;

export const BUILTIN_OVERLAYS = [
  "segment",
  "rayLine",
  "straightLine",
  "horizontalStraightLine",
  "horizontalRayLine",
  "verticalStraightLine",
  "parallelStraightLine",
] as const;

export const DRAW_TOOLS: readonly DrawTool[] = [
  { id: "trend", overlay: "segment", label: "Trend line", icon: "trend", group: "lines", pointsNeeded: 2 },
  { id: "ray", overlay: "rayLine", label: "Ray", icon: "ray", group: "lines", pointsNeeded: 2 },
  { id: "extended", overlay: "straightLine", label: "Extended line", icon: "extended", group: "lines", pointsNeeded: 2 },
  { id: "hline", overlay: "horizontalStraightLine", label: "Horizontal line", icon: "hline", group: "lines", pointsNeeded: 1 },
  { id: "hray", overlay: "horizontalRayLine", label: "Horizontal ray", icon: "hray", group: "lines", pointsNeeded: 1 },
  { id: "vline", overlay: "verticalStraightLine", label: "Vertical line", icon: "vline", group: "lines", pointsNeeded: 1 },
  { id: "channel", overlay: "parallelStraightLine", label: "Parallel channel", icon: "channel", group: "lines", pointsNeeded: 3 },
  { id: "fib", overlay: "mvpFib", label: "Fib retracement", icon: "fib", group: "shapes", pointsNeeded: 2 },
  { id: "rect", overlay: "mvpRect", label: "Rectangle", icon: "rect", group: "shapes", pointsNeeded: 2 },
  { id: "measure", overlay: "mvpMeasure", label: "Price range measure", icon: "measure", group: "shapes", pointsNeeded: 2 },
  { id: "text", overlay: "mvpText", label: "Text note", icon: "text", group: "marks", pointsNeeded: 1 },
  { id: "arrowUp", overlay: "mvpArrowUp", label: "Arrow up", icon: "arrowUp", group: "marks", pointsNeeded: 1 },
  { id: "arrowDown", overlay: "mvpArrowDown", label: "Arrow down", icon: "arrowDown", group: "marks", pointsNeeded: 1 },
];

export const toolById = (id: string | null): DrawTool | null =>
  DRAW_TOOLS.find((t) => t.id === id) ?? null;

export function activeToolHint(tool: DrawTool): string {
  const pts = tool.pointsNeeded === 1 ? "Click 1 point to place" : `Click ${tool.pointsNeeded} points to draw`;
  return `${pts} ${tool.label} · Esc to cancel`;
}

export const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1] as const;

export function fmtDuration(ms: number): string {
  const s = Math.round(Math.abs(ms) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

export interface MeasurePoint {
  readonly value?: number | undefined;
  readonly dataIndex?: number | undefined;
  readonly timestamp?: number | undefined;
}

export function measureLabel(a: MeasurePoint, b: MeasurePoint, mcMode = false): string {
  const parts: string[] = [];
  const ok = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  if (ok(a.value) && ok(b.value) && a.value !== 0) {
    const diff = b.value - a.value;
    const pct = (diff / Math.abs(a.value)) * 100;
    const sign = diff >= 0 ? "+" : MINUS;
    parts.push(`${sign}${Math.abs(pct).toFixed(2)}%`);
    const absDiff = Math.abs(diff);
    if (absDiff > 0) {
      const formatted = mcMode ? formatCompactUsd(absDiff) : formatTokenPrice(absDiff);
      if (formatted && formatted !== "--") {
        parts.push(`${sign}${formatted}`);
      }
    }
  }
  if (ok(a.dataIndex) && ok(b.dataIndex)) {
    const n = Math.abs(Math.round(b.dataIndex - a.dataIndex));
    parts.push(`${n} ${n === 1 ? "bar" : "bars"}`);
  }
  if (ok(a.timestamp) && ok(b.timestamp) && b.timestamp !== a.timestamp) {
    parts.push(fmtDuration(b.timestamp - a.timestamp));
  }
  return parts.join(" · ");
}

export function measureUp(a: MeasurePoint, b: MeasurePoint): boolean {
  return (b.value ?? 0) >= (a.value ?? 0);
}
