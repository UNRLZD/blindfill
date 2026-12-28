import { fetchGeckoTrades, type GeckoEnv } from "./_gecko";
import { fetchUpstreamJson, jsonResponse, readEdgeCache, writeEdgeCache } from "./_upstream";

const CHAIN_TO_GECKO: Readonly<Record<string, string>> = {
  solana: "solana",
  base: "base",
  robinhood: "robinhood",
  bnb: "bsc",
};

const CHAIN_TO_DS: Readonly<Record<string, string>> = {
  solana: "solana",
  base: "base",
  robinhood: "robinhood",
  bnb: "bsc",
  near: "near",
};

function tokenExplorerUrl(chain: string, address: string): string | null {
  switch (chain) {
    case "solana": return `https://solscan.io/token/${address}`;
    case "base": return `https://basescan.org/token/${address}`;
    case "bnb": return `https://bscscan.com/token/${address}`;
    case "near": return `https://nearblocks.io/token/${address}`;
    case "robinhood": return `https://explorer.testnet.chain.robinhood.com/token/${address}`;
    default: return null;
  }
}

export async function onRequest(context: { readonly request: Request; readonly env?: GeckoEnv }): Promise<Response> {
  if (context.request.method.toUpperCase() !== "GET") {
    return jsonResponse({ error: "Method not allowed" }, "no-store", 405);
  }
  const url = new URL(context.request.url);
  const chain = (url.searchParams.get("chain") ?? "").toLowerCase();
  const address = (url.searchParams.get("address") ?? "").trim();
  const dsChain = CHAIN_TO_DS[chain];
  if (!dsChain || !address || address.length > 128) {
    return jsonResponse({ insights: null }, "no-store", 400);
  }

  const cacheKeyUrl = `https://confidential.unrealized.trade/api/insights?v=1&chain=${encodeURIComponent(chain)}&address=${encodeURIComponent(chain === "solana" ? address : address.toLowerCase())}`;
  const cached = await readEdgeCache(cacheKeyUrl);
  if (cached) return cached;

  const tradesPromise =
    chain === "near"
      ? fetchUpstreamJson<{ trades?: unknown[] } | unknown[]>(
          `https://api.unrealized.trade/api/token/${encodeURIComponent(address)}/trades?limit=40`,
          { timeoutMs: 4_500, ttlMs: 20_000, staleTtlMs: 5 * 60_000 },
        ).then(({ data }) => (Array.isArray(data) ? data : data?.trades ?? []))
      : CHAIN_TO_GECKO[chain]
        ? fetchGeckoTrades(CHAIN_TO_GECKO[chain]!, address, context.env, 40)
        : Promise.resolve([]);

  const dsPromise = fetchUpstreamJson<unknown>(
    `https://api.dexscreener.com/tokens/v1/${dsChain}/${encodeURIComponent(address)}`,
    { timeoutMs: 4_000, ttlMs: 20_000, staleTtlMs: 5 * 60_000 },
  ).then(({ data }) => data);

  const [dsRaw, recentTrades] = await Promise.all([dsPromise, tradesPromise]);

  const pairsList = Array.isArray(dsRaw)
    ? dsRaw
    : dsRaw && typeof dsRaw === "object" && Array.isArray((dsRaw as { pairs?: unknown[] }).pairs)
      ? (dsRaw as { pairs: unknown[] }).pairs
      : [];
  const pairs = (pairsList as Array<Record<string, unknown>>).filter((p) => p?.chainId === dsChain);
  pairs.sort(
    (a, b) =>
      Number((b.liquidity as { usd?: number } | undefined)?.usd ?? 0) -
      Number((a.liquidity as { usd?: number } | undefined)?.usd ?? 0),
  );
  const top = pairs[0];

  if (!top && recentTrades.length === 0) {
    return jsonResponse({ insights: null }, "public, max-age=15");
  }

  const tx24 = (top?.txns as { h24?: { buys?: number; sells?: number } } | undefined)?.h24;
  const buys = Number(tx24?.buys ?? 0);
  const sells = Number(tx24?.sells ?? 0);
  const vol24 = Number((top?.volume as { h24?: number } | undefined)?.h24 ?? 0);
  const totalTx = buys + sells;
  const buyVolUsd = totalTx > 0 ? (vol24 * buys) / totalTx : vol24 / 2;
  const sellVolUsd = Math.max(0, vol24 - buyVolUsd);
  const pc = top?.priceChange as { m5?: number; h1?: number; h24?: number } | undefined;
  const info = top?.info as { websites?: Array<{ url?: string }>; socials?: Array<{ type?: string; url?: string }> } | undefined;

  const res = jsonResponse(
    {
      insights: {
        changes: {
          m5: typeof pc?.m5 === "number" ? pc.m5 : null,
          h1: typeof pc?.h1 === "number" ? pc.h1 : null,
          h4: null,
          h24: typeof pc?.h24 === "number" ? pc.h24 : null,
        },
        activity24h: { buys, sells, buyVolUsd, sellVolUsd, buyers: 0, sellers: 0 },
        security: { passedCount: 0, watchCount: 0, checks: [] },
        socials: {
          website: info?.websites?.[0]?.url ?? null,
          twitter: info?.socials?.find((s) => s.type === "twitter")?.url ?? null,
          telegram: info?.socials?.find((s) => s.type === "telegram")?.url ?? null,
          explorerUrl: tokenExplorerUrl(chain, address),
        },
        recentTrades,
        holders: null,
        createdAtMs: typeof top?.pairCreatedAt === "number" ? top.pairCreatedAt : null,
      },
    },
    "public, max-age=20, s-maxage=45, stale-while-revalidate=90",
  );
  await writeEdgeCache(cacheKeyUrl, res);
  return res;
}
