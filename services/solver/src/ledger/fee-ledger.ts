import { createHmac } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { SUPPORTED_CHAINS, type ChainId } from "@unrlzd/blindfill";
import { atomicWriteJson, readJsonSafe } from "../fs-atomic.js";

const MICRO_USDC_SCALE = 1_000_000;
const BPS_DENOMINATOR = 10_000n;
const ONE_DAY_MS = 86_400_000;
const MAX_BUILDER_FEE_BPS = 100;
const MIN_PROTOCOL_FLOOR_BPS = 25;
const MAX_CONFIG_FEE_BPS = 1_000;
const DEFAULT_MAX_RETAINED_FILL_HASHES = 50_000;
const DEFAULT_MAX_RETAINED_RECENT_FILLS = 50_000;

export interface FeeConfig {
  /** Headline terminal Buy fee in bps (default 150 = 1.50%: 25 protocol floor + 125 terminal). */
  readonly buyFeeBps: number;
  /** Headline terminal Sell fee in bps (default 50 = 0.50%: 25 protocol floor + 25 terminal). */
  readonly sellFeeBps: number;
  /** Hard protocol floor in bps — NEVER breached (default 25 = 0.25%). */
  readonly protocolFloorBps: number;
  /** Flat Partner SDK fee in bps; partners keep 100% of their own builderFeeBps markup (default 25). */
  readonly partnerSdkFeeBps: number;
  /** Founding Beta / Referral discount percentage off headline terminal fee (default 20%). */
  readonly discountPct: number;
  /** KOL revenue share percentage of effective terminal fee, capped so protocol never nets below protocolFloorBps (default 30%). */
  readonly kolSharePct: number;
}

export const DEFAULT_FEE_CONFIG: FeeConfig = Object.freeze({
  buyFeeBps: 150,
  sellFeeBps: 50,
  protocolFloorBps: 25,
  partnerSdkFeeBps: 25,
  discountPct: 20,
  kolSharePct: 30,
});

export type TradeFeeMode = "terminal" | "partner_sdk" | "demo";
export type TradeSide = "buy" | "sell";

export interface ComputeTradeFeeInput {
  readonly mode: TradeFeeMode;
  readonly side: TradeSide;
  readonly usdAmount: number;
  readonly isDiscounted?: boolean;
  readonly kolId?: string;
  readonly builderCode?: string;
  readonly builderFeeBps?: number;
  readonly demoSpreadBps?: number;
}

export interface TradeFeeBreakdown {
  readonly mode: TradeFeeMode;
  readonly side: TradeSide;
  readonly usdAmount: number;
  readonly isDiscounted: boolean;
  readonly headlineFeeBps: number;
  readonly totalFeeBps: number;
  readonly protocolFeeBps: number;
  readonly terminalFeeBps: number;
  readonly kolShareBps: number;
  readonly partnerMarkupBps: number;
  /** Alias for partnerMarkupBps so callers inspecting demo/partner builderFeeBps see the exact clamped bps. */
  readonly builderFeeBps: number;
  readonly totalFeeUsd: number;
  readonly protocolFeeUsd: number;
  readonly terminalFeeUsd: number;
  readonly kolShareUsd: number;
  readonly partnerMarkupUsd: number;
  readonly totalFeeMicroUsdc: bigint;
  readonly protocolFeeMicroUsdc: bigint;
  readonly terminalFeeMicroUsdc: bigint;
  readonly kolShareMicroUsdc: bigint;
  readonly partnerMarkupMicroUsdc: bigint;
}

export interface FeeLedgerOptions {
  readonly hmacSecret: string;
  readonly journalDir?: string;
  readonly now?: () => number;
  readonly maxRetainedFillHashes?: number;
  readonly maxRetainedRecentFills?: number;
}

export interface RecordFillInput {
  readonly fillId: string;
  readonly chain: ChainId;
  readonly side: TradeSide;
  readonly mode: TradeFeeMode;
  readonly volumeUsd: number;
  readonly fee: Pick<
    TradeFeeBreakdown,
    "totalFeeUsd" | "protocolFeeUsd" | "terminalFeeUsd" | "kolShareUsd" | "partnerMarkupUsd"
  > &
    Partial<
      Pick<
        TradeFeeBreakdown,
        "totalFeeMicroUsdc" | "protocolFeeMicroUsdc" | "terminalFeeMicroUsdc" | "kolShareMicroUsdc" | "partnerMarkupMicroUsdc"
      >
    >;
  readonly kolId?: string;
  readonly builderCode?: string;
  readonly nowMs?: number;
}

export interface RecordFillResult {
  readonly recorded: boolean;
  readonly fillHash: string;
}

export interface FeeTotalsSnapshot {
  readonly fillCount: number;
  readonly volumeUsd: number;
  readonly totalFeeUsd: number;
  readonly protocolFeeUsd: number;
  readonly terminalFeeUsd: number;
  readonly kolShareUsd: number;
  readonly partnerMarkupUsd: number;
}

export interface ChainVolumeSnapshot {
  readonly fillCount: number;
  readonly volumeUsd: number;
  readonly totalFeeUsd: number;
}

export interface KolTelemetrySnapshot {
  readonly fillCount: number;
  readonly volumeUsd: number;
  readonly accruedShareUsd: number;
}

export interface KolInviteWeekBucket {
  readonly startIso: string;
  readonly feesCents: number;
  readonly earnedCents: number;
}

export interface KolInviteEarningsSnapshot {
  readonly weeks: readonly KolInviteWeekBucket[];
  readonly paidCents: number;
  readonly nextPayoutCents: number;
}

export interface BuilderTelemetrySnapshot {
  readonly fillCount: number;
  readonly volumeUsd: number;
  readonly partnerMarkupUsd: number;
  readonly protocolFeeUsd: number;
}

export interface FeeTelemetrySnapshot {
  readonly asOf: string;
  readonly cumulative: FeeTotalsSnapshot;
  readonly rolling24h: FeeTotalsSnapshot;
  readonly byChain: Readonly<Record<ChainId, ChainVolumeSnapshot>>;
  readonly byKol: Readonly<Record<string, KolTelemetrySnapshot>>;
  readonly byBuilder: Readonly<Record<string, BuilderTelemetrySnapshot>>;
}

interface MicroTotals {
  fillCount: number;
  volumeMicroUsdc: bigint;
  totalFeeMicroUsdc: bigint;
  protocolFeeMicroUsdc: bigint;
  terminalFeeMicroUsdc: bigint;
  kolShareMicroUsdc: bigint;
  partnerMarkupMicroUsdc: bigint;
}

interface ChainAccumulator {
  fillCount: number;
  volumeMicroUsdc: bigint;
  totalFeeMicroUsdc: bigint;
}

interface KolAccumulator {
  fillCount: number;
  volumeMicroUsdc: bigint;
  accruedShareMicroUsdc: bigint;
}

interface KolWeekAccumulator {
  feesMicroUsdc: bigint;
  shareMicroUsdc: bigint;
}

interface KolDailyAccumulator {
  dayIso: string;
  shareMicroUsdc: bigint;
}

interface BuilderAccumulator {
  fillCount: number;
  volumeMicroUsdc: bigint;
  partnerMarkupMicroUsdc: bigint;
  protocolFeeMicroUsdc: bigint;
}

interface RecentFillEntry {
  readonly fillHash: string;
  readonly tsMs: number;
  readonly chain: ChainId;
  readonly side: TradeSide;
  readonly mode: TradeFeeMode;
  readonly volumeMicroUsdc: bigint;
  readonly totalFeeMicroUsdc: bigint;
  readonly protocolFeeMicroUsdc: bigint;
  readonly terminalFeeMicroUsdc: bigint;
  readonly kolShareMicroUsdc: bigint;
  readonly partnerMarkupMicroUsdc: bigint;
  readonly kolId?: string;
  readonly builderCode?: string;
}

interface PersistedFeeLedgerState {
  version: 1;
  seenFillHashes: string[];
  cumulative: {
    fillCount: number;
    volumeMicroUsdc: string;
    totalFeeMicroUsdc: string;
    protocolFeeMicroUsdc: string;
    terminalFeeMicroUsdc: string;
    kolShareMicroUsdc: string;
    partnerMarkupMicroUsdc: string;
  };
  byChain: Record<
    string,
    {
      fillCount: number;
      volumeMicroUsdc: string;
      totalFeeMicroUsdc: string;
    }
  >;
  byKol: Record<
    string,
    {
      fillCount: number;
      volumeMicroUsdc: string;
      accruedShareMicroUsdc: string;
    }
  >;
  kolWeekly?: Record<
    string,
    Record<
      string,
      {
        feesMicroUsdc: string;
        shareMicroUsdc: string;
      }
    >
  >;
  kolDaily?: Record<
    string,
    {
      dayIso: string;
      shareMicroUsdc: string;
    }
  >;
  byBuilder: Record<
    string,
    {
      fillCount: number;
      volumeMicroUsdc: string;
      partnerMarkupMicroUsdc: string;
      protocolFeeMicroUsdc: string;
    }
  >;
  recentFills: Array<{
    fillHash: string;
    tsMs: number;
    chain: ChainId;
    side: TradeSide;
    mode: TradeFeeMode;
    volumeMicroUsdc: string;
    totalFeeMicroUsdc: string;
    protocolFeeMicroUsdc: string;
    terminalFeeMicroUsdc: string;
    kolShareMicroUsdc: string;
    partnerMarkupMicroUsdc: string;
    kolId?: string;
    builderCode?: string;
  }>;
}

function usdToMicroUsdc(usd: number): bigint {
  if (!Number.isFinite(usd) || usd < 0) {
    throw new Error(`USD amount must be a non-negative finite number, got ${usd}`);
  }
  return BigInt(Math.round(usd * MICRO_USDC_SCALE));
}

function microUsdcToUsd(micro: bigint): number {
  return Number(micro) / MICRO_USDC_SCALE;
}

function microUsdcToCents(micro: bigint): number {
  return Number(roundDivBigInt(micro, 10_000n));
}

function utcDayIso(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function utcMondayIso(ms: number): string {
  const d = new Date(ms);
  const utcDay = d.getUTCDay(); // 0=Sun..6=Sat
  const offsetDays = (utcDay + 6) % 7; // 0 for Mon .. 6 for Sun
  const mondayMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - offsetDays);
  return new Date(mondayMs).toISOString().slice(0, 10);
}

function roundDivBigInt(numerator: bigint, denominator: bigint): bigint {
  if (numerator <= 0n) return 0n;
  return (numerator + denominator / 2n) / denominator;
}

function floorDivBigInt(numerator: bigint, denominator: bigint): bigint {
  if (numerator <= 0n) return 0n;
  return numerator / denominator;
}

function parseNonNegBigInt(raw: unknown): bigint {
  if (typeof raw === "string" && /^\d+$/.test(raw)) {
    return BigInt(raw);
  }
  return 0n;
}

function parseNonNegInt(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return Math.floor(raw);
  }
  return 0;
}

function isSupportedChain(chain: unknown): chain is ChainId {
  return typeof chain === "string" && (SUPPORTED_CHAINS as readonly string[]).includes(chain);
}

function parseEnvNumberStrict(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid ${key}="${raw}": expected finite number in [${min}, ${max}]`);
  }
  return parsed;
}

/** Validates FeeConfig invariants fail-closed so the 25 bps protocol floor can never be breached. */
export function validateFeeConfig(config: FeeConfig): FeeConfig {
  const fields: Array<[string, number, number, number]> = [
    ["protocolFloorBps", config.protocolFloorBps, MIN_PROTOCOL_FLOOR_BPS, MAX_CONFIG_FEE_BPS],
    ["buyFeeBps", config.buyFeeBps, MIN_PROTOCOL_FLOOR_BPS, MAX_CONFIG_FEE_BPS],
    ["sellFeeBps", config.sellFeeBps, MIN_PROTOCOL_FLOOR_BPS, MAX_CONFIG_FEE_BPS],
    ["partnerSdkFeeBps", config.partnerSdkFeeBps, MIN_PROTOCOL_FLOOR_BPS, MAX_CONFIG_FEE_BPS],
    ["discountPct", config.discountPct, 0, 100],
    ["kolSharePct", config.kolSharePct, 0, 100],
  ];
  for (const [name, value, min, max] of fields) {
    if (!Number.isFinite(value) || value < min || value > max) {
      throw new Error(`Invalid FeeConfig.${name}=${value}: expected finite number in [${min}, ${max}]`);
    }
  }
  if (config.buyFeeBps < config.protocolFloorBps) {
    throw new Error(
      `Invalid FeeConfig: buyFeeBps (${config.buyFeeBps}) must be >= protocolFloorBps (${config.protocolFloorBps})`,
    );
  }
  if (config.sellFeeBps < config.protocolFloorBps) {
    throw new Error(
      `Invalid FeeConfig: sellFeeBps (${config.sellFeeBps}) must be >= protocolFloorBps (${config.protocolFloorBps})`,
    );
  }
  return config;
}

/**
 * Loads locked FeeConfig from environment variables with strict finite bounds:
 * - `PROTOCOL_FLOOR_BPS >= 25`
 * - `BUY_FEE_BPS >= PROTOCOL_FLOOR_BPS`
 * - `SELL_FEE_BPS >= PROTOCOL_FLOOR_BPS`
 * - `PARTNER_SDK_FEE_BPS >= 25`
 * - `BETA_DISCOUNT_PCT` in `[0, 100]`
 * - `KOL_SHARE_PCT` in `[0, 100]`
 */
export function loadFeeConfigFromEnv(env: Record<string, string | undefined> = process.env): FeeConfig {
  const protocolFloorBps = parseEnvNumberStrict(
    env,
    "PROTOCOL_FLOOR_BPS",
    DEFAULT_FEE_CONFIG.protocolFloorBps,
    MIN_PROTOCOL_FLOOR_BPS,
    MAX_CONFIG_FEE_BPS,
  );
  const buyFeeBps = parseEnvNumberStrict(
    env,
    "BUY_FEE_BPS",
    DEFAULT_FEE_CONFIG.buyFeeBps,
    protocolFloorBps,
    MAX_CONFIG_FEE_BPS,
  );
  const sellFeeBps = parseEnvNumberStrict(
    env,
    "SELL_FEE_BPS",
    DEFAULT_FEE_CONFIG.sellFeeBps,
    protocolFloorBps,
    MAX_CONFIG_FEE_BPS,
  );
  const partnerSdkFeeBps = parseEnvNumberStrict(
    env,
    "PARTNER_SDK_FEE_BPS",
    DEFAULT_FEE_CONFIG.partnerSdkFeeBps,
    MIN_PROTOCOL_FLOOR_BPS,
    MAX_CONFIG_FEE_BPS,
  );
  const discountPct = parseEnvNumberStrict(
    env,
    "BETA_DISCOUNT_PCT",
    DEFAULT_FEE_CONFIG.discountPct,
    0,
    100,
  );
  const kolSharePct = parseEnvNumberStrict(
    env,
    "KOL_SHARE_PCT",
    DEFAULT_FEE_CONFIG.kolSharePct,
    0,
    100,
  );

  return validateFeeConfig({
    buyFeeBps,
    sellFeeBps,
    protocolFloorBps,
    partnerSdkFeeBps,
    discountPct,
    kolSharePct,
  });
}

/**
 * Pure deterministic fee calculator enforcing BlindFill's locked fee model:
 * - Terminal Buy: 150 bps (25 protocol floor + 125 terminal), discounted to 120 bps (20% off)
 * - Terminal Sell: 50 bps (25 protocol floor + 25 terminal), discounted to 40 bps (20% off)
 * - KOL Share: 30% of effective fee, strictly capped so protocol NEVER nets below protocolFloorBps
 * - Partner SDK: flat 25 bps protocol fee; partner keeps 100% of clamped builderFeeBps (0..100)
 * - Demo: demoSpreadBps (default 25) + clamped builderFeeBps (0..100)
 * - Dollar splits computed in integer 6-decimal USDC micro-units with zero rounding drift.
 */
export function computeTradeFee(
  input: ComputeTradeFeeInput,
  config: FeeConfig = DEFAULT_FEE_CONFIG,
): TradeFeeBreakdown {
  validateFeeConfig(config);
  const amountMicro = usdToMicroUsdc(input.usdAmount);
  const clampedBuilderBps =
    input.builderFeeBps !== undefined && Number.isFinite(input.builderFeeBps)
      ? Math.min(MAX_BUILDER_FEE_BPS, Math.max(0, Math.round(input.builderFeeBps)))
      : 0;
  const normalizedKolId = input.kolId?.trim() || undefined;

  let isDiscounted = false;
  let headlineFeeBps = 0;
  let protocolFeeBps = 0;
  let terminalFeeBps = 0;
  let kolShareBps = 0;
  let partnerMarkupBps = 0;
  let totalFeeBps = 0;

  if (input.mode === "demo") {
    const demoSpread = input.demoSpreadBps ?? 25;
    if (!Number.isFinite(demoSpread) || demoSpread < 0 || demoSpread > MAX_CONFIG_FEE_BPS) {
      throw new Error(`Invalid demoSpreadBps=${demoSpread}: expected finite number in [0, ${MAX_CONFIG_FEE_BPS}]`);
    }
    headlineFeeBps = demoSpread + clampedBuilderBps;
    protocolFeeBps = demoSpread;
    partnerMarkupBps = clampedBuilderBps;
    terminalFeeBps = 0;
    kolShareBps = 0;
    totalFeeBps = protocolFeeBps + partnerMarkupBps;
  } else if (input.mode === "partner_sdk") {
    headlineFeeBps = config.partnerSdkFeeBps + clampedBuilderBps;
    protocolFeeBps = config.partnerSdkFeeBps;
    partnerMarkupBps = clampedBuilderBps;
    terminalFeeBps = 0;
    kolShareBps = 0;
    totalFeeBps = protocolFeeBps + partnerMarkupBps;
  } else if (input.mode === "terminal") {
    headlineFeeBps = input.side === "buy" ? config.buyFeeBps : config.sellFeeBps;
    isDiscounted = Boolean(input.isDiscounted || normalizedKolId);
    const effectiveBps = isDiscounted
      ? Math.max(config.protocolFloorBps, Math.round((headlineFeeBps * (100 - config.discountPct)) / 100))
      : headlineFeeBps;

    // Protect hard protocol floor FIRST before allocating KOL share or terminal net.
    protocolFeeBps = config.protocolFloorBps;
    const aboveFloorBps = Math.max(0, effectiveBps - protocolFeeBps);
    if (normalizedKolId) {
      const rawKolBps = Math.floor((effectiveBps * config.kolSharePct) / 100);
      kolShareBps = Math.min(rawKolBps, aboveFloorBps);
    } else {
      kolShareBps = 0;
    }
    terminalFeeBps = Math.max(0, effectiveBps - protocolFeeBps - kolShareBps);
    partnerMarkupBps = 0;
    totalFeeBps = protocolFeeBps + terminalFeeBps + kolShareBps;
  } else {
    const exhaustive: never = input.mode;
    throw new Error(`Unsupported trade fee mode: ${String(exhaustive)}`);
  }

  // Exact 6-decimal USDC micro-unit allocation with zero drift.
  const totalFeeMicroUsdc =
    totalFeeBps > 0 ? roundDivBigInt(amountMicro * BigInt(totalFeeBps), BPS_DENOMINATOR) : 0n;

  let protocolFeeMicroUsdc = 0n;
  let terminalFeeMicroUsdc = 0n;
  let kolShareMicroUsdc = 0n;
  let partnerMarkupMicroUsdc = 0n;

  if (totalFeeMicroUsdc > 0n) {
    if (input.mode === "terminal") {
      protocolFeeMicroUsdc =
        protocolFeeBps > 0
          ? minBigInt(totalFeeMicroUsdc, roundDivBigInt(amountMicro * BigInt(protocolFeeBps), BPS_DENOMINATOR))
          : 0n;
      const afterProtocol = totalFeeMicroUsdc - protocolFeeMicroUsdc;
      kolShareMicroUsdc =
        kolShareBps > 0
          ? minBigInt(afterProtocol, floorDivBigInt(amountMicro * BigInt(kolShareBps), BPS_DENOMINATOR))
          : 0n;
      if (terminalFeeBps > 0) {
        terminalFeeMicroUsdc = totalFeeMicroUsdc - protocolFeeMicroUsdc - kolShareMicroUsdc;
      } else {
        // When terminalFeeBps === 0 (e.g. edge floor protection), keep terminal at 0 and assign any 1-micro residual to protocol.
        terminalFeeMicroUsdc = 0n;
        protocolFeeMicroUsdc = totalFeeMicroUsdc - kolShareMicroUsdc;
      }
    } else {
      // partner_sdk or demo: only protocolFee + partnerMarkup buckets are active.
      if (protocolFeeBps === 0) {
        protocolFeeMicroUsdc = 0n;
        partnerMarkupMicroUsdc = totalFeeMicroUsdc;
      } else if (partnerMarkupBps === 0) {
        protocolFeeMicroUsdc = totalFeeMicroUsdc;
        partnerMarkupMicroUsdc = 0n;
      } else {
        protocolFeeMicroUsdc = minBigInt(
          totalFeeMicroUsdc,
          roundDivBigInt(amountMicro * BigInt(protocolFeeBps), BPS_DENOMINATOR),
        );
        partnerMarkupMicroUsdc = totalFeeMicroUsdc - protocolFeeMicroUsdc;
      }
    }
  }

  return {
    mode: input.mode,
    side: input.side,
    usdAmount: microUsdcToUsd(amountMicro),
    isDiscounted,
    headlineFeeBps,
    totalFeeBps,
    protocolFeeBps,
    terminalFeeBps,
    kolShareBps,
    partnerMarkupBps,
    builderFeeBps: partnerMarkupBps,
    totalFeeUsd: microUsdcToUsd(totalFeeMicroUsdc),
    protocolFeeUsd: microUsdcToUsd(protocolFeeMicroUsdc),
    terminalFeeUsd: microUsdcToUsd(terminalFeeMicroUsdc),
    kolShareUsd: microUsdcToUsd(kolShareMicroUsdc),
    partnerMarkupUsd: microUsdcToUsd(partnerMarkupMicroUsdc),
    totalFeeMicroUsdc,
    protocolFeeMicroUsdc,
    terminalFeeMicroUsdc,
    kolShareMicroUsdc,
    partnerMarkupMicroUsdc,
  };
}

function minBigInt(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function createEmptyTotals(): MicroTotals {
  return {
    fillCount: 0,
    volumeMicroUsdc: 0n,
    totalFeeMicroUsdc: 0n,
    protocolFeeMicroUsdc: 0n,
    terminalFeeMicroUsdc: 0n,
    kolShareMicroUsdc: 0n,
    partnerMarkupMicroUsdc: 0n,
  };
}

function toTotalsSnapshot(t: MicroTotals): FeeTotalsSnapshot {
  return {
    fillCount: t.fillCount,
    volumeUsd: microUsdcToUsd(t.volumeMicroUsdc),
    totalFeeUsd: microUsdcToUsd(t.totalFeeMicroUsdc),
    protocolFeeUsd: microUsdcToUsd(t.protocolFeeMicroUsdc),
    terminalFeeUsd: microUsdcToUsd(t.terminalFeeMicroUsdc),
    kolShareUsd: microUsdcToUsd(t.kolShareMicroUsdc),
    partnerMarkupUsd: microUsdcToUsd(t.partnerMarkupMicroUsdc),
  };
}

/**
 * Persistent zero-PII Fee Ledger (`journalDir/fee-ledger.json` via `atomicWriteJson`):
 * - Keys every recorded fill by HMAC-SHA256(fillId) for crash-safe idempotent deduplication.
 * - Accumulates integer 6-decimal USDC micro-unit totals across cumulative & 24h rolling windows,
 *   per chain, per KOL attribution ID, and per Partner SDK builderCode.
 * - Stores ZERO user addresses, ZERO raw fill IDs, and ZERO PII.
 */
export class FeeLedger {
  private readonly hmacSecret: string;
  private readonly now: () => number;
  private readonly statePath?: string;
  private readonly maxRetainedFillHashes: number;
  private readonly maxRetainedRecentFills: number;

  private readonly seenFillHashes = new Set<string>();
  private readonly seenFillOrder: string[] = [];
  private readonly cumulative: MicroTotals = createEmptyTotals();
  private readonly byChain = new Map<ChainId, ChainAccumulator>();
  private readonly byKol = new Map<string, KolAccumulator>();
  private readonly kolWeekly = new Map<string, Map<string, KolWeekAccumulator>>();
  private readonly kolDaily = new Map<string, KolDailyAccumulator>();
  private readonly byBuilder = new Map<string, BuilderAccumulator>();
  private recentFills: RecentFillEntry[] = [];

  constructor(opts: FeeLedgerOptions) {
    if (typeof opts.hmacSecret !== "string" || opts.hmacSecret.trim().length === 0) {
      throw new Error("FeeLedger requires a non-empty hmacSecret");
    }
    this.hmacSecret = opts.hmacSecret;
    this.now = opts.now ?? (() => Date.now());
    this.maxRetainedFillHashes = opts.maxRetainedFillHashes ?? DEFAULT_MAX_RETAINED_FILL_HASHES;
    this.maxRetainedRecentFills = opts.maxRetainedRecentFills ?? DEFAULT_MAX_RETAINED_RECENT_FILLS;

    for (const chain of SUPPORTED_CHAINS) {
      this.byChain.set(chain, { fillCount: 0, volumeMicroUsdc: 0n, totalFeeMicroUsdc: 0n });
    }

    if (opts.journalDir) {
      mkdirSync(opts.journalDir, { recursive: true, mode: 0o700 });
      this.statePath = join(opts.journalDir, "fee-ledger.json");
      const saved = readJsonSafe<PersistedFeeLedgerState>(this.statePath);
      if (saved && typeof saved === "object") {
        this.hydrate(saved);
      }
    }
  }

  private hydrate(saved: PersistedFeeLedgerState): void {
    if (Array.isArray(saved.seenFillHashes)) {
      for (const h of saved.seenFillHashes) {
        if (typeof h === "string" && h.length > 0 && !this.seenFillHashes.has(h)) {
          this.seenFillHashes.add(h);
          this.seenFillOrder.push(h);
        }
      }
    }

    if (saved.cumulative && typeof saved.cumulative === "object") {
      this.cumulative.fillCount = parseNonNegInt(saved.cumulative.fillCount);
      this.cumulative.volumeMicroUsdc = parseNonNegBigInt(saved.cumulative.volumeMicroUsdc);
      this.cumulative.totalFeeMicroUsdc = parseNonNegBigInt(saved.cumulative.totalFeeMicroUsdc);
      this.cumulative.protocolFeeMicroUsdc = parseNonNegBigInt(saved.cumulative.protocolFeeMicroUsdc);
      this.cumulative.terminalFeeMicroUsdc = parseNonNegBigInt(saved.cumulative.terminalFeeMicroUsdc);
      this.cumulative.kolShareMicroUsdc = parseNonNegBigInt(saved.cumulative.kolShareMicroUsdc);
      this.cumulative.partnerMarkupMicroUsdc = parseNonNegBigInt(saved.cumulative.partnerMarkupMicroUsdc);
    }

    if (saved.byChain && typeof saved.byChain === "object") {
      for (const [chain, row] of Object.entries(saved.byChain)) {
        if (!isSupportedChain(chain) || !row || typeof row !== "object") continue;
        this.byChain.set(chain, {
          fillCount: parseNonNegInt(row.fillCount),
          volumeMicroUsdc: parseNonNegBigInt(row.volumeMicroUsdc),
          totalFeeMicroUsdc: parseNonNegBigInt(row.totalFeeMicroUsdc),
        });
      }
    }

    if (saved.byKol && typeof saved.byKol === "object") {
      for (const [kolId, row] of Object.entries(saved.byKol)) {
        const cleanKol = kolId.trim();
        if (!cleanKol || !row || typeof row !== "object") continue;
        this.byKol.set(cleanKol, {
          fillCount: parseNonNegInt(row.fillCount),
          volumeMicroUsdc: parseNonNegBigInt(row.volumeMicroUsdc),
          accruedShareMicroUsdc: parseNonNegBigInt(row.accruedShareMicroUsdc),
        });
      }
    }

    if (saved.kolWeekly && typeof saved.kolWeekly === "object") {
      for (const [kolId, weeksObj] of Object.entries(saved.kolWeekly)) {
        const cleanKol = kolId.trim();
        if (!cleanKol || !weeksObj || typeof weeksObj !== "object") continue;
        const weekMap = new Map<string, KolWeekAccumulator>();
        for (const [weekIso, rec] of Object.entries(weeksObj)) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(weekIso) || !rec || typeof rec !== "object") continue;
          weekMap.set(weekIso, {
            feesMicroUsdc: parseNonNegBigInt(rec.feesMicroUsdc),
            shareMicroUsdc: parseNonNegBigInt(rec.shareMicroUsdc),
          });
        }
        if (weekMap.size > 0) this.kolWeekly.set(cleanKol, weekMap);
      }
    }

    if (saved.kolDaily && typeof saved.kolDaily === "object") {
      for (const [kolId, rec] of Object.entries(saved.kolDaily)) {
        const cleanKol = kolId.trim();
        if (!cleanKol || !rec || typeof rec !== "object" || typeof rec.dayIso !== "string") continue;
        this.kolDaily.set(cleanKol, {
          dayIso: rec.dayIso,
          shareMicroUsdc: parseNonNegBigInt(rec.shareMicroUsdc),
        });
      }
    }

    if (saved.byBuilder && typeof saved.byBuilder === "object") {
      for (const [builderCode, row] of Object.entries(saved.byBuilder)) {
        const cleanBuilder = builderCode.trim();
        if (!cleanBuilder || !row || typeof row !== "object") continue;
        this.byBuilder.set(cleanBuilder, {
          fillCount: parseNonNegInt(row.fillCount),
          volumeMicroUsdc: parseNonNegBigInt(row.volumeMicroUsdc),
          partnerMarkupMicroUsdc: parseNonNegBigInt(row.partnerMarkupMicroUsdc),
          protocolFeeMicroUsdc: parseNonNegBigInt(row.protocolFeeMicroUsdc),
        });
      }
    }

    if (Array.isArray(saved.recentFills)) {
      for (const row of saved.recentFills) {
        if (!row || typeof row !== "object") continue;
        if (typeof row.fillHash !== "string" || !row.fillHash) continue;
        if (typeof row.tsMs !== "number" || !Number.isFinite(row.tsMs)) continue;
        if (!isSupportedChain(row.chain)) continue;
        if (row.side !== "buy" && row.side !== "sell") continue;
        if (row.mode !== "terminal" && row.mode !== "partner_sdk" && row.mode !== "demo") continue;
        const cleanKol = typeof row.kolId === "string" && row.kolId.trim() ? row.kolId.trim() : undefined;
        const cleanBuilder =
          typeof row.builderCode === "string" && row.builderCode.trim() ? row.builderCode.trim() : undefined;
        this.recentFills.push({
          fillHash: row.fillHash,
          tsMs: row.tsMs,
          chain: row.chain,
          side: row.side,
          mode: row.mode,
          volumeMicroUsdc: parseNonNegBigInt(row.volumeMicroUsdc),
          totalFeeMicroUsdc: parseNonNegBigInt(row.totalFeeMicroUsdc),
          protocolFeeMicroUsdc: parseNonNegBigInt(row.protocolFeeMicroUsdc),
          terminalFeeMicroUsdc: parseNonNegBigInt(row.terminalFeeMicroUsdc),
          kolShareMicroUsdc: parseNonNegBigInt(row.kolShareMicroUsdc),
          partnerMarkupMicroUsdc: parseNonNegBigInt(row.partnerMarkupMicroUsdc),
          ...(cleanKol ? { kolId: cleanKol } : {}),
          ...(cleanBuilder ? { builderCode: cleanBuilder } : {}),
        });
      }
    }
  }

  private persist(): void {
    if (!this.statePath) return;
    const byChainObj: PersistedFeeLedgerState["byChain"] = {};
    for (const [chain, acc] of this.byChain.entries()) {
      byChainObj[chain] = {
        fillCount: acc.fillCount,
        volumeMicroUsdc: acc.volumeMicroUsdc.toString(),
        totalFeeMicroUsdc: acc.totalFeeMicroUsdc.toString(),
      };
    }

    const byKolObj: PersistedFeeLedgerState["byKol"] = {};
    for (const [kolId, acc] of this.byKol.entries()) {
      byKolObj[kolId] = {
        fillCount: acc.fillCount,
        volumeMicroUsdc: acc.volumeMicroUsdc.toString(),
        accruedShareMicroUsdc: acc.accruedShareMicroUsdc.toString(),
      };
    }

    const kolWeeklyObj: NonNullable<PersistedFeeLedgerState["kolWeekly"]> = {};
    for (const [kolId, weekMap] of this.kolWeekly.entries()) {
      const inner: Record<string, { feesMicroUsdc: string; shareMicroUsdc: string }> = {};
      for (const [weekIso, acc] of weekMap.entries()) {
        inner[weekIso] = {
          feesMicroUsdc: acc.feesMicroUsdc.toString(),
          shareMicroUsdc: acc.shareMicroUsdc.toString(),
        };
      }
      kolWeeklyObj[kolId] = inner;
    }

    const kolDailyObj: NonNullable<PersistedFeeLedgerState["kolDaily"]> = {};
    for (const [kolId, rec] of this.kolDaily.entries()) {
      kolDailyObj[kolId] = {
        dayIso: rec.dayIso,
        shareMicroUsdc: rec.shareMicroUsdc.toString(),
      };
    }

    const byBuilderObj: PersistedFeeLedgerState["byBuilder"] = {};
    for (const [builderCode, acc] of this.byBuilder.entries()) {
      byBuilderObj[builderCode] = {
        fillCount: acc.fillCount,
        volumeMicroUsdc: acc.volumeMicroUsdc.toString(),
        partnerMarkupMicroUsdc: acc.partnerMarkupMicroUsdc.toString(),
        protocolFeeMicroUsdc: acc.protocolFeeMicroUsdc.toString(),
      };
    }

    const payload: PersistedFeeLedgerState = {
      version: 1,
      seenFillHashes: this.seenFillOrder,
      cumulative: {
        fillCount: this.cumulative.fillCount,
        volumeMicroUsdc: this.cumulative.volumeMicroUsdc.toString(),
        totalFeeMicroUsdc: this.cumulative.totalFeeMicroUsdc.toString(),
        protocolFeeMicroUsdc: this.cumulative.protocolFeeMicroUsdc.toString(),
        terminalFeeMicroUsdc: this.cumulative.terminalFeeMicroUsdc.toString(),
        kolShareMicroUsdc: this.cumulative.kolShareMicroUsdc.toString(),
        partnerMarkupMicroUsdc: this.cumulative.partnerMarkupMicroUsdc.toString(),
      },
      byChain: byChainObj,
      byKol: byKolObj,
      kolWeekly: kolWeeklyObj,
      kolDaily: kolDailyObj,
      byBuilder: byBuilderObj,
      recentFills: this.recentFills.map((entry) => ({
        fillHash: entry.fillHash,
        tsMs: entry.tsMs,
        chain: entry.chain,
        side: entry.side,
        mode: entry.mode,
        volumeMicroUsdc: entry.volumeMicroUsdc.toString(),
        totalFeeMicroUsdc: entry.totalFeeMicroUsdc.toString(),
        protocolFeeMicroUsdc: entry.protocolFeeMicroUsdc.toString(),
        terminalFeeMicroUsdc: entry.terminalFeeMicroUsdc.toString(),
        kolShareMicroUsdc: entry.kolShareMicroUsdc.toString(),
        partnerMarkupMicroUsdc: entry.partnerMarkupMicroUsdc.toString(),
        ...(entry.kolId ? { kolId: entry.kolId } : {}),
        ...(entry.builderCode ? { builderCode: entry.builderCode } : {}),
      })),
    };

    atomicWriteJson(this.statePath, payload);
  }

  private hashFillId(fillId: string): string {
    return createHmac("sha256", this.hmacSecret).update(fillId).digest("hex");
  }

  /**
   * Idempotently records a filled trade's fee breakdown under `HMAC-SHA256(fillId)`.
   * Duplicate `fillId` calls return `{ recorded: false, fillHash }` without double-counting.
   */
  recordFill(input: RecordFillInput): RecordFillResult {
    const cleanFillId = typeof input.fillId === "string" ? input.fillId.trim() : "";
    if (!cleanFillId) {
      throw new Error("FeeLedger.recordFill requires a non-empty fillId");
    }
    if (!isSupportedChain(input.chain)) {
      throw new Error(`Unsupported chain in FeeLedger.recordFill: ${String(input.chain)}`);
    }

    const fillHash = this.hashFillId(cleanFillId);
    if (this.seenFillHashes.has(fillHash)) {
      return { recorded: false, fillHash };
    }

    const nowMs = input.nowMs ?? this.now();
    if (!Number.isFinite(nowMs)) {
      throw new Error("FeeLedger.recordFill requires a finite timestamp");
    }

    const volumeMicroUsdc = usdToMicroUsdc(input.volumeUsd);
    const protocolFeeMicroUsdc = input.fee.protocolFeeMicroUsdc ?? usdToMicroUsdc(input.fee.protocolFeeUsd);
    const terminalFeeMicroUsdc = input.fee.terminalFeeMicroUsdc ?? usdToMicroUsdc(input.fee.terminalFeeUsd);
    const kolShareMicroUsdc = input.fee.kolShareMicroUsdc ?? usdToMicroUsdc(input.fee.kolShareUsd);
    const partnerMarkupMicroUsdc = input.fee.partnerMarkupMicroUsdc ?? usdToMicroUsdc(input.fee.partnerMarkupUsd);
    const totalFeeMicroUsdc = input.fee.totalFeeMicroUsdc ?? usdToMicroUsdc(input.fee.totalFeeUsd);

    const bucketSum = protocolFeeMicroUsdc + terminalFeeMicroUsdc + kolShareMicroUsdc + partnerMarkupMicroUsdc;
    if (bucketSum !== totalFeeMicroUsdc) {
      throw new Error(
        `FeeLedger bucket sum mismatch: ${bucketSum} != totalFeeMicroUsdc ${totalFeeMicroUsdc}`,
      );
    }

    this.seenFillHashes.add(fillHash);
    this.seenFillOrder.push(fillHash);
    while (this.seenFillOrder.length > this.maxRetainedFillHashes) {
      const evicted = this.seenFillOrder.shift();
      if (evicted) this.seenFillHashes.delete(evicted);
    }

    this.cumulative.fillCount += 1;
    this.cumulative.volumeMicroUsdc += volumeMicroUsdc;
    this.cumulative.totalFeeMicroUsdc += totalFeeMicroUsdc;
    this.cumulative.protocolFeeMicroUsdc += protocolFeeMicroUsdc;
    this.cumulative.terminalFeeMicroUsdc += terminalFeeMicroUsdc;
    this.cumulative.kolShareMicroUsdc += kolShareMicroUsdc;
    this.cumulative.partnerMarkupMicroUsdc += partnerMarkupMicroUsdc;

    const chainAcc = this.byChain.get(input.chain) ?? { fillCount: 0, volumeMicroUsdc: 0n, totalFeeMicroUsdc: 0n };
    chainAcc.fillCount += 1;
    chainAcc.volumeMicroUsdc += volumeMicroUsdc;
    chainAcc.totalFeeMicroUsdc += totalFeeMicroUsdc;
    this.byChain.set(input.chain, chainAcc);

    const cleanKol = input.kolId?.trim() || undefined;
    if (cleanKol) {
      const kolAcc = this.byKol.get(cleanKol) ?? { fillCount: 0, volumeMicroUsdc: 0n, accruedShareMicroUsdc: 0n };
      kolAcc.fillCount += 1;
      kolAcc.volumeMicroUsdc += volumeMicroUsdc;
      kolAcc.accruedShareMicroUsdc += kolShareMicroUsdc;
      this.byKol.set(cleanKol, kolAcc);

      const weekIso = utcMondayIso(nowMs);
      let weekMap = this.kolWeekly.get(cleanKol);
      if (!weekMap) {
        weekMap = new Map<string, KolWeekAccumulator>();
        this.kolWeekly.set(cleanKol, weekMap);
      }
      const wAcc = weekMap.get(weekIso) ?? { feesMicroUsdc: 0n, shareMicroUsdc: 0n };
      wAcc.feesMicroUsdc += totalFeeMicroUsdc;
      wAcc.shareMicroUsdc += kolShareMicroUsdc;
      weekMap.set(weekIso, wAcc);
      if (weekMap.size > 26) {
        const sortedWeeks = [...weekMap.keys()].sort();
        while (sortedWeeks.length > 26) {
          const oldest = sortedWeeks.shift();
          if (oldest) weekMap.delete(oldest);
        }
      }

      const dayIso = utcDayIso(nowMs);
      const prevDaily = this.kolDaily.get(cleanKol);
      if (prevDaily && prevDaily.dayIso === dayIso) {
        prevDaily.shareMicroUsdc += kolShareMicroUsdc;
      } else {
        this.kolDaily.set(cleanKol, { dayIso, shareMicroUsdc: kolShareMicroUsdc });
      }
    }

    const cleanBuilder = input.builderCode?.trim() || undefined;
    if (cleanBuilder) {
      const bAcc = this.byBuilder.get(cleanBuilder) ?? {
        fillCount: 0,
        volumeMicroUsdc: 0n,
        partnerMarkupMicroUsdc: 0n,
        protocolFeeMicroUsdc: 0n,
      };
      bAcc.fillCount += 1;
      bAcc.volumeMicroUsdc += volumeMicroUsdc;
      bAcc.partnerMarkupMicroUsdc += partnerMarkupMicroUsdc;
      bAcc.protocolFeeMicroUsdc += protocolFeeMicroUsdc;
      this.byBuilder.set(cleanBuilder, bAcc);
    }

    this.recentFills.push({
      fillHash,
      tsMs: nowMs,
      chain: input.chain,
      side: input.side,
      mode: input.mode,
      volumeMicroUsdc,
      totalFeeMicroUsdc,
      protocolFeeMicroUsdc,
      terminalFeeMicroUsdc,
      kolShareMicroUsdc,
      partnerMarkupMicroUsdc,
      ...(cleanKol ? { kolId: cleanKol } : {}),
      ...(cleanBuilder ? { builderCode: cleanBuilder } : {}),
    });

    // Prune rolling-24h buffer strictly outside the 24h window relative to the newest timestamp.
    const cutoff = nowMs - ONE_DAY_MS;
    if (
      this.recentFills.length > this.maxRetainedRecentFills ||
      this.recentFills.some((e) => e.tsMs <= cutoff)
    ) {
      this.recentFills = this.recentFills.filter((e) => e.tsMs > cutoff);
      if (this.recentFills.length > this.maxRetainedRecentFills) {
        this.recentFills = this.recentFills.slice(-this.maxRetainedRecentFills);
      }
    }

    this.persist();
    return { recorded: true, fillHash };
  }

  /**
   * Returns a read-only founder telemetry snapshot (safe for `GET /v1/admin/telemetry`).
   * Contains cumulative + 24h rolling fee splits, per-chain volume, per-KOL accrued share,
   * and per-builderCode volume/markup with zero user PII.
   */
  getTelemetrySnapshot(nowMs = this.now()): FeeTelemetrySnapshot {
    const rolling = createEmptyTotals();
    const cutoff = nowMs - ONE_DAY_MS;

    for (const entry of this.recentFills) {
      if (entry.tsMs > cutoff && entry.tsMs <= nowMs) {
        rolling.fillCount += 1;
        rolling.volumeMicroUsdc += entry.volumeMicroUsdc;
        rolling.totalFeeMicroUsdc += entry.totalFeeMicroUsdc;
        rolling.protocolFeeMicroUsdc += entry.protocolFeeMicroUsdc;
        rolling.terminalFeeMicroUsdc += entry.terminalFeeMicroUsdc;
        rolling.kolShareMicroUsdc += entry.kolShareMicroUsdc;
        rolling.partnerMarkupMicroUsdc += entry.partnerMarkupMicroUsdc;
      }
    }

    const byChain = {} as Record<ChainId, ChainVolumeSnapshot>;
    for (const chain of SUPPORTED_CHAINS) {
      const acc = this.byChain.get(chain) ?? { fillCount: 0, volumeMicroUsdc: 0n, totalFeeMicroUsdc: 0n };
      byChain[chain] = {
        fillCount: acc.fillCount,
        volumeUsd: microUsdcToUsd(acc.volumeMicroUsdc),
        totalFeeUsd: microUsdcToUsd(acc.totalFeeMicroUsdc),
      };
    }

    const byKol: Record<string, KolTelemetrySnapshot> = {};
    for (const [kolId, acc] of this.byKol.entries()) {
      byKol[kolId] = {
        fillCount: acc.fillCount,
        volumeUsd: microUsdcToUsd(acc.volumeMicroUsdc),
        accruedShareUsd: microUsdcToUsd(acc.accruedShareMicroUsdc),
      };
    }

    const byBuilder: Record<string, BuilderTelemetrySnapshot> = {};
    for (const [builderCode, acc] of this.byBuilder.entries()) {
      byBuilder[builderCode] = {
        fillCount: acc.fillCount,
        volumeUsd: microUsdcToUsd(acc.volumeMicroUsdc),
        partnerMarkupUsd: microUsdcToUsd(acc.partnerMarkupMicroUsdc),
        protocolFeeUsd: microUsdcToUsd(acc.protocolFeeMicroUsdc),
      };
    }

    return {
      asOf: new Date(nowMs).toISOString(),
      cumulative: toTotalsSnapshot(this.cumulative),
      rolling24h: toTotalsSnapshot(rolling),
      byChain,
      byKol,
      byBuilder,
    };
  }

  /**
   * Returns 24 Monday-aligned UTC weeks of referral/KOL earnings + cumulative paid vs today's accrued payout.
   */
  getKolInviteEarnings(kolId: string, nowMs = this.now()): KolInviteEarningsSnapshot {
    const cleanKol = kolId.trim();
    const weekMap = cleanKol ? this.kolWeekly.get(cleanKol) : undefined;
    const totalAcc = cleanKol ? this.byKol.get(cleanKol) : undefined;
    const daily = cleanKol ? this.kolDaily.get(cleanKol) : undefined;
    const todayIso = utcDayIso(nowMs);

    const currentMondayIso = utcMondayIso(nowMs);
    const currentMondayMs = Date.parse(`${currentMondayIso}T00:00:00.000Z`);
    const WEEK_MS = 7 * ONE_DAY_MS;
    const weeks: KolInviteWeekBucket[] = [];
    for (let i = 23; i >= 0; i--) {
      const startIso = new Date(currentMondayMs - i * WEEK_MS).toISOString().slice(0, 10);
      const rec = weekMap?.get(startIso);
      weeks.push({
        startIso,
        feesCents: rec ? microUsdcToCents(rec.feesMicroUsdc) : 0,
        earnedCents: rec ? microUsdcToCents(rec.shareMicroUsdc) : 0,
      });
    }

    const totalShareMicro = totalAcc?.accruedShareMicroUsdc ?? 0n;
    const todayShareMicro = daily && daily.dayIso === todayIso ? daily.shareMicroUsdc : 0n;
    const paidMicro = totalShareMicro > todayShareMicro ? totalShareMicro - todayShareMicro : 0n;
    return {
      weeks,
      paidCents: microUsdcToCents(paidMicro),
      nextPayoutCents: microUsdcToCents(todayShareMicro),
    };
  }
}
