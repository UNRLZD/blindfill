import type { ChainId } from "@unrlzd/blindfill";
import type {
  CandleBar,
  CatalogToken,
  PositionRecord,
  TokenInsightsResponse,
  TokenSecurityCheck,
} from "../api.js";
import { resolveExactDexName } from "../components/TokenFeedRail.js";
import { clampOutlierWicks, isPlausibleLiveTick } from "./klineMath.js";

export const CHAIN_META: Record<
  ChainId,
  { label: string; short: string; icon: string; color: string; dexName: string }
> = {
  solana: { label: "Solana", short: "SOL", icon: "/chains/sol.png", color: "#50e397", dexName: "Jupiter" },
  base: { label: "Base", short: "BASE", icon: "/chains/base.svg", color: "#5b8cff", dexName: "Aerodrome" },
  robinhood: { label: "Robinhood", short: "HOOD", icon: "/chains/hood.svg", color: "#f2b543", dexName: "Uniswap" },
  near: { label: "NEAR", short: "NEAR", icon: "/chains/near.svg", color: "#f4f4f2", dexName: "Rhea" },
  bnb: { label: "BNB Chain", short: "BNB", icon: "/chains/bnb.svg", color: "#f3ba2f", dexName: "PancakeSwap" },
};

export const MINUS = "\u2212";
export const EMPTY_DASH = "--";

export interface BuyPreset {
  readonly value: string;
  readonly label: string;
}

const BUY_PRESETS_5: readonly BuyPreset[] = [
  { value: "1.00", label: "$1.00" },
  { value: "2.00", label: "$2.00" },
  { value: "3.00", label: "$3.00" },
  { value: "5.00", label: "$5.00" },
];

const BUY_PRESETS_3: readonly BuyPreset[] = [
  { value: "0.50", label: "$0.50" },
  { value: "1.00", label: "$1.00" },
  { value: "2.00", label: "$2.00" },
  { value: "3.00", label: "$3.00" },
];

const BUY_PRESETS_2: readonly BuyPreset[] = [
  { value: "0.50", label: "$0.50" },
  { value: "1.00", label: "$1.00" },
  { value: "1.50", label: "$1.50" },
  { value: "2.00", label: "$2.00" },
];

export function getBuyPresets(maxSwapUsd: number): readonly BuyPreset[] {
  if (Number.isFinite(maxSwapUsd) && maxSwapUsd >= 5) return BUY_PRESETS_5;
  if (Number.isFinite(maxSwapUsd) && maxSwapUsd >= 3) return BUY_PRESETS_3;
  return BUY_PRESETS_2;
}

const SUB_DIGITS = ["₀", "₁", "₂", "₃", "₄", "₅", "₆", "₇", "₈", "₉"];
const toSubscript = (n: number) =>
  String(n)
    .split("")
    .map((c) => SUB_DIGITS[Number(c)] ?? c)
    .join("");

export function formatCompactUsd(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n) || n <= 0) return EMPTY_DASH;
  if (n >= 1_000_000_000) return `$${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}K`;
  if (n >= 10) return `$${n.toFixed(0)}`;
  return `$${n.toFixed(2)}`;
}

export function formatCompactInt(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n) || n < 0) return EMPTY_DASH;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  return Math.round(n).toLocaleString("en-US");
}

export function formatTokenPrice(p: number | null | undefined): string {
  if (p === null || p === undefined || !Number.isFinite(p) || p <= 0) return EMPTY_DASH;
  if (p >= 1000) return `$${p.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
  if (p >= 100) return `$${p.toFixed(2)}`;
  if (p >= 1) return `$${p.toFixed(4)}`;
  if (p >= 0.01) return `$${p.toFixed(4)}`;
  if (p >= 0.0001) return `$${p.toFixed(6)}`;
  const exp = p.toExponential(3);
  const [mantissa, expPart] = exp.split("e-");
  const zeros = Number(expPart) - 1;
  const sig = (mantissa ?? "").replace(".", "").slice(0, 4);
  if (zeros >= 3 && zeros <= 12) return `$0.0${toSubscript(zeros)}${sig}`;
  return `$${p.toFixed(8)}`;
}

export function formatTokenQty(qty: number): string {
  if (!Number.isFinite(qty) || qty <= 0) return EMPTY_DASH;
  if (qty >= 1_000_000_000) return `${(qty / 1_000_000_000).toFixed(2)}B`;
  if (qty >= 1_000_000) return `${(qty / 1_000_000).toFixed(2)}M`;
  if (qty >= 1_000) return `${(qty / 1_000).toFixed(2)}K`;
  if (qty >= 1) return qty.toFixed(2);
  return qty.toFixed(4);
}

export function formatTriPct(v: number | null | undefined): { text: string; cls: "pos" | "neg" | "flat" } {
  if (v === null || v === undefined || !Number.isFinite(v)) {
    return { text: EMPTY_DASH, cls: "flat" };
  }
  if (Math.abs(v) < 0.05) {
    return { text: "0.0%", cls: "flat" };
  }
  const abs = Math.abs(v);
  const num = abs >= 1000 ? `${(abs / 1000).toFixed(1)}K` : abs >= 100 ? abs.toFixed(1) : abs.toFixed(2);
  return v > 0 ? { text: `▲ ${num}%`, cls: "pos" } : { text: `▼ ${num}%`, cls: "neg" };
}

export function formatSignedPct(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return EMPTY_DASH;
  if (Math.abs(v) < 0.005) return "0.00%";
  const sign = v > 0 ? "+" : MINUS;
  const abs = Math.abs(v);
  if (abs >= 1000) return `${sign}${(abs / 1000).toFixed(1)}K%`;
  if (abs >= 100) return `${sign}${abs.toFixed(1)}%`;
  return `${sign}${abs.toFixed(2)}%`;
}

export function formatSignedUsd(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return EMPTY_DASH;
  const sign = v > 0 ? "+" : v < 0 ? MINUS : "";
  const abs = Math.abs(v);
  if (abs >= 100_000) return `${sign}${formatCompactUsd(abs)}`;
  if (abs < 0.01 && abs > 0) return `${sign}<$0.01`;
  return `${sign}$${abs.toFixed(2)}`;
}

export function shortAddr(addr: string, head = 6, tail = 4): string {
  if (!addr) return EMPTY_DASH;
  if (addr.length <= head + tail + 2) return addr;
  return `${addr.slice(0, head)}...${addr.slice(-tail)}`;
}

export function formatRelativeAge(ms: number | null | undefined, nowMs = Date.now()): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return EMPTY_DASH;
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const m = Math.floor(diffSec / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 365) return `${d}d`;
  return `${Math.floor(d / 365)}y`;
}

export function formatHoldDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

export function heatAlpha(v: number): number {
  return Math.min(0.55, 0.06 + Math.abs(v) / 120);
}

export function defaultExplorerUrl(chain: ChainId, address: string): string {
  if (chain === "solana") return `https://solscan.io/token/${encodeURIComponent(address)}`;
  if (chain === "base") return `https://basescan.org/token/${encodeURIComponent(address)}`;
  if (chain === "near") return `https://nearblocks.io/token/${encodeURIComponent(address)}`;
  if (chain === "bnb") return `https://bscscan.com/token/${encodeURIComponent(address)}`;
  return `https://explorer.testnet.chain.robinhood.com/token/${encodeURIComponent(address)}`;
}

export function xSearchUrl(symbol: string, address: string): string {
  const q = `$${symbol} OR ${address}`;
  return `https://x.com/search?q=${encodeURIComponent(q)}&src=typed_query&f=live`;
}

export interface ComputedPositionPnl {
  readonly tokenQty: number;
  readonly entryPriceUsd: number | null;
  readonly markPriceUsd: number | null;
  readonly hasLivePrice: boolean;
  readonly costUsd: number;
  readonly valueUsd: number;
  readonly realizedUsd: number;
  readonly pnlUsd: number;
  readonly pnlPct: number;
}

export function computePositionPnl(
  pos: PositionRecord,
  catalog: readonly CatalogToken[],
  extraPrices?: Readonly<Record<string, number>>,
): ComputedPositionPnl {
  const tokenQty = Number(pos.amountRaw) / 10 ** pos.decimals;
  const initialQty = Number(pos.initialAmountRaw ?? pos.amountRaw) / 10 ** pos.decimals;
  const initialCost = pos.initialUsdSpent ?? pos.usdSpent;
  const costUsd = pos.sold ? initialCost : pos.usdSpent;
  const entryPriceUsd =
    initialQty > 0 && initialCost > 0
      ? initialCost / initialQty
      : tokenQty > 0 && pos.usdSpent > 0
        ? pos.usdSpent / tokenQty
        : null;
  const realizedUsd = pos.realizedUsd ?? (pos.sold ? (pos.creditedUsd ?? 0) : 0);

  if (pos.sold) {
    const valueUsd = pos.creditedUsd ?? realizedUsd;
    const pnlUsd = valueUsd - costUsd;
    const pnlPct = costUsd > 0 ? (pnlUsd / costUsd) * 100 : 0;
    const markPriceUsd = initialQty > 0 ? valueUsd / initialQty : entryPriceUsd;
    return {
      tokenQty: 0,
      entryPriceUsd,
      markPriceUsd,
      hasLivePrice: true,
      costUsd,
      valueUsd,
      realizedUsd: valueUsd,
      pnlUsd,
      pnlPct,
    };
  }

  const live = catalog.find(
    (c) => c.chain === pos.chain && c.address.toLowerCase() === pos.tokenAddress.toLowerCase(),
  );
  const catalogPrice =
    live && Number.isFinite(live.priceUsd) && live.priceUsd > 0 ? live.priceUsd : null;
  const key = `${pos.chain}:${pos.tokenAddress.toLowerCase()}`;
  const rawExtra = extraPrices?.[key];
  const extraPrice =
    rawExtra !== undefined && Number.isFinite(rawExtra) && rawExtra > 0 ? rawExtra : null;
  const markPriceUsd = catalogPrice ?? extraPrice;
  const hasLivePrice = markPriceUsd !== null;
  const valueUsd = markPriceUsd !== null && tokenQty > 0 ? tokenQty * markPriceUsd : costUsd;
  const pnlUsd = hasLivePrice ? valueUsd - costUsd : 0;
  const pnlPct = hasLivePrice && costUsd > 0 ? (pnlUsd / costUsd) * 100 : 0;
  return {
    tokenQty,
    entryPriceUsd,
    markPriceUsd,
    hasLivePrice,
    costUsd,
    valueUsd,
    realizedUsd,
    pnlUsd,
    pnlPct,
  };
}

export function resolveSecuritySummary(
  token: CatalogToken,
  insights: TokenInsightsResponse | null,
): { passedCount: number; watchCount: number; checks: readonly TokenSecurityCheck[] } {
  if (insights && insights.security.checks.length > 0) {
    return insights.security;
  }
  const checks: TokenSecurityCheck[] = [
    {
      id: "verified-pool",
      label: "Verified pool liquidity",
      status: token.liquidityUsd >= 25_000 ? "pass" : "watch",
      detail: `${formatCompactUsd(token.liquidityUsd)} pooled on ${resolveExactDexName(token.chain, token.venue)}`,
    },
    {
      id: "active-volume",
      label: "24h trading depth",
      status: (token.vol24hUsd ?? 0) >= 10_000 ? "pass" : "watch",
      detail: `${formatCompactUsd(token.vol24hUsd)} 24h volume`,
    },
    {
      id: "zero-custody",
      label: "Fresh wallet delivery",
      status: "pass",
      detail: "Derived locally in your browser with no funding link",
    },
    {
      id: "volatility",
      label: "24h price swing",
      status: Math.abs(token.change24hPct ?? 0) > 150 ? "watch" : "pass",
      detail: `${formatSignedPct(token.change24hPct ?? 0)} over 24h`,
    },
  ];
  const passedCount = checks.filter((c) => c.status === "pass").length;
  const watchCount = checks.length - passedCount;
  return { passedCount, watchCount, checks };
}

export type LinkedKlineBar = {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

/**
 * Port of real UNRLZD's linked(bar, prev) candle normalization (candles.ts):
 * - Drops pure quiet zero-volume flat historical bars where price didn't move from prev close.
 * - Chains each remaining candle's open to prev.close and extends high/low to enclose open/close,
 *   preventing disconnected floating dashes on low-volume tokens (e.g. SWEAT, NENE).
 */
export function normalizeLinkedCandles(
  rawBars: readonly CandleBar[],
  scaleFactor: number,
  livePriceUsd?: number | null,
): LinkedKlineBar[] {
  if (rawBars.length === 0) return [];
  const kept: CandleBar[] = [];
  for (let i = 0; i < rawBars.length; i++) {
    const b = rawBars[i]!;
    const prev = kept.length > 0 ? kept[kept.length - 1]! : null;
    const isQuietFlat =
      prev !== null &&
      b.o === b.h &&
      b.h === b.l &&
      b.l === b.c &&
      b.v === 0 &&
      b.c === prev.c;
    if (isQuietFlat && i < rawBars.length - 1) continue;
    kept.push(b);
  }

  const out: LinkedKlineBar[] = [];
  let prevClose: number | null = null;
  for (let i = 0; i < kept.length; i++) {
    const b = kept[i]!;
    const isLast = i === kept.length - 1;
    const liveRef: number = prevClose ?? b.c;
    const closeRaw: number =
      isLast && livePriceUsd && livePriceUsd > 0 && isPlausibleLiveTick(livePriceUsd, liveRef)
        ? livePriceUsd
        : b.c;
    const openRaw = prevClose !== null ? prevClose : b.o;
    const { high: highRaw, low: lowRaw } = clampOutlierWicks(openRaw, b.h, b.l, closeRaw);
    prevClose = closeRaw;
    out.push({
      timestamp: b.t * 1000,
      open: openRaw * scaleFactor,
      high: highRaw * scaleFactor,
      low: lowRaw * scaleFactor,
      close: closeRaw * scaleFactor,
      volume: b.v,
    });
  }
  return out;
}
