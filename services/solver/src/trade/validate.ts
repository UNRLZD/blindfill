import { ed25519 } from "@noble/curves/ed25519.js";
import { PublicKey } from "@solana/web3.js";
import {
  b58Decode,
  encodePayloadBytes,
  verifyTransferIntentPayload,
  type ChainId,
  type FeeBreakdownSummary,
  type SignedFarIntent,
} from "@unrlzd/blindfill";
import { CHAIN_DEFAULTS } from "../config.js";
import { getCachedNativeUsdPrice, type NativeAsset } from "../executors/price-cache.js";
import type { TradeFeeBreakdown } from "../ledger/fee-ledger.js";

export const MIN_SELL_USD = 0.05;

const EVM_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const NEAR_ACCOUNT_RE = /^[a-z0-9._-]{2,64}$/;
const EVM_DISALLOWED_ADDRS = new Set([
  "0x0000000000000000000000000000000000000000",
  "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
]);
const SOL_DISALLOWED_MINTS = new Set([
  "So11111111111111111111111111111111111111112",
  "11111111111111111111111111111111",
]);
const NEAR_DISALLOWED_TOKENS = new Set(["near", "wrap.near"]);

const CHAIN_TO_NATIVE: Readonly<Record<ChainId, NativeAsset>> = {
  near: "NEAR",
  solana: "SOL",
  base: "ETH",
  robinhood: "ETH",
  bnb: "BNB",
};

const SOLANA_ATA_RENT_LAMPORTS = 2_039_280n;
const NEAR_OVERHEAD_YOCTO = 13_000_000_000_000_000_000_000n; // 0.013 NEAR (matches executors/near.ts)

/**
 * Computes exact deterministic refundable overhead USD from cached live native price (0 ms)
 * so `/v1/quote` can run DEX quoting AND 1Click payment prep IN PARALLEL.
 * Returns null if native price isn't cached yet (falls back cleanly to serial quote).
 */
export function estimateCachedOverheadUsd(chain: ChainId): number | null {
  const nativeUsd = getCachedNativeUsdPrice(CHAIN_TO_NATIVE[chain], 25_000);
  if (nativeUsd === null) return null;
  if (chain === "solana") {
    return Number(((Number(SOLANA_ATA_RENT_LAMPORTS) / 1e9) * nativeUsd).toFixed(4));
  }
  if (chain === "near") {
    return Number(((Number(NEAR_OVERHEAD_YOCTO) / 1e24) * nativeUsd).toFixed(4));
  }
  const dustWei = CHAIN_DEFAULTS[chain].gasDustWei ?? 0n;
  return Number(((Number(dustWei) / 1e18) * nativeUsd).toFixed(4));
}

/**
 * Validates strict chain-specific token address format and rejects native/zero placeholder
 * addresses so quoting & selling remain permissionless for any valid on-chain token.
 */
export function validateChainTokenAddress(chain: ChainId, rawAddress: unknown): string {
  if (typeof rawAddress !== "string") {
    throw new Error(`Invalid ${chain} token address`);
  }
  const addr = rawAddress.trim();
  if (!addr) {
    throw new Error(`Missing ${chain} token address`);
  }
  if (chain === "solana") {
    let pk: PublicKey;
    try {
      pk = new PublicKey(addr);
    } catch {
      throw new Error(`Invalid Solana token mint address: ${addr}`);
    }
    if (pk.toBase58() !== addr) {
      throw new Error(`Invalid Solana token mint address: ${addr}`);
    }
    if (SOL_DISALLOWED_MINTS.has(addr)) {
      throw new Error(`Native or zero Solana mint ${addr} is not a valid trade token`);
    }
    return addr;
  }
  if (chain === "base" || chain === "robinhood" || chain === "bnb") {
    if (!EVM_ADDR_RE.test(addr)) {
      throw new Error(`Invalid ${chain} ERC-20 token address: ${addr}`);
    }
    if (EVM_DISALLOWED_ADDRS.has(addr.toLowerCase())) {
      throw new Error(`Native or zero ${chain} address ${addr} is not a valid trade token`);
    }
    return addr;
  }
  if (chain === "near") {
    if (
      !NEAR_ACCOUNT_RE.test(addr) ||
      addr.startsWith(".") ||
      addr.endsWith(".") ||
      addr.startsWith("-") ||
      addr.endsWith("-") ||
      addr.includes("..")
    ) {
      throw new Error(`Invalid NEAR token contract address: ${addr}`);
    }
    if (NEAR_DISALLOWED_TOKENS.has(addr)) {
      throw new Error(`Native NEAR token ${addr} is not a valid trade token`);
    }
    return addr;
  }
  throw new Error(`Unsupported chain: ${String(chain)}`);
}

/**
 * Defense-in-depth spot-price sanity guard: rejects anomalous >3x or <1/3x ticks
 * relative to a positive reference price.
 */
export function isPlausibleSpotPrice(candidate: number, reference: number): boolean {
  if (!Number.isFinite(candidate) || candidate <= 0) return false;
  if (Number.isFinite(reference) && reference > 0 && (candidate > reference * 3 || candidate < reference / 3)) {
    return false;
  }
  return true;
}

export function toFeeBreakdownSummary(b: TradeFeeBreakdown): FeeBreakdownSummary {
  return {
    mode: b.mode,
    isDiscounted: b.isDiscounted,
    headlineFeeBps: b.headlineFeeBps,
    totalFeeBps: b.totalFeeBps,
    protocolFeeBps: b.protocolFeeBps,
    terminalFeeBps: b.terminalFeeBps,
    kolShareBps: b.kolShareBps,
    partnerMarkupBps: b.partnerMarkupBps,
    totalFeeUsd: b.totalFeeUsd,
  };
}

export function computeTaxableSellUsd(proceedsUsd: number, proceedsNative: string, rentReclaimedNative?: string): number {
  if (!Number.isFinite(proceedsUsd) || proceedsUsd <= 0) return 0;
  if (!rentReclaimedNative || !/^[1-9]\d*$/.test(rentReclaimedNative)) return proceedsUsd;
  if (!/^[1-9]\d*$/.test(proceedsNative)) return proceedsUsd;
  const totalRaw = BigInt(proceedsNative);
  const reclaimedRaw = BigInt(rentReclaimedNative);
  if (reclaimedRaw >= totalRaw) return 0;
  return Number((proceedsUsd * (Number(totalRaw - reclaimedRaw) / Number(totalRaw))).toFixed(6));
}

export function verifySignedFarPaymentIntent(
  signed: SignedFarIntent,
  expectedSignerId: string,
  expectedDepositAddress: string,
  expectedAssetId: string,
  expectedAmount: string,
): void {
  if (signed.standard !== "raw_ed25519") throw new Error("Unsupported intent signature standard");
  const pubBytes = b58Decode(signed.public_key.replace(/^ed25519:/, ""));
  if (pubBytes.length !== 32) throw new Error("Invalid ed25519 public key length");
  const pubHex = Buffer.from(pubBytes).toString("hex");
  if (pubHex !== expectedSignerId.toLowerCase()) {
    throw new Error(`Intent public key ${pubHex.slice(0, 10)} does not derive signer_id ${expectedSignerId.slice(0, 10)}`);
  }
  const sigBytes = b58Decode(signed.signature.replace(/^ed25519:/, ""));
  if (!ed25519.verify(sigBytes, encodePayloadBytes(signed.payload), pubBytes)) {
    throw new Error("Invalid ed25519 signature on intents.far payment");
  }
  verifyTransferIntentPayload(signed.payload, expectedSignerId, expectedDepositAddress, expectedAssetId, expectedAmount);
  const parsed = JSON.parse(signed.payload) as { intents?: Array<{ tokens?: Record<string, string> }> };
  let total = 0n;
  for (const act of parsed.intents ?? []) {
    for (const v of Object.values(act.tokens ?? {})) total += BigInt(v);
  }
  if (total !== BigInt(expectedAmount)) {
    throw new Error(`Signed payment amount ${total} != quoted ${expectedAmount}`);
  }
}
