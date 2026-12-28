export type NativeAsset = "NEAR" | "SOL" | "ETH" | "BNB";

const ONECLICK_IDS: Record<NativeAsset, string> = {
  NEAR: "nep141:wrap.near",
  SOL: "nep141:sol.omft.near",
  ETH: "nep141:base.omft.near",
  BNB: "nep141:bnb.omdep.near",
};

const ALL_NATIVE_ASSETS: readonly NativeAsset[] = ["NEAR", "SOL", "ETH", "BNB"];
const cache = new Map<NativeAsset, { price: number; at: number }>();

/** Exposed strictly for tests to clear native price oracle cache. */
export function resetNativePriceCacheForTests(): void {
  cache.clear();
}

/** Synchronous read of cached native USD price when fresh (< maxAgeMs, default 60s). */
export function getCachedNativeUsdPrice(asset: NativeAsset, maxAgeMs = 60_000): number | null {
  const cached = cache.get(asset);
  if (cached && Date.now() - cached.at < maxAgeMs) return cached.price;
  return null;
}

/** Pre-warms all 4 native asset prices in parallel (eliminates cold quote spikes). */
export async function warmNativeUsdPrices(jupApiKey?: string): Promise<void> {
  await Promise.allSettled(ALL_NATIVE_ASSETS.map((asset) => getLiveNativeUsdPrice(asset, jupApiKey)));
}

/**
 * Fetches live native asset USD price from primary oracle with 1Click `/v0/tokens` fallback.
 * Refuses to invent stale hardcoded prices if all live sources are unreachable beyond a 5 min cache window.
 */
export async function getLiveNativeUsdPrice(asset: NativeAsset, jupApiKey?: string): Promise<number> {
  const cached = cache.get(asset);
  if (cached && Date.now() - cached.at < 30_000) return cached.price;

  let price: number | null = null;

  if (asset === "SOL") {
    try {
      const r = await fetch("https://api.jup.ag/price/v3?ids=So11111111111111111111111111111111111111112", {
        headers: jupApiKey ? { "x-api-key": jupApiKey } : {},
        signal: AbortSignal.timeout(4_000),
      });
      if (r.ok) {
        const j = (await r.json()) as Record<string, { usdPrice?: number }>;
        const px = j.So11111111111111111111111111111111111111112?.usdPrice;
        if (px && Number.isFinite(px) && px > 0) price = px;
      }
    } catch {}
  } else if (asset === "BNB") {
    try {
      const r = await fetch("https://api.binance.com/api/v3/ticker/price?symbol=BNBUSDT", {
        signal: AbortSignal.timeout(4_000),
      });
      if (r.ok) {
        const j = (await r.json()) as { price?: string };
        const px = Number(j.price);
        if (px && Number.isFinite(px) && px > 0) price = px;
      }
    } catch {}
    if (price === null) {
      try {
        const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=binancecoin&vs_currencies=usd", {
          signal: AbortSignal.timeout(4_000),
        });
        if (r.ok) {
          const j = (await r.json()) as { binancecoin?: { usd?: number } };
          const px = j.binancecoin?.usd;
          if (px && Number.isFinite(px) && px > 0) price = px;
        }
      } catch {}
    }
  } else {
    try {
      const r = await fetch("https://api.unrealized.trade/healthz", { signal: AbortSignal.timeout(4_000) });
      if (r.ok) {
        const j = (await r.json()) as { status?: { nearUsd?: number; tickers?: Array<{ symbol: string; usd: number }> } };
        const px = asset === "NEAR" ? j.status?.nearUsd : j.status?.tickers?.find((t) => t.symbol === "ETH")?.usd;
        if (px && Number.isFinite(px) && px > 0) price = px;
      }
    } catch {}
  }

  if (price === null) {
    try {
      const r = await fetch("https://1click.chaindefuser.com/v0/tokens", { signal: AbortSignal.timeout(5_000) });
      if (r.ok) {
        const toks = (await r.json()) as Array<{ assetId: string; price?: number }>;
        const match = toks.find((t) => t.assetId === ONECLICK_IDS[asset] || (asset === "ETH" && t.assetId === "nep141:eth.omft.near"));
        if (match?.price && Number.isFinite(match.price) && match.price > 0) price = match.price;
      }
    } catch {}
  }

  if (price !== null) {
    cache.set(asset, { price, at: Date.now() });
    return price;
  }
  if (cached && Date.now() - cached.at < 300_000) {
    return cached.price;
  }
  throw new Error(`Live USD price oracle unavailable for ${asset} — refusing stale price`);
}
