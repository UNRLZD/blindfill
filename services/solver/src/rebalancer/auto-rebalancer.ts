import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { SUPPORTED_CHAINS, type ChainId } from "@unrlzd/blindfill";
import { CHAIN_DEFAULTS, type RebalanceConfig } from "../config.js";
import { getLiveNativeUsdPrice, type NativeAsset } from "../executors/price-cache.js";
import { atomicWriteJson, readJsonSafe, type AsyncKeyedMutex } from "../fs-atomic.js";
import type { FloatLedger, FloatState } from "../ledger/float-ledger.js";
import {
  RebalancePreSubmitError,
  RebalanceTerminalError,
  type PreparedReverseRebalance,
  type RebalanceStatusCheckResult,
  type RebalanceToChainRequest,
  type RebalanceToChainResult,
  type ReverseRebalanceToUsdcRequest,
} from "../settlement/oneclick-far.js";

const ALL_CHAINS: readonly ChainId[] = SUPPORTED_CHAINS;
const MAX_EVENTS = 10;
const EXTENDED_FLOAT_UNCHANGED_COOLDOWN_MS = 15 * 60_000;
const FAILURE_BACKOFF_SCHEDULE_MS = [60_000, 180_000, 900_000] as const;
const TAU_1H_MS = 60 * 60_000;
const TAU_6H_MS = 6 * 60 * 60_000;
const ADAPTIVE_RECALC_INTERVAL_MS = 15 * 60_000;
const STALE_UNFUNDED_REVERSE_MS = 30 * 60_000;
const PRICE_CACHE_TTL_MS = 60_000;
const USDC_CACHE_TTL_MS = 15_000;

export type RebalanceDirection = "to_chain" | "to_usdc";

export interface RebalanceSettlementClient {
  getSolverPrivateUsdcBalance(usdcAssetId: string): Promise<bigint>;
  rebalanceToChain(req: RebalanceToChainRequest): Promise<RebalanceToChainResult>;
  prepareReverseRebalanceToUsdc?(req: ReverseRebalanceToUsdcRequest): Promise<PreparedReverseRebalance>;
  checkRebalanceStatus(depositAddress: string, timeoutMs?: number, startedAtMs?: number): Promise<RebalanceStatusCheckResult>;
}

export interface RebalanceExecutor {
  readonly chain: ChainId;
  getSolverAddress(): string;
  getFloatBalance(): Promise<bigint>;
  unwrapAllWnear?(): Promise<{ unwrappedYocto: bigint; txHash?: string }>;
  sendNativeToDeposit?(depositAddress: string, amountRaw: bigint): Promise<{ txHash: string }>;
}

export type RebalanceEventStatus = "ok" | "skipped" | "error";

export type RebalanceEventCode =
  | "ok"
  | "low_reserve"
  | "daily_cap"
  | "spread_rejected"
  | "timeout"
  | "upstream_error"
  | "float_unchanged";

/** Sanitized public-safe rebalance event exposed via `/healthz` (zero addresses, hashes, URLs, or raw error strings). */
export interface RebalanceEvent {
  readonly ts: string;
  readonly chain: ChainId;
  readonly amountUsd: number;
  readonly status: RebalanceEventStatus;
  readonly code: RebalanceEventCode;
  readonly direction?: RebalanceDirection;
}

/** Sanitized public-safe rebalancer status snapshot exposed via `/healthz`. */
export interface AutoRebalancerStatus {
  readonly enabled: boolean;
  readonly inFlightChain: ChainId | null;
  readonly dailyDay: string;
  readonly dailyUsedUsd: number;
  readonly dailyCapUsd: number;
  readonly lastEvents: readonly RebalanceEvent[];
}

export interface ChainFlowEwmaSnapshot {
  readonly ewma1hUsd: number;
  readonly ewma6hUsd: number;
  readonly volume1hUsd: number;
  readonly lastUpdatedMs: number;
}

/** Sanitized max instant ticket limits (integer USD, zero raw wallet balances or addresses). */
export interface InstantLimitsSnapshot {
  readonly maxInstantBuyUsd: Record<ChainId, number>;
  readonly maxInstantSellUsd: number;
}

export interface AutoRebalancerOptions {
  readonly config: RebalanceConfig;
  readonly usdcAssetId: string;
  readonly settlement: RebalanceSettlementClient;
  readonly ledger: FloatLedger;
  readonly executors: Partial<Record<ChainId, RebalanceExecutor>>;
  readonly isPaused: () => boolean;
  readonly journalDir?: string;
  readonly jupiterApiKey?: string;
  readonly getNativeUsdPrice?: (symbol: NativeAsset) => Promise<number>;
  readonly chainMutex?: AsyncKeyedMutex;
  readonly notifyDebounceMs?: number;
  readonly now?: () => number;
  readonly log?: (level: number, msg: string, fields?: Record<string, unknown>) => void;
}

export interface PendingRebalance {
  readonly depositAddress: string;
  readonly amountUsd: number;
  readonly startedAtMs: number;
  readonly preBalRaw?: string;
}

export interface PendingReverseRebalance {
  readonly depositAddress: string;
  readonly amountUsd: number;
  readonly amountNativeRaw: string;
  readonly startedAtMs: number;
  readonly preBalRaw?: string;
  readonly txHash?: string;
}

interface ChainFlowEwmaState {
  ewma1hUsd: number;
  ewma6hUsd: number;
  volume1hUsd: number;
  lastUpdatedMs: number;
}

interface PersistedRebalanceState {
  dailyDay: string;
  dailyUsedUsd: number;
  dailyReverseUsedUsd?: number;
  lastAttemptByChain: Partial<Record<ChainId, number>>;
  cooldownUntilByChain?: Partial<Record<ChainId, number>>;
  pendingByChain?: Partial<Record<ChainId, PendingRebalance>>;
  pendingReverseByChain?: Partial<Record<ChainId, PendingReverseRebalance>>;
  failureStreakByChain?: Partial<Record<ChainId, number>>;
}

function utcDayString(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function floorCents(n: number): number {
  return Math.floor(Math.max(0, n) * 100) / 100;
}

function roundUsd(n: number): number {
  return Number(Math.max(0, n).toFixed(4));
}

function redactUrls(text: string): string {
  return text.replace(/https?:\/\/\S+/gi, "[REDACTED_URL]");
}

function classifyErrorCode(err: unknown): RebalanceEventCode {
  const msg = err instanceof Error ? err.message : String(err);
  if (/timeout/i.test(msg)) return "timeout";
  if (/spread rejected|independent valuation|minAmountOut|quoteRequest|amountIn/i.test(msg)) {
    return "spread_rejected";
  }
  return "upstream_error";
}

function defaultLog(level: number, msg: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ t: new Date().toISOString(), level, svc: "blindfill-solver", msg, ...fields });
  if (level >= 40) console.warn(line);
  else console.log(line);
}

function sanitizeFinite(v: number, fallback: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, v));
}

function usdToNativeRaw(usd: number, nativeUsdPrice: number, decimals: number): bigint {
  const nativeAmt = usd / nativeUsdPrice;
  if (!Number.isFinite(nativeAmt) || nativeAmt <= 0) return 0n;
  const scale = Math.min(decimals, 8);
  const scaled = BigInt(Math.floor(nativeAmt * 10 ** scale));
  return scaled * 10n ** BigInt(decimals - scale);
}

function chainGasReserveRaw(chain: ChainId): bigint {
  if (chain === "solana") return 10_000n;
  if (chain === "near") return 50_000_000_000_000_000_000_000n; // 0.05 NEAR
  if (chain === "bnb") return 500_000_000_000_000n; // 0.0005 BNB
  return 100_000_000_000_000n; // 0.0001 ETH (Base / Robinhood)
}

/**
 * Adaptive Two-Way Hot-Float Rebalancer (v2):
 * - Forward refills (`to_chain`): Converts Solver private USDC (`CONFIDENTIAL_INTENTS`) into depleted
 *   destination-chain native floats via 1Click (~7-14s settlement).
 * - Reverse sweeps (`to_usdc`): Rotates excess native chain float accumulated during sell waves back
 *   into Solver private USDC (`CONFIDENTIAL_INTENTS`) with crash-safe `pendingReverseByChain` persistence
 *   before native deposit broadcast (zero duplicate broadcasts across crashes/restarts).
 * - Adaptive watermarks & rolling 1h + 6h EWMA net-flow tracker shifting per-chain targets every 15 min
 *   within `[minFloorUsd, 0.40 * totalFloatUsd]`.
 * - Instant debounced `notifyFill` triggers, fast 15s success cooldowns, and exponential failure backoff
 *   (`60s -> 180s -> 900s`).
 * - Sanitized `/healthz` snapshot & `computeInstantLimits` with zero wallet/address/threshold leaks.
 */
export class AutoRebalancer {
  private readonly enabled: boolean;
  private readonly pollMs: number;
  private readonly lowWatermarkUsd: number;
  private readonly targetUsd: number;
  private readonly minChunkUsd: number;
  private readonly maxChunkUsd: number;
  private readonly minSolverUsdcReserveUsd: number;
  private readonly cooldownMs: number;
  private readonly maxDailyUsd: number;

  private readonly adaptiveEnabled: boolean;
  private readonly reverseEnabled: boolean;
  private readonly highWatermarkRatio: number;
  private readonly lowWatermarkRatio: number;
  private readonly hasExplicitLowWatermarkRatio: boolean;
  private readonly usdcTargetReserveUsd: number;
  private readonly useAdaptiveCooldown: boolean;
  private readonly successCooldownMs: number;
  private readonly perChainTargetsUsd = new Map<ChainId, number>();
  private readonly dynamicTargetUsdByChain = new Map<ChainId, number>();

  private readonly usdcAssetId: string;
  private readonly settlement: RebalanceSettlementClient;
  private readonly ledger: FloatLedger;
  private readonly executors: Partial<Record<ChainId, RebalanceExecutor>>;
  private readonly isPaused: () => boolean;
  private readonly getNativeUsdPrice: (symbol: NativeAsset) => Promise<number>;
  private readonly chainMutex?: AsyncKeyedMutex;
  private readonly notifyDebounceMs: number;
  private readonly now: () => number;
  private readonly log: (level: number, msg: string, fields?: Record<string, unknown>) => void;
  private readonly statePath?: string;

  private dailyDay: string;
  private dailyUsedUsd = 0;
  private dailyReverseUsedUsd = 0;
  private readonly lastAttemptByChain = new Map<ChainId, number>();
  private readonly cooldownUntilByChain = new Map<ChainId, number>();
  private readonly failureStreakByChain = new Map<ChainId, number>();
  private readonly pendingByChain = new Map<ChainId, PendingRebalance>();
  private readonly pendingReverseByChain = new Map<ChainId, PendingReverseRebalance>();
  private readonly lastEvents: RebalanceEvent[] = [];

  private readonly flowEwmaByChain = new Map<ChainId, ChainFlowEwmaState>();
  private lastAdaptiveRecalcMs: number;
  private readonly lastPriceBySymbol = new Map<NativeAsset, { price: number; fetchedAtMs: number }>();
  private lastSolverUsdcUsd: number | null = null;
  private lastSolverUsdcFetchedAtMs = 0;
  private cachedInstantLimits: InstantLimitsSnapshot | null = null;
  private limitsRefreshInFlight: Promise<InstantLimitsSnapshot> | null = null;

  private inFlightChain: ChainId | null = null;
  private readonly pendingChains = new Set<ChainId>();
  private readonly debounceTimers = new Map<ChainId, ReturnType<typeof setTimeout>>();
  private drainPromise: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: AutoRebalancerOptions) {
    this.enabled = Boolean(opts.config.enabled);
    this.pollMs = sanitizeFinite(opts.config.pollMs, 45_000, 1_000, 3_600_000);
    this.lowWatermarkUsd = sanitizeFinite(opts.config.lowWatermarkUsd, 14, 0, 10_000);
    this.targetUsd = sanitizeFinite(opts.config.targetUsd, 28, 0, 10_000);
    this.minChunkUsd = sanitizeFinite(opts.config.minChunkUsd, 10, 1, 1_000);
    this.maxChunkUsd = Math.max(this.minChunkUsd, sanitizeFinite(opts.config.maxChunkUsd, 25, 1, 2_000));
    this.minSolverUsdcReserveUsd = sanitizeFinite(opts.config.minSolverUsdcReserveUsd, 12, 0, 10_000);
    this.cooldownMs = sanitizeFinite(opts.config.cooldownMs, 180_000, 0, 86_400_000);
    // Fail-closed to 0 if maxDailyUsd is non-finite
    this.maxDailyUsd = Number.isFinite(opts.config.maxDailyUsd)
      ? Math.min(10_000, Math.max(0, opts.config.maxDailyUsd))
      : 0;

    this.adaptiveEnabled = Boolean(opts.config.adaptiveEnabled);
    this.reverseEnabled = opts.config.reverseEnabled !== false;
    this.highWatermarkRatio = sanitizeFinite(opts.config.highWatermarkRatio ?? 1.55, 1.55, 1.1, 5.0);
    this.hasExplicitLowWatermarkRatio =
      opts.config.lowWatermarkRatio !== undefined && Number.isFinite(opts.config.lowWatermarkRatio);
    this.lowWatermarkRatio = sanitizeFinite(opts.config.lowWatermarkRatio ?? 0.55, 0.55, 0.1, 0.95);
    this.usdcTargetReserveUsd = sanitizeFinite(
      opts.config.usdcTargetReserveUsd ?? this.minSolverUsdcReserveUsd * 2,
      this.minSolverUsdcReserveUsd * 2,
      this.minSolverUsdcReserveUsd,
      50_000,
    );
    this.useAdaptiveCooldown = Boolean(this.adaptiveEnabled || opts.config.successCooldownMs !== undefined);
    this.successCooldownMs = this.useAdaptiveCooldown
      ? sanitizeFinite(opts.config.successCooldownMs ?? 15_000, 15_000, 0, 86_400_000)
      : this.cooldownMs;

    if (opts.config.perChainTargetsUsd) {
      for (const chain of ALL_CHAINS) {
        const t = opts.config.perChainTargetsUsd[chain];
        if (typeof t === "number" && Number.isFinite(t) && t > 0) {
          this.perChainTargetsUsd.set(chain, Math.min(10_000, Math.max(1, t)));
        }
      }
    }

    this.usdcAssetId = opts.usdcAssetId;
    this.settlement = opts.settlement;
    this.ledger = opts.ledger;
    this.executors = opts.executors;
    this.isPaused = opts.isPaused;
    this.getNativeUsdPrice = opts.getNativeUsdPrice ?? ((sym) => getLiveNativeUsdPrice(sym, opts.jupiterApiKey));
    this.chainMutex = opts.chainMutex;
    this.notifyDebounceMs = sanitizeFinite(opts.notifyDebounceMs ?? 50, 50, 0, 5_000);
    this.now = opts.now ?? (() => Date.now());
    this.log = opts.log ?? defaultLog;

    const nowMs = this.now();
    this.dailyDay = utcDayString(nowMs);
    this.lastAdaptiveRecalcMs = nowMs;

    if (opts.journalDir) {
      mkdirSync(opts.journalDir, { recursive: true, mode: 0o700 });
      this.statePath = join(opts.journalDir, "rebalance-state.json");
      const saved = readJsonSafe<PersistedRebalanceState>(this.statePath);
      if (saved && typeof saved === "object") {
        if (typeof saved.dailyDay === "string" && saved.dailyDay === this.dailyDay) {
          if (typeof saved.dailyUsedUsd === "number" && Number.isFinite(saved.dailyUsedUsd) && saved.dailyUsedUsd >= 0) {
            this.dailyUsedUsd = roundUsd(saved.dailyUsedUsd);
          }
          if (
            typeof saved.dailyReverseUsedUsd === "number" &&
            Number.isFinite(saved.dailyReverseUsedUsd) &&
            saved.dailyReverseUsedUsd >= 0
          ) {
            this.dailyReverseUsedUsd = roundUsd(saved.dailyReverseUsedUsd);
          }
        }
        const savedCooldowns =
          saved.cooldownUntilByChain && typeof saved.cooldownUntilByChain === "object"
            ? saved.cooldownUntilByChain
            : undefined;
        if (saved.lastAttemptByChain && typeof saved.lastAttemptByChain === "object") {
          for (const chain of ALL_CHAINS) {
            const ts = saved.lastAttemptByChain[chain];
            if (typeof ts === "number" && Number.isFinite(ts) && ts > 0 && ts <= nowMs + 60_000) {
              this.lastAttemptByChain.set(chain, ts);
              // Legacy state files without cooldownUntilByChain synthesize cooldown from lastAttempt + cooldownMs
              if (savedCooldowns?.[chain] === undefined) {
                this.cooldownUntilByChain.set(chain, ts + this.cooldownMs);
              }
            }
          }
        }
        if (savedCooldowns) {
          for (const chain of ALL_CHAINS) {
            const until = savedCooldowns[chain];
            if (typeof until === "number" && Number.isFinite(until) && until > 0 && until <= nowMs + 86_400_000) {
              const prev = this.cooldownUntilByChain.get(chain) ?? 0;
              this.cooldownUntilByChain.set(chain, Math.max(prev, until));
            }
          }
        }
        if (saved.failureStreakByChain && typeof saved.failureStreakByChain === "object") {
          for (const chain of ALL_CHAINS) {
            const streak = saved.failureStreakByChain[chain];
            if (typeof streak === "number" && Number.isInteger(streak) && streak > 0 && streak <= 100) {
              this.failureStreakByChain.set(chain, streak);
            }
          }
        }
        if (saved.pendingByChain && typeof saved.pendingByChain === "object") {
          for (const chain of ALL_CHAINS) {
            const p = saved.pendingByChain[chain];
            if (
              p &&
              typeof p === "object" &&
              typeof p.depositAddress === "string" &&
              p.depositAddress.trim().length > 0 &&
              typeof p.amountUsd === "number" &&
              Number.isFinite(p.amountUsd) &&
              p.amountUsd > 0 &&
              typeof p.startedAtMs === "number" &&
              Number.isFinite(p.startedAtMs) &&
              p.startedAtMs > 0
            ) {
              this.pendingByChain.set(chain, {
                depositAddress: p.depositAddress.trim(),
                amountUsd: roundUsd(p.amountUsd),
                startedAtMs: p.startedAtMs,
                ...(typeof p.preBalRaw === "string" && /^\d+$/.test(p.preBalRaw) ? { preBalRaw: p.preBalRaw } : {}),
              });
            }
          }
        }
        if (saved.pendingReverseByChain && typeof saved.pendingReverseByChain === "object") {
          for (const chain of ALL_CHAINS) {
            const p = saved.pendingReverseByChain[chain];
            if (
              p &&
              typeof p === "object" &&
              typeof p.depositAddress === "string" &&
              p.depositAddress.trim().length > 0 &&
              typeof p.amountUsd === "number" &&
              Number.isFinite(p.amountUsd) &&
              p.amountUsd > 0 &&
              typeof p.amountNativeRaw === "string" &&
              /^[1-9]\d*$/.test(p.amountNativeRaw) &&
              typeof p.startedAtMs === "number" &&
              Number.isFinite(p.startedAtMs) &&
              p.startedAtMs > 0
            ) {
              this.pendingReverseByChain.set(chain, {
                depositAddress: p.depositAddress.trim(),
                amountUsd: roundUsd(p.amountUsd),
                amountNativeRaw: p.amountNativeRaw,
                startedAtMs: p.startedAtMs,
                ...(typeof p.preBalRaw === "string" && /^\d+$/.test(p.preBalRaw) ? { preBalRaw: p.preBalRaw } : {}),
                ...(typeof p.txHash === "string" && p.txHash.trim().length > 0 ? { txHash: p.txHash.trim() } : {}),
              });
            }
          }
        }
      }
    }
  }

  private persistState(): void {
    if (!this.statePath) return;
    const lastAttemptByChain: Partial<Record<ChainId, number>> = {};
    for (const [chain, ts] of this.lastAttemptByChain.entries()) {
      lastAttemptByChain[chain] = ts;
    }
    const cooldownUntilByChain: Partial<Record<ChainId, number>> = {};
    for (const [chain, until] of this.cooldownUntilByChain.entries()) {
      cooldownUntilByChain[chain] = until;
    }
    const failureStreakByChain: Partial<Record<ChainId, number>> = {};
    for (const [chain, streak] of this.failureStreakByChain.entries()) {
      if (streak > 0) failureStreakByChain[chain] = streak;
    }
    const pendingByChain: Partial<Record<ChainId, PendingRebalance>> = {};
    for (const [chain, p] of this.pendingByChain.entries()) {
      pendingByChain[chain] = p;
    }
    const pendingReverseByChain: Partial<Record<ChainId, PendingReverseRebalance>> = {};
    for (const [chain, p] of this.pendingReverseByChain.entries()) {
      pendingReverseByChain[chain] = p;
    }
    atomicWriteJson(this.statePath, {
      dailyDay: this.dailyDay,
      dailyUsedUsd: this.dailyUsedUsd,
      dailyReverseUsedUsd: this.dailyReverseUsedUsd,
      lastAttemptByChain,
      cooldownUntilByChain,
      failureStreakByChain,
      pendingByChain,
      pendingReverseByChain,
    } satisfies PersistedRebalanceState);
  }

  private syncUtcDay(nowMs: number, persistOnRollover: boolean): void {
    const today = utcDayString(nowMs);
    if (this.dailyDay !== today) {
      this.dailyDay = today;
      this.dailyUsedUsd = 0;
      this.dailyReverseUsedUsd = 0;
      if (persistOnRollover) this.persistState();
    }
  }

  private pushEvent(ev: RebalanceEvent): void {
    this.lastEvents.push(ev);
    if (this.lastEvents.length > MAX_EVENTS) {
      this.lastEvents.shift();
    }
  }

  private runOnChain<T>(chain: ChainId, fn: () => Promise<T>): Promise<T> {
    return this.chainMutex ? this.chainMutex.runExclusive(chain, fn) : fn();
  }

  private computeFailureBackoffMs(streak: number): number {
    if (!this.useAdaptiveCooldown) return this.cooldownMs;
    const idx = Math.min(Math.max(0, streak - 1), FAILURE_BACKOFF_SCHEDULE_MS.length - 1);
    return FAILURE_BACKOFF_SCHEDULE_MS[idx]!;
  }

  private recordAttemptOutcome(chain: ChainId, outcome: "success" | "failure" | "float_unchanged"): void {
    const finishedAt = this.now();
    this.lastAttemptByChain.set(chain, finishedAt);
    if (outcome === "success") {
      this.failureStreakByChain.set(chain, 0);
      this.cooldownUntilByChain.set(chain, finishedAt + this.successCooldownMs);
    } else if (outcome === "float_unchanged") {
      const nextStreak = (this.failureStreakByChain.get(chain) ?? 0) + 1;
      this.failureStreakByChain.set(chain, nextStreak);
      const backoff = this.computeFailureBackoffMs(nextStreak);
      this.cooldownUntilByChain.set(chain, finishedAt + Math.max(backoff, EXTENDED_FLOAT_UNCHANGED_COOLDOWN_MS));
    } else {
      const nextStreak = (this.failureStreakByChain.get(chain) ?? 0) + 1;
      this.failureStreakByChain.set(chain, nextStreak);
      const backoff = this.computeFailureBackoffMs(nextStreak);
      this.cooldownUntilByChain.set(chain, finishedAt + backoff);
    }
    this.persistState();
  }

  private async fetchNativePriceCached(symbol: NativeAsset, maxAgeMs = 0): Promise<number> {
    const nowMs = this.now();
    const cached = this.lastPriceBySymbol.get(symbol);
    if (maxAgeMs > 0 && cached && nowMs - cached.fetchedAtMs <= maxAgeMs) {
      return cached.price;
    }
    const price = await this.getNativeUsdPrice(symbol);
    if (Number.isFinite(price) && price > 0) {
      this.lastPriceBySymbol.set(symbol, { price, fetchedAtMs: nowMs });
    }
    return price;
  }

  private async fetchSolverUsdcRaw(useCache = false): Promise<bigint> {
    const nowMs = this.now();
    if (
      useCache &&
      this.lastSolverUsdcUsd !== null &&
      this.lastSolverUsdcFetchedAtMs > 0 &&
      nowMs - this.lastSolverUsdcFetchedAtMs <= USDC_CACHE_TTL_MS
    ) {
      return BigInt(Math.round(this.lastSolverUsdcUsd * 1_000_000));
    }
    const raw = await this.settlement.getSolverPrivateUsdcBalance(this.usdcAssetId);
    this.lastSolverUsdcUsd = Number(raw) / 1_000_000;
    this.lastSolverUsdcFetchedAtMs = nowMs;
    return raw;
  }

  private invalidateSolverUsdcCache(): void {
    this.lastSolverUsdcFetchedAtMs = 0;
  }

  start(): void {
    if (!this.enabled || this.timer) return;
    this.timer = setInterval(() => {
      void this.triggerCheck().catch(() => {});
    }, this.pollMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
  }

  /**
   * Records a settled user fill into the rolling 1h + 6h EWMA net-flow tracker.
   * Buys consume destination native float (`+usd` demand); sells add native float (`-usd` surplus).
   */
  recordFill(chain: ChainId, side: "buy" | "sell", usd: number): void {
    if (!Number.isFinite(usd) || usd <= 0) return;
    const nowMs = this.now();
    const prev = this.flowEwmaByChain.get(chain);
    const signedUsd = side === "buy" ? usd : -usd;
    if (!prev) {
      this.flowEwmaByChain.set(chain, {
        ewma1hUsd: signedUsd,
        ewma6hUsd: signedUsd,
        volume1hUsd: usd,
        lastUpdatedMs: nowMs,
      });
      return;
    }
    const dt = Math.max(0, nowMs - prev.lastUpdatedMs);
    const decay1h = Math.exp(-dt / TAU_1H_MS);
    const decay6h = Math.exp(-dt / TAU_6H_MS);
    prev.ewma1hUsd = prev.ewma1hUsd * decay1h + signedUsd;
    prev.ewma6hUsd = prev.ewma6hUsd * decay6h + signedUsd;
    prev.volume1hUsd = prev.volume1hUsd * decay1h + usd;
    prev.lastUpdatedMs = nowMs;
  }

  /**
   * Records EWMA fill velocity AND schedules an immediate non-blocking debounced check for `chain`
   * (respecting `inFlightChain` so concurrent fills never spawn duplicate rebalance runs).
   */
  notifyFill(chain: ChainId, side: "buy" | "sell", usd: number): void {
    this.recordFill(chain, side, usd);
    if (!this.enabled) return;
    if (this.inFlightChain === chain) return;
    if (this.debounceTimers.has(chain)) return;
    const handle = setTimeout(() => {
      this.debounceTimers.delete(chain);
      if (this.enabled && this.inFlightChain !== chain) {
        void this.triggerCheck(chain).catch(() => {});
      }
    }, this.notifyDebounceMs);
    handle.unref?.();
    this.debounceTimers.set(chain, handle);
  }

  /** Returns the time-decayed 1h & 6h EWMA net-flow snapshot for `chain` as of `now()`. */
  getChainFlowEwma(chain: ChainId): ChainFlowEwmaSnapshot {
    const nowMs = this.now();
    const st = this.flowEwmaByChain.get(chain);
    if (!st) {
      return { ewma1hUsd: 0, ewma6hUsd: 0, volume1hUsd: 0, lastUpdatedMs: nowMs };
    }
    const dt = Math.max(0, nowMs - st.lastUpdatedMs);
    const decay1h = Math.exp(-dt / TAU_1H_MS);
    const decay6h = Math.exp(-dt / TAU_6H_MS);
    return {
      ewma1hUsd: Number((st.ewma1hUsd * decay1h).toFixed(4)),
      ewma6hUsd: Number((st.ewma6hUsd * decay6h).toFixed(4)),
      volume1hUsd: Number((st.volume1hUsd * decay1h).toFixed(4)),
      lastUpdatedMs: st.lastUpdatedMs,
    };
  }

  /** Returns the current effective USD target for `chain` (dynamic if `adaptiveEnabled`, else static/override). */
  getEffectiveTargetUsd(chain: ChainId): number {
    if (this.adaptiveEnabled) {
      const dyn = this.dynamicTargetUsdByChain.get(chain);
      if (dyn !== undefined) return dyn;
    }
    return this.perChainTargetsUsd.get(chain) ?? this.targetUsd;
  }

  private getEffectiveLowWatermarkUsd(chain: ChainId): number {
    if (this.adaptiveEnabled || this.hasExplicitLowWatermarkRatio || this.perChainTargetsUsd.has(chain)) {
      return this.getEffectiveTargetUsd(chain) * this.lowWatermarkRatio;
    }
    return this.lowWatermarkUsd;
  }

  private computeEffectiveMaxChunkUsd(chainTargetUsd: number): number {
    if (this.adaptiveEnabled) {
      return Math.max(this.minChunkUsd, Math.min(this.maxChunkUsd, chainTargetUsd * 0.5));
    }
    return this.maxChunkUsd;
  }

  /**
   * Shifts dynamic per-chain `targetUsd` every 15 minutes based on blended 1h + 6h EWMA net flow,
   * clamped strictly inside `[minFloorUsd, 0.40 * totalFloatUsd]`.
   */
  async recalculateAdaptiveTargets(force = false): Promise<void> {
    if (!this.adaptiveEnabled) return;
    const nowMs = this.now();
    if (!force && nowMs - this.lastAdaptiveRecalcMs < ADAPTIVE_RECALC_INTERVAL_MS) return;

    const prices = new Map<ChainId, number>();
    let totalChainFloatUsd = 0;

    for (const chain of ALL_CHAINS) {
      const defaults = CHAIN_DEFAULTS[chain];
      const sym = defaults.nativeSymbol as NativeAsset;
      let price = 0;
      try {
        price = await this.fetchNativePriceCached(sym, PRICE_CACHE_TTL_MS);
      } catch {
        price = this.lastPriceBySymbol.get(sym)?.price ?? 0;
      }
      if (Number.isFinite(price) && price > 0) {
        prices.set(chain, price);
        const st = this.ledger.getChainState(chain);
        if (st) {
          totalChainFloatUsd += (Number(st.availableRaw) / 10 ** defaults.nativeDecimals) * price;
        }
      }
    }

    let solverUsdcUsd = this.lastSolverUsdcUsd ?? 0;
    try {
      const raw = await this.fetchSolverUsdcRaw(true);
      solverUsdcUsd = Number(raw) / 1_000_000;
    } catch {
      // Fall back to last known solver USDC balance if RPC temporarily unavailable
    }

    const totalFloatUsd = totalChainFloatUsd + Math.max(0, solverUsdcUsd);
    this.lastAdaptiveRecalcMs = nowMs;
    if (!Number.isFinite(totalFloatUsd) || totalFloatUsd <= 0) return;

    const maxBoundUsd = 0.4 * totalFloatUsd;
    const updatedTargets: Partial<Record<ChainId, number>> = {};

    for (const chain of ALL_CHAINS) {
      const price = prices.get(chain);
      if (!price || price <= 0) continue;
      const defaults = CHAIN_DEFAULTS[chain];
      const st = this.ledger.getChainState(chain);
      const minFloorRaw = st?.minFloorRaw ?? defaults.minFloorRaw;
      const minFloorUsd = (Number(minFloorRaw) / 10 ** defaults.nativeDecimals) * price;

      const ewma = this.getChainFlowEwma(chain);
      const blendedNetUsd = 0.65 * ewma.ewma1hUsd + 0.35 * (ewma.ewma6hUsd / 6);
      const baseTarget = this.perChainTargetsUsd.get(chain) ?? this.targetUsd;
      const candidate = baseTarget + blendedNetUsd * 0.5;
      // Preserve buy capacity during sell waves by flooring at max(minFloorUsd, 50% of baseTarget) within 40% total float.
      const effectiveFloorUsd = Math.max(minFloorUsd, Math.min(maxBoundUsd, baseTarget * 0.5));
      const clamped =
        maxBoundUsd >= effectiveFloorUsd
          ? Math.min(maxBoundUsd, Math.max(effectiveFloorUsd, candidate))
          : minFloorUsd;
      const rounded = roundUsd(clamped);
      this.dynamicTargetUsdByChain.set(chain, rounded);
      updatedTargets[chain] = rounded;
    }

    this.log(30, "rebalance_adaptive_targets_updated", {
      totalFloatUsd: roundUsd(totalFloatUsd),
      maxChainTargetCapUsd: roundUsd(maxBoundUsd),
      targetsUsd: updatedTargets,
    });
  }

  /**
   * Computes sanitized max instant buy/sell ticket limits (`Math.min(betaPerTxCapUsd, Math.floor(freeFloatUsd * 0.70))`)
   * without leaking raw wallet balances, addresses, or internal watermarks.
   */
  async computeInstantLimits(betaPerTxCapUsd: number): Promise<InstantLimitsSnapshot> {
    const cap = Number.isFinite(betaPerTxCapUsd) && betaPerTxCapUsd > 0 ? Math.floor(betaPerTxCapUsd) : 0;
    const paused = this.isPaused();
    const maxInstantBuyUsd = {} as Record<ChainId, number>;

    for (const chain of ALL_CHAINS) {
      if (paused || cap <= 0) {
        maxInstantBuyUsd[chain] = 0;
        continue;
      }
      const state = this.ledger.getChainState(chain);
      if (!state || state.paused) {
        maxInstantBuyUsd[chain] = 0;
        continue;
      }
      const freeRaw = state.availableRaw > state.reservedRaw ? state.availableRaw - state.reservedRaw : 0n;
      const spendableRaw = freeRaw > state.minFloorRaw ? freeRaw - state.minFloorRaw : 0n;
      if (spendableRaw <= 0n) {
        maxInstantBuyUsd[chain] = 0;
        continue;
      }
      const defaults = CHAIN_DEFAULTS[chain];
      const sym = defaults.nativeSymbol as NativeAsset;
      let price = 0;
      try {
        price = await this.fetchNativePriceCached(sym, PRICE_CACHE_TTL_MS);
      } catch {
        price = this.lastPriceBySymbol.get(sym)?.price ?? 0;
      }
      if (!Number.isFinite(price) || price <= 0) {
        maxInstantBuyUsd[chain] = 0;
        continue;
      }
      const freeFloatUsd = (Number(spendableRaw) / 10 ** defaults.nativeDecimals) * price;
      maxInstantBuyUsd[chain] = Number.isFinite(freeFloatUsd)
        ? Math.max(0, Math.min(cap, Math.floor(freeFloatUsd * 0.7)))
        : 0;
    }

    let maxInstantSellUsd = 0;
    if (!paused && cap > 0) {
      let solverUsdcUsd = this.lastSolverUsdcUsd ?? 0;
      try {
        const raw = await this.fetchSolverUsdcRaw(true);
        solverUsdcUsd = Number(raw) / 1_000_000;
      } catch {
        // Fall back to cached solver USDC balance
      }
      if (Number.isFinite(solverUsdcUsd) && solverUsdcUsd > 0) {
        maxInstantSellUsd = Math.max(0, Math.min(cap, Math.floor(solverUsdcUsd * 0.7)));
      }
    }

    const snap: InstantLimitsSnapshot = { maxInstantBuyUsd, maxInstantSellUsd };
    this.cachedInstantLimits = snap;
    return snap;
  }

  /** Synchronous non-blocking read of the background-refreshed instant limits cache (safe for `/healthz`). */
  getCachedInstantLimits(betaPerTxCapUsd: number): InstantLimitsSnapshot | null {
    if (!this.cachedInstantLimits) return null;
    const cap = Number.isFinite(betaPerTxCapUsd) && betaPerTxCapUsd > 0 ? Math.floor(betaPerTxCapUsd) : 0;
    const paused = this.isPaused();
    const maxInstantBuyUsd = {} as Record<ChainId, number>;
    for (const chain of ALL_CHAINS) {
      maxInstantBuyUsd[chain] = paused ? 0 : Math.min(cap, this.cachedInstantLimits.maxInstantBuyUsd[chain] ?? 0);
    }
    return {
      maxInstantBuyUsd,
      maxInstantSellUsd: paused ? 0 : Math.min(cap, this.cachedInstantLimits.maxInstantSellUsd),
    };
  }

  /** Single-flight background refresh for `/healthz` instant limits cache (never called directly from HTTP `/healthz`). */
  refreshInstantLimitsCache(betaPerTxCapUsd: number): Promise<InstantLimitsSnapshot> {
    if (this.limitsRefreshInFlight) return this.limitsRefreshInFlight;
    this.limitsRefreshInFlight = this.computeInstantLimits(betaPerTxCapUsd).finally(() => {
      this.limitsRefreshInFlight = null;
    });
    return this.limitsRefreshInFlight;
  }

  /** Sanitized public status for `/healthz` — contains zero addresses, hashes, URLs, or threshold values. */
  getStatus(): AutoRebalancerStatus {
    this.syncUtcDay(this.now(), false);
    return {
      enabled: this.enabled,
      inFlightChain: this.inFlightChain,
      dailyDay: this.dailyDay,
      dailyUsedUsd: this.dailyUsedUsd,
      dailyCapUsd: this.maxDailyUsd,
      lastEvents: [...this.lastEvents],
    };
  }

  /**
   * Triggers a non-blocking (or awaitable) float check for one chain or all configured chains.
   * Enforces single-flight coalescing per chain and strict global serialization across all chains.
   */
  triggerCheck(chain?: ChainId): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    const targets = chain ? [chain] : ALL_CHAINS;
    for (const c of targets) {
      if (this.inFlightChain === c) continue;
      this.pendingChains.add(c);
    }
    if (!this.drainPromise) {
      this.drainPromise = this.drainQueue();
    }
    return this.drainPromise;
  }

  private async drainQueue(): Promise<void> {
    try {
      while (this.pendingChains.size > 0) {
        const next = this.pendingChains.values().next().value as ChainId | undefined;
        if (!next) break;
        this.pendingChains.delete(next);
        this.inFlightChain = next;
        try {
          await this.checkChain(next);
        } finally {
          this.inFlightChain = null;
        }
      }
    } finally {
      this.drainPromise = null;
    }
  }

  private async refreshChainFloat(chain: ChainId, executor: RebalanceExecutor): Promise<bigint | undefined> {
    const defaults = CHAIN_DEFAULTS[chain];
    try {
      let freshRaw: bigint | undefined;
      await this.runOnChain(chain, async () => {
        const bal = await executor.getFloatBalance();
        const minFloorRaw = this.ledger.getChainState(chain)?.minFloorRaw ?? defaults.minFloorRaw;
        this.ledger.setChainFloat(chain, bal, minFloorRaw);
        freshRaw = bal;
      });
      return freshRaw;
    } catch (e) {
      this.log(40, "rebalance_post_refresh_failed", {
        chain,
        err: redactUrls((e as Error).message),
      });
      return undefined;
    }
  }

  private async finalizeSuccessfulDelivery(
    chain: ChainId,
    executor: RebalanceExecutor,
    preBalRaw: bigint | undefined,
    amountUsd: number,
    meta: {
      readonly depositAddress: string;
      readonly intentHash?: string;
      readonly amountInUsdcUsd?: number;
      readonly amountOutFormatted?: string;
      readonly amountOutUsd?: number;
      readonly settlementMs: number;
      readonly destTxHashes: readonly string[];
    },
  ): Promise<"success" | "float_unchanged"> {
    const defaults = CHAIN_DEFAULTS[chain];
    let unwrappedWnearYocto: string | undefined;
    let postBalRaw: bigint | undefined;

    // Serialize unwrap + balance read + ledger update inside chainMutex on ALL 5 chains
    // so concurrent buys/sells can never be overwritten with stale float!
    try {
      await this.runOnChain(chain, async () => {
        if (chain === "near" && executor.unwrapAllWnear) {
          try {
            const unwrapRes = await executor.unwrapAllWnear();
            if (unwrapRes.unwrappedYocto > 0n) {
              unwrappedWnearYocto = unwrapRes.unwrappedYocto.toString();
            }
          } catch (e) {
            this.log(40, "rebalance_wnear_unwrap_failed", {
              chain,
              depositAddress: meta.depositAddress,
              err: redactUrls((e as Error).message),
            });
          }
        }
        const freshRaw = await executor.getFloatBalance();
        const minFloorRaw = this.ledger.getChainState(chain)?.minFloorRaw ?? defaults.minFloorRaw;
        this.ledger.setChainFloat(chain, freshRaw, minFloorRaw);
        postBalRaw = freshRaw;
      });
    } catch (e) {
      this.log(40, "rebalance_post_refresh_failed", {
        chain,
        depositAddress: meta.depositAddress,
        err: redactUrls((e as Error).message),
      });
    }

    this.invalidateSolverUsdcCache();

    if (preBalRaw !== undefined && postBalRaw !== undefined && postBalRaw <= preBalRaw) {
      this.log(50, "rebalance_float_unchanged", {
        chain,
        amountUsd,
        depositAddress: meta.depositAddress,
        intentHash: meta.intentHash,
        destTxHashes: meta.destTxHashes,
        preBalRaw: preBalRaw.toString(),
        postBalRaw: postBalRaw.toString(),
        extendedCooldownMs: EXTENDED_FLOAT_UNCHANGED_COOLDOWN_MS,
      });
      this.pushEvent({
        ts: new Date(this.now()).toISOString(),
        chain,
        amountUsd,
        status: "error",
        code: "float_unchanged",
      });
      return "float_unchanged";
    }

    this.log(30, "rebalance_succeeded", {
      chain,
      chunkUsd: amountUsd,
      ...(meta.amountInUsdcUsd !== undefined ? { amountInUsdcUsd: meta.amountInUsdcUsd } : {}),
      ...(meta.amountOutFormatted !== undefined ? { amountOutFormatted: meta.amountOutFormatted } : {}),
      ...(meta.amountOutUsd !== undefined ? { amountOutUsd: meta.amountOutUsd } : {}),
      settlementMs: meta.settlementMs,
      depositAddress: meta.depositAddress,
      ...(meta.intentHash ? { intentHash: meta.intentHash } : {}),
      destTxHashes: meta.destTxHashes,
      dailyDay: this.dailyDay,
      dailyUsedUsd: this.dailyUsedUsd,
      ...(postBalRaw !== undefined ? { freshFloatRaw: postBalRaw.toString() } : {}),
      ...(unwrappedWnearYocto ? { unwrappedWnearYocto } : {}),
    });

    this.pushEvent({
      ts: new Date(this.now()).toISOString(),
      chain,
      amountUsd,
      status: "ok",
      code: "ok",
    });
    return "success";
  }

  private async reconcilePendingChain(
    chain: ChainId,
    executor: RebalanceExecutor,
    pending: PendingRebalance,
  ): Promise<void> {
    let statusRes: RebalanceStatusCheckResult;
    try {
      statusRes = await this.settlement.checkRebalanceStatus(pending.depositAddress, 3_000, pending.startedAtMs);
    } catch (e) {
      this.log(40, "rebalance_pending_status_error", {
        chain,
        depositAddress: pending.depositAddress,
        err: redactUrls((e as Error).message),
      });
      return;
    }

    if (statusRes.status === "PENDING") {
      this.log(30, "rebalance_pending_still_inflight", {
        chain,
        depositAddress: pending.depositAddress,
        amountUsd: pending.amountUsd,
      });
      return;
    }

    let outcome: "success" | "failure" | "float_unchanged" = "failure";
    try {
      this.pendingByChain.delete(chain);
      this.persistState();

      if (statusRes.status === "SUCCESS") {
        const preBalRaw = pending.preBalRaw ? BigInt(pending.preBalRaw) : undefined;
        outcome = await this.finalizeSuccessfulDelivery(chain, executor, preBalRaw, pending.amountUsd, {
          depositAddress: pending.depositAddress,
          intentHash: statusRes.intentHash,
          settlementMs: statusRes.settlementMs,
          destTxHashes: statusRes.destTxHashes,
        });
      } else {
        this.invalidateSolverUsdcCache();
        this.log(40, "rebalance_pending_terminal_failed", {
          chain,
          depositAddress: pending.depositAddress,
          amountUsd: pending.amountUsd,
          status: statusRes.status,
        });
        this.pushEvent({
          ts: new Date(this.now()).toISOString(),
          chain,
          amountUsd: pending.amountUsd,
          status: "error",
          code: "upstream_error",
        });
      }
    } finally {
      this.recordAttemptOutcome(chain, outcome);
    }
  }

  private async reconcilePendingReverseChain(
    chain: ChainId,
    executor: RebalanceExecutor,
    pending: PendingReverseRebalance,
  ): Promise<void> {
    let statusRes: RebalanceStatusCheckResult;
    try {
      statusRes = await this.settlement.checkRebalanceStatus(pending.depositAddress, 3_000, pending.startedAtMs);
    } catch (e) {
      this.log(40, "rebalance_reverse_pending_status_error", {
        chain,
        depositAddress: pending.depositAddress,
        err: redactUrls((e as Error).message),
      });
      return;
    }

    if (statusRes.status === "PENDING") {
      // Self-heal if process crashed between persistState() and sendNativeToDeposit() (no txHash recorded
      // and 1Click still shows PENDING after 30 min -> zero on-chain deposit ever arrived).
      if (!pending.txHash && this.now() - pending.startedAtMs >= STALE_UNFUNDED_REVERSE_MS) {
        this.pendingReverseByChain.delete(chain);
        this.persistState();
        this.log(40, "rebalance_reverse_pending_stale_cleared", {
          chain,
          depositAddress: pending.depositAddress,
          amountUsd: pending.amountUsd,
          ageMs: this.now() - pending.startedAtMs,
        });
        return;
      }
      this.log(30, "rebalance_reverse_pending_still_inflight", {
        chain,
        depositAddress: pending.depositAddress,
        amountUsd: pending.amountUsd,
      });
      return;
    }

    let outcome: "success" | "failure" = "failure";
    try {
      this.pendingReverseByChain.delete(chain);
      this.persistState();
      this.invalidateSolverUsdcCache();

      const freshRaw = await this.refreshChainFloat(chain, executor);

      if (statusRes.status === "SUCCESS") {
        outcome = "success";
        this.log(30, "rebalance_reverse_succeeded", {
          chain,
          amountUsd: pending.amountUsd,
          amountNativeRaw: pending.amountNativeRaw,
          depositAddress: pending.depositAddress,
          ...(pending.txHash ? { originTxHash: pending.txHash } : {}),
          ...(statusRes.intentHash ? { intentHash: statusRes.intentHash } : {}),
          settlementMs: statusRes.settlementMs,
          dailyDay: this.dailyDay,
          dailyUsedUsd: this.dailyUsedUsd,
          ...(freshRaw !== undefined ? { freshFloatRaw: freshRaw.toString() } : {}),
        });
        this.pushEvent({
          ts: new Date(this.now()).toISOString(),
          chain,
          amountUsd: pending.amountUsd,
          status: "ok",
          code: "ok",
          direction: "to_usdc",
        });
      } else {
        this.log(40, "rebalance_reverse_pending_terminal_failed", {
          chain,
          depositAddress: pending.depositAddress,
          amountUsd: pending.amountUsd,
          status: statusRes.status,
        });
        this.pushEvent({
          ts: new Date(this.now()).toISOString(),
          chain,
          amountUsd: pending.amountUsd,
          status: "error",
          code: "upstream_error",
          direction: "to_usdc",
        });
      }
    } finally {
      this.recordAttemptOutcome(chain, outcome);
    }
  }

  private async rebalanceFromChainToUsdc(
    chain: ChainId,
    executor: RebalanceExecutor,
    state: FloatState,
    availableUsd: number,
    chainTargetUsd: number,
    nativeUsdPrice: number,
  ): Promise<void> {
    if (!this.settlement.prepareReverseRebalanceToUsdc || !executor.sendNativeToDeposit) return;

    const defaults = CHAIN_DEFAULTS[chain];
    const excessUsd = Math.max(0, availableUsd - chainTargetUsd);
    const maxChunkAllowed = this.computeEffectiveMaxChunkUsd(chainTargetUsd);
    let chunkUsd = floorCents(Math.min(maxChunkAllowed, excessUsd));
    if (chunkUsd < this.minChunkUsd) return;

    const remainingDailyReverseUsd = floorCents(this.maxDailyUsd - this.dailyReverseUsedUsd);
    if (remainingDailyReverseUsd < this.minChunkUsd) {
      this.log(40, "rebalance_reverse_skipped_daily_cap", {
        chain,
        availableUsd: roundUsd(availableUsd),
        dailyDay: this.dailyDay,
        dailyReverseUsedUsd: this.dailyReverseUsedUsd,
        maxDailyUsd: this.maxDailyUsd,
        remainingDailyUsd: remainingDailyReverseUsd,
      });
      this.pushEvent({
        ts: new Date(this.now()).toISOString(),
        chain,
        amountUsd: 0,
        status: "skipped",
        code: "daily_cap",
        direction: "to_usdc",
      });
      return;
    }
    chunkUsd = floorCents(Math.min(chunkUsd, remainingDailyReverseUsd));
    if (chunkUsd < this.minChunkUsd) return;

    const sweepRaw = usdToNativeRaw(chunkUsd, nativeUsdPrice, defaults.nativeDecimals);
    const gasReserveRaw = chainGasReserveRaw(chain);
    const ledgerFreeRaw = state.availableRaw > state.reservedRaw ? state.availableRaw - state.reservedRaw : 0n;
    if (sweepRaw <= 0n || ledgerFreeRaw <= state.minFloorRaw + sweepRaw + gasReserveRaw) {
      return;
    }

    let prepared: PreparedReverseRebalance;
    try {
      prepared = await this.settlement.prepareReverseRebalanceToUsdc({
        originAsset: defaults.oneClickAssetId,
        usdcAssetId: this.usdcAssetId,
        refundToChainAddress: executor.getSolverAddress(),
        amountNativeRaw: sweepRaw,
        nativeUsdPrice,
        nativeDecimals: defaults.nativeDecimals,
        slippageToleranceBps: 150,
        minOutRatio: 0.95,
      });
    } catch (e) {
      const code = classifyErrorCode(e);
      this.log(40, "rebalance_reverse_quote_failed", {
        chain,
        availableUsd: roundUsd(availableUsd),
        chunkUsd,
        code,
        err: redactUrls((e as Error).message),
      });
      this.pushEvent({
        ts: new Date(this.now()).toISOString(),
        chain,
        amountUsd: chunkUsd,
        status: "error",
        code,
        direction: "to_usdc",
      });
      this.recordAttemptOutcome(chain, "failure");
      return;
    }

    let outcome: "success" | "failure" = "failure";
    let pendingEntry: PendingReverseRebalance | undefined;
    let originTxHash: string | undefined;
    let abortedBeforePersist = false;

    try {
      // Crash-safety invariant: acquire chainMutex, re-verify live free balance > minFloorRaw + sweepRaw + gasReserve,
      // persist pendingReverseByChain[chain] to disk BEFORE broadcasting sendNativeToDeposit.
      await this.runOnChain(chain, async () => {
        if (this.isPaused() || this.ledger.isChainPaused(chain)) {
          abortedBeforePersist = true;
          return;
        }
        const liveBalRaw = await executor.getFloatBalance();
        const latestState = this.ledger.getChainState(chain);
        const reservedRaw = latestState?.reservedRaw ?? 0n;
        const minFloorRaw = latestState?.minFloorRaw ?? defaults.minFloorRaw;
        const liveFreeRaw = liveBalRaw > reservedRaw ? liveBalRaw - reservedRaw : 0n;
        if (liveFreeRaw <= minFloorRaw + sweepRaw + gasReserveRaw) {
          abortedBeforePersist = true;
          this.log(40, "rebalance_reverse_skipped_floor_guard", {
            chain,
            liveFreeRaw: liveFreeRaw.toString(),
            minFloorRaw: minFloorRaw.toString(),
            sweepRaw: sweepRaw.toString(),
            gasReserveRaw: gasReserveRaw.toString(),
          });
          return;
        }

        // Persist separate reverse daily budget + pendingReverseByChain[chain] atomically BEFORE broadcast
        this.dailyReverseUsedUsd = roundUsd(this.dailyReverseUsedUsd + chunkUsd);
        pendingEntry = {
          depositAddress: prepared.depositAddress,
          amountUsd: chunkUsd,
          amountNativeRaw: sweepRaw.toString(),
          startedAtMs: this.now(),
          preBalRaw: liveBalRaw.toString(),
        };
        this.pendingReverseByChain.set(chain, pendingEntry);
        this.persistState();

        this.log(30, "rebalance_reverse_started", {
          chain,
          availableUsd: roundUsd(availableUsd),
          chunkUsd,
          amountNativeRaw: sweepRaw.toString(),
          originAsset: defaults.oneClickAssetId,
          dailyDay: this.dailyDay,
          dailyReverseUsedUsd: this.dailyReverseUsedUsd,
        });

        const sendRes = await executor.sendNativeToDeposit!(prepared.depositAddress, sweepRaw);
        originTxHash = sendRes.txHash;
        pendingEntry = { ...pendingEntry, txHash: originTxHash };
        this.pendingReverseByChain.set(chain, pendingEntry);
        this.persistState();

        // Immediately reflect debited native float in ledger while still inside chainMutex
        try {
          const postSendRaw = await executor.getFloatBalance();
          this.ledger.setChainFloat(chain, postSendRaw, minFloorRaw);
        } catch {}
      });

      if (abortedBeforePersist || !pendingEntry) return;

      // Poll 1Click settlement status OUTSIDE chainMutex so buys/sells continue uninterrupted
      const final = await this.settlement.checkRebalanceStatus(
        prepared.depositAddress,
        90_000,
        pendingEntry.startedAtMs,
      );
      if (final.status === "REFUNDED" || final.status === "FAILED") {
        throw new RebalanceTerminalError(
          `Reverse rebalance from ${defaults.oneClickAssetId} ended ${final.status} (deposit ${prepared.depositAddress})`,
          final.status,
          prepared.depositAddress,
        );
      }
      if (final.status !== "SUCCESS") {
        throw new Error("1Click reverse rebalance status timeout after 90000ms");
      }

      this.pendingReverseByChain.delete(chain);
      this.persistState();
      this.invalidateSolverUsdcCache();
      outcome = "success";

      this.log(30, "rebalance_reverse_succeeded", {
        chain,
        chunkUsd,
        amountNativeRaw: sweepRaw.toString(),
        amountOutUsd: prepared.amountOutUsd,
        depositAddress: prepared.depositAddress,
        ...(originTxHash ? { originTxHash } : {}),
        ...(final.intentHash ? { intentHash: final.intentHash } : {}),
        settlementMs: final.settlementMs,
        dailyDay: this.dailyDay,
        dailyUsedUsd: this.dailyUsedUsd,
      });
      this.pushEvent({
        ts: new Date(this.now()).toISOString(),
        chain,
        amountUsd: chunkUsd,
        status: "ok",
        code: "ok",
        direction: "to_usdc",
      });
    } catch (e) {
      if (e instanceof RebalancePreSubmitError) {
        // Guaranteed 0 bytes broadcast on-chain -> safely restore reverse daily cap & clear pending entry
        this.dailyReverseUsedUsd = roundUsd(Math.max(0, this.dailyReverseUsedUsd - chunkUsd));
        this.pendingReverseByChain.delete(chain);
        this.persistState();
      } else if (e instanceof RebalanceTerminalError) {
        // Terminal REFUNDED/FAILED confirmed by 1Click -> safe to clear pending & refresh float
        this.pendingReverseByChain.delete(chain);
        this.persistState();
        this.invalidateSolverUsdcCache();
        await this.refreshChainFloat(chain, executor);
      }
      // On BroadcastError / timeout / ambiguous failure: intentionally keep pendingReverseByChain[chain]
      // persisted so next poll / restart reconciles that depositAddress with ZERO duplicate broadcast!

      const code = classifyErrorCode(e);
      this.log(40, "rebalance_reverse_failed", {
        chain,
        availableUsd: roundUsd(availableUsd),
        chunkUsd,
        code,
        preSubmit: e instanceof RebalancePreSubmitError,
        err: redactUrls((e as Error).message),
      });
      this.pushEvent({
        ts: new Date(this.now()).toISOString(),
        chain,
        amountUsd: chunkUsd,
        status: "error",
        code,
        direction: "to_usdc",
      });
    } finally {
      if (!abortedBeforePersist) {
        this.recordAttemptOutcome(chain, outcome);
      }
    }
  }

  private async checkChain(chain: ChainId): Promise<void> {
    const nowMs = this.now();
    this.syncUtcDay(nowMs, true);

    if (!this.enabled) return;
    if (this.isPaused()) return;
    if (this.ledger.isChainPaused(chain)) return;

    const executor = this.executors[chain];
    if (!executor) return;

    // Reconcile any existing persisted in-flight forward or reverse rebalance before considering a new one
    const pending = this.pendingByChain.get(chain);
    if (pending) {
      await this.reconcilePendingChain(chain, executor, pending);
      return;
    }
    const pendingReverse = this.pendingReverseByChain.get(chain);
    if (pendingReverse) {
      await this.reconcilePendingReverseChain(chain, executor, pendingReverse);
      return;
    }

    const state = this.ledger.getChainState(chain);
    if (!state || state.paused) return;

    const cooldownUntil = this.cooldownUntilByChain.get(chain);
    if (cooldownUntil !== undefined && nowMs < cooldownUntil) {
      return;
    }

    if (this.adaptiveEnabled) {
      await this.recalculateAdaptiveTargets(false);
    }

    const defaults = CHAIN_DEFAULTS[chain];
    const nativeSymbol = defaults.nativeSymbol as NativeAsset;
    let nativeUsdPrice: number;
    try {
      nativeUsdPrice = await this.fetchNativePriceCached(nativeSymbol, 0);
    } catch (e) {
      this.log(40, "rebalance_price_unavailable", { chain, err: redactUrls((e as Error).message) });
      return;
    }
    if (!Number.isFinite(nativeUsdPrice) || nativeUsdPrice <= 0) return;

    const freeRaw = state.availableRaw > state.reservedRaw ? state.availableRaw - state.reservedRaw : 0n;
    const availableUsd = (Number(freeRaw) / 10 ** defaults.nativeDecimals) * nativeUsdPrice;
    if (!Number.isFinite(availableUsd)) return;

    const chainTargetUsd = this.getEffectiveTargetUsd(chain);
    const chainLowWatermarkUsd = this.getEffectiveLowWatermarkUsd(chain);
    const chainHighWatermarkUsd = chainTargetUsd * this.highWatermarkRatio;

    // Path B: Reverse Sweep (chain native -> Solver private USDC) during sell waves
    if (availableUsd >= chainLowWatermarkUsd) {
      if (
        this.reverseEnabled &&
        availableUsd > chainHighWatermarkUsd &&
        this.settlement.prepareReverseRebalanceToUsdc &&
        executor.sendNativeToDeposit
      ) {
        const forceSweep = availableUsd > 1.8 * chainTargetUsd;
        if (!forceSweep) {
          let solverUsdcRaw: bigint;
          try {
            solverUsdcRaw = await this.fetchSolverUsdcRaw(false);
          } catch (e) {
            this.recordAttemptOutcome(chain, "failure");
            this.log(40, "rebalance_reverse_usdc_balance_failed", { chain, err: redactUrls((e as Error).message) });
            this.pushEvent({
              ts: new Date(this.now()).toISOString(),
              chain,
              amountUsd: 0,
              status: "error",
              code: classifyErrorCode(e),
              direction: "to_usdc",
            });
            return;
          }
          const solverUsdcUsd = Number(solverUsdcRaw) / 1_000_000;
          if (solverUsdcUsd >= this.usdcTargetReserveUsd) {
            return;
          }
        }
        await this.rebalanceFromChainToUsdc(chain, executor, state, availableUsd, chainTargetUsd, nativeUsdPrice);
      }
      return;
    }

    // Path A: Forward Refill (Solver private USDC -> depleted destination chain native)
    const neededUsd = Math.max(0, chainTargetUsd - availableUsd);
    const maxChunkAllowed = this.computeEffectiveMaxChunkUsd(chainTargetUsd);
    let chunkUsd = Math.min(maxChunkAllowed, Math.max(this.minChunkUsd, neededUsd));

    let solverUsdcRaw: bigint;
    try {
      solverUsdcRaw = await this.fetchSolverUsdcRaw(false);
    } catch (e) {
      this.recordAttemptOutcome(chain, "failure");
      this.log(40, "rebalance_usdc_balance_failed", { chain, err: redactUrls((e as Error).message) });
      this.pushEvent({
        ts: new Date(this.now()).toISOString(),
        chain,
        amountUsd: 0,
        status: "error",
        code: classifyErrorCode(e),
      });
      return;
    }

    const solverUsdcUsd = Number(solverUsdcRaw) / 1_000_000;
    const spendableUsdcUsd = floorCents(solverUsdcUsd - this.minSolverUsdcReserveUsd);
    if (spendableUsdcUsd < this.minChunkUsd) {
      this.log(40, "rebalance_skipped_low_usdc_reserve", {
        chain,
        availableUsd: roundUsd(availableUsd),
        solverUsdcUsd: roundUsd(solverUsdcUsd),
        minUsdcReserveUsd: this.minSolverUsdcReserveUsd,
        spendableUsdcUsd,
        minChunkUsd: this.minChunkUsd,
      });
      this.pushEvent({
        ts: new Date(this.now()).toISOString(),
        chain,
        amountUsd: 0,
        status: "skipped",
        code: "low_reserve",
      });
      return;
    }
    chunkUsd = Math.min(chunkUsd, spendableUsdcUsd);

    const remainingDailyUsd = floorCents(this.maxDailyUsd - this.dailyUsedUsd);
    if (remainingDailyUsd < this.minChunkUsd) {
      this.log(40, "rebalance_skipped_daily_cap", {
        chain,
        availableUsd: roundUsd(availableUsd),
        dailyDay: this.dailyDay,
        dailyUsedUsd: this.dailyUsedUsd,
        maxDailyUsd: this.maxDailyUsd,
        remainingDailyUsd,
      });
      this.pushEvent({
        ts: new Date(this.now()).toISOString(),
        chain,
        amountUsd: 0,
        status: "skipped",
        code: "daily_cap",
      });
      return;
    }
    chunkUsd = floorCents(Math.min(chunkUsd, remainingDailyUsd));
    if (chunkUsd < this.minChunkUsd) {
      return;
    }

    const amountUsdcRaw = BigInt(Math.round(chunkUsd * 1_000_000));
    const minReserveRaw = BigInt(Math.ceil(this.minSolverUsdcReserveUsd * 1_000_000));
    if (amountUsdcRaw <= 0n || solverUsdcRaw < minReserveRaw || amountUsdcRaw > solverUsdcRaw - minReserveRaw) {
      this.log(40, "rebalance_skipped_low_usdc_reserve", {
        chain,
        availableUsd: roundUsd(availableUsd),
        solverUsdcUsd: roundUsd(solverUsdcUsd),
        minUsdcReserveUsd: this.minSolverUsdcReserveUsd,
      });
      this.pushEvent({
        ts: new Date(this.now()).toISOString(),
        chain,
        amountUsd: 0,
        status: "skipped",
        code: "low_reserve",
      });
      return;
    }

    // Snapshot pre-rebalance on-chain float inside chainMutex so post-SUCCESS comparison is apples-to-apples
    let preBalRaw: bigint = state.availableRaw;
    try {
      preBalRaw = await this.runOnChain(chain, () => executor.getFloatBalance());
    } catch {}

    // Re-check pause right before recording & executing
    if (this.isPaused() || this.ledger.isChainPaused(chain)) return;

    // Atomically persist daily cap reservation BEFORE submitting intent (crash-safe cap)
    this.dailyUsedUsd = roundUsd(this.dailyUsedUsd + chunkUsd);
    this.persistState();

    this.log(30, "rebalance_started", {
      chain,
      availableUsd: roundUsd(availableUsd),
      chunkUsd,
      destinationAsset: defaults.oneClickAssetId,
      dailyDay: this.dailyDay,
      dailyUsedUsd: this.dailyUsedUsd,
    });

    let outcome: "success" | "failure" | "float_unchanged" = "failure";
    try {
      const res = await this.settlement.rebalanceToChain({
        usdcAssetId: this.usdcAssetId,
        destinationAsset: defaults.oneClickAssetId,
        destChainAddress: executor.getSolverAddress(),
        amountUsdcRaw,
        nativeUsdPrice,
        nativeDecimals: defaults.nativeDecimals,
        slippageToleranceBps: 150,
        minOutRatio: 0.95,
        timeoutMs: 90_000,
        onBeforeSubmit: (depositAddress) => {
          this.pendingByChain.set(chain, {
            depositAddress,
            amountUsd: chunkUsd,
            startedAtMs: this.now(),
            preBalRaw: preBalRaw.toString(),
          });
          this.persistState();
        },
      });

      this.pendingByChain.delete(chain);
      this.persistState();

      outcome = await this.finalizeSuccessfulDelivery(chain, executor, preBalRaw, chunkUsd, {
        depositAddress: res.depositAddress,
        intentHash: res.intentHash,
        amountInUsdcUsd: res.amountInUsdcUsd,
        amountOutFormatted: res.amountOutFormatted,
        amountOutUsd: res.amountOutUsd,
        settlementMs: res.settlementMs,
        destTxHashes: res.destTxHashes,
      });
    } catch (e) {
      if (e instanceof RebalancePreSubmitError) {
        // Guaranteed 0 bytes signed/submitted -> safely restore daily budget while keeping cooldown
        this.dailyUsedUsd = roundUsd(Math.max(0, this.dailyUsedUsd - chunkUsd));
        this.pendingByChain.delete(chain);
        this.persistState();
      } else if (e instanceof RebalanceTerminalError) {
        // Terminal REFUNDED/FAILED confirmed by 1Click -> safe to clear pending record
        this.pendingByChain.delete(chain);
        this.persistState();
      }
      // On timeout / post-submit unknown error: intentionally keep pendingByChain[chain] persisted
      // so the next sweep reconciles that depositAddress instead of firing a duplicate rebalance!

      const code = classifyErrorCode(e);
      this.log(40, "rebalance_failed", {
        chain,
        availableUsd: roundUsd(availableUsd),
        chunkUsd,
        code,
        preSubmit: e instanceof RebalancePreSubmitError,
        err: redactUrls((e as Error).message),
      });
      this.pushEvent({
        ts: new Date(this.now()).toISOString(),
        chain,
        amountUsd: chunkUsd,
        status: "error",
        code,
      });
    } finally {
      // Record cooldown AFTER the attempt finishes (not before the 90s network call)
      this.recordAttemptOutcome(chain, outcome);
    }
  }
}
