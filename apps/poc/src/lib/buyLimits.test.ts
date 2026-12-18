import { describe, expect, it } from "vitest";
import {
  CHAIN_LEG_OVERHEAD_USD,
  clampSlippageBps,
  computeEffectiveMaxBuyUsd,
  computeFittingStealthSplits,
  formatMaxUsd,
  formatSlippagePct,
  getChainLegOverheadUsd,
  getMaxSafeQuoteOverheadUsd,
  validateBuyRequest,
} from "./buyLimits.js";

describe("buyLimits", () => {
  it("exposes exact per-chain leg overhead estimates", () => {
    expect(CHAIN_LEG_OVERHEAD_USD).toEqual({
      solana: 0.16,
      near: 0.06,
      base: 0.05,
      robinhood: 0.08,
      bnb: 0.16,
    });
    expect(getChainLegOverheadUsd("solana")).toBe(0.16);
    expect(getChainLegOverheadUsd("near")).toBe(0.06);
    expect(getChainLegOverheadUsd("base")).toBe(0.05);
    expect(getChainLegOverheadUsd("robinhood")).toBe(0.08);
    expect(getChainLegOverheadUsd("bnb")).toBe(0.16);
    expect(getMaxSafeQuoteOverheadUsd("bnb")).toBe(0.28);
    expect(getMaxSafeQuoteOverheadUsd("solana")).toBe(0.28);
    expect(getMaxSafeQuoteOverheadUsd("base")).toBe(0.25);
    // $1.00 BNB buy with $0.1547 refundable BNB dust + spread = $1.158 must pass safe cap
    expect(1.158 <= 1 + getMaxSafeQuoteOverheadUsd("bnb")).toBe(true);
    expect(1.35 <= 1 + getMaxSafeQuoteOverheadUsd("bnb")).toBe(false);
  });

  it("computes effective max buy USD for Direct and Stealth Split across balances", () => {
    // $4.86 available on Solana Direct ($0.16 leg overhead) -> Max $4.68 (NOT $5.00), cappedByBalance = true
    const solDirect = computeEffectiveMaxBuyUsd({
      maxSwapUsd: 5,
      farUsdc: 4.86,
      chain: "solana",
      execMode: "direct",
    });
    expect(solDirect.effectiveMaxUsd).toBe(4.68);
    expect(solDirect.cappedByBalance).toBe(true);

    // $4.86 available on Solana Stealth Split (2 * $0.16 overhead) -> Max $4.52, cappedByBalance = true
    const solSplit = computeEffectiveMaxBuyUsd({
      maxSwapUsd: 5,
      farUsdc: 4.86,
      chain: "solana",
      execMode: "split",
    });
    expect(solSplit.effectiveMaxUsd).toBe(4.52);
    expect(solSplit.cappedByBalance).toBe(true);

    // $10.00 available -> capped by demo cap ($5.00), cappedByBalance = false
    const ample = computeEffectiveMaxBuyUsd({
      maxSwapUsd: 5,
      farUsdc: 10.0,
      chain: "solana",
      execMode: "direct",
    });
    expect(ample.effectiveMaxUsd).toBe(5);
    expect(ample.cappedByBalance).toBe(false);

    // $0.10 available -> Max $0.00, cappedByBalance = true
    const dust = computeEffectiveMaxBuyUsd({
      maxSwapUsd: 5,
      farUsdc: 0.1,
      chain: "solana",
      execMode: "direct",
    });
    expect(dust.effectiveMaxUsd).toBe(0);
    expect(dust.cappedByBalance).toBe(true);

    // Loading state (farUsdc === null) -> falls back to maxSwapUsd, cappedByBalance = false
    const loading = computeEffectiveMaxBuyUsd({
      maxSwapUsd: 5,
      farUsdc: null,
      chain: "solana",
      execMode: "direct",
    });
    expect(loading.effectiveMaxUsd).toBe(5);
    expect(loading.cappedByBalance).toBe(false);

    // Base chain ($0.05), NEAR ($0.06), and Robinhood ($0.08) have lower fixed overhead than Solana ($0.16)
    const baseDirect = computeEffectiveMaxBuyUsd({
      maxSwapUsd: 5,
      farUsdc: 4.86,
      chain: "base",
      execMode: "direct",
    });
    expect(baseDirect.effectiveMaxUsd).toBe(4.79);
    expect(baseDirect.cappedByBalance).toBe(true);

    const nearDirect = computeEffectiveMaxBuyUsd({
      maxSwapUsd: 5,
      farUsdc: 4.86,
      chain: "near",
      execMode: "direct",
    });
    expect(nearDirect.effectiveMaxUsd).toBe(4.78);
    expect(nearDirect.cappedByBalance).toBe(true);

    // Robinhood $4.86 -> Max leaves >= $0.08 cushion per leg in both Direct and Stealth Split
    const rhDirect = computeEffectiveMaxBuyUsd({
      maxSwapUsd: 5,
      farUsdc: 4.86,
      chain: "robinhood",
      execMode: "direct",
    });
    expect(rhDirect.effectiveMaxUsd).toBe(4.76);
    expect(rhDirect.cappedByBalance).toBe(true);
    expect(4.86 - rhDirect.effectiveMaxUsd).toBeGreaterThanOrEqual(0.08);

    const rhSplit = computeEffectiveMaxBuyUsd({
      maxSwapUsd: 5,
      farUsdc: 4.86,
      chain: "robinhood",
      execMode: "split",
    });
    expect(rhSplit.effectiveMaxUsd).toBe(4.68);
    expect(rhSplit.cappedByBalance).toBe(true);
    expect((4.86 - rhSplit.effectiveMaxUsd) / 2).toBeGreaterThanOrEqual(0.08);
  });

  it("formats Max label cleanly as whole integer when uncapped and 2 decimals when capped or fractional", () => {
    expect(formatMaxUsd(5, false)).toBe("$5");
    expect(formatMaxUsd(4.7, true)).toBe("$4.70");
    expect(formatMaxUsd(4.56, true)).toBe("$4.56");
    expect(formatMaxUsd(0, true)).toBe("$0.00");
    expect(formatMaxUsd(4, true)).toBe("$4.00");
  });

  it("validates buy requests against balance, overhead, demo cap, and Stealth Split minimum", () => {
    // Rejects $5.00 when $4.86 available on Solana Direct
    const overDirect = validateBuyRequest({
      usdAmount: 5.0,
      maxSwapUsd: 5,
      farUsdc: 4.86,
      chain: "solana",
      execMode: "direct",
    });
    expect(overDirect.ok).toBe(false);
    if (!overDirect.ok) {
      expect(overDirect.reason).toContain("$4.86 available");
      expect(overDirect.reason).toContain("max $4.68");
    }

    // Rejects $4.60 when $4.86 available on Solana Stealth Split (max $4.52)
    const overSplit = validateBuyRequest({
      usdAmount: 4.6,
      maxSwapUsd: 5,
      farUsdc: 4.86,
      chain: "solana",
      execMode: "split",
    });
    expect(overSplit.ok).toBe(false);
    if (!overSplit.ok) {
      expect(overSplit.reason).toContain("max $4.52");
    }

    // Rejects < $0.80 on Stealth Split
    const tooSmallSplit = validateBuyRequest({
      usdAmount: 0.75,
      maxSwapUsd: 5,
      farUsdc: 4.86,
      chain: "solana",
      execMode: "split",
    });
    expect(tooSmallSplit).toEqual({
      ok: false,
      reason: "Stealth Split requires at least $0.80",
    });

    // Rejects non-positive input
    expect(
      validateBuyRequest({
        usdAmount: 0,
        maxSwapUsd: 5,
        farUsdc: 10,
        chain: "solana",
        execMode: "direct",
      }).ok,
    ).toBe(false);

    // Accepts valid amounts right up to effectiveMaxUsd
    expect(
      validateBuyRequest({
        usdAmount: 4.68,
        maxSwapUsd: 5,
        farUsdc: 4.86,
        chain: "solana",
        execMode: "direct",
      }),
    ).toEqual({ ok: true });

    expect(
      validateBuyRequest({
        usdAmount: 4.52,
        maxSwapUsd: 5,
        farUsdc: 4.86,
        chain: "solana",
        execMode: "split",
      }),
    ).toEqual({ ok: true });

    // Rejects amounts above demo cap even with plenty of balance
    const overDemoCap = validateBuyRequest({
      usdAmount: 6.0,
      maxSwapUsd: 5,
      farUsdc: 10.0,
      chain: "solana",
      execMode: "direct",
    });
    expect(overDemoCap.ok).toBe(false);
  });

  it("adapts Stealth Split wallet count to fit available balance and fails fast when even 2 legs do not fit", () => {
    // $4.50 on Solana: 3 legs need ~$4.94, 2 legs need ~$4.80 -> adapts from 3 down to 2 when $4.86 available
    expect(
      computeFittingStealthSplits({
        totalUsd: 4.5,
        availableUsdc: 4.86,
        chain: "solana",
      }),
    ).toEqual({ ok: true, maxSplits: 2 });

    // $4.50 on Solana with $10.00 available -> fits all 3 legs
    expect(
      computeFittingStealthSplits({
        totalUsd: 4.5,
        availableUsdc: 10.0,
        chain: "solana",
      }),
    ).toEqual({ ok: true, maxSplits: 3 });

    // $4.50 on Solana with $4.50 available -> fails fast before slice 0
    const failFit = computeFittingStealthSplits({
      totalUsd: 4.5,
      availableUsdc: 4.5,
      chain: "solana",
    });
    expect(failFit.ok).toBe(false);
    if (!failFit.ok) {
      expect(failFit.reason).toContain("2-wallet Stealth Split");
      expect(failFit.reason).toContain("$4.50 available");
      expect(failFit.reason).toContain("≈ $");
    }

    // Clicking Max ($4.52) in Stealth Split with $4.86 available ALWAYS fits 2 legs cleanly
    expect(
      computeFittingStealthSplits({
        totalUsd: 4.52,
        availableUsdc: 4.86,
        chain: "solana",
      }),
    ).toEqual({ ok: true, maxSplits: 2 });

    // Robinhood $4.86 Max ($4.68) in Stealth Split fits 2 legs cleanly with >= $0.08 cushion per leg
    expect(
      computeFittingStealthSplits({
        totalUsd: 4.68,
        availableUsdc: 4.86,
        chain: "robinhood",
      }),
    ).toEqual({ ok: true, maxSplits: 2 });
  });

  it("clamps and formats slippage basis points cleanly", () => {
    expect(clampSlippageBps(300)).toBe(300);
    expect(clampSlippageBps(10)).toBe(50);
    expect(clampSlippageBps(9999)).toBe(2500);
    expect(clampSlippageBps(Number.NaN)).toBe(300);
    expect(formatSlippagePct(100)).toBe("1%");
    expect(formatSlippagePct(300)).toBe("3%");
    expect(formatSlippagePct(50)).toBe("0.5%");
    expect(formatSlippagePct(250)).toBe("2.5%");
  });
});
