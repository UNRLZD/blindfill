import { fetchGeckoJson, type GeckoEnv } from "./_gecko";

type ChainKey = "solana" | "base" | "robinhood" | "bnb" | "near";

interface CatalogRow {
  chain: ChainKey;
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  priceUsd: number;
  liquidityUsd: number;
  vol24hUsd?: number;
  mcapUsd?: number;
  change5mPct?: number;
  change24hPct?: number;
  icon?: string;
  venue: string;
  bondingProgressPct?: number;
  verifiedPool?: boolean;
  executable?: boolean;
}

const TARGET_PER_CHAIN = 20;
const MAX_CANDIDATES_PER_CHAIN = 48;
const CHAIN_ORDER: readonly ChainKey[] = ["solana", "base", "robinhood", "bnb", "near"];
const CHAIN_TO_DS: Readonly<Record<ChainKey, string>> = {
  solana: "solana",
  base: "base",
  robinhood: "robinhood",
  bnb: "bsc",
  near: "near",
};
const CHAIN_TO_GECKO: Readonly<Record<Exclude<ChainKey, "near">, string>> = {
  solana: "solana",
  base: "base",
  robinhood: "robinhood",
  bnb: "bsc",
};
const EXCLUDED_SYMBOLS = new Set([
  "WBNB", "BNB", "USDT", "USDC", "USDC.E", "USDBC", "BUSD", "USD1", "FDUSD", "USDG", "DAI",
  "WETH", "ETH", "CBETH", "CBBTC", "BTCB", "WBTC", "SOL", "WSOL", "NEAR", "WNEAR",
]);

let lastGoodBalanced: CatalogRow[] = [];
let lastGoodAtMs = 0;

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function cleanIcon(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim();
  if (!s || !s.startsWith("https://") || /missing\.png/i.test(s)) return undefined;
  return s;
}

async function safeJson<T>(url: string, timeoutMs = 4_500, headers?: Record<string, string>): Promise<T | null> {
  try {
    const r = await fetch(url, {
      headers: { accept: "application/json", ...headers },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return null;
    return (await r.json()) as T;
  } catch {
    return null;
  }
}

interface GeckoPoolResp {
  data?: Array<{
    attributes?: {
      base_token_price_usd?: string;
      reserve_in_usd?: string;
      fdv_usd?: string;
      market_cap_usd?: string | null;
      volume_usd?: { h24?: string };
      price_change_percentage?: { m5?: string; h24?: string };
    };
    relationships?: { base_token?: { data?: { id?: string } }; dex?: { data?: { id?: string } } };
  }>;
  included?: Array<{
    id?: string;
    type?: string;
    attributes?: { address?: string; name?: string; symbol?: string; decimals?: number; image_url?: string | null };
  }>;
}

function defaultDexFor(chain: ChainKey, dexId: string): string {
  const d = dexId.toLowerCase();
  if (chain === "bnb") return d.includes("four") ? "Four.meme" : "PancakeSwap";
  if (chain === "solana") return d.includes("pump") ? "pump.fun · Jupiter" : "Jupiter";
  if (chain === "base") return d.includes("uniswap") ? "Uniswap v3" : "Aerodrome";
  if (chain === "robinhood") return d.includes("uniswap") ? "Uniswap v3" : "Uniswap";
  return "Rhea";
}

function parseGecko(chain: ChainKey, j: GeckoPoolResp | null): CatalogRow[] {
  if (!j?.data) return [];
  const tokMap = new Map<string, { address: string; symbol: string; name: string; decimals: number; icon?: string }>();
  for (const inc of j.included ?? []) {
    if (inc.type !== "token" || !inc.id || !inc.attributes?.address) continue;
    const rawAddr = inc.attributes.address.trim();
    const addr = chain === "solana" ? rawAddr : rawAddr.toLowerCase();
    tokMap.set(inc.id, {
      address: addr,
      symbol: inc.attributes.symbol?.trim() || "TOKEN",
      name: inc.attributes.name?.trim() || inc.attributes.symbol?.trim() || "Token",
      decimals: typeof inc.attributes.decimals === "number" ? inc.attributes.decimals : (chain === "solana" ? 6 : 18),
      icon: cleanIcon(inc.attributes.image_url),
    });
  }
  const out: CatalogRow[] = [];
  const seen = new Set<string>();
  for (const pool of j.data) {
    const baseId = pool.relationships?.base_token?.data?.id;
    if (!baseId) continue;
    const tok = tokMap.get(baseId);
    if (!tok || seen.has(tok.address)) continue;
    if (EXCLUDED_SYMBOLS.has(tok.symbol.toUpperCase())) continue;
    const priceUsd = num(pool.attributes?.base_token_price_usd);
    const liquidityUsd = num(pool.attributes?.reserve_in_usd);
    if (priceUsd <= 0 || liquidityUsd < 1_000) continue;
    seen.add(tok.address);
    out.push({
      chain,
      address: tok.address,
      symbol: tok.symbol,
      name: tok.name,
      decimals: tok.decimals,
      priceUsd,
      liquidityUsd,
      vol24hUsd: num(pool.attributes?.volume_usd?.h24),
      mcapUsd: num(pool.attributes?.market_cap_usd ?? pool.attributes?.fdv_usd),
      change5mPct: num(pool.attributes?.price_change_percentage?.m5),
      change24hPct: num(pool.attributes?.price_change_percentage?.h24),
      icon: tok.icon,
      venue: defaultDexFor(chain, pool.relationships?.dex?.data?.id ?? ""),
      executable: true,
    });
  }
  return out;
}

async function fetchNearTrending(): Promise<CatalogRow[]> {
  const j = await safeJson<{ upsert?: Array<Record<string, unknown>> }>("https://api.unrealized.trade/v1/trending", 5_000);
  if (!j?.upsert) return [];
  const out: CatalogRow[] = [];
  for (const raw of j.upsert) {
    const address = typeof raw.id === "string" ? raw.id.trim().toLowerCase() : "";
    const symbol = typeof raw.symbol === "string" ? raw.symbol.trim() : "";
    if (!address || !symbol || EXCLUDED_SYMBOLS.has(symbol.toUpperCase())) continue;
    const priceUsd = num(raw.priceUsd);
    const liquidityUsd = num(raw.liquidityUsd);
    if (priceUsd <= 0 || liquidityUsd < 500) continue;
    const stage = typeof raw.stage === "string" ? raw.stage : "";
    const progressBps = typeof raw.progressBps === "number" ? raw.progressBps : null;
    const bondingProgressPct =
      stage === "curve" && progressBps !== null && progressBps < 10_000 ? progressBps / 100 : undefined;
    out.push({
      chain: "near",
      address,
      symbol,
      name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : symbol,
      decimals: typeof raw.decimals === "number" ? raw.decimals : 18,
      priceUsd,
      liquidityUsd,
      vol24hUsd: num(raw.vol24hUsd),
      mcapUsd: num(raw.mcapUsd),
      change5mPct: num(raw.change5mPct),
      change24hPct: num(raw.change24hPct),
      icon: cleanIcon(raw.icon),
      venue: "Rhea",
      bondingProgressPct,
      executable: true,
    });
  }
  return out;
}

async function fetchFourMemeIcon(address: string): Promise<string | undefined> {
  const j = await safeJson<{ data?: { image?: string } }>(
    `https://four.meme/meme-api/v1/private/token/get/v2?address=${encodeURIComponent(address)}`,
    3_500,
    { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36" },
  );
  return cleanIcon(j?.data?.image);
}

async function enrichMissingIconsForChain(
  chain: ChainKey,
  rows: CatalogRow[],
  env?: GeckoEnv,
): Promise<CatalogRow[]> {
  const missing = rows.filter((r) => !r.icon);
  if (missing.length === 0) return rows;

  const iconMap = new Map<string, string>();
  const dsChain = CHAIN_TO_DS[chain];
  const addrs = missing.map((r) => (chain === "solana" ? r.address : r.address.toLowerCase()));
  const chunks: string[][] = [];
  for (let i = 0; i < addrs.length; i += 28) chunks.push(addrs.slice(i, i + 28));

  const jobs: Promise<void>[] = [];

  for (const chunk of chunks) {
    jobs.push(
      safeJson<Array<Record<string, unknown>> | { pairs?: Array<Record<string, unknown>> }>(
        `https://api.dexscreener.com/tokens/v1/${dsChain}/${chunk.join(",")}`,
        4_000,
      ).then((raw) => {
        const pairs = Array.isArray(raw) ? raw : (raw?.pairs ?? []);
        for (const p of pairs) {
          if (p?.chainId !== dsChain) continue;
          const rawAddr = (p.baseToken as { address?: string } | undefined)?.address?.trim();
          const img = cleanIcon((p.info as { imageUrl?: string } | undefined)?.imageUrl);
          if (!rawAddr || !img) continue;
          const key = chain === "solana" ? rawAddr : rawAddr.toLowerCase();
          if (!iconMap.has(key)) iconMap.set(key, img);
        }
      }),
    );
    if (chain !== "near") {
      const net = CHAIN_TO_GECKO[chain];
      jobs.push(
        fetchGeckoJson<{ data?: Array<{ attributes?: { address?: string; image_url?: string | null } }> }>(
          `/networks/${net}/tokens/multi/${chunk.join(",")}`,
          env,
          4_000,
        ).then((cg) => {
          for (const item of cg?.data ?? []) {
            const rawAddr = item.attributes?.address?.trim();
            const img = cleanIcon(item.attributes?.image_url);
            if (!rawAddr || !img) continue;
            const key = chain === "solana" ? rawAddr : rawAddr.toLowerCase();
            if (!iconMap.has(key)) iconMap.set(key, img);
          }
        }),
      );
    }
  }

  if (chain === "bnb") {
    const fmMissing = missing
      .filter((r) => r.venue === "Four.meme" || r.address.endsWith("4444") || r.address.endsWith("ffff"))
      .slice(0, 12);
    for (const t of fmMissing) {
      jobs.push(
        fetchFourMemeIcon(t.address).then((img) => {
          if (img) iconMap.set(t.address.toLowerCase(), img);
        }),
      );
    }
  }

  await Promise.all(jobs);
  if (iconMap.size === 0) return rows;
  return rows.map((r) => {
    if (r.icon) return r;
    const key = chain === "solana" ? r.address : r.address.toLowerCase();
    const found = iconMap.get(key);
    return found ? { ...r, icon: found } : r;
  });
}

export async function onRequest(context: { readonly request: Request; readonly env?: GeckoEnv }): Promise<Response> {
  if (context.request.method.toUpperCase() !== "GET") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405 });
  }

  const cacheStorage = (globalThis as { caches?: { default?: Cache } }).caches?.default;
  const cacheKey = new Request("https://confidential.unrealized.trade/api/catalog?v=2", { method: "GET" });
  if (cacheStorage) {
    try {
      const hit = await cacheStorage.match(cacheKey);
      if (hit) return hit;
    } catch {
      // Ignore cache error
    }
  }

  const [
    solverResp, nearExtra,
    sol1, sol2, sol3,
    base1, base2, base3,
    bsc1, bsc2, bsc3,
    rh1, rh2, rh3, rh4, rh5,
  ] = await Promise.all([
    safeJson<{ tokens?: CatalogRow[] }>("https://solver.unrealized.trade/v1/tokens", 5_000),
    fetchNearTrending(),
    fetchGeckoJson<GeckoPoolResp>("/networks/solana/trending_pools?include=base_token&page=1", context.env),
    fetchGeckoJson<GeckoPoolResp>("/networks/solana/pools?include=base_token&sort=h24_volume_usd_desc&page=1", context.env),
    fetchGeckoJson<GeckoPoolResp>("/networks/solana/pools?include=base_token&sort=h24_volume_usd_desc&page=2", context.env),
    fetchGeckoJson<GeckoPoolResp>("/networks/base/trending_pools?include=base_token&page=1", context.env),
    fetchGeckoJson<GeckoPoolResp>("/networks/base/pools?include=base_token&sort=h24_volume_usd_desc&page=1", context.env),
    fetchGeckoJson<GeckoPoolResp>("/networks/base/pools?include=base_token&sort=h24_volume_usd_desc&page=2", context.env),
    fetchGeckoJson<GeckoPoolResp>("/networks/bsc/trending_pools?include=base_token&page=1", context.env),
    fetchGeckoJson<GeckoPoolResp>("/networks/bsc/pools?include=base_token&sort=h24_volume_usd_desc&page=1", context.env),
    fetchGeckoJson<GeckoPoolResp>("/networks/bsc/pools?include=base_token&sort=h24_volume_usd_desc&page=2", context.env),
    fetchGeckoJson<GeckoPoolResp>("/networks/robinhood/pools?include=base_token&page=1", context.env),
    fetchGeckoJson<GeckoPoolResp>("/networks/robinhood/pools?include=base_token&page=2", context.env),
    fetchGeckoJson<GeckoPoolResp>("/networks/robinhood/pools?include=base_token&page=3", context.env),
    fetchGeckoJson<GeckoPoolResp>("/networks/robinhood/pools?include=base_token&page=4", context.env),
    fetchGeckoJson<GeckoPoolResp>("/networks/robinhood/pools?include=base_token&page=5", context.env),
  ]);

  const buckets: Record<ChainKey, Map<string, CatalogRow>> = {
    solana: new Map(),
    base: new Map(),
    robinhood: new Map(),
    bnb: new Map(),
    near: new Map(),
  };
  const solverKeys = new Set<string>();
  const seenDiscoveredSym: Record<ChainKey, Set<string>> = {
    solana: new Set(),
    base: new Set(),
    robinhood: new Set(),
    bnb: new Set(),
    near: new Set(),
  };

  const add = (row: CatalogRow, isSolver = false) => {
    const bucket = buckets[row.chain];
    if (!bucket) return;
    const key = row.chain === "solana" ? row.address : row.address.toLowerCase();
    if (isSolver) solverKeys.add(`${row.chain}:${key}`);
    const cur = bucket.get(key);
    if (!cur) {
      if (!isSolver) {
        const symKey = row.symbol.trim().toUpperCase();
        if (seenDiscoveredSym[row.chain].has(symKey)) return;
        seenDiscoveredSym[row.chain].add(symKey);
      }
      if (bucket.size < MAX_CANDIDATES_PER_CHAIN) bucket.set(key, row);
    } else if (row.icon && !cur.icon) {
      bucket.set(key, { ...cur, icon: row.icon });
    }
  };

  for (const t of solverResp?.tokens ?? []) {
    if (t.chain in buckets) add({ ...t, icon: cleanIcon(t.icon) }, true);
  }
  for (const t of nearExtra) add(t);
  for (const t of [...parseGecko("solana", sol1), ...parseGecko("solana", sol2), ...parseGecko("solana", sol3)]) add(t);
  for (const t of [...parseGecko("base", base1), ...parseGecko("base", base2), ...parseGecko("base", base3)]) add(t);
  for (const t of [...parseGecko("bnb", bsc1), ...parseGecko("bnb", bsc2), ...parseGecko("bnb", bsc3)]) add(t);
  for (const t of [
    ...parseGecko("robinhood", rh1),
    ...parseGecko("robinhood", rh2),
    ...parseGecko("robinhood", rh3),
    ...parseGecko("robinhood", rh4),
    ...parseGecko("robinhood", rh5),
  ]) add(t);

  // Enrich missing icons across every chain in parallel, then select the top 20 per chain prioritizing iconed tokens
  const enrichedLists = await Promise.all(
    CHAIN_ORDER.map(async (chain) => {
      const enriched = await enrichMissingIconsForChain(chain, Array.from(buckets[chain].values()), context.env);
      const solverIconed: CatalogRow[] = [];
      const discoveredIconed: CatalogRow[] = [];
      const fallbackNoIcon: CatalogRow[] = [];
      for (const r of enriched) {
        const key = `${chain}:${chain === "solana" ? r.address : r.address.toLowerCase()}`;
        if (r.icon) {
          if (solverKeys.has(key)) solverIconed.push(r);
          else discoveredIconed.push(r);
        } else {
          fallbackNoIcon.push(r);
        }
      }
      return [...solverIconed, ...discoveredIconed, ...fallbackNoIcon].slice(0, TARGET_PER_CHAIN);
    }),
  );

  // Round-robin interleave all 5 chains so "All" shows equal representation across SOL, Base, Robinhood, BNB, NEAR
  const balanced: CatalogRow[] = [];
  for (let i = 0; i < TARGET_PER_CHAIN; i++) {
    for (const list of enrichedLists) {
      if (list[i]) balanced.push(list[i]!);
    }
  }

  const finalTokens =
    balanced.length >= 60
      ? balanced
      : lastGoodBalanced.length >= 60 && Date.now() - lastGoodAtMs < 15 * 60_000
        ? lastGoodBalanced
        : balanced;

  if (balanced.length >= 60) {
    lastGoodBalanced = balanced;
    lastGoodAtMs = Date.now();
  }

  const res = new Response(JSON.stringify({ tokens: finalTokens }), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": finalTokens.length >= 60 ? "public, max-age=120, s-maxage=300, stale-while-revalidate=600" : "no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    },
  });
  if (cacheStorage && finalTokens.length >= 60) {
    try {
      await cacheStorage.put(cacheKey, res.clone());
    } catch {
      // Ignore cache error
    }
  }
  return res;
}
