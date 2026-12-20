import type { ChainId } from "@unrlzd/blindfill";
import {
  type Chart,
  type Crosshair,
  type DeepPartial,
  type KLineData,
  type Period,
  type Styles,
  dispose,
  init,
  registerYAxis,
} from "klinecharts";
import { X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type CandleBar,
  type CandleTimeframe,
  type CatalogToken,
  type SettlementHealth,
  type TokenRecentTrade,
  fetchCandles,
  subscribeTokenStream,
} from "../api.js";
import { DrawToolbar } from "./chartDraw/DrawToolbar.js";
import { ToolIcon } from "./chartDraw/icons.js";
import { drawStyles, registerMvpDrawOverlays } from "./chartDraw/overlays.js";
import { activeToolHint, toolById } from "./chartDraw/tools.js";
import { useDrawings } from "./chartDraw/useDrawings.js";
import {
  MVP_USER_OVERLAYS,
  type MarkerHit,
  type MvpChartLayer,
  hitMarkerAt,
  mvpChartLayers,
  registerMvpUserOverlays,
} from "./chartMarkers/layer.js";
import { MarkerPopover } from "./chartMarkers/MarkerPopover.js";
import { type ChartUserFill, tfDurationMs } from "./chartMarkers/markers.js";
import {
  EMPTY_DASH,
  formatCompactUsd,
  formatSignedPct,
  formatTokenPrice,
  normalizeLinkedCandles,
} from "./format.js";
import { isPlausibleLiveTick, sanitizeLiveCandle } from "./klineMath.js";

export { isPlausibleLiveTick, sanitizeLiveCandle } from "./klineMath.js";

const TIMEFRAMES: readonly CandleTimeframe[] = ["1m", "5m", "15m", "1H", "4H", "1D"];

const TF_PERIOD: Record<CandleTimeframe, Period> = {
  "1m": { type: "minute", span: 1 },
  "5m": { type: "minute", span: 5 },
  "15m": { type: "minute", span: 15 },
  "1H": { type: "hour", span: 1 },
  "4H": { type: "hour", span: 4 },
  "1D": { type: "day", span: 1 },
};

type IndicatorId = "MA" | "EMA" | "BOLL" | "VOL" | "RSI" | "MACD";

interface IndicatorDef {
  readonly id: IndicatorId;
  readonly label: string;
  readonly sub: string;
  readonly pane: "main" | "sub";
  readonly calcParams: number[];
  readonly colors: readonly string[];
}

const INDICATOR_DEFS: readonly IndicatorDef[] = [
  { id: "MA", label: "MA", sub: "20", pane: "main", calcParams: [20], colors: ["#60a5fa"] },
  { id: "EMA", label: "EMA", sub: "20", pane: "main", calcParams: [20], colors: ["#fbbf24"] },
  { id: "BOLL", label: "BOLL", sub: "20, 2", pane: "main", calcParams: [20, 2], colors: ["#e4e4e7", "#a1a1aa", "#e4e4e7"] },
  { id: "VOL", label: "Volume", sub: "Pane", pane: "sub", calcParams: [], colors: ["#50e397", "#f16a6a"] },
  { id: "RSI", label: "RSI", sub: "14", pane: "sub", calcParams: [14], colors: ["#60a5fa"] },
  { id: "MACD", label: "MACD", sub: "12, 26, 9", pane: "sub", calcParams: [12, 26, 9], colors: ["#60a5fa", "#fbbf24"] },
];

const VOL_PANE = "mvp_vol_pane";
const USER_OVERLAYS_IND_ID = "mvp_user_overlays_ind";

let axesRegistered = false;

function ensureMvpAxesRegistered() {
  if (axesRegistered) return;
  axesRegistered = true;

  const formatVal = (v: number, mcMode: boolean): string => {
    if (!Number.isFinite(v) || v <= 0) return "";
    return mcMode ? formatCompactUsd(v) : formatTokenPrice(v);
  };

  registerYAxis({
    name: "mvp_price_linear",
    displayValueToText: (v) => formatVal(v, false),
  });
  registerYAxis({
    name: "mvp_price_mc",
    displayValueToText: (v) => formatVal(v, true),
  });
  registerYAxis({
    name: "mvp_price_log",
    valueToRealValue: (v) => Math.log10(Math.max(v, 1e-18)),
    realValueToValue: (v) => 10 ** v,
    displayValueToText: (v) => formatVal(v, false),
  });
  registerYAxis({
    name: "mvp_price_mc_log",
    valueToRealValue: (v) => Math.log10(Math.max(v, 1e-18)),
    realValueToValue: (v) => 10 ** v,
    displayValueToText: (v) => formatVal(v, true),
  });
  registerYAxis({
    name: "mvp_vol_axis",
    displayValueToText: (v) => (Number.isFinite(v) && v > 0 ? formatCompactUsd(v) : ""),
  });
}

function axisNameFor(mcMode: boolean, log: boolean): string {
  if (mcMode && log) return "mvp_price_mc_log";
  if (mcMode) return "mvp_price_mc";
  if (log) return "mvp_price_log";
  return "mvp_price_linear";
}

function pricePrecisionFor(samplePrice: number, mcMode: boolean): number {
  if (mcMode) return 2;
  if (!Number.isFinite(samplePrice) || samplePrice <= 0) return 4;
  if (samplePrice >= 100) return 2;
  if (samplePrice >= 1) return 4;
  if (samplePrice >= 0.01) return 5;
  if (samplePrice >= 0.0001) return 6;
  return 8;
}

const MONO = "'Chivo Mono', ui-monospace, monospace";

function buildChartStyles(): DeepPartial<Styles> {
  const tick = { color: "#6e6e6e", size: 11, family: MONO, weight: "normal" };
  const crossBox = {
    backgroundColor: "#2a2a2a",
    borderColor: "#383838",
    color: "#f4f4f2",
    family: MONO,
    size: 11,
  };
  return {
    grid: {
      show: true,
      horizontal: { show: true, color: "#141414", size: 1, style: "solid" },
      vertical: { show: false },
    },
    candle: {
      bar: {
        upColor: "#50e397",
        downColor: "#f16a6a",
        noChangeColor: "#a3a3a3",
        upBorderColor: "#50e397",
        downBorderColor: "#f16a6a",
        noChangeBorderColor: "#a3a3a3",
        upWickColor: "#50e397",
        downWickColor: "#f16a6a",
        noChangeWickColor: "#a3a3a3",
      },
      priceMark: {
        high: { show: false },
        low: { show: false },
        last: {
          show: true,
          upColor: "#50e397",
          downColor: "#f16a6a",
          noChangeColor: "#a3a3a3",
          line: { show: true, style: "dashed", dashedValue: [2, 3], size: 1 },
          text: {
            show: true,
            color: "#0a0a0a",
            size: 11,
            family: MONO,
            weight: 600,
            borderRadius: 5,
            paddingLeft: 6,
            paddingRight: 6,
            paddingTop: 4,
            paddingBottom: 4,
          },
        },
      },
      tooltip: { showRule: "none" },
    },
    indicator: {
      lines: ["#60a5fa", "#fbbf24", "#e4e4e7", "#50e397", "#f16a6a"].map((color) => ({
        style: "solid" as const,
        smooth: false,
        size: 1.5,
        dashedValue: [2, 2],
        color,
      })),
      lastValueMark: { show: false },
      tooltip: { showRule: "none" },
    },
    xAxis: {
      size: 24,
      axisLine: { show: false },
      tickLine: { show: false },
      tickText: { ...tick, show: true },
    },
    yAxis: {
      size: 76,
      axisLine: { show: false },
      tickLine: { show: false },
      tickText: { ...tick, marginStart: 8 },
    },
    separator: { size: 1, color: "#1f1f1f" },
    crosshair: {
      horizontal: { line: { color: "#4a4a4a", style: "dashed", dashedValue: [3, 3] }, text: crossBox },
      vertical: { line: { color: "#4a4a4a", style: "dashed", dashedValue: [3, 3] }, text: crossBox },
    },
    overlay: drawStyles(),
  };
}

function UtcClock() {
  const [text, setText] = useState(() => `${new Date().toISOString().slice(11, 19)} UTC`);
  useEffect(() => {
    const id = setInterval(() => {
      setText(`${new Date().toISOString().slice(11, 19)} UTC`);
    }, 1000);
    return () => clearInterval(id);
  }, []);
  return <span className="mvp-chart-clock num">{text}</span>;
}

export function KlineChartPanel(props: {
  readonly token: CatalogToken | null;
  readonly entryPriceUsd: number | null;
  readonly fills?: readonly ChartUserFill[];
  readonly height?: number;
  readonly onCandlesLoaded?: (bars: readonly CandleBar[]) => void;
  readonly onStreamTrades?: (trades: readonly TokenRecentTrade[]) => void;
  readonly onLivePrice?: (chain: ChainId, address: string, priceUsd: number) => void;
  readonly onSettlementHealth?: (health: SettlementHealth) => void;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const canvasHostRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<Chart | null>(null);
  const [chartInstance, setChartInstance] = useState<Chart | null>(null);
  const barsRef = useRef<KLineData[]>([]);
  const liveBarCbRef = useRef<((data: KLineData) => void) | null>(null);
  const loadedKeyRef = useRef<string>("");
  const indBtnRef = useRef<HTMLButtonElement | null>(null);
  const indMenuRef = useRef<HTMLDivElement | null>(null);
  const overlayVersionRef = useRef(0);

  const [tf, setTf] = useState<CandleTimeframe>("15m");
  const [rawBars, setRawBars] = useState<CandleBar[]>([]);
  const [liveTailBar, setLiveTailBar] = useState<KLineData | null>(null);
  const [loading, setLoading] = useState(false);
  const [mcMode, setMcMode] = useState(false);
  const [logScale, setLogScale] = useState(false);
  const [autoScale, setAutoScale] = useState(true);
  const [showMarkers, setShowMarkers] = useState(true);
  const [mobileToolsOpen, setMobileToolsOpen] = useState(false);
  const [indOpen, setIndOpen] = useState(false);
  const [indPos, setIndPos] = useState<{ top: number; left: number } | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [hoverHit, setHoverHit] = useState<MarkerHit | null>(null);
  const [pinnedHit, setPinnedHit] = useState<MarkerHit | null>(null);
  const [hostSize, setHostSize] = useState<{ w: number; h: number }>({ w: 600, h: 360 });
  const [enabledInds, setEnabledInds] = useState<Record<IndicatorId, boolean>>({
    MA: false,
    EMA: false,
    BOLL: false,
    VOL: true,
    RSI: false,
    MACD: false,
  });

  const token = props.token;
  const tokenKey = token ? `${token.chain}:${token.address.toLowerCase()}` : "";
  const canMcap = Boolean(token && token.mcapUsd && token.mcapUsd > 0 && token.priceUsd > 0);
  const effectiveMc = mcMode && canMcap;
  const scaleFactor =
    effectiveMc && token && token.mcapUsd && token.priceUsd > 0 ? token.mcapUsd / token.priceUsd : 1;

  const drawings = useDrawings(chartInstance, tokenKey, effectiveMc, scaleFactor);
  const activeTool = useMemo(() => toolById(drawings.activeToolId), [drawings.activeToolId]);

  const rawBarsRef = useRef<CandleBar[]>(rawBars);
  rawBarsRef.current = rawBars;
  const scaleFactorRef = useRef(scaleFactor);
  scaleFactorRef.current = scaleFactor;
  const tokenPriceRef = useRef<number>(token?.priceUsd ?? 0);
  tokenPriceRef.current = token?.priceUsd ?? 0;
  const onStreamTradesRef = useRef(props.onStreamTrades);
  onStreamTradesRef.current = props.onStreamTrades;
  const onCandlesLoadedRef = useRef(props.onCandlesLoaded);
  onCandlesLoadedRef.current = props.onCandlesLoaded;
  const onLivePriceRef = useRef(props.onLivePrice);
  onLivePriceRef.current = props.onLivePrice;
  const onSettlementHealthRef = useRef(props.onSettlementHealth);
  onSettlementHealthRef.current = props.onSettlementHealth;

  const pairTfKey = token ? `${token.chain}:${token.address.toLowerCase()}:${tf}` : "";

  // Fetch initial candles + subscribe to real-time SSE stream with silent polling fallback.
  useEffect(() => {
    if (!token) {
      setRawBars([]);
      setLiveTailBar(null);
      setLoading(false);
      loadedKeyRef.current = "";
      return;
    }
    const ctrl = new AbortController();
    let active = true;
    const switched = loadedKeyRef.current !== pairTfKey;
    loadedKeyRef.current = pairTfKey;
    if (switched) {
      rawBarsRef.current = [];
      setRawBars([]);
      setLiveTailBar(null);
      setHoverIdx(null);
      setHoverHit(null);
      setPinnedHit(null);
      setLoading(true);
    }

    const load = async (silent: boolean) => {
      if (!silent && barsRef.current.length === 0) setLoading(true);
      const bars = await fetchCandles(token.chain, token.address, tf, ctrl.signal);
      if (!active || ctrl.signal.aborted) return;
      if (bars.length > 0) {
        rawBarsRef.current = bars;
        setRawBars(bars);
        onCandlesLoadedRef.current?.(bars);
      }
      setLoading(false);
    };

    void load(false);

    const unsubStream = subscribeTokenStream(token.chain, token.address, tf, (ev) => {
      if (!active) return;
      if (ev.settlementHealth) {
        onSettlementHealthRef.current?.(ev.settlementHealth);
      }
      if (ev.trades && ev.trades.length > 0) {
        onStreamTradesRef.current?.(ev.trades);
      }
      if (ev.candles && ev.candles.length > 0) {
        const incoming = [...ev.candles];
        const prev = rawBarsRef.current;
        if (prev.length === 0) {
          if (incoming.length >= 2) {
            rawBarsRef.current = incoming;
            setRawBars(incoming);
            onCandlesLoadedRef.current?.(incoming);
            setLoading(false);
          }
          return;
        }
        if (incoming.length >= prev.length) {
          rawBarsRef.current = incoming;
          setRawBars(incoming);
          onCandlesLoadedRef.current?.(incoming);
          setLoading(false);
          return;
        }
        const prevTail = prev[prev.length - 1]!;
        const refPriceUsd =
          Number.isFinite(tokenPriceRef.current) && tokenPriceRef.current > 0
            ? tokenPriceRef.current
            : prevTail.c;
        const sanitizedIncoming: CandleBar[] = [];
        for (const bar of incoming) {
          const clean = sanitizeLiveCandle(bar, refPriceUsd);
          if (clean) sanitizedIncoming.push(clean);
        }
        if (sanitizedIncoming.length === 0) return;
        const byTs = new Map<number, CandleBar>();
        for (const bar of prev) byTs.set(bar.t, bar);
        for (const bar of sanitizedIncoming) byTs.set(bar.t, bar);
        const merged = Array.from(byTs.values()).sort((a, b) => a.t - b.t);
        rawBarsRef.current = merged;
        setRawBars(merged);
        const tailSanitized = sanitizedIncoming[sanitizedIncoming.length - 1];
        if (tailSanitized && tailSanitized.c > 0) {
          onLivePriceRef.current?.(token.chain, token.address, tailSanitized.c);
        }
        if (barsRef.current.length > 0 && liveBarCbRef.current) {
          const sf = scaleFactorRef.current;
          const b = sanitizedIncoming[sanitizedIncoming.length - 1]!;
          const cur = barsRef.current;
          const last = cur[cur.length - 1]!;
          const sameBucket = last.timestamp === b.t * 1000;
          const prevBar = sameBucket ? (cur.length >= 2 ? cur[cur.length - 2]! : null) : last;
          const openScaled = prevBar ? prevBar.close : b.o * sf;
          const closeScaled = b.c * sf;
          const kBar: KLineData = {
            timestamp: b.t * 1000,
            open: openScaled,
            high: Math.max(b.h * sf, openScaled, closeScaled),
            low: Math.min(b.l * sf, openScaled, closeScaled),
            close: closeScaled,
            volume: b.v,
          };
          if (sameBucket) {
            cur[cur.length - 1] = kBar;
          } else if (kBar.timestamp > last.timestamp) {
            cur.push(kBar);
          }
          liveBarCbRef.current(kBar);
          setLiveTailBar(kBar);
        }
        return;
      }
      const sf = scaleFactorRef.current;
      if (ev.candle) {
        const b = ev.candle;
        if (barsRef.current.length > 0 && liveBarCbRef.current) {
          const cur = barsRef.current;
          const last = cur[cur.length - 1]!;
          const sameBucket = last.timestamp === b.t * 1000;
          const prevBar = sameBucket ? (cur.length >= 2 ? cur[cur.length - 2]! : null) : last;
          const fallbackScaled = prevBar && prevBar.close > 0 ? prevBar.close : last.close;
          const refPriceUsd =
            Number.isFinite(tokenPriceRef.current) && tokenPriceRef.current > 0
              ? tokenPriceRef.current
              : fallbackScaled > 0 && sf > 0
                ? fallbackScaled / sf
                : 0;
          const clean = sanitizeLiveCandle(b, refPriceUsd);
          if (!clean) return;
          if (clean.c > 0) {
            onLivePriceRef.current?.(token.chain, token.address, clean.c);
          }
          const openScaled = prevBar ? prevBar.close : clean.o * sf;
          const closeScaled = clean.c * sf;
          const kBar: KLineData = {
            timestamp: clean.t * 1000,
            open: openScaled,
            high: Math.max(clean.h * sf, openScaled, closeScaled),
            low: Math.min(clean.l * sf, openScaled, closeScaled),
            close: closeScaled,
            volume: clean.v,
          };
          if (sameBucket) {
            cur[cur.length - 1] = kBar;
          } else if (kBar.timestamp > last.timestamp) {
            cur.push(kBar);
          }
          liveBarCbRef.current(kBar);
          setLiveTailBar(kBar);
        } else {
          setRawBars((prev) => {
            if (prev.length === 0) return prev;
            const last = prev[prev.length - 1]!;
            const refBar = last.t === b.t && prev.length >= 2 ? prev[prev.length - 2]! : last;
            const refPriceUsd =
              Number.isFinite(tokenPriceRef.current) && tokenPriceRef.current > 0
                ? tokenPriceRef.current
                : refBar.c;
            const clean = sanitizeLiveCandle(b, refPriceUsd);
            if (!clean) return prev;
            if (last.t === clean.t) return [...prev.slice(0, -1), clean];
            if (clean.t > last.t) return [...prev, clean];
            return prev;
          });
        }
        return;
      }
      if (ev.priceUsd !== undefined && ev.priceUsd > 0 && barsRef.current.length > 0) {
        const tail = barsRef.current[barsRef.current.length - 1]!;
        const refPriceUsd =
          Number.isFinite(tokenPriceRef.current) && tokenPriceRef.current > 0
            ? tokenPriceRef.current
            : tail.close > 0 && sf > 0
              ? tail.close / sf
              : 0;
        if (!isPlausibleLiveTick(ev.priceUsd, refPriceUsd)) return;
        onLivePriceRef.current?.(token.chain, token.address, ev.priceUsd);
        const scaledPrice = ev.priceUsd * sf;
        const updated: KLineData = {
          timestamp: tail.timestamp,
          open: tail.open,
          high: Math.max(tail.high, scaledPrice),
          low: Math.min(tail.low, scaledPrice),
          close: scaledPrice,
          volume: tail.volume,
        };
        barsRef.current[barsRef.current.length - 1] = updated;
        liveBarCbRef.current?.(updated);
        setLiveTailBar(updated);
      }
    });

    const retry = setTimeout(() => {
      if (active && barsRef.current.length === 0) void load(true);
    }, 6_000);
    const poll = setInterval(() => void load(true), 25_000);

    return () => {
      active = false;
      ctrl.abort();
      unsubStream();
      clearTimeout(retry);
      clearInterval(poll);
    };
  }, [pairTfKey]);

  const klineBars = useMemo<KLineData[]>(
    () => normalizeLinkedCandles(rawBars, scaleFactor, token?.priceUsd),
    [rawBars, scaleFactor, token?.priceUsd],
  );

  barsRef.current = klineBars;

  const bumpUserOverlay = useCallback((chart: Chart) => {
    overlayVersionRef.current += 1;
    chart.overrideIndicator({
      name: MVP_USER_OVERLAYS,
      id: USER_OVERLAYS_IND_ID,
      extendData: { version: overlayVersionRef.current },
    });
  }, []);

  // Initialize klinecharts@10.0.3 once on mount
  useEffect(() => {
    const el = canvasHostRef.current;
    if (!el) return;
    ensureMvpAxesRegistered();
    registerMvpDrawOverlays();
    registerMvpUserOverlays();

    const chart = init(el, {
      styles: buildChartStyles(),
      layout: { barSpaceLimit: { min: 2, max: 48 } },
      decimalFold: {
        threshold: 3,
        format: (value) => {
          const n = Number(value);
          if (!Number.isFinite(n) || n <= 0) return String(value);
          return formatTokenPrice(n).replace(/^\$/, "");
        },
      },
    });
    if (!chart) return;
    chartRef.current = chart;
    setChartInstance(chart);

    const layer: MvpChartLayer = {
      entryPriceUsd: null,
      markPriceUsd: null,
      scaleFactor: 1,
      mcMode: false,
      tfMs: tfDurationMs("15m"),
      showMarkers: true,
      fills: [],
      hoverKey: null,
      pinnedKey: null,
      hits: [],
    };
    mvpChartLayers.set(chart.id, layer);

    chart.createIndicator(
      {
        name: MVP_USER_OVERLAYS,
        id: USER_OVERLAYS_IND_ID,
        paneId: "candle_pane",
        extendData: { version: 0 },
      },
      true,
    );

    chart.setDataLoader({
      getBars: ({ type, callback }) => {
        if (type !== "init") {
          callback([], { forward: false, backward: false });
          return;
        }
        callback(barsRef.current.slice(), { forward: false, backward: false });
      },
      subscribeBar: ({ callback }) => {
        liveBarCbRef.current = callback;
      },
      unsubscribeBar: () => {
        liveBarCbRef.current = null;
      },
    });
    chart.setSymbol({ ticker: "UNRLZD", pricePrecision: 4, volumePrecision: 2 });
    chart.setPeriod(TF_PERIOD["15m"]);
    chart.overrideYAxis({ paneId: "candle_pane", name: "mvp_price_linear" });

    let raf = 0;
    let pendingIdx: number | null = null;
    chart.subscribeAction("onCrosshairChange", (d) => {
      const c = d as Crosshair;
      const list = chart.getDataList();
      let idx: number | null = null;
      if (typeof c.x === "number" && list.length > 0) {
        const pt = chart.convertFromPixel([{ x: c.x }], { paneId: "candle_pane" });
        const di = (Array.isArray(pt) ? pt[0] : pt)?.dataIndex;
        if (typeof di === "number" && di >= 0 && di < list.length) idx = di;
      }
      pendingIdx = idx;
      if (!raf) {
        raf = requestAnimationFrame(() => {
          raf = 0;
          setHoverIdx(pendingIdx);
        });
      }
    });

    // Pointer hit-testing for B / S circular markers (hover on mouse/pen; pointerdown->pointerup <= 8px tap for touch & mouse)
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const hit = hitMarkerAt(layer, px, py);
      const nextKey = hit?.key ?? null;
      el.style.cursor = hit ? "pointer" : "";
      if (layer.hoverKey !== nextKey) {
        layer.hoverKey = nextKey;
        setHoverHit(hit);
        bumpUserOverlay(chart);
      }
    };

    const togglePinAt = (px: number, py: number) => {
      const hit = hitMarkerAt(layer, px, py);
      if (hit) {
        layer.pinnedKey = layer.pinnedKey === hit.key ? null : hit.key;
        setPinnedHit(layer.pinnedKey ? hit : null);
        bumpUserOverlay(chart);
        return true;
      }
      if (layer.pinnedKey !== null) {
        layer.pinnedKey = null;
        setPinnedHit(null);
        bumpUserOverlay(chart);
      }
      return false;
    };

    let downPt: { x: number; y: number } | null = null;
    let handledTap = false;
    let tapResetTimer: ReturnType<typeof setTimeout> | null = null;

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0 && e.pointerType !== "touch") return;
      const rect = el.getBoundingClientRect();
      downPt = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!downPt) return;
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const dist = Math.hypot(px - downPt.x, py - downPt.y);
      downPt = null;
      if (dist <= 8) {
        togglePinAt(px, py);
        handledTap = true;
        if (tapResetTimer !== null) clearTimeout(tapResetTimer);
        tapResetTimer = setTimeout(() => {
          handledTap = false;
          tapResetTimer = null;
        }, 120);
      }
    };

    const onClick = (e: MouseEvent) => {
      if (handledTap) {
        handledTap = false;
        return;
      }
      const rect = el.getBoundingClientRect();
      togglePinAt(e.clientX - rect.left, e.clientY - rect.top);
    };

    const onLeave = () => {
      setHoverIdx(null);
      downPt = null;
      el.style.cursor = "";
      if (layer.hoverKey !== null) {
        layer.hoverKey = null;
        setHoverHit(null);
        bumpUserOverlay(chart);
      }
    };

    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerdown", onPointerDown, true);
    el.addEventListener("pointerup", onPointerUp, true);
    el.addEventListener("click", onClick);
    el.addEventListener("pointerleave", onLeave);

    const updateSize = () => {
      setHostSize({ w: el.clientWidth || 600, h: el.clientHeight || 360 });
      chart.resize();
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);

    return () => {
      if (raf) cancelAnimationFrame(raf);
      if (tapResetTimer !== null) clearTimeout(tapResetTimer);
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerdown", onPointerDown, true);
      el.removeEventListener("pointerup", onPointerUp, true);
      el.removeEventListener("click", onClick);
      el.removeEventListener("pointerleave", onLeave);
      ro.disconnect();
      liveBarCbRef.current = null;
      mvpChartLayers.delete(chart.id);
      dispose(chart);
      chartRef.current = null;
      setChartInstance(null);
    };
  }, [bumpUserOverlay]);

  // Sync user entry pill + circular B/S markers into the custom canvas layer
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const layer = mvpChartLayers.get(chart.id);
    if (!layer) return;

    layer.entryPriceUsd = props.entryPriceUsd;
    layer.markPriceUsd = token?.priceUsd ?? null;
    layer.scaleFactor = scaleFactor;
    layer.mcMode = effectiveMc;
    layer.tfMs = tfDurationMs(tf);
    layer.showMarkers = showMarkers;
    layer.fills = props.fills ?? [];
    if (!showMarkers) {
      layer.hoverKey = null;
      layer.pinnedKey = null;
      setHoverHit(null);
      setPinnedHit(null);
    }
    bumpUserOverlay(chart);
  }, [
    props.entryPriceUsd,
    props.fills,
    token?.priceUsd,
    scaleFactor,
    effectiveMc,
    tf,
    showMarkers,
    klineBars,
    bumpUserOverlay,
  ]);

  // Push full bar history when token/tf/unit/scale changes; live price/bar updates apply in-place via subscribeBar
  const lastViewKeyRef = useRef<string>("");
  const lastTailTsRef = useRef<number>(0);
  const lastBarCountRef = useRef<number>(0);
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const viewKey = `${pairTfKey}|${effectiveMc}|${logScale}`;
    const tail = klineBars[klineBars.length - 1] ?? null;
    if (
      viewKey === lastViewKeyRef.current &&
      lastTailTsRef.current > 0 &&
      lastBarCountRef.current > 0 &&
      klineBars.length <= lastBarCountRef.current + 2 &&
      tail &&
      tail.timestamp >= lastTailTsRef.current &&
      liveBarCbRef.current
    ) {
      lastTailTsRef.current = tail.timestamp;
      lastBarCountRef.current = klineBars.length;
      liveBarCbRef.current(tail);
      setLiveTailBar(tail);
      return;
    }
    lastViewKeyRef.current = klineBars.length > 0 ? viewKey : "";
    lastTailTsRef.current = tail?.timestamp ?? 0;
    lastBarCountRef.current = klineBars.length;

    const sample = klineBars[klineBars.length - 1]?.close ?? token?.priceUsd ?? 1;
    chart.setSymbol({
      ticker: token?.symbol ?? "UNRLZD",
      pricePrecision: pricePrecisionFor(sample, effectiveMc),
      volumePrecision: 2,
    });
    chart.setPeriod(TF_PERIOD[tf]);
    chart.overrideYAxis({ paneId: "candle_pane", name: axisNameFor(effectiveMc, logScale) });
    chart.resetData();
    setLiveTailBar(klineBars[klineBars.length - 1] ?? null);

    if (klineBars.length > 0) {
      const hostW = canvasHostRef.current?.clientWidth ?? 700;
      const plotW = Math.max(200, hostW - 84);
      const targetVisible = Math.min(klineBars.length, hostW < 520 ? 52 : 90);
      const barSpace = Math.max(4, Math.min(18, Math.floor((plotW - 24) / Math.max(12, targetVisible))));
      chart.setBarSpace(barSpace);
      chart.setOffsetRightDistance(Math.min(48, barSpace * 3));
      chart.scrollToRealTime();
    }
  }, [klineBars, rawBars, pairTfKey, tf, token?.symbol, token?.priceUsd, effectiveMc, logScale]);

  // Sync enabled indicators with real KLineChart createIndicator / removeIndicator
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;

    const existing = new Set(chart.getIndicators().map((ind) => ind.id));

    for (const def of INDICATOR_DEFS) {
      const id = `mvp_ind_${def.id}`;
      const want = enabledInds[def.id];
      const has = existing.has(id);

      if (!want && has) {
        chart.removeIndicator({ id });
        continue;
      }
      if (want && !has) {
        if (def.id === "VOL") {
          chart.createIndicator(
            {
              name: "VOL",
              id,
              paneId: VOL_PANE,
              calcParams: [],
              styles: {
                bars: [
                  {
                    upColor: "rgba(80,227,151,0.48)",
                    downColor: "rgba(241,106,106,0.48)",
                    noChangeColor: "rgba(163,163,163,0.35)",
                  },
                ],
                lines: [{ style: "solid", smooth: false, size: 1, dashedValue: [2, 2], color: "rgba(255,255,255,0)" }],
              },
            },
            false,
          );
          chart.setPaneOptions({ id: VOL_PANE, height: 64, minHeight: 44 });
          chart.overrideYAxis({ paneId: VOL_PANE, name: "mvp_vol_axis" });
        } else if (def.pane === "main") {
          chart.createIndicator(
            {
              name: def.id,
              id,
              paneId: "candle_pane",
              calcParams: def.calcParams,
              styles: {
                lines: def.colors.map((color) => ({ style: "solid", smooth: false, size: 1.5, dashedValue: [2, 2], color })),
              },
            },
            true,
          );
        } else {
          const paneId = `mvp_pane_${def.id}`;
          chart.createIndicator(
            {
              name: def.id,
              id,
              paneId,
              calcParams: def.calcParams,
              styles:
                def.id === "MACD"
                  ? {
                      lines: def.colors.map((color) => ({ style: "solid", smooth: false, size: 1.5, dashedValue: [2, 2], color })),
                      bars: [
                        {
                          upColor: "rgba(80,227,151,0.55)",
                          downColor: "rgba(241,106,106,0.55)",
                          noChangeColor: "rgba(163,163,163,0.4)",
                        },
                      ],
                    }
                  : { lines: def.colors.map((color) => ({ style: "solid", smooth: false, size: 1.5, dashedValue: [2, 2], color })) },
            },
            false,
          );
          chart.setPaneOptions({ id: paneId, height: 64, minHeight: 44 });
        }
      }
    }
  }, [enabledInds]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setIndOpen(false);
        setPinnedHit(null);
        setHoverHit(null);
        const chart = chartRef.current;
        if (chart) {
          const layer = mvpChartLayers.get(chart.id);
          if (layer && (layer.pinnedKey !== null || layer.hoverKey !== null)) {
            layer.pinnedKey = null;
            layer.hoverKey = null;
            bumpUserOverlay(chart);
          }
        }
      }
    };
    const onDown = (e: MouseEvent) => {
      if (indOpen && indMenuRef.current && !indMenuRef.current.contains(e.target as Node)) {
        setIndOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [indOpen, bumpUserOverlay]);

  useEffect(() => {
    const onFs = () => {
      const active = Boolean(panelRef.current && document.fullscreenElement === panelRef.current);
      setIsFullscreen(active);
      requestAnimationFrame(() => chartRef.current?.resize());
    };
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);

  const handleAutoScale = useCallback(() => {
    const chart = chartRef.current;
    if (!chart) return;
    setAutoScale(true);
    chart.overrideYAxis({ paneId: "candle_pane", name: axisNameFor(effectiveMc, logScale) });
    chart.scrollToRealTime();
  }, [effectiveMc, logScale]);

  const handleScreenshot = useCallback(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const url = chart.getConvertPictureUrl(true, "png", "#080808");
    const a = document.createElement("a");
    a.href = url;
    const sym = (token?.symbol ?? "chart").replace(/[^\w.-]+/g, "_");
    a.download = `unrlzd-${sym}-${tf}.png`;
    a.click();
  }, [token?.symbol, tf]);

  const handleFullscreen = useCallback(() => {
    const el = panelRef.current;
    if (!el) return;
    if (document.fullscreenElement === el) {
      void document.exitFullscreen?.();
    } else {
      void el.requestFullscreen?.().catch(() => {});
    }
  }, []);

  const zoomVisibleBars = useCallback((count: number | null) => {
    const chart = chartRef.current;
    const hostW = canvasHostRef.current?.clientWidth ?? 700;
    if (!chart || barsRef.current.length === 0) return;
    const plotW = Math.max(200, hostW - 84);
    const target = count === null ? barsRef.current.length : Math.min(barsRef.current.length, count);
    const space = Math.max(2, Math.min(32, Math.floor((plotW - 16) / Math.max(10, target))));
    chart.setBarSpace(space);
    chart.scrollToRealTime();
  }, []);

  const displayBar =
    hoverIdx !== null && klineBars[hoverIdx]
      ? klineBars[hoverIdx]!
      : liveTailBar ?? klineBars[klineBars.length - 1] ?? null;

  // Always show a real volume on initial load (fall back to latest non-zero bar or 24h vol, never stuck on "--")
  const volReadout = useMemo(() => {
    if (!displayBar) return null;
    if (typeof displayBar.volume === "number" && displayBar.volume > 0) {
      return { label: "Vol", value: formatCompactUsd(displayBar.volume) };
    }
    if (hoverIdx !== null) {
      return { label: "Vol", value: "$0" };
    }
    for (let i = klineBars.length - 1; i >= 0; i--) {
      const v = klineBars[i]?.volume ?? 0;
      if (v > 0) return { label: "Vol", value: formatCompactUsd(v) };
    }
    if (token?.vol24hUsd && token.vol24hUsd > 0) {
      return { label: "24h Vol", value: formatCompactUsd(token.vol24hUsd) };
    }
    return { label: "Vol", value: "$0" };
  }, [displayBar, hoverIdx, klineBars, token?.vol24hUsd]);

  const barDeltaPct =
    displayBar && displayBar.open > 0 ? ((displayBar.close - displayBar.open) / displayBar.open) * 100 : null;
  const barUp = barDeltaPct === null ? true : barDeltaPct >= 0;

  const activeIndList = useMemo(
    () => INDICATOR_DEFS.filter((d) => enabledInds[d.id] && d.id !== "VOL"),
    [enabledInds],
  );

  const fmtVal = (v: number) => (effectiveMc ? formatCompactUsd(v) : formatTokenPrice(v));
  const activePopoverHit = pinnedHit ?? hoverHit;
  const markerCount = props.fills?.length ?? 0;

  return (
    <div
      ref={panelRef}
      className={`mvp-chart-panel ${isFullscreen ? "is-fullscreen" : ""}`}
      style={props.height && !isFullscreen ? { height: props.height } : undefined}
      data-testid="mvp-kline-panel"
    >
      {/* Top Chart Toolbar (single clean scrollable row on phone) */}
      <div className="mvp-chart-toolbar" data-testid="mvp-chart-toolbar">
        <div className="mvp-chart-tfs" role="tablist" aria-label="Chart timeframe">
          {TIMEFRAMES.map((item) => (
            <button
              key={item}
              type="button"
              role="tab"
              aria-selected={tf === item}
              className={`mvp-ct-btn num ${tf === item ? "active" : ""}`}
              onClick={() => setTf(item)}
            >
              {item}
            </button>
          ))}
        </div>

        <span className="mvp-ct-sep" aria-hidden="true" />

        <div className="mvp-ind-wrap" ref={indMenuRef}>
          <button
            ref={indBtnRef}
            type="button"
            className={`mvp-ct-toggle ${indOpen ? "active" : ""}`}
            aria-expanded={indOpen}
            onClick={() => {
              setIndOpen((o) => {
                const next = !o;
                if (next && indBtnRef.current) {
                  const r = indBtnRef.current.getBoundingClientRect();
                  const left = Math.min(Math.max(8, Math.round(r.left)), window.innerWidth - 224);
                  setIndPos({ top: Math.round(r.bottom + 6), left });
                }
                return next;
              });
            }}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
              <path d="M2.5 11.5L6 6.5l3 3 4.5-6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span className="mvp-ct-lbl-full">Indicators</span>
            <span className="mvp-ct-lbl-short">Ind</span>
          </button>

          {indOpen && (
            <div
              className="mvp-ind-popover"
              role="menu"
              aria-label="Chart indicators"
              style={indPos ? { top: indPos.top, left: indPos.left } : undefined}
            >
              <div className="mvp-ind-head">Overlays &amp; Oscillators</div>
              {INDICATOR_DEFS.map((def) => {
                const on = enabledInds[def.id];
                return (
                  <button
                    key={def.id}
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={on}
                    className={`mvp-ind-item ${on ? "on" : ""}`}
                    onClick={() =>
                      setEnabledInds((prev) => ({
                        ...prev,
                        [def.id]: !prev[def.id],
                      }))
                    }
                  >
                    <span className={`mvp-ind-check ${on ? "on" : ""}`}>{on ? "✓" : ""}</span>
                    <span className="mvp-ind-name">{def.label}</span>
                    <span className="mvp-ind-sub num">{def.sub}</span>
                    <span className="mvp-ind-swatch" style={{ background: def.colors[0] }} aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <span className="mvp-ct-sep" aria-hidden="true" />

        <button
          type="button"
          className="mvp-ct-toggle"
          data-testid="chart-unit-toggle"
          disabled={!canMcap}
          title={canMcap ? "Toggle Price / Market Cap" : "Market cap unavailable"}
          onClick={() => setMcMode((m) => !m)}
        >
          <span className={!effectiveMc ? "mvp-ct-lit" : "mvp-ct-dim"}>Price</span>
          <span className="mvp-ct-dim">/</span>
          <span className={effectiveMc ? "mvp-ct-lit" : "mvp-ct-dim"}>
            <span className="mvp-ct-lbl-full">MCap</span>
            <span className="mvp-ct-lbl-short">MC</span>
          </span>
        </button>

        <span className="mvp-ct-sep" aria-hidden="true" />

        {/* Circular B/S Trade Markers Toggle */}
        <button
          type="button"
          className={`mvp-ct-toggle mvp-ct-markers-btn ${showMarkers ? "active" : ""}`}
          data-testid="chart-markers-toggle"
          aria-pressed={showMarkers}
          title={showMarkers ? "Hide buy & sell markers" : "Show buy & sell markers"}
          onClick={() => setShowMarkers((s) => !s)}
        >
          <span className="mvp-bs-dots" aria-hidden="true">
            <span className="mvp-bs-dot buy">B</span>
            <span className="mvp-bs-dot sell">S</span>
          </span>
          <span className="mvp-ct-lbl-full">Trades</span>
          {markerCount > 0 && <span className="mvp-bs-cnt num">{markerCount}</span>}
        </button>

        {/* Mobile-only compact drawing tools toggle */}
        <button
          type="button"
          className={`mvp-ct-toggle mvp-ct-mobile-tools ${mobileToolsOpen || drawings.activeToolId ? "active" : ""}`}
          data-testid="mobile-draw-tools-btn"
          aria-expanded={mobileToolsOpen}
          title="Chart drawing tools"
          onClick={() => setMobileToolsOpen((o) => !o)}
        >
          <ToolIcon name="pencil" size={13} />
          <span>Tools</span>
        </button>

        <span className="mvp-ct-sep mvp-ct-desktop-only" aria-hidden="true" />

        <button
          type="button"
          className={`mvp-ct-btn mvp-ct-desktop-only num ${logScale ? "active" : ""}`}
          title="Logarithmic price scale"
          onClick={() => setLogScale((l) => !l)}
        >
          log
        </button>
        <button
          type="button"
          className={`mvp-ct-btn mvp-ct-desktop-only num ${autoScale ? "active" : ""}`}
          title="Auto-fit price axis"
          onClick={handleAutoScale}
        >
          auto
        </button>

        <span className="mvp-ct-grow mvp-ct-desktop-only" />

        <button
          type="button"
          className="mvp-ct-ico mvp-ct-desktop-only"
          title="Download PNG screenshot"
          aria-label="Screenshot chart"
          onClick={handleScreenshot}
        >
          <ToolIcon name="camera" size={14} />
        </button>
        <button
          type="button"
          className="mvp-ct-ico mvp-ct-desktop-only"
          title={isFullscreen ? "Exit fullscreen" : "Fullscreen chart"}
          aria-label={isFullscreen ? "Exit fullscreen" : "Fullscreen chart"}
          onClick={handleFullscreen}
        >
          <ToolIcon name={isFullscreen ? "shrink" : "expand"} size={14} />
        </button>
      </div>

      {/* Main Chart Row */}
      <div className="mvp-chart-body">
        <DrawToolbar
          chart={chartInstance}
          controller={drawings}
          mobileOpen={mobileToolsOpen}
          onCloseMobile={() => setMobileToolsOpen(false)}
        />

        <div className="mvp-canvas-wrap">
          <div ref={canvasHostRef} className="mvp-kline-host" data-testid="kline-canvas-host" />

          {/* Active drawing tool inline consumer hint */}
          {activeTool && (
            <div className="mvp-draw-active-pill" role="status" data-testid="active-draw-hint">
              <ToolIcon name={activeTool.icon} size={13} />
              <span>{activeToolHint(activeTool)}</span>
              <button
                type="button"
                className="mvp-draw-active-close"
                aria-label="Cancel drawing tool"
                onClick={drawings.cancelActive}
              >
                <X size={12} />
              </button>
            </div>
          )}

          {/* Interactive B / S Marker Hover or Tap Card */}
          {activePopoverHit && showMarkers && (
            <MarkerPopover
              hit={activePopoverHit}
              hostWidth={hostSize.w}
              hostHeight={hostSize.h}
              pinned={Boolean(pinnedHit)}
              mcMode={effectiveMc}
              scaleFactor={scaleFactor}
              onClose={() => {
                setPinnedHit(null);
                setHoverHit(null);
                const chart = chartRef.current;
                if (chart) {
                  const layer = mvpChartLayers.get(chart.id);
                  if (layer) {
                    layer.pinnedKey = null;
                    layer.hoverKey = null;
                    bumpUserOverlay(chart);
                  }
                }
              }}
            />
          )}

          {token && (
            <div className="mvp-chart-legend num" aria-live="off">
              <div className="mvp-lg-row">
                <span className="mvp-lg-sym">
                  {token.symbol} · {tf} · UNRLZD
                </span>
                {displayBar ? (
                  <>
                    <span className="mvp-lg-kv mvp-lg-ohl">
                      O <span className={barUp ? "pos" : "neg"}>{fmtVal(displayBar.open)}</span>
                    </span>
                    <span className="mvp-lg-kv mvp-lg-ohl">
                      H <span className={barUp ? "pos" : "neg"}>{fmtVal(displayBar.high)}</span>
                    </span>
                    <span className="mvp-lg-kv mvp-lg-ohl">
                      L <span className={barUp ? "pos" : "neg"}>{fmtVal(displayBar.low)}</span>
                    </span>
                    <span className="mvp-lg-kv">
                      C <span className={barUp ? "pos" : "neg"}>{fmtVal(displayBar.close)}</span>
                    </span>
                    {barDeltaPct !== null && (
                      <span className={barUp ? "pos" : "neg"}>({formatSignedPct(barDeltaPct)})</span>
                    )}
                  </>
                ) : (
                  <span className="td-muted">{loading ? "Loading OHLCV..." : EMPTY_DASH}</span>
                )}
              </div>
              <div className="mvp-lg-subrow">
                {volReadout && (
                  <span className="mvp-lg-vol" data-testid="chart-vol-readout">
                    {volReadout.label} <span className={barUp ? "pos" : "neg"}>{volReadout.value}</span>
                  </span>
                )}
                {activeIndList.map((ind) => (
                  <span key={ind.id} className="mvp-lg-ind" style={{ color: ind.colors[0] }}>
                    {ind.label}({ind.sub})
                  </span>
                ))}
              </div>
            </div>
          )}

          {loading && klineBars.length === 0 && (
            <div className="mvp-chart-shimmer" aria-live="polite" data-testid="chart-loading-shimmer">
              <div className="mvp-shimmer-grid" aria-hidden="true">
                <span />
                <span />
                <span />
                <span />
              </div>
              <div className="mvp-shimmer-bars" aria-hidden="true">
                {[38, 52, 46, 61, 55, 68, 59, 44, 49, 63, 72, 66, 58, 70, 78, 69, 74, 82].map((h, i) => (
                  <span
                    key={i}
                    className="mvp-shimmer-bar"
                    style={{ height: `${h}%`, animationDelay: `${i * 55}ms` }}
                  />
                ))}
              </div>
              <div className="mvp-shimmer-pill num">
                <span className="mvp-spinner" aria-hidden="true" />
                <span>
                  Loading {token?.symbol ?? ""} {tf} candles...
                </span>
              </div>
            </div>
          )}

          {!loading && klineBars.length === 0 && token && (
            <div className="mvp-chart-overlay-msg">
              <span>No {tf} OHLCV candles yet for {token.symbol}</span>
            </div>
          )}
        </div>
      </div>

      {/* Bottom Range / UTC Clock Bar (hidden on phone for tighter mobile craft) */}
      <div className="mvp-chart-bottom">
        <div className="mvp-chart-ranges">
          <button type="button" className="mvp-ct-btn num" onClick={() => zoomVisibleBars(30)}>
            30B
          </button>
          <button type="button" className="mvp-ct-btn num" onClick={() => zoomVisibleBars(60)}>
            60B
          </button>
          <button type="button" className="mvp-ct-btn num" onClick={() => zoomVisibleBars(120)}>
            120B
          </button>
          <button type="button" className="mvp-ct-btn num" onClick={() => zoomVisibleBars(null)}>
            All
          </button>
        </div>
        <span className="mvp-ct-grow" />
        <UtcClock />
        <span className="mvp-ct-sep" aria-hidden="true" />
        <span className="mvp-chart-mode-tag num">{effectiveMc ? "MCAP" : "USD"}</span>
      </div>
    </div>
  );
}
