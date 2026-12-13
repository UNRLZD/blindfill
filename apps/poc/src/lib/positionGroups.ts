import type { ChainId } from "@unrlzd/blindfill";
import type { CatalogToken, PositionRecord } from "../api.js";

export interface AggregatedTokenPosition {
  readonly key: string;
  readonly chain: ChainId;
  readonly tokenAddress: string;
  readonly tokenSymbol: string;
  readonly decimals: number;
  readonly wallets: readonly PositionRecord[];
  readonly totalRaw: bigint;
  readonly totalTokenQty: number;
  readonly totalSpentUsd: number;
  readonly totalValueUsd: number;
  readonly avgEntryUsd: number;
  readonly markPriceUsd: number | null;
  readonly hasLivePrice: boolean;
  readonly pnlUsd: number;
  readonly pnlPct: number;
  readonly earliestOpenedAtMs?: number;
}

export interface AggregatedClosedPosition {
  readonly key: string;
  readonly chain: ChainId;
  readonly tokenAddress: string;
  readonly tokenSymbol: string;
  readonly decimals: number;
  readonly wallets: readonly PositionRecord[];
  readonly totalCostUsd: number;
  readonly totalCreditedUsd: number;
  readonly avgEntryUsd: number;
  readonly avgExitUsd: number;
  readonly pnlUsd: number;
  readonly pnlPct: number;
  readonly lastSellMs: number;
  readonly earliestOpenedAtMs?: number;
}

export interface MultiWalletSellLeg {
  readonly position: PositionRecord;
  readonly sellRaw: bigint;
  readonly walletPct: number;
  readonly fullExit: boolean;
}

export function tokenGroupKey(chain: ChainId, tokenAddress: string): string {
  return `${chain}:${tokenAddress.toLowerCase()}`;
}

export function parseRawBigInt(raw: string | undefined): bigint {
  if (!raw) return 0n;
  try {
    const val = BigInt(raw);
    return val > 0n ? val : 0n;
  } catch {
    return 0n;
  }
}

export function groupOpenPositionsByToken(
  positions: readonly PositionRecord[],
  catalog: readonly CatalogToken[],
  extraPrices?: Readonly<Record<string, number>>,
): AggregatedTokenPosition[] {
  const buckets = new Map<string, PositionRecord[]>();
  const order: string[] = [];

  for (const pos of positions) {
    if (pos.sold) continue;
    const key = tokenGroupKey(pos.chain, pos.tokenAddress);
    const list = buckets.get(key);
    if (list) {
      list.push(pos);
    } else {
      buckets.set(key, [pos]);
      order.push(key);
    }
  }

  const out: AggregatedTokenPosition[] = [];
  for (const key of order) {
    const rawWallets = buckets.get(key)!;
    const wallets = [...rawWallets].sort(
      (a, b) => a.walletIndex - b.walletIndex || (a.openedAtMs ?? 0) - (b.openedAtMs ?? 0),
    );
    const first = wallets[0]!;

    let totalRaw = 0n;
    let totalTokenQty = 0;
    let totalSpentUsd = 0;
    let earliestOpenedAtMs: number | undefined;

    for (const w of wallets) {
      const wRaw = parseRawBigInt(w.amountRaw);
      totalRaw += wRaw;
      totalTokenQty += Number(wRaw) / 10 ** w.decimals;
      totalSpentUsd += Number.isFinite(w.usdSpent) ? w.usdSpent : 0;
      if (w.openedAtMs !== undefined) {
        earliestOpenedAtMs =
          earliestOpenedAtMs === undefined ? w.openedAtMs : Math.min(earliestOpenedAtMs, w.openedAtMs);
      }
    }

    const avgEntryUsd = totalTokenQty > 0 && totalSpentUsd > 0 ? totalSpentUsd / totalTokenQty : 0;
    const live = catalog.find(
      (c) => c.chain === first.chain && c.address.toLowerCase() === first.tokenAddress.toLowerCase(),
    );
    const catalogPrice =
      live && Number.isFinite(live.priceUsd) && live.priceUsd > 0 ? live.priceUsd : null;
    const rawExtra = extraPrices?.[key];
    const extraPrice =
      rawExtra !== undefined && Number.isFinite(rawExtra) && rawExtra > 0 ? rawExtra : null;
    const markPriceUsd = catalogPrice ?? extraPrice;
    const hasLivePrice = markPriceUsd !== null;
    const totalValueUsd =
      markPriceUsd !== null && totalTokenQty > 0 ? totalTokenQty * markPriceUsd : totalSpentUsd;
    const pnlUsd = hasLivePrice ? totalValueUsd - totalSpentUsd : 0;
    const pnlPct = hasLivePrice && totalSpentUsd > 0 ? (pnlUsd / totalSpentUsd) * 100 : 0;

    out.push({
      key,
      chain: first.chain,
      tokenAddress: first.tokenAddress,
      tokenSymbol: first.tokenSymbol,
      decimals: first.decimals,
      wallets,
      totalRaw,
      totalTokenQty,
      totalSpentUsd,
      totalValueUsd,
      avgEntryUsd,
      markPriceUsd,
      hasLivePrice,
      pnlUsd,
      pnlPct,
      earliestOpenedAtMs,
    });
  }

  return out;
}

export function groupClosedPositionsByToken(
  positions: readonly PositionRecord[],
): AggregatedClosedPosition[] {
  const buckets = new Map<string, PositionRecord[]>();
  const order: string[] = [];

  for (const pos of positions) {
    if (!pos.sold) continue;
    const key = tokenGroupKey(pos.chain, pos.tokenAddress);
    const list = buckets.get(key);
    if (list) {
      list.push(pos);
    } else {
      buckets.set(key, [pos]);
      order.push(key);
    }
  }

  const out: AggregatedClosedPosition[] = [];
  for (const key of order) {
    const rawWallets = buckets.get(key)!;
    const wallets = [...rawWallets].sort(
      (a, b) => a.walletIndex - b.walletIndex || (a.openedAtMs ?? 0) - (b.openedAtMs ?? 0),
    );
    const first = wallets[0]!;

    let totalCostUsd = 0;
    let totalCreditedUsd = 0;
    let totalInitialQty = 0;
    let lastSellMs = 0;
    let earliestOpenedAtMs: number | undefined;

    for (const w of wallets) {
      const cost = w.initialUsdSpent ?? w.usdSpent;
      const credited = w.creditedUsd ?? w.realizedUsd ?? 0;
      const initRaw = parseRawBigInt(w.initialAmountRaw ?? w.amountRaw);
      totalCostUsd += Number.isFinite(cost) ? cost : 0;
      totalCreditedUsd += Number.isFinite(credited) ? credited : 0;
      totalInitialQty += Number(initRaw) / 10 ** w.decimals;
      if (w.sellMs !== undefined && w.sellMs > lastSellMs) lastSellMs = w.sellMs;
      if (w.openedAtMs !== undefined) {
        earliestOpenedAtMs =
          earliestOpenedAtMs === undefined ? w.openedAtMs : Math.min(earliestOpenedAtMs, w.openedAtMs);
      }
    }

    const avgEntryUsd = totalInitialQty > 0 && totalCostUsd > 0 ? totalCostUsd / totalInitialQty : 0;
    const avgExitUsd = totalInitialQty > 0 && totalCreditedUsd > 0 ? totalCreditedUsd / totalInitialQty : avgEntryUsd;
    const pnlUsd = totalCreditedUsd - totalCostUsd;
    const pnlPct = totalCostUsd > 0 ? (pnlUsd / totalCostUsd) * 100 : 0;

    out.push({
      key,
      chain: first.chain,
      tokenAddress: first.tokenAddress,
      tokenSymbol: first.tokenSymbol,
      decimals: first.decimals,
      wallets,
      totalCostUsd,
      totalCreditedUsd,
      avgEntryUsd,
      avgExitUsd,
      pnlUsd,
      pnlPct,
      lastSellMs,
      earliestOpenedAtMs,
    });
  }

  return out;
}

export function planMultiWalletSell(
  wallets: readonly PositionRecord[],
  pct: number,
): MultiWalletSellLeg[] {
  if (!Number.isFinite(pct) || pct <= 0) return [];
  const eligible = wallets
    .filter((w) => !w.sold)
    .map((w) => ({ position: w, raw: parseRawBigInt(w.amountRaw) }))
    .filter((item) => item.raw > 0n);

  if (eligible.length === 0) return [];

  const effectivePct = Math.max(1, Math.min(100, Math.round(pct)));

  if (effectivePct >= 100) {
    return [...eligible]
      .sort((a, b) => a.position.walletIndex - b.position.walletIndex)
      .map((item) => ({
        position: item.position,
        sellRaw: item.raw,
        walletPct: 100,
        fullExit: true,
      }));
  }

  let totalRaw = 0n;
  for (const item of eligible) totalRaw += item.raw;

  const targetRaw = (totalRaw * BigInt(effectivePct)) / 100n;
  if (targetRaw <= 0n) return [];

  // Smart greedy-pack: smallest-first (tie-break oldest walletIndex first)
  // Takes whole wallets cleanly (100% exit, closing ATAs & avoiding dust) while remaining >= wRaw,
  // then slices the exact remainder from the next wallet.
  const ordered = [...eligible].sort((a, b) => {
    if (a.raw < b.raw) return -1;
    if (a.raw > b.raw) return 1;
    return a.position.walletIndex - b.position.walletIndex;
  });

  const plan: MultiWalletSellLeg[] = [];
  let remaining = targetRaw;

  for (const item of ordered) {
    if (remaining <= 0n) break;
    if (remaining >= item.raw) {
      plan.push({
        position: item.position,
        sellRaw: item.raw,
        walletPct: 100,
        fullExit: true,
      });
      remaining -= item.raw;
    } else {
      // Avoid tiny dust legs when we already filled >= 95% of targetRaw in earlier whole-wallet exits
      if (
        plan.length > 0 &&
        (remaining * 100n < targetRaw * 5n || remaining * 100n < item.raw * 5n)
      ) {
        break;
      }

      // Avoid stranding a tiny (< 5%) unsellable dust remainder inside this wallet: snap up to full 100% exit
      const leftover = item.raw - remaining;
      if (leftover * 100n < item.raw * 5n) {
        plan.push({
          position: item.position,
          sellRaw: item.raw,
          walletPct: 100,
          fullExit: true,
        });
        remaining = 0n;
        break;
      }

      const bps = Number((remaining * 10_000n) / item.raw);
      const walletPct = Math.max(1, Math.min(99, Math.round(bps / 100)));
      plan.push({
        position: item.position,
        sellRaw: remaining,
        walletPct,
        fullExit: false,
      });
      remaining = 0n;
      break;
    }
  }

  return plan;
}

export function applyExactSellFillToPosition(
  pos: PositionRecord,
  sellRaw: bigint,
  fullExit: boolean,
  fill: {
    readonly txHash: string;
    readonly explorerUrl: string;
    readonly settlementMs: number;
    readonly creditedUsd?: number;
  },
): PositionRecord {
  const rawTotal = parseRawBigInt(pos.amountRaw);
  const clampedSell = sellRaw > rawTotal ? rawTotal : sellRaw > 0n ? sellRaw : 0n;
  const remainingRaw = rawTotal - clampedSell;
  const isFull = fullExit || remainingRaw <= 0n;

  const addedCredited = fill.creditedUsd ?? 0;
  const prevCredited = pos.creditedUsd ?? 0;
  const prevRealized = pos.realizedUsd ?? prevCredited;
  const initialUsdSpent = pos.initialUsdSpent ?? pos.usdSpent;
  const initialAmountRaw = pos.initialAmountRaw ?? pos.amountRaw;

  if (isFull) {
    return {
      ...pos,
      initialUsdSpent,
      initialAmountRaw,
      amountRaw: "0",
      usdSpent: initialUsdSpent,
      sold: true,
      sellTxHash: fill.txHash,
      sellExplorerUrl: fill.explorerUrl,
      sellMs: fill.settlementMs,
      creditedUsd: prevCredited + addedCredited,
      realizedUsd: prevRealized + addedCredited,
    };
  }

  const keptRatio =
    rawTotal > 0n ? Number((remainingRaw * 1_000_000n) / rawTotal) / 1_000_000 : 0;
  const remainingCostUsd = Math.max(0, pos.usdSpent * keptRatio);

  return {
    ...pos,
    initialUsdSpent,
    initialAmountRaw,
    amountRaw: remainingRaw.toString(),
    usdSpent: remainingCostUsd,
    sold: false,
    sellTxHash: fill.txHash,
    sellExplorerUrl: fill.explorerUrl,
    sellMs: fill.settlementMs,
    creditedUsd: prevCredited + addedCredited,
    realizedUsd: prevRealized + addedCredited,
  };
}
