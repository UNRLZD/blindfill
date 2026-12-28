import { jsonResponse, readEdgeCache, writeEdgeCache } from "./_upstream";

const WANT_ASSETS: Readonly<Record<string, string>> = {
  "nep141:bnb.omdep.near": "BNB",
  "nep141:sol.omft.near": "SOL",
  "nep141:base.omft.near": "ETH",
  "nep141:wrap.near": "NEAR",
};

export async function onRequest(context: { readonly request: Request }): Promise<Response> {
  if (context.request.method.toUpperCase() !== "GET") {
    return jsonResponse({ error: "Method not allowed" }, "no-store", 405);
  }
  const cacheKeyUrl = "https://confidential.unrealized.trade/api/tickers?v=1";
  const cached = await readEdgeCache(cacheKeyUrl);
  if (cached) return cached;

  const tickers: Array<{ symbol: string; priceUsd: number; change24hPct: number }> = [];
  try {
    const r = await fetch("https://1click.chaindefuser.com/v0/tokens", {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(4_500),
    });
    if (r.ok) {
      const list = (await r.json()) as Array<{ assetId?: string; price?: number }>;
      for (const row of list) {
        const sym = row.assetId ? WANT_ASSETS[row.assetId] : undefined;
        if (sym && typeof row.price === "number" && Number.isFinite(row.price) && row.price > 0) {
          tickers.push({ symbol: sym, priceUsd: row.price, change24hPct: 0 });
        }
      }
    }
  } catch {
    // Return empty list gracefully on transient upstream error
  }

  const res = jsonResponse(
    { tickers },
    tickers.length > 0 ? "public, max-age=30, s-maxage=60, stale-while-revalidate=120" : "no-store",
  );
  if (tickers.length > 0) {
    await writeEdgeCache(cacheKeyUrl, res);
  }
  return res;
}
