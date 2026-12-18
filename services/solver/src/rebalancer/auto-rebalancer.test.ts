import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChainId } from "@unrlzd/blindfill";
import { KeyPair } from "near-api-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHAIN_DEFAULTS, DEFAULT_FAR_USDC, loadConfigFromEnv, type RebalanceConfig } from "../config.js";
import { DemoGuard } from "../demo-guard.js";
import { NearExecutor } from "../executors/near.js";
import type { NativeAsset } from "../executors/price-cache.js";
import { AsyncKeyedMutex } from "../fs-atomic.js";
import { FloatLedger } from "../ledger/float-ledger.js";
import { createSolverServer } from "../server.js";
import {
  OneClickFarTransport,
  RebalancePreSubmitError,
  type RebalanceStatusCheckResult,
  type RebalanceToChainRequest,
  type RebalanceToChainResult,
} from "../settlement/oneclick-far.js";
import {
  AutoRebalancer,
  type RebalanceExecutor,
  type RebalanceSettlementClient,
} from "./auto-rebalancer.js";

const BASE_NOW_MS = Date.parse("2026-12-10T12:00:00.000Z");

const DEFAULT_TEST_CONFIG: RebalanceConfig = {
  enabled: true,
  pollMs: 45_000,
  lowWatermarkUsd: 14,
  targetUsd: 28,
  minChunkUsd: 10,
  maxChunkUsd: 25,
  minSolverUsdcReserveUsd: 12,
  cooldownMs: 180_000,
  maxDailyUsd: 150,
};

function makePrices(): (sym: NativeAsset) => Promise<number> {
  return async (sym) => {
    if (sym === "SOL") return 100; // 1 SOL = $100
    if (sym === "ETH") return 2000; // 1 ETH = $2000
    if (sym === "BNB") return 500; // 1 BNB = $500
    return 2; // 1 NEAR = $2
  };
}

function makeExecutor(
  chain: ChainId,
  addr: string,
  initialRaw: bigint,
  extra?: Partial<RebalanceExecutor>,
): RebalanceExecutor & { setBalance(raw: bigint): void; getBalanceRaw(): bigint } {
  let bal = initialRaw;
  return {
    chain,
    getSolverAddress: () => addr,
    getFloatBalance: async () => bal,
    setBalance(raw: bigint) {
      bal = raw;
    },
    getBalanceRaw() {
      return bal;
    },
    ...extra,
  };
}

const defaultStatusCheck = async (): Promise<RebalanceStatusCheckResult> => ({
  status: "SUCCESS",
  destTxHashes: [],
  settlementMs: 100,
});

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "bf-rebal-"));
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

describe("AutoRebalancer & OneClickFarTransport.rebalanceToChain", () => {
  it("parses safe env defaults and enforces finite positive bounds on all REBALANCE_* knobs", () => {
    const { config: defCfg } = loadConfigFromEnv({});
    expect(defCfg.rebalance).toEqual({
      enabled: false,
      pollMs: 45_000,
      lowWatermarkUsd: 14,
      targetUsd: 28,
      minChunkUsd: 10,
      maxChunkUsd: 25,
      minSolverUsdcReserveUsd: 12,
      cooldownMs: 180_000,
      maxDailyUsd: 150,
    });

    const { config: enabledCfg } = loadConfigFromEnv({
      REBALANCE_ENABLED: "true",
      REBALANCE_POLL_MS: "30000",
      REBALANCE_LOW_WATERMARK_USD: "16",
      REBALANCE_TARGET_USD: "32",
      REBALANCE_MIN_SOLVER_USDC_RESERVE_USD: "15",
      REBALANCE_COOLDOWN_MS: "120000",
      REBALANCE_MAX_DAILY_USD: "200",
    });
    expect(enabledCfg.rebalance.enabled).toBe(true);
    expect(enabledCfg.rebalance.pollMs).toBe(30_000);
    expect(enabledCfg.rebalance.lowWatermarkUsd).toBe(16);
    expect(enabledCfg.rebalance.targetUsd).toBe(32);
    expect(enabledCfg.rebalance.minSolverUsdcReserveUsd).toBe(15);
    expect(enabledCfg.rebalance.cooldownMs).toBe(120_000);
    expect(enabledCfg.rebalance.maxDailyUsd).toBe(200);

    // Reject NaN, Infinity, 0, negative values and enforce lower/upper safety clamps
    const { config: badEnv } = loadConfigFromEnv({
      REBALANCE_ENABLED: "1",
      REBALANCE_POLL_MS: "100", // clamped up to >= 5_000
      REBALANCE_COOLDOWN_MS: "50", // clamped up to >= 10_000
      REBALANCE_MAX_DAILY_USD: "999999", // clamped down to <= 10_000
      REBALANCE_LOW_WATERMARK_USD: "Infinity", // falls back to 14
      REBALANCE_TARGET_USD: "NaN", // falls back to 28
      REBALANCE_MIN_SOLVER_USDC_RESERVE_USD: "0", // <= 0 falls back to 12
    });
    expect(badEnv.rebalance.enabled).toBe(true);
    expect(badEnv.rebalance.pollMs).toBe(5_000);
    expect(badEnv.rebalance.cooldownMs).toBe(10_000);
    expect(badEnv.rebalance.maxDailyUsd).toBe(10_000);
    expect(badEnv.rebalance.lowWatermarkUsd).toBe(14);
    expect(badEnv.rebalance.targetUsd).toBe(28);
    expect(badEnv.rebalance.minSolverUsdcReserveUsd).toBe(12);

    const { config: infCaps } = loadConfigFromEnv({
      REBALANCE_COOLDOWN_MS: "Infinity",
      REBALANCE_MAX_DAILY_USD: "Infinity",
      REBALANCE_POLL_MS: "-5000",
    });
    expect(infCaps.rebalance.cooldownMs).toBe(180_000);
    expect(infCaps.rebalance.maxDailyUsd).toBe(150);
    expect(infCaps.rebalance.pollMs).toBe(45_000);
  });

  it("triggers refill when chain float < $14, clamps chunk to [10, 25], and refreshes ledger float after SUCCESS", async () => {
    const ledger = new FloatLedger();
    // 0.10 SOL = $10 (< $14 watermark; target $28 => needs $18 chunk)
    ledger.setChainFloat("solana", 100_000_000n, CHAIN_DEFAULTS.solana.minFloorRaw);
    // 0.001 ETH = $2 (< $14 watermark; target $28 => needs $26 => clamped to $25 max chunk)
    ledger.setChainFloat("base", 1_000_000_000_000_000n, CHAIN_DEFAULTS.base.minFloorRaw);
    // 0.01 ETH = $20 (>= $14 watermark => should NOT trigger)
    ledger.setChainFloat("robinhood", 10_000_000_000_000_000n, CHAIN_DEFAULTS.robinhood.minFloorRaw);

    const solExec = makeExecutor("solana", "SolSolverAddr111", 100_000_000n);
    const baseExec = makeExecutor("base", "0xBaseSolver", 1_000_000_000_000_000n);
    const hoodExec = makeExecutor("robinhood", "0xHoodSolver", 10_000_000_000_000_000n);

    const calls: RebalanceToChainRequest[] = [];
    let solverUsdcRaw = 100_000_000n; // $100 USDC
    const settlement: RebalanceSettlementClient = {
      getSolverPrivateUsdcBalance: async () => solverUsdcRaw,
      checkRebalanceStatus: defaultStatusCheck,
      rebalanceToChain: async (req) => {
        calls.push(req);
        req.onBeforeSubmit?.(`dep_${calls.length}`);
        solverUsdcRaw -= req.amountUsdcRaw;
        if (req.destinationAsset === CHAIN_DEFAULTS.solana.oneClickAssetId) {
          solExec.setBalance(280_000_000n); // 0.28 SOL = $28
        } else if (req.destinationAsset === CHAIN_DEFAULTS.base.oneClickAssetId) {
          baseExec.setBalance(13_500_000_000_000_000n); // 0.0135 ETH = $27
        }
        const usd = Number(req.amountUsdcRaw) / 1_000_000;
        return {
          depositAddress: `dep_${calls.length}`,
          intentHash: `ih_${calls.length}`,
          amountInUsdcUsd: usd,
          amountOutFormatted: "0.18",
          amountOutUsd: usd * 0.998,
          independentOutUsd: usd * 0.998,
          settlementMs: 8_200,
          destTxHashes: [`tx_${calls.length}`],
        };
      },
    };

    const rebalancer = new AutoRebalancer({
      config: DEFAULT_TEST_CONFIG,
      usdcAssetId: DEFAULT_FAR_USDC,
      settlement,
      ledger,
      executors: { solana: solExec, base: baseExec, robinhood: hoodExec },
      isPaused: () => false,
      getNativeUsdPrice: makePrices(),
      now: () => BASE_NOW_MS,
      log: () => {},
    });

    await rebalancer.triggerCheck();

    expect(calls).toHaveLength(2);
    expect(calls[0]!.destinationAsset).toBe("nep141:sol.omft.near");
    expect(calls[0]!.destChainAddress).toBe("SolSolverAddr111");
    expect(calls[0]!.amountUsdcRaw).toBe(18_000_000n);
    expect(calls[0]!.nativeUsdPrice).toBe(100);
    expect(calls[0]!.nativeDecimals).toBe(9);

    expect(calls[1]!.destinationAsset).toBe("nep141:base.omft.near");
    expect(calls[1]!.destChainAddress).toBe("0xBaseSolver");
    expect(calls[1]!.amountUsdcRaw).toBe(25_000_000n); // clamped from $26 -> $25
    expect(calls[1]!.nativeUsdPrice).toBe(2000);
    expect(calls[1]!.nativeDecimals).toBe(18);

    // Ledger floats refreshed immediately after SUCCESS
    expect(ledger.getChainState("solana")?.availableRaw).toBe(280_000_000n);
    expect(ledger.getChainState("base")?.availableRaw).toBe(13_500_000_000_000_000n);
    expect(ledger.getChainState("robinhood")?.availableRaw).toBe(10_000_000_000_000_000n);

    const status = rebalancer.getStatus();
    expect(status).toEqual({
      enabled: true,
      inFlightChain: null,
      dailyDay: "2026-12-10",
      dailyUsedUsd: 43,
      dailyCapUsd: 150,
      lastEvents: [
        { ts: new Date(BASE_NOW_MS).toISOString(), chain: "solana", amountUsd: 18, status: "ok", code: "ok" },
        { ts: new Date(BASE_NOW_MS).toISOString(), chain: "base", amountUsd: 25, status: "ok", code: "ok" },
      ],
    });
  });

  it("refuses to drain Solver USDC sell buffer below REBALANCE_MIN_SOLVER_USDC_RESERVE_USD ($12)", async () => {
    const ledger = new FloatLedger();
    ledger.setChainFloat("solana", 80_000_000n, CHAIN_DEFAULTS.solana.minFloorRaw); // $8 SOL
    const solExec = makeExecutor("solana", "SolSolverAddr111", 80_000_000n);

    const logs: Array<{ level: number; msg: string }> = [];
    const rebalanceSpy = vi.fn();
    let solverUsdcRaw = 18_000_000n; // $18 total -> only $6 spendable above $12 reserve (< $10 min chunk)

    const rebalancer = new AutoRebalancer({
      config: DEFAULT_TEST_CONFIG,
      usdcAssetId: DEFAULT_FAR_USDC,
      settlement: {
        getSolverPrivateUsdcBalance: async () => solverUsdcRaw,
        rebalanceToChain: rebalanceSpy,
        checkRebalanceStatus: defaultStatusCheck,
      },
      ledger,
      executors: { solana: solExec },
      isPaused: () => false,
      getNativeUsdPrice: makePrices(),
      now: () => BASE_NOW_MS,
      log: (level, msg) => logs.push({ level, msg }),
    });

    await rebalancer.triggerCheck("solana");
    expect(rebalanceSpy).not.toHaveBeenCalled();
    expect(logs.some((l) => l.level === 40 && l.msg === "rebalance_skipped_low_usdc_reserve")).toBe(true);
    expect(rebalancer.getStatus().lastEvents.at(-1)).toMatchObject({ status: "skipped", code: "low_reserve" });

    // Top up Solver USDC to $25 ($13 spendable above $12 reserve) -> clamps chunk from $20 down to $13
    solverUsdcRaw = 25_000_000n;
    rebalanceSpy.mockImplementation(async (req: RebalanceToChainRequest): Promise<RebalanceToChainResult> => {
      solExec.setBalance(210_000_000n);
      return {
        depositAddress: "dep_clamped",
        intentHash: "ih_clamped",
        amountInUsdcUsd: Number(req.amountUsdcRaw) / 1_000_000,
        amountOutFormatted: "0.13",
        amountOutUsd: 12.98,
        independentOutUsd: 12.98,
        settlementMs: 7_100,
        destTxHashes: ["tx_clamped"],
      };
    });

    await rebalancer.triggerCheck("solana");
    expect(rebalanceSpy).toHaveBeenCalledTimes(1);
    expect(rebalanceSpy.mock.calls[0]![0].amountUsdcRaw).toBe(13_000_000n);
  });

  it("enforces single-flight mutex per chain and global serialization across chains", async () => {
    const ledger = new FloatLedger();
    ledger.setChainFloat("solana", 100_000_000n, CHAIN_DEFAULTS.solana.minFloorRaw); // $10
    ledger.setChainFloat("base", 5_000_000_000_000_000n, CHAIN_DEFAULTS.base.minFloorRaw); // $10
    const solExec = makeExecutor("solana", "SolSolverAddr111", 100_000_000n);
    const baseExec = makeExecutor("base", "0xBaseSolver", 5_000_000_000_000_000n);

    let activeCount = 0;
    let maxConcurrent = 0;
    let solverUsdcRaw = 35_000_000n; // $35 -> $23 spendable; after $18 solana, only $5 left (< $10) so base must skip!
    const executedAssets: string[] = [];

    const settlement: RebalanceSettlementClient = {
      getSolverPrivateUsdcBalance: async () => solverUsdcRaw,
      checkRebalanceStatus: defaultStatusCheck,
      rebalanceToChain: async (req) => {
        activeCount += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        executedAssets.push(req.destinationAsset);
        await new Promise((r) => setTimeout(r, 40));
        solverUsdcRaw -= req.amountUsdcRaw;
        solExec.setBalance(280_000_000n);
        activeCount -= 1;
        return {
          depositAddress: "dep_mutex",
          intentHash: "ih_mutex",
          amountInUsdcUsd: Number(req.amountUsdcRaw) / 1_000_000,
          amountOutFormatted: "0.18",
          amountOutUsd: 17.95,
          independentOutUsd: 17.95,
          settlementMs: 7_500,
          destTxHashes: ["tx_mutex"],
        };
      },
    };

    const rebalancer = new AutoRebalancer({
      config: DEFAULT_TEST_CONFIG,
      usdcAssetId: DEFAULT_FAR_USDC,
      settlement,
      ledger,
      executors: { solana: solExec, base: baseExec },
      isPaused: () => false,
      getNativeUsdPrice: makePrices(),
      now: () => BASE_NOW_MS,
      log: () => {},
    });

    await Promise.all([
      rebalancer.triggerCheck("solana"),
      rebalancer.triggerCheck("solana"),
      rebalancer.triggerCheck("solana"),
      rebalancer.triggerCheck("base"),
      rebalancer.triggerCheck("solana"),
      rebalancer.triggerCheck("base"),
    ]);

    expect(maxConcurrent).toBe(1);
    expect(executedAssets).toEqual(["nep141:sol.omft.near"]);
    expect(rebalancer.getStatus().lastEvents.map((e) => `${e.chain}:${e.code}`)).toEqual([
      "solana:ok",
      "base:low_reserve",
    ]);
  });

  it("records cooldown AFTER attempt finishes (in finally) and enforces 3m cooldown after both success and error", async () => {
    let nowMs = BASE_NOW_MS;
    const ledger = new FloatLedger();
    ledger.setChainFloat("solana", 100_000_000n, CHAIN_DEFAULTS.solana.minFloorRaw);
    ledger.setChainFloat("base", 5_000_000_000_000_000n, CHAIN_DEFAULTS.base.minFloorRaw);
    const solExec = makeExecutor("solana", "SolSolverAddr111", 100_000_000n);
    const baseExec = makeExecutor("base", "0xBaseSolver", 5_000_000_000_000_000n);

    let baseShouldFail = true;
    const calls: string[] = [];

    const rebalancer = new AutoRebalancer({
      config: DEFAULT_TEST_CONFIG,
      usdcAssetId: DEFAULT_FAR_USDC,
      settlement: {
        getSolverPrivateUsdcBalance: async () => 200_000_000n,
        checkRebalanceStatus: defaultStatusCheck,
        rebalanceToChain: async (req) => {
          calls.push(req.destinationAsset);
          // Simulate a 60s network call — cooldown must be measured from completion (t+60s), NOT start (t+0)!
          nowMs += 60_000;
          if (req.destinationAsset === CHAIN_DEFAULTS.base.oneClickAssetId && baseShouldFail) {
            throw new RebalancePreSubmitError("1Click temporary error");
          }
          // Balance increases slightly (still below $14 so subsequent post-cooldown test can trigger again)
          if (req.destinationAsset === CHAIN_DEFAULTS.solana.oneClickAssetId) {
            solExec.setBalance(solExec.getBalanceRaw() + 10_000_000n);
          } else {
            baseExec.setBalance(baseExec.getBalanceRaw() + 500_000_000_000_000n);
          }
          return {
            depositAddress: `dep_${calls.length}`,
            intentHash: `ih_${calls.length}`,
            amountInUsdcUsd: 18,
            amountOutFormatted: "0.18",
            amountOutUsd: 17.95,
            independentOutUsd: 17.95,
            settlementMs: 60_000,
            destTxHashes: ["tx_ok"],
          };
        },
      },
      ledger,
      executors: { solana: solExec, base: baseExec },
      isPaused: () => false,
      getNativeUsdPrice: makePrices(),
      now: () => nowMs,
      log: () => {},
    });

    // 1st attempt: solana starts at T+0, finishes at T+60s; base starts at T+60s, fails at T+120s
    await rebalancer.triggerCheck("solana");
    await rebalancer.triggerCheck("base");
    expect(calls).toEqual(["nep141:sol.omft.near", "nep141:base.omft.near"]);

    // At T+239s (179s after solana finished, 119s after base finished): BOTH still in cooldown!
    // (If cooldown had been recorded before the 60s call, solana would have expired at T+180s!)
    nowMs = BASE_NOW_MS + 239_000;
    baseShouldFail = false;
    await rebalancer.triggerCheck("solana");
    await rebalancer.triggerCheck("base");
    expect(calls).toHaveLength(2);

    // At T+240s (180s after solana finished): solana runs, base still cooling down (until T+300s)
    nowMs = BASE_NOW_MS + 240_000;
    await rebalancer.triggerCheck("solana");
    expect(calls).toHaveLength(3);

    // Advance past base's finish + 180s (T+300s): base executes cleanly
    nowMs = BASE_NOW_MS + 305_000;
    await rebalancer.triggerCheck("base");
    expect(calls).toEqual([
      "nep141:sol.omft.near",
      "nep141:base.omft.near",
      "nep141:sol.omft.near",
      "nep141:base.omft.near",
    ]);
  });

  it("logs level 50 rebalance_float_unchanged and applies 15m extended cooldown if postBalRaw <= preBalRaw after SUCCESS", async () => {
    let nowMs = BASE_NOW_MS;
    const ledger = new FloatLedger();
    ledger.setChainFloat("solana", 100_000_000n, CHAIN_DEFAULTS.solana.minFloorRaw);
    const solExec = makeExecutor("solana", "SolSolverAddr111", 100_000_000n); // Balance NEVER increases (misrouted!)
    const logs: Array<{ level: number; msg: string }> = [];
    const rebalanceSpy = vi.fn(async (): Promise<RebalanceToChainResult> => ({
      depositAddress: "dep_misrouted",
      intentHash: "ih_misrouted",
      amountInUsdcUsd: 18,
      amountOutFormatted: "0.18",
      amountOutUsd: 17.95,
      independentOutUsd: 17.95,
      settlementMs: 7_500,
      destTxHashes: ["tx_misrouted"],
    }));

    const rebalancer = new AutoRebalancer({
      config: DEFAULT_TEST_CONFIG,
      usdcAssetId: DEFAULT_FAR_USDC,
      settlement: {
        getSolverPrivateUsdcBalance: async () => 200_000_000n,
        rebalanceToChain: rebalanceSpy,
        checkRebalanceStatus: defaultStatusCheck,
      },
      ledger,
      executors: { solana: solExec },
      isPaused: () => false,
      getNativeUsdPrice: makePrices(),
      now: () => nowMs,
      log: (level, msg) => logs.push({ level, msg }),
    });

    await rebalancer.triggerCheck("solana");
    expect(rebalanceSpy).toHaveBeenCalledTimes(1);
    expect(logs.some((l) => l.level === 50 && l.msg === "rebalance_float_unchanged")).toBe(true);
    expect(rebalancer.getStatus().lastEvents.at(-1)).toMatchObject({
      chain: "solana",
      status: "error",
      code: "float_unchanged",
    });

    // At 10 minutes (> normal 3m cooldown, < 15m extended cooldown): MUST still be blocked!
    nowMs += 10 * 60_000;
    await rebalancer.triggerCheck("solana");
    expect(rebalanceSpy).toHaveBeenCalledTimes(1);

    // At 15 minutes: allowed again
    nowMs += 5 * 60_000;
    await rebalancer.triggerCheck("solana");
    expect(rebalanceSpy).toHaveBeenCalledTimes(2);
  });

  it("persists pendingByChain across timeout/restart and reconciles existing depositAddress instead of double-rebalancing", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    let nowMs = BASE_NOW_MS;

    const ledger1 = new FloatLedger();
    ledger1.setChainFloat("solana", 100_000_000n, CHAIN_DEFAULTS.solana.minFloorRaw);
    const solExec1 = makeExecutor("solana", "SolSolverAddr111", 100_000_000n);

    // Instance 1: submits intent (invokes onBeforeSubmit), then times out waiting for 1Click status!
    const rb1 = new AutoRebalancer({
      config: DEFAULT_TEST_CONFIG,
      usdcAssetId: DEFAULT_FAR_USDC,
      settlement: {
        getSolverPrivateUsdcBalance: async () => 100_000_000n,
        checkRebalanceStatus: defaultStatusCheck,
        rebalanceToChain: async (req) => {
          req.onBeforeSubmit?.("dep_inflight_sol_1");
          throw new Error("1Click rebalance status timeout after 90000ms");
        },
      },
      ledger: ledger1,
      executors: { solana: solExec1 },
      isPaused: () => false,
      journalDir: dir,
      getNativeUsdPrice: makePrices(),
      now: () => nowMs,
      log: () => {},
    });

    await rb1.triggerCheck("solana");
    expect(rb1.getStatus().lastEvents.at(-1)).toMatchObject({
      chain: "solana",
      status: "error",
      code: "timeout",
    });

    // Verify pendingByChain persisted on disk BEFORE restart
    const savedBefore = JSON.parse(readFileSync(join(dir, "rebalance-state.json"), "utf8")) as {
      pendingByChain?: Record<string, { depositAddress: string; amountUsd: number }>;
      dailyUsedUsd: number;
    };
    expect(savedBefore.pendingByChain?.solana?.depositAddress).toBe("dep_inflight_sol_1");
    expect(savedBefore.pendingByChain?.solana?.amountUsd).toBe(18);
    expect(savedBefore.dailyUsedUsd).toBe(18);

    // Instance 2 (simulating container restart): must reconcile existing depositAddress, NEVER fire rebalanceToChain!
    const ledger2 = new FloatLedger();
    ledger2.setChainFloat("solana", 100_000_000n, CHAIN_DEFAULTS.solana.minFloorRaw);
    const solExec2 = makeExecutor("solana", "SolSolverAddr111", 100_000_000n);
    const duplicateRebalanceSpy = vi.fn();
    let statusToReturn: RebalanceStatusCheckResult = {
      status: "PENDING",
      destTxHashes: [],
      settlementMs: 100,
    };
    const statusCheckSpy = vi.fn(async (_dep: string) => statusToReturn);

    const rb2 = new AutoRebalancer({
      config: DEFAULT_TEST_CONFIG,
      usdcAssetId: DEFAULT_FAR_USDC,
      settlement: {
        getSolverPrivateUsdcBalance: async () => 100_000_000n,
        rebalanceToChain: duplicateRebalanceSpy,
        checkRebalanceStatus: statusCheckSpy,
      },
      ledger: ledger2,
      executors: { solana: solExec2 },
      isPaused: () => false,
      journalDir: dir,
      getNativeUsdPrice: makePrices(),
      now: () => nowMs,
      log: () => {},
    });

    // 1st sweep after restart: still PENDING -> does NOT double-rebalance, keeps pendingByChain!
    nowMs += 45_000;
    await rb2.triggerCheck("solana");
    expect(statusCheckSpy).toHaveBeenCalledWith("dep_inflight_sol_1", 3_000, BASE_NOW_MS);
    expect(duplicateRebalanceSpy).not.toHaveBeenCalled();

    // 2nd sweep after restart: 1Click returns SUCCESS and funds arrived on-chain -> clears pendingByChain & refreshes float!
    solExec2.setBalance(280_000_000n);
    statusToReturn = {
      status: "SUCCESS",
      intentHash: "ih_reconciled",
      destTxHashes: ["5SolReconciledTx"],
      settlementMs: 120,
    };
    nowMs += 45_000;
    await rb2.triggerCheck("solana");
    expect(duplicateRebalanceSpy).not.toHaveBeenCalled();
    expect(ledger2.getChainState("solana")?.availableRaw).toBe(280_000_000n);
    expect(rb2.getStatus().lastEvents.at(-1)).toMatchObject({
      chain: "solana",
      amountUsd: 18,
      status: "ok",
      code: "ok",
    });

    const savedAfter = JSON.parse(readFileSync(join(dir, "rebalance-state.json"), "utf8")) as {
      pendingByChain?: Record<string, unknown>;
    };
    expect(savedAfter.pendingByChain?.solana).toBeUndefined();
  });

  it("enforces persisted UTC daily cap across AutoRebalancer restarts and resets on next UTC day", async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    let nowMs = BASE_NOW_MS;

    const makeRebalancer = () => {
      const ledger = new FloatLedger();
      ledger.setChainFloat("solana", 20_000_000n, CHAIN_DEFAULTS.solana.minFloorRaw); // $2 -> wants $25
      const solExec = makeExecutor("solana", "SolSolverAddr111", 20_000_000n);
      const calls: bigint[] = [];
      const logs: Array<{ level: number; msg: string }> = [];
      const rb = new AutoRebalancer({
        config: { ...DEFAULT_TEST_CONFIG, maxDailyUsd: 60, cooldownMs: 0 },
        usdcAssetId: DEFAULT_FAR_USDC,
        settlement: {
          getSolverPrivateUsdcBalance: async () => 500_000_000n,
          checkRebalanceStatus: defaultStatusCheck,
          rebalanceToChain: async (req) => {
            calls.push(req.amountUsdcRaw);
            // Increment float so float_unchanged extended cooldown doesn't trigger (keep < $14)
            solExec.setBalance(solExec.getBalanceRaw() + 10_000_000n);
            const usd = Number(req.amountUsdcRaw) / 1_000_000;
            return {
              depositAddress: `dep_${calls.length}`,
              intentHash: `ih_${calls.length}`,
              amountInUsdcUsd: usd,
              amountOutFormatted: "0.25",
              amountOutUsd: usd * 0.998,
              independentOutUsd: usd * 0.998,
              settlementMs: 7_000,
              destTxHashes: ["tx_cap"],
            };
          },
        },
        ledger,
        executors: { solana: solExec },
        isPaused: () => false,
        journalDir: dir,
        getNativeUsdPrice: makePrices(),
        now: () => nowMs,
        log: (level, msg) => logs.push({ level, msg }),
      });
      return { rb, calls, logs };
    };

    // Instance 1 spends $25 + $25 = $50
    const first = makeRebalancer();
    await first.rb.triggerCheck("solana");
    await first.rb.triggerCheck("solana");
    expect(first.calls).toEqual([25_000_000n, 25_000_000n]);
    expect(existsSync(join(dir, "rebalance-state.json"))).toBe(true);
    const persisted = JSON.parse(readFileSync(join(dir, "rebalance-state.json"), "utf8")) as {
      dailyDay: string;
      dailyUsedUsd: number;
    };
    expect(persisted.dailyDay).toBe("2026-12-10");
    expect(persisted.dailyUsedUsd).toBe(50);

    // Instance 2 (simulating container restart): reloads $50 used, clamps next chunk to $10, then blocks further spend!
    const second = makeRebalancer();
    expect(second.rb.getStatus().dailyUsedUsd).toBe(50);
    await second.rb.triggerCheck("solana");
    expect(second.calls).toEqual([10_000_000n]);
    expect(second.rb.getStatus().dailyUsedUsd).toBe(60);

    await second.rb.triggerCheck("solana");
    expect(second.calls).toHaveLength(1);
    expect(second.logs.some((l) => l.level === 40 && l.msg === "rebalance_skipped_daily_cap")).toBe(true);
    expect(second.rb.getStatus().lastEvents.at(-1)).toMatchObject({ status: "skipped", code: "daily_cap" });

    // Advance to next UTC day -> resets cleanly and allows $25 rebalance
    nowMs = Date.parse("2026-12-11T00:05:00.000Z");
    await second.rb.triggerCheck("solana");
    expect(second.calls).toEqual([10_000_000n, 25_000_000n]);
    expect(second.rb.getStatus().dailyDay).toBe("2026-12-11");
    expect(second.rb.getStatus().dailyUsedUsd).toBe(25);
  });

  it("respects global isPaused() kill switch and ledger.isChainPaused(chain)", async () => {
    const ledger = new FloatLedger();
    ledger.setChainFloat("solana", 100_000_000n, CHAIN_DEFAULTS.solana.minFloorRaw);
    ledger.setChainFloat("base", 100n, CHAIN_DEFAULTS.base.minFloorRaw);
    expect(ledger.isChainPaused("base")).toBe(true);

    const solExec = makeExecutor("solana", "SolSolverAddr111", 100_000_000n);
    const baseExec = makeExecutor("base", "0xBaseSolver", 100n);
    const getUsdcSpy = vi.fn(async () => 200_000_000n);
    const rebalanceSpy = vi.fn();

    let paused = true;
    const rebalancer = new AutoRebalancer({
      config: DEFAULT_TEST_CONFIG,
      usdcAssetId: DEFAULT_FAR_USDC,
      settlement: {
        getSolverPrivateUsdcBalance: getUsdcSpy,
        rebalanceToChain: rebalanceSpy,
        checkRebalanceStatus: defaultStatusCheck,
      },
      ledger,
      executors: { solana: solExec, base: baseExec },
      isPaused: () => paused,
      getNativeUsdPrice: makePrices(),
      now: () => BASE_NOW_MS,
      log: () => {},
    });

    await rebalancer.triggerCheck();
    expect(getUsdcSpy).not.toHaveBeenCalled();
    expect(rebalanceSpy).not.toHaveBeenCalled();

    paused = false;
    await rebalancer.triggerCheck("base");
    expect(getUsdcSpy).not.toHaveBeenCalled();
    expect(rebalanceSpy).not.toHaveBeenCalled();
  });

  it("rejects independent native price spread violation AND echoed quoteRequest.recipient mismatch BEFORE signing", async () => {
    const solverSeedHex = "11".repeat(32);
    const seenPaths: string[] = [];
    let quoteResponse: Record<string, unknown> = {};

    const mockFetch: typeof fetch = (async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const path = new URL(url).pathname;
      seenPaths.push(path);
      if (path === "/v0/quote") {
        return new Response(JSON.stringify(quoteResponse), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected call to ${path} — must never generate or submit!`);
    }) as typeof fetch;

    const transport = new OneClickFarTransport({
      apiKey: "test-key",
      solverSeedHex,
      fetchFn: mockFetch,
    });

    // Case A: 1Click lies with amountOutUsd="17.98", but actual amountOut is only 0.15 SOL @ $100 = $15.00 (< $17.10)!
    quoteResponse = {
      quoteRequest: {
        originAsset: DEFAULT_FAR_USDC,
        destinationAsset: "nep141:sol.omft.near",
        recipient: "SolSolverAddr111",
        recipientType: "DESTINATION_CHAIN",
        refundTo: transport.getSolverFarId(),
      },
      quote: {
        depositAddress: "dep_lied_usd",
        amountIn: "18000000",
        amountOut: "150000000", // 0.15 SOL = $15 independent (< 95% of $18)
        minAmountOut: "147750000",
        amountOutFormatted: "0.15",
        amountInUsd: "18.00",
        amountOutUsd: "17.98", // Lie!
      },
    };

    await expect(
      transport.rebalanceToChain({
        usdcAssetId: DEFAULT_FAR_USDC,
        destinationAsset: "nep141:sol.omft.near",
        destChainAddress: "SolSolverAddr111",
        amountUsdcRaw: 18_000_000n,
        nativeUsdPrice: 100,
        nativeDecimals: 9,
      }),
    ).rejects.toThrow(/independent valuation/i);
    expect(seenPaths).toEqual(["/v0/quote"]);

    // Case B: Echoed quoteRequest.recipient tampered to attacker address -> rejected BEFORE signing!
    seenPaths.length = 0;
    quoteResponse = {
      quoteRequest: {
        originAsset: DEFAULT_FAR_USDC,
        destinationAsset: "nep141:sol.omft.near",
        recipient: "AttackerWallet999",
        recipientType: "DESTINATION_CHAIN",
        refundTo: transport.getSolverFarId(),
      },
      quote: {
        depositAddress: "dep_wrong_recip",
        amountIn: "18000000",
        amountOut: "179800000",
        minAmountOut: "177103000",
        amountOutFormatted: "0.1798",
        amountInUsd: "18.00",
        amountOutUsd: "17.98",
      },
    };

    await expect(
      transport.rebalanceToChain({
        usdcAssetId: DEFAULT_FAR_USDC,
        destinationAsset: "nep141:sol.omft.near",
        destChainAddress: "SolSolverAddr111",
        amountUsdcRaw: 18_000_000n,
        nativeUsdPrice: 100,
        nativeDecimals: 9,
      }),
    ).rejects.toThrow(/quoteRequest\.recipient mismatch/i);
    expect(seenPaths).toEqual(["/v0/quote"]);

    // Case C: minAmountOut far below slippageTolerance -> rejected BEFORE signing!
    seenPaths.length = 0;
    quoteResponse = {
      quoteRequest: {
        originAsset: DEFAULT_FAR_USDC,
        destinationAsset: "nep141:sol.omft.near",
        recipient: "SolSolverAddr111",
        recipientType: "DESTINATION_CHAIN",
        refundTo: transport.getSolverFarId(),
      },
      quote: {
        depositAddress: "dep_bad_minout",
        amountIn: "18000000",
        amountOut: "179800000",
        minAmountOut: "100000000", // way below 150 bps slippage!
        amountOutFormatted: "0.1798",
        amountInUsd: "18.00",
        amountOutUsd: "17.98",
      },
    };

    await expect(
      transport.rebalanceToChain({
        usdcAssetId: DEFAULT_FAR_USDC,
        destinationAsset: "nep141:sol.omft.near",
        destChainAddress: "SolSolverAddr111",
        amountUsdcRaw: 18_000_000n,
        nativeUsdPrice: 100,
        nativeDecimals: 9,
      }),
    ).rejects.toThrow(/minAmountOut outside slippage/i);
    expect(seenPaths).toEqual(["/v0/quote"]);

    // Verify AutoRebalancer rolls back dailyUsedUsd on RebalancePreSubmitError and classifies code="spread_rejected"
    const ledger = new FloatLedger();
    ledger.setChainFloat("solana", 100_000_000n, CHAIN_DEFAULTS.solana.minFloorRaw);
    const solExec = makeExecutor("solana", "SolSolverAddr111", 100_000_000n);
    const rebalancer = new AutoRebalancer({
      config: DEFAULT_TEST_CONFIG,
      usdcAssetId: DEFAULT_FAR_USDC,
      settlement: {
        getSolverPrivateUsdcBalance: async () => 100_000_000n,
        rebalanceToChain: (req) => transport.rebalanceToChain(req),
        checkRebalanceStatus: (dep, ms, started) => transport.checkRebalanceStatus(dep, ms, started),
      },
      ledger,
      executors: { solana: solExec },
      isPaused: () => false,
      getNativeUsdPrice: makePrices(),
      now: () => BASE_NOW_MS,
      log: () => {},
    });

    await rebalancer.triggerCheck("solana");
    expect(rebalancer.getStatus().dailyUsedUsd).toBe(0);
    expect(rebalancer.getStatus().lastEvents.at(-1)).toMatchObject({
      chain: "solana",
      status: "error",
      code: "spread_rejected",
    });
  });

  it("executes full OneClickFarTransport.rebalanceToChain flow with echoed quoteRequest, EVM case-insensitive match, independent valuation, and signing", async () => {
    const solverSeedHex = "22".repeat(32);
    const beforeSubmitDeps: string[] = [];
    const baseAddr = "0x02151d84EF543e4EcEF117a1a17A7Eaa9b424f52";

    const transport = new OneClickFarTransport({
      apiKey: "test-key",
      solverSeedHex,
      fetchFn: (async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const path = new URL(url).pathname;
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;

        if (path === "/v0/quote") {
          expect(body.dry).toBe(false);
          expect(body.swapType).toBe("EXACT_INPUT");
          expect(body.slippageTolerance).toBe(150);
          expect(body.depositType).toBe("CONFIDENTIAL_INTENTS");
          expect(body.refundType).toBe("CONFIDENTIAL_INTENTS");
          expect(body.recipientType).toBe("DESTINATION_CHAIN");
          expect(body.destinationAsset).toBe("nep141:base.omft.near");
          expect(body.recipient).toBe(baseAddr);
          expect(body.amount).toBe("18000000");
          return new Response(
            JSON.stringify({
              quoteRequest: {
                originAsset: DEFAULT_FAR_USDC,
                destinationAsset: "nep141:base.omft.near",
                // Lowercased EVM address echoed by 1Click -> must match case-insensitively!
                recipient: baseAddr.toLowerCase(),
                recipientType: "DESTINATION_CHAIN",
                refundTo: transport.getSolverFarId(),
              },
              quote: {
                depositAddress: "dep_ok_base",
                amountIn: "18000000",
                // 0.00899 ETH @ $2000 = $17.98
                amountOut: "8990000000000000",
                minAmountOut: "8855150000000000",
                amountOutFormatted: "0.00899",
                amountInUsd: "18.00",
                amountOutUsd: "17.98",
              },
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        if (path === "/v0/generate-intent") {
          expect(body.depositAddress).toBe("dep_ok_base");
          const payload = JSON.stringify({
            signer_id: transport.getSolverFarId(),
            verifying_contract: "intents.far",
            deadline: new Date(Date.now() + 300_000).toISOString(),
            nonce: "test-nonce-1",
            intents: [
              {
                intent: "transfer",
                receiver_id: "dep_ok_base",
                tokens: { [DEFAULT_FAR_USDC]: "18000000" },
              },
            ],
          });
          return new Response(
            JSON.stringify({ intent: { standard: "raw_ed25519", payload } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (path === "/v0/submit-intent") {
          // onBeforeSubmit MUST have already fired before submit-intent!
          expect(beforeSubmitDeps).toEqual(["dep_ok_base"]);
          expect(body.signedData.standard).toBe("raw_ed25519");
          expect(body.signedData.signature).toMatch(/^ed25519:/);
          return new Response(JSON.stringify({ intentHash: "ih_base_ok" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (path === "/v0/status") {
          return new Response(
            JSON.stringify({
              status: "SUCCESS",
              swapDetails: {
                intentHashes: ["ih_base_ok"],
                destinationChainTxHashes: [{ hash: "0xBaseTxHash123" }],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        throw new Error(`Unexpected path ${path}`);
      }) as typeof fetch,
    });

    const res = await transport.rebalanceToChain({
      usdcAssetId: DEFAULT_FAR_USDC,
      destinationAsset: "nep141:base.omft.near",
      destChainAddress: baseAddr,
      amountUsdcRaw: 18_000_000n,
      nativeUsdPrice: 2000,
      nativeDecimals: 18,
      onBeforeSubmit: (dep) => beforeSubmitDeps.push(dep),
    });

    expect(res.depositAddress).toBe("dep_ok_base");
    expect(res.intentHash).toBe("ih_base_ok");
    expect(res.amountInUsdcUsd).toBe(18);
    expect(res.amountOutFormatted).toBe("0.00899");
    expect(res.amountOutUsd).toBe(17.98);
    expect(res.independentOutUsd).toBe(17.98);
    expect(res.destTxHashes).toEqual(["0xBaseTxHash123"]);
  });

  it("serializes post-rebalance getFloatBalance() + ledger.setChainFloat() inside chainMutex on ALL chains", async () => {
    const chainMutex = new AsyncKeyedMutex();
    const ledger = new FloatLedger();
    ledger.setChainFloat("solana", 100_000_000n, CHAIN_DEFAULTS.solana.minFloorRaw);

    const timeline: string[] = [];
    let currentBal = 100_000_000n;
    const solExec: RebalanceExecutor = {
      chain: "solana",
      getSolverAddress: () => "SolSolverAddr111",
      getFloatBalance: async () => {
        timeline.push(`getFloatBalance:${currentBal}`);
        return currentBal;
      },
    };

    let releaseBuyLock!: () => void;
    let buyLockAcquired!: () => void;
    const buyLockReady = new Promise<void>((res) => {
      buyLockAcquired = res;
    });

    const rebalancer = new AutoRebalancer({
      config: DEFAULT_TEST_CONFIG,
      usdcAssetId: DEFAULT_FAR_USDC,
      settlement: {
        getSolverPrivateUsdcBalance: async () => 100_000_000n,
        checkRebalanceStatus: defaultStatusCheck,
        rebalanceToChain: async () => {
          // While rebalance settles, a concurrent buy acquires chainMutex("solana")
          void chainMutex.runExclusive("solana", async () => {
            timeline.push("buy:start");
            buyLockAcquired();
            await new Promise<void>((res) => {
              releaseBuyLock = res;
            });
            // Buy spends 0.02 SOL after rebalance delivered 0.18 SOL -> final balance 0.26 SOL
            currentBal = 260_000_000n;
            timeline.push("buy:end");
          });
          await buyLockReady;
          // Rebalance reports SUCCESS while buy is STILL holding chainMutex("solana")!
          currentBal = 280_000_000n; // stale intermediate value before buy finishes
          timeline.push("rebalance:success");
          return {
            depositAddress: "dep_mutex_all",
            intentHash: "ih_mutex_all",
            amountInUsdcUsd: 18,
            amountOutFormatted: "0.18",
            amountOutUsd: 17.95,
            independentOutUsd: 17.95,
            settlementMs: 7_000,
            destTxHashes: ["tx_mutex_all"],
          };
        },
      },
      ledger,
      executors: { solana: solExec },
      isPaused: () => false,
      chainMutex,
      getNativeUsdPrice: makePrices(),
      now: () => BASE_NOW_MS,
      log: () => {},
    });

    const checkPromise = rebalancer.triggerCheck("solana");
    // Wait until rebalance has succeeded and is blocked waiting on chainMutex("solana")
    await new Promise((r) => setTimeout(r, 30));
    expect(timeline).toEqual(["getFloatBalance:100000000", "buy:start", "rebalance:success"]);

    // Release buy lock -> NOW post-rebalance refresh enters chainMutex and reads post-buy 0.26 SOL!
    releaseBuyLock();
    await checkPromise;

    expect(timeline).toEqual([
      "getFloatBalance:100000000",
      "buy:start",
      "rebalance:success",
      "buy:end",
      "getFloatBalance:260000000",
    ]);
    expect(ledger.getChainState("solana")?.availableRaw).toBe(260_000_000n);
  });

  it("calls unwrapAllWnear() on NEAR rebalance inside chainMutex and refreshes native NEAR float", async () => {
    const ledger = new FloatLedger();
    ledger.setChainFloat("near", 5n * 10n ** 24n, CHAIN_DEFAULTS.near.minFloorRaw);

    const eventsOrder: string[] = [];
    const nearExec = makeExecutor("near", "solver.near", 5n * 10n ** 24n, {
      unwrapAllWnear: vi.fn(async () => {
        eventsOrder.push("unwrapAllWnear");
        nearExec.setBalance(14n * 10n ** 24n);
        return { unwrappedYocto: 9n * 10n ** 24n, txHash: "near_unwrap_tx_1" };
      }),
    });

    const rebalancer = new AutoRebalancer({
      config: DEFAULT_TEST_CONFIG,
      usdcAssetId: DEFAULT_FAR_USDC,
      settlement: {
        getSolverPrivateUsdcBalance: async () => 100_000_000n,
        checkRebalanceStatus: defaultStatusCheck,
        rebalanceToChain: async (req) => {
          eventsOrder.push("rebalanceToChain");
          expect(req.destinationAsset).toBe("nep141:wrap.near");
          expect(req.destChainAddress).toBe("solver.near");
          return {
            depositAddress: "dep_near",
            intentHash: "ih_near",
            amountInUsdcUsd: 18,
            amountOutFormatted: "9.0",
            amountOutUsd: 17.96,
            independentOutUsd: 18,
            settlementMs: 11_500,
            destTxHashes: ["near_dest_tx_1"],
          };
        },
      },
      ledger,
      executors: { near: nearExec },
      isPaused: () => false,
      chainMutex: new AsyncKeyedMutex(),
      getNativeUsdPrice: makePrices(),
      now: () => BASE_NOW_MS,
      log: () => {},
    });

    await rebalancer.triggerCheck("near");

    expect(eventsOrder).toEqual(["rebalanceToChain", "unwrapAllWnear"]);
    expect(nearExec.unwrapAllWnear).toHaveBeenCalledTimes(1);
    expect(ledger.getChainState("near")?.availableRaw).toBe(14n * 10n ** 24n);
  });

  it("NearExecutor.unwrapAllWnear unwraps positive wrap.near balance and skips zero balance", async () => {
    const kp = KeyPair.fromRandom("ed25519");
    let wnearBalance = "0";
    let sentTxCount = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation((async (_url, init) => {
      const rpcReq = JSON.parse(String(init?.body ?? "{}")) as {
        method: string;
        params: { request_type?: string; method_name?: string };
      };
      if (rpcReq.method === "query" && rpcReq.params.request_type === "call_function" && rpcReq.params.method_name === "ft_balance_of") {
        const bytes = Array.from(Buffer.from(JSON.stringify(wnearBalance)));
        return new Response(JSON.stringify({ result: { result: bytes } }), { status: 200 });
      }
      if (rpcReq.method === "block") {
        return new Response(JSON.stringify({ result: { header: { hash: "11111111111111111111111111111111" } } }), { status: 200 });
      }
      if (rpcReq.method === "query" && rpcReq.params.request_type === "view_access_key") {
        return new Response(JSON.stringify({ result: { nonce: "42" } }), { status: 200 });
      }
      if (rpcReq.method === "send_tx") {
        sentTxCount += 1;
        return new Response(JSON.stringify({ result: {} }), { status: 200 });
      }
      if (rpcReq.method === "EXPERIMENTAL_tx_status") {
        return new Response(JSON.stringify({ result: { status: { SuccessValue: "" }, receipts_outcome: [] } }), { status: 200 });
      }
      throw new Error(`Unexpected NEAR RPC method: ${rpcReq.method}`);
    }) as typeof fetch);

    const nearExec = new NearExecutor({
      accountId: "solver-test.near",
      privateKey: kp.toString(),
      rpcs: ["https://near-rpc-1.test", "https://near-rpc-2.test"],
    });

    const zeroRes = await nearExec.unwrapAllWnear();
    expect(zeroRes.unwrappedYocto).toBe(0n);
    expect(zeroRes.txHash).toBeUndefined();
    expect(sentTxCount).toBe(0);

    wnearBalance = (5n * 10n ** 24n).toString();
    const posRes = await nearExec.unwrapAllWnear();
    expect(posRes.unwrappedYocto).toBe(5n * 10n ** 24n);
    expect(typeof posRes.txHash).toBe("string");
    expect(posRes.txHash!.length).toBeGreaterThan(10);
    expect(sentTxCount).toBe(1);
  });

  it("exposes strictly sanitized rebalancer status on /healthz with zero depositAddress, intentHash, destTxHashes, URLs, or thresholds", async () => {
    const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: "rebal-test" });
    const ledger = new FloatLedger();
    ledger.setChainFloat("solana", 100_000_000n, CHAIN_DEFAULTS.solana.minFloorRaw);
    ledger.setChainFloat("base", 5_000_000_000_000_000n, CHAIN_DEFAULTS.base.minFloorRaw);
    const solExec = makeExecutor("solana", "SolSolverAddr111", 100_000_000n);
    const baseExec = makeExecutor("base", "0xBaseSolver", 5_000_000_000_000_000n);
    const demoGuard = new DemoGuard({ masterSecret: "test-secret", inviteCodes: ["rebal-test"] });
    const settlement = new OneClickFarTransport({ apiKey: "k", solverSeedHex: "33".repeat(32) });

    const loggedLines: string[] = [];
    const autoRebalancer = new AutoRebalancer({
      config: { ...DEFAULT_TEST_CONFIG, enabled: true, pollMs: 60_000 },
      usdcAssetId: DEFAULT_FAR_USDC,
      settlement: {
        getSolverPrivateUsdcBalance: async () => 100_000_000n,
        checkRebalanceStatus: defaultStatusCheck,
        rebalanceToChain: async (req) => {
          if (req.destinationAsset === CHAIN_DEFAULTS.base.oneClickAssetId) {
            throw new RebalancePreSubmitError("RPC failed at https://mainnet.helius-rpc.com/?api-key=SUPER_SECRET_KEY_999");
          }
          solExec.setBalance(280_000_000n);
          return {
            depositAddress: "secret_deposit_addr_abc",
            intentHash: "secret_intent_hash_xyz",
            amountInUsdcUsd: 18,
            amountOutFormatted: "0.18",
            amountOutUsd: 17.98,
            independentOutUsd: 17.98,
            settlementMs: 7_500,
            destTxHashes: ["secret_dest_tx_hash_777"],
          };
        },
      },
      ledger,
      executors: { solana: solExec, base: baseExec },
      isPaused: () => demoGuard.isPaused(),
      getNativeUsdPrice: makePrices(),
      now: () => BASE_NOW_MS,
      log: (level, msg, fields) => loggedLines.push(JSON.stringify({ level, msg, ...fields })),
    });

    await autoRebalancer.triggerCheck("solana");
    await autoRebalancer.triggerCheck("base");

    // Server logs MUST redact URLs containing API keys!
    expect(loggedLines.join("\n")).not.toContain("SUPER_SECRET_KEY_999");
    expect(loggedLines.join("\n")).toContain("[REDACTED_URL]");

    autoRebalancer.start();
    const { server } = createSolverServer({
      config,
      oneClickApiKey: "k",
      settlement,
      ledger,
      demoGuard,
      executors: {},
      autoRebalancer,
    });

    await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
    try {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Expected tcp address");
      const r = await fetch(`http://127.0.0.1:${addr.port}/healthz`);
      expect(r.status).toBe(200);
      const body = (await r.json()) as { rebalancer?: Record<string, unknown> };

      expect(Object.keys(body.rebalancer ?? {}).sort()).toEqual([
        "dailyCapUsd",
        "dailyDay",
        "dailyUsedUsd",
        "enabled",
        "inFlightChain",
        "lastEvents",
      ]);
      expect(body.rebalancer).toEqual({
        enabled: true,
        inFlightChain: null,
        dailyDay: "2026-12-10",
        dailyUsedUsd: 18,
        dailyCapUsd: 150,
        lastEvents: [
          { ts: new Date(BASE_NOW_MS).toISOString(), chain: "solana", amountUsd: 18, status: "ok", code: "ok" },
          { ts: new Date(BASE_NOW_MS).toISOString(), chain: "base", amountUsd: 18, status: "error", code: "upstream_error" },
        ],
      });

      const rawJson = JSON.stringify(body.rebalancer);
      expect(rawJson).not.toContain("secret_deposit_addr_abc");
      expect(rawJson).not.toContain("secret_intent_hash_xyz");
      expect(rawJson).not.toContain("secret_dest_tx_hash_777");
      expect(rawJson).not.toContain("SUPER_SECRET_KEY_999");
      expect(rawJson).not.toContain("helius-rpc");
      expect(rawJson).not.toContain("lowWatermarkUsd");
      expect(rawJson).not.toContain("minUsdcReserveUsd");
      expect(rawJson).not.toContain("targetUsd");
      expect(rawJson).not.toContain("reason");
    } finally {
      autoRebalancer.stop();
      await new Promise<void>((res) => server.close(() => res()));
    }
  });

  it("caps lastEvents to 10 entries and rolls back daily cap on pre-submit quote network errors", async () => {
    const ledger = new FloatLedger();
    ledger.setChainFloat("solana", 100_000_000n, CHAIN_DEFAULTS.solana.minFloorRaw);
    const solExec = makeExecutor("solana", "SolSolverAddr111", 100_000_000n);

    const transport = new OneClickFarTransport({
      apiKey: "test-key",
      solverSeedHex: "44".repeat(32),
      fetchFn: (async () => {
        throw new Error("ECONNRESET");
      }) as typeof fetch,
    });

    const rebalancer = new AutoRebalancer({
      config: { ...DEFAULT_TEST_CONFIG, cooldownMs: 0 },
      usdcAssetId: DEFAULT_FAR_USDC,
      settlement: {
        getSolverPrivateUsdcBalance: async () => 100_000_000n,
        rebalanceToChain: (req) => transport.rebalanceToChain(req),
        checkRebalanceStatus: (dep, ms, started) => transport.checkRebalanceStatus(dep, ms, started),
      },
      ledger,
      executors: { solana: solExec },
      isPaused: () => false,
      getNativeUsdPrice: makePrices(),
      now: () => BASE_NOW_MS,
      log: () => {},
    });

    for (let i = 0; i < 12; i++) {
      await rebalancer.triggerCheck("solana");
    }

    const st = rebalancer.getStatus();
    expect(st.dailyUsedUsd).toBe(0);
    expect(st.lastEvents).toHaveLength(10);
    expect(st.lastEvents.every((e) => e.status === "error" && e.code === "upstream_error")).toBe(true);
  });
});
