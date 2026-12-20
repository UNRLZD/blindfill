import { fetchGeckoCandles, type GeckoEnv } from "./_gecko";

const CHAIN_TO_GECKO: Readonly<Record<string, string>> = {
  solana: "solana",
  base: "base",
  robinhood: "robinhood",
  bnb: "bsc",
};

const VALID_TF = new Set(["1m", "5m", "15m", "1H", "4H", "1D"]);

export async function onRequest(context: { readonly request: Request; readonly env?: GeckoEnv }): Promise<Response> {
  if (context.request.method.toUpperCase() !== "GET") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405 });
  }
  const url = new URL(context.request.url);
  const chain = (url.searchParams.get("chain") ?? "").toLowerCase();
  const address = (url.searchParams.get("address") ?? "").trim();
  const tfRaw = (url.searchParams.get("tf") ?? "15m").trim();
  const tf = VALID_TF.has(tfRaw) ? tfRaw : "15m";

  if (!address || address.length > 128) {
    return new Response(JSON.stringify({ candles: [] }), { status: 400 });
  }

  let candles: unknown[] = [];
  if (chain === "near") {
    try {
      const r = await fetch(
        `https://api.unrealized.trade/api/token/${encodeURIComponent(address)}/candles?tf=${encodeURIComponent(tf)}&limit=160`,
        { headers: { accept: "application/json" }, signal: AbortSignal.timeout(4_500) },
      );
      if (r.ok) {
        const j = (await r.json()) as { candles?: unknown[] } | unknown[];
        candles = Array.isArray(j) ? j : Array.isArray(j?.candles) ? j.candles : [];
      }
    } catch {
      candles = [];
    }
  } else {
    const net = CHAIN_TO_GECKO[chain];
    if (net) {
      candles = await fetchGeckoCandles(net, address, tf, context.env);
    }
  }

  return new Response(JSON.stringify({ candles }), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": candles.length > 0 ? "public, max-age=15" : "no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    },
  });
}
