import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ChainId } from "@unrlzd/blindfill";
import type { CandleTf, OhlcvCandle } from "./candles.js";
import { EXPLORER_TX_URL } from "./config.js";
import { atomicWriteJson, readJsonSafe } from "./fs-atomic.js";
import type { TokenRecentTrade } from "./insights.js";

const CODEX_GRAPHQL_URL = "https://graph.codex.io/graphql";

export const DEFAULT_CODEX_MAX_CALLS_PER_DAY = 300;
export const CODEX_BARS_TTL_MS = 300_000; // 5 minutes per (chain, address, tf)
export const CODEX_EVENTS_TTL_MS = 45_000; // 45 seconds per (chain, address)
export const CODEX_ERROR_BACKOFF_MS = 60_000; // 60s circuit breaker + negative cache on any Codex error
const MAX_CACHE_ENTRIES = 500;
const MAX_EVENTS_LIMIT = 30;

/** Codex networkIds. NEAR is intentionally omitted (served at 0 CUs by api.unrealized.trade). */
export const CODEX_NETWORK_IDS: Readonly<Partial<Record<ChainId, number>>> = {
  solana: 1399811149,
  base: 8453,
  robinhood: 4663,
  bnb: 56,
};

const CODEX_RESOLUTION: Readonly<Record<CandleTf, string>> = {
  "1m": "1",
  "5m": "5",
  "15m": "15",
  "1h": "60",
  "4h": "240",
  "1d": "1D",
};

const CODEX_TF_SECONDS: Readonly<Record<CandleTf, number>> = {
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "1h": 3_600,
  "4h": 14_400,
  "1d": 86_400,
};

export interface CodexRequestOptions {
  readonly codexApiKey?: string;
  readonly codexMaxCallsPerDay?: number;
  readonly fetchFn?: typeof fetch;
  readonly nowMs?: number;
}

interface CachedEntry<T> {
  readonly at: number;
  readonly ttlMs: number;
  readonly data: T | null;
}

const barsCache = new Map<string, CachedEntry<readonly OhlcvCandle[]>>();
const inFlightBars = new Map<string, Promise<OhlcvCandle[] | null>>();
const eventsCache = new Map<string, CachedEntry<readonly TokenRecentTrade[]>>();
const inFlightEvents = new Map<string, Promise<TokenRecentTrade[] | null>>();

let dailyUtcDate = "";
let dailyCallCount = 0;
let codexBackoffUntil = 0;
let budgetPersistPath: string | undefined;

interface PersistedCodexBudget {
  readonly utcDate: string;
  readonly usedToday: number;
}

/** Enables disk persistence (`<stateDir>/codex-budget.json`) so container restarts never reset the daily CU cap. */
export function initCodexBudgetPersistence(stateDir: string | undefined): void {
  if (!stateDir) {
    budgetPersistPath = undefined;
    return;
  }
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  budgetPersistPath = join(stateDir, "codex-budget.json");
  const saved = readJsonSafe<PersistedCodexBudget>(budgetPersistPath);
  if (
    saved &&
    typeof saved === "object" &&
    typeof saved.utcDate === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(saved.utcDate) &&
    typeof saved.usedToday === "number" &&
    Number.isFinite(saved.usedToday) &&
    saved.usedToday >= 0
  ) {
    dailyUtcDate = saved.utcDate;
    dailyCallCount = Math.floor(saved.usedToday);
  }
}

function persistDailyBudget(): void {
  if (!budgetPersistPath) return;
  try {
    atomicWriteJson(budgetPersistPath, {
      utcDate: dailyUtcDate,
      usedToday: dailyCallCount,
    } satisfies PersistedCodexBudget);
  } catch {}
}

function utcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function pruneMapIfFull<V>(map: Map<string, V>): void {
  if (map.size < MAX_CACHE_ENTRIES) return;
  const oldestKey = map.keys().next().value;
  if (oldestKey !== undefined) map.delete(oldestKey);
}

function consumeDailyBudget(maxCallsPerDay: number, nowMs: number): boolean {
  const cap = Number.isFinite(maxCallsPerDay) ? Math.max(0, Math.floor(maxCallsPerDay)) : DEFAULT_CODEX_MAX_CALLS_PER_DAY;
  const today = utcDayKey(nowMs);
  if (today !== dailyUtcDate) {
    dailyUtcDate = today;
    dailyCallCount = 0;
    persistDailyBudget();
  }
  if (cap <= 0 || dailyCallCount >= cap) return false;
  dailyCallCount += 1;
  persistDailyBudget();
  return true;
}

export function getCodexBudgetState(maxCallsPerDay = DEFAULT_CODEX_MAX_CALLS_PER_DAY, nowMs = Date.now()): {
  readonly utcDate: string;
  readonly usedToday: number;
  readonly maxPerDay: number;
  readonly remaining: number;
} {
  const today = utcDayKey(nowMs);
  const used = today === dailyUtcDate ? dailyCallCount : 0;
  const cap = Number.isFinite(maxCallsPerDay) ? Math.max(0, Math.floor(maxCallsPerDay)) : DEFAULT_CODEX_MAX_CALLS_PER_DAY;
  return {
    utcDate: today,
    usedToday: used,
    maxPerDay: cap,
    remaining: Math.max(0, cap - used),
  };
}

export function isCodexBackedOff(nowMs = Date.now()): boolean {
  return nowMs < codexBackoffUntil;
}

/** Exposed strictly for unit tests to isolate Codex caches and daily CU counter. */
export function resetCodexCaches(): void {
  barsCache.clear();
  inFlightBars.clear();
  eventsCache.clear();
  inFlightEvents.clear();
  dailyUtcDate = "";
  dailyCallCount = 0;
  codexBackoffUntil = 0;
  budgetPersistPath = undefined;
}

/** Exposed strictly for unit tests to expire TTLs without resetting the daily CU counter. */
export function expireCodexCachesForTests(): void {
  barsCache.clear();
  eventsCache.clear();
  codexBackoffUntil = 0;
}

const GET_BARS_QUERY = `
query GetBars($symbol: String!, $from: Int!, $to: Int!, $resolution: String!, $currencyCode: String) {
  getBars(
    symbol: $symbol
    symbolType: TOKEN
    from: $from
    to: $to
    resolution: $resolution
    currencyCode: $currencyCode
    removeLeadingNullValues: true
    removeEmptyBars: true
    countback: 200
  ) {
    t
    o
    h
    l
    c
    volume
  }
}
`;

const GET_TOKEN_EVENTS_QUERY = `
query GetTokenEvents($query: EventsQueryInput!, $limit: Int) {
  getTokenEvents(query: $query, limit: $limit) {
    items {
      transactionHash
      timestamp
      maker
      eventDisplayType
      token0Address
      token1Address
      token0SwapValueUsd
      token1SwapValueUsd
      data {
        ... on SwapEventData {
          amount0
          amount1
          priceUsd
          priceUsdTotal
          amountNonLiquidityToken
        }
      }
    }
  }
}
`;

interface CodexBarsPayload {
  t?: Array<number | null>;
  o?: Array<number | null>;
  h?: Array<number | null>;
  l?: Array<number | null>;
  c?: Array<number | null>;
  v?: Array<number | string | null>;
  volume?: Array<number | string | null>;
}

interface CodexEventItem {
  id?: string | null;
  timestamp?: number | string | null;
  transactionHash?: string | null;
  maker?: string | null;
  eventDisplayType?: string | null;
  token0Address?: string | null;
  token1Address?: string | null;
  token0SwapValueUsd?: string | number | null;
  token1SwapValueUsd?: string | number | null;
  data?: {
    amount0?: string | number | null;
    amount1?: string | number | null;
    priceUsd?: string | number | null;
    priceUsdTotal?: string | number | null;
    amountNonLiquidityToken?: string | number | null;
  } | null;
}

function parseCodexBars(bars: CodexBarsPayload | null | undefined): OhlcvCandle[] {
  if (!bars || !Array.isArray(bars.t)) return [];
  const len = bars.t.length;
  const byTs = new Map<number, OhlcvCandle>();
  for (let i = 0; i < len; i++) {
    const rawT = Number(bars.t[i]);
    const o = Number(bars.o?.[i]);
    const h = Number(bars.h?.[i]);
    const l = Number(bars.l?.[i]);
    const c = Number(bars.c?.[i]);
    if (
      !Number.isFinite(rawT) ||
      rawT <= 0 ||
      !Number.isFinite(o) ||
      o <= 0 ||
      !Number.isFinite(h) ||
      h <= 0 ||
      !Number.isFinite(l) ||
      l <= 0 ||
      !Number.isFinite(c) ||
      c <= 0
    ) {
      continue;
    }
    const rawVol = bars.volume?.[i] ?? bars.v?.[i] ?? 0;
    const vol = Number(rawVol);
    const tSec = rawT > 1e12 ? Math.floor(rawT / 1000) : Math.floor(rawT);
    byTs.set(tSec, {
      t: tSec,
      o,
      h,
      l,
      c,
      v: Number.isFinite(vol) && vol >= 0 ? vol : 0,
    });
  }
  return [...byTs.values()].sort((a, b) => a.t - b.t);
}

function posNum(val: unknown, fallback = 0): number {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseCodexEvents(
  chain: Exclude<ChainId, "near">,
  tokenAddress: string,
  items: readonly CodexEventItem[],
  fallbackPriceUsd: number,
): TokenRecentTrade[] {
  const addrLower = tokenAddress.toLowerCase();
  const out: TokenRecentTrade[] = [];
  for (const item of items.slice(0, MAX_EVENTS_LIMIT)) {
    const txHash = (item.transactionHash ?? "").trim();
    const rawTs = Number(item.timestamp ?? 0);
    const timeMs = Number.isFinite(rawTs) && rawTs > 0 ? (rawTs > 1e12 ? Math.floor(rawTs) : Math.floor(rawTs * 1000)) : 0;
    if (!txHash || timeMs <= 0) continue;

    const side: "buy" | "sell" = (item.eventDisplayType ?? "").trim().toLowerCase() === "sell" ? "sell" : "buy";
    const t0Match = (item.token0Address ?? "").toLowerCase() === addrLower;
    const t1Match = (item.token1Address ?? "").toLowerCase() === addrLower;
    const matchedSwapUsd = t0Match
      ? item.token0SwapValueUsd
      : t1Match
        ? item.token1SwapValueUsd
        : (item.token0SwapValueUsd ?? item.token1SwapValueUsd);
    const priceUsd = posNum(item.data?.priceUsd, fallbackPriceUsd);
    const totalUsdAbs = Math.abs(Number(item.data?.priceUsdTotal ?? 0));
    const matchedSwapUsdAbs = Math.abs(Number(matchedSwapUsd ?? item.token0SwapValueUsd ?? item.token1SwapValueUsd ?? 0));
    const amountUsd =
      Number.isFinite(totalUsdAbs) && totalUsdAbs > 0
        ? totalUsdAbs
        : Number.isFinite(matchedSwapUsdAbs) && matchedSwapUsdAbs > 0
          ? matchedSwapUsdAbs
          : 0;
    const nonLiqAmt = Math.abs(Number(item.data?.amountNonLiquidityToken ?? 0));
    const tokenAmount =
      Number.isFinite(nonLiqAmt) && nonLiqAmt > 0
        ? nonLiqAmt
        : priceUsd > 0 && amountUsd > 0
          ? amountUsd / priceUsd
          : 0;

    out.push({
      id: (item.id ?? `${txHash}:${timeMs}`).trim(),
      side,
      priceUsd,
      amountUsd,
      tokenAmount,
      maker: (item.maker ?? "").trim(),
      timeMs,
      txUrl: `${EXPLORER_TX_URL[chain]}${encodeURIComponent(txHash)}`,
    });
  }
  out.sort((a, b) => b.timeMs - a.timeMs);
  return out;
}

async function postCodexGraphQL<TData>(
  apiKey: string,
  query: string,
  variables: Record<string, unknown>,
  fetchFn: typeof fetch,
  nowMs: number,
): Promise<{ ok: true; data: TData } | { ok: false; rateLimited?: boolean }> {
  try {
    const resp = await fetchFn(CODEX_GRAPHQL_URL, {
      method: "POST",
      headers: {
        // Codex GraphQL expects the raw API key in Authorization (not "Bearer ...")
        Authorization: apiKey,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(6_000),
    });
    if (!resp.ok) {
      codexBackoffUntil = nowMs + CODEX_ERROR_BACKOFF_MS;
      return { ok: false, rateLimited: resp.status === 429 };
    }
    const json = (await resp.json()) as { data?: TData; errors?: unknown[] };
    if (!json || !json.data || (Array.isArray(json.errors) && json.errors.length > 0)) {
      codexBackoffUntil = nowMs + CODEX_ERROR_BACKOFF_MS;
      return { ok: false };
    }
    return { ok: true, data: json.data };
  } catch {
    codexBackoffUntil = nowMs + CODEX_ERROR_BACKOFF_MS;
    return { ok: false };
  }
}

/**
 * Fetches OHLCV candles from Codex GraphQL (`getBars`) for solana/base/robinhood.
 * Hard guards: never called for NEAR, 5-min cache + single-flight dedup, daily CU cap.
 */
export async function fetchCodexCandles(
  chain: ChainId,
  address: string,
  tf: CandleTf,
  opts: CodexRequestOptions = {},
): Promise<OhlcvCandle[] | null> {
  if (chain === "near") return null;
  const networkId = CODEX_NETWORK_IDS[chain];
  const apiKey = opts.codexApiKey?.trim();
  if (!networkId || !apiKey) return null;

  const addrKey = chain === "solana" ? address.trim() : address.trim().toLowerCase();
  const cacheKey = `${chain}:${addrKey}:${tf}`;
  const nowMs = opts.nowMs ?? Date.now();

  const cached = barsCache.get(cacheKey);
  if (cached && nowMs - cached.at < cached.ttlMs) {
    return cached.data ? [...cached.data] : null;
  }

  const inFlight = inFlightBars.get(cacheKey);
  if (inFlight) return inFlight;

  if (nowMs < codexBackoffUntil) return null;

  const maxCalls = opts.codexMaxCallsPerDay ?? DEFAULT_CODEX_MAX_CALLS_PER_DAY;
  if (!consumeDailyBudget(maxCalls, nowMs)) {
    return null;
  }

  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const to = Math.floor(nowMs / 1000);
  const from = to - CODEX_TF_SECONDS[tf] * 200;

  const work = (async (): Promise<OhlcvCandle[] | null> => {
    const res = await postCodexGraphQL<{ getBars?: CodexBarsPayload | null }>(
      apiKey,
      GET_BARS_QUERY,
      {
        symbol: `${addrKey}:${networkId}`,
        from,
        to,
        resolution: CODEX_RESOLUTION[tf],
        currencyCode: "USD",
      },
      fetchFn,
      nowMs,
    );
    if (!res.ok) {
      pruneMapIfFull(barsCache);
      barsCache.set(cacheKey, {
        at: opts.nowMs ?? Date.now(),
        ttlMs: CODEX_ERROR_BACKOFF_MS,
        data: null,
      });
      return null;
    }

    const parsed = parseCodexBars(res.data.getBars);
    pruneMapIfFull(barsCache);
    // Cache both hits and empty/unindexed responses for 5 min so unindexed chains (e.g. 4663) never burn CUs.
    barsCache.set(cacheKey, {
      at: opts.nowMs ?? Date.now(),
      ttlMs: CODEX_BARS_TTL_MS,
      data: parsed.length > 0 ? parsed : null,
    });
    return parsed.length > 0 ? parsed : null;
  })().finally(() => {
    inFlightBars.delete(cacheKey);
  });

  inFlightBars.set(cacheKey, work);
  return work;
}

/**
 * Fetches recent swap events from Codex GraphQL (`getTokenEvents`) for solana/base/robinhood.
 * Hard guards: never called for NEAR, 45-sec cache + single-flight dedup, daily CU cap.
 */
export async function fetchCodexTokenTrades(
  chain: ChainId,
  address: string,
  fallbackPriceUsd: number,
  opts: CodexRequestOptions = {},
): Promise<TokenRecentTrade[] | null> {
  if (chain === "near") return null;
  const networkId = CODEX_NETWORK_IDS[chain];
  const apiKey = opts.codexApiKey?.trim();
  if (!networkId || !apiKey) return null;

  const addrKey = chain === "solana" ? address.trim() : address.trim().toLowerCase();
  const cacheKey = `${chain}:${addrKey}`;
  const nowMs = opts.nowMs ?? Date.now();

  const cached = eventsCache.get(cacheKey);
  if (cached && nowMs - cached.at < cached.ttlMs) {
    return cached.data ? [...cached.data] : null;
  }

  const inFlight = inFlightEvents.get(cacheKey);
  if (inFlight) return inFlight;

  if (nowMs < codexBackoffUntil) return null;

  const maxCalls = opts.codexMaxCallsPerDay ?? DEFAULT_CODEX_MAX_CALLS_PER_DAY;
  if (!consumeDailyBudget(maxCalls, nowMs)) {
    return null;
  }

  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const work = (async (): Promise<TokenRecentTrade[] | null> => {
    const res = await postCodexGraphQL<{ getTokenEvents?: { items?: CodexEventItem[] | null } | null }>(
      apiKey,
      GET_TOKEN_EVENTS_QUERY,
      {
        query: {
          address: addrKey,
          networkId,
          eventType: "Swap",
        },
        limit: MAX_EVENTS_LIMIT,
      },
      fetchFn,
      nowMs,
    );
    if (!res.ok) {
      pruneMapIfFull(eventsCache);
      eventsCache.set(cacheKey, {
        at: opts.nowMs ?? Date.now(),
        ttlMs: CODEX_ERROR_BACKOFF_MS,
        data: null,
      });
      return null;
    }

    const items = Array.isArray(res.data.getTokenEvents?.items) ? res.data.getTokenEvents.items : [];
    const parsed = parseCodexEvents(chain, addrKey, items, fallbackPriceUsd);
    pruneMapIfFull(eventsCache);
    eventsCache.set(cacheKey, {
      at: opts.nowMs ?? Date.now(),
      ttlMs: CODEX_EVENTS_TTL_MS,
      data: parsed.length > 0 ? parsed : null,
    });
    return parsed.length > 0 ? parsed : null;
  })().finally(() => {
    inFlightEvents.delete(cacheKey);
  });

  inFlightEvents.set(cacheKey, work);
  return work;
}
