type NativeAsset = "NEAR" | "SOL" | "ETH";

const ONECLICK_IDS: Record<NativeAsset, string> = {
  NEAR: "nep141:wrap.near",
  SOL: "nep141:sol.omft.near",
  ETH: "nep141:base.omft.near",
};

const cache = new Map<NativeAsset, { price: number; at: number }>();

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
