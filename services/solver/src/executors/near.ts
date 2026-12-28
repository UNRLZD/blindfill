import {
  computeNearDelegateActionHash,
  signNearDelegateAction,
  type SellPrepareResponse,
  type SellSubmitRequest,
} from "@unrlzd/blindfill";
import { ed25519 } from "@noble/curves/ed25519.js";
import { KeyPair, KeyPairSigner, PublicKey, Signature, actions as A, baseDecode, baseEncode, buildDelegateAction, createTransaction } from "near-api-js";
import { CHAIN_DEFAULTS, EXPLORER_TX_URL } from "../config.js";
import { AsyncKeyedMutex } from "../fs-atomic.js";
import { RebalancePreSubmitError } from "../settlement/oneclick-far.js";
import {
  BroadcastError,
  type BuyQuoteResult,
  type ChainExecutor,
  type ExecutedBuyResult,
  type ExecutedSellResult,
  type PreparedBuyStorage,
} from "./interface.js";
import { getLiveNativeUsdPrice } from "./price-cache.js";

const WRAP = "wrap.near";
const REF = "v2.ref-finance.near";
const RHEA_DCL = "dclv2.ref-labs.near";
const RHEA_SMARTROUTER_URL = "https://smartrouter.rhea.finance/findPath";
const TGAS = 10n ** 12n;
const ONE_NEAR = 10n ** 24n;
const IMPLICIT_INIT = 2_000_000_000_000_000_000_000n; // 0.002 NEAR
const DEFAULT_TOKEN_STORAGE = 1_250_000_000_000_000_000_000n; // 0.00125 NEAR
/** Hard safety cap on NEP-145 token storage_deposit (0.025 NEAR) so permissionless malicious contracts can never drain Solver float. */
const MAX_NEAR_TOKEN_STORAGE = 25_000_000_000_000_000_000_000n;
/** Pre-finality griefing cap on NEP-145 token storage_deposit (0.0025 NEAR, covers RHEA/QTC/SWEAT 0.0009-0.00125 NEAR). */
const MAX_PREFINALITY_TOKEN_STORAGE = 2_500_000_000_000_000_000_000n;
// Calibrated from Phase 0 live mainnet measurement (0.0144 NEAR total overhead incl. 0.0071 NEAR account_creation_charge)
const NEAR_OVERHEAD_YOCTO = 15_000_000_000_000_000_000_000n;
const NEAR_ACCOUNT_RE = /^[a-z0-9._-]{2,64}$/;
const QUOTE_SOFT_CAP_MS = 900;
const QUOTE_HARD_TIMEOUT_MS = 8_000;
const FINAL_BLOCK_HASH_TTL_MS = 30_000;

/** Strips path, query params (?apiKey=...), fragments, and credentials from RPC URLs before logging or surfacing errors. */
export function redactRpcUrl(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url.split(/[?#]/, 1)[0] ?? "";
  }
}

function createTimeoutAbortController(
  timeoutMs: number,
  parentSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const ac = new AbortController();
  const onParentAbort = () => ac.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      ac.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => ac.abort(new DOMException("TimeoutError", "TimeoutError")), timeoutMs);
  timer.unref?.();
  return {
    signal: ac.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
}

function dclSwapGas(hopCount: number): bigint {
  if (hopCount <= 1) return 100n * TGAS;
  if (hopCount === 2) return 125n * TGAS;
  return 150n * TGAS;
}

function parsePositiveBigInt(raw: unknown): bigint | null {
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
  const v = BigInt(raw);
  return v > 0n ? v : null;
}

function isValidDclPoolId(id: unknown): id is string {
  if (typeof id !== "string" || id.length === 0) return false;
  const parts = id.split("|");
  return (
    parts.length === 3 &&
    parts[0]!.length > 0 &&
    parts[1]!.length > 0 &&
    parts[0] !== parts[1] &&
    /^[1-9]\d*$/.test(parts[2]!)
  );
}

function isValidDclPoolChain(poolIds: readonly unknown[], tokenIn: string, tokenOut: string): poolIds is string[] {
  if (poolIds.length < 1 || poolIds.length > 3) return false;
  let current = tokenIn;
  for (const id of poolIds) {
    if (!isValidDclPoolId(id)) return false;
    const [a, b] = id.split("|") as [string, string, string];
    if (current === a) {
      current = b;
    } else if (current === b) {
      current = a;
    } else {
      return false;
    }
  }
  return current === tokenOut;
}

type NearBuyContext =
  | {
      readonly routeKind?: "rhea-v1";
      readonly actions: readonly Record<string, unknown>[];
      readonly tokenStorageMin: string;
      readonly amountInYocto: string;
      readonly nearUsdPrice: number;
    }
  | {
      readonly routeKind: "rhea-dcl";
      readonly poolIds: readonly string[];
      readonly tokenStorageMin: string;
      readonly amountInYocto: string;
      readonly nearUsdPrice: number;
    };

interface PendingNearSell {
  readonly routeKind: "rhea-v1" | "rhea-dcl";
  readonly dclPoolIds?: readonly string[];
  readonly innerMethod: "ft_transfer_call" | "ft_transfer";
  readonly tokenAddress: string;
  readonly soldAmount: string;
  readonly receiverId: string;
  readonly walletW: string;
  readonly walletPubKey: string;
  readonly nonce: bigint;
  readonly maxBlockHeight: bigint;
  readonly expectedOutYocto: bigint;
  readonly minOutYocto: bigint;
  readonly nearUsdPrice: number;
  readonly innerMsg: string;
  readonly innerGas: bigint;
  readonly innerDeposit: bigint;
  readonly expiresAtMs: number;
}

export interface NearReceiptOutcome {
  readonly outcome?: {
    readonly executor_id?: string;
    readonly logs?: readonly string[];
    readonly status?: {
      readonly Failure?: unknown;
      readonly SuccessValue?: string;
      readonly SuccessReceiptId?: string;
    };
  };
}

interface NearSendTxOutcome {
  readonly final_execution_status?: string;
  readonly status?: {
    readonly SuccessValue?: string;
    readonly SuccessReceiptId?: string;
    readonly Failure?: unknown;
  };
  readonly transaction_outcome?: {
    readonly outcome?: {
      readonly status?: {
        readonly Failure?: unknown;
      };
    };
  };
  readonly receipts_outcome?: readonly NearReceiptOutcome[];
}

/**
 * Strictly extracts net token balance delta for `targetAccount` on `tokenContract` from NEAR receipt logs.
 * Returns `null` if no matching verified logs exist (caller falls back safely to `ft_balance_of`).
 */
export function extractReceiptBalanceDelta(
  receiptsOutcome: readonly NearReceiptOutcome[] | undefined,
  tokenContract: string,
  targetAccount: string,
): bigint | null {
  if (!Array.isArray(receiptsOutcome) || receiptsOutcome.length === 0) return null;
  let delta = 0n;
  let matched = false;

  for (const ro of receiptsOutcome) {
    const outcome = ro?.outcome;
    if (!outcome || outcome.executor_id !== tokenContract || outcome.status?.Failure) {
      continue;
    }
    const logs = outcome.logs;
    if (!Array.isArray(logs) || logs.length === 0) continue;

    let receiptMatchedNep141 = false;
    for (const log of logs) {
      if (typeof log !== "string" || !log.startsWith("EVENT_JSON:")) continue;
      let parsed: { standard?: unknown; event?: unknown; data?: unknown };
      try {
        parsed = JSON.parse(log.slice("EVENT_JSON:".length)) as {
          standard?: unknown;
          event?: unknown;
          data?: unknown;
        };
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object" || parsed.standard !== "nep141" || !Array.isArray(parsed.data)) {
        continue;
      }
      for (const item of parsed.data) {
        if (!item || typeof item !== "object") continue;
        const rec = item as {
          amount?: unknown;
          old_owner_id?: unknown;
          new_owner_id?: unknown;
          owner_id?: unknown;
        };
        if (typeof rec.amount !== "string" || !/^\d+$/.test(rec.amount)) continue;
        const amt = BigInt(rec.amount);
        if (parsed.event === "ft_transfer") {
          if (rec.new_owner_id === targetAccount) {
            delta += amt;
            matched = true;
            receiptMatchedNep141 = true;
          }
          if (rec.old_owner_id === targetAccount) {
            delta -= amt;
            matched = true;
            receiptMatchedNep141 = true;
          }
        } else if (parsed.event === "ft_mint") {
          if (rec.owner_id === targetAccount) {
            delta += amt;
            matched = true;
            receiptMatchedNep141 = true;
          }
        } else if (parsed.event === "ft_burn") {
          if (rec.owner_id === targetAccount) {
            delta -= amt;
            matched = true;
            receiptMatchedNep141 = true;
          }
        }
      }
    }

    if (!receiptMatchedNep141 && tokenContract === WRAP) {
      for (const log of logs) {
        if (typeof log !== "string") continue;
        const m = /^Transfer (\d+) from ([a-z0-9._-]+) to ([a-z0-9._-]+)$/.exec(log);
        if (!m) continue;
        const amt = BigInt(m[1]!);
        const from = m[2]!;
        const to = m[3]!;
        if (to === targetAccount) {
          delta += amt;
          matched = true;
        }
        if (from === targetAccount) {
          delta -= amt;
          matched = true;
        }
      }
    }
  }

  return matched ? delta : null;
}

interface RheaSmartRouterPool {
  readonly pool_id?: string | number;
  readonly token_in?: string;
  readonly token_out?: string;
  readonly amount_in?: string;
  readonly amount_out?: string;
  readonly min_amount_out?: string;
}

interface RheaSmartRouterRoute {
  readonly pools?: readonly RheaSmartRouterPool[];
  readonly amount_in?: string;
  readonly min_amount_out?: string;
  readonly amount_out?: string;
}

interface RheaSmartRouterResponse {
  readonly result_code?: number;
  readonly result_data?: {
    readonly routes?: readonly RheaSmartRouterRoute[];
    readonly contract_in?: string;
    readonly contract_out?: string;
    readonly amount_in?: string;
    readonly amount_out?: string;
  };
}

type QuotedNearRoute =
  | {
      readonly kind: "rhea-v1";
      readonly expectedOut: bigint;
      readonly minOut: bigint;
      readonly actions: readonly Record<string, unknown>[];
    }
  | {
      readonly kind: "rhea-dcl";
      readonly expectedOut: bigint;
      readonly minOut: bigint;
      readonly poolIds: readonly string[];
      readonly outputToken: string;
    };

const NEAR_EXECUTED_STATUSES = new Set(["EXECUTED_OPTIMISTIC", "EXECUTED", "FINAL"]);
const NEAR_INCLUDED_STATUSES = new Set(["INCLUDED", "INCLUDED_FINAL"]);

function parseNearExecutionOutcome(res: NearSendTxOutcome | null | undefined): { executed: boolean; ok: boolean } {
  if (!res || typeof res !== "object") return { executed: false, ok: false };
  if (res.final_execution_status && !NEAR_EXECUTED_STATUSES.has(res.final_execution_status)) {
    return { executed: false, ok: false };
  }
  if (!res.status || typeof res.status !== "object") {
    return { executed: false, ok: false };
  }
  const hasStatus = "Failure" in res.status || "SuccessValue" in res.status || "SuccessReceiptId" in res.status;
  if (!hasStatus) return { executed: false, ok: false };
  const failed =
    Boolean(res.status.Failure) ||
    (res.receipts_outcome ?? []).some((ro) => Boolean(ro.outcome?.status?.Failure));
  return { executed: true, ok: !failed };
}

export class NearExecutor implements ChainExecutor {
  readonly chain = "near" as const;

  private readonly floatId: string;
  private readonly kp: KeyPair;
  private readonly signer: KeyPairSigner;
  private readonly rpcs: readonly [string, string];
  private readonly pendingSells = new Map<string, PendingNearSell>();
  private readonly pendingInits = new Map<string, Promise<void>>();
  private readonly knownFloatStorageTokens = new Set<string>();
  private readonly lastDelegateNonces = new Map<string, bigint>();
  private readonly floatMutex = new AsyncKeyedMutex();
  private lastFloatNonce = 0n;
  private cachedFinalBlockHash: { readonly hash: Uint8Array; readonly fetchedAtMs: number } | null = null;

  constructor(opts: { readonly accountId: string; readonly privateKey: string; readonly rpcs: readonly [string, string] }) {
    this.floatId = opts.accountId;
    this.kp = KeyPair.fromString(opts.privateKey as `ed25519:${string}`);
    this.signer = new KeyPairSigner(this.kp);
    this.rpcs = opts.rpcs;
  }

  getSolverAddress(): string {
    return this.floatId;
  }

  async flushPendingInits(): Promise<void> {
    while (this.pendingInits.size > 0) {
      await Promise.allSettled([...this.pendingInits.values()]);
    }
  }

  private handleStaleNonceOrBlockError(errMsg: string): void {
    if (/InvalidNonce/i.test(errMsg)) {
      const m = /"ak_nonce"\s*:\s*(\d+)/.exec(errMsg);
      if (m) {
        const akNonce = BigInt(m[1]!);
        if (akNonce > this.lastFloatNonce) {
          this.lastFloatNonce = akNonce;
        }
      }
      this.cachedFinalBlockHash = null;
      return;
    }
    if (/Expired|InvalidBlock/i.test(errMsg)) {
      this.cachedFinalBlockHash = null;
    }
  }

  private sanitizeRpcError(err: unknown): Error {
    const base = err instanceof Error ? err : new Error(String(err));
    let msg = base.message;
    for (const rawUrl of this.rpcs) {
      if (rawUrl && msg.includes(rawUrl)) {
        msg = msg.split(rawUrl).join(redactRpcUrl(rawUrl));
      }
    }
    msg = msg
      .replace(/(https?:\/\/)[^/@\s]+@/gi, "$1")
      .replace(/([?&](?:api[-_]?key|apikey|d?key|token|access[-_]?token|secret)=)[^&\s)'"]+/gi, "$1[REDACTED]");
    if (msg === base.message) return base;
    const sanitized = new Error(msg);
    sanitized.name = base.name;
    return sanitized;
  }

  private resolveConfirmRpcUrl(checks: readonly { rpc: string; ok: boolean }[]): string {
    const redactedConfirmed = checks.find((c) => c.ok)?.rpc;
    if (redactedConfirmed) {
      const matched = this.rpcs.find((u) => redactRpcUrl(u) === redactedConfirmed);
      if (matched) return matched;
    }
    return this.rpcs[0];
  }

  private async rpc<T = Record<string, unknown>>(method: string, params: unknown, url = this.rpcs[0]): Promise<T> {
    let err: unknown;
    for (const candidate of [url, ...this.rpcs.filter((u) => u !== url)]) {
      try {
        const r = await fetch(candidate, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!r.ok) throw new Error(`${method} (${redactRpcUrl(candidate)}): HTTP ${r.status}`);
        const j = (await r.json()) as {
          result?: T;
          error?: { name?: string; cause?: { name?: string }; message?: string; data?: unknown };
        };
        if (j.error) {
          const eName = j.error.cause?.name ?? j.error.name ?? "";
          const eData = typeof j.error.data === "string" ? j.error.data : "";
          if (
            eName === "UNKNOWN_ACCOUNT" ||
            eName === "UNKNOWN_ACCESS_KEY" ||
            /does not exist|UNKNOWN_ACCOUNT|UNKNOWN_ACCESS_KEY/i.test(eData)
          ) {
            throw Object.assign(new Error(eName || "UNKNOWN_ACCOUNT"), { isUnknown: true });
          }
          throw new Error(`${method} (${redactRpcUrl(candidate)}): ${JSON.stringify(j.error)}`);
        }
        return j.result as T;
      } catch (e) {
        if ((e as { isUnknown?: boolean }).isUnknown) throw e;
        err = e;
      }
    }
    throw this.sanitizeRpcError(err);
  }

  private async view<T>(
    accountId: string,
    methodName: string,
    args: unknown,
    finality: "optimistic" | "final" = "optimistic",
    url?: string,
  ): Promise<T> {
    const r = await this.rpc<{ result: number[] }>(
      "query",
      {
        request_type: "call_function",
        finality,
        account_id: accountId,
        method_name: methodName,
        args_base64: Buffer.from(JSON.stringify(args)).toString("base64"),
      },
      url ?? this.rpcs[0],
    );
    return JSON.parse(Buffer.from(r.result).toString() || "null") as T;
  }

  async getFloatBalance(): Promise<bigint> {
    const acct = await this.rpc<{ amount: string }>("query", {
      request_type: "view_account",
      finality: "final",
      account_id: this.floatId,
    });
    let wnear = 0n;
    try {
      wnear = BigInt(await this.view<string>(WRAP, "ft_balance_of", { account_id: this.floatId }, "final"));
    } catch {}
    return BigInt(acct.amount) + wnear;
  }

  /**
   * Unwraps any positive `wrap.near` balance held by the Solver float account into native NEAR.
   * Used after a 1Click rebalance to NEAR so 100% of delivered wNEAR becomes liquid native float.
   */
  async unwrapAllWnear(): Promise<{ unwrappedYocto: bigint; txHash?: string }> {
    return this.floatMutex.runExclusive("near", async () => {
      const wnearBal = BigInt(await this.view<string>(WRAP, "ft_balance_of", { account_id: this.floatId }, "optimistic").catch(() => "0"));
      if (wnearBal <= 0n) {
        return { unwrappedYocto: 0n };
      }
      const { txHash } = await this.dispatchAndAwaitOptimistic(WRAP, [
        A.functionCall("near_withdraw", { amount: wnearBal.toString() }, 20n * TGAS, 1n),
      ]);
      return { unwrappedYocto: wnearBal, txHash };
    });
  }

  /**
   * Sends excess native NEAR float to a verified 1Click reverse-rebalance deposit address.
   * Serializes inside `floatMutex` and strictly verifies `bal > minFloorRaw + amountRaw + gasReserve`
   * BEFORE signing or broadcasting.
   */
  async sendNativeToDeposit(depositAddress: string, amountRaw: bigint): Promise<{ txHash: string }> {
    if (amountRaw <= 0n) {
      throw new RebalancePreSubmitError(`near reverse sweep amount must be > 0 (got ${amountRaw})`);
    }
    const trimmed = depositAddress.trim();
    if (
      !NEAR_ACCOUNT_RE.test(trimmed) ||
      trimmed.startsWith(".") ||
      trimmed.endsWith(".") ||
      trimmed.startsWith("-") ||
      trimmed.endsWith("-") ||
      trimmed.includes("..")
    ) {
      throw new RebalancePreSubmitError(`Invalid near reverse sweep deposit address: ${depositAddress}`);
    }
    if (trimmed === this.floatId) {
      throw new RebalancePreSubmitError("Refusing self-transfer reverse sweep on near");
    }

    const minFloorRaw = CHAIN_DEFAULTS.near.minFloorRaw;
    const wnearStorageDeposit = 1_250_000_000_000_000_000_000n; // 0.00125 NEAR
    const gasReserve = 50_000_000_000_000_000_000_000n; // 0.05 NEAR gas & storage reserve

    return this.floatMutex.runExclusive("near", async () => {
      let acct: { amount: string };
      let destStorage: { total?: string } | null = null;
      try {
        [acct, destStorage] = await Promise.all([
          this.rpc<{ amount: string }>("query", {
            request_type: "view_account",
            finality: "optimistic",
            account_id: this.floatId,
          }),
          this.view<{ total?: string } | null>("wrap.near", "storage_balance_of", {
            account_id: trimmed,
          }, "optimistic").catch(() => null),
        ]);
      } catch (e) {
        throw new RebalancePreSubmitError(`near reverse sweep pre-flight view_account RPC failed: ${(e as Error).message}`);
      }
      const bal = BigInt(acct.amount);
      if (bal <= minFloorRaw + amountRaw + gasReserve) {
        throw new RebalancePreSubmitError(
          `near reverse sweep rejected: balance ${bal} <= floor ${minFloorRaw} + amount ${amountRaw} + gasReserve ${gasReserve}`,
        );
      }
      // 1Click ORIGIN_CHAIN asset `nep141:wrap.near` expects NEP-141 wNEAR `ft_transfer` to depositAddress.
      // Execute storage_deposit (if unregistered) + near_deposit + ft_transfer atomically on wrap.near in 1 tx.
      const actions = [
        ...(destStorage === null
          ? [
              A.functionCall(
                "storage_deposit",
                { account_id: trimmed, registration_only: true },
                15n * 10n ** 12n,
                wnearStorageDeposit,
              ),
            ]
          : []),
        A.functionCall("near_deposit", {}, 15n * 10n ** 12n, amountRaw),
        A.functionCall(
          "ft_transfer",
          { receiver_id: trimmed, amount: amountRaw.toString() },
          30n * 10n ** 12n,
          1n,
        ),
      ];
      try {
        const { txHash } = await this.dispatchAndAwaitOptimistic("wrap.near", actions);
        return { txHash };
      } catch (e) {
        const msg = (e as Error).message ?? String(e);
        if (/NotEnoughBalance|InvalidNonce|Expired|InvalidTxError/i.test(msg)) {
          throw new RebalancePreSubmitError(`near reverse sweep rejected pre-execution: ${msg}`);
        }
        throw e;
      }
    });
  }

  private async getNearUsdPrice(): Promise<number> {
    return getLiveNativeUsdPrice("NEAR");
  }

  private async quoteRheaSmartRouter(
    tokenIn: string,
    tokenOut: string,
    amountIn: bigint,
    slippageBps: number,
    parentSignal?: AbortSignal,
  ): Promise<Extract<QuotedNearRoute, { kind: "rhea-v1" }> | null> {
    const q = new URLSearchParams({
      amountIn: amountIn.toString(),
      tokenIn,
      tokenOut,
      pathDeep: "3",
      slippage: (slippageBps / 10_000).toString(),
    });
    const { signal, cleanup } = createTimeoutAbortController(5_000, parentSignal);
    let j: RheaSmartRouterResponse | null;
    try {
      const r = await fetch(`${RHEA_SMARTROUTER_URL}?${q}`, { signal });
      if (!r.ok) return null;
      j = (await r.json()) as RheaSmartRouterResponse | null;
    } finally {
      cleanup();
    }
    if (!j || j.result_code !== 0 || !j.result_data || typeof j.result_data !== "object") {
      return null;
    }
    const data = j.result_data;
    if (!Array.isArray(data.routes) || data.routes.length === 0) {
      return null;
    }
    if (typeof data.amount_out !== "string" || !/^\d+$/.test(data.amount_out)) {
      return null;
    }
    const expectedOut = BigInt(data.amount_out);
    if (expectedOut <= 0n) {
      return null;
    }
    if (data.contract_in && data.contract_in !== tokenIn) return null;
    if (data.contract_out && data.contract_out !== tokenOut) return null;

    const boundedSlippage = Number.isFinite(slippageBps) ? Math.round(Math.max(0, Math.min(10_000, slippageBps))) : 0;
    const fallbackMinOut = (expectedOut * BigInt(10_000 - boundedSlippage)) / 10_000n;

    const actions: Record<string, unknown>[] = [];
    let firstHopAmountInSum = 0n;
    let lastHopMinOutSum = 0n;

    for (const route of data.routes) {
      if (!route || !Array.isArray(route.pools) || route.pools.length === 0) {
        return null;
      }
      if (route.pools[0]?.token_in !== tokenIn || route.pools[route.pools.length - 1]?.token_out !== tokenOut) {
        return null;
      }

      const routeFirstHopIn = parsePositiveBigInt(route.pools[0]?.amount_in);
      if (!routeFirstHopIn) {
        return null;
      }

      const lastPool = route.pools[route.pools.length - 1]!;
      let lastHopMinOut =
        parsePositiveBigInt(lastPool.min_amount_out) ??
        parsePositiveBigInt(route.min_amount_out) ??
        (data.routes.length === 1 && fallbackMinOut > 0n ? fallbackMinOut : 0n);
      if (lastHopMinOut <= 0n) {
        return null;
      }
      if (lastHopMinOut > expectedOut) {
        lastHopMinOut = expectedOut;
      }
      lastHopMinOutSum += lastHopMinOut;

      for (let i = 0; i < route.pools.length; i++) {
        const pool = route.pools[i]!;
        const poolIdRaw = pool.pool_id;
        const poolId =
          typeof poolIdRaw === "number"
            ? poolIdRaw
            : typeof poolIdRaw === "string" && /^\d+$/.test(poolIdRaw)
              ? Number(poolIdRaw)
              : Number.NaN;
        if (!Number.isSafeInteger(poolId) || poolId < 0) {
          return null;
        }
        if (typeof pool.token_in !== "string" || !pool.token_in || typeof pool.token_out !== "string" || !pool.token_out) {
          return null;
        }
        if (i > 0 && pool.token_in !== route.pools[i - 1]!.token_out) {
          return null;
        }

        if (i === 0) {
          firstHopAmountInSum += routeFirstHopIn;
        }

        const isLastHop = i === route.pools.length - 1;
        actions.push({
          pool_id: poolId,
          token_in: pool.token_in,
          token_out: pool.token_out,
          ...(i === 0 ? { amount_in: routeFirstHopIn.toString() } : {}),
          min_amount_out: isLastHop ? lastHopMinOut.toString() : "0",
        });
      }
    }

    if (actions.length === 0 || firstHopAmountInSum !== amountIn || lastHopMinOutSum <= 0n) {
      return null;
    }

    const minOut = lastHopMinOutSum > expectedOut ? expectedOut : lastHopMinOutSum;

    return { kind: "rhea-v1", expectedOut, minOut, actions };
  }

  private async quoteIntearRheaRoute(
    tokenIn: string,
    tokenOut: string,
    amountIn: bigint,
    slippageBps: number,
    trader: string,
    parentSignal?: AbortSignal,
  ): Promise<QuotedNearRoute[]> {
    const boundedSlippage = Number.isFinite(slippageBps) ? Math.round(Math.max(0, Math.min(10_000, slippageBps))) : 0;
    const q = new URLSearchParams({
      token_in: tokenIn,
      token_out: tokenOut,
      amount_in: amountIn.toString(),
      max_wait_ms: "1000",
      trader_account_id: trader,
      dexes: "Rhea,RheaDcl",
      slippage_type: "Fixed",
      slippage: (boundedSlippage / 10_000).toString(),
    });
    const { signal, cleanup } = createTimeoutAbortController(7_000, parentSignal);
    let routes: Array<{
      dex_id?: string;
      estimated_amount?: { amount_out?: string };
      worst_case_amount?: { amount_out?: string };
      execution_instructions?: Array<{
        NearTransaction?: {
          receiver_id?: string;
          actions?: Array<{ FunctionCall?: { method_name?: string; args?: string } }>;
        };
      }>;
    }>;
    try {
      const r = await fetch(`https://router.intear.tech/route?${q}`, { signal });
      if (!r.ok) throw new Error(`Intear router HTTP ${r.status}`);
      routes = (await r.json()) as typeof routes;
    } finally {
      cleanup();
    }
    if (!Array.isArray(routes)) return [];

    const candidates: QuotedNearRoute[] = [];
    for (const rt of routes) {
      if (!rt || typeof rt !== "object") continue;
      if (rt.dex_id !== "Rhea" && rt.dex_id !== "RheaDcl") continue;

      const expectedOut = parsePositiveBigInt(rt.estimated_amount?.amount_out);
      if (!expectedOut) continue;
      const fallbackMinOut = (expectedOut * BigInt(10_000 - boundedSlippage)) / 10_000n;
      const instructions = Array.isArray(rt.execution_instructions) ? rt.execution_instructions : [];

      for (const ins of instructions) {
        const tx = ins?.NearTransaction;
        if (!tx || tx.receiver_id !== tokenIn || !Array.isArray(tx.actions)) continue;
        const fc = tx.actions.find((a) => a?.FunctionCall?.method_name === "ft_transfer_call")?.FunctionCall;
        if (!fc || typeof fc.args !== "string") continue;

        let parsedArgs: { receiver_id?: unknown; msg?: unknown };
        try {
          parsedArgs = JSON.parse(Buffer.from(fc.args, "base64").toString()) as { receiver_id?: unknown; msg?: unknown };
        } catch {
          continue;
        }
        if (typeof parsedArgs.msg !== "string") continue;

        if (rt.dex_id === "RheaDcl") {
          if (parsedArgs.receiver_id !== RHEA_DCL) continue;
          let parsedMsg: { Swap?: { pool_ids?: unknown; output_token?: unknown; min_output_amount?: unknown } };
          try {
            parsedMsg = JSON.parse(parsedArgs.msg) as {
              Swap?: { pool_ids?: unknown; output_token?: unknown; min_output_amount?: unknown };
            };
          } catch {
            continue;
          }
          const swap = parsedMsg?.Swap;
          if (!swap || typeof swap !== "object") continue;
          if (!Array.isArray(swap.pool_ids) || !isValidDclPoolChain(swap.pool_ids, tokenIn, tokenOut)) continue;
          if (swap.output_token !== tokenOut) continue;

          const parsedMinOut =
            parsePositiveBigInt(swap.min_output_amount) ?? parsePositiveBigInt(rt.worst_case_amount?.amount_out);
          let minOut = parsedMinOut !== null && parsedMinOut > fallbackMinOut ? parsedMinOut : fallbackMinOut;
          if (minOut <= 0n) continue;
          if (minOut > expectedOut) minOut = expectedOut;

          candidates.push({
            kind: "rhea-dcl",
            expectedOut,
            minOut,
            poolIds: swap.pool_ids,
            outputToken: swap.output_token,
          });
          break;
        }

        if (rt.dex_id === "Rhea") {
          if (parsedArgs.receiver_id !== REF) continue;
          let parsedMsg: { actions?: unknown };
          try {
            parsedMsg = JSON.parse(parsedArgs.msg) as { actions?: unknown };
          } catch {
            continue;
          }
          if (!Array.isArray(parsedMsg?.actions) || parsedMsg.actions.length === 0) continue;
          if (
            !parsedMsg.actions.every(
              (a): a is Record<string, unknown> => Boolean(a) && typeof a === "object" && !Array.isArray(a),
            )
          ) {
            continue;
          }

          const actions = parsedMsg.actions.map((a) => ({ ...a }));
          const firstAct = actions[0]!;
          const lastAct = actions[actions.length - 1]!;
          if (typeof firstAct.token_in === "string" && firstAct.token_in !== tokenIn) continue;
          if (typeof lastAct.token_out === "string" && lastAct.token_out !== tokenOut) continue;

          const parsedMinOut = parsePositiveBigInt(rt.worst_case_amount?.amount_out);
          let minOut = parsedMinOut !== null && parsedMinOut > fallbackMinOut ? parsedMinOut : fallbackMinOut;
          if (minOut <= 0n) continue;
          if (minOut > expectedOut) minOut = expectedOut;

          const splitStarts = actions.reduce<number[]>((acc, act, idx) => {
            if (parsePositiveBigInt(act.amount_in) !== null) acc.push(idx);
            return acc;
          }, []);
          if (splitStarts.length > 1) {
            if (splitStarts[0] !== 0) continue;
            let branchMinSum = 0n;
            let allBranchMinsValid = true;
            for (let s = 0; s < splitStarts.length; s++) {
              const endIdx = s + 1 < splitStarts.length ? splitStarts[s + 1]! - 1 : actions.length - 1;
              const branchMin = parsePositiveBigInt(actions[endIdx]?.min_amount_out);
              if (branchMin === null) {
                allBranchMinsValid = false;
                break;
              }
              branchMinSum += branchMin;
            }
            if (!allBranchMinsValid || branchMinSum < minOut) continue;
          } else {
            const existingLastMin = parsePositiveBigInt(lastAct.min_amount_out);
            if (existingLastMin === null || existingLastMin < minOut) {
              lastAct.min_amount_out = minOut.toString();
            }
          }

          candidates.push({
            kind: "rhea-v1",
            expectedOut,
            minOut,
            actions,
          });
          break;
        }
      }
    }
    return candidates;
  }

  private async quoteRheaRoute(
    tokenIn: string,
    tokenOut: string,
    amountIn: bigint,
    slippageBps: number,
    trader: string,
  ): Promise<QuotedNearRoute> {
    const ac = new AbortController();
    const candidates: QuotedNearRoute[] = [];
    let srDone = false;
    let intearDone = false;
    let softCapExpired = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let hardTimer: ReturnType<typeof setTimeout> | null = null;

    const pickBest = (): QuotedNearRoute => {
      let bestV1: Extract<QuotedNearRoute, { kind: "rhea-v1" }> | null = null;
      let bestDcl: Extract<QuotedNearRoute, { kind: "rhea-dcl" }> | null = null;
      for (const c of candidates) {
        if (c.kind === "rhea-v1") {
          if (!bestV1 || c.expectedOut > bestV1.expectedOut) bestV1 = c;
        } else {
          if (!bestDcl || c.expectedOut > bestDcl.expectedOut) bestDcl = c;
        }
      }
      if (bestV1 && bestDcl) {
        // Prefer 1-tx Rhea V1 over 2-tx Rhea DCL when within 50 bps (0.5%)
        return bestV1.expectedOut * 10_000n >= bestDcl.expectedOut * 9_950n ? bestV1 : bestDcl;
      }
      return (bestV1 ?? bestDcl)!;
    };

    return new Promise<QuotedNearRoute>((resolve, reject) => {
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (hardTimer) {
          clearTimeout(hardTimer);
          hardTimer = null;
        }
        ac.abort();
        if (candidates.length === 0) {
          reject(new Error(`No Rhea route found for ${tokenIn} -> ${tokenOut}`));
        } else {
          resolve(pickBest());
        }
      };

      const maybeFinish = () => {
        if (settled) return;
        if (srDone && intearDone) {
          finish();
        } else if (softCapExpired && candidates.length > 0) {
          finish();
        }
      };

      timer = setTimeout(() => {
        softCapExpired = true;
        maybeFinish();
      }, QUOTE_SOFT_CAP_MS);
      timer.unref?.();

      hardTimer = setTimeout(() => {
        finish();
      }, QUOTE_HARD_TIMEOUT_MS);
      hardTimer.unref?.();

      this.quoteRheaSmartRouter(tokenIn, tokenOut, amountIn, slippageBps, ac.signal)
        .then((res) => {
          if (res) candidates.push(res);
        })
        .catch(() => {})
        .finally(() => {
          srDone = true;
          maybeFinish();
        });

      this.quoteIntearRheaRoute(tokenIn, tokenOut, amountIn, slippageBps, trader, ac.signal)
        .then((res) => {
          if (res.length > 0) candidates.push(...res);
        })
        .catch(() => {})
        .finally(() => {
          intearDone = true;
          maybeFinish();
        });
    });
  }

  async quoteBuy(tokenAddress: string, usdAmount: number, slippageBps: number, tokenUsdPrice: number): Promise<BuyQuoteResult> {
    const nearUsd = await this.getNearUsdPrice();
    const amountInYocto = BigInt(Math.round((usdAmount / nearUsd) * 1e6)) * 10n ** 18n;
    const [rt, bounds] = await Promise.all([
      this.quoteRheaRoute(WRAP, tokenAddress, amountInYocto, slippageBps, this.floatId),
      this.view<{ min?: string }>(tokenAddress, "storage_balance_bounds", {}).catch(() => null),
    ]);
    let storageMin = DEFAULT_TOKEN_STORAGE;
    if (bounds?.min) storageMin = BigInt(bounds.min);
    if (storageMin > MAX_NEAR_TOKEN_STORAGE) {
      throw new Error(`Refusing malicious NEAR token with extreme storage_balance_bounds.min (${storageMin} > cap ${MAX_NEAR_TOKEN_STORAGE})`);
    }

    const overheadUsd = Number(NEAR_OVERHEAD_YOCTO) / 1e24 * nearUsd;
    const outUsd = tokenUsdPrice > 0 ? usdAmount * 0.995 : usdAmount * 0.99;

    const rawContext: NearBuyContext =
      rt.kind === "rhea-dcl"
        ? {
            routeKind: "rhea-dcl",
            poolIds: rt.poolIds,
            tokenStorageMin: storageMin.toString(),
            amountInYocto: amountInYocto.toString(),
            nearUsdPrice: nearUsd,
          }
        : {
            routeKind: "rhea-v1",
            actions: rt.actions,
            tokenStorageMin: storageMin.toString(),
            amountInYocto: amountInYocto.toString(),
            nearUsdPrice: nearUsd,
          };

    return {
      chain: "near",
      tokenOut: tokenAddress,
      amountInNative: amountInYocto.toString(),
      amountInUsd: usdAmount,
      expectedOut: rt.expectedOut.toString(),
      minAmountOut: rt.minOut.toString(),
      expectedOutUsd: outUsd,
      slippageBps,
      refundableOverhead: {
        nativeAmount: NEAR_OVERHEAD_YOCTO.toString(),
        nativeSymbol: "NEAR",
        usdEstimate: Number(overheadUsd.toFixed(4)),
        description: "Implicit W creation (0.002 N + 0.0071 N NEAR creation gas) + token storage_deposit (0.00125 N) + NEP-366 gas",
      },
      solverChainAddress: this.floatId,
      rawContext,
    };
  }

  /**
   * Fast 1-RPC authoritative status check on primary RPC (`this.rpcs[0]`),
   * failing over IMMEDIATELY to backup RPC (`this.rpcs[1]`) on transport/HTTP/timeout errors,
   * while continuing to poll on transient `UNKNOWN_TRANSACTION` / `TIMEOUT_ERROR`.
   */
  private async verifyFinality(
    txHash: string,
    senderAccountId: string,
    waitUntil: "EXECUTED_OPTIMISTIC" | "FINAL" = "EXECUTED_OPTIMISTIC",
  ): Promise<{ checks: { rpc: string; ok: boolean }[]; receiptsOutcome: readonly NearReceiptOutcome[] }> {
    const rpcWaitUntil = waitUntil === "EXECUTED_OPTIMISTIC" ? "NONE" : "FINAL";
    const rpcTimeoutMs = waitUntil === "EXECUTED_OPTIMISTIC" ? 2_500 : 4_500;
    const pollUrl = async (url: string, attempts: number, delayMs: number, bailOnTransportErr: boolean) => {
      for (let i = 0; i < attempts; i++) {
        try {
          const r = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "EXPERIMENTAL_tx_status",
              params: { tx_hash: txHash, sender_account_id: senderAccountId, wait_until: rpcWaitUntil },
            }),
            signal: AbortSignal.timeout(rpcTimeoutMs),
          });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const j = (await r.json()) as {
            result?: NearSendTxOutcome;
            error?: { cause?: { name?: string }; name?: string };
          };
          if (j.result) {
            if (j.result.status?.Failure || j.result.transaction_outcome?.outcome?.status?.Failure) {
              return { found: true as const, ok: false, receiptsOutcome: j.result.receipts_outcome ?? [] };
            }
            if (waitUntil === "FINAL") {
              const isFinalStatus = !j.result.final_execution_status || j.result.final_execution_status === "FINAL";
              if (isFinalStatus && j.result.status) {
                const fail = (j.result.receipts_outcome ?? []).some((ro) => Boolean(ro.outcome?.status?.Failure));
                return { found: true as const, ok: !fail, receiptsOutcome: j.result.receipts_outcome ?? [] };
              }
            } else {
              const parsed = parseNearExecutionOutcome(j.result);
              if (parsed.executed) {
                return { found: true as const, ok: parsed.ok, receiptsOutcome: j.result.receipts_outcome ?? [] };
              }
            }
          }
          // Non-propagation RPC errors (other than UNKNOWN_TRANSACTION / TIMEOUT_ERROR) fail over fast
          const errName = j.error?.cause?.name ?? j.error?.name ?? "";
          if (errName && errName !== "UNKNOWN_TRANSACTION" && errName !== "TIMEOUT_ERROR") {
            throw new Error(`NEAR RPC error: ${errName}`);
          }
        } catch {
          // Transport/HTTP/timeout error on primary: fail over immediately instead of burning retries
          if (bailOnTransportErr) break;
        }
        if (i + 1 < attempts) await new Promise((res) => setTimeout(res, delayMs));
      }
      return { found: false as const, ok: false, receiptsOutcome: [] as readonly NearReceiptOutcome[] };
    };

    const hasBackup = Boolean(this.rpcs[1] && this.rpcs[1] !== this.rpcs[0]);
    const primaryAttempts = waitUntil === "EXECUTED_OPTIMISTIC" ? 45 : 30;
    const backupAttempts = waitUntil === "EXECUTED_OPTIMISTIC" ? 35 : 30;
    const primary = await pollUrl(this.rpcs[0], primaryAttempts, 250, hasBackup);
    if (primary.found) {
      return { checks: [{ rpc: redactRpcUrl(this.rpcs[0]), ok: primary.ok }], receiptsOutcome: primary.receiptsOutcome };
    }

    if (hasBackup) {
      const backupUrl = this.rpcs[1]!;
      const backup = await pollUrl(backupUrl, backupAttempts, 250, false);
      return { checks: [{ rpc: redactRpcUrl(backupUrl), ok: backup.ok }], receiptsOutcome: backup.receiptsOutcome };
    }

    return { checks: [{ rpc: redactRpcUrl(this.rpcs[0]), ok: false }], receiptsOutcome: [] };
  }

  private async ensureWnearBuffer(
    amountIn: bigint,
    wrapBal: bigint,
    preTxParams?: { readonly nonce: bigint; readonly blkHash: Uint8Array },
  ): Promise<boolean> {
    if (wrapBal >= amountIn) return false;
    const [wrapStorage, floatAcct] = await Promise.all([
      this.view<unknown>(WRAP, "storage_balance_of", { account_id: this.floatId }, "optimistic").catch(() => null),
      this.rpc<{ amount: string }>("query", {
        request_type: "view_account",
        finality: "optimistic",
        account_id: this.floatId,
      }).catch(() => null),
    ]);
    const availFloat = floatAcct?.amount ? BigInt(floatAcct.amount) : 0n;
    const minDeposit = amountIn - wrapBal + 10_000_000_000_000_000_000_000n;
    const desiredWrap = amountIn * 4n > 2n * ONE_NEAR ? amountIn * 4n : 2n * ONE_NEAR;
    const reserveNative = ONE_NEAR / 2n; // preserve >= 0.5 NEAR liquid native for gas & storage deposits
    const maxAffordable = availFloat > reserveNative ? availFloat - reserveNative : 0n;
    const bufferedDeposit = maxAffordable < desiredWrap ? maxAffordable : desiredWrap;
    const wrapDeposit = bufferedDeposit >= minDeposit ? bufferedDeposit : minDeposit;

    const wrapActs = [];
    if (!wrapStorage) {
      wrapActs.push(A.functionCall("storage_deposit", { registration_only: true }, 10n * TGAS, DEFAULT_TOKEN_STORAGE));
    }
    wrapActs.push(A.functionCall("near_deposit", {}, 10n * TGAS, wrapDeposit));
    await this.dispatchAndAwaitOptimistic(WRAP, wrapActs, preTxParams);
    return true;
  }

  private async ensureBatchedTokenStorage(
    opts: {
      readonly tokenOut: string;
      readonly recipientW: string;
      readonly storageMin: bigint;
      readonly registerRecipient: boolean;
      readonly registerFloat: boolean;
    },
    useIncluded = false,
    preTxParams?: { readonly nonce: bigint; readonly blkHash: Uint8Array },
  ): Promise<string | undefined> {
    const acts = [];
    if (opts.registerRecipient) {
      acts.push(
        A.functionCall(
          "storage_deposit",
          { account_id: opts.recipientW, registration_only: true },
          15n * TGAS,
          opts.storageMin,
        ),
      );
    }
    if (opts.registerFloat) {
      acts.push(
        A.functionCall(
          "storage_deposit",
          { account_id: this.floatId, registration_only: true },
          15n * TGAS,
          opts.storageMin,
        ),
      );
    }
    if (acts.length === 0) return undefined;
    const res = useIncluded
      ? await this.dispatchAndWaitIncluded(opts.tokenOut, acts, preTxParams)
      : await this.dispatchAndAwaitOptimistic(opts.tokenOut, acts, preTxParams);
    if (opts.registerFloat && !useIncluded) {
      this.knownFloatStorageTokens.add(opts.tokenOut);
    }
    return res.txHash;
  }

  private scheduleImplicitInit(recipientW: string): void {
    if (this.pendingInits.has(recipientW)) return;
    const p = this.floatMutex
      .runExclusive("near", async () => {
        const exists = await this.rpc("query", {
          request_type: "view_account",
          finality: "optimistic",
          account_id: recipientW,
        })
          .then(() => true)
          .catch((e) => {
            if ((e as { isUnknown?: boolean }).isUnknown) return false;
            throw e;
          });
        if (!exists) {
          await this.dispatchAndAwaitOptimistic(recipientW, [A.transfer(IMPLICIT_INIT)]);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (this.pendingInits.get(recipientW) === p) {
          this.pendingInits.delete(recipientW);
        }
      });
    this.pendingInits.set(recipientW, p);
  }

  private async resolvePostTxBalanceDelta(opts: {
    readonly receiptsOutcome: readonly NearReceiptOutcome[];
    readonly checks: readonly { rpc: string; ok: boolean }[];
    readonly tokenContract: string;
    readonly targetAccount: string;
    readonly preBalance: bigint;
    readonly expectedMin: bigint;
  }): Promise<bigint> {
    const logDelta = extractReceiptBalanceDelta(opts.receiptsOutcome, opts.tokenContract, opts.targetAccount);
    if (logDelta !== null && logDelta >= opts.expectedMin) {
      return logDelta;
    }
    const confirmUrl = this.resolveConfirmRpcUrl(opts.checks);
    const altUrl = this.rpcs.find((u) => u !== confirmUrl);
    let delta = 0n;
    for (let i = 0; i < 4; i++) {
      const targetUrl = i === 2 && altUrl ? altUrl : confirmUrl;
      const fin: "optimistic" | "final" = i >= 3 ? "final" : "optimistic";
      const bal = await this.view<string>(opts.tokenContract, "ft_balance_of", { account_id: opts.targetAccount }, fin, targetUrl);
      delta = BigInt(bal) > opts.preBalance ? BigInt(bal) - opts.preBalance : 0n;
      if (delta >= opts.expectedMin) break;
      if (i + 1 < 4) await new Promise((r) => setTimeout(r, 250));
    }
    return delta;
  }

  async prepareBuyStorage(quote: BuyQuoteResult, recipientW: string): Promise<PreparedBuyStorage> {
    return this.floatMutex.runExclusive("near", async () => {
      if (!NEAR_ACCOUNT_RE.test(recipientW)) {
        throw new Error(`Invalid NEAR recipient account: ${recipientW}`);
      }
      const ctx = quote.rawContext as NearBuyContext;
      const isDcl = ctx.routeKind === "rhea-dcl";
      if (isDcl) {
        if (!Array.isArray(ctx.poolIds) || !isValidDclPoolChain(ctx.poolIds, WRAP, quote.tokenOut)) {
          throw new Error("Invalid NEAR DCL route context: missing or malformed poolIds");
        }
      }
      const amountIn = BigInt(ctx.amountInYocto);
      const storageMin = BigInt(ctx.tokenStorageMin);
      if (storageMin < 0n || storageMin > MAX_NEAR_TOKEN_STORAGE) {
        throw new Error(`Refusing NEAR token storage_deposit (${storageMin}) exceeding safety cap (${MAX_NEAR_TOKEN_STORAGE})`);
      }

      const allowPrefinalityStorage = storageMin <= MAX_PREFINALITY_TOKEN_STORAGE;
      const needFloatStorageCheck = isDcl && !this.knownFloatStorageTokens.has(quote.tokenOut);
      const [wrapBal, tokStorage, floatTokStorage] = await Promise.all([
        this.view<string>(WRAP, "ft_balance_of", { account_id: this.floatId }, "optimistic")
          .then((v) => BigInt(v))
          .catch(() => 0n),
        allowPrefinalityStorage
          ? this.view<unknown>(quote.tokenOut, "storage_balance_of", { account_id: recipientW }, "optimistic").catch(() => null)
          : Promise.resolve<unknown>(null),
        allowPrefinalityStorage && needFloatStorageCheck
          ? this.view<unknown>(quote.tokenOut, "storage_balance_of", { account_id: this.floatId }, "optimistic").catch(() => null)
          : Promise.resolve<unknown>(this.knownFloatStorageTokens.has(quote.tokenOut) ? true : null),
      ]);
      if (isDcl && floatTokStorage) {
        this.knownFloatStorageTokens.add(quote.tokenOut);
      }

      await this.ensureWnearBuffer(amountIn, wrapBal);

      if (!allowPrefinalityStorage) {
        return {
          txHashes: [],
          recipientRegistered: false,
          floatRegistered: false,
          storageSubmitted: false,
          wrapBufferReady: true,
        };
      }

      const registerRecipient = !tokStorage;
      const registerFloat = needFloatStorageCheck && !floatTokStorage;
      const txHashes: string[] = [];
      const storageTxHash = await this.ensureBatchedTokenStorage(
        {
          tokenOut: quote.tokenOut,
          recipientW,
          storageMin,
          registerRecipient,
          registerFloat,
        },
        true,
      );
      if (storageTxHash) {
        txHashes.push(storageTxHash);
      }

      return {
        txHashes,
        recipientRegistered: !registerRecipient,
        floatRegistered: !isDcl || Boolean(floatTokStorage),
        storageSubmitted: Boolean(storageTxHash),
        wrapBufferReady: true,
      };
    });
  }

  async executeBuy(
    quote: BuyQuoteResult,
    recipientW: string,
    preparedStorage?: PreparedBuyStorage,
    onBroadcast?: (txHash: string) => void,
  ): Promise<ExecutedBuyResult> {
    return this.floatMutex.runExclusive("near", async () => {
    const t0 = performance.now();
    if (!NEAR_ACCOUNT_RE.test(recipientW)) {
      throw new Error(`Invalid NEAR recipient account: ${recipientW}`);
    }
    const ctx = quote.rawContext as NearBuyContext;
    const isDcl = ctx.routeKind === "rhea-dcl";
    if (isDcl) {
      if (!Array.isArray(ctx.poolIds) || !isValidDclPoolChain(ctx.poolIds, WRAP, quote.tokenOut)) {
        throw new Error("Invalid NEAR DCL route context: missing or malformed poolIds");
      }
    }
    const amountIn = BigInt(ctx.amountInYocto);
    const storageMin = BigInt(ctx.tokenStorageMin);
    if (storageMin < 0n || storageMin > MAX_NEAR_TOKEN_STORAGE) {
      throw new Error(`Refusing NEAR token storage_deposit (${storageMin}) exceeding safety cap (${MAX_NEAR_TOKEN_STORAGE})`);
    }

    // Unified pre-swap Promise.all: reads storage checks (if not already confirmed), wNEAR buffer
    // balance (once total, skipping duplicate setup wrap check when wrapBufferReady=true), pre-swap
    // token balances, and float tx params in a single concurrent RPC round-trip.
    const additionalTxHashes: string[] = [...(preparedStorage?.txHashes ?? [])];
    const needRecipientStorageCheck = !preparedStorage?.recipientRegistered;
    const needFloatStorageCheck =
      isDcl && !preparedStorage?.floatRegistered && !this.knownFloatStorageTokens.has(quote.tokenOut);

    const [
      initialWrapBal,
      initialTokStorage,
      initialFloatTokStorage,
      preRecipientTokBalRaw,
      preFloatTokBalRaw,
      initialSwapTxParams,
    ] = await Promise.all([
      this.view<string>(WRAP, "ft_balance_of", { account_id: this.floatId }, "optimistic")
        .then((v) => BigInt(v))
        .catch(() => 0n),
      needRecipientStorageCheck
        ? this.view<unknown>(quote.tokenOut, "storage_balance_of", { account_id: recipientW }, "optimistic").catch(() => null)
        : Promise.resolve<unknown>(true),
      needFloatStorageCheck
        ? this.view<unknown>(quote.tokenOut, "storage_balance_of", { account_id: this.floatId }, "optimistic").catch(() => null)
        : Promise.resolve<unknown>(true),
      this.view<string>(quote.tokenOut, "ft_balance_of", { account_id: recipientW }, "optimistic"),
      isDcl
        ? this.view<string>(quote.tokenOut, "ft_balance_of", { account_id: this.floatId }, "optimistic")
        : Promise.resolve("0"),
      this.resolveTxParams(),
    ]);

    let tokStorage = initialTokStorage;
    let floatTokStorage = initialFloatTokStorage;
    if (
      preparedStorage?.storageSubmitted &&
      ((needRecipientStorageCheck && !tokStorage) || (needFloatStorageCheck && !floatTokStorage))
    ) {
      // Edge case: intents.far settled faster than the INCLUDED 1-hop storage_deposit receipt executed.
      // Poll optimistic storage_balance_of up to 6x200ms (~1.2s) before falling back to a duplicate deposit.
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, 200));
        const [polledRec, polledFloat] = await Promise.all([
          needRecipientStorageCheck && !tokStorage
            ? this.view<unknown>(quote.tokenOut, "storage_balance_of", { account_id: recipientW }, "optimistic").catch(() => null)
            : Promise.resolve<unknown>(tokStorage),
          needFloatStorageCheck && !floatTokStorage
            ? this.view<unknown>(quote.tokenOut, "storage_balance_of", { account_id: this.floatId }, "optimistic").catch(() => null)
            : Promise.resolve<unknown>(floatTokStorage),
        ]);
        if (needRecipientStorageCheck && polledRec) tokStorage = polledRec;
        if (needFloatStorageCheck && polledFloat) floatTokStorage = polledFloat;
        if ((!needRecipientStorageCheck || tokStorage) && (!needFloatStorageCheck || floatTokStorage)) {
          break;
        }
      }
    }
    if (isDcl && (floatTokStorage || preparedStorage?.floatRegistered)) {
      this.knownFloatStorageTokens.add(quote.tokenOut);
    }

    let swapTxParams = initialSwapTxParams;
    if (initialWrapBal < amountIn) {
      if (await this.ensureWnearBuffer(amountIn, initialWrapBal, swapTxParams)) {
        swapTxParams = this.nextSequentialTxParams(swapTxParams);
      }
    }

    const registerRecipient = needRecipientStorageCheck && !tokStorage;
    const registerFloat = needFloatStorageCheck && !floatTokStorage;
    if (registerRecipient || registerFloat) {
      const storageTxHash = await this.ensureBatchedTokenStorage(
        {
          tokenOut: quote.tokenOut,
          recipientW,
          storageMin,
          registerRecipient,
          registerFloat,
        },
        false,
        swapTxParams,
      );
      if (storageTxHash) {
        additionalTxHashes.push(storageTxHash);
        if (registerFloat) {
          this.knownFloatStorageTokens.add(quote.tokenOut);
        }
        swapTxParams = this.nextSequentialTxParams(swapTxParams);
      }
    }

    if (isDcl) {
      // 3 (DCL): Swap wNEAR -> tokenOut on dclv2.ref-labs.near into floatId, verify floatDelta,
      // then deliver exact floatDelta via ft_transfer to recipientW using sequential nonce (0 extra RPCs).
      const preFloatTokBal = BigInt(preFloatTokBalRaw);
      const preRecipientTokBal = BigInt(preRecipientTokBalRaw);
      const minOut = BigInt(quote.minAmountOut);
      const dclSwapMsg = {
        Swap: {
          pool_ids: ctx.poolIds,
          output_token: quote.tokenOut,
          min_output_amount: minOut.toString(),
          skip_unwrap_near: true,
        },
      };
      const swapTx = createTransaction(
        this.floatId,
        this.kp.getPublicKey(),
        WRAP,
        swapTxParams.nonce,
        [
          A.functionCall(
            "ft_transfer_call",
            { receiver_id: RHEA_DCL, amount: amountIn.toString(), msg: JSON.stringify(dclSwapMsg) },
            dclSwapGas(ctx.poolIds.length),
            1n,
          ),
        ],
        swapTxParams.blkHash,
      );
      const { signedTransaction, txHash } = await this.signer.signTransaction(swapTx);
      const swapTxHash = baseEncode(txHash);

      let floatDelta = 0n;
      try {
        onBroadcast?.(swapTxHash);
        const swapRes = await this.sendTxOptimistic(Buffer.from(signedTransaction.encode()).toString("base64"), swapTxHash);
        if (!swapRes.checks.every((c) => c.ok)) throw new Error("NEAR DCL buy swap tx failed on-chain finality verification");
        floatDelta = await this.resolvePostTxBalanceDelta({
          receiptsOutcome: swapRes.receiptsOutcome,
          checks: swapRes.checks,
          tokenContract: quote.tokenOut,
          targetAccount: this.floatId,
          preBalance: preFloatTokBal,
          expectedMin: minOut,
        });
      } catch (e) {
        throw new BroadcastError((e as Error).message, swapTxHash);
      }
      if (floatDelta < minOut) {
        throw new BroadcastError(`NEAR DCL float delta ${floatDelta} < minAmountOut ${quote.minAmountOut}`, swapTxHash);
      }
      additionalTxHashes.push(swapTxHash);

      let signedTransferTx: Awaited<ReturnType<KeyPairSigner["signTransaction"]>>["signedTransaction"];
      let transferTxHash: string;
      try {
        const transferTxParams = this.nextSequentialTxParams(swapTxParams);
        const transferTx = createTransaction(
          this.floatId,
          this.kp.getPublicKey(),
          quote.tokenOut,
          transferTxParams.nonce,
          [A.functionCall("ft_transfer", { receiver_id: recipientW, amount: floatDelta.toString() }, 30n * TGAS, 1n)],
          transferTxParams.blkHash,
        );
        const signed = await this.signer.signTransaction(transferTx);
        signedTransferTx = signed.signedTransaction;
        transferTxHash = baseEncode(signed.txHash);
      } catch (e) {
        throw new BroadcastError((e as Error).message, swapTxHash);
      }

      let transferChecks: { rpc: string; ok: boolean }[];
      let deliveredDelta = 0n;
      try {
        const transferRes = await this.sendTxOptimistic(Buffer.from(signedTransferTx.encode()).toString("base64"), transferTxHash);
        transferChecks = transferRes.checks;
        if (!transferChecks.every((c) => c.ok)) throw new Error("NEAR DCL delivery ft_transfer tx failed on-chain finality verification");
        deliveredDelta = await this.resolvePostTxBalanceDelta({
          receiptsOutcome: transferRes.receiptsOutcome,
          checks: transferChecks,
          tokenContract: quote.tokenOut,
          targetAccount: recipientW,
          preBalance: preRecipientTokBal,
          expectedMin: minOut,
        });
      } catch (e) {
        throw new BroadcastError((e as Error).message, transferTxHash);
      }
      if (deliveredDelta < minOut) {
        throw new BroadcastError(`NEAR DCL delivered delta ${deliveredDelta} < minAmountOut ${quote.minAmountOut}`, transferTxHash);
      }

      this.scheduleImplicitInit(recipientW);
      return {
        txHash: transferTxHash,
        additionalTxHashes,
        deliveredAmount: deliveredDelta.toString(),
        explorerUrl: `${EXPLORER_TX_URL.near}${transferTxHash}`,
        chainMs: Math.round(performance.now() - t0),
        rpcChecks: transferChecks,
      };
    }

    // 3 (V1): Execute swap into registered W using fast EXECUTED_OPTIMISTIC confirmation
    const preTokBal = BigInt(preRecipientTokBalRaw);
    const swapMsg = { actions: ctx.actions, swap_out_recipient: recipientW, skip_unwrap_near: true, skip_degen_price_sync: true };
    const swapTx = createTransaction(
      this.floatId,
      this.kp.getPublicKey(),
      WRAP,
      swapTxParams.nonce,
      [A.functionCall("ft_transfer_call", { receiver_id: REF, amount: amountIn.toString(), msg: JSON.stringify(swapMsg) }, 100n * TGAS, 1n)],
      swapTxParams.blkHash,
    );
    const { signedTransaction, txHash } = await this.signer.signTransaction(swapTx);
    const swapTxHash = baseEncode(txHash);
    const minOut = BigInt(quote.minAmountOut);

    let swapChecks: { rpc: string; ok: boolean }[];
    let deliveredDelta = 0n;
    try {
      onBroadcast?.(swapTxHash);
      const swapRes = await this.sendTxOptimistic(Buffer.from(signedTransaction.encode()).toString("base64"), swapTxHash);
      swapChecks = swapRes.checks;
      if (!swapChecks.every((c) => c.ok)) throw new Error("NEAR buy tx failed on-chain finality verification");
      deliveredDelta = await this.resolvePostTxBalanceDelta({
        receiptsOutcome: swapRes.receiptsOutcome,
        checks: swapChecks,
        tokenContract: quote.tokenOut,
        targetAccount: recipientW,
        preBalance: preTokBal,
        expectedMin: minOut,
      });
    } catch (e) {
      throw new BroadcastError((e as Error).message, swapTxHash);
    }
    if (deliveredDelta < minOut) {
      throw new BroadcastError(`NEAR delivered delta ${deliveredDelta} < minAmountOut ${quote.minAmountOut}`, swapTxHash);
    }

    this.scheduleImplicitInit(recipientW);
    return {
      txHash: swapTxHash,
      additionalTxHashes,
      deliveredAmount: deliveredDelta.toString(),
      explorerUrl: `${EXPLORER_TX_URL.near}${swapTxHash}`,
      chainMs: Math.round(performance.now() - t0),
      rpcChecks: swapChecks,
    };
    });
  }

  private async nextFloatNonce(): Promise<bigint> {
    const ak = await this.rpc<{ nonce: string | number }>("query", {
      request_type: "view_access_key",
      finality: "optimistic",
      account_id: this.floatId,
      public_key: this.kp.getPublicKey().toString(),
    });
    const chainNonce = BigInt(ak.nonce);
    const next = (chainNonce > this.lastFloatNonce ? chainNonce : this.lastFloatNonce) + 1n;
    this.lastFloatNonce = next;
    return next;
  }

  private async resolveTxParams(): Promise<{ readonly nonce: bigint; readonly blkHash: Uint8Array }> {
    const cached = this.cachedFinalBlockHash;
    if (cached && Date.now() - cached.fetchedAtMs < FINAL_BLOCK_HASH_TTL_MS) {
      const nonce = await this.nextFloatNonce();
      return { nonce, blkHash: cached.hash };
    }
    const [nonce, b] = await Promise.all([
      this.nextFloatNonce(),
      this.rpc<{ header: { hash: string } }>("block", { finality: "final" }),
    ]);
    const blkHash = baseDecode(b.header.hash);
    if (blkHash.length !== 32) {
      throw new Error(`Invalid NEAR final block hash length: ${blkHash.length}`);
    }
    this.cachedFinalBlockHash = { hash: blkHash, fetchedAtMs: Date.now() };
    return { nonce, blkHash };
  }

  private nextSequentialTxParams(prev: { readonly nonce: bigint; readonly blkHash: Uint8Array }): {
    readonly nonce: bigint;
    readonly blkHash: Uint8Array;
  } {
    const next = (this.lastFloatNonce > prev.nonce ? this.lastFloatNonce : prev.nonce) + 1n;
    this.lastFloatNonce = next;
    return { nonce: next, blkHash: prev.blkHash };
  }

  private async sendTxWithWaitUntil(
    signedTxBase64: string,
    txHash: string,
    waitUntil: "EXECUTED_OPTIMISTIC" | "INCLUDED",
    returnOnIncluded = true,
  ): Promise<{ checks: { rpc: string; ok: boolean }[]; receiptsOutcome: readonly NearReceiptOutcome[] }> {
    const candidates = [this.rpcs[0], ...this.rpcs.filter((u) => u !== this.rpcs[0])];
    let broadcastAccepted = false;
    let hadAmbiguousSend = false;
    let lastErr: unknown;

    for (let idx = 0; idx < candidates.length; idx++) {
      const candidate = candidates[idx]!;
      try {
        const r = await fetch(candidate, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "send_tx",
            params: { signed_tx_base64: signedTxBase64, wait_until: waitUntil },
          }),
          signal: AbortSignal.timeout(4_000),
        });
        if (!r.ok) {
          if (r.status >= 500) hadAmbiguousSend = true;
          throw new Error(`send_tx (${redactRpcUrl(candidate)}): HTTP ${r.status}`);
        }
        const j = (await r.json()) as {
          result?: NearSendTxOutcome;
          error?: { name?: string; cause?: { name?: string }; message?: string; data?: unknown };
        };
        if (j.error) {
          const eName = j.error.cause?.name ?? j.error.name ?? "";
          if (eName === "TIMEOUT_ERROR") {
            broadcastAccepted = true;
            hadAmbiguousSend = true;
            break;
          }
          const errStr = JSON.stringify(j.error);
          const rpcErr = new Error(`send_tx (${redactRpcUrl(candidate)}): ${errStr}`);
          // Clean immediate validation rejection on attempt 0 (no prior 5xx/transport ambiguity): never mask with verifyFinality
          if (idx === 0 && !hadAmbiguousSend && /INVALID_TRANSACTION|InvalidTxError/i.test(errStr)) {
            this.handleStaleNonceOrBlockError(errStr);
            throw Object.assign(rpcErr, { isCleanValidationReject: true });
          }
          throw rpcErr;
        }
        broadcastAccepted = true;
        const parsed = parseNearExecutionOutcome(j.result);
        if (parsed.executed) {
          return {
            checks: [{ rpc: redactRpcUrl(candidate), ok: parsed.ok }],
            receiptsOutcome: j.result?.receipts_outcome ?? [],
          };
        }
        if (j.result?.status?.Failure || j.result?.transaction_outcome?.outcome?.status?.Failure) {
          return {
            checks: [{ rpc: redactRpcUrl(candidate), ok: false }],
            receiptsOutcome: j.result?.receipts_outcome ?? [],
          };
        }
        if (
          returnOnIncluded &&
          waitUntil === "INCLUDED" &&
          j.result?.final_execution_status &&
          NEAR_INCLUDED_STATUSES.has(j.result.final_execution_status)
        ) {
          return {
            checks: [{ rpc: redactRpcUrl(candidate), ok: true }],
            receiptsOutcome: j.result?.receipts_outcome ?? [],
          };
        }
        // RPC returned INCLUDED / NONE / STARTED and execution is still pending -> poll verifyFinality(EXECUTED_OPTIMISTIC -> NONE)
        return this.verifyFinality(txHash, this.floatId, "EXECUTED_OPTIMISTIC");
      } catch (e) {
        if ((e as { isCleanValidationReject?: boolean }).isCleanValidationReject) {
          throw this.sanitizeRpcError(e);
        }
        lastErr = e;
        if ((e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError") {
          broadcastAccepted = true;
          hadAmbiguousSend = true;
          break;
        }
        // Transport/network failure or HTTP 5xx may still have forwarded the tx to the network
        if (idx === 0 || !String((e as Error)?.message ?? "").startsWith("send_tx (")) {
          hadAmbiguousSend = true;
        }
      }
    }

    if (broadcastAccepted) {
      return this.verifyFinality(txHash, this.floatId, "EXECUTED_OPTIMISTIC");
    }
    if (hadAmbiguousSend) {
      // Primary may have broadcast before 5xx/transport error causing backup to reject (e.g. InvalidNonce/Expired).
      // Check authoritative finality before surfacing lastErr.
      const res = await this.verifyFinality(txHash, this.floatId, "EXECUTED_OPTIMISTIC");
      if (res.checks.every((c) => c.ok)) {
        return res;
      }
    }
    const sanitized = this.sanitizeRpcError(lastErr);
    this.handleStaleNonceOrBlockError(sanitized.message);
    throw sanitized;
  }

  private sendTxOptimistic(
    signedTxBase64: string,
    txHash: string,
  ): Promise<{ checks: { rpc: string; ok: boolean }[]; receiptsOutcome: readonly NearReceiptOutcome[] }> {
    return this.sendTxWithWaitUntil(signedTxBase64, txHash, "INCLUDED", false);
  }

  private sendTxIncluded(
    signedTxBase64: string,
    txHash: string,
  ): Promise<{ checks: { rpc: string; ok: boolean }[]; receiptsOutcome: readonly NearReceiptOutcome[] }> {
    return this.sendTxWithWaitUntil(signedTxBase64, txHash, "INCLUDED", true);
  }

  private async dispatchAndAwaitOptimistic(
    receiver: string,
    acts: Parameters<typeof createTransaction>[4],
    preTxParams?: { readonly nonce: bigint; readonly blkHash: Uint8Array },
  ): Promise<{ txHash: string; checks: { rpc: string; ok: boolean }[]; receiptsOutcome: readonly NearReceiptOutcome[] }> {
    const { nonce, blkHash } = preTxParams ?? (await this.resolveTxParams());
    const tx = createTransaction(this.floatId, this.kp.getPublicKey(), receiver, nonce, acts, blkHash);
    const { signedTransaction, txHash } = await this.signer.signTransaction(tx);
    const hash = baseEncode(txHash);
    const { checks, receiptsOutcome } = await this.sendTxOptimistic(Buffer.from(signedTransaction.encode()).toString("base64"), hash);
    if (!checks.every((c) => c.ok)) throw new Error(`NEAR tx ${hash} failed on-chain finality check`);
    return { txHash: hash, checks, receiptsOutcome };
  }

  private async dispatchAndWaitIncluded(
    receiver: string,
    acts: Parameters<typeof createTransaction>[4],
    preTxParams?: { readonly nonce: bigint; readonly blkHash: Uint8Array },
  ): Promise<{ txHash: string; checks: { rpc: string; ok: boolean }[]; receiptsOutcome: readonly NearReceiptOutcome[] }> {
    const { nonce, blkHash } = preTxParams ?? (await this.resolveTxParams());
    const tx = createTransaction(this.floatId, this.kp.getPublicKey(), receiver, nonce, acts, blkHash);
    const { signedTransaction, txHash } = await this.signer.signTransaction(tx);
    const hash = baseEncode(txHash);
    const { checks, receiptsOutcome } = await this.sendTxIncluded(Buffer.from(signedTransaction.encode()).toString("base64"), hash);
    if (!checks.every((c) => c.ok)) throw new Error(`NEAR tx ${hash} failed on-chain finality check`);
    return { txHash: hash, checks, receiptsOutcome };
  }

  async prepareSell(req: {
    readonly quoteId: string;
    readonly tokenAddress: string;
    readonly amountIn: string;
    readonly walletAddressW: string;
    readonly walletPublicKeyW?: string;
    readonly slippageBps: number;
  }): Promise<SellPrepareResponse> {
    if (!req.walletPublicKeyW) throw new Error("NEAR NEP-366 sell requires walletPublicKeyW");
    const sellAmt = BigInt(req.amountIn);
    if (sellAmt <= 0n) throw new Error("NEAR sell amountIn must be positive");

    const [nearUsd, onChainBal, rtRes, b, initialAk] = await Promise.all([
      this.getNearUsdPrice(),
      this.view<string>(req.tokenAddress, "ft_balance_of", { account_id: req.walletAddressW })
        .then((v) => BigInt(v))
        .catch(() => 0n),
      this.quoteRheaRoute(req.tokenAddress, WRAP, sellAmt, req.slippageBps, req.walletAddressW).then(
        (v) => ({ ok: true as const, value: v }),
        (err) => ({ ok: false as const, err }),
      ),
      this.rpc<{ header: { height: number } }>("block", { finality: "optimistic" }),
      (async () => {
        const pendingInit = this.pendingInits.get(req.walletAddressW);
        if (pendingInit) await pendingInit;
        return this.rpc<{ nonce: string | number }>("query", {
          request_type: "view_access_key",
          finality: "optimistic",
          account_id: req.walletAddressW,
          public_key: req.walletPublicKeyW!,
        }).catch((e) => {
          if ((e as { isUnknown?: boolean }).isUnknown) return null;
          throw e;
        });
      })(),
    ]);
    if (sellAmt > onChainBal) {
      throw new Error(`Insufficient NEAR on-chain token balance: requested ${sellAmt} > held ${onChainBal}`);
    }
    if (!rtRes.ok) {
      throw rtRes.err;
    }
    const rt = rtRes.value;

    let ak = initialAk;
    if (ak === null) {
      ak = await this.floatMutex.runExclusive("near", async () => {
        const recheckAk = await this.rpc<{ nonce: string | number }>("query", {
          request_type: "view_access_key",
          finality: "optimistic",
          account_id: req.walletAddressW,
          public_key: req.walletPublicKeyW!,
        }).catch((e) => {
          if ((e as { isUnknown?: boolean }).isUnknown) return null;
          throw e;
        });
        if (recheckAk !== null) return recheckAk;

        const initRes = await this.dispatchAndAwaitOptimistic(req.walletAddressW, [A.transfer(IMPLICIT_INIT)]);
        const confirmUrl = this.resolveConfirmRpcUrl(initRes.checks);
        const altUrl = this.rpcs.find((u) => u !== confirmUrl);
        for (let i = 0; i < 4; i++) {
          const targetUrl = i === 2 && altUrl ? altUrl : confirmUrl;
          const fin: "optimistic" | "final" = i >= 3 ? "final" : "optimistic";
          try {
            return await this.rpc<{ nonce: string | number }>(
              "query",
              {
                request_type: "view_access_key",
                finality: fin,
                account_id: req.walletAddressW,
                public_key: req.walletPublicKeyW!,
              },
              targetUrl,
            );
          } catch (e) {
            if (!(e as { isUnknown?: boolean }).isUnknown || i + 1 >= 4) throw e;
            await new Promise((r) => setTimeout(r, 250));
          }
        }
        throw new Error(`NEAR implicit init finalized but view_access_key(${req.walletAddressW}) is still unknown`);
      });
    }

    const delKey = `${req.walletAddressW}:${req.walletPublicKeyW}`;
    const chainNonce = BigInt(ak.nonce);
    const prevNonce = this.lastDelegateNonces.get(delKey) ?? 0n;
    const nonce = (chainNonce > prevNonce ? chainNonce : prevNonce) + 1n;
    const maxBlockHeight = BigInt(b.header.height) + 600n;

    let innerMethod: "ft_transfer_call" | "ft_transfer";
    let argsJson: string;
    let gas: bigint;
    const deposit = 1n;

    if (rt.kind === "rhea-dcl") {
      // Ensure floatId is registered on req.tokenAddress before W transfers tokens to floatId (cached per token)
      if (!this.knownFloatStorageTokens.has(req.tokenAddress)) {
        let floatTokStorage = await this.view<unknown>(
          req.tokenAddress,
          "storage_balance_of",
          { account_id: this.floatId },
          "optimistic",
        ).catch(() => null);
        if (!floatTokStorage) {
          let storageMin = DEFAULT_TOKEN_STORAGE;
          try {
            const bounds = await this.view<{ min?: string }>(req.tokenAddress, "storage_balance_bounds", {});
            if (bounds?.min) storageMin = BigInt(bounds.min);
          } catch {}
          if (storageMin > MAX_NEAR_TOKEN_STORAGE) {
            throw new Error(
              `Refusing malicious NEAR token with extreme storage_balance_bounds.min (${storageMin} > cap ${MAX_NEAR_TOKEN_STORAGE})`,
            );
          }
          await this.floatMutex.runExclusive("near", async () => {
            if (this.knownFloatStorageTokens.has(req.tokenAddress)) {
              floatTokStorage = true;
              return;
            }
            const recheck = await this.view<unknown>(
              req.tokenAddress,
              "storage_balance_of",
              { account_id: this.floatId },
              "optimistic",
            ).catch(() => null);
            if (recheck) {
              floatTokStorage = recheck;
              return;
            }
            await this.dispatchAndAwaitOptimistic(req.tokenAddress, [
              A.functionCall("storage_deposit", { account_id: this.floatId, registration_only: true }, 15n * TGAS, storageMin),
            ]);
            floatTokStorage = true;
          });
        }
        if (floatTokStorage) {
          this.knownFloatStorageTokens.add(req.tokenAddress);
        }
      }

      innerMethod = "ft_transfer";
      argsJson = JSON.stringify({ receiver_id: this.floatId, amount: req.amountIn });
      gas = 30n * TGAS;
    } else {
      innerMethod = "ft_transfer_call";
      const innerMsg = JSON.stringify({
        actions: rt.actions,
        swap_out_recipient: this.floatId,
        skip_unwrap_near: true,
        skip_degen_price_sync: true,
      });
      argsJson = JSON.stringify({ receiver_id: REF, amount: req.amountIn, msg: innerMsg });
      gas = 100n * TGAS;
    }

    const expiresAtMs = Date.now() + 25_000;
    if (this.pendingSells.size > 100) {
      const now = Date.now();
      for (const [k, v] of this.pendingSells) {
        if (now > v.expiresAtMs) this.pendingSells.delete(k);
      }
    }
    this.pendingSells.set(req.quoteId, {
      routeKind: rt.kind,
      ...(rt.kind === "rhea-dcl" ? { dclPoolIds: rt.poolIds } : {}),
      innerMethod,
      tokenAddress: req.tokenAddress,
      soldAmount: req.amountIn,
      receiverId: req.tokenAddress,
      walletW: req.walletAddressW,
      walletPubKey: req.walletPublicKeyW,
      nonce,
      maxBlockHeight,
      expectedOutYocto: rt.expectedOut,
      minOutYocto: rt.minOut,
      nearUsdPrice: nearUsd,
      innerMsg: argsJson,
      innerGas: gas,
      innerDeposit: deposit,
      expiresAtMs,
    });

    return {
      quoteId: req.quoteId,
      chain: "near",
      expectedOut: rt.expectedOut.toString(),
      minAmountOut: rt.minOut.toString(),
      expectedOutUsd: Number(((Number(rt.expectedOut) / 1e24) * nearUsd).toFixed(4)),
      solverChainAddress: this.floatId,
      expiresAtMs,
      signingPayload: {
        kind: "near-delegate",
        receiverId: req.tokenAddress,
        nonce: nonce.toString(),
        maxBlockHeight: maxBlockHeight.toString(),
        actions: [{ methodName: innerMethod, argsJson, gas: gas.toString(), deposit: deposit.toString() }],
      },
    };
  }

  async submitSell(req: SellSubmitRequest, onBroadcast?: (txHash: string) => void): Promise<ExecutedSellResult> {
    return this.floatMutex.runExclusive("near", async () => {
    if (req.signedPayload.kind !== "near-delegate") throw new Error("Expected near-delegate signedPayload");
    const pending = this.pendingSells.get(req.quoteId);
    if (!pending) throw new Error(`Unknown or expired NEAR sell quote ${req.quoteId}`);
    this.pendingSells.delete(req.quoteId);
    if (Date.now() > pending.expiresAtMs) throw new Error(`NEAR sell quote ${req.quoteId} expired`);
    if (req.walletAddressW !== pending.walletW) {
      throw new Error(`NEAR sell wallet mismatch (${req.walletAddressW} != ${pending.walletW})`);
    }

    const t0 = performance.now();
    // Reconstruct exact allowlisted DelegateAction on server and verify W's NEP-366 signature matches
    const pubBytes = baseDecode(pending.walletPubKey.replace(/^ed25519:/, ""));
    const dummySig = signNearDelegateAction(
      {
        senderId: pending.walletW,
        publicKey: pending.walletPubKey,
        nonce: pending.nonce,
        maxBlockHeight: pending.maxBlockHeight,
        receiverId: pending.receiverId,
        actions: [{ methodName: pending.innerMethod, argsJson: pending.innerMsg, gas: pending.innerGas, deposit: pending.innerDeposit }],
      },
      new Uint8Array(32).fill(1),
    );
    if (req.signedPayload.delegateActionBase64 !== dummySig.delegateActionBase64) {
      throw new Error("NEAR signed DelegateAction bytes do not match allowlisted sell payload");
    }
    const delBytes = new Uint8Array(Buffer.from(dummySig.delegateActionBase64, "base64"));
    const hash = computeNearDelegateActionHash(delBytes);
    const userSigBytes = baseDecode(req.signedPayload.signature.replace(/^ed25519:/, ""));
    if (!ed25519.verify(userSigBytes, hash, pubBytes)) {
      throw new Error("Invalid NEAR DelegateAction signature from W");
    }

    const innerAct = A.functionCall(
      pending.innerMethod,
      JSON.parse(pending.innerMsg) as Record<string, unknown>,
      pending.innerGas,
      pending.innerDeposit,
    );
    const da = buildDelegateAction({
      actions: [innerAct],
      maxBlockHeight: pending.maxBlockHeight,
      nonce: pending.nonce,
      publicKey: PublicKey.fromString(pending.walletPubKey),
      receiverId: pending.receiverId,
      senderId: pending.walletW,
    });
    const sigObj = new Signature({ keyType: 0, data: userSigBytes });

    if (pending.routeKind === "rhea-dcl") {
      const poolIds = pending.dclPoolIds;
      if (!poolIds || !isValidDclPoolChain(poolIds, pending.tokenAddress, WRAP)) {
        throw new Error("Missing or invalid DCL poolIds on pending NEAR DCL sell");
      }
      const soldAmt = BigInt(pending.soldAmount);
      const [preFloatTokBalRaw, preWnearBalRaw, relayTxParams] = await Promise.all([
        this.view<string>(pending.tokenAddress, "ft_balance_of", { account_id: this.floatId }, "optimistic"),
        this.view<string>(WRAP, "ft_balance_of", { account_id: this.floatId }, "optimistic"),
        this.resolveTxParams(),
      ]);
      const preFloatTokBal = BigInt(preFloatTokBalRaw);
      const preWnearBal = BigInt(preWnearBalRaw);

      const { txHash: relayTxHash, checks: relayChecks, receiptsOutcome: relayReceipts } =
        await this.dispatchAndAwaitOptimistic(
          pending.walletW,
          [A.signedDelegate({ delegateAction: da, signature: sigObj }) as unknown as ReturnType<typeof A.functionCall>],
          relayTxParams,
        );
      onBroadcast?.(relayTxHash);

      const delKey = `${pending.walletW}:${pending.walletPubKey}`;
      const prevDelNonce = this.lastDelegateNonces.get(delKey) ?? 0n;
      if (pending.nonce > prevDelNonce) {
        this.lastDelegateNonces.set(delKey, pending.nonce);
      }

      // Confirm floatId received the transferred tokens before executing DCL swap
      const receivedDelta = await this.resolvePostTxBalanceDelta({
        receiptsOutcome: relayReceipts,
        checks: relayChecks,
        tokenContract: pending.tokenAddress,
        targetAccount: this.floatId,
        preBalance: preFloatTokBal,
        expectedMin: soldAmt,
      });
      if (receivedDelta < soldAmt) {
        throw new Error(`NEAR DCL sell relay delta ${receivedDelta} < soldAmount ${pending.soldAmount} (relayTx=${relayTxHash})`);
      }

      const dclSwapMsg = {
        Swap: {
          pool_ids: poolIds,
          output_token: WRAP,
          min_output_amount: pending.minOutYocto.toString(),
          skip_unwrap_near: true,
        },
      };

      const tryRefundTokensToW = async (): Promise<string | null> => {
        try {
          const curTokBal = BigInt(
            await this.view<string>(pending.tokenAddress, "ft_balance_of", { account_id: this.floatId }, "optimistic"),
          );
          if (curTokBal < soldAmt) return null;
          const refundRes = await this.dispatchAndAwaitOptimistic(pending.tokenAddress, [
            A.functionCall("ft_transfer", { receiver_id: pending.walletW, amount: pending.soldAmount }, 30n * TGAS, 1n),
          ]);
          return refundRes.txHash;
        } catch {
          return null;
        }
      };

      let swapTxHash = "";
      let swapChecks: { rpc: string; ok: boolean }[];
      let delta = 0n;
      try {
        const swapTxParams = this.nextSequentialTxParams(relayTxParams);
        const swapRes = await this.dispatchAndAwaitOptimistic(
          pending.tokenAddress,
          [
            A.functionCall(
              "ft_transfer_call",
              { receiver_id: RHEA_DCL, amount: pending.soldAmount, msg: JSON.stringify(dclSwapMsg) },
              dclSwapGas(poolIds.length),
              1n,
            ),
          ],
          swapTxParams,
        );
        swapTxHash = swapRes.txHash;
        swapChecks = swapRes.checks;
        if (!swapChecks.every((c) => c.ok)) {
          throw new Error(`NEAR DCL sell swap tx ${swapTxHash} failed on-chain finality check`);
        }

        delta = await this.resolvePostTxBalanceDelta({
          receiptsOutcome: swapRes.receiptsOutcome,
          checks: swapChecks,
          tokenContract: WRAP,
          targetAccount: this.floatId,
          preBalance: preWnearBal,
          expectedMin: pending.minOutYocto,
        });
        if (delta < pending.minOutYocto) {
          throw new Error(`NEAR DCL sell proceeds mismatch: delta ${delta} < minOut ${pending.minOutYocto}`);
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        let refundTxHash: string | null = null;
        if (delta === 0n) {
          refundTxHash = await tryRefundTokensToW();
        }
        const suffix = refundTxHash
          ? ` (relayTx=${relayTxHash}; auto-refunded ${pending.soldAmount} to ${pending.walletW} via refundTx=${refundTxHash})`
          : ` (relayTx=${relayTxHash}${swapTxHash ? `; swapTx=${swapTxHash}` : ""}; auto-refund unavailable)`;
        throw new Error(`${reason}${suffix}`);
      }
      const proceedsUsd = (Number(delta) / 1e24) * pending.nearUsdPrice;

      return {
        txHash: swapTxHash,
        additionalTxHashes: [relayTxHash],
        walletAddressW: pending.walletW,
        tokenAddress: pending.tokenAddress,
        soldAmount: pending.soldAmount,
        proceedsNative: delta.toString(),
        proceedsUsd: Number(proceedsUsd.toFixed(4)),
        explorerUrl: `${EXPLORER_TX_URL.near}${swapTxHash}`,
        chainMs: Math.round(performance.now() - t0),
        rpcChecks: swapChecks,
      };
    }

    const [wBeforeRaw, sellTxParams] = await Promise.all([
      this.view<string>(WRAP, "ft_balance_of", { account_id: this.floatId }, "optimistic").catch(() => "0"),
      this.resolveTxParams(),
    ]);
    const wBefore = BigInt(wBeforeRaw);

    const { txHash, checks: chks, receiptsOutcome } = await this.dispatchAndAwaitOptimistic(
      pending.walletW,
      [A.signedDelegate({ delegateAction: da, signature: sigObj }) as unknown as ReturnType<typeof A.functionCall>],
      sellTxParams,
    );
    onBroadcast?.(txHash);

    const delKey = `${pending.walletW}:${pending.walletPubKey}`;
    const prevDelNonce = this.lastDelegateNonces.get(delKey) ?? 0n;
    if (pending.nonce > prevDelNonce) {
      this.lastDelegateNonces.set(delKey, pending.nonce);
    }

    const delta = await this.resolvePostTxBalanceDelta({
      receiptsOutcome,
      checks: chks,
      tokenContract: WRAP,
      targetAccount: this.floatId,
      preBalance: wBefore,
      expectedMin: pending.minOutYocto,
    });
    if (delta < pending.minOutYocto) {
      throw new Error(`NEAR sell proceeds mismatch: delta ${delta} < minOut ${pending.minOutYocto}`);
    }
    const proceedsUsd = (Number(delta) / 1e24) * pending.nearUsdPrice;

    return {
      txHash,
      walletAddressW: pending.walletW,
      tokenAddress: pending.tokenAddress,
      soldAmount: pending.soldAmount,
      proceedsNative: delta.toString(),
      proceedsUsd: Number(proceedsUsd.toFixed(4)),
      explorerUrl: `${EXPLORER_TX_URL.near}${txHash}`,
      chainMs: Math.round(performance.now() - t0),
      rpcChecks: chks,
    };
    });
  }
}
