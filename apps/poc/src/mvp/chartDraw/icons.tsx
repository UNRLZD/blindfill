import type { DrawIconKey } from "./tools.js";

type Extra =
  | "cross"
  | "dot"
  | "arrow"
  | "magnet"
  | "lock"
  | "unlock"
  | "eye"
  | "eyeOff"
  | "trash"
  | "pencil"
  | "lines"
  | "expand"
  | "shrink"
  | "camera"
  | "reset";

export type ToolIconName = DrawIconKey | Extra;

interface IconShape {
  readonly paths?: readonly string[];
  readonly circles?: readonly { readonly cx: number; readonly cy: number; readonly r: number; readonly fill?: boolean }[];
}

/**
 * Crisp 12x12 UNRLZD stroke icons for the chart drawing toolbar.
 * Every line/shape/mark icon has unmistakable geometry (distinct nodes/arrows, zero duplicate dashes).
 */
const SHAPES: Record<ToolIconName, IconShape> = {
  trend: {
    paths: ["M3.1 8.9L8.9 3.1"],
    circles: [
      { cx: 2.2, cy: 9.8, r: 1.2 },
      { cx: 9.8, cy: 2.2, r: 1.2 },
    ],
  },
  ray: {
    paths: ["M3.1 8.9L10.3 1.7", "M7.6 1.7h2.7v2.7"],
    circles: [{ cx: 2.2, cy: 9.8, r: 1.2 }],
  },
  extended: {
    paths: ["M1 11L3.3 8.7", "M4.9 7.1L7.1 4.9", "M8.7 3.3L11 1"],
    circles: [
      { cx: 4.1, cy: 7.9, r: 1.1 },
      { cx: 7.9, cy: 4.1, r: 1.1 },
    ],
  },
  hline: {
    paths: ["M1 6h3.6", "M7.4 6H11"],
    circles: [{ cx: 6, cy: 6, r: 1.3 }],
  },
  hray: {
    paths: ["M3.8 6h6.6", "M8.6 4.1L10.6 6l-2 1.9"],
    circles: [{ cx: 2.4, cy: 6, r: 1.3 }],
  },
  vline: {
    paths: ["M6 1v3.6", "M6 7.4V11"],
    circles: [{ cx: 6, cy: 6, r: 1.3 }],
  },
  channel: {
    paths: ["M1.5 7.5L8 1.5", "M4 10.5L10.5 4.5"],
    circles: [
      { cx: 4.7, cy: 4.5, r: 0.9, fill: true },
      { cx: 7.3, cy: 7.5, r: 0.9, fill: true },
    ],
  },
  fib: {
    paths: ["M1.5 2h9", "M1.5 4.7h9", "M1.5 7.3h9", "M1.5 10h9"],
  },
  rect: {
    paths: ["M2 3h8v6H2z"],
    circles: [
      { cx: 2, cy: 3, r: 0.85, fill: true },
      { cx: 10, cy: 9, r: 0.85, fill: true },
    ],
  },
  measure: {
    paths: ["M6 2v8", "M4.2 3.8L6 2l1.8 1.8", "M4.2 8.2L6 10l1.8-1.8", "M2 1.5h8", "M2 10.5h8"],
  },
  text: {
    paths: ["M2.5 2.5h7", "M6 2.5v7.5", "M4.5 10h3"],
  },
  arrowUp: {
    paths: ["M6 10.5V2", "M3 5l3-3 3 3"],
  },
  arrowDown: {
    paths: ["M6 1.5V10", "M3 7l3 3 3-3"],
  },
  cross: {
    paths: ["M6 1v3.4", "M6 7.6V11", "M1 6h3.4", "M7.6 6H11"],
    circles: [{ cx: 6, cy: 6, r: 0.65, fill: true }],
  },
  dot: {
    circles: [
      { cx: 6, cy: 6, r: 2.8 },
      { cx: 6, cy: 6, r: 0.85, fill: true },
    ],
  },
  arrow: {
    paths: ["M3 1.5l6.2 5.4-2.8.3 1.5 3.1-1.3.6-1.5-3.1L3 9.9z"],
  },
  magnet: {
    paths: ["M3 2v4a3 3 0 006 0V2", "M3 4h2", "M7 4h2", "M5 2v4a1 1 0 002 0V2"],
  },
  lock: {
    paths: ["M3 5.5h6v5H3z", "M4.5 5.5V4a1.5 1.5 0 013 0v1.5"],
  },
  unlock: {
    paths: ["M3 5.5h6v5H3z", "M4.5 5.5V4a1.5 1.5 0 013-.5"],
  },
  eye: {
    paths: ["M1 6s1.8-3.5 5-3.5S11 6 11 6s-1.8 3.5-5 3.5S1 6 1 6z"],
    circles: [{ cx: 6, cy: 6, r: 1.3 }],
  },
  eyeOff: {
    paths: ["M1 6s1.8-3.5 5-3.5S11 6 11 6s-1.8 3.5-5 3.5S1 6 1 6z", "M1.5 1.5l9 9"],
  },
  trash: {
    paths: ["M2 3h8", "M4.5 3V2h3v1", "M3 3l.6 7.5h4.8L9 3"],
  },
  pencil: {
    paths: ["M2 10l.5-2.5L8 2l2 2-5.5 5.5z", "M7 3l2 2"],
  },
  lines: {
    paths: ["M1.5 10.5L10.5 1.5", "M1.5 6.5L6.5 1.5", "M5.5 10.5l5-5"],
  },
  expand: {
    paths: ["M1.5 4.5v-3h3", "M7.5 1.5h3v3", "M10.5 7.5v3h-3", "M4.5 10.5h-3v-3"],
  },
  shrink: {
    paths: ["M4.5 1.5v3h-3", "M10.5 4.5h-3v-3", "M7.5 10.5v-3h3", "M1.5 7.5h3v3"],
  },
  camera: {
    paths: ["M1.5 4h2l1-1.5h3l1 1.5h2v6h-9z"],
    circles: [{ cx: 6, cy: 7, r: 1.7 }],
  },
  reset: {
    paths: ["M1.5 6a4.5 4.5 0 104.5-4.5 4.9 4.9 0 00-3.37 1.37L1.5 4", "M1.5 1.5V4H4"],
  },
};

export function ToolIcon(props: { readonly name: ToolIconName; readonly size?: number }) {
  const size = props.size ?? 16;
  const shape = SHAPES[props.name];
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.25}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ display: "block", flex: "none" }}
    >
      {shape.paths?.map((d) => (
        <path key={d} d={d} />
      ))}
      {shape.circles?.map((c, idx) => (
        <circle
          key={`${c.cx}-${c.cy}-${idx}`}
          cx={c.cx}
          cy={c.cy}
          r={c.r}
          fill={c.fill ? "currentColor" : "none"}
          stroke={c.fill ? "none" : "currentColor"}
        />
      ))}
    </svg>
  );
}
