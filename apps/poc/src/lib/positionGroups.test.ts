import { describe, expect, it } from "vitest";
import type { CatalogToken, PositionRecord } from "../api.js";
import {
  applyExactSellFillToPosition,
  groupClosedPositionsByToken,
  groupOpenPositionsByToken,
  planMultiWalletSell,
  tokenGroupKey,
} from "./positionGroups.js";

const NVDA_ADDR = "0xA1b2C3d4E5f6000000000000000000000000Nvda";
const JUP_ADDR = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";

const CATALOG: CatalogToken[] = [
  {
    chain: "base",
    address: NVDA_ADDR,
    symbol: "NVDAc",
    name: "NVIDIA Confidential",
    decimals: 18,
    priceUsd: 2.0,
    liquidityUsd: 1_200_000,
    vol24hUsd: 800_000,
    mcapUsd: 24_000_000,
    venue: "Aerodrome",
  },
  {
    chain: "solana",
    address: JUP_ADDR,
    symbol: "JUP",
    name: "Jupiter",
    decimals: 6,
    priceUsd: 0.5,
    liquidityUsd: 3_000_000,
    vol24hUsd: 2_500_000,
    mcapUsd: 650_000_000,
    venue: "Jupiter",
  },
];

function makePos(overrides: Partial<PositionRecord> & Pick<PositionRecord, "id" | "walletIndex">): PositionRecord {
  const { id, walletIndex, ...rest } = overrides;
  return {
    id,
    chain: "base",
    tokenAddress: NVDA_ADDR,
    tokenSymbol: "NVDAc",
    decimals: 18,
    walletIndex,
    walletAddressW: `0x000000000000000000000000000000000000000${walletIndex + 1}`,
    walletPublicKeyW: `pub-${walletIndex}`,
    amountRaw: "500000000000000000", // 0.5 NVDAc @ $2.00 = $1.00
    initialAmountRaw: "500000000000000000",
    usdSpent: 1.0,
    initialUsdSpent: 1.0,
    buyTxHash: `0xbuy${walletIndex}`,
    buyExplorerUrl: `https://basescan.org/tx/0xbuy${walletIndex}`,
    solverChainAddress: "0xsolver",
    buyMs: 1800,
    openedAtMs: 1_750_000_000_000 + walletIndex * 10_000,
    sold: false,
    realizedUsd: 0,
    ...rest,
  };
}

describe("positionGroups — multi-buy aggregation & multi-wallet sell planner", () => {
  it("groups 2 separate $1 buys on the same token (case-insensitive address) into one unified position", () => {
    const w1 = makePos({ id: "pos-1", walletIndex: 0, tokenAddress: NVDA_ADDR.toLowerCase() });
    const w2 = makePos({ id: "pos-2", walletIndex: 1, tokenAddress: NVDA_ADDR.toUpperCase() });
    const jup = makePos({
      id: "pos-jup",
      walletIndex: 2,
      chain: "solana",
      tokenAddress: JUP_ADDR,
      tokenSymbol: "JUP",
      decimals: 6,
      amountRaw: "2000000",
      initialAmountRaw: "2000000",
      usdSpent: 0.8,
      initialUsdSpent: 0.8,
    });
    const closed = makePos({
      id: "pos-closed",
      walletIndex: 3,
      amountRaw: "0",
      sold: true,
      creditedUsd: 1.15,
      realizedUsd: 1.15,
      sellMs: 1500,
    });

    // Positions arrive newest-first from App state ([pos, ...prev])
    const groups = groupOpenPositionsByToken([closed, w2, jup, w1], CATALOG);
    expect(groups).toHaveLength(2);

    const nvda = groups[0]!;
    expect(nvda.key).toBe(tokenGroupKey("base", NVDA_ADDR));
    expect(nvda.tokenSymbol).toBe("NVDAc");
    expect(nvda.wallets.map((w) => w.id)).toEqual(["pos-1", "pos-2"]);
    expect(nvda.totalRaw).toBe(1_000_000_000_000_000_000n);
    expect(nvda.totalTokenQty).toBeCloseTo(1.0, 8);
    expect(nvda.totalSpentUsd).toBeCloseTo(2.0, 6);
    expect(nvda.totalValueUsd).toBeCloseTo(2.0, 6);
    expect(nvda.avgEntryUsd).toBeCloseTo(2.0, 6);
    expect(nvda.markPriceUsd).toBeCloseTo(2.0, 6);
    expect(nvda.hasLivePrice).toBe(true);
    expect(nvda.pnlUsd).toBeCloseTo(0, 6);
    expect(nvda.pnlPct).toBeCloseTo(0, 6);

    const jupGroup = groups[1]!;
    expect(jupGroup.tokenSymbol).toBe("JUP");
    expect(jupGroup.hasLivePrice).toBe(true);
    expect(jupGroup.markPriceUsd).toBeCloseTo(0.5, 6);
    expect(jupGroup.totalTokenQty).toBeCloseTo(2.0, 6);
    expect(jupGroup.totalSpentUsd).toBeCloseTo(0.8, 6);
    expect(jupGroup.totalValueUsd).toBeCloseTo(1.0, 6);
    expect(jupGroup.pnlUsd).toBeCloseTo(0.2, 6);
    expect(jupGroup.pnlPct).toBeCloseTo(25, 4);

    const closedGroups = groupClosedPositionsByToken([closed, w2, jup, w1]);
    expect(closedGroups).toHaveLength(1);
    expect(closedGroups[0]!.totalCostUsd).toBeCloseTo(1.0, 6);
    expect(closedGroups[0]!.totalCreditedUsd).toBeCloseTo(1.15, 6);
    expect(closedGroups[0]!.pnlUsd).toBeCloseTo(0.15, 6);
  });

  it("computes weighted average entry across two buys at different prices", () => {
    // Buy 1: $1.00 for 1.0 NVDAc ($1.00 entry). Buy 2: $1.00 for 0.5 NVDAc ($2.00 entry).
    // Combined: 1.5 NVDAc for $2.00 -> weighted avg entry = $1.3333..., live value @ $2.00 = $3.00 (+50%)
    const w1 = makePos({ id: "p1", walletIndex: 0, amountRaw: "1000000000000000000", usdSpent: 1.0 });
    const w2 = makePos({ id: "p2", walletIndex: 1, amountRaw: "500000000000000000", usdSpent: 1.0 });

    const [group] = groupOpenPositionsByToken([w2, w1], CATALOG);
    expect(group!.totalTokenQty).toBeCloseTo(1.5, 6);
    expect(group!.totalSpentUsd).toBeCloseTo(2.0, 6);
    expect(group!.avgEntryUsd).toBeCloseTo(2.0 / 1.5, 6);
    expect(group!.totalValueUsd).toBeCloseTo(3.0, 6);
    expect(group!.pnlUsd).toBeCloseTo(1.0, 6);
    expect(group!.pnlPct).toBeCloseTo(50, 4);
  });

  it("plans exact 2-buy ($1 + $1) sells at 25%, 50%, 75%, and 100% with zero unnecessary splits", () => {
    const w1 = makePos({ id: "w1", walletIndex: 0, amountRaw: "500000000000000000" });
    const w2 = makePos({ id: "w2", walletIndex: 1, amountRaw: "500000000000000000" });
    const totalRaw = 1_000_000_000_000_000_000n;

    // 25%: 1 leg taking 50% of W#1 (exact 25% of combined, only 1 tx!)
    const plan25 = planMultiWalletSell([w2, w1], 25);
    expect(plan25).toHaveLength(1);
    expect(plan25[0]!.position.id).toBe("w1");
    expect(plan25[0]!.sellRaw).toBe(250_000_000_000_000_000n);
    expect(plan25[0]!.walletPct).toBe(50);
    expect(plan25[0]!.fullExit).toBe(false);

    // 50%: 1 leg cleanly closing W#1 at 100% (exact 50% of combined, 1 tx, zero dust!)
    const plan50 = planMultiWalletSell([w2, w1], 50);
    expect(plan50).toHaveLength(1);
    expect(plan50[0]!.position.id).toBe("w1");
    expect(plan50[0]!.sellRaw).toBe(500_000_000_000_000_000n);
    expect(plan50[0]!.walletPct).toBe(100);
    expect(plan50[0]!.fullExit).toBe(true);

    // 75%: W#1 full 100% exit + W#2 50% slice = exact 75%
    const plan75 = planMultiWalletSell([w2, w1], 75);
    expect(plan75).toHaveLength(2);
    expect(plan75[0]!.position.id).toBe("w1");
    expect(plan75[0]!.fullExit).toBe(true);
    expect(plan75[0]!.walletPct).toBe(100);
    expect(plan75[1]!.position.id).toBe("w2");
    expect(plan75[1]!.fullExit).toBe(false);
    expect(plan75[1]!.walletPct).toBe(50);
    expect(plan75.reduce((s, l) => s + l.sellRaw, 0n)).toBe(750_000_000_000_000_000n);

    // 100%: full 100% exit for EVERY wallet
    const plan100 = planMultiWalletSell([w2, w1], 100);
    expect(plan100).toHaveLength(2);
    expect(plan100.map((l) => l.position.id)).toEqual(["w1", "w2"]);
    expect(plan100.every((l) => l.fullExit && l.walletPct === 100)).toBe(true);
    expect(plan100.reduce((s, l) => s + l.sellRaw, 0n)).toBe(totalRaw);
  });

  it("plans 3-wallet Stealth Split ($0.40 + $0.70 + $0.90) with smallest-first greedy packing at 25/50/75/100%", () => {
    const wA = makePos({ id: "wA", walletIndex: 0, amountRaw: "900000000000000000", usdSpent: 0.9 });
    const wB = makePos({ id: "wB", walletIndex: 1, amountRaw: "400000000000000000", usdSpent: 0.4 });
    const wC = makePos({ id: "wC", walletIndex: 2, amountRaw: "700000000000000000", usdSpent: 0.7 });
    const wallets = [wA, wB, wC];
    const totalRaw = 2_000_000_000_000_000_000n;

    // 25% = 0.50e18 -> full exit wB (0.40e18) + partial wC (0.10e18, ~14%)
    const p25 = planMultiWalletSell(wallets, 25);
    expect(p25).toHaveLength(2);
    expect(p25[0]!.position.id).toBe("wB");
    expect(p25[0]!.fullExit).toBe(true);
    expect(p25[1]!.position.id).toBe("wC");
    expect(p25[1]!.fullExit).toBe(false);
    expect(p25[1]!.walletPct).toBe(14);
    expect(p25.reduce((s, l) => s + l.sellRaw, 0n)).toBe((totalRaw * 25n) / 100n);

    // 50% = 1.00e18 -> full exit wB (0.40e18) + partial wC (0.60e18, ~86%)
    const p50 = planMultiWalletSell(wallets, 50);
    expect(p50).toHaveLength(2);
    expect(p50[0]!.position.id).toBe("wB");
    expect(p50[0]!.fullExit).toBe(true);
    expect(p50[1]!.position.id).toBe("wC");
    expect(p50[1]!.walletPct).toBe(86);
    expect(p50.reduce((s, l) => s + l.sellRaw, 0n)).toBe((totalRaw * 50n) / 100n);

    // 75% = 1.50e18 -> full exit wB (0.40e18) + full exit wC (0.70e18) + partial wA (0.40e18, ~44%)
    const p75 = planMultiWalletSell(wallets, 75);
    expect(p75).toHaveLength(3);
    expect(p75[0]!.position.id).toBe("wB");
    expect(p75[0]!.fullExit).toBe(true);
    expect(p75[1]!.position.id).toBe("wC");
    expect(p75[1]!.fullExit).toBe(true);
    expect(p75[2]!.position.id).toBe("wA");
    expect(p75[2]!.fullExit).toBe(false);
    expect(p75[2]!.walletPct).toBe(44);
    expect(p75.reduce((s, l) => s + l.sellRaw, 0n)).toBe((totalRaw * 75n) / 100n);

    // 100% -> all 3 full exits in walletIndex order
    const p100 = planMultiWalletSell(wallets, 100);
    expect(p100).toHaveLength(3);
    expect(p100.map((l) => l.position.id)).toEqual(["wA", "wB", "wC"]);
    expect(p100.every((l) => l.fullExit && l.walletPct === 100)).toBe(true);
    expect(p100.reduce((s, l) => s + l.sellRaw, 0n)).toBe(totalRaw);
  });

  it("handles single-wallet sells cleanly and applies exact BigInt fill accounting", () => {
    const solo = makePos({ id: "solo", walletIndex: 0, amountRaw: "10000000", decimals: 6, usdSpent: 2.0 });

    const p25 = planMultiWalletSell([solo], 25);
    expect(p25).toHaveLength(1);
    expect(p25[0]!.sellRaw).toBe(2_500_000n);
    expect(p25[0]!.walletPct).toBe(25);
    expect(p25[0]!.fullExit).toBe(false);

    const afterPartial = applyExactSellFillToPosition(solo, p25[0]!.sellRaw, p25[0]!.fullExit, {
      txHash: "0xsell1",
      explorerUrl: "https://basescan.org/tx/0xsell1",
      settlementMs: 1200,
      creditedUsd: 0.55,
    });
    expect(afterPartial.sold).toBe(false);
    expect(afterPartial.amountRaw).toBe("7500000");
    expect(afterPartial.usdSpent).toBeCloseTo(1.5, 5);
    expect(afterPartial.creditedUsd).toBeCloseTo(0.55, 5);

    const p100 = planMultiWalletSell([afterPartial], 100);
    expect(p100).toHaveLength(1);
    expect(p100[0]!.sellRaw).toBe(7_500_000n);
    expect(p100[0]!.fullExit).toBe(true);

    const afterFull = applyExactSellFillToPosition(afterPartial, p100[0]!.sellRaw, p100[0]!.fullExit, {
      txHash: "0xsell2",
      explorerUrl: "https://basescan.org/tx/0xsell2",
      settlementMs: 1100,
      creditedUsd: 1.65,
    });
    expect(afterFull.sold).toBe(true);
    expect(afterFull.amountRaw).toBe("0");
    expect(afterFull.creditedUsd).toBeCloseTo(2.2, 5);

    expect(planMultiWalletSell([afterFull], 100)).toEqual([]);
    expect(planMultiWalletSell([], 50)).toEqual([]);
  });

  it("drops tiny <5% dust legs and snaps <5% stranded wallet remainders up to clean full exits", () => {
    // Buy $1 (raw 99) + $1 (raw 101) at 50% (target = 100): must produce 1 clean leg of 99n, ZERO dust leg of 1n
    const w99 = makePos({ id: "w99", walletIndex: 0, amountRaw: "99", decimals: 6 });
    const w101 = makePos({ id: "w101", walletIndex: 1, amountRaw: "101", decimals: 6 });
    const plan50 = planMultiWalletSell([w99, w101], 50);
    expect(plan50).toHaveLength(1);
    expect(plan50[0]!.position.id).toBe("w99");
    expect(plan50[0]!.sellRaw).toBe(99n);
    expect(plan50[0]!.walletPct).toBe(100);
    expect(plan50[0]!.fullExit).toBe(true);

    // Single wallet [100n] at 96% leaves 4n (<5% leftover) -> snaps up to full 100% exit with zero stranded dust
    const w100 = makePos({ id: "w100", walletIndex: 0, amountRaw: "100", decimals: 6 });
    const plan96 = planMultiWalletSell([w100], 96);
    expect(plan96).toHaveLength(1);
    expect(plan96[0]!.sellRaw).toBe(100n);
    expect(plan96[0]!.walletPct).toBe(100);
    expect(plan96[0]!.fullExit).toBe(true);

    // Multi-wallet where final partial slice leaves <5% remainder in wallet 2 -> snaps wallet 2 up to full exit
    const wSmall = makePos({ id: "wSmall", walletIndex: 0, amountRaw: "100", decimals: 6 });
    const wBig = makePos({ id: "wBig", walletIndex: 1, amountRaw: "100", decimals: 6 });
    // 98% of 200n = 196n -> wSmall (100n) + 96n from wBig (leaves 4n < 5% of 100n) -> snaps wBig to full 100n exit
    const plan98 = planMultiWalletSell([wSmall, wBig], 98);
    expect(plan98).toHaveLength(2);
    expect(plan98[0]!.sellRaw).toBe(100n);
    expect(plan98[0]!.fullExit).toBe(true);
    expect(plan98[1]!.sellRaw).toBe(100n);
    expect(plan98[1]!.walletPct).toBe(100);
    expect(plan98[1]!.fullExit).toBe(true);
  });

  it("valuates off-catalog holdings using extraPrices and sets hasLivePrice: true", () => {
    const qcatAddr = "QcatMint11111111111111111111111111111111111";
    const qcatPos = makePos({
      id: "pos-qcat",
      walletIndex: 0,
      chain: "solana",
      tokenAddress: qcatAddr,
      tokenSymbol: "Qcat",
      decimals: 6,
      amountRaw: "100000000", // 100 Qcat bought for $1.00 ($0.01 entry)
      initialAmountRaw: "100000000",
      usdSpent: 1.0,
      initialUsdSpent: 1.0,
    });

    const extraPrices = {
      [tokenGroupKey("solana", qcatAddr)]: 0.0124, // +24%
    };

    const [group] = groupOpenPositionsByToken([qcatPos], CATALOG, extraPrices);
    expect(group).toBeDefined();
    expect(group!.hasLivePrice).toBe(true);
    expect(group!.markPriceUsd).toBeCloseTo(0.0124, 6);
    expect(group!.totalValueUsd).toBeCloseTo(1.24, 6);
    expect(group!.pnlUsd).toBeCloseTo(0.24, 6);
    expect(group!.pnlPct).toBeCloseTo(24, 4);

    // Also works when a catalog entry exists with priceUsd <= 0 (stale/unpriced)
    const zeroPriceCatalog: CatalogToken[] = [
      ...CATALOG,
      {
        chain: "solana",
        address: qcatAddr,
        symbol: "Qcat",
        name: "Qcat",
        decimals: 6,
        priceUsd: 0,
        liquidityUsd: 0,
        venue: "Raydium",
      },
    ];
    const [fromZeroCatalog] = groupOpenPositionsByToken([qcatPos], zeroPriceCatalog, {
      [tokenGroupKey("solana", qcatAddr)]: 0.0075, // -25%
    });
    expect(fromZeroCatalog!.hasLivePrice).toBe(true);
    expect(fromZeroCatalog!.markPriceUsd).toBeCloseTo(0.0075, 6);
    expect(fromZeroCatalog!.totalValueUsd).toBeCloseTo(0.75, 6);
    expect(fromZeroCatalog!.pnlUsd).toBeCloseTo(-0.25, 6);
    expect(fromZeroCatalog!.pnlPct).toBeCloseTo(-25, 4);
  });

  it("sets hasLivePrice: false and markPriceUsd: null when a token is absent from both catalog and extraPrices", () => {
    const qcatAddr = "QcatMint22222222222222222222222222222222222";
    const qcatPos = makePos({
      id: "pos-unpriced",
      walletIndex: 0,
      chain: "solana",
      tokenAddress: qcatAddr,
      tokenSymbol: "Qcat",
      decimals: 6,
      amountRaw: "100000000",
      initialAmountRaw: "100000000",
      usdSpent: 1.0,
      initialUsdSpent: 1.0,
    });

    const [unpriced] = groupOpenPositionsByToken([qcatPos], CATALOG, {});
    expect(unpriced).toBeDefined();
    expect(unpriced!.hasLivePrice).toBe(false);
    expect(unpriced!.markPriceUsd).toBeNull();
    expect(unpriced!.avgEntryUsd).toBeCloseTo(0.01, 6);
    expect(unpriced!.totalValueUsd).toBeCloseTo(1.0, 6);
    expect(unpriced!.pnlUsd).toBe(0);
    expect(unpriced!.pnlPct).toBe(0);

    // Live catalog price takes precedence over extraPrices when both exist
    const nvdaPos = makePos({ id: "pos-nvda", walletIndex: 1 });
    const [nvdaCatalogWins] = groupOpenPositionsByToken([nvdaPos], CATALOG, {
      [tokenGroupKey("base", NVDA_ADDR)]: 99.0,
    });
    expect(nvdaCatalogWins!.hasLivePrice).toBe(true);
    expect(nvdaCatalogWins!.markPriceUsd).toBeCloseTo(2.0, 6);

    const [nvdaWithBadExtra] = groupOpenPositionsByToken([nvdaPos], CATALOG, {
      [tokenGroupKey("base", NVDA_ADDR)]: Number.NaN,
    });
    expect(nvdaWithBadExtra!.hasLivePrice).toBe(true);
    expect(nvdaWithBadExtra!.markPriceUsd).toBeCloseTo(2.0, 6);

    const [unpricedWithBadExtra] = groupOpenPositionsByToken([qcatPos], CATALOG, {
      [tokenGroupKey("solana", qcatAddr)]: 0,
    });
    expect(unpricedWithBadExtra!.hasLivePrice).toBe(false);
    expect(unpricedWithBadExtra!.markPriceUsd).toBeNull();
  });
});
