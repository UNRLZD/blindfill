import type { ChainId } from "@unrlzd/blindfill";
import { EXPLORER_TX_URL } from "./config.js";
import {
  GECKO_NETWORK_ID,
  isGeckoBackedOff,
  noteGecko429,
  parseCandleAddress,
  parseCandleChain,
  resetGeckoBackoff,
  resolveGeckoPool,
  seedGeckoPoolCache,
  type MarketDataOptions,
} from "./candles.js";
import { fetchCodexTokenTrades, resetCodexCaches } from "./codex.js";
import { getFourMemeTokenInfo } from "./executors/fourmeme.js";
import { getLiveNativeUsdPrice, type NativeAsset } from "./executors/price-cache.js";
import type { CatalogToken } from "./tokens.js";

export interface TokenSecurityCheck {
  readonly label: string;
  readonly status: "pass" | "warn" | "info";
  readonly detail: string;
}

export interface TokenRecentTrade {
  readonly id: string;
  readonly side: "buy" | "sell";
  readonly priceUsd: number;
  readonly amountUsd: number;
  readonly tokenAmount: number;
  readonly maker: string;
  readonly timeMs: number;
  readonly txUrl: string;
}

export interface TokenInsightsResponse {
  readonly chain: ChainId;
  readonly address: string;
  readonly symbol: string;
  readonly name: string;
  readonly priceUsd: number;
  readonly mcapUsd: number;
  readonly liquidityUsd: number;
  readonly holders: number | null;
  readonly createdAtMs: number | null;
  readonly changes: {
    readonly m5: number;
    readonly h1: number;
    readonly h4: number;
    readonly h24: number;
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
    readonly website?: string;
    readonly twitter?: string;
    readonly telegram?: string;
    readonly explorerUrl: string;
  };
  readonly recentTrades: readonly TokenRecentTrade[];
}

const INSIGHTS_CACHE_TTL_MS = 20_000;
const INSIGHTS_FALLBACK_TTL_MS = 5_000;
const INSIGHTS_STALE_RETRY_TTL_MS = 15_000;
const TRADES_FRESH_TTL_MS = 18_000;
const DEXSCREENER_TTL_MS = 15_000;
const GECKO_INFO_TTL_MS = 600_000;
const MAX_CACHE_ENTRIES = 500;
const MAX_RECENT_TRADES = 40;

interface CachedInsights {
  readonly at: number;
  readonly fetchedAt: number;
  readonly ttlMs: number;
  readonly hasUpstream: boolean;
  readonly data: TokenInsightsResponse;
}

interface CachedTrades {
  readonly at: number;
  readonly trades: readonly TokenRecentTrade[];
}

interface DexScreenerPair {
  readonly pairAddress?: string;
  readonly priceUsd: number;
  readonly liquidityUsd: number;
  readonly mcapUsd: number;
  readonly vol24hUsd: number;
  readonly buys24h: number;
  readonly sells24h: number;
  readonly changeM5: number;
  readonly changeH1: number;
  readonly changeH6: number;
  readonly changeH24: number;
  readonly createdAtMs: number | null;
  readonly website?: string;
  readonly twitter?: string;
  readonly telegram?: string;
  readonly at: number;
}

interface GeckoTokenInfo {
  readonly website?: string;
  readonly twitterHandle?: string;
  readonly telegramHandle?: string;
  readonly holdersCount: number | null;
  readonly gtVerified?: boolean;
  readonly gtScore?: number;
  readonly at: number;
}

const insightsCache = new Map<string, CachedInsights>();
const lastGoodInsights = new Map<string, TokenInsightsResponse>();
const inFlightInsights = new Map<string, Promise<TokenInsightsResponse>>();
const lastGoodTrades = new Map<string, CachedTrades>();
const inFlightGeckoTrades = new Map<string, Promise<{ trades: readonly TokenRecentTrade[]; ok: boolean }>>();
const dexScreenerCache = new Map<string, DexScreenerPair | null>();
const inFlightDexScreener = new Map<string, Promise<DexScreenerPair | null>>();
const geckoInfoCache = new Map<string, GeckoTokenInfo>();

/** Exposed strictly for unit tests to isolate token insights caches. */
export function resetInsightsCaches(): void {
  insightsCache.clear();
  lastGoodInsights.clear();
  inFlightInsights.clear();
  lastGoodTrades.clear();
  inFlightGeckoTrades.clear();
  dexScreenerCache.clear();
  inFlightDexScreener.clear();
  geckoInfoCache.clear();
  resetGeckoBackoff();
  resetCodexCaches();
}

/** Exposed strictly for unit tests to expire fresh TTL while retaining last-good entries for 429 fallback testing. */
export function expireInsightsCacheForTests(): void {
  for (const [k, v] of insightsCache.entries()) {
    insightsCache.set(k, { ...v, at: Date.now() - v.ttlMs - 1_000 });
  }
  for (const [k, v] of lastGoodTrades.entries()) {
    lastGoodTrades.set(k, { ...v, at: Date.now() - TRADES_FRESH_TTL_MS - 1_000 });
  }
  dexScreenerCache.clear();
}

function pruneMapIfFull<V>(map: Map<string, V>): void {
  if (map.size < MAX_CACHE_ENTRIES) return;
  const oldestKey = map.keys().next().value;
  if (oldestKey !== undefined) map.delete(oldestKey);
}

function finiteNum(val: unknown, fallback = 0): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function posNum(val: unknown, fallback = 0): number {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseIsoMs(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function formatCompactUsd(v: number): string {
  if (!Number.isFinite(v) || v <= 0) return "$0";
  if (v >= 1_000_000) return `$${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `$${(v / 1_000).toFixed(1)}K`;
  return `$${v.toFixed(0)}`;
}

function sanitizeHttpUrl(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed.startsWith("http://") || trimmed.startsWith("https://") ? trimmed : `https://${trimmed}`);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function sanitizeSocialUrl(raw: string | null | undefined, kind: "twitter" | "telegram"): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return sanitizeHttpUrl(trimmed);
  }
  const handle = trimmed.replace(/^@+/, "").replace(/^\/+/, "");
  if (!/^[a-zA-Z0-9_.-]{1,80}$/.test(handle)) return undefined;
  return kind === "twitter" ? `https://x.com/${handle}` : `https://t.me/${handle}`;
}

function tokenExplorerUrl(chain: ChainId, address: string): string {
  const enc = encodeURIComponent(address);
  if (chain === "near") return `https://nearblocks.io/token/${enc}`;
  if (chain === "solana") return `https://solscan.io/token/${enc}`;
  if (chain === "base") return `https://basescan.org/token/${enc}`;
  if (chain === "bnb") return `https://bscscan.com/token/${enc}`;
  return `https://explorer.robinhood.com/token/${enc}`;
}

function buildBaseSecurityChecks(
  liquidityUsd: number,
  vol24hUsd: number,
  venue: string,
  extraChecks: TokenSecurityCheck[] = [],
): TokenInsightsResponse["security"] {
  const checks: TokenSecurityCheck[] = [...extraChecks];

  if (liquidityUsd >= 50_000) {
    checks.push({ label: "Liquidity Depth", status: "pass", detail: `${formatCompactUsd(liquidityUsd)} active pool depth` });
  } else if (liquidityUsd >= 10_000) {
    checks.push({ label: "Liquidity Depth", status: "info", detail: `${formatCompactUsd(liquidityUsd)} moderate liquidity` });
  } else {
    checks.push({ label: "Liquidity Depth", status: "warn", detail: `Thin liquidity (${formatCompactUsd(liquidityUsd)})` });
  }

  if (vol24hUsd >= 10_000) {
    checks.push({ label: "24h Volume", status: "pass", detail: `${formatCompactUsd(vol24hUsd)} 24h traded volume` });
  } else if (vol24hUsd > 0) {
    checks.push({ label: "24h Volume", status: "info", detail: `${formatCompactUsd(vol24hUsd)} 24h traded volume` });
  } else {
    checks.push({ label: "24h Volume", status: "warn", detail: "No recent 24h traded volume" });
  }

  checks.push({ label: "Verified DEX Venue", status: "pass", detail: `Routed via ${venue}` });

  const passedCount = checks.filter((c) => c.status === "pass").length;
  const watchCount = checks.filter((c) => c.status === "warn").length;
  return { passedCount, watchCount, checks };
}

function rawAtomicToNumber(raw: string | number | undefined, decimals: number): number {
  if (raw === undefined || raw === null) return 0;
  const str = String(raw).trim();
  if (!str) return 0;
  if (/^\d+$/.test(str) && decimals > 0) {
    const num = Number(str) / 10 ** decimals;
    return Number.isFinite(num) ? num : 0;
  }
  const n = Number(str);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

interface UnrlzdWindowStats {
  volUsd?: number;
  buyUsd?: number;
  sellUsd?: number;
  changePct?: number;
  buys?: number;
  sells?: number;
  buyers?: number;
  sellers?: number;
}

interface UnrlzdTokenDetail {
  id?: string;
  symbol?: string;
  name?: string;
  decimals?: number;
  createdAtMs?: number;
  chainCreatedAtMs?: number;
  priceNear?: number;
  priceUsd?: number;
  mcapUsd?: number;
  liquidityUsd?: number;
  vol24hUsd?: number;
  change5mPct?: number;
  change1hPct?: number;
  change24hPct?: number;
  holders?: number | null;
  top10Pct?: number | null;
  sellablePct?: number | null;
  socials?: { website?: string; twitter?: string; telegram?: string };
  windows?: Record<string, UnrlzdWindowStats>;
}

interface UnrlzdTradeRow {
  id?: string;
  txHash?: string;
  trader?: string;
  side?: string;
  tokenAmount?: string | number;
  priceNear?: number;
  usd?: number;
  tsMs?: number;
  blockTimestampMs?: number;
  timestamp?: number;
}

async function fetchNearInsights(
  token: CatalogToken,
  fetchFn: typeof fetch,
  getNativePriceFn: (asset: NativeAsset) => Promise<number>,
): Promise<{ data: TokenInsightsResponse; hasUpstream: boolean }> {
  const enc = encodeURIComponent(token.address);
  // Primary: UNRLZD production NEAR engine (zero rate limits, real-time NEAR token stats + trades)
  const [tokRes, tradesRes] = await Promise.all([
    fetchFn(`https://api.unrealized.trade/api/token/${enc}`, { signal: AbortSignal.timeout(5_500) }).catch(() => null),
    fetchFn(`https://api.unrealized.trade/api/token/${enc}/trades?limit=${MAX_RECENT_TRADES}`, {
      signal: AbortSignal.timeout(5_500),
    }).catch(() => null),
  ]);

  let detail: UnrlzdTokenDetail | undefined;
  let tradeRows: UnrlzdTradeRow[] = [];
  let hasUpstream = false;

  if (tokRes?.ok) {
    try {
      const j = (await tokRes.json()) as { token?: UnrlzdTokenDetail };
      if (j.token) {
        detail = j.token;
        hasUpstream = true;
      }
    } catch {}
  }

  if (tradesRes?.ok) {
    try {
      const j = (await tradesRes.json()) as { trades?: UnrlzdTradeRow[] };
      if (Array.isArray(j.trades)) {
        tradeRows = j.trades;
        hasUpstream = true;
      }
    } catch {}
  }

  const priceUsd = posNum(detail?.priceUsd, token.priceUsd);
  const mcapUsd = posNum(detail?.mcapUsd, token.mcapUsd);
  const liquidityUsd = posNum(detail?.liquidityUsd, token.liquidityUsd);
  const decimals = detail?.decimals ?? token.decimals ?? 18;
  const w = detail?.windows ?? {};
  const w5 = w["5m"];
  const w1h = w["1h"];
  const w4h = w["4h"] ?? w["6h"];
  const w24 = w["24h"];

  const vol24hUsd = posNum(w24?.volUsd ?? detail?.vol24hUsd, token.vol24hUsd);
  const buys = Math.max(0, Math.round(finiteNum(w24?.buys, 0)));
  const sells = Math.max(0, Math.round(finiteNum(w24?.sells, 0)));
  const buyVolUsd = Math.max(0, finiteNum(w24?.buyUsd, 0));
  const sellVolUsd = Math.max(0, finiteNum(w24?.sellUsd, 0));
  const buyers = Math.max(0, Math.round(finiteNum(w24?.buyers, 0)));
  const sellers = Math.max(0, Math.round(finiteNum(w24?.sellers, 0)));

  let nearUsd = 0;
  if (detail?.priceUsd && detail.priceNear && detail.priceNear > 0) {
    nearUsd = detail.priceUsd / detail.priceNear;
  } else if (tradeRows.length > 0) {
    try {
      nearUsd = await getNativePriceFn("NEAR");
    } catch {}
  }

  const recentTrades: TokenRecentTrade[] = [];
  for (const row of tradeRows.slice(0, MAX_RECENT_TRADES)) {
    const txHash = (row.txHash ?? "").trim();
    const rawTs = finiteNum(row.tsMs ?? row.blockTimestampMs ?? row.timestamp, 0);
    const timeMs = rawTs > 0 && rawTs < 1e12 ? rawTs * 1000 : rawTs;
    if (!txHash || timeMs <= 0) continue;
    const tokenAmount = rawAtomicToNumber(row.tokenAmount, decimals);
    const amountUsd = Math.max(0, finiteNum(row.usd, 0));
    const tradePriceUsd =
      row.priceNear && row.priceNear > 0 && nearUsd > 0
        ? row.priceNear * nearUsd
        : tokenAmount > 0 && amountUsd > 0
          ? amountUsd / tokenAmount
          : priceUsd;
    recentTrades.push({
      id: (row.id ?? `${txHash}:${timeMs}`).trim(),
      side: row.side === "sell" ? "sell" : "buy",
      priceUsd: tradePriceUsd,
      amountUsd,
      tokenAmount,
      maker: (row.trader ?? "").trim(),
      timeMs,
      txUrl: `${EXPLORER_TX_URL.near}${encodeURIComponent(txHash)}`,
    });
  }
  recentTrades.sort((a, b) => b.timeMs - a.timeMs);

  const nearTradeKey = `near:${token.address.toLowerCase()}`;
  if (recentTrades.length > 0) {
    pruneMapIfFull(lastGoodTrades);
    lastGoodTrades.set(nearTradeKey, { at: Date.now(), trades: recentTrades });
  }
  const finalTrades = recentTrades.length > 0 ? recentTrades : (lastGoodTrades.get(nearTradeKey)?.trades ?? []);

  const extraChecks: TokenSecurityCheck[] = [];
  if (typeof detail?.top10Pct === "number" && Number.isFinite(detail.top10Pct) && detail.top10Pct > 0) {
    extraChecks.push({
      label: "Top-10 Holders",
      status: detail.top10Pct <= 50 ? "pass" : "warn",
      detail: `${detail.top10Pct.toFixed(1)}% of total supply`,
    });
  }
  if (typeof detail?.sellablePct === "number" && Number.isFinite(detail.sellablePct) && detail.sellablePct > 0) {
    extraChecks.push({
      label: "Sellability",
      status: detail.sellablePct >= 90 ? "pass" : "warn",
      detail: `${detail.sellablePct.toFixed(1)}% sellable on-chain`,
    });
  }

  const createdAtMs =
    typeof detail?.chainCreatedAtMs === "number" && detail.chainCreatedAtMs > 0
      ? detail.chainCreatedAtMs
      : typeof detail?.createdAtMs === "number" && detail.createdAtMs > 0
        ? detail.createdAtMs
        : null;

  const data: TokenInsightsResponse = {
    chain: "near",
    address: token.address,
    symbol: detail?.symbol || token.symbol,
    name: detail?.name || token.name,
    priceUsd,
    mcapUsd,
    liquidityUsd,
    holders: typeof detail?.holders === "number" && Number.isFinite(detail.holders) ? detail.holders : null,
    createdAtMs,
    changes: {
      m5: finiteNum(w5?.changePct ?? detail?.change5mPct, token.change5mPct),
      h1: finiteNum(w1h?.changePct ?? detail?.change1hPct, 0),
      h4: finiteNum(w4h?.changePct, 0),
      h24: finiteNum(w24?.changePct ?? detail?.change24hPct, token.change24hPct),
    },
    activity24h: { buys, sells, buyVolUsd, sellVolUsd, buyers, sellers },
    security: buildBaseSecurityChecks(liquidityUsd, vol24hUsd, token.venue, extraChecks),
    socials: {
      ...(sanitizeHttpUrl(detail?.socials?.website) ? { website: sanitizeHttpUrl(detail?.socials?.website) } : {}),
      ...(sanitizeSocialUrl(detail?.socials?.twitter, "twitter")
        ? { twitter: sanitizeSocialUrl(detail?.socials?.twitter, "twitter") }
        : {}),
      ...(sanitizeSocialUrl(detail?.socials?.telegram, "telegram")
        ? { telegram: sanitizeSocialUrl(detail?.socials?.telegram, "telegram") }
        : {}),
      explorerUrl: tokenExplorerUrl("near", token.address),
    },
    recentTrades: finalTrades,
  };

  return { data, hasUpstream };
}

interface GeckoTradeItem {
  id?: string;
  attributes?: {
    block_timestamp?: string;
    tx_hash?: string;
    tx_from_address?: string;
    kind?: string;
    from_token_address?: string;
    to_token_address?: string;
    from_token_amount?: string;
    to_token_amount?: string;
    price_from_in_usd?: string;
    price_to_in_usd?: string;
    volume_in_usd?: string;
  };
}

function parseGeckoTrades(
  chain: Exclude<ChainId, "near">,
  tokenAddress: string,
  items: readonly GeckoTradeItem[],
  fallbackPriceUsd: number,
): TokenRecentTrade[] {
  const addrLower = tokenAddress.toLowerCase();
  const out: TokenRecentTrade[] = [];
  for (const item of items.slice(0, MAX_RECENT_TRADES)) {
    const a = item.attributes;
    if (!a) continue;
    const txHash = (a.tx_hash ?? "").trim();
    const timeMs = parseIsoMs(a.block_timestamp);
    if (!txHash || !timeMs) continue;

    const toLower = (a.to_token_address ?? "").toLowerCase();
    const fromLower = (a.from_token_address ?? "").toLowerCase();
    let side: "buy" | "sell";
    let tokenAmount: number;
    let priceUsd: number;

    if (toLower === addrLower) {
      side = "buy";
      tokenAmount = Math.max(0, finiteNum(a.to_token_amount, 0));
      priceUsd = posNum(a.price_to_in_usd, fallbackPriceUsd);
    } else if (fromLower === addrLower) {
      side = "sell";
      tokenAmount = Math.max(0, finiteNum(a.from_token_amount, 0));
      priceUsd = posNum(a.price_from_in_usd, fallbackPriceUsd);
    } else {
      side = a.kind === "sell" ? "sell" : "buy";
      tokenAmount = Math.max(0, finiteNum(side === "buy" ? a.to_token_amount : a.from_token_amount, 0));
      priceUsd = posNum(side === "buy" ? a.price_to_in_usd : a.price_from_in_usd, fallbackPriceUsd);
    }

    const amountUsd = Math.max(0, finiteNum(a.volume_in_usd, tokenAmount * priceUsd));
    out.push({
      id: (item.id ?? `${txHash}:${timeMs}`).trim(),
      side,
      priceUsd,
      amountUsd,
      tokenAmount,
      maker: (a.tx_from_address ?? "").trim(),
      timeMs,
      txUrl: `${EXPLORER_TX_URL[chain]}${encodeURIComponent(txHash)}`,
    });
  }
  out.sort((a, b) => b.timeMs - a.timeMs);
  return out;
}

const TRUSTED_QUOTE_ADDRESSES: Readonly<Record<Exclude<ChainId, "near">, ReadonlySet<string>>> = {
  solana: new Set([
    "So11111111111111111111111111111111111111112", // WSOL
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
    "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
  ]),
  base: new Set([
    "0x4200000000000000000000000000000000000006", // WETH
    "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", // USDC
    "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca", // USDbC
    "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf", // cbBTC
  ]),
  robinhood: new Set([
    "0x4200000000000000000000000000000000000006", // WETH
  ]),
  bnb: new Set([
    "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c", // WBNB
    "0x0000000000000000000000000000000000000000", // Native BNB (Four.meme)
    "0x55d398326f99059ff775485246999027b3197955", // USDT
    "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d", // USDC
    "0x8d0d000ee44948fc98c9b98a4fa4921476f08b0d", // USD1
    "0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82", // CAKE
  ]),
};

const TRUSTED_QUOTE_SYMBOLS = new Set([
  "SOL",
  "WSOL",
  "USDC",
  "USDT",
  "ETH",
  "WETH",
  "BNB",
  "WBNB",
  "BUSD",
  "USD1",
  "FDUSD",
  "WNEAR",
  "NEAR",
  "USDBC",
  "USDCE",
  "CBBTC",
]);

async function fetchDexScreenerPair(
  chain: Exclude<ChainId, "near">,
  tokenAddress: string,
  fetchFn: typeof fetch,
): Promise<DexScreenerPair | null> {
  const addrKey = chain === "solana" ? tokenAddress : tokenAddress.toLowerCase();
  const dexChainId = chain === "bnb" ? "bsc" : chain;
  const key = `${chain}:${addrKey}`;
  const cached = dexScreenerCache.get(key);
  if (cached !== undefined && cached !== null && Date.now() - cached.at < DEXSCREENER_TTL_MS) {
    return cached;
  }
  const existing = inFlightDexScreener.get(key);
  if (existing) return existing;

  const work = (async (): Promise<DexScreenerPair | null> => {
    try {
      const resp = await fetchFn(`https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(addrKey)}`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(4_500),
      });
      if (!resp.ok) return cached ?? null;
      const j = (await resp.json()) as {
        pairs?: Array<{
          chainId?: string;
          pairAddress?: string;
          baseToken?: { address?: string };
          quoteToken?: { address?: string; symbol?: string };
          priceUsd?: string;
          liquidity?: { usd?: number };
          fdv?: number;
          marketCap?: number;
          volume?: { h24?: number };
          txns?: { h24?: { buys?: number; sells?: number } };
          priceChange?: { m5?: number; h1?: number; h6?: number; h24?: number };
          pairCreatedAt?: number;
          info?: {
            websites?: Array<{ url?: string }>;
            socials?: Array<{ type?: string; url?: string }>;
          };
        }>;
      };
      const addrLower = tokenAddress.toLowerCase();
      const matching = (j.pairs ?? []).filter((p) => {
        if ((p.chainId ?? "").toLowerCase() !== dexChainId) return false;
        const baseAddr = p.baseToken?.address;
        if (!baseAddr) return false;
        return chain === "solana" ? baseAddr === tokenAddress : baseAddr.toLowerCase() === addrLower;
      });
      if (!matching.length) return cached ?? null;
      const canonicalAddrs = TRUSTED_QUOTE_ADDRESSES[chain];
      const canonicalQuoted = matching.filter((p) => {
        const qAddr = p.quoteToken?.address?.trim();
        if (!qAddr) return false;
        return chain === "solana" ? canonicalAddrs.has(qAddr) : canonicalAddrs.has(qAddr.toLowerCase());
      });
      let candidates: typeof matching;
      if (canonicalQuoted.length > 0) {
        candidates = canonicalQuoted;
      } else if (chain === "robinhood") {
        // Robinhood Chain may deploy custom WETH/USDC bridge addresses; fall back to trusted quote symbols before all pairs.
        const symbolQuoted = matching.filter((p) => {
          const quoteSym = p.quoteToken?.symbol?.trim().toUpperCase();
          return Boolean(quoteSym && TRUSTED_QUOTE_SYMBOLS.has(quoteSym));
        });
        candidates = symbolQuoted.length > 0 ? symbolQuoted : matching;
      } else {
        candidates = matching;
      }
      candidates.sort((a, b) => finiteNum(b.liquidity?.usd, 0) - finiteNum(a.liquidity?.usd, 0));
      const best = candidates[0]!;
      if (best.pairAddress) {
        seedGeckoPoolCache(chain, addrKey, best.pairAddress, "base");
      }
      const parsed: DexScreenerPair = {
        pairAddress: best.pairAddress,
        priceUsd: posNum(best.priceUsd, 0),
        liquidityUsd: posNum(best.liquidity?.usd, 0),
        mcapUsd: posNum(best.marketCap ?? best.fdv, 0),
        vol24hUsd: posNum(best.volume?.h24, 0),
        buys24h: Math.max(0, Math.round(finiteNum(best.txns?.h24?.buys, 0))),
        sells24h: Math.max(0, Math.round(finiteNum(best.txns?.h24?.sells, 0))),
        changeM5: finiteNum(best.priceChange?.m5, 0),
        changeH1: finiteNum(best.priceChange?.h1, 0),
        changeH6: finiteNum(best.priceChange?.h6, 0),
        changeH24: finiteNum(best.priceChange?.h24, 0),
        createdAtMs: typeof best.pairCreatedAt === "number" && best.pairCreatedAt > 0 ? best.pairCreatedAt : null,
        website: best.info?.websites?.find((w) => Boolean(w.url))?.url,
        twitter: best.info?.socials?.find((s) => s.type === "twitter")?.url,
        telegram: best.info?.socials?.find((s) => s.type === "telegram")?.url,
        at: Date.now(),
      };
      pruneMapIfFull(dexScreenerCache);
      dexScreenerCache.set(key, parsed);
      return parsed;
    } catch {
      return cached ?? null;
    }
  })().finally(() => {
    inFlightDexScreener.delete(key);
  });

  inFlightDexScreener.set(key, work);
  return work;
}

/**
 * Fetches live USD spot price from FREE DexScreener (single-flight + cached) for 4s SSE ticks
 * so real-time candle updates never consume Codex compute units.
 */
export async function fetchFreeLivePriceUsd(
  chain: Exclude<ChainId, "near">,
  tokenAddress: string,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<number> {
  const pair = await fetchDexScreenerPair(chain, tokenAddress, fetchFn);
  return pair && pair.priceUsd > 0 ? pair.priceUsd : 0;
}

async function fetchGeckoPoolTrades(
  chain: Exclude<ChainId, "near">,
  poolAddress: string,
  tokenAddress: string,
  fallbackPriceUsd: number,
  fetchFn: typeof fetch,
  minVolUsd?: number,
): Promise<{ trades: readonly TokenRecentTrade[]; ok: boolean }> {
  const addrKey = chain === "solana" ? tokenAddress : tokenAddress.toLowerCase();
  const tradeKey = `${chain}:${addrKey}`;
  const cached = lastGoodTrades.get(tradeKey);
  if (cached && Date.now() - cached.at < TRADES_FRESH_TTL_MS && cached.trades.length > 0) {
    return { trades: cached.trades, ok: true };
  }
  if (isGeckoBackedOff()) {
    return { trades: cached?.trades ?? [], ok: false };
  }
  const existing = inFlightGeckoTrades.get(tradeKey);
  if (existing) return existing;

  const qs = minVolUsd ? `?trade_volume_in_usd_greater_than=${minVolUsd}` : "";
  const geckoNet = GECKO_NETWORK_ID[chain];
  const url = `https://api.geckoterminal.com/api/v2/networks/${geckoNet}/pools/${encodeURIComponent(poolAddress)}/trades${qs}`;
  const work = (async (): Promise<{ trades: readonly TokenRecentTrade[]; ok: boolean }> => {
    try {
      const resp = await fetchFn(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(5_500),
      });
      if (resp.status === 429) {
        noteGecko429();
        return { trades: cached?.trades ?? [], ok: false };
      }
      if (!resp.ok) return { trades: cached?.trades ?? [], ok: false };
      const j = (await resp.json()) as { data?: GeckoTradeItem[] };
      const parsed = parseGeckoTrades(chain, tokenAddress, j.data ?? [], fallbackPriceUsd);
      if (parsed.length > 0) {
        pruneMapIfFull(lastGoodTrades);
        lastGoodTrades.set(tradeKey, { at: Date.now(), trades: parsed });
        return { trades: parsed, ok: true };
      }
      return { trades: cached?.trades ?? [], ok: true };
    } catch {
      return { trades: cached?.trades ?? [], ok: false };
    }
  })().finally(() => {
    inFlightGeckoTrades.delete(tradeKey);
  });

  inFlightGeckoTrades.set(tradeKey, work);
  return work;
}

interface JupDetailRow {
  id?: string;
  symbol?: string;
  name?: string;
  usdPrice?: number;
  mcap?: number;
  fdv?: number;
  liquidity?: number;
  holderCount?: number;
  website?: string;
  twitter?: string;
  telegram?: string;
  createdAt?: string;
  firstPool?: { id?: string; createdAt?: string };
  stats5m?: { priceChange?: number };
  stats1h?: { priceChange?: number };
  stats6h?: { priceChange?: number };
  stats24h?: {
    priceChange?: number;
    buyVolume?: number;
    sellVolume?: number;
    numBuys?: number;
    numSells?: number;
    numTraders?: number;
    numBuyers?: number;
    numSellers?: number;
  };
  audit?: {
    mintAuthorityDisabled?: boolean;
    freezeAuthorityDisabled?: boolean;
    topHoldersPercentage?: number;
  };
}

async function fetchSolanaInsights(
  token: CatalogToken,
  fetchFn: typeof fetch,
  opts: MarketDataOptions,
): Promise<{ data: TokenInsightsResponse; hasUpstream: boolean }> {
  const headers: Record<string, string> = opts.jupiterApiKey ? { "x-api-key": opts.jupiterApiKey } : {};
  const useCodex = Boolean(opts.codexApiKey && opts.allowCodex !== false);
  const [jupRes, codexTrades] = await Promise.all([
    fetchFn(`https://api.jup.ag/tokens/v2/search?query=${encodeURIComponent(token.address)}`, {
      headers,
      signal: AbortSignal.timeout(5_500),
    }).catch(() => null),
    useCodex
      ? fetchCodexTokenTrades("solana", token.address, token.priceUsd, {
          codexApiKey: opts.codexApiKey,
          codexMaxCallsPerDay: opts.codexMaxCallsPerDay,
          fetchFn,
        })
      : Promise.resolve(null),
  ]);

  let jup: JupDetailRow | undefined;
  let hasUpstream = false;

  if (jupRes?.ok) {
    try {
      const list = (await jupRes.json()) as JupDetailRow[];
      // Strict exact case-sensitive mint match only (Solana base58 addresses are case-sensitive);
      // never fall back to list[0] so another token's Mint/Freeze audit badge is never shown.
      jup = list.find((r) => r.id === token.address);
      if (jup) hasUpstream = true;
    } catch {}
  }

  const priceUsd = posNum(jup?.usdPrice, token.priceUsd);
  const mcapUsd = posNum(jup?.mcap ?? jup?.fdv, token.mcapUsd);
  const liquidityUsd = posNum(jup?.liquidity, token.liquidityUsd);

  const tradeKey = `solana:${token.address}`;
  let trades: readonly TokenRecentTrade[];
  if (codexTrades && codexTrades.length > 0) {
    pruneMapIfFull(lastGoodTrades);
    lastGoodTrades.set(tradeKey, { at: Date.now(), trades: codexTrades });
    trades = codexTrades;
    hasUpstream = true;
  } else {
    const pool = await resolveGeckoPool("solana", token.address, fetchFn);
    const tradesResult = pool
      ? await fetchGeckoPoolTrades("solana", pool.poolAddress, token.address, priceUsd, fetchFn, 1)
      : { trades: lastGoodTrades.get(tradeKey)?.trades ?? [], ok: false };
    if (tradesResult.ok) hasUpstream = true;
    trades = tradesResult.trades;
  }

  const s24 = jup?.stats24h;
  const buys = Math.max(0, Math.round(finiteNum(s24?.numBuys, 0)));
  const sells = Math.max(0, Math.round(finiteNum(s24?.numSells, 0)));
  const buyVolUsd = Math.max(0, finiteNum(s24?.buyVolume, 0));
  const sellVolUsd = Math.max(0, finiteNum(s24?.sellVolume, 0));
  const totalTx = buys + sells;
  const traders = Math.max(0, Math.round(finiteNum(s24?.numTraders, 0)));
  const buyers =
    typeof s24?.numBuyers === "number" && Number.isFinite(s24.numBuyers)
      ? Math.max(0, Math.round(s24.numBuyers))
      : totalTx > 0
        ? Math.round(traders * (buys / totalTx))
        : 0;
  const sellers =
    typeof s24?.numSellers === "number" && Number.isFinite(s24.numSellers)
      ? Math.max(0, Math.round(s24.numSellers))
      : Math.max(0, traders - buyers);

  const vol24hUsd = posNum(buyVolUsd + sellVolUsd, token.vol24hUsd);

  const extraChecks: TokenSecurityCheck[] = [];
  if (jup?.audit) {
    extraChecks.push({
      label: "Mint Authority",
      status: jup.audit.mintAuthorityDisabled === true ? "pass" : jup.audit.mintAuthorityDisabled === false ? "warn" : "info",
      detail:
        jup.audit.mintAuthorityDisabled === true
          ? "Mint authority revoked"
          : jup.audit.mintAuthorityDisabled === false
            ? "Mint authority still active"
            : "Mint authority unverified",
    });
    extraChecks.push({
      label: "Freeze Authority",
      status: jup.audit.freezeAuthorityDisabled === true ? "pass" : jup.audit.freezeAuthorityDisabled === false ? "warn" : "info",
      detail:
        jup.audit.freezeAuthorityDisabled === true
          ? "Freeze authority revoked"
          : jup.audit.freezeAuthorityDisabled === false
            ? "Freeze authority still active"
            : "Freeze authority unverified",
    });
  }

  const website = sanitizeHttpUrl(jup?.website);
  const twitter = sanitizeSocialUrl(jup?.twitter, "twitter");
  const telegram = sanitizeSocialUrl(jup?.telegram, "telegram");

  const data: TokenInsightsResponse = {
    chain: "solana",
    address: token.address,
    symbol: jup?.symbol || token.symbol,
    name: jup?.name || token.name,
    priceUsd,
    mcapUsd,
    liquidityUsd,
    holders: typeof jup?.holderCount === "number" && Number.isFinite(jup.holderCount) ? jup.holderCount : null,
    createdAtMs: parseIsoMs(jup?.firstPool?.createdAt) ?? parseIsoMs(jup?.createdAt),
    changes: {
      m5: finiteNum(jup?.stats5m?.priceChange, token.change5mPct),
      h1: finiteNum(jup?.stats1h?.priceChange, 0),
      h4: finiteNum(jup?.stats6h?.priceChange, 0),
      h24: finiteNum(jup?.stats24h?.priceChange, token.change24hPct),
    },
    activity24h: { buys, sells, buyVolUsd, sellVolUsd, buyers, sellers },
    security: buildBaseSecurityChecks(liquidityUsd, vol24hUsd, token.venue, extraChecks),
    socials: {
      ...(website ? { website } : {}),
      ...(twitter ? { twitter } : {}),
      ...(telegram ? { telegram } : {}),
      explorerUrl: tokenExplorerUrl("solana", token.address),
    },
    recentTrades: trades,
  };

  return { data, hasUpstream };
}

interface GeckoTokenWithPoolsResponse {
  data?: {
    attributes?: {
      name?: string;
      symbol?: string;
      price_usd?: string;
      fdv_usd?: string;
      market_cap_usd?: string;
      total_reserve_in_usd?: string;
      volume_usd?: { h24?: string };
    };
  };
  included?: Array<{
    id?: string;
    type?: string;
    attributes?: GeckoPoolAttrs;
    relationships?: {
      base_token?: { data?: { id?: string } };
      quote_token?: { data?: { id?: string } };
    };
  }>;
}

interface GeckoPoolAttrs {
  address?: string;
  base_token_price_usd?: string;
  quote_token_price_usd?: string;
  fdv_usd?: string;
  market_cap_usd?: string;
  reserve_in_usd?: string;
  pool_created_at?: string;
  price_change_percentage?: { m5?: string; h1?: string; h6?: string; h24?: string };
  transactions?: {
    h24?: { buys?: number; sells?: number; buyers?: number; sellers?: number };
  };
  volume_usd?: { h24?: string };
}

async function fetchGeckoTokenInfoCached(
  chain: "base" | "robinhood" | "bnb",
  addrLower: string,
  fetchFn: typeof fetch,
): Promise<{ info: GeckoTokenInfo | null; fresh: boolean }> {
  const key = `${chain}:${addrLower}`;
  const cached = geckoInfoCache.get(key);
  if (cached && Date.now() - cached.at < GECKO_INFO_TTL_MS) return { info: cached, fresh: false };
  if (isGeckoBackedOff()) return { info: cached ?? null, fresh: false };

  const geckoNet = GECKO_NETWORK_ID[chain];
  try {
    const resp = await fetchFn(`https://api.geckoterminal.com/api/v2/networks/${geckoNet}/tokens/${encodeURIComponent(addrLower)}/info`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    if (resp.status === 429) {
      noteGecko429();
      return { info: cached ?? null, fresh: false };
    }
    if (!resp.ok) return { info: cached ?? null, fresh: false };
    const j = (await resp.json()) as {
      data?: {
        attributes?: {
          websites?: string[];
          twitter_handle?: string | null;
          telegram_handle?: string | null;
          gt_verified?: boolean;
          gt_score?: number;
          holders?: { count?: number | null };
        };
      };
    };
    const a = j.data?.attributes;
    if (!a) return { info: cached ?? null, fresh: false };
    const info: GeckoTokenInfo = {
      website: Array.isArray(a.websites) ? a.websites.find((u) => Boolean(u && u.trim())) : undefined,
      twitterHandle: a.twitter_handle ?? undefined,
      telegramHandle: a.telegram_handle ?? undefined,
      holdersCount: typeof a.holders?.count === "number" && Number.isFinite(a.holders.count) ? a.holders.count : null,
      gtVerified: typeof a.gt_verified === "boolean" ? a.gt_verified : undefined,
      gtScore: typeof a.gt_score === "number" && Number.isFinite(a.gt_score) ? a.gt_score : undefined,
      at: Date.now(),
    };
    pruneMapIfFull(geckoInfoCache);
    geckoInfoCache.set(key, info);
    return { info, fresh: true };
  } catch {
    return { info: cached ?? null, fresh: false };
  }
}

async function fetchEvmInsights(
  chain: "base" | "robinhood" | "bnb",
  token: CatalogToken,
  fetchFn: typeof fetch,
  opts: MarketDataOptions,
): Promise<{ data: TokenInsightsResponse; hasUpstream: boolean }> {
  const addrLower = token.address.toLowerCase();
  const geckoNet = GECKO_NETWORK_ID[chain];
  const tokFetchPromise = isGeckoBackedOff()
    ? Promise.resolve(null)
    : fetchFn(`https://api.geckoterminal.com/api/v2/networks/${geckoNet}/tokens/${encodeURIComponent(addrLower)}?include=top_pools`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(5_500),
      }).catch(() => null);

  const fmPromise =
    chain === "bnb"
      ? getFourMemeTokenInfo(addrLower, async <T>(method: string, params: unknown[]) => {
          const r = await fetchFn("https://bsc-rpc.publicnode.com", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
            signal: AbortSignal.timeout(3_500),
          });
          const j = (await r.json()) as { result?: T };
          return j.result as T;
        }).catch(() => null)
      : Promise.resolve(null);

  const [tokRes, infoRes, fmInfo] = await Promise.all([
    tokFetchPromise,
    fetchGeckoTokenInfoCached(chain, addrLower, fetchFn),
    fmPromise,
  ]);

  if (tokRes?.status === 429) noteGecko429();

  const info = infoRes.info;
  let tokAttrs: NonNullable<GeckoTokenWithPoolsResponse["data"]>["attributes"] | undefined;
  let poolAttrs: GeckoPoolAttrs | undefined;
  let poolAddr: string | undefined;
  let tokenSide: "base" | "quote" = "base";
  let hasUpstream = infoRes.fresh;

  if (tokRes?.ok) {
    try {
      const j = (await tokRes.json()) as GeckoTokenWithPoolsResponse;
      tokAttrs = j.data?.attributes;
      if (tokAttrs) hasUpstream = true;
      const topPool = (j.included ?? []).find((inc) => inc.type === "pool" && inc.attributes?.address);
      if (topPool?.attributes?.address) {
        poolAttrs = topPool.attributes;
        poolAddr = topPool.attributes.address;
        const baseId = (topPool.relationships?.base_token?.data?.id ?? "").toLowerCase();
        const quoteId = (topPool.relationships?.quote_token?.data?.id ?? "").toLowerCase();
        const needle = `_${addrLower}`;
        tokenSide = !baseId.endsWith(needle) && quoteId.endsWith(needle) ? "quote" : "base";
        seedGeckoPoolCache(chain, addrLower, poolAddr, tokenSide);
      }
    } catch {}
  }

  // Fallback to cached pool lookup if ?include=top_pools was rate-limited
  if (!poolAddr) {
    const resolved = await resolveGeckoPool(chain, addrLower, fetchFn);
    if (resolved) {
      poolAddr = resolved.poolAddress;
      tokenSide = resolved.tokenSide;
    }
  }

  // Fetch pool details if we had a pool address without pool attributes
  if (poolAddr && !poolAttrs && !isGeckoBackedOff()) {
    try {
      const pr = await fetchFn(`https://api.geckoterminal.com/api/v2/networks/${geckoNet}/pools/${encodeURIComponent(poolAddr)}`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(5_000),
      });
      if (pr.status === 429) {
        noteGecko429();
      } else if (pr.ok) {
        const pj = (await pr.json()) as { data?: { attributes?: GeckoPoolAttrs } };
        if (pj.data?.attributes) {
          poolAttrs = pj.data.attributes;
          hasUpstream = true;
        }
      }
    } catch {}
  }

  // DexScreener fallback whenever GeckoTerminal is in backoff or missed live token/pool stats
  const dexPair =
    !tokAttrs || !poolAttrs || isGeckoBackedOff()
      ? await fetchDexScreenerPair(chain, addrLower, fetchFn)
      : null;
  if (dexPair) {
    hasUpstream = true;
    if (!poolAddr && dexPair.pairAddress) poolAddr = dexPair.pairAddress;
  }

  // Respect base vs quote side so we never apply the pool's base-token price/mcap/changes to a quote-side token
  const poolSidePriceUsd = tokenSide === "quote" ? poolAttrs?.quote_token_price_usd : poolAttrs?.base_token_price_usd;
  const priceUsd = posNum(tokAttrs?.price_usd ?? poolSidePriceUsd ?? (dexPair?.priceUsd || undefined), token.priceUsd);
  const poolBaseMcapUsd = tokenSide === "quote" ? undefined : (poolAttrs?.market_cap_usd ?? poolAttrs?.fdv_usd);
  const mcapUsd = posNum(
    tokAttrs?.market_cap_usd ?? tokAttrs?.fdv_usd ?? poolBaseMcapUsd ?? (dexPair?.mcapUsd || undefined),
    token.mcapUsd,
  );
  const liquidityUsd = posNum(
    tokAttrs?.total_reserve_in_usd ?? poolAttrs?.reserve_in_usd ?? (dexPair?.liquidityUsd || undefined),
    token.liquidityUsd,
  );

  const evmTradeKey = `${chain}:${addrLower}`;
  let evmTrades: readonly TokenRecentTrade[];
  const codexEvmTrades =
    opts.codexApiKey && opts.allowCodex !== false
      ? await fetchCodexTokenTrades(chain, addrLower, priceUsd, {
          codexApiKey: opts.codexApiKey,
          codexMaxCallsPerDay: opts.codexMaxCallsPerDay,
          fetchFn,
        })
      : null;
  if (codexEvmTrades && codexEvmTrades.length > 0) {
    pruneMapIfFull(lastGoodTrades);
    lastGoodTrades.set(evmTradeKey, { at: Date.now(), trades: codexEvmTrades });
    evmTrades = codexEvmTrades;
    hasUpstream = true;
  } else {
    const tradesResult = poolAddr
      ? await fetchGeckoPoolTrades(chain, poolAddr, addrLower, priceUsd, fetchFn)
      : { trades: lastGoodTrades.get(evmTradeKey)?.trades ?? [], ok: false };
    if (tradesResult.ok) hasUpstream = true;
    evmTrades = tradesResult.trades;
  }

  const tx24 = poolAttrs?.transactions?.h24;
  const buys = Math.max(0, Math.round(finiteNum(tx24?.buys ?? dexPair?.buys24h, 0)));
  const sells = Math.max(0, Math.round(finiteNum(tx24?.sells ?? dexPair?.sells24h, 0)));
  const buyers = Math.max(0, Math.round(finiteNum(tx24?.buyers, 0)));
  const sellers = Math.max(0, Math.round(finiteNum(tx24?.sellers, 0)));
  const vol24hUsd = posNum(
    poolAttrs?.volume_usd?.h24 ?? tokAttrs?.volume_usd?.h24 ?? (dexPair?.vol24hUsd || undefined),
    token.vol24hUsd,
  );
  const totalTx = buys + sells;
  const buyVolUsd = totalTx > 0 ? vol24hUsd * (buys / totalTx) : 0;
  const sellVolUsd = totalTx > 0 ? vol24hUsd * (sells / totalTx) : 0;

  const extraChecks: TokenSecurityCheck[] = [];
  if (fmInfo?.isFourMeme) {
    if (!fmInfo.liquidityAdded) {
      const fundsBnb = (Number(fmInfo.funds) / 1e18).toFixed(2);
      const maxBnb = (Number(fmInfo.maxFunds) / 1e18).toFixed(1);
      extraChecks.push({
        label: "Four.meme Bonding Curve",
        status: fmInfo.isBnbPaired ? "pass" : "warn",
        detail: fmInfo.isBnbPaired
          ? `${fmInfo.bondingProgressPct.toFixed(1)}% bonded (${fundsBnb}/${maxBnb} BNB)`
          : "Non-BNB paired Four.meme bonding curve",
      });
    } else {
      extraChecks.push({
        label: "Four.meme Graduation",
        status: "pass",
        detail: "100% bonded · Migrated to PancakeSwap",
      });
    }
  }
  if (info?.gtVerified === true) {
    extraChecks.push({
      label: "Token Metadata",
      status: "pass",
      detail: info.gtScore ? `GeckoTerminal verified (score ${Math.round(info.gtScore)})` : "GeckoTerminal verified",
    });
  }

  const website = sanitizeHttpUrl(info?.website ?? dexPair?.website);
  const twitter = sanitizeSocialUrl(info?.twitterHandle ?? dexPair?.twitter, "twitter");
  const telegram = sanitizeSocialUrl(info?.telegramHandle ?? dexPair?.telegram, "telegram");
  const poolChanges = tokenSide === "quote" ? undefined : poolAttrs?.price_change_percentage;

  const data: TokenInsightsResponse = {
    chain,
    address: token.address,
    symbol: tokAttrs?.symbol || token.symbol,
    name: tokAttrs?.name || token.name,
    priceUsd,
    mcapUsd,
    liquidityUsd,
    holders: info?.holdersCount ?? null,
    createdAtMs: parseIsoMs(poolAttrs?.pool_created_at) ?? dexPair?.createdAtMs ?? null,
    changes: {
      m5: finiteNum(poolChanges?.m5 ?? dexPair?.changeM5, token.change5mPct),
      h1: finiteNum(poolChanges?.h1 ?? dexPair?.changeH1, 0),
      h4: finiteNum(poolChanges?.h6 ?? dexPair?.changeH6, 0),
      h24: finiteNum(poolChanges?.h24 ?? dexPair?.changeH24, token.change24hPct),
    },
    activity24h: { buys, sells, buyVolUsd, sellVolUsd, buyers, sellers },
    security: buildBaseSecurityChecks(liquidityUsd, vol24hUsd, token.venue, extraChecks),
    socials: {
      ...(website ? { website } : {}),
      ...(twitter ? { twitter } : {}),
      ...(telegram ? { telegram } : {}),
      explorerUrl: tokenExplorerUrl(chain, addrLower),
    },
    recentTrades: evmTrades,
  };

  return { data, hasUpstream };
}

export async function fetchTokenInsights(
  token: CatalogToken,
  opts: MarketDataOptions = {},
): Promise<TokenInsightsResponse> {
  const chain = parseCandleChain(token.chain);
  const address = parseCandleAddress(token.address);
  const addrKey = chain === "solana" ? address : address.toLowerCase();
  const cacheKey = `${chain}:${addrKey}`;

  const now = Date.now();
  const cached = insightsCache.get(cacheKey);
  if (cached && now - cached.at < cached.ttlMs) {
    return cached.data;
  }

  const inFlight = inFlightInsights.get(cacheKey);
  if (inFlight) return inFlight;

  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const getNativePriceFn = opts.getNativePriceFn ?? ((asset) => getLiveNativeUsdPrice(asset, opts.jupiterApiKey));

  const work = (async (): Promise<TokenInsightsResponse> => {
    const result =
      chain === "near"
        ? await fetchNearInsights(token, fetchFn, getNativePriceFn)
        : chain === "solana"
          ? await fetchSolanaInsights(token, fetchFn, opts)
          : await fetchEvmInsights(chain, token, fetchFn, opts);

    // Persistent last-good retention: if upstream failed/429'd completely, preserve last-good insights
    // AND re-stamp with a 15s cooldown so subsequent requests never fan out during a rate-limit window.
    const finishedAt = Date.now();
    const prevGood = lastGoodInsights.get(cacheKey);
    if (!result.hasUpstream && prevGood) {
      insightsCache.set(cacheKey, {
        at: finishedAt,
        fetchedAt: cached?.fetchedAt ?? finishedAt,
        ttlMs: INSIGHTS_STALE_RETRY_TTL_MS,
        hasUpstream: true,
        data: prevGood,
      });
      return prevGood;
    }

    // Never wipe previously loaded trades to [] if trades endpoint alone transiently failed
    const finalData: TokenInsightsResponse =
      result.data.recentTrades.length === 0 && prevGood && prevGood.recentTrades.length > 0
        ? { ...result.data, recentTrades: prevGood.recentTrades }
        : result.data;

    if (result.hasUpstream) {
      pruneMapIfFull(lastGoodInsights);
      lastGoodInsights.set(cacheKey, finalData);
    }

    pruneMapIfFull(insightsCache);
    insightsCache.set(cacheKey, {
      at: finishedAt,
      fetchedAt: finishedAt,
      ttlMs: result.hasUpstream ? INSIGHTS_CACHE_TTL_MS : INSIGHTS_FALLBACK_TTL_MS,
      hasUpstream: result.hasUpstream,
      data: finalData,
    });
    return finalData;
  })().finally(() => {
    inFlightInsights.delete(cacheKey);
  });

  inFlightInsights.set(cacheKey, work);
  return work;
}
