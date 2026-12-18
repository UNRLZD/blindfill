import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUPPORTED_CHAINS } from "@unrlzd/blindfill";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_FEE_CONFIG,
  FeeLedger,
  computeTradeFee,
  loadFeeConfigFromEnv,
  type FeeConfig,
} from "./fee-ledger.js";

describe("Locked Fee Model (computeTradeFee + loadFeeConfigFromEnv)", () => {
  it("matches exact locked DEFAULT_FEE_CONFIG rates", () => {
    expect(DEFAULT_FEE_CONFIG).toEqual({
      buyFeeBps: 150,
      sellFeeBps: 50,
      protocolFloorBps: 25,
      partnerSdkFeeBps: 25,
      discountPct: 20,
      kolSharePct: 30,
    });
    expect(loadFeeConfigFromEnv({})).toEqual(DEFAULT_FEE_CONFIG);
  });

  it("enforces strict finite positive bounds in loadFeeConfigFromEnv", () => {
    const custom = loadFeeConfigFromEnv({
      BUY_FEE_BPS: "180",
      SELL_FEE_BPS: "60",
      PROTOCOL_FLOOR_BPS: "30",
      PARTNER_SDK_FEE_BPS: "30",
      BETA_DISCOUNT_PCT: "25",
      KOL_SHARE_PCT: "20",
    });
    expect(custom).toEqual({
      buyFeeBps: 180,
      sellFeeBps: 60,
      protocolFloorBps: 30,
      partnerSdkFeeBps: 30,
      discountPct: 25,
      kolSharePct: 20,
    });

    // Hard 25 bps protocol floor cannot be breached
    expect(() => loadFeeConfigFromEnv({ PROTOCOL_FLOOR_BPS: "24" })).toThrow(/PROTOCOL_FLOOR_BPS/);
    expect(() => loadFeeConfigFromEnv({ PROTOCOL_FLOOR_BPS: "0" })).toThrow(/PROTOCOL_FLOOR_BPS/);
    expect(() => loadFeeConfigFromEnv({ BUY_FEE_BPS: "20" })).toThrow(/BUY_FEE_BPS/);
    expect(() => loadFeeConfigFromEnv({ SELL_FEE_BPS: "24" })).toThrow(/SELL_FEE_BPS/);
    expect(() => loadFeeConfigFromEnv({ PROTOCOL_FLOOR_BPS: "40", SELL_FEE_BPS: "35" })).toThrow(/SELL_FEE_BPS/);
    expect(() => loadFeeConfigFromEnv({ PARTNER_SDK_FEE_BPS: "10" })).toThrow(/PARTNER_SDK_FEE_BPS/);
    expect(() => loadFeeConfigFromEnv({ BETA_DISCOUNT_PCT: "120" })).toThrow(/BETA_DISCOUNT_PCT/);
    expect(() => loadFeeConfigFromEnv({ BETA_DISCOUNT_PCT: "-1" })).toThrow(/BETA_DISCOUNT_PCT/);
    expect(() => loadFeeConfigFromEnv({ KOL_SHARE_PCT: "101" })).toThrow(/KOL_SHARE_PCT/);
    expect(() => loadFeeConfigFromEnv({ BUY_FEE_BPS: "not-a-number" })).toThrow(/BUY_FEE_BPS/);
  });

  it("computes every locked terminal, founding beta, referral KOL, partner SDK, demo, and floor-protection tier accurately", () => {
    // 1. Direct Buy (no discount): 150 bps = 25 protocol + 125 terminal + 0 KOL
    const directBuy = computeTradeFee({ mode: "terminal", side: "buy", usdAmount: 100 });
    expect(directBuy).toMatchObject({
      totalFeeBps: 150,
      protocolFeeBps: 25,
      terminalFeeBps: 125,
      kolShareBps: 0,
      partnerMarkupBps: 0,
      totalFeeUsd: 1.5,
      protocolFeeUsd: 0.25,
      terminalFeeUsd: 1.25,
      kolShareUsd: 0,
      partnerMarkupUsd: 0,
    });

    // 2. Direct Sell (no discount): 50 bps = 25 protocol + 25 terminal + 0 KOL
    const directSell = computeTradeFee({ mode: "terminal", side: "sell", usdAmount: 100 });
    expect(directSell).toMatchObject({
      totalFeeBps: 50,
      protocolFeeBps: 25,
      terminalFeeBps: 25,
      kolShareBps: 0,
      partnerMarkupBps: 0,
      totalFeeUsd: 0.5,
      protocolFeeUsd: 0.25,
      terminalFeeUsd: 0.25,
      kolShareUsd: 0,
      partnerMarkupUsd: 0,
    });

    // 3. Founding Beta Buy (no KOL): 120 bps = 25 protocol + 95 terminal + 0 KOL
    const betaBuy = computeTradeFee({ mode: "terminal", side: "buy", usdAmount: 100, isDiscounted: true });
    expect(betaBuy).toMatchObject({
      isDiscounted: true,
      totalFeeBps: 120,
      protocolFeeBps: 25,
      terminalFeeBps: 95,
      kolShareBps: 0,
      totalFeeUsd: 1.2,
      protocolFeeUsd: 0.25,
      terminalFeeUsd: 0.95,
      kolShareUsd: 0,
    });

    // 4. Founding Beta Sell (no KOL): 40 bps = 25 protocol + 15 terminal + 0 KOL
    const betaSell = computeTradeFee({ mode: "terminal", side: "sell", usdAmount: 100, isDiscounted: true });
    expect(betaSell).toMatchObject({
      isDiscounted: true,
      totalFeeBps: 40,
      protocolFeeBps: 25,
      terminalFeeBps: 15,
      kolShareBps: 0,
      totalFeeUsd: 0.4,
      protocolFeeUsd: 0.25,
      terminalFeeUsd: 0.15,
      kolShareUsd: 0,
    });

    // 5. Referral Buy (with KOL): 120 bps = 25 protocol + 59 terminal + 36 KOL
    const refBuy = computeTradeFee({ mode: "terminal", side: "buy", usdAmount: 100, kolId: "kol_alpha" });
    expect(refBuy).toMatchObject({
      isDiscounted: true,
      totalFeeBps: 120,
      protocolFeeBps: 25,
      terminalFeeBps: 59,
      kolShareBps: 36,
      totalFeeUsd: 1.2,
      protocolFeeUsd: 0.25,
      terminalFeeUsd: 0.59,
      kolShareUsd: 0.36,
    });

    // 6. Referral Sell (with KOL): 40 bps = 25 protocol + 3 terminal + 12 KOL
    const refSell = computeTradeFee({ mode: "terminal", side: "sell", usdAmount: 100, kolId: "kol_alpha" });
    expect(refSell).toMatchObject({
      isDiscounted: true,
      totalFeeBps: 40,
      protocolFeeBps: 25,
      terminalFeeBps: 3,
      kolShareBps: 12,
      totalFeeUsd: 0.4,
      protocolFeeUsd: 0.25,
      terminalFeeUsd: 0.03,
      kolShareUsd: 0.12,
    });

    // 7. Edge case (effectiveBps = 30 with KOL): 30 = 25 protocol + 0 terminal + 5 KOL (floor protected!)
    const tightConfig: FeeConfig = { ...DEFAULT_FEE_CONFIG, sellFeeBps: 38 }; // round(38 * 0.8) = 30
    const edgeFloor = computeTradeFee(
      { mode: "terminal", side: "sell", usdAmount: 100, kolId: "kol_edge" },
      tightConfig,
    );
    expect(edgeFloor).toMatchObject({
      totalFeeBps: 30,
      protocolFeeBps: 25,
      terminalFeeBps: 0,
      kolShareBps: 5,
      totalFeeUsd: 0.3,
      protocolFeeUsd: 0.25,
      terminalFeeUsd: 0,
      kolShareUsd: 0.05,
    });

    // 7b. Hard floor regression: discounted sellFeeBps=30 * 0.8 = 24 MUST clamp to protocolFloorBps=25
    const belowFloorConfig: FeeConfig = {
      ...DEFAULT_FEE_CONFIG,
      sellFeeBps: 30,
      discountPct: 20,
      protocolFloorBps: 25,
    };
    const discountedFloorOnly = computeTradeFee(
      { mode: "terminal", side: "sell", usdAmount: 100, isDiscounted: true },
      belowFloorConfig,
    );
    expect(discountedFloorOnly).toMatchObject({
      isDiscounted: true,
      totalFeeBps: 25,
      protocolFeeBps: 25,
      terminalFeeBps: 0,
      kolShareBps: 0,
      totalFeeUsd: 0.25,
      protocolFeeUsd: 0.25,
      terminalFeeUsd: 0,
      kolShareUsd: 0,
    });

    const discountedFloorWithKol = computeTradeFee(
      { mode: "terminal", side: "sell", usdAmount: 100, kolId: "kol_clamped" },
      belowFloorConfig,
    );
    expect(discountedFloorWithKol).toMatchObject({
      isDiscounted: true,
      totalFeeBps: 25,
      protocolFeeBps: 25,
      terminalFeeBps: 0,
      kolShareBps: 0,
      totalFeeUsd: 0.25,
      protocolFeeUsd: 0.25,
      terminalFeeUsd: 0,
      kolShareUsd: 0,
    });

    // 8. Partner SDK: flat 25 bps protocol + 100% of clamped builderFeeBps (0..100)
    const partner50 = computeTradeFee({
      mode: "partner_sdk",
      side: "buy",
      usdAmount: 200,
      builderCode: "partner_x",
      builderFeeBps: 50,
    });
    expect(partner50).toMatchObject({
      totalFeeBps: 75,
      protocolFeeBps: 25,
      partnerMarkupBps: 50,
      builderFeeBps: 50,
      terminalFeeBps: 0,
      kolShareBps: 0,
      totalFeeUsd: 1.5,
      protocolFeeUsd: 0.5,
      partnerMarkupUsd: 1.0,
      terminalFeeUsd: 0,
      kolShareUsd: 0,
    });

    const partnerClampedHigh = computeTradeFee({
      mode: "partner_sdk",
      side: "sell",
      usdAmount: 100,
      builderFeeBps: 250,
    });
    expect(partnerClampedHigh.partnerMarkupBps).toBe(100);
    expect(partnerClampedHigh.totalFeeBps).toBe(125);

    const partnerClampedLow = computeTradeFee({
      mode: "partner_sdk",
      side: "sell",
      usdAmount: 100,
      builderFeeBps: -15,
    });
    expect(partnerClampedLow.partnerMarkupBps).toBe(0);
    expect(partnerClampedLow.totalFeeBps).toBe(25);

    // 9. Demo mode: default 25 bps + clamped builderFeeBps
    const demoDefault = computeTradeFee({ mode: "demo", side: "buy", usdAmount: 2, builderFeeBps: 10 });
    expect(demoDefault).toMatchObject({
      totalFeeBps: 35,
      protocolFeeBps: 25,
      partnerMarkupBps: 10,
      builderFeeBps: 10,
      terminalFeeBps: 0,
      kolShareBps: 0,
      totalFeeUsd: 0.007,
      protocolFeeUsd: 0.005,
      partnerMarkupUsd: 0.002,
    });
  });

  it("maintains penny-exact 6-decimal USDC micro-unit sum invariant with zero rounding drift across arbitrary amounts", () => {
    const amounts = [
      0, 0.0001, 0.0002, 0.000333, 0.003333, 0.01, 0.07, 0.333333, 1.0, 1.234567, 7.77, 19.99, 33.33, 99.99,
      123.456789, 499.99, 500, 1234.567891, 99999.999999,
    ];
    const scenarios = [
      { mode: "terminal" as const, side: "buy" as const },
      { mode: "terminal" as const, side: "sell" as const },
      { mode: "terminal" as const, side: "buy" as const, isDiscounted: true },
      { mode: "terminal" as const, side: "sell" as const, isDiscounted: true },
      { mode: "terminal" as const, side: "buy" as const, kolId: "kol_fuzz" },
      { mode: "terminal" as const, side: "sell" as const, kolId: "kol_fuzz" },
      { mode: "partner_sdk" as const, side: "buy" as const, builderFeeBps: 37 },
      { mode: "partner_sdk" as const, side: "sell" as const, builderFeeBps: 99 },
      { mode: "demo" as const, side: "buy" as const, demoSpreadBps: 25, builderFeeBps: 17 },
      { mode: "demo" as const, side: "buy" as const, demoSpreadBps: 0, builderFeeBps: 15 },
    ];

    for (const usdAmount of amounts) {
      for (const sc of scenarios) {
        const fee = computeTradeFee({ ...sc, usdAmount });
        const microSum =
          fee.protocolFeeMicroUsdc +
          fee.terminalFeeMicroUsdc +
          fee.kolShareMicroUsdc +
          fee.partnerMarkupMicroUsdc;
        expect(microSum).toBe(fee.totalFeeMicroUsdc);
        expect(
          Math.round((fee.protocolFeeUsd + fee.terminalFeeUsd + fee.kolShareUsd + fee.partnerMarkupUsd) * 1_000_000),
        ).toBe(Math.round(fee.totalFeeUsd * 1_000_000));

        // Zero-bps bucket must never receive stray micro-units
        if (fee.protocolFeeBps === 0) expect(fee.protocolFeeMicroUsdc).toBe(0n);
        if (fee.terminalFeeBps === 0) expect(fee.terminalFeeMicroUsdc).toBe(0n);
        if (fee.kolShareBps === 0) expect(fee.kolShareMicroUsdc).toBe(0n);
        if (fee.partnerMarkupBps === 0) expect(fee.partnerMarkupMicroUsdc).toBe(0n);
      }
    }
  });
});

describe("FeeLedger", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "blindfill-fee-ledger-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("records fills idempotently by HMAC(fillId), tracks cumulative + 24h rolling + chain + KOL + builder, and survives restart with zero PII", () => {
    const dir = makeTempDir();
    let clock = 1_750_000_000_000;
    const secret = "fee-ledger-hmac-secret";

    const ledger1 = new FeeLedger({ hmacSecret: secret, journalDir: dir, now: () => clock });

    // 1. Referral Buy on Solana ($100)
    const fee1 = computeTradeFee({ mode: "terminal", side: "buy", usdAmount: 100, kolId: "kol_sol" });
    const r1 = ledger1.recordFill({
      fillId: "fill_secret_001",
      chain: "solana",
      side: "buy",
      mode: "terminal",
      volumeUsd: 100,
      fee: fee1,
      kolId: "kol_sol",
    });
    expect(r1.recorded).toBe(true);
    expect(r1.fillHash).toMatch(/^[0-9a-f]{64}$/);

    // Duplicate fillId is strictly idempotent (zero double counting)
    const r1Dup = ledger1.recordFill({
      fillId: "fill_secret_001",
      chain: "solana",
      side: "buy",
      mode: "terminal",
      volumeUsd: 100,
      fee: fee1,
      kolId: "kol_sol",
    });
    expect(r1Dup.recorded).toBe(false);
    expect(r1Dup.fillHash).toBe(r1.fillHash);

    // 2. Partner SDK Buy on Base ($200, 50 bps partner markup)
    clock += 60_000;
    const fee2 = computeTradeFee({
      mode: "partner_sdk",
      side: "buy",
      usdAmount: 200,
      builderCode: "acme_wallet",
      builderFeeBps: 50,
    });
    const r2 = ledger1.recordFill({
      fillId: "fill_secret_002",
      chain: "base",
      side: "buy",
      mode: "partner_sdk",
      volumeUsd: 200,
      fee: fee2,
      builderCode: "acme_wallet",
    });
    expect(r2.recorded).toBe(true);

    // 3. Direct Sell on NEAR ($50) after 25 hours -> fills 1 & 2 roll out of 24h window!
    clock += 25 * 3_600_000;
    const fee3 = computeTradeFee({ mode: "terminal", side: "sell", usdAmount: 50 });
    const r3 = ledger1.recordFill({
      fillId: "fill_secret_003",
      chain: "near",
      side: "sell",
      mode: "terminal",
      volumeUsd: 50,
      fee: fee3,
    });
    expect(r3.recorded).toBe(true);

    const snap1 = ledger1.getTelemetrySnapshot(clock);
    // Cumulative includes all 3 fills: vol = 350, fees = 1.20 + 1.50 + 0.25 = 2.95
    expect(snap1.cumulative).toEqual({
      fillCount: 3,
      volumeUsd: 350,
      totalFeeUsd: 2.95,
      protocolFeeUsd: 0.875, // 0.25 + 0.50 + 0.125
      terminalFeeUsd: 0.715, // 0.59 + 0 + 0.125
      kolShareUsd: 0.36,
      partnerMarkupUsd: 1.0,
    });

    // Rolling 24h includes ONLY fill 3 ($50 sell)
    expect(snap1.rolling24h).toEqual({
      fillCount: 1,
      volumeUsd: 50,
      totalFeeUsd: 0.25,
      protocolFeeUsd: 0.125,
      terminalFeeUsd: 0.125,
      kolShareUsd: 0,
      partnerMarkupUsd: 0,
    });

    // Per-chain breakdown has all 5 supported chains
    for (const chain of SUPPORTED_CHAINS) {
      expect(snap1.byChain[chain]).toBeDefined();
    }
    expect(snap1.byChain.solana).toEqual({ fillCount: 1, volumeUsd: 100, totalFeeUsd: 1.2 });
    expect(snap1.byChain.base).toEqual({ fillCount: 1, volumeUsd: 200, totalFeeUsd: 1.5 });
    expect(snap1.byChain.near).toEqual({ fillCount: 1, volumeUsd: 50, totalFeeUsd: 0.25 });
    expect(snap1.byChain.robinhood).toEqual({ fillCount: 0, volumeUsd: 0, totalFeeUsd: 0 });
    expect(snap1.byChain.bnb).toEqual({ fillCount: 0, volumeUsd: 0, totalFeeUsd: 0 });

    // Per-KOL & Per-Builder breakdowns
    expect(snap1.byKol.kol_sol).toEqual({ fillCount: 1, volumeUsd: 100, accruedShareUsd: 0.36 });
    expect(snap1.byBuilder.acme_wallet).toEqual({
      fillCount: 1,
      volumeUsd: 200,
      partnerMarkupUsd: 1.0,
      protocolFeeUsd: 0.5,
    });

    // Disk hygiene: 0600 mode and ZERO raw fillIds stored on disk
    const diskPath = join(dir, "fee-ledger.json");
    expect(statSync(diskPath).mode & 0o777).toBe(0o600);
    const rawDisk = readFileSync(diskPath, "utf8");
    expect(rawDisk).not.toContain("fill_secret_001");
    expect(rawDisk).not.toContain("fill_secret_002");
    expect(rawDisk).not.toContain("fill_secret_003");
    expect(rawDisk).toContain(r1.fillHash);

    // Reload from disk -> all totals & HMAC dedup survive restart
    const ledger2 = new FeeLedger({ hmacSecret: secret, journalDir: dir, now: () => clock });
    expect(ledger2.getTelemetrySnapshot(clock)).toEqual(snap1);

    // Replaying fill_secret_001 after restart is still deduplicated
    const postRestartDup = ledger2.recordFill({
      fillId: "fill_secret_001",
      chain: "solana",
      side: "buy",
      mode: "terminal",
      volumeUsd: 100,
      fee: fee1,
      kolId: "kol_sol",
    });
    expect(postRestartDup.recorded).toBe(false);
    expect(ledger2.getTelemetrySnapshot(clock).cumulative.fillCount).toBe(3);
  });

  it("quarantines corrupt fee-ledger.json cleanly on boot and rejects invalid fee bucket sums", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "fee-ledger.json"), "{corrupt-json", "utf8");

    const ledger = new FeeLedger({ hmacSecret: "recover-secret", journalDir: dir });
    expect(ledger.getTelemetrySnapshot().cumulative.fillCount).toBe(0);

    expect(() =>
      ledger.recordFill({
        fillId: "bad-buckets",
        chain: "near",
        side: "buy",
        mode: "terminal",
        volumeUsd: 100,
        fee: {
          totalFeeUsd: 1.5,
          protocolFeeUsd: 0.25,
          terminalFeeUsd: 0.25, // mismatches total 1.50
          kolShareUsd: 0,
          partnerMarkupUsd: 0,
        },
      }),
    ).toThrow(/bucket sum mismatch/i);
  });
});
