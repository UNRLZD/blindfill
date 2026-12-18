import { SUPPORTED_CHAINS, type ChainId } from "@unrlzd/blindfill";
import { CODEX_BARS_TTL_MS, fetchCodexCandles, resetCodexCaches } from "./codex.js";
import { getLiveNativeUsdPrice, type NativeAsset } from "./executors/price-cache.js";

export type CandleTf = "1m" | "5m" | "15m" | "1h" | "4h" | "1d";
export type TickerSymbol = "NEAR" | "SOL" | "ETH" | "BNB" | "BTC";

export const GECKO_NETWORK_ID: Readonly<Record<ChainId, string>> = {
  near: "near",
  solana: "solana",
  base: "base",
  robinhood: "robinhood",
  bnb: "bsc",
};

export interface OhlcvCandle {
  readonly t: number;
  readonly o: number;
  readonly h: number;
  readonly l: number;
  readonly c: number;
  readonly v: number;
}

export interface CandlesResponse {
  readonly chain: ChainId;
  readonly address: string;
  readonly tf: CandleTf;
  readonly candles: readonly OhlcvCandle[];
}

export interface SpotTicker {
  readonly symbol: TickerSymbol;
  readonly priceUsd: number;
  readonly change24hPct: number;
}

export interface TickersResponse {
  readonly tickers: readonly SpotTicker[];
}

export interface MarketDataOptions {
  readonly fetchFn?: typeof fetch;
  readonly getNativePriceFn?: (asset: NativeAsset) => Promise<number>;
  readonly jupiterApiKey?: string;
  readonly codexApiKey?: string;
  readonly codexMaxCallsPerDay?: number;
  /** Explicitly set to false in boot pre-warming and 4s SSE ticks so Codex CU budget is only spent on-demand. */
  readonly allowCodex?: boolean;
}

const VALID_CHAINS = new Set<ChainId>(SUPPORTED_CHAINS);
const VALID_TFS = new Set<CandleTf>(["1m", "5m", "15m", "1h", "4h", "1d"]);
const SAFE_ADDRESS_RE = /^[a-zA-Z0-9._-]{4,128}$/;
const SAFE_POOL_RE = /^[a-zA-Z0-9_-]{8,128}$/;
const TICKER_ORDER: readonly TickerSymbol[] = ["NEAR", "SOL", "ETH", "BNB", "BTC"];

const CANDLE_CACHE_TTL_MS = 120_000;
const CANDLE_EMPTY_TTL_MS = 5_000;
const CANDLE_STALE_RETRY_TTL_MS = 15_000;
const POOL_CACHE_TTL_MS = 3_600_000;
const TICKER_CACHE_TTL_MS = 30_000;
const GECKO_429_BACKOFF_MS = 15_000;
const MAX_CACHE_ENTRIES = 500;

export const TF_SECONDS: Readonly<Record<CandleTf, number>> = {
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "1h": 3_600,
  "4h": 14_400,
  "1d": 86_400,
};

interface CachedCandles {
  readonly at: number;
  readonly ttlMs: number;
  readonly data: CandlesResponse;
}

export interface PoolLookup {
  readonly poolAddress: string;
  readonly tokenSide: "base" | "quote";
  readonly at: number;
}

const candleCache = new Map<string, CachedCandles>();
const lastGoodCandles = new Map<string, CandlesResponse>();
const inFlightCandles = new Map<string, Promise<CandlesResponse>>();
const poolCache = new Map<string, PoolLookup>();
const inFlightPools = new Map<string, Promise<PoolLookup | null>>();

let tickerCache: { at: number; data: TickersResponse } | null = null;
let inFlightTickers: Promise<TickersResponse> | null = null;
let binanceBlockedUntil = 0;
let geckoBackoffUntil = 0;

/** Shared GeckoTerminal 429 circuit breaker across tokens, candles, and insights modules. */
export function isGeckoBackedOff(nowMs = Date.now()): boolean {
  return nowMs < geckoBackoffUntil;
}

export function noteGecko429(nowMs = Date.now()): void {
  geckoBackoffUntil = nowMs + GECKO_429_BACKOFF_MS;
}

export function resetGeckoBackoff(): void {
  geckoBackoffUntil = 0;
}

/** Seeds the GeckoTerminal pool cache from already-fetched catalog responses to halve upstream calls. */
export function seedGeckoPoolCache(
  chain: Exclude<ChainId, "near">,
  tokenAddress: string,
  poolAddress: string,
  tokenSide: "base" | "quote" = "base",
): void {
  const poolAddr = poolAddress.trim();
  if (!SAFE_POOL_RE.test(poolAddr)) return;
  const addrKey = chain === "solana" ? tokenAddress.trim() : tokenAddress.trim().toLowerCase();
  if (!SAFE_ADDRESS_RE.test(addrKey) || addrKey.includes("..")) return;
  const cacheKey = `${chain}:${addrKey}`;
  const existing = poolCache.get(cacheKey);
  if (existing && Date.now() - existing.at < POOL_CACHE_TTL_MS) return;
  pruneMapIfFull(poolCache);
  poolCache.set(cacheKey, { poolAddress: poolAddr, tokenSide, at: Date.now() });
}

/** Exposed strictly for unit tests to isolate cache state across cases. */
export function resetMarketDataCaches(): void {
  candleCache.clear();
  lastGoodCandles.clear();
  inFlightCandles.clear();
  poolCache.clear();
  inFlightPools.clear();
  tickerCache = null;
  inFlightTickers = null;
  binanceBlockedUntil = 0;
  geckoBackoffUntil = 0;
  resetCodexCaches();
}

/** Exposed strictly for unit tests to expire fresh candle TTL while preserving lastGoodCandles. */
export function expireCandleCacheForTests(): void {
  candleCache.clear();
}

export function parseCandleChain(raw: string | null | undefined): ChainId {
  const v = (raw ?? "").trim().toLowerCase() as ChainId;
  if (!VALID_CHAINS.has(v)) {
    throw new Error(`Invalid chain "${raw ?? ""}" (expected ${SUPPORTED_CHAINS.join("|")})`);
  }
  return v;
}

export function parseCandleTf(raw: string | null | undefined): CandleTf {
  if (!raw || !raw.trim()) return "5m";
  const v = raw.trim().toLowerCase() as CandleTf;
  if (!VALID_TFS.has(v)) {
    throw new Error(`Invalid tf "${raw}" (expected 1m|5m|15m|1h|4h|1d)`);
  }
  return v;
}

export function parseCandleAddress(raw: string | null | undefined): string {
  const v = (raw ?? "").trim();
  if (!SAFE_ADDRESS_RE.test(v) || v.includes("..")) {
    throw new Error("Invalid token address format");
  }
  return v;
}

function pruneMapIfFull<V>(map: Map<string, V>): void {
  if (map.size < MAX_CACHE_ENTRIES) return;
  const oldestKey = map.keys().next().value;
  if (oldestKey !== undefined) map.delete(oldestKey);
}

function normalizeCandles(raw: OhlcvCandle[]): OhlcvCandle[] {
  const byTs = new Map<number, OhlcvCandle>();
  for (const c of raw) {
    if (
      !Number.isFinite(c.t) ||
      c.t <= 0 ||
      !Number.isFinite(c.o) ||
      c.o <= 0 ||
      !Number.isFinite(c.h) ||
      c.h <= 0 ||
      !Number.isFinite(c.l) ||
      c.l <= 0 ||
      !Number.isFinite(c.c) ||
      c.c <= 0
    ) {
      continue;
    }
    const tSec = c.t > 1e12 ? Math.floor(c.t / 1000) : Math.floor(c.t);
    byTs.set(tSec, {
      t: tSec,
      o: c.o,
      h: c.h,
      l: c.l,
      c: c.c,
      v: Number.isFinite(c.v) && c.v >= 0 ? c.v : 0,
    });
  }
  return [...byTs.values()].sort((a, b) => a.t - b.t);
}

interface UnrlzdCandleRow {
  t?: number;
  o?: number;
  h?: number;
  l?: number;
  c?: number;
  vNear?: number;
  vUsd?: number;
  v?: number;
}

function aggregateCandlesToBuckets(sortedCandles: readonly OhlcvCandle[], bucketSec: number): OhlcvCandle[] {
  const buckets = new Map<number, OhlcvCandle>();
  for (const c of sortedCandles) {
    const bt = Math.floor(c.t / bucketSec) * bucketSec;
    const prev = buckets.get(bt);
    if (!prev) {
      buckets.set(bt, { t: bt, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v });
    } else {
      buckets.set(bt, {
        t: bt,
        o: prev.o,
        h: Math.max(prev.h, c.h),
        l: Math.min(prev.l, c.l),
        c: c.c,
        v: prev.v + c.v,
      });
    }
  }
  return [...buckets.values()].sort((a, b) => a.t - b.t);
}

async function fetchNearCandles(
  address: string,
  tf: CandleTf,
  fetchFn: typeof fetch,
  getNativePriceFn: (asset: NativeAsset) => Promise<number>,
): Promise<OhlcvCandle[] | null> {
  try {
    // Primary: UNRLZD production NEAR engine (zero rate limits, real-time NEAR candles)
    const buildUrl = (interval: CandleTf) =>
      `https://api.unrealized.trade/api/token/${encodeURIComponent(address)}/candles?tf=${interval}&limit=200`;
    let fellBackFrom4hTo1h = false;
    let [resp, nearUsd] = await Promise.all([
      fetchFn(buildUrl(tf), { signal: AbortSignal.timeout(6_000) }),
      getNativePriceFn("NEAR"),
    ]);
    // If upstream rejects 4h, fetch 1h and aggregate into proper 4h UTC buckets
    if (!resp.ok && tf === "4h") {
      resp = await fetchFn(buildUrl("1h"), { signal: AbortSignal.timeout(6_000) });
      fellBackFrom4hTo1h = true;
    }
    if (resp.ok && Number.isFinite(nearUsd) && nearUsd > 0) {
      const j = (await resp.json()) as { candles?: UnrlzdCandleRow[] };
      const rows = Array.isArray(j.candles) ? j.candles : [];
      // UNRLZD engine returns candle OHLC in NEAR (priceNear), volume in NEAR (vNear), and t in ms.
      // Convert every candle to strictly USD prices, USD volume, and Unix seconds.
      const converted: OhlcvCandle[] = [];
      for (const r of rows) {
        const t = Number(r.t ?? 0);
        const oNear = Number(r.o ?? 0);
        const hNear = Number(r.h ?? 0);
        const lNear = Number(r.l ?? 0);
        const cNear = Number(r.c ?? 0);
        const vUsd = typeof r.vUsd === "number" && Number.isFinite(r.vUsd)
          ? r.vUsd
          : Number(r.vNear ?? r.v ?? 0) * nearUsd;
        converted.push({
          t,
          o: oNear * nearUsd,
          h: hNear * nearUsd,
          l: lNear * nearUsd,
          c: cNear * nearUsd,
          v: vUsd,
        });
      }
      const normalized = normalizeCandles(converted);
      const out = fellBackFrom4hTo1h ? aggregateCandlesToBuckets(normalized, 14_400) : normalized;
      if (out.length > 0) return out;
    }
  } catch {}

  // Fallback to GeckoTerminal ONLY if UNRLZD engine returned empty or errored
  return fetchGeckoCandles("near", address, tf, fetchFn);
}

interface GeckoTokenPoolsResponse {
  data?: Array<{
    attributes?: { address?: string };
    relationships?: {
      base_token?: { data?: { id?: string } };
      quote_token?: { data?: { id?: string } };
    };
  }>;
}

export async function resolveGeckoPool(
  chain: ChainId,
  address: string,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<PoolLookup | null> {
  const addrKey = chain === "solana" ? address : address.toLowerCase();
  const cacheKey = `${chain}:${addrKey}`;
  const cached = poolCache.get(cacheKey);
  if (cached && Date.now() - cached.at < POOL_CACHE_TTL_MS) return cached;

  const existing = inFlightPools.get(cacheKey);
  if (existing) return existing;
  if (isGeckoBackedOff()) return null;

  const geckoNetwork = GECKO_NETWORK_ID[chain];
  const work = (async (): Promise<PoolLookup | null> => {
    try {
      const url = `https://api.geckoterminal.com/api/v2/networks/${geckoNetwork}/tokens/${encodeURIComponent(addrKey)}/pools?page=1`;
      const resp = await fetchFn(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(6_000),
      });
      if (resp.status === 429) {
        noteGecko429();
        return null;
      }
      if (!resp.ok) return null;
      const j = (await resp.json()) as GeckoTokenPoolsResponse;
      const needle = `_${addrKey.toLowerCase()}`;
      for (const pool of j.data ?? []) {
        const poolAddr = pool.attributes?.address?.trim() ?? "";
        if (!SAFE_POOL_RE.test(poolAddr)) continue;
        const baseId = (pool.relationships?.base_token?.data?.id ?? "").toLowerCase();
        const quoteId = (pool.relationships?.quote_token?.data?.id ?? "").toLowerCase();
        const tokenSide: "base" | "quote" = !baseId.endsWith(needle) && quoteId.endsWith(needle) ? "quote" : "base";
        const entry: PoolLookup = { poolAddress: poolAddr, tokenSide, at: Date.now() };
        pruneMapIfFull(poolCache);
        poolCache.set(cacheKey, entry);
        return entry;
      }
      return null;
    } catch {
      return null;
    }
  })().finally(() => {
    inFlightPools.delete(cacheKey);
  });

  inFlightPools.set(cacheKey, work);
  return work;
}

interface GeckoOhlcvResponse {
  data?: {
    attributes?: {
      ohlcv_list?: Array<[number, number, number, number, number, number]>;
    };
  };
}

const GECKO_TF_PARAMS: Readonly<Record<CandleTf, { readonly unit: "minute" | "hour" | "day"; readonly aggregate: number }>> = {
  "1m": { unit: "minute", aggregate: 1 },
  "5m": { unit: "minute", aggregate: 5 },
  "15m": { unit: "minute", aggregate: 15 },
  "1h": { unit: "hour", aggregate: 1 },
  "4h": { unit: "hour", aggregate: 4 },
  "1d": { unit: "day", aggregate: 1 },
};

async function fetchGeckoCandles(
  chain: ChainId,
  address: string,
  tf: CandleTf,
  fetchFn: typeof fetch,
): Promise<OhlcvCandle[] | null> {
  const pool = await resolveGeckoPool(chain, address, fetchFn);
  if (!pool || isGeckoBackedOff()) return null;

  const geckoNetwork = GECKO_NETWORK_ID[chain];
  const { unit, aggregate } = GECKO_TF_PARAMS[tf];
  const url =
    `https://api.geckoterminal.com/api/v2/networks/${geckoNetwork}/pools/${encodeURIComponent(pool.poolAddress)}` +
    `/ohlcv/${unit}?aggregate=${aggregate}&limit=200&currency=usd&token=${pool.tokenSide}`;

  try {
    const resp = await fetchFn(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(6_000),
    });
    if (resp.status === 429) {
      noteGecko429();
      return null;
    }
    if (!resp.ok) return null;
    const j = (await resp.json()) as GeckoOhlcvResponse;
    const list = j.data?.attributes?.ohlcv_list;
    if (!Array.isArray(list)) return null;
    const parsed: OhlcvCandle[] = list.map((row) => ({
      t: Number(row[0]),
      o: Number(row[1]),
      h: Number(row[2]),
      l: Number(row[3]),
      c: Number(row[4]),
      v: Number(row[5]),
    }));
    return normalizeCandles(parsed);
  } catch {
    return null;
  }
}

export async function fetchTokenCandles(
  params: { readonly chain: ChainId; readonly address: string; readonly tf: CandleTf },
  opts: MarketDataOptions = {},
): Promise<CandlesResponse> {
  const chain = parseCandleChain(params.chain);
  const address = parseCandleAddress(params.address);
  const tf = parseCandleTf(params.tf);
  const addrKey = chain === "solana" || chain === "near" ? address : address.toLowerCase();
  const cacheKey = `${chain}:${addrKey}:${tf}`;

  const now = Date.now();
  const cached = candleCache.get(cacheKey);
  if (cached && now - cached.at < cached.ttlMs) {
    return cached.data;
  }

  const inFlight = inFlightCandles.get(cacheKey);
  if (inFlight) return inFlight;

  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const getNativePriceFn = opts.getNativePriceFn ?? ((asset) => getLiveNativeUsdPrice(asset, opts.jupiterApiKey));

  const work = (async (): Promise<CandlesResponse> => {
    let rows: OhlcvCandle[] | null = null;
    let fromCodex = false;
    if (chain === "near") {
      // NEAR is always served by api.unrealized.trade at 0 Codex CUs
      rows = await fetchNearCandles(address, tf, fetchFn, getNativePriceFn);
    } else {
      if (opts.codexApiKey && opts.allowCodex !== false) {
        rows = await fetchCodexCandles(chain, address, tf, {
          codexApiKey: opts.codexApiKey,
          codexMaxCallsPerDay: opts.codexMaxCallsPerDay,
          fetchFn,
        });
        if (rows !== null && rows.length > 0) {
          fromCodex = true;
        }
      }
      if (rows === null || rows.length === 0) {
        rows = await fetchGeckoCandles(chain, address, tf, fetchFn);
      }
    }

    if (rows !== null && rows.length > 0) {
      const data: CandlesResponse = { chain, address, tf, candles: rows };
      pruneMapIfFull(candleCache);
      pruneMapIfFull(lastGoodCandles);
      candleCache.set(cacheKey, {
        at: Date.now(),
        ttlMs: fromCodex ? CODEX_BARS_TTL_MS : CANDLE_CACHE_TTL_MS,
        data,
      });
      lastGoodCandles.set(cacheKey, data);
      return data;
    }

    // Persistent last-good retention: a transient 429 or timeout NEVER wipes previously loaded candles
    const lastGood = lastGoodCandles.get(cacheKey);
    if (lastGood && lastGood.candles.length > 0) {
      pruneMapIfFull(candleCache);
      candleCache.set(cacheKey, { at: Date.now(), ttlMs: CANDLE_STALE_RETRY_TTL_MS, data: lastGood });
      return lastGood;
    }

    const empty: CandlesResponse = { chain, address, tf, candles: [] };
    pruneMapIfFull(candleCache);
    candleCache.set(cacheKey, { at: Date.now(), ttlMs: CANDLE_EMPTY_TTL_MS, data: empty });
    return empty;
  })().finally(() => {
    inFlightCandles.delete(cacheKey);
  });

  inFlightCandles.set(cacheKey, work);
  return work;
}

const BINANCE_PAIR_MAP: Readonly<Record<string, TickerSymbol>> = {
  NEARUSDT: "NEAR",
  SOLUSDT: "SOL",
  ETHUSDT: "ETH",
  BNBUSDT: "BNB",
  BTCUSDT: "BTC",
};

const COINGECKO_ID_MAP: Readonly<Record<string, TickerSymbol>> = {
  near: "NEAR",
  solana: "SOL",
  ethereum: "ETH",
  binancecoin: "BNB",
  bitcoin: "BTC",
};

function recordTicker(map: Map<TickerSymbol, SpotTicker>, symbol: TickerSymbol, priceUsd: number, change24hPct: number): void {
  if (map.has(symbol)) return;
  if (!Number.isFinite(priceUsd) || priceUsd <= 0) return;
  map.set(symbol, {
    symbol,
    priceUsd,
    change24hPct: Number.isFinite(change24hPct) ? change24hPct : 0,
  });
}

async function fillFromBinance(map: Map<TickerSymbol, SpotTicker>, fetchFn: typeof fetch): Promise<void> {
  if (Date.now() < binanceBlockedUntil) return;
  try {
    const url = "https://api.binance.com/api/v3/ticker/24hr?symbols=%5B%22NEARUSDT%22,%22SOLUSDT%22,%22ETHUSDT%22,%22BNBUSDT%22,%22BTCUSDT%22%5D";
    const resp = await fetchFn(url, { signal: AbortSignal.timeout(4_000) });
    if (resp.status === 451) {
      binanceBlockedUntil = Date.now() + 3_600_000;
      return;
    }
    if (!resp.ok) return;
    const rows = (await resp.json()) as Array<{ symbol?: string; lastPrice?: string; priceChangePercent?: string }>;
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      const sym = row.symbol ? BINANCE_PAIR_MAP[row.symbol] : undefined;
      if (!sym) continue;
      recordTicker(map, sym, Number(row.lastPrice), Number(row.priceChangePercent));
    }
  } catch {}
}

async function fillFromUnrlzdHealthz(map: Map<TickerSymbol, SpotTicker>, fetchFn: typeof fetch): Promise<void> {
  try {
    const resp = await fetchFn("https://api.unrealized.trade/healthz", { signal: AbortSignal.timeout(4_000) });
    if (!resp.ok) return;
    const j = (await resp.json()) as {
      status?: {
        nearUsd?: number;
        tickers?: Array<{ symbol?: string; usd?: number; change24hPct?: number }>;
        strip?: { majors?: Array<{ symbol?: string; usd?: number; change24hPct?: number }> };
      };
    };
    const all = [...(j.status?.tickers ?? []), ...(j.status?.strip?.majors ?? [])];
    for (const row of all) {
      const sym = (row.symbol ?? "").toUpperCase() as TickerSymbol;
      if (!TICKER_ORDER.includes(sym)) continue;
      recordTicker(map, sym, Number(row.usd), Number(row.change24hPct ?? 0));
    }
    if (!map.has("NEAR") && j.status?.nearUsd) {
      recordTicker(map, "NEAR", Number(j.status.nearUsd), 0);
    }
  } catch {}
}

async function fillFromCoinGecko(map: Map<TickerSymbol, SpotTicker>, fetchFn: typeof fetch): Promise<void> {
  try {
    const url = "https://api.coingecko.com/api/v3/simple/price?ids=near,solana,ethereum,binancecoin,bitcoin&vs_currencies=usd&include_24hr_change=true";
    const resp = await fetchFn(url, { signal: AbortSignal.timeout(4_500) });
    if (!resp.ok) return;
    const j = (await resp.json()) as Record<string, { usd?: number; usd_24h_change?: number }>;
    for (const [id, sym] of Object.entries(COINGECKO_ID_MAP)) {
      const entry = j[id];
      if (entry) recordTicker(map, sym, Number(entry.usd), Number(entry.usd_24h_change ?? 0));
    }
  } catch {}
}

export async function fetchSpotTickers(opts: MarketDataOptions = {}): Promise<TickersResponse> {
  if (tickerCache && Date.now() - tickerCache.at < TICKER_CACHE_TTL_MS) {
    return tickerCache.data;
  }
  if (inFlightTickers) return inFlightTickers;

  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const getNativePriceFn = opts.getNativePriceFn ?? ((asset) => getLiveNativeUsdPrice(asset, opts.jupiterApiKey));

  inFlightTickers = (async (): Promise<TickersResponse> => {
    const found = new Map<TickerSymbol, SpotTicker>();

    await fillFromBinance(found, fetchFn);
    if (found.size < TICKER_ORDER.length) {
      await fillFromUnrlzdHealthz(found, fetchFn);
    }
    if (found.size < TICKER_ORDER.length) {
      await fillFromCoinGecko(found, fetchFn);
    }

    // Final fallback per native asset via getLiveNativeUsdPrice so endpoint never 500s
    const missingNatives = (["NEAR", "SOL", "ETH", "BNB"] as const).filter((sym) => !found.has(sym));
    if (missingNatives.length > 0) {
      await Promise.all(
        missingNatives.map(async (sym) => {
          try {
            const px = await getNativePriceFn(sym);
            recordTicker(found, sym, px, 0);
          } catch {}
        }),
      );
    }

    // Fill any remaining missing symbols from stale cache if available
    if (found.size < TICKER_ORDER.length && tickerCache) {
      for (const prev of tickerCache.data.tickers) {
        if (!found.has(prev.symbol)) found.set(prev.symbol, prev);
      }
    }

    const tickers = TICKER_ORDER.map((sym) => found.get(sym)).filter((t): t is SpotTicker => Boolean(t));
    const data: TickersResponse = { tickers };
    if (tickers.length > 0) {
      tickerCache = { at: Date.now(), data };
    }
    return data;
  })().finally(() => {
    inFlightTickers = null;
  });

  return inFlightTickers;
}
