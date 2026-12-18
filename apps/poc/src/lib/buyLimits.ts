import type { ChainId } from "@unrlzd/blindfill";
import type { ExecMode } from "../components/MvpTrenches.js";

/**
 * Per-chain estimated refundable network overhead + spread per fresh wallet leg (in USD).
 * - Solana: refundable ATA rent (~$0.12) + spread
 * - NEAR: refundable storage deposit + spread
 * - Base / Robinhood: gas dust + spread
 */
export const CHAIN_LEG_OVERHEAD_USD: Readonly<Record<ChainId, number>> = {
  solana: 0.16,
  near: 0.06,
  base: 0.05,
  robinhood: 0.08,
  bnb: 0.16,
};

/** 0.35% spread buffer on top of fixed per-leg overhead. */
export const SPREAD_BUFFER_RATE = 0.0035;

/** Minimum Stealth Split order size ($0.40 per slice across >= 2 wallets). */
export const MIN_STEALTH_SPLIT_USD = 0.8;
export const MIN_STEALTH_SLICE_USD = 0.4;

/** Slippage bounds & presets (basis points). */
export const DEFAULT_BUY_SLIPPAGE_BPS = 300;
export const DEFAULT_SELL_SLIPPAGE_BPS = 500;
export const MIN_SLIPPAGE_BPS = 50;
export const MAX_SLIPPAGE_BPS = 2500;
export const SLIPPAGE_PRESETS_BPS = [100, 300, 500, 1000] as const;

export function getChainLegOverheadUsd(chain: ChainId): number {
  return CHAIN_LEG_OVERHEAD_USD[chain] ?? 0.16;
}

/**
 * Maximum safe quote overhead above requested trade USD (covers refundable per-chain
 * gas/rent dust plus solver spread/builder fee while rejecting inflated quotes).
 */
export function getMaxSafeQuoteOverheadUsd(chain: ChainId): number {
  return Number(Math.max(0.25, getChainLegOverheadUsd(chain) + 0.12).toFixed(2));
}

export function clampSlippageBps(bps: number, fallback = DEFAULT_BUY_SLIPPAGE_BPS): number {
  if (!Number.isFinite(bps)) return fallback;
  return Math.round(Math.min(MAX_SLIPPAGE_BPS, Math.max(MIN_SLIPPAGE_BPS, bps)));
}

export function formatSlippagePct(bps: number): string {
  const pct = clampSlippageBps(bps) / 100;
  return Number.isInteger(pct) ? `${pct}%` : `${Number(pct.toFixed(2))}%`;
}

export interface EffectiveMaxBuyResult {
  readonly effectiveMaxUsd: number;
  readonly cappedByBalance: boolean;
  readonly overheadEstimateUsd: number;
}

export function computeEffectiveMaxBuyUsd(params: {
  readonly maxSwapUsd: number;
  readonly farUsdc: number | null;
  readonly chain: ChainId;
  readonly execMode: ExecMode;
}): EffectiveMaxBuyResult {
  const safeMaxSwap = Number.isFinite(params.maxSwapUsd) && params.maxSwapUsd > 0 ? params.maxSwapUsd : 0;
  const legs = params.execMode === "split" ? 2 : 1;
  const fixedLegOverhead = legs * getChainLegOverheadUsd(params.chain);

  if (params.farUsdc === null || !Number.isFinite(params.farUsdc)) {
    return {
      effectiveMaxUsd: safeMaxSwap,
      cappedByBalance: false,
      overheadEstimateUsd: Number((fixedLegOverhead + safeMaxSwap * SPREAD_BUFFER_RATE).toFixed(4)),
    };
  }

  const rawMax = (params.farUsdc - fixedLegOverhead) / (1 + SPREAD_BUFFER_RATE);
  const floored = Math.floor(Math.max(0, rawMax) * 100) / 100;
  const effectiveMaxUsd = Math.min(safeMaxSwap, floored);
  const cappedByBalance = effectiveMaxUsd < safeMaxSwap;

  return {
    effectiveMaxUsd,
    cappedByBalance,
    overheadEstimateUsd: Number((fixedLegOverhead + effectiveMaxUsd * SPREAD_BUFFER_RATE).toFixed(4)),
  };
}

export function formatMaxUsd(effectiveMaxUsd: number, cappedByBalance = false): string {
  if (!Number.isFinite(effectiveMaxUsd) || effectiveMaxUsd <= 0) return "$0.00";
  if (!cappedByBalance && Number.isInteger(effectiveMaxUsd)) {
    return `$${effectiveMaxUsd.toFixed(0)}`;
  }
  return `$${effectiveMaxUsd.toFixed(2)}`;
}

export type BuyValidationResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export function validateBuyRequest(params: {
  readonly usdAmount: number;
  readonly maxSwapUsd: number;
  readonly farUsdc: number | null;
  readonly chain: ChainId;
  readonly execMode: ExecMode;
}): BuyValidationResult {
  const { usdAmount, maxSwapUsd, farUsdc, chain, execMode } = params;
  if (!Number.isFinite(usdAmount) || usdAmount <= 0) {
    return { ok: false, reason: "Enter a positive USDC amount." };
  }

  const limits = computeEffectiveMaxBuyUsd({ maxSwapUsd, farUsdc, chain, execMode });

  if (execMode === "split" && usdAmount < MIN_STEALTH_SPLIT_USD) {
    if (farUsdc !== null && Number.isFinite(farUsdc) && limits.effectiveMaxUsd < MIN_STEALTH_SPLIT_USD) {
      const neededMin = MIN_STEALTH_SPLIT_USD * (1 + SPREAD_BUFFER_RATE) + 2 * getChainLegOverheadUsd(chain);
      return {
        ok: false,
        reason: `Not enough private USDC for Stealth Split: $${farUsdc.toFixed(2)} available (need ≈ $${neededMin.toFixed(2)} incl. refundable overhead). Try Direct mode.`,
      };
    }
    return { ok: false, reason: "Stealth Split requires at least $0.80" };
  }

  if (farUsdc !== null && Number.isFinite(farUsdc) && usdAmount > limits.effectiveMaxUsd + 1e-9) {
    if (limits.cappedByBalance) {
      return {
        ok: false,
        reason: `Not enough private USDC: $${farUsdc.toFixed(2)} available (max $${limits.effectiveMaxUsd.toFixed(2)} incl. refundable network overhead)`,
      };
    }
    return { ok: false, reason: `Max swap is $${maxSwapUsd.toFixed(2)} per order.` };
  }

  if (Number.isFinite(maxSwapUsd) && usdAmount > maxSwapUsd + 1e-9) {
    return { ok: false, reason: `Max swap is $${maxSwapUsd.toFixed(2)} per order.` };
  }

  return { ok: true };
}

export type StealthSplitFitResult =
  | { readonly ok: true; readonly maxSplits: number }
  | { readonly ok: false; readonly reason: string; readonly neededUsd?: number };

export function computeFittingStealthSplits(params: {
  readonly totalUsd: number;
  readonly availableUsdc?: number | null;
  readonly chain: ChainId;
}): StealthSplitFitResult {
  const maxAllowedSplits = Math.min(3, Math.floor(params.totalUsd / MIN_STEALTH_SLICE_USD));
  if (maxAllowedSplits < 2) {
    return {
      ok: false,
      reason: "Stealth Split needs at least $0.80 ($0.40 minimum per slice)",
    };
  }

  const avail = params.availableUsdc;
  if (avail === null || avail === undefined || !Number.isFinite(avail)) {
    return { ok: true, maxSplits: maxAllowedSplits };
  }

  const legOverhead = getChainLegOverheadUsd(params.chain);
  for (let k = maxAllowedSplits; k >= 2; k--) {
    const requiredUsd = params.totalUsd * (1 + SPREAD_BUFFER_RATE) + k * legOverhead;
    if (requiredUsd <= avail + 0.005) {
      return { ok: true, maxSplits: k };
    }
  }

  const neededTwo = params.totalUsd * (1 + SPREAD_BUFFER_RATE) + 2 * legOverhead;
  return {
    ok: false,
    neededUsd: neededTwo,
    reason: `Not enough private USDC for 2-wallet Stealth Split ($${avail.toFixed(2)} available, need ≈ $${neededTwo.toFixed(2)} incl. refundable overhead). Try a smaller amount or Direct mode.`,
  };
}
