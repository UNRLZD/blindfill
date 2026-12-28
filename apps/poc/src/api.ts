import {
  BlindFillClient,
  ConfidentialIntentsRail,
  SolverApiError,
  deriveFarAccount,
  deriveFreshWallet,
  planStealthSplit,
  signEvmTransaction,
  signNearDelegateAction,
  signSolanaVersionedTx,
  verifyTdxAttestation,
  verifyTransferIntentPayload,
  type AttestationReport,
  type ChainId,
  type SolverFillResponse,
  type SolverQuoteResponse,
  type TraceStep,
} from "@unrlzd/blindfill";
import {
  DEFAULT_BUY_SLIPPAGE_BPS,
  DEFAULT_SELL_SLIPPAGE_BPS,
  clampSlippageBps,
  computeFittingStealthSplits,
  getMaxSafeQuoteOverheadUsd,
} from "./lib/buyLimits.js";
import { resolveLaunchpad, type Launchpad } from "./lib/launchpad.js";
import { formatUserError, markPostSendError } from "./lib/formatError.js";
import { createBackoffTracker } from "./lib/rateLimit.js";

const upstreamBackoff = createBackoffTracker();
let lastGoodCatalogCache: CatalogToken[] = [];

export function resetApiBackoffForTests(): void {
  upstreamBackoff.clear();
  lastGoodCatalogCache = [];
}

function isJsonContentType(res: Response): boolean {
  const ct = res.headers.get("content-type") ?? "";
  return ct.toLowerCase().includes("application/json");
}

function optNum(v: unknown): number | undefined {
  if (v === null || v === undefined || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function normalizeUnknownZeroChange(token: CatalogToken): CatalogToken {
  const ch24 = optNum(token.change24hPct);
  const ch5m = optNum(token.change5mPct);
  return {
    ...token,
    change24hPct: ch24 === 0 ? undefined : ch24,
    change5mPct: ch5m === 0 ? undefined : ch5m,
  };
}

export const DEFAULT_SOLVER_URL = "https://solver.unrealized.trade";
export const PINNED_TDX_APP_ID = "61efc8efa1af05aded750b9ad0f7ca27e4601a3d";
export const PINNED_TDX_MRTD =
  "2a674327c50218dba880066b349b8d559d749ed68dce33fd651c184a877d084b07a9e583767a7ad5da13ed91deec2b70";
export const PINNED_TDX_COMPOSE_HASH =
  "9fb65415dc37549420747b4e7b3a58c381f5323f4e75262913e05849a8edca8a";
export const PINNED_TDX_RTMR0 =
  "68102e7b524af310f7b7d426ce75481e36c40f5d513a9009c046e9d37e31551f0134d954b496a3357fd61d03f07ffe96";
export const PINNED_TDX_RTMR1 =
  "21d36d7a206505748362d8d6621add7d1ffd286f9f0621a9186f78f4cf83d7534453349f8ba88e4855e43c083628c33a";
export const PINNED_TDX_RTMR2 =
  "d234c5ee806a40c0290470f72eba805ef56d002a03b671b663370d9567a4fde7e0e9b16860a12bf4c5bbafa75f5a85a6";
export const PINNED_TDX_RTMR3 =
  "90dd76618ae36fead213fb8aa6547ce36bbb615642cb0db36c19ce944839c1af5fcb8c10ad73f0736ad8c6cd5aa71e45";
export const SOLVER_URL = (import.meta.env.VITE_SOLVER_URL as string | undefined) ?? DEFAULT_SOLVER_URL;
export const FAR_USDC = "nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";

export interface DemoAuthSession {
  readonly sessionToken: string;
  readonly inviteId: string;
  readonly inviteCode?: string;
  readonly disposableRootHex: string;
  readonly farAccountId: string;
  readonly budgetCapUsd: number;
  readonly maxSwapUsd: number;
  readonly remainingUsd: number;
  readonly fundedNote?: string;
}

export interface CatalogToken {
  readonly chain: ChainId;
  readonly address: string;
  readonly symbol: string;
  readonly name: string;
  readonly decimals: number;
  readonly priceUsd: number;
  readonly liquidityUsd: number;
  readonly vol24hUsd?: number;
  readonly mcapUsd?: number;
  readonly change5mPct?: number;
  readonly change24hPct?: number;
  readonly icon?: string;
  readonly bondingProgressPct?: number;
  readonly originLaunchpad?: Launchpad;
  readonly venue: string;
}

export interface PositionRecord {
  readonly id: string;
  readonly chain: ChainId;
  readonly tokenAddress: string;
  readonly tokenSymbol: string;
  readonly decimals: number;
  readonly walletIndex: number;
  readonly walletAddressW: string;
  readonly walletPublicKeyW: string;
  readonly amountRaw: string;
  readonly usdSpent: number;
  readonly initialAmountRaw?: string;
  readonly initialUsdSpent?: number;
  readonly buyTxHash: string;
  readonly buyExplorerUrl: string;
  readonly solverChainAddress: string;
  readonly buyMs: number;
  readonly openedAtMs?: number;
  readonly sold: boolean;
  readonly sellTxHash?: string;
  readonly sellExplorerUrl?: string;
  readonly sellMs?: number;
  readonly creditedUsd?: number;
  readonly realizedUsd?: number;
}

export function computeSellSliceRaw(amountRaw: string, pct: number): {
  readonly rawTotal: bigint;
  readonly sellRaw: bigint;
  readonly remainingRaw: bigint;
  readonly effectivePct: number;
  readonly isFull: boolean;
} {
  const rawTotal = BigInt(amountRaw || "0");
  const effectivePct = Math.max(1, Math.min(100, Math.round(pct)));
  if (rawTotal <= 0n) {
    return { rawTotal: 0n, sellRaw: 0n, remainingRaw: 0n, effectivePct, isFull: true };
  }
  const sellRaw = effectivePct >= 100 ? rawTotal : (rawTotal * BigInt(effectivePct)) / 100n;
  const remainingRaw = rawTotal - sellRaw;
  const isFull = effectivePct >= 100 || remainingRaw <= 0n;
  return { rawTotal, sellRaw, remainingRaw: isFull ? 0n : remainingRaw, effectivePct, isFull };
}

export function applySellFillToPosition(
  pos: PositionRecord,
  pct: number,
  fill: {
    readonly txHash: string;
    readonly explorerUrl: string;
    readonly settlementMs: number;
    readonly creditedUsd?: number;
  },
): { readonly updated: PositionRecord; readonly isFull: boolean; readonly effectivePct: number } {
  const { rawTotal, remainingRaw, effectivePct, isFull } = computeSellSliceRaw(pos.amountRaw, pct);
  const addedCredited = fill.creditedUsd ?? 0;
  const prevCredited = pos.creditedUsd ?? 0;
  const prevRealized = pos.realizedUsd ?? prevCredited;
  const initialUsdSpent = pos.initialUsdSpent ?? pos.usdSpent;
  const initialAmountRaw = pos.initialAmountRaw ?? pos.amountRaw;

  if (isFull) {
    return {
      isFull: true,
      effectivePct,
      updated: {
        ...pos,
        initialUsdSpent,
        initialAmountRaw,
        amountRaw: "0",
        usdSpent: initialUsdSpent,
        sold: true,
        sellTxHash: fill.txHash,
        sellExplorerUrl: fill.explorerUrl,
        sellMs: fill.settlementMs,
        creditedUsd: prevCredited + addedCredited,
        realizedUsd: prevRealized + addedCredited,
      },
    };
  }

  const keptRatio = rawTotal > 0n ? Number(remainingRaw) / Number(rawTotal) : Math.max(0, 1 - effectivePct / 100);
  const remainingCostUsd = Math.max(0, pos.usdSpent * keptRatio);

  return {
    isFull: false,
    effectivePct,
    updated: {
      ...pos,
      initialUsdSpent,
      initialAmountRaw,
      amountRaw: remainingRaw.toString(),
      usdSpent: remainingCostUsd,
      sold: false,
      sellTxHash: fill.txHash,
      sellExplorerUrl: fill.explorerUrl,
      sellMs: fill.settlementMs,
      creditedUsd: prevCredited + addedCredited,
      realizedUsd: prevRealized + addedCredited,
    },
  };
}

export interface RebalanceRoute {
  readonly route: string;
  readonly provider: "relay" | "1click";
  readonly etaSec: number;
  readonly quoteMs: number;
  readonly inUsd: number;
  readonly outUsd: number;
}

export type CandleTimeframe = "1m" | "5m" | "15m" | "1H" | "4H" | "1D";

export interface CandleBar {
  readonly t: number;
  readonly o: number;
  readonly h: number;
  readonly l: number;
  readonly c: number;
  readonly v: number;
}

export interface TickerQuote {
  readonly symbol: string;
  readonly priceUsd: number;
  readonly change24hPct: number;
}

export interface TokenSecurityCheck {
  readonly id: string;
  readonly label: string;
  readonly status: "pass" | "watch" | "fail";
  readonly detail?: string;
}

export interface TokenRecentTrade {
  readonly id: string;
  readonly side: "buy" | "sell";
  readonly priceUsd: number;
  readonly amountUsd: number;
  readonly tokenAmount: number;
  readonly maker: string;
  readonly timeMs: number;
  readonly txUrl?: string;
}

export interface TokenInsightsResponse {
  readonly changes: {
    readonly m5: number | null;
    readonly h1: number | null;
    readonly h4: number | null;
    readonly h24: number | null;
  };
  readonly activity24h: {
    readonly buys: number;
    readonly sells: number;
    readonly buyVolUsd: number;
    readonly sellVolUsd: number;
    readonly buyers: number;
    readonly sellers: number;
  };
  readonly security: {
    readonly passedCount: number;
    readonly watchCount: number;
    readonly checks: readonly TokenSecurityCheck[];
  };
  readonly socials: {
    readonly website: string | null;
    readonly twitter: string | null;
    readonly telegram: string | null;
    readonly explorerUrl: string | null;
  };
  readonly recentTrades: readonly TokenRecentTrade[];
  readonly holders: number | null;
  readonly createdAtMs: number | null;
}

export function normalizeCandles(raw: unknown): CandleBar[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { candles?: unknown }).candles)
      ? (raw as { candles: unknown[] }).candles
      : [];
  const out: CandleBar[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawT = Number(rec.t);
    const o = Number(rec.o);
    const h = Number(rec.h);
    const l = Number(rec.l);
    const c = Number(rec.c);
    const v = Number(rec.v ?? 0);
    if (!Number.isFinite(rawT) || !Number.isFinite(o) || !Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(c)) {
      continue;
    }
    if (o <= 0 || h <= 0 || l <= 0 || c <= 0) continue;
    const t = rawT > 1e12 ? Math.floor(rawT / 1000) : Math.floor(rawT);
    out.push({ t, o, h, l, c, v: Number.isFinite(v) && v >= 0 ? v : 0 });
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

export function normalizeTickers(raw: unknown): TickerQuote[] {
  const pushValid = (arr: TickerQuote[], sym: unknown, price: unknown, chg: unknown) => {
    const symbol = typeof sym === "string" ? sym.trim().toUpperCase() : "";
    const priceUsd = Number(price);
    const change24hPct = Number(chg ?? 0);
    if (symbol && Number.isFinite(priceUsd) && priceUsd > 0) {
      arr.push({ symbol, priceUsd, change24hPct: Number.isFinite(change24hPct) ? change24hPct : 0 });
    }
  };
  const out: TickerQuote[] = [];
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { tickers?: unknown }).tickers)
      ? (raw as { tickers: unknown[] }).tickers
      : null;
  if (list) {
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      pushValid(out, rec.symbol, rec.priceUsd ?? rec.price, rec.change24hPct ?? rec.change24h ?? rec.changePct);
    }
    return out;
  }
  if (raw && typeof raw === "object") {
    for (const [k, val] of Object.entries(raw as Record<string, unknown>)) {
      if (!val || typeof val !== "object") continue;
      const rec = val as Record<string, unknown>;
      pushValid(out, rec.symbol ?? k, rec.priceUsd ?? rec.price, rec.change24hPct ?? rec.change24h ?? rec.changePct);
    }
  }
  return out;
}

export function aggregateCandles(bars: readonly CandleBar[], bucketSec: number): CandleBar[] {
  if (bars.length === 0 || bucketSec <= 0) return [];
  const buckets = new Map<number, CandleBar>();
  for (const b of bars) {
    const key = Math.floor(b.t / bucketSec) * bucketSec;
    const prev = buckets.get(key);
    if (!prev) {
      buckets.set(key, { t: key, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v });
    } else {
      buckets.set(key, {
        t: key,
        o: prev.o,
        h: Math.max(prev.h, b.h),
        l: Math.min(prev.l, b.l),
        c: b.c,
        v: prev.v + b.v,
      });
    }
  }
  return Array.from(buckets.values()).sort((a, b) => a.t - b.t);
}

const GECKO_CHAIN_NET: Record<ChainId, string> = {
  solana: "solana",
  base: "base",
  robinhood: "robinhood",
  bnb: "bsc",
  near: "near",
};

const GECKO_TF_SPEC: Record<CandleTimeframe, { path: string; aggregate: number }> = {
  "1m": { path: "minute", aggregate: 1 },
  "5m": { path: "minute", aggregate: 5 },
  "15m": { path: "minute", aggregate: 15 },
  "1H": { path: "hour", aggregate: 1 },
  "4H": { path: "hour", aggregate: 4 },
  "1D": { path: "day", aggregate: 1 },
};

async function fetchDirectFallbackCandles(
  chain: ChainId,
  address: string,
  tf: CandleTimeframe,
  signal?: AbortSignal,
): Promise<CandleBar[]> {
  try {
    if (chain === "near") {
      const r = await fetch(
        `https://api.unrealized.trade/api/token/${encodeURIComponent(address)}/candles?tf=${encodeURIComponent(tf)}&limit=160`,
        { headers: { accept: "application/json" }, signal },
      );
      if (!r.ok) return [];
      return normalizeCandles(await r.json());
    }
    const net = GECKO_CHAIN_NET[chain];
    const normAddr = chain === "solana" ? address.trim() : address.trim().toLowerCase();
    const pr = await fetch(
      `https://api.geckoterminal.com/api/v2/networks/${net}/tokens/${encodeURIComponent(normAddr)}/pools?page=1`,
      { headers: { accept: "application/json" }, signal },
    );
    if (!pr.ok) return [];
    const pj = (await pr.json()) as { data?: Array<{ attributes?: { address?: string } }> };
    const pool = pj?.data?.[0]?.attributes?.address?.trim();
    if (!pool) return [];
    const spec = GECKO_TF_SPEC[tf] ?? GECKO_TF_SPEC["15m"];
    const or = await fetch(
      `https://api.geckoterminal.com/api/v2/networks/${net}/pools/${encodeURIComponent(pool)}/ohlcv/${spec.path}?aggregate=${spec.aggregate}&limit=150`,
      { headers: { accept: "application/json" }, signal },
    );
    if (!or.ok) return [];
    const oj = (await or.json()) as { data?: { attributes?: { ohlcv_list?: number[][] } } };
    const out: CandleBar[] = [];
    for (const row of oj?.data?.attributes?.ohlcv_list ?? []) {
      if (!Array.isArray(row) || row.length < 6) continue;
      const [t, o, h, l, c, v] = row;
      if (typeof t === "number" && typeof o === "number" && typeof h === "number" && typeof l === "number" && typeof c === "number" && o > 0 && h > 0 && l > 0 && c > 0) {
        out.push({ t, o, h, l, c, v: typeof v === "number" && v >= 0 ? v : 0 });
      }
    }
    out.sort((a, b) => a.t - b.t);
    return out;
  } catch {
    return [];
  }
}

function isLiveBrowserEnv(): boolean {
  return (
    typeof window !== "undefined" &&
    /^https?:$/i.test(window.location?.protocol ?? "") &&
    !window.location.hostname.endsWith(".local")
  );
}

export async function fetchCandles(
  chain: ChainId,
  address: string,
  tf: CandleTimeframe,
  signal?: AbortSignal,
): Promise<CandleBar[]> {
  try {
    const url = `${SOLVER_URL}/v1/candles?chain=${encodeURIComponent(chain)}&address=${encodeURIComponent(address)}&tf=${encodeURIComponent(tf)}`;
    const r = await fetch(url, { signal });
    if (r.ok) {
      const j: unknown = await r.json();
      const bars = normalizeCandles(j);
      if (bars.length > 0) return bars;
    }
    if (tf === "4H" || tf === "1D") {
      const fallbackUrl = `${SOLVER_URL}/v1/candles?chain=${encodeURIComponent(chain)}&address=${encodeURIComponent(address)}&tf=1H`;
      const fr = await fetch(fallbackUrl, { signal });
      if (fr.ok) {
        const fj: unknown = await fr.json();
        const agg = aggregateCandles(normalizeCandles(fj), tf === "4H" ? 14_400 : 86_400);
        if (agg.length > 0) return agg;
      }
    }
    if (isLiveBrowserEnv()) {
      const key = "/api/candles";
      if (upstreamBackoff.isBlocked(key)) return [];
      try {
        const edgeRes = await fetch(
          `/api/candles?chain=${encodeURIComponent(chain)}&address=${encodeURIComponent(address)}&tf=${encodeURIComponent(tf)}`,
          { signal },
        );
        if (edgeRes.status === 429) {
          upstreamBackoff.record429(key, edgeRes.headers.get("retry-after"));
          return [];
        }
        if (edgeRes.ok && isJsonContentType(edgeRes)) {
          upstreamBackoff.recordSuccess(key);
          const bars = normalizeCandles(await edgeRes.json());
          if (bars.length > 0) return bars;
        }
      } catch {
        // Stay quiet in browser mode; never hammer GeckoTerminal directly from visitors' IPs.
      }
      return [];
    }
    if (upstreamBackoff.isBlocked("geckoterminal")) return [];
    return await fetchDirectFallbackCandles(chain, address, tf, signal);
  } catch {
    return [];
  }
}

function toFiniteOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function toNonNegNumber(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function cleanHref(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return null;
}

export function logoProxyUrl(rawUrl: string): string {
  return `${SOLVER_URL}/v1/logo-proxy?url=${encodeURIComponent(rawUrl)}`;
}

export function normalizeRecentTrades(raw: unknown): TokenRecentTrade[] {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? [raw] : [];
  const out: TokenRecentTrade[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || typeof item !== "object") continue;
    const tr = item as Record<string, unknown>;
    const rawSide = typeof tr.side === "string" ? tr.side.toLowerCase() : "";
    const side: "buy" | "sell" = rawSide === "sell" ? "sell" : "buy";
    const priceUsd = toNonNegNumber(tr.priceUsd ?? tr.price);
    const amountUsd = toNonNegNumber(tr.amountUsd ?? tr.usd);
    const tokenAmount = toNonNegNumber(tr.tokenAmount ?? tr.amount);
    const rawTime = Number(tr.timeMs ?? tr.timestamp ?? tr.ts);
    const timeMs =
      Number.isFinite(rawTime) && rawTime > 0 ? (rawTime < 1e12 ? rawTime * 1000 : rawTime) : Date.now();
    const maker = typeof tr.maker === "string" ? tr.maker : typeof tr.trader === "string" ? tr.trader : "";
    const txUrl = cleanHref(tr.txUrl ?? tr.explorerUrl) ?? undefined;
    const txHash = typeof tr.txHash === "string" ? tr.txHash : typeof tr.hash === "string" ? tr.hash : "";
    if (priceUsd <= 0 && amountUsd <= 0) continue;
    out.push({
      id: typeof tr.id === "string" && tr.id ? tr.id : txHash ? `${txHash}-${side}` : `tr-${timeMs}-${i}`,
      side,
      priceUsd,
      amountUsd,
      tokenAmount,
      maker,
      timeMs,
      txUrl,
    });
  }
  out.sort((a, b) => b.timeMs - a.timeMs);
  return out;
}

export interface SettlementHealth {
  readonly status: "ok" | "unavailable";
  readonly reason: string | null;
  readonly sinceMs: number | null;
  readonly lastCheckedMs: number | null;
}

export function normalizeSettlementHealth(raw: unknown): SettlementHealth | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  if (rec.status !== "ok" && rec.status !== "unavailable") return null;
  return {
    status: rec.status,
    reason: typeof rec.reason === "string" ? rec.reason : null,
    sinceMs: typeof rec.sinceMs === "number" && Number.isFinite(rec.sinceMs) ? rec.sinceMs : null,
    lastCheckedMs: typeof rec.lastCheckedMs === "number" && Number.isFinite(rec.lastCheckedMs) ? rec.lastCheckedMs : null,
  };
}

/**
 * Fetches advisory settlement health from solver `/healthz`.
 * Strictly fail-open: returns null on any network, HTTP, or parse failure.
 */
export async function fetchSettlementHealth(signal?: AbortSignal): Promise<SettlementHealth | null> {
  try {
    const r = await fetch(`${SOLVER_URL}/healthz`, { signal });
    if (!r.ok) return null;
    const j = (await r.json()) as { settlementHealth?: unknown };
    return normalizeSettlementHealth(j?.settlementHealth);
  } catch {
    return null;
  }
}

export interface TokenStreamEvent {
  readonly candles?: readonly CandleBar[];
  readonly candle?: CandleBar;
  readonly priceUsd?: number;
  readonly trades?: readonly TokenRecentTrade[];
  readonly settlementHealth?: SettlementHealth;
}

export function parseTokenStreamPayload(raw: unknown): TokenStreamEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const candles = Array.isArray(rec.candles) ? normalizeCandles(rec.candles) : undefined;
  const singleCandleRaw = rec.candle ?? rec.bar;
  const singleList = singleCandleRaw ? normalizeCandles([singleCandleRaw]) : [];
  const candle = singleList[0];
  const rawPrice = Number(rec.priceUsd ?? rec.price);
  const priceUsd = Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : undefined;
  const tradesSource = rec.recentTrades ?? rec.trades ?? (rec.trade ? [rec.trade] : undefined);
  const trades = tradesSource ? normalizeRecentTrades(tradesSource) : undefined;
  const settlementHealth = normalizeSettlementHealth(rec.settlementHealth) ?? undefined;
  if (!candles?.length && !candle && priceUsd === undefined && !trades?.length && !settlementHealth) return null;
  return {
    candles: candles?.length ? candles : undefined,
    candle,
    priceUsd,
    trades: trades?.length ? trades : undefined,
    settlementHealth,
  };
}

export function subscribeTokenStream(
  chain: ChainId,
  address: string,
  tf: CandleTimeframe,
  onEvent: (ev: TokenStreamEvent) => void,
): () => void {
  if (typeof EventSource === "undefined") return () => {};
  let closed = false;
  let es: EventSource | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryMs = 3_000;

  const url = `${SOLVER_URL}/v1/stream?chain=${encodeURIComponent(chain)}&address=${encodeURIComponent(address)}&tf=${encodeURIComponent(tf)}`;

  const handleRaw = (data: string) => {
    try {
      const parsed: unknown = JSON.parse(data);
      const ev = parseTokenStreamPayload(parsed);
      if (ev) onEvent(ev);
    } catch {}
  };

  const connect = () => {
    if (closed) return;
    try {
      es = new EventSource(url);
    } catch {
      return;
    }
    es.onopen = () => {
      retryMs = 3_000;
    };
    const listener = (e: MessageEvent<string>) => {
      if (typeof e.data === "string") handleRaw(e.data);
    };
    es.onmessage = listener;
    es.addEventListener("snapshot", listener);
    es.addEventListener("tick", listener);
    es.addEventListener("candle", listener);
    es.addEventListener("trade", listener);
    es.addEventListener("trades", listener);
    es.onerror = () => {
      es?.close();
      es = null;
      if (closed) return;
      retryTimer = setTimeout(() => {
        retryMs = Math.min(30_000, Math.round(retryMs * 1.8));
        connect();
      }, retryMs);
    };
  };

  connect();

  return () => {
    closed = true;
    if (retryTimer) clearTimeout(retryTimer);
    es?.close();
    es = null;
  };
}

export function normalizeTokenInsights(raw: unknown): TokenInsightsResponse | null {
  if (!raw || typeof raw !== "object") return null;
  const root = raw as Record<string, unknown>;
  const src = (root.insights && typeof root.insights === "object" ? root.insights : root) as Record<string, unknown>;

  const chRaw = (src.changes && typeof src.changes === "object" ? src.changes : {}) as Record<string, unknown>;
  const actRaw = (src.activity24h && typeof src.activity24h === "object" ? src.activity24h : {}) as Record<string, unknown>;
  const secRaw = (src.security && typeof src.security === "object" ? src.security : {}) as Record<string, unknown>;
  const socRaw = (src.socials && typeof src.socials === "object" ? src.socials : {}) as Record<string, unknown>;

  const checks: TokenSecurityCheck[] = [];
  if (Array.isArray(secRaw.checks)) {
    for (let i = 0; i < secRaw.checks.length; i++) {
      const item = secRaw.checks[i];
      if (!item || typeof item !== "object") continue;
      const c = item as Record<string, unknown>;
      const label = typeof c.label === "string" && c.label.trim() ? c.label.trim() : typeof c.name === "string" ? c.name.trim() : "";
      if (!label) continue;
      const rawStatus = typeof c.status === "string" ? c.status.toLowerCase() : "";
      let status: "pass" | "watch" | "fail" = "pass";
      if (rawStatus === "fail" || rawStatus === "danger" || rawStatus === "critical") status = "fail";
      else if (rawStatus === "watch" || rawStatus === "warn" || rawStatus === "warning" || c.pass === false || c.passed === false) status = "watch";
      const detail = typeof c.detail === "string" ? c.detail : typeof c.description === "string" ? c.description : undefined;
      checks.push({
        id: typeof c.id === "string" && c.id ? c.id : `chk-${i}`,
        label,
        status,
        detail,
      });
    }
  }

  const passedCount = toFiniteOrNull(secRaw.passedCount) ?? checks.filter((c) => c.status === "pass").length;
  const watchCount = toFiniteOrNull(secRaw.watchCount) ?? checks.filter((c) => c.status !== "pass").length;
  const recentTrades = normalizeRecentTrades(src.recentTrades);

  const rawCreated = toFiniteOrNull(src.createdAtMs);
  const createdAtMs = rawCreated !== null && rawCreated > 0 ? (rawCreated < 1e12 ? rawCreated * 1000 : rawCreated) : null;

  return {
    changes: {
      m5: toFiniteOrNull(chRaw.m5),
      h1: toFiniteOrNull(chRaw.h1),
      h4: toFiniteOrNull(chRaw.h4),
      h24: toFiniteOrNull(chRaw.h24),
    },
    activity24h: {
      buys: Math.round(toNonNegNumber(actRaw.buys)),
      sells: Math.round(toNonNegNumber(actRaw.sells)),
      buyVolUsd: toNonNegNumber(actRaw.buyVolUsd),
      sellVolUsd: toNonNegNumber(actRaw.sellVolUsd),
      buyers: Math.round(toNonNegNumber(actRaw.buyers)),
      sellers: Math.round(toNonNegNumber(actRaw.sellers)),
    },
    security: {
      passedCount,
      watchCount,
      checks,
    },
    socials: {
      website: cleanHref(socRaw.website),
      twitter: cleanHref(socRaw.twitter),
      telegram: cleanHref(socRaw.telegram),
      explorerUrl: cleanHref(socRaw.explorerUrl),
    },
    recentTrades,
    holders: toFiniteOrNull(src.holders),
    createdAtMs,
  };
}

function txExplorerUrlFor(chain: ChainId, txHash: string): string | undefined {
  if (!txHash) return undefined;
  switch (chain) {
    case "solana": return `https://solscan.io/tx/${txHash}`;
    case "base": return `https://basescan.org/tx/${txHash}`;
    case "bnb": return `https://bscscan.com/tx/${txHash}`;
    case "near": return `https://nearblocks.io/txns/${txHash}`;
    case "robinhood": return `https://explorer.testnet.chain.robinhood.com/tx/${txHash}`;
  }
}

async function fetchDirectFallbackTrades(
  chain: ChainId,
  address: string,
  signal?: AbortSignal,
): Promise<TokenRecentTrade[]> {
  try {
    if (chain === "near") {
      const r = await fetch(
        `https://api.unrealized.trade/api/token/${encodeURIComponent(address)}/trades?limit=40`,
        { headers: { accept: "application/json" }, signal },
      );
      if (!r.ok) return [];
      const j = (await r.json()) as { trades?: unknown };
      return normalizeRecentTrades(j.trades ?? j);
    }
    const net = GECKO_CHAIN_NET[chain];
    const normAddr = chain === "solana" ? address.trim() : address.trim().toLowerCase();
    const pr = await fetch(
      `https://api.geckoterminal.com/api/v2/networks/${net}/tokens/${encodeURIComponent(normAddr)}/pools?page=1`,
      { headers: { accept: "application/json" }, signal },
    );
    if (!pr.ok) return [];
    const pj = (await pr.json()) as { data?: Array<{ attributes?: { address?: string } }> };
    const pool = pj?.data?.[0]?.attributes?.address?.trim();
    if (!pool) return [];
    const tr = await fetch(
      `https://api.geckoterminal.com/api/v2/networks/${net}/pools/${encodeURIComponent(pool)}/trades?trade_volume_in_usd_greater_than=0`,
      { headers: { accept: "application/json" }, signal },
    );
    if (!tr.ok) return [];
    const tj = (await tr.json()) as {
      data?: Array<{
        id?: string;
        attributes?: {
          kind?: string;
          volume_in_usd?: string;
          from_token_amount?: string;
          to_token_amount?: string;
          price_from_in_usd?: string;
          price_to_in_usd?: string;
          tx_hash?: string;
          tx_from_address?: string;
          block_timestamp?: string;
        };
      }>;
    };
    const out: TokenRecentTrade[] = [];
    for (const item of (tj.data ?? []).slice(0, 40)) {
      const a = item.attributes;
      if (!a) continue;
      const side: "buy" | "sell" = a.kind === "sell" ? "sell" : "buy";
      const amountUsd = Number(a.volume_in_usd ?? 0);
      const priceUsd = Number(side === "buy" ? (a.price_to_in_usd ?? a.price_from_in_usd ?? 0) : (a.price_from_in_usd ?? a.price_to_in_usd ?? 0));
      const rawAmt = Number(side === "buy" ? (a.to_token_amount ?? 0) : (a.from_token_amount ?? 0));
      const tokenAmount = rawAmt > 0 ? rawAmt : (priceUsd > 0 ? amountUsd / priceUsd : 0);
      const timeMs = a.block_timestamp ? Date.parse(a.block_timestamp) : Date.now();
      if (!Number.isFinite(amountUsd) || amountUsd <= 0 || !Number.isFinite(priceUsd) || priceUsd <= 0) continue;
      const txHash = a.tx_hash?.trim() ?? "";
      out.push({
        id: item.id ?? (txHash ? `${txHash}-${side}` : `gt-${timeMs}-${out.length}`),
        side,
        priceUsd,
        amountUsd,
        tokenAmount: Number.isFinite(tokenAmount) && tokenAmount > 0 ? tokenAmount : 0,
        maker: a.tx_from_address?.trim() ?? "",
        timeMs: Number.isFinite(timeMs) ? timeMs : Date.now(),
        txUrl: txExplorerUrlFor(chain, txHash),
      });
    }
    out.sort((a, b) => b.timeMs - a.timeMs);
    return out;
  } catch {
    return [];
  }
}

async function fetchDirectFallbackInsights(
  chain: ChainId,
  address: string,
  signal?: AbortSignal,
): Promise<TokenInsightsResponse | null> {
  try {
    const dsChain = DEXSCREENER_CHAIN_ID[chain];
    const [dsRes, recentTrades] = await Promise.all([
      fetch(`https://api.dexscreener.com/tokens/v1/${dsChain}/${encodeURIComponent(address)}`, {
        headers: { accept: "application/json" },
        signal,
      }).catch(() => null),
      fetchDirectFallbackTrades(chain, address, signal),
    ]);
    let top: Record<string, unknown> | undefined;
    if (dsRes?.ok) {
      const raw = (await dsRes.json()) as unknown;
      const list = Array.isArray(raw) ? raw : [];
      const pairs = list.filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object" && (p as Record<string, unknown>).chainId === dsChain));
      pairs.sort((a, b) => Number((b.liquidity as { usd?: number } | undefined)?.usd ?? 0) - Number((a.liquidity as { usd?: number } | undefined)?.usd ?? 0));
      top = pairs[0];
    }
    if (!top && recentTrades.length === 0) return null;
    const tx24 = (top?.txns as { h24?: { buys?: number; sells?: number } } | undefined)?.h24;
    const buys = toNonNegNumber(tx24?.buys);
    const sells = toNonNegNumber(tx24?.sells);
    const vol24 = toNonNegNumber((top?.volume as { h24?: number } | undefined)?.h24);
    const totalTx = buys + sells;
    const buyVolUsd = totalTx > 0 ? (vol24 * buys) / totalTx : 0;
    const sellVolUsd = totalTx > 0 ? Math.max(0, vol24 - buyVolUsd) : 0;
    const pc = top?.priceChange as { m5?: number; h1?: number; h4?: number; h24?: number } | undefined;
    const info = top?.info as { websites?: Array<{ url?: string }>; socials?: Array<{ type?: string; url?: string }> } | undefined;
    return {
      changes: { m5: toFiniteOrNull(pc?.m5), h1: toFiniteOrNull(pc?.h1), h4: toFiniteOrNull(pc?.h4), h24: toFiniteOrNull(pc?.h24) },
      activity24h: { buys, sells, buyVolUsd, sellVolUsd, buyers: 0, sellers: 0 },
      security: { passedCount: 0, watchCount: 0, checks: [] },
      socials: {
        website: cleanHref(info?.websites?.[0]?.url),
        twitter: cleanHref(info?.socials?.find((s) => s.type === "twitter")?.url),
        telegram: cleanHref(info?.socials?.find((s) => s.type === "telegram")?.url),
        explorerUrl: null,
      },
      recentTrades,
      holders: null,
      createdAtMs: toFiniteOrNull(top?.pairCreatedAt),
    };
  } catch {
    return null;
  }
}

export async function fetchTokenInsights(
  chain: ChainId,
  address: string,
  signal?: AbortSignal,
): Promise<TokenInsightsResponse | null> {
  let result: TokenInsightsResponse | null = null;
  try {
    const url = `${SOLVER_URL}/v1/token-insights?chain=${encodeURIComponent(chain)}&address=${encodeURIComponent(address)}`;
    const r = await fetch(url, { signal });
    if (r.ok) {
      const j: unknown = await r.json();
      result = normalizeTokenInsights(j);
    }
  } catch {
    // Fall through to direct fallback
  }
  if ((!result || result.recentTrades.length === 0) && isLiveBrowserEnv() && !signal?.aborted) {
    const key = "/api/insights";
    if (!upstreamBackoff.isBlocked(key)) {
      try {
        const edgeRes = await fetch(
          `/api/insights?chain=${encodeURIComponent(chain)}&address=${encodeURIComponent(address)}`,
          { signal },
        );
        if (edgeRes.status === 429) {
          upstreamBackoff.record429(key, edgeRes.headers.get("retry-after"));
        } else if (edgeRes.ok && isJsonContentType(edgeRes)) {
          upstreamBackoff.recordSuccess(key);
          const edgeInsights = normalizeTokenInsights(await edgeRes.json());
          if (edgeInsights) {
            if (!result) result = edgeInsights;
            else if (edgeInsights.recentTrades.length > 0) {
              result = { ...result, recentTrades: edgeInsights.recentTrades };
            }
          }
        }
      } catch {
        // Stay quiet in browser mode; never hammer GeckoTerminal or DexScreener directly from visitors' IPs.
      }
    }
  }
  if (!isLiveBrowserEnv()) {
    if (!result && !signal?.aborted) {
      result = await fetchDirectFallbackInsights(chain, address, signal);
    }
    if (result && result.recentTrades.length === 0 && !signal?.aborted) {
      const liveTrades = await fetchDirectFallbackTrades(chain, address, signal);
      if (liveTrades.length > 0) {
        return { ...result, recentTrades: liveTrades };
      }
    }
  }
  return result;
}

export async function fetchTickers(signal?: AbortSignal): Promise<TickerQuote[]> {
  try {
    const r = await fetch(`${SOLVER_URL}/v1/tickers`, { signal });
    if (!r.ok) return [];
    const j: unknown = await r.json();
    return normalizeTickers(j);
  } catch {
    return [];
  }
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/i, "");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

const DEMO_SEED_PREFIX = "bf_demo_root_v2:";
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const SERVER_ROOT_HEX_RE = /^(?:[0-9a-f]{64}|[0-9a-f]{128})$/i;
const fallbackSeedMemory = new Map<string, string>();

async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", data);
  return bytesToHex(new Uint8Array(digest));
}

export interface BrowserDemoSeed {
  readonly storageKey: string;
  readonly rootHex: string;
  readonly farAccountId: string;
}

/**
 * Generates or loads a browser-local 32-byte demo seed keyed by SHA-256 of the trimmed invite code.
 * The root stays strictly in browser storage and is never transmitted to /v1/demo/login.
 */
export async function getOrCreateBrowserDemoSeed(
  inviteCode: string,
  storage?: Pick<Storage, "getItem" | "setItem"> | null,
): Promise<BrowserDemoSeed> {
  const trimmed = inviteCode.trim();
  const hash = await sha256Hex(trimmed);
  const storageKey = `${DEMO_SEED_PREFIX}${hash}`;
  const store = storage === undefined ? (typeof localStorage !== "undefined" ? localStorage : null) : storage;

  let rootHex: string | null = null;
  if (store) {
    try {
      const existing = store.getItem(storageKey);
      if (existing && HEX_64_RE.test(existing)) {
        rootHex = existing.toLowerCase();
      }
    } catch {
      // Storage blocked (e.g. strict incognito) -> fall through to same-tab memory map
    }
  }
  if (!rootHex) {
    const mem = fallbackSeedMemory.get(storageKey);
    if (mem && HEX_64_RE.test(mem)) {
      rootHex = mem.toLowerCase();
    }
  }

  if (!rootHex) {
    const raw = new Uint8Array(32);
    globalThis.crypto.getRandomValues(raw);
    rootHex = bytesToHex(raw);
    let persisted = false;
    if (store) {
      try {
        store.setItem(storageKey, rootHex);
        persisted = true;
      } catch {
        persisted = false;
      }
    }
    if (!persisted) {
      fallbackSeedMemory.set(storageKey, rootHex);
    }
  }

  const far = deriveFarAccount(hexToBytes(rootHex));
  return { storageKey, rootHex, farAccountId: far.account.accountId };
}

/**
 * Extracts a normalized 64-character lowercase hex browser seed from either raw hex
 * (optional 0x prefix) or a Sovereign Recovery Kit JSON export (`rootHex` / `disposableRootHex`).
 */
export function parseSessionRecoveryKey(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const direct = trimmed.replace(/^0x/i, "");
  if (HEX_64_RE.test(direct)) return direct.toLowerCase();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      for (const field of ["rootHex", "disposableRootHex"] as const) {
        const val = typeof parsed?.[field] === "string" ? parsed[field].trim().replace(/^0x/i, "") : "";
        if (HEX_64_RE.test(val)) return val.toLowerCase();
      }
    } catch {
      return null;
    }
  }
  return null;
}

export async function deriveImportedBrowserDemoSeed(
  inviteCode: string,
  rawKeyOrJson: string,
): Promise<BrowserDemoSeed> {
  const rootHex = parseSessionRecoveryKey(rawKeyOrJson);
  if (!rootHex) {
    throw new Error("Enter a valid 64-character session key or load a Sovereign Recovery Kit (.json).");
  }
  const hash = await sha256Hex(inviteCode.trim());
  const storageKey = `${DEMO_SEED_PREFIX}${hash}`;
  const far = deriveFarAccount(hexToBytes(rootHex));
  return { storageKey, rootHex, farAccountId: far.account.accountId };
}

export function persistBrowserDemoSeed(
  seed: BrowserDemoSeed,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  const store = storage === undefined ? (typeof localStorage !== "undefined" ? localStorage : null) : storage;
  let persisted = false;
  if (store) {
    try {
      store.setItem(seed.storageKey, seed.rootHex);
      persisted = true;
    } catch {
      persisted = false;
    }
  }
  if (!persisted) {
    fallbackSeedMemory.set(seed.storageKey, seed.rootHex);
  }
}

export function resolveDemoLoginSession(
  raw: DemoAuthSession & { readonly boundFarAccountId?: string },
  localSeed: BrowserDemoSeed,
  inviteCode?: string,
): DemoAuthSession {
  const trimmedInvite = typeof inviteCode === "string" ? inviteCode.trim() : "";
  const resolvedInvite = trimmedInvite || (typeof raw.inviteCode === "string" ? raw.inviteCode.trim() : "");
  const invitePatch = resolvedInvite ? { inviteCode: resolvedInvite } : {};
  const serverRoot = typeof raw.disposableRootHex === "string" ? raw.disposableRootHex.trim() : "";
  if (SERVER_ROOT_HEX_RE.test(serverRoot)) {
    return {
      ...raw,
      ...invitePatch,
    };
  }
  const boundId = typeof raw.boundFarAccountId === "string" ? raw.boundFarAccountId.trim() : "";
  const respFarId = typeof raw.farAccountId === "string" ? raw.farAccountId.trim() : "";
  if (
    (boundId && boundId !== localSeed.farAccountId) ||
    (respFarId && respFarId !== localSeed.farAccountId)
  ) {
    throw new Error(
      "This invite code is already linked to a different browser session. Copy your session key from that browser's Zero-Custody tab and import it below.",
    );
  }
  return {
    ...raw,
    ...invitePatch,
    disposableRootHex: localSeed.rootHex,
    farAccountId: respFarId || localSeed.farAccountId,
  };
}

export async function loginInvite(inviteCode: string, recoveryKeyOrJson?: string): Promise<DemoAuthSession> {
  const trimmed = inviteCode.trim();
  const hasRecovery = Boolean(recoveryKeyOrJson && recoveryKeyOrJson.trim());
  const localSeed = hasRecovery
    ? await deriveImportedBrowserDemoSeed(trimmed, recoveryKeyOrJson!)
    : await getOrCreateBrowserDemoSeed(trimmed);
  const r = await fetch(`${SOLVER_URL}/v1/demo/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      inviteCode: trimmed,
      clientFarAccountId: localSeed.farAccountId,
    }),
  });
  const text = await r.text();
  let j: (DemoAuthSession & { error?: string; code?: string; stage?: string; boundFarAccountId?: string }) | null = null;
  try {
    j = text ? (JSON.parse(text) as DemoAuthSession & { error?: string; code?: string; stage?: string; boundFarAccountId?: string }) : null;
  } catch {
    j = null;
  }
  if (!r.ok || !j) {
    throw new SolverApiError(j?.error ?? `Login failed (${r.status}): ${text.slice(0, 200)}`, {
      status: r.status,
      code: typeof j?.code === "string" ? j.code : undefined,
      stage: typeof j?.stage === "string" ? j.stage : undefined,
    });
  }
  const resolved = resolveDemoLoginSession(j, localSeed, trimmed);
  if (hasRecovery) {
    persistBrowserDemoSeed(localSeed);
  }
  return resolved;
}

export function cleanTokenIcon(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const icon = value.trim();
  return !icon || /missing\.png(?:[?#]|$)/i.test(icon) ? undefined : icon;
}

// A graduated pool can replace the launchpad venue and omit the curve field on later polls.
const catalogOrigins = new Map<string, Launchpad>();
const fourMemeIcons = new Map<string, { expires: number; request: Promise<string | undefined> }>();

async function requestFourMemeIcon(address: string) {
  const timeout = createTimedFetchSignal(undefined, 2500);
  try {
    const response = await fetch(
      `https://four.meme/meme-api/v1/private/token/get/v2?address=${encodeURIComponent(address)}`,
      { signal: timeout.signal, credentials: "omit" },
    );
    if (!response.ok) return undefined;
    const { data } = await response.json();
    const icon = [data?.image, data?.imageUrl, data?.imgUrl, data?.logoUrl]
      .map(cleanTokenIcon).find(Boolean);
    if (icon) {
      const url = new URL(icon, "https://static.four.meme/");
      if (url.origin === "https://static.four.meme" || url.origin === "https://cdn.dexscreener.com") {
        return url.href;
      }
    }
  } catch {
    // A failed metadata lookup must never take down the market feed.
    return undefined;
  } finally {
    timeout.cleanup();
  }
}

function fourMemeIcon(address: string) {
  const key = address.toLowerCase();
  const cached = fourMemeIcons.get(key);
  if (cached && cached.expires > Date.now()) return cached.request;
  const entry = { expires: Date.now() + 60_000, request: requestFourMemeIcon(address) };
  fourMemeIcons.set(key, entry);
  void entry.request.then((icon) => {
    if (icon) entry.expires = Date.now() + 3_600_000;
  });
  return entry.request;
}

const TARGET_PER_CHAIN = 20;
const BALANCED_CHAIN_ORDER: readonly ChainId[] = ["solana", "base", "robinhood", "bnb", "near"];

function balanceChainsEqually(tokens: readonly CatalogToken[], perChain = TARGET_PER_CHAIN): CatalogToken[] {
  const buckets: Record<ChainId, Map<string, CatalogToken>> = {
    solana: new Map(),
    base: new Map(),
    robinhood: new Map(),
    bnb: new Map(),
    near: new Map(),
  };
  for (const t of tokens) {
    const b = buckets[t.chain];
    if (!b) continue;
    const key = t.chain === "solana" ? t.address : t.address.toLowerCase();
    const prev = b.get(key);
    if (!prev) {
      if (b.size < perChain) b.set(key, t);
    } else if (t.icon && !prev.icon) {
      b.set(key, { ...prev, icon: t.icon });
    }
  }
  const lists = BALANCED_CHAIN_ORDER.map((c) => Array.from(buckets[c].values()));
  const out: CatalogToken[] = [];
  for (let i = 0; i < perChain; i++) {
    for (const list of lists) {
      if (list[i]) out.push(list[i]!);
    }
  }
  return out;
}

export async function fetchCatalog(): Promise<CatalogToken[]> {
  const isLiveBrowser = isLiveBrowserEnv();

  let rawTokens: CatalogToken[] = [];
  let loadedFromEdge = false;
  if (isLiveBrowser) {
    const edgeKey = "/api/catalog";
    if (!upstreamBackoff.isBlocked(edgeKey)) {
      try {
        const er = await fetch("/api/catalog", { headers: { accept: "application/json" } });
        if (er.status === 429) {
          upstreamBackoff.record429(edgeKey, er.headers.get("retry-after"));
          if (lastGoodCatalogCache.length > 0) return lastGoodCatalogCache;
        } else if (er.ok && isJsonContentType(er)) {
          upstreamBackoff.recordSuccess(edgeKey);
          const ej = (await er.json()) as { tokens?: CatalogToken[] };
          if (Array.isArray(ej.tokens) && ej.tokens.length > 0) {
            rawTokens = ej.tokens;
            loadedFromEdge = true;
          }
        }
      } catch {
        // Fall through to solver /v1/tokens; never hammer GeckoTerminal/Four.meme directly from browser.
      }
    } else if (lastGoodCatalogCache.length > 0) {
      return lastGoodCatalogCache;
    }
  }

  if (rawTokens.length === 0) {
    const solverKey = `${SOLVER_URL}/v1/tokens`;
    if (upstreamBackoff.isBlocked(solverKey)) return lastGoodCatalogCache;
    const r = await fetch(solverKey);
    if (r.status === 429) {
      upstreamBackoff.record429(solverKey, r.headers.get("retry-after"));
      return lastGoodCatalogCache;
    }
    if (!r.ok) {
      if (lastGoodCatalogCache.length > 0) return lastGoodCatalogCache;
      throw new Error(`Catalog HTTP ${r.status}`);
    }
    upstreamBackoff.recordSuccess(solverKey);
    const j = (await r.json()) as { tokens: CatalogToken[] };
    rawTokens = (j.tokens ?? []).map(normalizeUnknownZeroChange);
  }

  if (isLiveBrowser) {
    rawTokens = balanceChainsEqually(rawTokens, TARGET_PER_CHAIN);
  }

  for (const [key, entry] of fourMemeIcons) {
    if (entry.expires <= Date.now()) fourMemeIcons.delete(key);
  }
  const result = await Promise.all(rawTokens.map(async (token) => {
    const address = token.chain === "solana" ? token.address : token.address.toLowerCase();
    const key = `${token.chain}:${address}`;
    const originLaunchpad = catalogOrigins.get(key) ?? resolveLaunchpad(token).originLaunchpad;
    if (originLaunchpad && !catalogOrigins.has(key)) {
      if (catalogOrigins.size >= 1000) catalogOrigins.delete(catalogOrigins.keys().next().value!);
      catalogOrigins.set(key, originLaunchpad);
    }
    let icon = cleanTokenIcon(token.icon);
    // Live browser relies on /api/catalog server-side icon enrichment; direct four.meme lookup runs only in non-browser tests.
    if (!isLiveBrowser && !icon && token.chain === "bnb" && originLaunchpad === "fourmeme") {
      icon = await fourMemeIcon(token.address);
    }
    return { ...token, icon, originLaunchpad: originLaunchpad ?? undefined };
  }));
  if (result.length > 0 && (loadedFromEdge || lastGoodCatalogCache.length === 0)) {
    lastGoodCatalogCache = result;
  }
  return result;
}

const DEXSCREENER_TOKENS_URL = "https://api.dexscreener.com/latest/dex/tokens";
const DEXSCREENER_CHUNK_SIZE = 30;
const DEXSCREENER_MIN_LIQUIDITY_USD = 500;
const DEXSCREENER_TIMEOUT_MS = 8_000;
const DEXSCREENER_CHAIN_ID: Record<ChainId, string> = {
  solana: "solana",
  base: "base",
  robinhood: "robinhood",
  near: "near",
  bnb: "bsc",
};

function createTimedFetchSignal(
  caller: AbortSignal | undefined,
  timeoutMs: number,
): { readonly signal: AbortSignal; readonly cleanup: () => void } {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    if (!caller) return { signal: timeoutSignal, cleanup: () => {} };
    if (typeof AbortSignal.any === "function") {
      return { signal: AbortSignal.any([caller, timeoutSignal]), cleanup: () => {} };
    }
  }
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(caller?.reason);
  if (caller?.aborted) {
    ctrl.abort(caller.reason);
  } else {
    caller?.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  return {
    signal: ctrl.signal,
    cleanup: () => {
      clearTimeout(timer);
      caller?.removeEventListener("abort", onAbort);
    },
  };
}

/**
 * Fetches live USD spot prices for open holdings that have rotated off the 30-token trending catalog.
 * Strictly validates chainId + baseToken.address (case-sensitive on Solana) and selects the highest-liquidity pool.
 */
export async function fetchOffCatalogSpotPrices(
  tokens: ReadonlyArray<{ readonly chain: ChainId; readonly address: string }>,
  signal?: AbortSignal,
): Promise<Record<string, number>> {
  const requested = new Map<string, { readonly key: string; readonly chain: ChainId; readonly address: string }>();
  const uniqueAddresses: string[] = [];
  const seenQueryAddrs = new Set<string>();

  for (const item of tokens) {
    const address = typeof item.address === "string" ? item.address.trim() : "";
    if (!address) continue;
    const key = `${item.chain}:${address.toLowerCase()}`;
    if (!requested.has(key)) {
      requested.set(key, { key, chain: item.chain, address });
    }
    const queryKey = item.chain === "solana" ? address : address.toLowerCase();
    if (!seenQueryAddrs.has(queryKey)) {
      seenQueryAddrs.add(queryKey);
      uniqueAddresses.push(address);
    }
  }

  if (requested.size === 0 || uniqueAddresses.length === 0) return {};

  // Live browsers proxy off-catalog price lookups through /api/prices with edge caching & 429 backoff.
  if (isLiveBrowserEnv()) {
    const key = "/api/prices";
    if (upstreamBackoff.isBlocked(key)) return {};
    const out: Record<string, number> = {};
    const reqList = Array.from(requested.values());
    for (let i = 0; i < reqList.length; i += DEXSCREENER_CHUNK_SIZE) {
      if (signal?.aborted || upstreamBackoff.isBlocked(key)) break;
      const chunk = reqList.slice(i, i + DEXSCREENER_CHUNK_SIZE);
      const targets = chunk.map((item) => `${item.chain}:${item.address}`).join(",");
      const timed = createTimedFetchSignal(signal, DEXSCREENER_TIMEOUT_MS);
      try {
        const r = await fetch(`/api/prices?targets=${encodeURIComponent(targets)}`, { signal: timed.signal });
        if (r.status === 429) {
          upstreamBackoff.record429(key, r.headers.get("retry-after"));
          break;
        }
        if (!r.ok || !isJsonContentType(r)) continue;
        upstreamBackoff.recordSuccess(key);
        const raw = (await r.json()) as { prices?: Record<string, unknown> };
        for (const [k, v] of Object.entries(raw?.prices ?? {})) {
          const n = Number(v);
          if (Number.isFinite(n) && n > 0) out[k] = n;
        }
      } catch {
        // Stay quiet in browser mode; never hammer DexScreener directly.
      } finally {
        timed.cleanup();
      }
    }
    return out;
  }

  // Non-browser / unit-test path: query DexScreener directly with 429 backoff.
  if (upstreamBackoff.isBlocked("dexscreener")) return {};

  // Index requested tokens by `${dexChainId}:${addressLower}` for O(1) lookup per pair
  const byChainAndAddrLower = new Map<
    string,
    Array<{ readonly key: string; readonly chain: ChainId; readonly address: string }>
  >();
  for (const req of requested.values()) {
    const lookupKey = `${DEXSCREENER_CHAIN_ID[req.chain]}:${req.address.toLowerCase()}`;
    const list = byChainAndAddrLower.get(lookupKey);
    if (list) list.push(req);
    else byChainAndAddrLower.set(lookupKey, [req]);
  }

  const best = new Map<string, { readonly priceUsd: number; readonly liquidityUsd: number; readonly volume24h: number }>();

  for (let i = 0; i < uniqueAddresses.length; i += DEXSCREENER_CHUNK_SIZE) {
    if (signal?.aborted || upstreamBackoff.isBlocked("dexscreener")) break;
    const chunk = uniqueAddresses.slice(i, i + DEXSCREENER_CHUNK_SIZE);
    const url = `${DEXSCREENER_TOKENS_URL}/${chunk.map((a) => encodeURIComponent(a)).join(",")}`;
    const timed = createTimedFetchSignal(signal, DEXSCREENER_TIMEOUT_MS);
    try {
      const r = await fetch(url, { signal: timed.signal });
      if (r.status === 429) {
        upstreamBackoff.record429("dexscreener", r.headers.get("retry-after"));
        break;
      }
      if (!r.ok) continue;
      upstreamBackoff.recordSuccess("dexscreener");
      const raw: unknown = await r.json();
      const pairs =
        raw && typeof raw === "object" && Array.isArray((raw as { pairs?: unknown }).pairs)
          ? (raw as { pairs: unknown[] }).pairs
          : null;
      if (!pairs) continue;

      for (const item of pairs) {
        if (!item || typeof item !== "object") continue;
        const pair = item as Record<string, unknown>;
        const pairChain = typeof pair.chainId === "string" ? pair.chainId : "";
        const baseTok =
          pair.baseToken && typeof pair.baseToken === "object"
            ? (pair.baseToken as Record<string, unknown>)
            : null;
        const baseAddr = typeof baseTok?.address === "string" ? baseTok.address.trim() : "";
        if (!pairChain || !baseAddr) continue;

        const candidates = byChainAndAddrLower.get(`${pairChain}:${baseAddr.toLowerCase()}`);
        if (!candidates) continue;

        const priceUsd = Number(pair.priceUsd);
        if (!Number.isFinite(priceUsd) || priceUsd <= 0) continue;

        const liqObj =
          pair.liquidity && typeof pair.liquidity === "object"
            ? (pair.liquidity as Record<string, unknown>)
            : null;
        const volObj =
          pair.volume && typeof pair.volume === "object"
            ? (pair.volume as Record<string, unknown>)
            : null;
        const rawLiq = Number(liqObj?.usd ?? 0);
        const rawVol = Number(volObj?.h24 ?? 0);
        const liquidityUsd = Number.isFinite(rawLiq) && rawLiq > 0 ? rawLiq : 0;
        if (liquidityUsd < DEXSCREENER_MIN_LIQUIDITY_USD) continue;
        const volume24h = Number.isFinite(rawVol) && rawVol > 0 ? rawVol : 0;

        for (const req of candidates) {
          if (pairChain !== DEXSCREENER_CHAIN_ID[req.chain]) continue;
          const addrMatches =
            req.chain === "solana"
              ? baseAddr === req.address
              : baseAddr.toLowerCase() === req.address.toLowerCase();
          if (!addrMatches) continue;

          const prev = best.get(req.key);
          if (
            !prev ||
            liquidityUsd > prev.liquidityUsd ||
            (liquidityUsd === prev.liquidityUsd && volume24h > prev.volume24h)
          ) {
            best.set(req.key, { priceUsd, liquidityUsd, volume24h });
          }
        }
      }
    } catch {
      // Rate-limited, offline, timed out, or aborted -> degrade gracefully without crashing UI
      continue;
    } finally {
      timed.cleanup();
    }
  }

  const out: Record<string, number> = {};
  for (const [k, entry] of best) {
    out[k] = entry.priceUsd;
  }
  return out;
}

export interface EvaluatedAttestation {
  readonly isLiveTdx: boolean;
  readonly verified: boolean;
  readonly check: { readonly ok: boolean; readonly reason?: string } | null;
  readonly rawQuoteBytes: number;
  readonly verificationUrl: string | null;
}

/**
 * Checks pinned solver attestation metadata (MRTD, composeHash, RTMR3, Trust Center URL).
 * Metadata alone is NOT sufficient for "Verified" or "Live Sealed Enclave" badges; callers MUST
 * also require cryptographic quote verification via `inspect()` in `src/proof/report.ts`.
 */
export function evaluateLiveAttestation(
  attestation: AttestationReport | null | undefined,
): EvaluatedAttestation {
  if (!attestation) {
    return { isLiveTdx: false, verified: false, check: null, rawQuoteBytes: 0, verificationUrl: null };
  }
  const baseCheck = verifyTdxAttestation(attestation, [PINNED_TDX_MRTD]);
  const composeMatches = (attestation.composeHash?.trim().toLowerCase() ?? "") === PINNED_TDX_COMPOSE_HASH;
  const rawRtmr3 = attestation.rtmrs?.rtmr3 ?? attestation.rtmrs?.["3"] ?? null;
  const rtmr3Matches = (rawRtmr3?.trim().toLowerCase() ?? "") === PINNED_TDX_RTMR3;
  const check =
    baseCheck.ok && !composeMatches
      ? { ok: false, reason: "TDX compose_hash does not match pinned enclave release" }
      : baseCheck.ok && !rtmr3Matches
        ? { ok: false, reason: "TDX RTMR3 does not match pinned enclave release" }
        : baseCheck;
  const rawHex = attestation.rawQuoteHex?.replace(/^0x/i, "").trim() ?? "";
  const rawQuoteBytes = rawHex.length > 0 ? Math.floor(rawHex.length / 2) : 0;
  const isLiveTdx = Boolean(attestation.teeVerified && attestation.mode === "phase2-intel-tdx");
  let verificationUrl: string | null = null;
  if (attestation.verificationUrl) {
    try {
      const parsed = new URL(attestation.verificationUrl.trim());
      if (parsed.protocol === "https:" && parsed.hostname === "trust.phala.com") {
        verificationUrl = parsed.toString();
      }
    } catch {
      verificationUrl = null;
    }
  }
  return {
    isLiveTdx,
    verified: isLiveTdx && check.ok,
    check,
    rawQuoteBytes,
    verificationUrl,
  };
}

export async function fetchAttestation(): Promise<AttestationReport> {
  const r = await fetch(`${SOLVER_URL}/v1/attestation`);
  if (!r.ok) throw new Error(`Attestation HTTP ${r.status}`);
  return (await r.json()) as AttestationReport;
}

export async function fetchRebalanceQuotes(): Promise<RebalanceRoute[]> {
  const r = await fetch(`${SOLVER_URL}/v1/rebalance-quotes`);
  const j = (await r.json()) as { routes: RebalanceRoute[] };
  return j.routes ?? [];
}

export async function readFarUsdcBalance(session: DemoAuthSession): Promise<number> {
  const root = hexToBytes(session.disposableRootHex);
  const far = deriveFarAccount(root);
  const rail = new ConfidentialIntentsRail({
    baseUrl: `${SOLVER_URL}/v1/rail`,
    headers: { "x-demo-token": session.sessionToken },
  });
  await rail.authenticate(far.account, (p) => far.signRawPayload(p));
  const bals = await rail.getPrivateBalance(far.account);
  const hit = bals.find((b) => b.tokenId === FAR_USDC || b.tokenId.endsWith(`:${FAR_USDC}`));
  return Number(hit?.available ?? 0) / 1_000_000;
}

export interface LiveExecutionCallbacks {
  onTraceUpdate(steps: TraceStep[], rawSignedPayload?: string): void;
  onWalletAttempted?(index: number): void;
  onPosition?(pos: PositionRecord): void;
}

export async function executePrivateBuy(params: {
  readonly session: DemoAuthSession;
  readonly token: CatalogToken;
  readonly usdAmount: number;
  readonly walletIndex: number;
  readonly slippageBps?: number;
  readonly stealthSliceLabel?: string;
  readonly cb: LiveExecutionCallbacks;
}): Promise<{ fill: SolverFillResponse; quote: SolverQuoteResponse; position: PositionRecord; signedPayload: string }> {
  const { session, token, usdAmount, walletIndex, cb } = params;
  const effectiveSlippageBps = clampSlippageBps(
    params.slippageBps ?? DEFAULT_BUY_SLIPPAGE_BPS,
    DEFAULT_BUY_SLIPPAGE_BPS,
  );
  const root = hexToBytes(session.disposableRootHex);
  const far = deriveFarAccount(root);
  const w = deriveFreshWallet(root, token.chain, walletIndex);
  const rail = new ConfidentialIntentsRail({
    baseUrl: `${SOLVER_URL}/v1/rail`,
    headers: { "x-demo-token": session.sessionToken },
  });
  const client = new BlindFillClient({
    solverUrl: SOLVER_URL,
    demoToken: session.sessionToken,
    maxPriceDeviationBps: 1_500,
    priceOracle:
      token.priceUsd > 0
        ? {
            getReferenceUsd: async (_c, tokAddr, rawAmt) => {
              if (tokAddr === FAR_USDC) return Number(rawAmt) / 1_000_000;
              if (tokAddr.toLowerCase() === token.address.toLowerCase()) {
                return (Number(rawAmt) / 10 ** token.decimals) * token.priceUsd;
              }
              return null;
            },
          }
        : undefined,
  });

  const steps: TraceStep[] = [];
  const t0 = performance.now();
  steps.push({
    step: "derive-w",
    label: `Derived fresh 0-history ${token.chain.toUpperCase()} wallet W_${walletIndex}`,
    ms: Math.round(performance.now() - t0),
    detail: `${w.address} (${w.path})`,
  });
  cb.onTraceUpdate([...steps]);

  const tQ = performance.now();
  const quote = await client.quote({
    chain: token.chain,
    side: "buy",
    tokenIn: FAR_USDC,
    tokenOut: token.address,
    amountIn: String(Math.round(usdAmount * 1_000_000)),
    slippageBps: effectiveSlippageBps,
    userFarId: far.account.accountId,
    builderCode: "unrlzd-poc",
    builderFeeBps: 10,
  });
  const maxSafeOverhead = getMaxSafeQuoteOverheadUsd(token.chain);
  if (quote.payAmountUsd > usdAmount + maxSafeOverhead || quote.payAmountUsd > session.maxSwapUsd + maxSafeOverhead) {
    throw new Error(`Quote payAmount $${quote.payAmountUsd.toFixed(3)} exceeds safe cap`);
  }
  steps.push({
    step: "solver-quote",
    label: "Solver quote & float reservation (15 s lock)",
    ms: Math.round(performance.now() - tQ),
    detail: `Pay $${quote.payAmountUsd.toFixed(3)} USDC incl. ${quote.refundableOverhead.nativeSymbol} overhead ($${quote.refundableOverhead.usdEstimate.toFixed(3)})`,
  });
  cb.onTraceUpdate([...steps]);

  let payloadToSign: string;
  let depAddress: string;
  let signPrepMs = 0;
  if (quote.depositAddress && quote.unsignedPaymentPayload) {
    depAddress = quote.depositAddress;
    payloadToSign = quote.unsignedPaymentPayload;
    verifyTransferIntentPayload(payloadToSign, far.account.accountId, depAddress, FAR_USDC, quote.payAmount);
  } else {
    const unsigned = await rail.createPaymentIntent({
      from: far.account,
      toFarAccountId: quote.solverFarId,
      assetId: FAR_USDC,
      amount: quote.payAmount,
    });
    depAddress = unsigned.depositAddress;
    payloadToSign = unsigned.payload;
    signPrepMs = unsigned.quoteMs + unsigned.generateMs;
  }

  const parsedPay = JSON.parse(payloadToSign) as {
    intents?: Array<{ receiver_id?: string; tokens?: Record<string, string> }>;
  };
  let movedTotal = 0n;
  for (const act of parsedPay.intents ?? []) {
    for (const v of Object.values(act.tokens ?? {})) movedTotal += BigInt(v);
  }
  if (movedTotal !== BigInt(quote.payAmount)) {
    throw new Error(`Local check refused mismatched intent total ${movedTotal} != ${quote.payAmount}`);
  }

  const signed = far.signRawPayload(payloadToSign);
  steps.push({
    step: "local-sign",
    label: "Verified & signed intents.far private payment locally on device",
    ms: signPrepMs,
    detail: `verifying_contract: intents.far · signer: ${far.account.accountId.slice(0, 10)}…`,
  });
  cb.onTraceUpdate([...steps], payloadToSign);

  cb.onWalletAttempted?.(walletIndex);
  let fill: SolverFillResponse;
  try {
    fill = await client.fill({
      quoteId: quote.quoteId,
      recipientW: w.address,
      signedPaymentIntent: signed,
      depositAddress: depAddress,
      userFarId: far.account.accountId,
    });
  } catch (err) {
    throw markPostSendError(err, "buy");
  }
  const mergedSteps = [...steps, ...fill.traceSteps];
  cb.onTraceUpdate(mergedSteps, payloadToSign);

  const position: PositionRecord = {
    id: `${fill.fillId}`,
    chain: token.chain,
    tokenAddress: token.address,
    tokenSymbol: token.symbol,
    decimals: token.decimals,
    walletIndex,
    walletAddressW: w.address,
    walletPublicKeyW: w.publicKey,
    amountRaw: fill.deliveredAmount,
    initialAmountRaw: fill.deliveredAmount,
    usdSpent: usdAmount,
    initialUsdSpent: usdAmount,
    buyTxHash: fill.txHash,
    buyExplorerUrl: fill.explorerUrl,
    solverChainAddress: fill.solverChainAddress,
    buyMs: fill.settlementMs,
    openedAtMs: Date.now(),
    sold: false,
    realizedUsd: 0,
  };
  cb.onPosition?.(position);
  return { fill, quote, position, signedPayload: payloadToSign };
}

export async function executeStealthSplitBuy(params: {
  readonly session: DemoAuthSession;
  readonly token: CatalogToken;
  readonly totalUsd: number;
  readonly startWalletIndex: number;
  readonly availableUsdc?: number | null;
  readonly slippageBps?: number;
  readonly cb: LiveExecutionCallbacks;
}): Promise<{ positions: PositionRecord[]; nextIndex: number }> {
  const fit = computeFittingStealthSplits({
    totalUsd: params.totalUsd,
    availableUsdc: params.availableUsdc,
    chain: params.token.chain,
  });
  if (!fit.ok) {
    throw new Error(fit.reason);
  }
  const plan = planStealthSplit({
    totalAmount: BigInt(Math.round(params.totalUsd * 1_000_000)),
    minSplits: 2,
    maxSplits: fit.maxSplits,
    minStepDelayMs: 1_500,
    maxStepDelayMs: 3_500,
    startWalletIndex: params.startWalletIndex,
  });

  const positions: PositionRecord[] = [];
  for (let i = 0; i < plan.slices.length; i++) {
    const slice = plan.slices[i]!;
    if (slice.delayMs > 0) {
      const waitMs = slice.delayMs - (plan.slices[slice.sliceIndex - 1]?.delayMs ?? 0);
      await new Promise((r) => setTimeout(r, waitMs));
    }
    const sliceUsd = Number(slice.amount) / 1_000_000;
    if (sliceUsd < 0.15) throw new Error(`Slice USD $${sliceUsd.toFixed(2)} too small`);
    try {
      const res = await executePrivateBuy({
        session: params.session,
        token: params.token,
        usdAmount: sliceUsd,
        walletIndex: slice.walletIndex,
        slippageBps: params.slippageBps,
        cb: params.cb,
      });
      positions.push(res.position);
    } catch (err) {
      const formatted = formatUserError(err);
      if (positions.length > 0) {
        throw new SolverApiError(
          `${positions.length} of ${plan.sliceCount} slices filled; slice ${i + 1} failed: ${formatted.message}`,
          { status: 400, code: formatted.code, stage: formatted.stage },
        );
      }
      throw err;
    }
  }
  return { positions, nextIndex: params.startWalletIndex + plan.sliceCount };
}

export async function executePrivateSell(params: {
  readonly session: DemoAuthSession;
  readonly position: PositionRecord;
  readonly sellAmountRaw?: string;
  readonly slippageBps?: number;
  readonly cb: LiveExecutionCallbacks;
}): Promise<SolverFillResponse> {
  const { session, position, cb } = params;
  const effectiveSlippageBps = clampSlippageBps(
    params.slippageBps ?? DEFAULT_SELL_SLIPPAGE_BPS,
    DEFAULT_SELL_SLIPPAGE_BPS,
  );
  const amountIn = params.sellAmountRaw ?? position.amountRaw;
  const rawSell = BigInt(amountIn || "0");
  const rawAvail = BigInt(position.amountRaw || "0");
  if (rawSell <= 0n || rawSell > rawAvail) {
    throw new Error("Sell amount must be positive and within your held balance.");
  }
  const root = hexToBytes(session.disposableRootHex);
  const far = deriveFarAccount(root);
  const w = deriveFreshWallet(root, position.chain, position.walletIndex);
  const client = new BlindFillClient({ solverUrl: SOLVER_URL, demoToken: session.sessionToken });

  const steps: TraceStep[] = [];
  const t0 = performance.now();
  const prep = await client.prepareSell({
    chain: position.chain,
    tokenAddress: position.tokenAddress,
    amountIn,
    walletAddressW: w.address,
    walletPublicKeyW: w.publicKey,
    slippageBps: effectiveSlippageBps,
    userFarId: far.account.accountId,
  });
  steps.push({
    step: "sell-prepare",
    label: `Solver prepared allowlisted ${position.chain.toUpperCase()} sell`,
    ms: Math.round(performance.now() - t0),
    detail: `Expected ≈ $${prep.expectedOutUsd.toFixed(3)} -> intents.far`,
  });
  cb.onTraceUpdate([...steps]);

  const tSign = performance.now();
  let signedPayload:
    | { kind: "solana-vtx"; signedTxBase64: string }
    | { kind: "near-delegate"; delegateActionBase64: string; signature: string }
    | { kind: "evm-steps"; signedTxsHex: string[] };

  if (prep.signingPayload.kind === "solana-vtx") {
    signedPayload = {
      kind: "solana-vtx",
      signedTxBase64: signSolanaVersionedTx(prep.signingPayload.txBase64, w.address, w.privateKey),
    };
  } else if (prep.signingPayload.kind === "near-delegate") {
    if (
      position.solverChainAddress &&
      (!prep.solverChainAddress ||
        prep.solverChainAddress.toLowerCase() !== position.solverChainAddress.toLowerCase())
    ) {
      throw new Error(
        `Refusing NEAR sell with solverChainAddress "${prep.solverChainAddress}" != attested position solver "${position.solverChainAddress}"`,
      );
    }
    if (prep.signingPayload.receiverId.toLowerCase() !== position.tokenAddress.toLowerCase()) {
      throw new Error(`Refusing NEAR sell targeting unexpected receiver ${prep.signingPayload.receiverId}`);
    }
    if (prep.signingPayload.actions.length !== 1) {
      throw new Error(`Refusing NEAR DelegateAction with unexpected action count (${prep.signingPayload.actions.length})`);
    }
    const act = prep.signingPayload.actions[0]!;
    if (act.methodName !== "ft_transfer_call" && act.methodName !== "ft_transfer") {
      throw new Error(`Refusing NEAR DelegateAction with unexpected method "${act.methodName}"`);
    }
    if (String(act.deposit) !== "1") {
      throw new Error(`Refusing NEAR ${act.methodName} with deposit "${act.deposit}" (expected "1")`);
    }
    let parsedArgs: { receiver_id?: unknown; amount?: unknown; msg?: unknown };
    try {
      parsedArgs = JSON.parse(act.argsJson) as { receiver_id?: unknown; amount?: unknown; msg?: unknown };
    } catch {
      throw new Error(`Refusing NEAR ${act.methodName} with non-JSON args`);
    }
    if (parsedArgs?.amount !== amountIn) {
      throw new Error(`Refusing NEAR ${act.methodName} with amount "${String(parsedArgs?.amount)}" (expected "${amountIn}")`);
    }
    if (act.methodName === "ft_transfer_call") {
      if (parsedArgs?.receiver_id !== "v2.ref-finance.near") {
        throw new Error(`Refusing NEAR ft_transfer_call to unexpected router "${String(parsedArgs?.receiver_id)}"`);
      }
      if (typeof parsedArgs?.msg !== "string" || !parsedArgs.msg.trim().startsWith("{")) {
        throw new Error("Refusing NEAR ft_transfer_call with missing or non-JSON swap msg");
      }
      let innerMsg: { swap_out_recipient?: unknown };
      try {
        innerMsg = JSON.parse(parsedArgs.msg) as { swap_out_recipient?: unknown };
      } catch {
        throw new Error("Refusing NEAR ft_transfer_call with malformed swap msg JSON");
      }
      if (
        !prep.solverChainAddress ||
        typeof innerMsg?.swap_out_recipient !== "string" ||
        innerMsg.swap_out_recipient.toLowerCase() !== prep.solverChainAddress.toLowerCase()
      ) {
        throw new Error(
          `Refusing NEAR sell swap_out_recipient "${String(innerMsg?.swap_out_recipient)}" != solver "${prep.solverChainAddress}"`,
        );
      }
    } else {
      if (
        !prep.solverChainAddress ||
        typeof parsedArgs?.receiver_id !== "string" ||
        parsedArgs.receiver_id.toLowerCase() !== prep.solverChainAddress.toLowerCase()
      ) {
        throw new Error(
          `Refusing NEAR ft_transfer to unexpected receiver "${String(parsedArgs?.receiver_id)}" (expected "${prep.solverChainAddress}")`,
        );
      }
    }
    const da = signNearDelegateAction(
      {
        senderId: w.address,
        publicKey: w.publicKey,
        nonce: BigInt(prep.signingPayload.nonce),
        maxBlockHeight: BigInt(prep.signingPayload.maxBlockHeight),
        receiverId: prep.signingPayload.receiverId,
        actions: prep.signingPayload.actions.map((a) => ({
          methodName: a.methodName,
          argsJson: a.argsJson,
          gas: BigInt(a.gas),
          deposit: BigInt(a.deposit),
        })),
      },
      w.privateKey,
    );
    signedPayload = { kind: "near-delegate", ...da };
  } else {
    if (
      position.solverChainAddress &&
      (!prep.solverChainAddress ||
        prep.solverChainAddress.toLowerCase() !== position.solverChainAddress.toLowerCase())
    ) {
      throw new Error(
        `Refusing EVM sell with solverChainAddress "${prep.solverChainAddress}" != attested position solver "${position.solverChainAddress}"`,
      );
    }
    const { chainId, steps: evmSteps } = prep.signingPayload;
    const expectedChainId = position.chain === "base" ? 8453 : position.chain === "bnb" ? 56 : 4663;
    const maxSteps = position.chain === "bnb" ? 5 : 3;
    if (chainId !== expectedChainId || evmSteps.length === 0 || evmSteps.length > maxSteps) {
      throw new Error(`Refusing EVM sell with unexpected chainId ${chainId} or step count ${evmSteps.length}`);
    }
    const allowedBnbRouters = new Set([
      "0x5567954cd026cebfe486062cb75848e0f1c12e58",
      "0xf5042e6ffac5a625d4e7848e0b01373d8eb9e222",
      "0x5c952063c7fc8610ffdb798152d69f0b9550762b",
      "0x10ed43c718714eb63d5aa57b78b54704e256024e",
      "0x13f4ea83d0bd40e75c8222255bc855a974568dd4",
    ]);
    const maxStepValueWei = position.chain === "bnb" ? 5_000_000_000_000_000_000n : 100_000_000_000_000n;
    const solverSweepTo = position.chain === "bnb" ? prep.solverChainAddress?.trim().toLowerCase() : undefined;
    for (const s of evmSteps) {
      const val = BigInt(s.value);
      const targetLower = s.to.trim().toLowerCase();
      const dataLower = (s.data ?? "0x").toLowerCase();
      if (val > 0n) {
        if (solverSweepTo && (s.stepId === "sweep" || s.stepId === "sweep-bonus")) {
          if (targetLower !== solverSweepTo || (dataLower !== "0x" && dataLower !== "") || val > maxStepValueWei) {
            throw new Error(`Refusing unverified BNB sweep step to ${s.to}`);
          }
          continue;
        }
        if (val > 100_000_000_000_000n) {
          throw new Error(`Refusing EVM sell step with unexpectedly large ETH value ${s.value}`);
        }
      }
      if (position.chain === "bnb" && targetLower !== position.tokenAddress.toLowerCase() && !allowedBnbRouters.has(targetLower)) {
        throw new Error(`Refusing BNB sell step targeting unallowlisted contract ${s.to}`);
      }
    }
    signedPayload = {
      kind: "evm-steps",
      signedTxsHex: evmSteps.map((s) =>
        signEvmTransaction(
          {
            chainId,
            nonce: s.nonce,
            maxPriorityFeePerGas: BigInt(s.maxPriorityFeePerGas),
            maxFeePerGas: BigInt(s.maxFeePerGas),
            gasLimit: BigInt(s.gasLimit),
            to: s.to,
            value: BigInt(s.value),
            data: s.data,
          },
          w.privateKey,
        ),
      ),
    };
  }

  steps.push({
    step: "sell-sign",
    label: `Signed locally with W_${position.walletIndex}`,
    ms: Math.round(performance.now() - tSign),
    detail: `Key ${w.address.slice(0, 12)}… stays strictly in browser memory`,
  });
  cb.onTraceUpdate([...steps]);

  let fill: SolverFillResponse;
  try {
    fill = await client.submitSell({
      quoteId: prep.quoteId,
      chain: position.chain,
      userFarId: far.account.accountId,
      walletAddressW: w.address,
      signedPayload,
    });
  } catch (err) {
    throw markPostSendError(err, "sell");
  }
  cb.onTraceUpdate([...steps, ...fill.traceSteps]);
  return fill;
}
