import type { ChainId } from "@unrlzd/blindfill";
import { loadFeeConfigFromEnv, type FeeConfig } from "./ledger/fee-ledger.js";

export const DEFAULT_FAR_USDC = "nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";

export const CHAIN_DEFAULTS: Readonly<Record<ChainId, {
  readonly chainId?: number;
  readonly nativeSymbol: string;
  readonly nativeDecimals: number;
  readonly oneClickAssetId: string;
  readonly gasDustWei?: bigint;
  readonly minFloorRaw: bigint;
  readonly explorerTxPrefix: string;
}>> = {
  near: {
    nativeSymbol: "NEAR",
    nativeDecimals: 24,
    oneClickAssetId: "nep141:wrap.near",
    minFloorRaw: 200_000_000_000_000_000_000_000n, // 0.20 NEAR
    explorerTxPrefix: "https://nearblocks.io/txns/",
  },
  solana: {
    nativeSymbol: "SOL",
    nativeDecimals: 9,
    oneClickAssetId: "nep141:sol.omft.near",
    minFloorRaw: 10_000_000n, // 0.01 SOL
    explorerTxPrefix: "https://solscan.io/tx/",
  },
  base: {
    chainId: 8453,
    nativeSymbol: "ETH",
    nativeDecimals: 18,
    oneClickAssetId: "nep141:base.omft.near",
    gasDustWei: 22_000_000_000_000n, // 0.000022 ETH (~$0.032, covers ~2-3 L2 partial sells)
    minFloorRaw: 500_000_000_000_000n, // 0.0005 ETH
    explorerTxPrefix: "https://basescan.org/tx/",
  },
  robinhood: {
    chainId: 4663,
    nativeSymbol: "ETH",
    nativeDecimals: 18,
    oneClickAssetId: "nep141:hood.omft.near",
    gasDustWei: 36_000_000_000_000n, // 0.000036 ETH (~$0.052, covers ~2-3 L2 partial sells)
    minFloorRaw: 500_000_000_000_000n, // 0.0005 ETH
    explorerTxPrefix: "https://explorer.robinhood.com/tx/",
  },
  bnb: {
    chainId: 56,
    nativeSymbol: "BNB",
    nativeDecimals: 18,
    oneClickAssetId: "nep141:bnb.omdep.near",
    gasDustWei: 350_000_000_000_000n, // 0.00035 BNB (~$0.15, covers 5+ BSC approve+sell+sweep txs at 0.05-1 gwei)
    minFloorRaw: 25_000_000_000_000_000n, // 0.025 BNB (~$10.90 safety floor)
    explorerTxPrefix: "https://bscscan.com/tx/",
  },
};

export const EXPLORER_TX_URL: Readonly<Record<ChainId, string>> = {
  near: "https://nearblocks.io/txns/",
  solana: "https://solscan.io/tx/",
  base: "https://basescan.org/tx/",
  robinhood: "https://explorer.robinhood.com/tx/",
  bnb: "https://bscscan.com/tx/",
};

export interface SolverSecrets {
  readonly oneClickApiKey: string;
  readonly jupiterApiKey?: string;
  readonly relayApiKey?: string;
  readonly heliusApiKey?: string;
  readonly codexApiKey?: string;
  readonly solverFarSeedHex: string;
  readonly demoMasterSecret: string;
  readonly demoFaucetFarSeedHex?: string;
  readonly nearFloatKey?: { readonly accountId: string; readonly privateKey: string };
  readonly solFloatSecret?: number[];
  readonly baseFloatHex?: string;
  readonly hoodFloatHex?: string;
  readonly bnbFloatHex?: string;
}

export interface RebalanceConfig {
  readonly enabled: boolean;
  readonly pollMs: number;
  readonly lowWatermarkUsd: number;
  readonly targetUsd: number;
  readonly minChunkUsd: number;
  readonly maxChunkUsd: number;
  readonly minSolverUsdcReserveUsd: number;
  readonly cooldownMs: number;
  readonly maxDailyUsd: number;
  readonly perChainTargetsUsd?: Partial<Record<ChainId, number>>;
  readonly highWatermarkRatio?: number;
  readonly lowWatermarkRatio?: number;
  readonly usdcTargetReserveUsd?: number;
  readonly successCooldownMs?: number;
  readonly adaptiveEnabled?: boolean;
  readonly reverseEnabled?: boolean;
}

export interface SolverConfig {
  readonly port: number;
  readonly host: string;
  readonly allowOrigins: readonly string[];
  readonly farUsdcAssetId: string;
  readonly solverSpreadBps: number;
  readonly fees: FeeConfig;
  readonly demoMaxSessionUsd: number;
  readonly demoMaxSwapUsd: number;
  readonly demoMaxSwapsPerHour: number;
  readonly betaInviteCodes: readonly string[];
  readonly betaMaxSwapUsd: number;
  readonly betaMaxSwapsPerHour: number;
  readonly betaMaxAccountsPerMultiCode?: number;
  readonly codexMaxCallsPerDay: number;
  readonly inviteCodes: readonly string[];
  readonly nearRpcs: readonly [string, string];
  readonly solRpcs: readonly [string, string];
  readonly baseRpcs: readonly [string, string];
  readonly hoodRpcs: readonly [string, string];
  readonly bnbRpcs: readonly [string, string];
  readonly journalDir?: string;
  readonly rebalance: RebalanceConfig;
}

function parseBoundedPositiveNum(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const v = Number(raw);
  if (!Number.isFinite(v) || v <= 0) return fallback;
  return Math.min(max, Math.max(min, v));
}

function parsePerChainTargetsUsd(env: Record<string, string | undefined>): Partial<Record<ChainId, number>> | undefined {
  const entries: Array<[ChainId, string | undefined]> = [
    ["near", env.REBALANCE_TARGET_NEAR_USD],
    ["solana", env.REBALANCE_TARGET_SOLANA_USD],
    ["base", env.REBALANCE_TARGET_BASE_USD],
    ["robinhood", env.REBALANCE_TARGET_ROBINHOOD_USD],
    ["bnb", env.REBALANCE_TARGET_BNB_USD],
  ];
  const out: Partial<Record<ChainId, number>> = {};
  let hasAny = false;
  for (const [chain, raw] of entries) {
    if (raw === undefined || raw.trim() === "") continue;
    const v = Number(raw);
    if (Number.isFinite(v) && v > 0) {
      out[chain] = Math.min(10_000, Math.max(1, v));
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

export function loadConfigFromEnv(env: Record<string, string | undefined> = process.env): {
  config: SolverConfig;
  secrets: SolverSecrets;
} {
  const heliusKey = env.HELIUS_API_KEY?.trim() || undefined;
  const solRpc1 = heliusKey ? `https://mainnet.helius-rpc.com/?api-key=${heliusKey}` : "https://api.mainnet-beta.solana.com";
  const inviteRaw = env.BLINDFILL_INVITE_CODES ?? "unrlzd-blindfill-2026";
  const betaInviteRaw = env.BETA_INVITE_CODES ?? "";
  const minSolverUsdcReserveUsd = parseBoundedPositiveNum(env.REBALANCE_MIN_SOLVER_USDC_RESERVE_USD, 12, 1, 10_000);
  const perChainTargetsUsd = parsePerChainTargetsUsd(env);
  const fees = loadFeeConfigFromEnv(env);

  const config: SolverConfig = {
    port: Number(env.PORT ?? "8080"),
    host: env.HOST ?? "0.0.0.0",
    allowOrigins: (
      env.CORS_ORIGINS ??
      "https://confidential.unrealized.trade,https://blindfill.unrealized.trade,https://unrealized.trade,https://bnb.unrealized.trade,https://alpha.unrealized.trade,http://localhost:5173,http://127.0.0.1:5173"
    )
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    farUsdcAssetId: env.FAR_USDC_ASSET ?? DEFAULT_FAR_USDC,
    solverSpreadBps: Number(env.SOLVER_SPREAD_BPS ?? "25"),
    fees,
    demoMaxSessionUsd: Number(env.DEMO_MAX_SESSION_USD ?? "10"),
    demoMaxSwapUsd: Number(env.DEMO_MAX_SWAP_USD ?? "5"),
    demoMaxSwapsPerHour: Number(env.DEMO_MAX_SWAPS_PER_HOUR ?? "30"),
    betaInviteCodes: betaInviteRaw.split(",").map((s) => s.trim()).filter(Boolean),
    betaMaxSwapUsd: parseBoundedPositiveNum(env.BETA_MAX_SWAP_USD, 500, 1, 50_000),
    betaMaxSwapsPerHour: Math.floor(parseBoundedPositiveNum(env.BETA_MAX_SWAPS_PER_HOUR, 120, 1, 10_000)),
    betaMaxAccountsPerMultiCode: Math.floor(parseBoundedPositiveNum(env.BETA_MAX_ACCOUNTS_PER_MULTI_CODE, 500, 1, 100_000)),
    codexMaxCallsPerDay: Number(env.CODEX_MAX_CALLS_PER_DAY ?? "300"),
    inviteCodes: inviteRaw.split(",").map((s) => s.trim()).filter(Boolean),
    nearRpcs: [env.NEAR_RPC_1?.trim() || "https://free.rpc.fastnear.com", env.NEAR_RPC_2?.trim() || "https://near.drpc.org"],
    solRpcs: [env.SOL_RPC_1?.trim() || solRpc1, env.SOL_RPC_2?.trim() || "https://solana-rpc.publicnode.com"],
    baseRpcs: [env.BASE_RPC_1?.trim() || "https://base-rpc.publicnode.com", env.BASE_RPC_2?.trim() || "https://mainnet.base.org"],
    hoodRpcs: [env.HOOD_RPC_1?.trim() || "https://rpc.mainnet.chain.robinhood.com", env.HOOD_RPC_2?.trim() || "https://robinhood-rpc.publicnode.com"],
    bnbRpcs: [env.BNB_RPC_1?.trim() || "https://bsc-rpc.publicnode.com", env.BNB_RPC_2?.trim() || "https://bsc-dataseed.binance.org"],
    journalDir: env.JOURNAL_DIR,
    rebalance: {
      enabled: env.REBALANCE_ENABLED === "true" || env.REBALANCE_ENABLED === "1",
      pollMs: parseBoundedPositiveNum(env.REBALANCE_POLL_MS, 45_000, 5_000, 3_600_000),
      lowWatermarkUsd: parseBoundedPositiveNum(env.REBALANCE_LOW_WATERMARK_USD, 14, 1, 10_000),
      targetUsd: parseBoundedPositiveNum(env.REBALANCE_TARGET_USD, 28, 1, 10_000),
      minChunkUsd: parseBoundedPositiveNum(env.REBALANCE_MIN_CHUNK_USD, 10, 1, 1_000),
      maxChunkUsd: parseBoundedPositiveNum(env.REBALANCE_MAX_CHUNK_USD, 25, 1, 2_000),
      minSolverUsdcReserveUsd,
      cooldownMs: parseBoundedPositiveNum(env.REBALANCE_COOLDOWN_MS, 180_000, 10_000, 86_400_000),
      maxDailyUsd: parseBoundedPositiveNum(env.REBALANCE_MAX_DAILY_USD, 150, 1, 10_000),
      ...(perChainTargetsUsd ? { perChainTargetsUsd } : {}),
      ...(env.REBALANCE_HIGH_WATERMARK_RATIO?.trim()
        ? { highWatermarkRatio: parseBoundedPositiveNum(env.REBALANCE_HIGH_WATERMARK_RATIO, 1.55, 1.1, 5.0) }
        : {}),
      ...(env.REBALANCE_LOW_WATERMARK_RATIO?.trim()
        ? { lowWatermarkRatio: parseBoundedPositiveNum(env.REBALANCE_LOW_WATERMARK_RATIO, 0.55, 0.1, 0.95) }
        : {}),
      ...(env.REBALANCE_USDC_TARGET_RESERVE_USD?.trim()
        ? { usdcTargetReserveUsd: parseBoundedPositiveNum(env.REBALANCE_USDC_TARGET_RESERVE_USD, minSolverUsdcReserveUsd * 2, 1, 50_000) }
        : {}),
      ...(env.REBALANCE_SUCCESS_COOLDOWN_MS?.trim()
        ? { successCooldownMs: parseBoundedPositiveNum(env.REBALANCE_SUCCESS_COOLDOWN_MS, 15_000, 1_000, 3_600_000) }
        : {}),
      ...(env.REBALANCE_ADAPTIVE_ENABLED !== undefined
        ? { adaptiveEnabled: env.REBALANCE_ADAPTIVE_ENABLED === "true" || env.REBALANCE_ADAPTIVE_ENABLED === "1" }
        : {}),
      ...(env.REBALANCE_REVERSE_ENABLED !== undefined
        ? { reverseEnabled: env.REBALANCE_REVERSE_ENABLED === "true" || env.REBALANCE_REVERSE_ENABLED === "1" }
        : {}),
    },
  };

  const secrets: SolverSecrets = {
    oneClickApiKey: env.ONECLICK_API_KEY ?? "",
    jupiterApiKey: env.JUPITER_API_KEY,
    relayApiKey: env.RELAY_API_KEY?.trim() || undefined,
    heliusApiKey: heliusKey,
    codexApiKey: env.CODEX_API_KEY?.trim() || undefined,
    solverFarSeedHex: env.SOLVER_FAR_SEED_HEX ?? "",
    demoMasterSecret: env.DEMO_MASTER_SECRET ?? "blindfill-dev-demo-secret",
    demoFaucetFarSeedHex: env.DEMO_FAUCET_FAR_SEED_HEX,
    nearFloatKey: env.NEAR_FLOAT_ACCOUNT_ID && env.NEAR_FLOAT_PRIVATE_KEY
      ? { accountId: env.NEAR_FLOAT_ACCOUNT_ID, privateKey: env.NEAR_FLOAT_PRIVATE_KEY }
      : undefined,
    solFloatSecret: env.SOL_FLOAT_JSON ? (JSON.parse(env.SOL_FLOAT_JSON) as number[]) : undefined,
    baseFloatHex: env.BASE_FLOAT_HEX,
    hoodFloatHex: env.HOOD_FLOAT_HEX,
    bnbFloatHex: env.BNB_FLOAT_HEX,
  };

  return { config, secrets };
}
