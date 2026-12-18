import type { ChainId } from "@unrlzd/blindfill";
import { GECKO_NETWORK_ID, isGeckoBackedOff, noteGecko429, resetGeckoBackoff, seedGeckoPoolCache } from "./candles.js";
import { batchGetFourMemeInfo } from "./executors/fourmeme.js";

export interface CatalogToken {
  readonly chain: ChainId;
  readonly address: string;
  readonly symbol: string;
  readonly name: string;
  readonly decimals: number;
  readonly priceUsd: number;
  readonly liquidityUsd: number;
  readonly vol24hUsd: number;
  readonly mcapUsd: number;
  readonly change5mPct: number;
  readonly change24hPct: number;
  readonly icon?: string;
  readonly venue: string;
  readonly verifiedPool: boolean;
  readonly bondingProgressPct?: number;
}

type CuratedSeed = Omit<
  CatalogToken,
  "priceUsd" | "liquidityUsd" | "vol24hUsd" | "mcapUsd" | "change5mPct" | "change24hPct" | "icon"
>;

const CURATED_TOKENS: readonly CuratedSeed[] = [
  { chain: "solana", address: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", symbol: "JUP", name: "Jupiter", decimals: 6, venue: "Jupiter", verifiedPool: true },
  { chain: "solana", address: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", symbol: "BONK", name: "Bonk", decimals: 5, venue: "Jupiter", verifiedPool: true },
  { chain: "bnb", address: "0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82", symbol: "CAKE", name: "PancakeSwap", decimals: 18, venue: "PancakeSwap", verifiedPool: true },
  { chain: "bnb", address: "0x000ae314e2a2172a039b26378814c252734f556a", symbol: "ASTER", name: "Aster", decimals: 18, venue: "PancakeSwap", verifiedPool: true },
  { chain: "base", address: "0x940181a94a35a4569e4529a3cdfb74e38fd98631", symbol: "AERO", name: "Aerodrome", decimals: 18, venue: "Aerodrome", verifiedPool: true },
  { chain: "base", address: "0x9cb41fd9dc6891bae8187029461bfaadf6cc0c69", symbol: "NOICE", name: "noice", decimals: 18, venue: "Uniswap v3", verifiedPool: true },
  { chain: "robinhood", address: "0x020bfc650a365f8bb26819deaabf3e21291018b4", symbol: "CASHCAT", name: "CASHCAT", decimals: 18, venue: "Uniswap v3", verifiedPool: true },
  { chain: "robinhood", address: "0x39dbed3a2bd333467115de45665cc57f813c4571", symbol: "PONS", name: "Pons", decimals: 18, venue: "Uniswap v3", verifiedPool: true },
  { chain: "near", address: "token.rhealab.near", symbol: "RHEA", name: "Rhea Finance", decimals: 18, venue: "Rhea 24-Venue", verifiedPool: true },
  { chain: "near", address: "nene-2250.meme-cooking.near", symbol: "NENE", name: "NENE TOKEN", decimals: 18, venue: "Rhea Pool", verifiedPool: true },
  { chain: "near", address: "token.sweat", symbol: "SWEAT", name: "SWEAT", decimals: 18, venue: "Rhea 24-Venue", verifiedPool: true },
];

const EXCLUDED_SYMBOLS = new Set([
  "SOL", "WSOL", "ETH", "WETH", "NEAR", "WNEAR", "BNB", "WBNB",
  "USDC", "USDT", "DAI", "BUSD", "USD1", "FDUSD", "USDBC", "USDE", "CBBTC", "CBETH", "WBTC",
]);

const EXCLUDED_ADDRESSES = new Set([
  // Broken fee-on-transfer tax token (Robinhood SHRUB) whose transfer() reverts with SafeMath subtraction overflow
  "0x5d9144d2d017386519a7134fcc7f1e4ba22f920c",
]);

interface MarketStats {
  priceUsd: number;
  liquidityUsd: number;
  vol24hUsd: number;
  mcapUsd: number;
  change5mPct: number;
  change24hPct: number;
  icon?: string;
}

const ZERO_STATS: MarketStats = {
  priceUsd: 0,
  liquidityUsd: 0,
  vol24hUsd: 0,
  mcapUsd: 0,
  change5mPct: 0,
  change24hPct: 0,
};

const CATALOG_TTL_MS = 20_000;
const VERIFIED_MEMORY_TTL_MS = 2 * 60 * 60 * 1_000;
const VERIFIED_MEMORY_MAX_ENTRIES = 500;
const EVM_DECIMALS_MAX_ENTRIES = 512;

const EVM_DECIMALS_RPCS: Readonly<Record<"base" | "robinhood" | "bnb", string>> = {
  base: "https://base-rpc.publicnode.com",
  robinhood: "https://rpc.mainnet.chain.robinhood.com",
  bnb: "https://bsc-rpc.publicnode.com",
};

let cache: { at: number; list: CatalogToken[] } | null = null;
let inFlightCatalog: Promise<readonly CatalogToken[]> | null = null;
let cacheGeneration = 0;
const lastGoodStats = new Map<string, MarketStats>();
const lastGoodGeckoTrending = new Map<string, CatalogToken[]>();
const verifiedCatalogMemory = new Map<string, { token: CatalogToken; seenAt: number }>();
const evmDecimalsCache = new Map<string, number>();

function statsKey(chain: ChainId, address: string): string {
  return `${chain}:${address.toLowerCase()}`;
}

function verifiedMemoryKey(chain: ChainId, address: string): string {
  return `${chain}:${chain === "solana" ? address : address.toLowerCase()}`;
}

function rememberVerifiedCatalogToken(token: CatalogToken, seenAt: number): void {
  if (!token.verifiedPool) return;
  const key = verifiedMemoryKey(token.chain, token.address);
  verifiedCatalogMemory.delete(key);
  if (verifiedCatalogMemory.size >= VERIFIED_MEMORY_MAX_ENTRIES) {
    const oldest = verifiedCatalogMemory.keys().next().value;
    if (oldest !== undefined) verifiedCatalogMemory.delete(oldest);
  }
  verifiedCatalogMemory.set(key, { token, seenAt });
}

async function resolveEvmTokenDecimals(
  network: "base" | "robinhood" | "bnb",
  address: string,
  fetchFn: typeof fetch,
): Promise<number | null> {
  const addrLower = address.toLowerCase();
  const key = `${network}:${addrLower}`;
  const cached = evmDecimalsCache.get(key);
  if (cached !== undefined) return cached;

  try {
    const r = await fetchFn(EVM_DECIMALS_RPCS[network], {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_call",
        params: [{ to: addrLower, data: "0x313ce567" }, "latest"],
      }),
      signal: AbortSignal.timeout(3_000),
    });
    if (r.ok) {
      const j = (await r.json()) as { result?: string };
      if (typeof j.result === "string" && /^0x[0-9a-fA-F]+$/.test(j.result)) {
        const parsed = Number(BigInt(j.result));
        if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 36) {
          if (evmDecimalsCache.size >= EVM_DECIMALS_MAX_ENTRIES) {
            const oldest = evmDecimalsCache.keys().next().value;
            if (oldest !== undefined) evmDecimalsCache.delete(oldest);
          }
          evmDecimalsCache.set(key, parsed);
          return parsed;
        }
      }
    }
  } catch {}
  return null;
}

function rememberOrFallbackStats(chain: ChainId, address: string, fresh: MarketStats | undefined): MarketStats {
  const key = statsKey(chain, address);
  if (fresh && Number.isFinite(fresh.priceUsd) && fresh.priceUsd > 0) {
    lastGoodStats.set(key, fresh);
    return fresh;
  }
  return lastGoodStats.get(key) ?? ZERO_STATS;
}

/** Exposed strictly for unit tests to isolate token catalog and backoff caches. */
export function resetTokenCatalogCaches(): void {
  cacheGeneration += 1;
  cache = null;
  inFlightCatalog = null;
  lastGoodStats.clear();
  lastGoodGeckoTrending.clear();
  verifiedCatalogMemory.clear();
  evmDecimalsCache.clear();
  resetGeckoBackoff();
}

/** Exposed strictly for unit tests to expire only the 20s catalog TTL while preserving lastGoodStats & backoff. */
export function expireTokenCatalogCacheForTests(): void {
  cache = null;
}

interface UnrlzdTokenRow {
  id: string;
  symbol?: string;
  name?: string;
  icon?: string;
  decimals?: number;
  priceUsd?: number;
  liquidityUsd?: number;
  vol24hUsd?: number;
  mcapUsd?: number;
  change5mPct?: number;
  change24hPct?: number;
  launchpad?: string;
}

async function fetchNearTrending(fetchFn: typeof fetch): Promise<{ byId: Map<string, MarketStats>; trending: CatalogToken[] }> {
  const byId = new Map<string, MarketStats>();
  const trending: CatalogToken[] = [];
  try {
    const r = await fetchFn("https://api.unrealized.trade/v1/trending", { signal: AbortSignal.timeout(5_000) });
    if (r.ok) {
      const j = (await r.json()) as { upsert?: UnrlzdTokenRow[] };
      for (const row of j.upsert ?? []) {
        if (!row.id) continue;
        const stats: MarketStats = {
          priceUsd: Number(row.priceUsd ?? 0),
          liquidityUsd: Number(row.liquidityUsd ?? 0),
          vol24hUsd: Number(row.vol24hUsd ?? 0),
          mcapUsd: Number(row.mcapUsd ?? 0),
          change5mPct: Number(row.change5mPct ?? 0),
          change24hPct: Number(row.change24hPct ?? 0),
          icon: row.icon || undefined,
        };
        byId.set(row.id, stats);
        const sym = (row.symbol ?? "").toUpperCase();
        if (
          trending.length < 6 &&
          sym &&
          !EXCLUDED_SYMBOLS.has(sym) &&
          stats.liquidityUsd >= 30_000 &&
          stats.priceUsd > 0
        ) {
          trending.push({
            chain: "near",
            address: row.id,
            symbol: row.symbol ?? sym,
            name: row.name ?? sym,
            decimals: row.decimals ?? 18,
            ...stats,
            venue: row.launchpad ? `UNRLZD · ${row.launchpad}` : "Rhea 24-Venue",
            verifiedPool: true,
          });
        }
      }
    }
  } catch {}
  return { byId, trending };
}

async function fetchNearTokenSingle(id: string, fetchFn: typeof fetch): Promise<MarketStats> {
  try {
    const r = await fetchFn(`https://api.unrealized.trade/v1/token/${encodeURIComponent(id)}`, {
      signal: AbortSignal.timeout(4_500),
    });
    if (r.ok) {
      const j = (await r.json()) as { token?: UnrlzdTokenRow };
      const t = j.token;
      if (t) {
        return {
          priceUsd: Number(t.priceUsd ?? 0),
          liquidityUsd: Number(t.liquidityUsd ?? 0),
          vol24hUsd: Number(t.vol24hUsd ?? 0),
          mcapUsd: Number(t.mcapUsd ?? 0),
          change5mPct: Number(t.change5mPct ?? 0),
          change24hPct: Number(t.change24hPct ?? 0),
          icon: t.icon || undefined,
        };
      }
    }
  } catch {}
  return ZERO_STATS;
}

interface JupTokenRow {
  id: string;
  symbol?: string;
  name?: string;
  decimals?: number;
  icon?: string;
  usdPrice?: number;
  liquidity?: number;
  mcap?: number;
  launchpad?: string;
  stats5m?: { priceChange?: number };
  stats24h?: { priceChange?: number; buyVolume?: number; sellVolume?: number };
  audit?: { mintAuthorityDisabled?: boolean; freezeAuthorityDisabled?: boolean };
}

function jupRowToStats(t: JupTokenRow): MarketStats {
  const vol24 = Number(t.stats24h?.buyVolume ?? 0) + Number(t.stats24h?.sellVolume ?? 0);
  return {
    priceUsd: Number(t.usdPrice ?? 0),
    liquidityUsd: Number(t.liquidity ?? 0),
    vol24hUsd: vol24,
    mcapUsd: Number(t.mcap ?? 0),
    change5mPct: Number(t.stats5m?.priceChange ?? 0),
    change24hPct: Number(t.stats24h?.priceChange ?? 0),
    icon: t.icon || undefined,
  };
}

async function fetchSolanaFeed(
  curatedMints: string[],
  fetchFn: typeof fetch,
  jupKey?: string,
): Promise<{ byId: Map<string, MarketStats>; trending: CatalogToken[] }> {
  const byId = new Map<string, MarketStats>();
  const trending: CatalogToken[] = [];
  const headers: Record<string, string> = jupKey ? { "x-api-key": jupKey } : {};

  await Promise.all([
    (async () => {
      try {
        const r = await fetchFn(`https://api.jup.ag/tokens/v2/search?query=${encodeURIComponent(curatedMints.join(","))}`, {
          headers,
          signal: AbortSignal.timeout(5_000),
        });
        if (r.ok) {
          const list = (await r.json()) as JupTokenRow[];
          for (const t of list) byId.set(t.id, jupRowToStats(t));
        }
      } catch {}
    })(),
    (async () => {
      try {
        const r = await fetchFn("https://api.jup.ag/tokens/v2/toptraded/5m?limit=20", {
          headers,
          signal: AbortSignal.timeout(5_000),
        });
        if (r.ok) {
          const list = (await r.json()) as JupTokenRow[];
          const seen = new Set(curatedMints);
          for (const t of list) {
            if (!t.id || seen.has(t.id)) continue;
            const sym = (t.symbol ?? "").toUpperCase();
            if (!sym || EXCLUDED_SYMBOLS.has(sym)) continue;
            const stats = jupRowToStats(t);
            if (stats.liquidityUsd < 20_000 || stats.priceUsd <= 0) continue;
            if (!t.audit?.mintAuthorityDisabled || !t.audit?.freezeAuthorityDisabled) continue;
            seen.add(t.id);
            byId.set(t.id, stats);
            trending.push({
              chain: "solana",
              address: t.id,
              symbol: t.symbol ?? sym,
              name: t.name ?? sym,
              decimals: t.decimals ?? 6,
              ...stats,
              venue: t.launchpad ? `${t.launchpad} · Jupiter` : "Jupiter",
              verifiedPool: true,
            });
            if (trending.length >= 6) break;
          }
        }
      } catch {}
    })(),
  ]);
  return { byId, trending };
}

interface GeckoPoolResponse {
  data?: Array<{
    attributes?: {
      address?: string;
      name?: string;
      base_token_price_usd?: string;
      fdv_usd?: string;
      market_cap_usd?: string;
      reserve_in_usd?: string;
      price_change_percentage?: { m5?: string; h24?: string };
      volume_usd?: { h24?: string };
    };
    relationships?: {
      base_token?: { data?: { id?: string } };
      quote_token?: { data?: { id?: string } };
      dex?: { data?: { id?: string } };
    };
  }>;
  included?: Array<{
    id?: string;
    attributes?: {
      address?: string;
      symbol?: string;
      name?: string;
      decimals?: number;
      image_url?: string;
    };
  }>;
}

function resolveEvmDexVenue(network: "base" | "robinhood" | "bnb", dexId: string): string {
  if (dexId.includes("four")) return "Four.meme";
  if (dexId.includes("pancake")) return "PancakeSwap";
  if (dexId.includes("aero")) return "Aerodrome";
  if (dexId.includes("uni")) return "Uniswap";
  if (network === "base") return "Base DEX";
  if (network === "bnb") return "PancakeSwap";
  return "Robinhood DEX";
}

async function fetchGeckoTrending(
  network: "base" | "robinhood" | "bnb",
  minLiqUsd: number,
  fetchFn: typeof fetch,
): Promise<{ byAddr: Map<string, MarketStats>; trending: CatalogToken[] }> {
  const byAddr = new Map<string, MarketStats>();
  const trending: CatalogToken[] = [];
  const geckoNet = GECKO_NETWORK_ID[network];
  if (isGeckoBackedOff()) {
    return { byAddr, trending: lastGoodGeckoTrending.get(network) ?? trending };
  }
  try {
    const r = await fetchFn(`https://api.geckoterminal.com/api/v2/networks/${geckoNet}/trending_pools?include=base_token&page=1`, {
      signal: AbortSignal.timeout(5_500),
    });
    if (r.status === 429) {
      noteGecko429();
      return { byAddr, trending: lastGoodGeckoTrending.get(network) ?? trending };
    }
    if (!r.ok) return { byAddr, trending: lastGoodGeckoTrending.get(network) ?? trending };
    const j = (await r.json()) as GeckoPoolResponse;
    const tokMeta = new Map<string, { address: string; symbol: string; name: string; decimals?: number; icon?: string }>();
    for (const inc of j.included ?? []) {
      const a = inc.attributes;
      if (inc.id && a?.address) {
        tokMeta.set(inc.id, {
          address: a.address.toLowerCase(),
          symbol: a.symbol ?? "TOKEN",
          name: a.name ?? a.symbol ?? "Token",
          decimals: typeof a.decimals === "number" && Number.isInteger(a.decimals) && a.decimals >= 0 ? a.decimals : undefined,
          icon: a.image_url && !a.image_url.includes("missing") ? a.image_url : undefined,
        });
      }
    }
    const seen = new Set<string>();
    const pendingTrending: Array<Omit<CatalogToken, "decimals"> & { decimals?: number }> = [];
    for (const pool of Array.isArray(j.data) ? j.data : []) {
      const baseId = pool.relationships?.base_token?.data?.id;
      const meta = baseId ? tokMeta.get(baseId) : undefined;
      if (!meta || seen.has(meta.address)) continue;
      const a = pool.attributes;
      if (a?.address) {
        seedGeckoPoolCache(network, meta.address, a.address, "base");
      }
      const stats: MarketStats = {
        priceUsd: Number(a?.base_token_price_usd ?? 0),
        liquidityUsd: Number(a?.reserve_in_usd ?? 0),
        vol24hUsd: Number(a?.volume_usd?.h24 ?? 0),
        mcapUsd: Number(a?.market_cap_usd ?? a?.fdv_usd ?? 0),
        change5mPct: Number(a?.price_change_percentage?.m5 ?? 0),
        change24hPct: Number(a?.price_change_percentage?.h24 ?? 0),
        icon: meta.icon,
      };
      byAddr.set(meta.address, stats);
      const sym = meta.symbol.toUpperCase();
      if (
        pendingTrending.length < 6 &&
        !EXCLUDED_SYMBOLS.has(sym) &&
        !EXCLUDED_ADDRESSES.has(meta.address) &&
        stats.liquidityUsd >= minLiqUsd &&
        stats.priceUsd > 0
      ) {
        seen.add(meta.address);
        const dexId = pool.relationships?.dex?.data?.id ?? "";
        const venue = resolveEvmDexVenue(network, dexId);
        pendingTrending.push({
          chain: network,
          address: meta.address,
          symbol: meta.symbol,
          name: meta.name,
          decimals: meta.decimals,
          ...stats,
          venue,
          verifiedPool: true,
        });
      }
    }
    if (pendingTrending.length > 0) {
      const resolved = await Promise.all(
        pendingTrending.map(async (item): Promise<CatalogToken | null> => {
          const decimals =
            item.decimals !== undefined
              ? item.decimals
              : await resolveEvmTokenDecimals(network, item.address, fetchFn);
          if (decimals === null) return null;
          return { ...item, decimals };
        }),
      );
      for (const tok of resolved) {
        if (tok) trending.push(tok);
      }
      if (trending.length > 0) {
        lastGoodGeckoTrending.set(network, trending);
      }
    }
  } catch {}
  return { byAddr, trending: trending.length > 0 ? trending : (lastGoodGeckoTrending.get(network) ?? trending) };
}

/**
 * Fetches live BNB-paired Four.meme bonding-curve pools on BSC and enriches them in 1 batched
 * Multicall3 -> TokenManagerHelper3.getTokenInfo RPC call with live bondingProgressPct and venue.
 */
async function fetchFourMemeCatalog(
  fetchFn: typeof fetch,
): Promise<{ byAddr: Map<string, MarketStats>; trending: CatalogToken[] }> {
  const byAddr = new Map<string, MarketStats>();
  const trending: CatalogToken[] = [];
  const cacheKey = "bnb:four-meme";
  if (isGeckoBackedOff()) {
    return { byAddr, trending: lastGoodGeckoTrending.get(cacheKey) ?? trending };
  }
  try {
    const r = await fetchFn(
      "https://api.geckoterminal.com/api/v2/networks/bsc/dexes/four-meme/pools?include=base_token&page=1",
      { signal: AbortSignal.timeout(5_500) },
    );
    if (r.status === 429) {
      noteGecko429();
      return { byAddr, trending: lastGoodGeckoTrending.get(cacheKey) ?? trending };
    }
    if (!r.ok) return { byAddr, trending: lastGoodGeckoTrending.get(cacheKey) ?? trending };
    const j = (await r.json()) as GeckoPoolResponse;
    if (!Array.isArray(j.data)) {
      return { byAddr, trending: lastGoodGeckoTrending.get(cacheKey) ?? trending };
    }

    const tokMeta = new Map<string, { address: string; symbol: string; name: string; decimals?: number; icon?: string }>();
    for (const inc of j.included ?? []) {
      const a = inc.attributes;
      if (inc.id && a?.address) {
        tokMeta.set(inc.id, {
          address: a.address.toLowerCase(),
          symbol: a.symbol ?? "TOKEN",
          name: a.name ?? a.symbol ?? "Token",
          decimals: typeof a.decimals === "number" && Number.isInteger(a.decimals) && a.decimals >= 0 ? a.decimals : 18,
          icon: a.image_url && !a.image_url.includes("missing") ? a.image_url : undefined,
        });
      }
    }

    const candidates: Array<CatalogToken> = [];
    const seen = new Set<string>();
    for (const pool of j.data) {
      // Strictly native BNB-paired Four.meme curves (quote = address(0))
      if (pool.relationships?.quote_token?.data?.id !== "bsc_0x0000000000000000000000000000000000000000") continue;
      const baseId = pool.relationships?.base_token?.data?.id;
      const meta = baseId ? tokMeta.get(baseId) : undefined;
      if (!meta || seen.has(meta.address)) continue;
      const a = pool.attributes;
      if (a?.address) {
        seedGeckoPoolCache("bnb", meta.address, a.address, "base");
      }
      const stats: MarketStats = {
        priceUsd: Number(a?.base_token_price_usd ?? 0),
        liquidityUsd: Number(a?.reserve_in_usd ?? 0),
        vol24hUsd: Number(a?.volume_usd?.h24 ?? 0),
        mcapUsd: Number(a?.market_cap_usd ?? a?.fdv_usd ?? 0),
        change5mPct: Number(a?.price_change_percentage?.m5 ?? 0),
        change24hPct: Number(a?.price_change_percentage?.h24 ?? 0),
        icon: meta.icon,
      };
      byAddr.set(meta.address, stats);
      const sym = meta.symbol.toUpperCase();
      if (
        candidates.length < 6 &&
        !EXCLUDED_SYMBOLS.has(sym) &&
        !EXCLUDED_ADDRESSES.has(meta.address) &&
        stats.priceUsd > 0 &&
        stats.vol24hUsd >= 500
      ) {
        seen.add(meta.address);
        candidates.push({
          chain: "bnb",
          address: meta.address,
          symbol: meta.symbol,
          name: meta.name,
          decimals: meta.decimals ?? 18,
          ...stats,
          venue: "Four.meme",
          verifiedPool: true,
        });
      }
    }

    if (candidates.length > 0) {
      const fmMap = await batchGetFourMemeInfo(
        candidates.map((c) => c.address),
        fetchFn,
        EVM_DECIMALS_RPCS.bnb,
      );
      for (const c of candidates) {
        const info = fmMap.get(c.address);
        if (info && info.isFourMeme) {
          if (!info.isBnbPaired) continue;
          trending.push({
            ...c,
            venue: info.liquidityAdded ? "PancakeSwap" : "Four.meme",
            bondingProgressPct: Number(info.bondingProgressPct.toFixed(1)),
          });
        } else {
          trending.push(c);
        }
      }
      if (trending.length > 0) {
        lastGoodGeckoTrending.set(cacheKey, trending);
      }
    }
  } catch {}
  return { byAddr, trending: trending.length > 0 ? trending : (lastGoodGeckoTrending.get(cacheKey) ?? trending) };
}

async function fetchGeckoSingle(network: "base" | "robinhood" | "bnb", addr: string, fetchFn: typeof fetch): Promise<MarketStats> {
  if (isGeckoBackedOff()) return ZERO_STATS;
  const geckoNet = GECKO_NETWORK_ID[network];
  try {
    const r = await fetchFn(`https://api.geckoterminal.com/api/v2/networks/${geckoNet}/tokens/${addr}`, {
      signal: AbortSignal.timeout(4_500),
    });
    if (r.status === 429) {
      noteGecko429();
      return ZERO_STATS;
    }
    if (r.ok) {
      const j = (await r.json()) as {
        data?: {
          attributes?: {
            price_usd?: string;
            total_reserve_in_usd?: string;
            volume_usd?: { h24?: string };
            fdv_usd?: string;
            market_cap_usd?: string;
            image_url?: string;
          };
        };
      };
      const a = j.data?.attributes;
      if (a) {
        return {
          priceUsd: Number(a.price_usd ?? 0),
          liquidityUsd: Number(a.total_reserve_in_usd ?? 0),
          vol24hUsd: Number(a.volume_usd?.h24 ?? 0),
          mcapUsd: Number(a.market_cap_usd ?? a.fdv_usd ?? 0),
          change5mPct: 0,
          change24hPct: 0,
          icon: a.image_url && !a.image_url.includes("missing") ? a.image_url : undefined,
        };
      }
    }
  } catch {}
  return ZERO_STATS;
}

function refreshTokenCatalog(jupKey?: string, fetchFn: typeof fetch = globalThis.fetch): Promise<readonly CatalogToken[]> {
  if (inFlightCatalog) return inFlightCatalog;
  const gen = cacheGeneration;

  const promise = (async () => {
    const solMints = CURATED_TOKENS.filter((t) => t.chain === "solana").map((t) => t.address);
    const [nearFeed, solFeed, baseFeed, hoodFeed, bnbFeed, fourMemeFeed] = await Promise.all([
      fetchNearTrending(fetchFn),
      fetchSolanaFeed(solMints, fetchFn, jupKey),
      fetchGeckoTrending("base", 50_000, fetchFn),
      fetchGeckoTrending("robinhood", 25_000, fetchFn),
      fetchGeckoTrending("bnb", 25_000, fetchFn),
      fetchFourMemeCatalog(fetchFn),
    ]);

    const curatedResolved = await Promise.all(
      CURATED_TOKENS.map(async (t): Promise<CatalogToken> => {
        if (t.chain === "near") {
          const fresh = nearFeed.byId.get(t.address) ?? (await fetchNearTokenSingle(t.address, fetchFn));
          return { ...t, ...rememberOrFallbackStats(t.chain, t.address, fresh) };
        }
        if (t.chain === "solana") {
          const fresh = solFeed.byId.get(t.address);
          return { ...t, ...rememberOrFallbackStats(t.chain, t.address, fresh) };
        }
        const addrLower = t.address.toLowerCase();
        const map =
          t.chain === "base"
            ? baseFeed.byAddr
            : t.chain === "bnb"
              ? bnbFeed.byAddr
              : hoodFeed.byAddr;
        const fresh = map.get(addrLower) ?? (t.chain === "bnb" ? fourMemeFeed.byAddr.get(addrLower) : undefined) ?? (await fetchGeckoSingle(t.chain as "base" | "robinhood" | "bnb", addrLower, fetchFn));
        return { ...t, ...rememberOrFallbackStats(t.chain, addrLower, fresh) };
      }),
    );

    const seenKeys = new Set(curatedResolved.map((t) => `${t.chain}:${t.address.toLowerCase()}`));
    const seenCuratedSymbols = new Set(curatedResolved.map((t) => `${t.chain}:${t.symbol.toUpperCase()}`));
    const dynamicExtras: CatalogToken[] = [];
    for (const extra of [
      ...solFeed.trending,
      ...bnbFeed.trending,
      ...fourMemeFeed.trending,
      ...baseFeed.trending,
      ...hoodFeed.trending,
      ...nearFeed.trending,
    ]) {
      const key = `${extra.chain}:${extra.address.toLowerCase()}`;
      const symKey = `${extra.chain}:${extra.symbol.toUpperCase()}`;
      // Reject address duplicates and copycat symbols matching curated tokens
      if (seenKeys.has(key) || seenCuratedSymbols.has(symKey)) continue;
      if (extra.venue !== "Four.meme" && extra.vol24hUsd < 10_000 && extra.liquidityUsd < 50_000) continue;
      seenKeys.add(key);
      dynamicExtras.push(extra);
    }

    // Curated battle-tested tokens stay prioritized at top; dynamic hot movers rank live right beneath
    curatedResolved.sort((a, b) => (b.vol24hUsd || b.liquidityUsd) - (a.vol24hUsd || a.liquidityUsd));
    dynamicExtras.sort((a, b) => (b.vol24hUsd || b.liquidityUsd) - (a.vol24hUsd || a.liquidityUsd));
    const merged = [...curatedResolved, ...dynamicExtras];

    if (gen === cacheGeneration) {
      const nowMs = Date.now();
      for (const tok of merged) {
        rememberVerifiedCatalogToken(tok, nowMs);
      }
      cache = { at: nowMs, list: merged };
    }
    return merged;
  })().finally(() => {
    if (inFlightCatalog === promise) {
      inFlightCatalog = null;
    }
  });

  inFlightCatalog = promise;
  return promise;
}

export async function getLiveTokenCatalog(jupKey?: string, fetchFn: typeof fetch = globalThis.fetch): Promise<readonly CatalogToken[]> {
  if (cache && Date.now() - cache.at < CATALOG_TTL_MS) return cache.list;
  if (cache) {
    // Stale-while-revalidate: serve cached catalog immediately while deduplicated refresh runs in background
    if (!inFlightCatalog) {
      void refreshTokenCatalog(jupKey, fetchFn).catch(() => {});
    }
    return cache.list;
  }
  return refreshTokenCatalog(jupKey, fetchFn);
}

/**
 * Resolves a verified catalog token from the live catalog first, falling back to sticky
 * `verifiedCatalogMemory` (2h TTL) so recently shown trending tokens remain tradable and
 * inspectable even after rotating off upstream's top-N slice.
 */
export async function resolveVerifiedCatalogToken(
  chain: ChainId,
  address: string,
  jupKey?: string,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<CatalogToken | null> {
  const catalog = await getLiveTokenCatalog(jupKey, fetchFn);
  const live = catalog.find(
    (t) =>
      t.chain === chain &&
      t.verifiedPool &&
      (chain === "solana" ? t.address === address : t.address.toLowerCase() === address.toLowerCase()),
  );
  if (live) return live;

  const key = verifiedMemoryKey(chain, address);
  const remembered = verifiedCatalogMemory.get(key);
  if (!remembered) return null;
  if (Date.now() - remembered.seenAt > VERIFIED_MEMORY_TTL_MS) {
    verifiedCatalogMemory.delete(key);
    return null;
  }
  return remembered.token.verifiedPool ? remembered.token : null;
}
