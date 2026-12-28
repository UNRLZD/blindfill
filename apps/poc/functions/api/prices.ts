import { fetchUpstreamJson, jsonResponse, readEdgeCache, writeEdgeCache } from "./_upstream";

const CHAIN_TO_DS: Readonly<Record<string, string>> = {
  solana: "solana",
  base: "base",
  robinhood: "robinhood",
  bnb: "bsc",
  near: "near",
};

const MIN_LIQUIDITY_USD = 500;
const MAX_TARGETS = 30;
const SAFE_ADDR_RE = /^[A-Za-z0-9._-]{3,128}$/;

interface Target {
  readonly key: string;
  readonly chain: string;
  readonly dsChain: string;
  readonly address: string;
}

export async function onRequest(context: { readonly request: Request }): Promise<Response> {
  if (context.request.method.toUpperCase() !== "GET") {
    return jsonResponse({ error: "Method not allowed" }, "no-store", 405);
  }
  const url = new URL(context.request.url);
  const rawTargets = (url.searchParams.get("targets") ?? "").trim();
  if (!rawTargets) {
    return jsonResponse({ prices: {} }, "no-store", 400);
  }

  const parsed: Target[] = [];
  const seen = new Set<string>();
  for (const part of rawTargets.split(",").slice(0, MAX_TARGETS)) {
    const sep = part.indexOf(":");
    if (sep <= 0) continue;
    const chain = part.slice(0, sep).trim().toLowerCase();
    const address = part.slice(sep + 1).trim();
    const dsChain = CHAIN_TO_DS[chain];
    if (!dsChain || !SAFE_ADDR_RE.test(address)) continue;
    const key = `${chain}:${address.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    parsed.push({ key, chain, dsChain, address });
  }

  if (parsed.length === 0) {
    return jsonResponse({ prices: {} }, "no-store", 400);
  }

  const cacheKeyUrl = `https://confidential.unrealized.trade/api/prices?v=1&targets=${encodeURIComponent(
    parsed.map((t) => `${t.chain}:${t.chain === "solana" ? t.address : t.address.toLowerCase()}`).sort().join(","),
  )}`;
  const cached = await readEdgeCache(cacheKeyUrl);
  if (cached) return cached;

  const byLookup = new Map<string, Target[]>();
  const uniqueAddrs: string[] = [];
  const seenQuery = new Set<string>();
  for (const t of parsed) {
    const lk = `${t.dsChain}:${t.address.toLowerCase()}`;
    const arr = byLookup.get(lk);
    if (arr) arr.push(t);
    else byLookup.set(lk, [t]);
    const qk = t.chain === "solana" ? t.address : t.address.toLowerCase();
    if (!seenQuery.has(qk)) {
      seenQuery.add(qk);
      uniqueAddrs.push(t.address);
    }
  }

  const upstream = await fetchUpstreamJson<{ pairs?: unknown[] }>(
    `https://api.dexscreener.com/latest/dex/tokens/${uniqueAddrs.map((a) => encodeURIComponent(a)).join(",")}`,
    { timeoutMs: 6_000, ttlMs: 20_000, staleTtlMs: 5 * 60_000 },
  );

  const best = new Map<string, { priceUsd: number; liquidityUsd: number; volume24h: number }>();
  const pairs = Array.isArray(upstream.data?.pairs) ? upstream.data!.pairs : [];
  for (const item of pairs) {
    if (!item || typeof item !== "object") continue;
    const pair = item as Record<string, unknown>;
    const pairChain = typeof pair.chainId === "string" ? pair.chainId : "";
    const baseAddr = ((pair.baseToken as { address?: unknown } | undefined)?.address as string | undefined)?.trim() ?? "";
    if (!pairChain || !baseAddr) continue;
    const candidates = byLookup.get(`${pairChain}:${baseAddr.toLowerCase()}`);
    if (!candidates) continue;

    const priceUsd = Number(pair.priceUsd);
    const liq = Number((pair.liquidity as { usd?: unknown } | undefined)?.usd ?? 0);
    const vol = Number((pair.volume as { h24?: unknown } | undefined)?.h24 ?? 0);
    if (!Number.isFinite(priceUsd) || priceUsd <= 0 || !Number.isFinite(liq) || liq < MIN_LIQUIDITY_USD) continue;
    const volume24h = Number.isFinite(vol) && vol > 0 ? vol : 0;

    for (const req of candidates) {
      if (pairChain !== req.dsChain) continue;
      const addrOk = req.chain === "solana" ? baseAddr === req.address : baseAddr.toLowerCase() === req.address.toLowerCase();
      if (!addrOk) continue;
      const prev = best.get(req.key);
      if (!prev || liq > prev.liquidityUsd || (liq === prev.liquidityUsd && volume24h > prev.volume24h)) {
        best.set(req.key, { priceUsd, liquidityUsd: liq, volume24h });
      }
    }
  }

  const prices: Record<string, number> = {};
  for (const [k, v] of best) prices[k] = v.priceUsd;

  if (upstream.rateLimited && Object.keys(prices).length === 0) {
    return jsonResponse({ prices: {}, rateLimited: true }, "public, max-age=30", 429);
  }

  const res = jsonResponse(
    { prices },
    Object.keys(prices).length > 0 ? "public, max-age=20, s-maxage=45, stale-while-revalidate=90" : "public, max-age=15",
  );
  if (Object.keys(prices).length > 0) {
    await writeEdgeCache(cacheKeyUrl, res);
  }
  return res;
}
