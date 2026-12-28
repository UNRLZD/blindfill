import { fetchGeckoCandles, type GeckoEnv } from "./_gecko";
import { fetchUpstreamJson, jsonResponse, readEdgeCache, writeEdgeCache } from "./_upstream";

const CHAIN_TO_GECKO: Readonly<Record<string, string>> = {
  solana: "solana",
  base: "base",
  robinhood: "robinhood",
  bnb: "bsc",
};

const VALID_TF = new Set(["1m", "5m", "15m", "1H", "4H", "1D"]);

export async function onRequest(context: { readonly request: Request; readonly env?: GeckoEnv }): Promise<Response> {
  if (context.request.method.toUpperCase() !== "GET") {
    return jsonResponse({ error: "Method not allowed" }, "no-store", 405);
  }
  const url = new URL(context.request.url);
  const chain = (url.searchParams.get("chain") ?? "").toLowerCase();
  const address = (url.searchParams.get("address") ?? "").trim();
  const tfRaw = (url.searchParams.get("tf") ?? "15m").trim();
  const tf = VALID_TF.has(tfRaw) ? tfRaw : "15m";

  if (!address || address.length > 128 || (chain !== "near" && !(chain in CHAIN_TO_GECKO))) {
    return jsonResponse({ candles: [] }, "no-store", 400);
  }

  const cacheKeyUrl = `https://confidential.unrealized.trade/api/candles?v=1&chain=${encodeURIComponent(chain)}&address=${encodeURIComponent(chain === "solana" ? address : address.toLowerCase())}&tf=${encodeURIComponent(tf)}`;
  const cached = await readEdgeCache(cacheKeyUrl);
  if (cached) return cached;

  let candles: unknown[] = [];
  if (chain === "near") {
    const upstream = await fetchUpstreamJson<{ candles?: unknown[] } | unknown[]>(
      `https://api.unrealized.trade/api/token/${encodeURIComponent(address)}/candles?tf=${encodeURIComponent(tf)}&limit=160`,
      { timeoutMs: 4_500, ttlMs: 30_000, staleTtlMs: 5 * 60_000 },
    );
    const j = upstream.data;
    candles = Array.isArray(j) ? j : Array.isArray(j?.candles) ? j.candles : [];
  } else {
    const net = CHAIN_TO_GECKO[chain];
    if (net) {
      candles = await fetchGeckoCandles(net, address, tf, context.env);
    }
  }

  const res = jsonResponse(
    { candles },
    candles.length > 0 ? "public, max-age=30, s-maxage=60, stale-while-revalidate=120" : "public, max-age=15",
  );
  if (candles.length > 0) {
    await writeEdgeCache(cacheKeyUrl, res);
  }
  return res;
}
