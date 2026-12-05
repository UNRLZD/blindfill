import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ChainId } from "@unrlzd/blindfill";
import { CHAIN_DEFAULTS, type RebalanceConfig } from "../config.js";
import { getLiveNativeUsdPrice } from "../executors/price-cache.js";
import { atomicWriteJson, readJsonSafe, type AsyncKeyedMutex } from "../fs-atomic.js";
import type { FloatLedger } from "../ledger/float-ledger.js";
import {
  RebalancePreSubmitError,
  RebalanceTerminalError,
  type RebalanceStatusCheckResult,
  type RebalanceToChainRequest,
  type RebalanceToChainResult,
} from "../settlement/oneclick-far.js";

const ALL_CHAINS: readonly ChainId[] = ["near", "solana", "base", "robinhood"];
const MAX_EVENTS = 10;
const EXTENDED_FLOAT_UNCHANGED_COOLDOWN_MS = 15 * 60_000;

export interface RebalanceSettlementClient {
  getSolverPrivateUsdcBalance(usdcAssetId: string): Promise<bigint>;
  rebalanceToChain(req: RebalanceToChainRequest): Promise<RebalanceToChainResult>;
  checkRebalanceStatus(depositAddress: string, timeoutMs?: number, startedAtMs?: number): Promise<RebalanceStatusCheckResult>;
}

export interface RebalanceExecutor {
  readonly chain: ChainId;
  getSolverAddress(): string;
  getFloatBalance(): Promise<bigint>;
  unwrapAllWnear?(): Promise<{ unwrappedYocto: bigint; txHash?: string }>;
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

export interface AutoRebalancerOptions {
  readonly config: RebalanceConfig;
  readonly usdcAssetId: string;
  readonly settlement: RebalanceSettlementClient;
  readonly ledger: FloatLedger;
  readonly executors: Partial<Record<ChainId, RebalanceExecutor>>;
  readonly isPaused: () => boolean;
  readonly journalDir?: string;
  readonly jupiterApiKey?: string;
  readonly getNativeUsdPrice?: (symbol: "NEAR" | "SOL" | "ETH") => Promise<number>;
  readonly chainMutex?: AsyncKeyedMutex;
  readonly now?: () => number;
  readonly log?: (level: number, msg: string, fields?: Record<string, unknown>) => void;
}

export interface PendingRebalance {
  readonly depositAddress: string;
  readonly amountUsd: number;
  readonly startedAtMs: number;
  readonly preBalRaw?: string;
}

interface PersistedRebalanceState {
  dailyDay: string;
  dailyUsedUsd: number;
  lastAttemptByChain: Partial<Record<ChainId, number>>;
  cooldownUntilByChain?: Partial<Record<ChainId, number>>;
  pendingByChain?: Partial<Record<ChainId, PendingRebalance>>;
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

/**
 * Automated background float rebalancer:
 * Converts Solver collected private USDC (`CONFIDENTIAL_INTENTS`) back into depleted
 * destination-chain native floats via 1Click (~7-14s settlement), while enforcing:
 * - Global pause + per-chain ledger pause guards
 * - Single-flight per-chain coalescing + global serialization (no reserve race across chains)
 * - Minimum Solver private USDC sell reserve protection
 * - Persisted UTC daily USD spend cap + `pendingByChain` crash/timeout reconciliation (`rebalance-state.json`)
 * - Post-attempt cooldown (`finally`) + extended 15m cooldown if on-chain float is unchanged after SUCCESS
 * - Post-SUCCESS NEAR wNEAR unwrap + float refresh serialized inside `chainMutex` on all 4 chains
 * - Sanitized `/healthz` snapshot with zero addresses, tx hashes, URLs, or threshold leaks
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

  private readonly usdcAssetId: string;
  private readonly settlement: RebalanceSettlementClient;
  private readonly ledger: FloatLedger;
  private readonly executors: Partial<Record<ChainId, RebalanceExecutor>>;
  private readonly isPaused: () => boolean;
  private readonly getNativeUsdPrice: (symbol: "NEAR" | "SOL" | "ETH") => Promise<number>;
  private readonly chainMutex?: AsyncKeyedMutex;
  private readonly now: () => number;
  private readonly log: (level: number, msg: string, fields?: Record<string, unknown>) => void;
  private readonly statePath?: string;

  private dailyDay: string;
  private dailyUsedUsd = 0;
  private readonly lastAttemptByChain = new Map<ChainId, number>();
  private readonly cooldownUntilByChain = new Map<ChainId, number>();
  private readonly pendingByChain = new Map<ChainId, PendingRebalance>();
  private readonly lastEvents: RebalanceEvent[] = [];

  private inFlightChain: ChainId | null = null;
  private readonly pendingChains = new Set<ChainId>();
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

    this.usdcAssetId = opts.usdcAssetId;
    this.settlement = opts.settlement;
    this.ledger = opts.ledger;
    this.executors = opts.executors;
    this.isPaused = opts.isPaused;
    this.getNativeUsdPrice = opts.getNativeUsdPrice ?? ((sym) => getLiveNativeUsdPrice(sym, opts.jupiterApiKey));
    this.chainMutex = opts.chainMutex;
    this.now = opts.now ?? (() => Date.now());
    this.log = opts.log ?? defaultLog;

    const nowMs = this.now();
    this.dailyDay = utcDayString(nowMs);

    if (opts.journalDir) {
      mkdirSync(opts.journalDir, { recursive: true, mode: 0o700 });
      this.statePath = join(opts.journalDir, "rebalance-state.json");
      const saved = readJsonSafe<PersistedRebalanceState>(this.statePath);
      if (saved && typeof saved === "object") {
        if (typeof saved.dailyDay === "string" && saved.dailyDay === this.dailyDay) {
          if (typeof saved.dailyUsedUsd === "number" && Number.isFinite(saved.dailyUsedUsd) && saved.dailyUsedUsd >= 0) {
            this.dailyUsedUsd = roundUsd(saved.dailyUsedUsd);
          }
        }
        if (saved.lastAttemptByChain && typeof saved.lastAttemptByChain === "object") {
          for (const chain of ALL_CHAINS) {
            const ts = saved.lastAttemptByChain[chain];
            if (typeof ts === "number" && Number.isFinite(ts) && ts > 0 && ts <= nowMs + 60_000) {
              this.lastAttemptByChain.set(chain, ts);
              this.cooldownUntilByChain.set(chain, ts + this.cooldownMs);
            }
          }
        }
        if (saved.cooldownUntilByChain && typeof saved.cooldownUntilByChain === "object") {
          for (const chain of ALL_CHAINS) {
            const until = saved.cooldownUntilByChain[chain];
            if (typeof until === "number" && Number.isFinite(until) && until > 0 && until <= nowMs + 86_400_000) {
              const prev = this.cooldownUntilByChain.get(chain) ?? 0;
              this.cooldownUntilByChain.set(chain, Math.max(prev, until));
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
    const pendingByChain: Partial<Record<ChainId, PendingRebalance>> = {};
    for (const [chain, p] of this.pendingByChain.entries()) {
      pendingByChain[chain] = p;
    }
    atomicWriteJson(this.statePath, {
      dailyDay: this.dailyDay,
      dailyUsedUsd: this.dailyUsedUsd,
      lastAttemptByChain,
      cooldownUntilByChain,
      pendingByChain,
    } satisfies PersistedRebalanceState);
  }

  private syncUtcDay(nowMs: number, persistOnRollover: boolean): void {
    const today = utcDayString(nowMs);
    if (this.dailyDay !== today) {
      this.dailyDay = today;
      this.dailyUsedUsd = 0;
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
  ): Promise<number> {
    const defaults = CHAIN_DEFAULTS[chain];
    let unwrappedWnearYocto: string | undefined;
    let postBalRaw: bigint | undefined;

    // Serialize unwrap + balance read + ledger update inside chainMutex on ALL 4 chains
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
      return EXTENDED_FLOAT_UNCHANGED_COOLDOWN_MS;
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
    return 0;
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

    let extendedCooldownMs = 0;
    try {
      this.pendingByChain.delete(chain);
      this.persistState();

      if (statusRes.status === "SUCCESS") {
        const preBalRaw = pending.preBalRaw ? BigInt(pending.preBalRaw) : undefined;
        extendedCooldownMs = await this.finalizeSuccessfulDelivery(chain, executor, preBalRaw, pending.amountUsd, {
          depositAddress: pending.depositAddress,
          intentHash: statusRes.intentHash,
          settlementMs: statusRes.settlementMs,
          destTxHashes: statusRes.destTxHashes,
        });
      } else {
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
      const finishedAt = this.now();
      this.lastAttemptByChain.set(chain, finishedAt);
      const appliedCooldown = Math.max(this.cooldownMs, extendedCooldownMs);
      this.cooldownUntilByChain.set(chain, finishedAt + appliedCooldown);
      this.persistState();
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

    // Reconcile any existing persisted in-flight rebalance before ever considering a new one
    const pending = this.pendingByChain.get(chain);
    if (pending) {
      await this.reconcilePendingChain(chain, executor, pending);
      return;
    }

    const state = this.ledger.getChainState(chain);
    if (!state || state.paused) return;

    const cooldownUntil = this.cooldownUntilByChain.get(chain);
    if (cooldownUntil !== undefined && nowMs < cooldownUntil) {
      return;
    }

    const defaults = CHAIN_DEFAULTS[chain];
    const nativeSymbol = defaults.nativeSymbol as "NEAR" | "SOL" | "ETH";
    let nativeUsdPrice: number;
    try {
      nativeUsdPrice = await this.getNativeUsdPrice(nativeSymbol);
    } catch (e) {
      this.log(40, "rebalance_price_unavailable", { chain, err: redactUrls((e as Error).message) });
      return;
    }
    if (!Number.isFinite(nativeUsdPrice) || nativeUsdPrice <= 0) return;

    const freeRaw = state.availableRaw > state.reservedRaw ? state.availableRaw - state.reservedRaw : 0n;
    const availableUsd = (Number(freeRaw) / 10 ** defaults.nativeDecimals) * nativeUsdPrice;
    if (!Number.isFinite(availableUsd) || availableUsd >= this.lowWatermarkUsd) {
      return;
    }

    const neededUsd = Math.max(0, this.targetUsd - availableUsd);
    let chunkUsd = Math.min(this.maxChunkUsd, Math.max(this.minChunkUsd, neededUsd));

    let solverUsdcRaw: bigint;
    try {
      solverUsdcRaw = await this.settlement.getSolverPrivateUsdcBalance(this.usdcAssetId);
    } catch (e) {
      const finishedAt = this.now();
      this.lastAttemptByChain.set(chain, finishedAt);
      this.cooldownUntilByChain.set(chain, finishedAt + this.cooldownMs);
      this.persistState();
      this.log(40, "rebalance_usdc_balance_failed", { chain, err: redactUrls((e as Error).message) });
      this.pushEvent({
        ts: new Date(finishedAt).toISOString(),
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

    let extendedCooldownMs = 0;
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

      extendedCooldownMs = await this.finalizeSuccessfulDelivery(chain, executor, preBalRaw, chunkUsd, {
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
      const finishedAt = this.now();
      this.lastAttemptByChain.set(chain, finishedAt);
      const appliedCooldown = Math.max(this.cooldownMs, extendedCooldownMs);
      this.cooldownUntilByChain.set(chain, finishedAt + appliedCooldown);
      this.persistState();
    }
  }
}
