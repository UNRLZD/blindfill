import type { KLineData } from "klinecharts";
import type { CatalogToken, PositionRecord } from "../../api.js";

export interface ChartUserFill {
  readonly id: string;
  readonly side: "buy" | "sell";
  readonly priceUsd: number;
  readonly amountUsd: number;
  readonly tokenQty: number;
  readonly symbol: string;
  readonly timeMs: number;
  /** True when the fill lacks a persisted execution timestamp (legacy restored record) */
  readonly approximateTime?: boolean;
  readonly walletIndex: number;
  readonly walletAddressW: string;
  readonly explorerUrl?: string;
  readonly txHash?: string;
}

export interface CandleFillCluster {
  readonly key: string;
  readonly side: "buy" | "sell";
  readonly index: number;
  readonly fills: readonly ChartUserFill[];
  readonly count: number;
  readonly totalUsd: number;
  readonly totalTokens: number;
  readonly avgPriceUsd: number;
  readonly lastTimeMs: number;
}

export function tfDurationMs(tf: string): number {
  if (tf === "1m") return 60_000;
  if (tf === "5m") return 300_000;
  if (tf === "15m") return 900_000;
  if (tf === "1H") return 3_600_000;
  if (tf === "4H") return 14_400_000;
  return 86_400_000;
}

/**
 * Extracts all buy and sell fills (including partial exits) for the selected token
 * from the session's PositionRecord list.
 */
function lookupSellTime(
  source: ReadonlyMap<string, number> | Readonly<Record<string, number>> | undefined,
  key: string,
): number | undefined {
  if (!source) return undefined;
  if (source instanceof Map) return source.get(key);
  return (source as Readonly<Record<string, number>>)[key];
}

export function extractUserFills(
  positions: readonly PositionRecord[],
  token: CatalogToken | null,
  sellTimeMap?: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
  nowMs = Date.now(),
): ChartUserFill[] {
  if (!token) return [];
  const addrLower = token.address.toLowerCase();
  const out: ChartUserFill[] = [];

  for (const pos of positions) {
    if (pos.chain !== token.chain || pos.tokenAddress.toLowerCase() !== addrLower) continue;

    const unit = 10 ** pos.decimals;
    const initialQty = Number(pos.initialAmountRaw ?? pos.amountRaw) / unit;
    const currentQty = pos.sold ? 0 : Number(pos.amountRaw) / unit;
    const initialUsd = pos.initialUsdSpent ?? pos.usdSpent;
    const buyPrice =
      initialQty > 0 && initialUsd > 0
        ? initialUsd / initialQty
        : token.priceUsd > 0
          ? token.priceUsd
          : 0;

    const hasRealBuyTime =
      typeof pos.openedAtMs === "number" && Number.isFinite(pos.openedAtMs) && pos.openedAtMs > 0;
    const buyTimeMs = hasRealBuyTime
      ? pos.openedAtMs!
      : nowMs - Math.max(60_000, pos.buyMs || 0);

    if (buyPrice > 0 && initialUsd > 0) {
      out.push({
        id: `${pos.id}:buy`,
        side: "buy",
        priceUsd: buyPrice,
        amountUsd: initialUsd,
        tokenQty: initialQty > 0 ? initialQty : initialUsd / buyPrice,
        symbol: pos.tokenSymbol || token.symbol,
        timeMs: buyTimeMs,
        approximateTime: !hasRealBuyTime,
        walletIndex: pos.walletIndex,
        walletAddressW: pos.walletAddressW,
        explorerUrl: pos.buyExplorerUrl,
        txHash: pos.buyTxHash,
      });
    }

    const soldQty = Math.max(0, initialQty - currentQty);
    const hasSell = pos.sold || Boolean(pos.sellTxHash) || (pos.realizedUsd ?? 0) > 0;
    if (hasSell && (soldQty > 0 || (pos.creditedUsd ?? pos.realizedUsd ?? 0) > 0)) {
      const sellUsd = pos.creditedUsd ?? pos.realizedUsd ?? (soldQty * (token.priceUsd || buyPrice));
      const sellPrice =
        soldQty > 0 && sellUsd > 0
          ? sellUsd / soldQty
          : token.priceUsd > 0
            ? token.priceUsd
            : buyPrice;
      const recordedSellTs = lookupSellTime(sellTimeMap, pos.sellTxHash ?? pos.id);
      const fallbackSellTs = Math.min(nowMs, buyTimeMs + Math.max(180_000, (pos.sellMs ?? 2000) * 60));
      const sellTimeMs = recordedSellTs ?? fallbackSellTs;

      if (sellPrice > 0 && sellUsd > 0) {
        out.push({
          id: `${pos.id}:sell:${pos.sellTxHash ?? "exit"}`,
          side: "sell",
          priceUsd: sellPrice,
          amountUsd: sellUsd,
          tokenQty: soldQty > 0 ? soldQty : sellUsd / sellPrice,
          symbol: pos.tokenSymbol || token.symbol,
          timeMs: sellTimeMs,
          approximateTime: recordedSellTs === undefined,
          walletIndex: pos.walletIndex,
          walletAddressW: pos.walletAddressW,
          explorerUrl: pos.sellExplorerUrl,
          txHash: pos.sellTxHash,
        });
      }
    }
  }

  return out.sort((a, b) => a.timeMs - b.timeMs || (a.id < b.id ? -1 : 1));
}

/**
 * Binary-search the candle index holding `timeMs` in ascending candle timestamps `ts0`.
 * Returns -1 if the fill is earlier than the first candle's bucket window.
 */
export function candleIndexFor(ts0: readonly number[], tfMs: number, timeMs: number): number {
  const n = ts0.length;
  if (n === 0) return -1;
  const first = ts0[0]!;
  if (timeMs < first - tfMs) return -1;
  if (timeMs < first) return 0;

  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ts0[mid]! <= timeMs) lo = mid + 1;
    else hi = mid;
  }
  return Math.min(n - 1, Math.max(0, lo - 1));
}

/**
 * Groups user fills onto their execution candles (one cluster per candle per side).
 */
export function groupFillsByCandle(
  fills: readonly ChartUserFill[],
  bars: readonly KLineData[],
  tfMs: number,
): CandleFillCluster[] {
  if (fills.length === 0 || bars.length === 0) return [];
  const ts0 = bars.map((b) => b.timestamp);
  const byKey = new Map<string, ChartUserFill[]>();

  for (const f of fills) {
    const idx = candleIndexFor(ts0, tfMs, f.timeMs);
    if (idx < 0) continue;
    const key = `${idx}:${f.side}`;
    const list = byKey.get(key);
    if (list) list.push(f);
    else byKey.set(key, [f]);
  }

  const clusters: CandleFillCluster[] = [];
  for (const [key, list] of byKey) {
    const [idxStr, side] = key.split(":") as [string, "buy" | "sell"];
    const index = Number(idxStr);
    let totalUsd = 0;
    let totalTokens = 0;
    let pxWeighted = 0;
    let lastTimeMs = 0;
    for (const f of list) {
      totalUsd += f.amountUsd;
      totalTokens += f.tokenQty;
      pxWeighted += f.priceUsd * f.amountUsd;
      if (f.timeMs > lastTimeMs) lastTimeMs = f.timeMs;
    }
    const avgPriceUsd = totalUsd > 0 ? pxWeighted / totalUsd : list[0]!.priceUsd;
    clusters.push({
      key,
      side,
      index,
      fills: [...list].sort((a, b) => b.timeMs - a.timeMs),
      count: list.length,
      totalUsd,
      totalTokens,
      avgPriceUsd,
      lastTimeMs,
    });
  }

  return clusters.sort((a, b) => a.index - b.index || (a.side === "buy" ? -1 : 1));
}
