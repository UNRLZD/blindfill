import {
  computeNearDelegateActionHash,
  signNearDelegateAction,
  type SellPrepareResponse,
  type SellSubmitRequest,
} from "@unrlzd/blindfill";
import { ed25519 } from "@noble/curves/ed25519.js";
import { KeyPair, KeyPairSigner, PublicKey, Signature, actions as A, baseDecode, baseEncode, buildDelegateAction, createTransaction } from "near-api-js";
import { EXPLORER_TX_URL } from "../config.js";
import { BroadcastError, type BuyQuoteResult, type ChainExecutor, type ExecutedBuyResult, type ExecutedSellResult } from "./interface.js";
import { getLiveNativeUsdPrice } from "./price-cache.js";

const WRAP = "wrap.near";
const REF = "v2.ref-finance.near";
const RHEA_SMARTROUTER_URL = "https://smartrouter.rhea.finance/findPath";
const TGAS = 10n ** 12n;
const ONE_NEAR = 10n ** 24n;
const IMPLICIT_INIT = 2_000_000_000_000_000_000_000n; // 0.002 NEAR
const DEFAULT_TOKEN_STORAGE = 1_250_000_000_000_000_000_000n; // 0.00125 NEAR
/** Hard safety cap on NEP-145 token storage_deposit (0.025 NEAR) so permissionless malicious contracts can never drain Solver float. */
const MAX_NEAR_TOKEN_STORAGE = 25_000_000_000_000_000_000_000n;
// Calibrated from Phase 0 live mainnet measurement (0.0144 NEAR total overhead incl. 0.0071 NEAR account_creation_charge)
const NEAR_OVERHEAD_YOCTO = 15_000_000_000_000_000_000_000n;

interface NearBuyContext {
  readonly actions: readonly Record<string, unknown>[];
  readonly tokenStorageMin: string;
  readonly amountInYocto: string;
  readonly nearUsdPrice: number;
}

interface PendingNearSell {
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

interface NearSendTxOutcome {
  readonly final_execution_status?: string;
  readonly status?: {
    readonly SuccessValue?: string;
    readonly SuccessReceiptId?: string;
    readonly Failure?: unknown;
  };
  readonly receipts_outcome?: ReadonlyArray<{
    readonly outcome?: {
      readonly status?: { readonly Failure?: unknown };
    };
  }>;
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

interface RheaQuotedRoute {
  readonly expectedOut: bigint;
  readonly minOut: bigint;
  readonly actions: readonly Record<string, unknown>[];
}

const NEAR_EXECUTED_STATUSES = new Set(["EXECUTED_OPTIMISTIC", "EXECUTED", "FINAL"]);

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
  private readonly lastDelegateNonces = new Map<string, bigint>();
  private lastFloatNonce = 0n;

  constructor(opts: { readonly accountId: string; readonly privateKey: string; readonly rpcs: readonly [string, string] }) {
    this.floatId = opts.accountId;
    this.kp = KeyPair.fromString(opts.privateKey as `ed25519:${string}`);
    this.signer = new KeyPairSigner(this.kp);
    this.rpcs = opts.rpcs;
  }

  getSolverAddress(): string {
    return this.floatId;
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
        const j = (await r.json()) as { result?: T; error?: { name?: string; cause?: { name?: string }; message?: string } };
        if (j.error) {
          const eName = j.error.cause?.name ?? j.error.name ?? "";
          if (eName === "UNKNOWN_ACCOUNT") throw Object.assign(new Error("UNKNOWN_ACCOUNT"), { isUnknown: true });
          throw new Error(`${method} (${candidate}): ${JSON.stringify(j.error)}`);
        }
        return j.result as T;
      } catch (e) {
        if ((e as { isUnknown?: boolean }).isUnknown) throw e;
        err = e;
      }
    }
    throw err;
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
    const wnearBal = BigInt(await this.view<string>(WRAP, "ft_balance_of", { account_id: this.floatId }, "optimistic").catch(() => "0"));
    if (wnearBal <= 0n) {
      return { unwrappedYocto: 0n };
    }
    const { txHash } = await this.dispatchAndAwaitOptimistic(WRAP, [
      A.functionCall("near_withdraw", { amount: wnearBal.toString() }, 20n * TGAS, 1n),
    ]);
    return { unwrappedYocto: wnearBal, txHash };
  }

  private async getNearUsdPrice(): Promise<number> {
    return getLiveNativeUsdPrice("NEAR");
  }

  private async quoteRheaSmartRouter(
    tokenIn: string,
    tokenOut: string,
    amountIn: bigint,
    slippageBps: number,
  ): Promise<RheaQuotedRoute | null> {
    const q = new URLSearchParams({
      amountIn: amountIn.toString(),
      tokenIn,
      tokenOut,
      pathDeep: "3",
      slippage: (slippageBps / 10_000).toString(),
    });
    const r = await fetch(`${RHEA_SMARTROUTER_URL}?${q}`, { signal: AbortSignal.timeout(5_000) });
    if (!r.ok) return null;
    const j = (await r.json()) as RheaSmartRouterResponse | null;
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
    const parsePositiveBigInt = (raw: string | undefined): bigint | null => {
      if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
      const v = BigInt(raw);
      return v > 0n ? v : null;
    };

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

    return { expectedOut, minOut, actions };
  }

  private async quoteIntearRheaRoute(
    tokenIn: string,
    tokenOut: string,
    amountIn: bigint,
    slippageBps: number,
    trader: string,
  ): Promise<RheaQuotedRoute> {
    const q = new URLSearchParams({
      token_in: tokenIn,
      token_out: tokenOut,
      amount_in: amountIn.toString(),
      max_wait_ms: "800",
      trader_account_id: trader,
      dexes: "Rhea",
      slippage_type: "Fixed",
      slippage: (slippageBps / 10_000).toString(),
    });
    const r = await fetch(`https://router.intear.tech/route?${q}`, { signal: AbortSignal.timeout(6_000) });
    if (!r.ok) throw new Error(`Intear router HTTP ${r.status}`);
    const routes = (await r.json()) as Array<{
      dex_id: string;
      estimated_amount: { amount_out: string };
      worst_case_amount: { amount_out: string };
      execution_instructions: Array<{
        NearTransaction?: {
          receiver_id: string;
          actions: Array<{ FunctionCall?: { method_name: string; args: string } }>;
        };
      }>;
    }>;

    for (const rt of routes) {
      if (rt.dex_id !== "Rhea") continue;
      for (const ins of rt.execution_instructions) {
        const tx = ins.NearTransaction;
        if (!tx || tx.receiver_id !== tokenIn) continue;
        const fc = tx.actions.find((a) => a.FunctionCall?.method_name === "ft_transfer_call")?.FunctionCall;
        if (!fc) continue;
        const parsedArgs = JSON.parse(Buffer.from(fc.args, "base64").toString()) as { receiver_id: string; msg: string };
        if (parsedArgs.receiver_id !== REF) continue;
        const msg = JSON.parse(parsedArgs.msg) as { actions: Record<string, unknown>[] };
        return {
          expectedOut: BigInt(rt.estimated_amount.amount_out),
          minOut: BigInt(rt.worst_case_amount.amount_out),
          actions: msg.actions,
        };
      }
    }
    throw new Error(`No Rhea route found for ${tokenIn} -> ${tokenOut}`);
  }

  private async quoteRheaRoute(
    tokenIn: string,
    tokenOut: string,
    amountIn: bigint,
    slippageBps: number,
    trader: string,
  ): Promise<RheaQuotedRoute> {
    try {
      const direct = await this.quoteRheaSmartRouter(tokenIn, tokenOut, amountIn, slippageBps);
      if (direct) return direct;
    } catch {
      // Fall back cleanly to Intear router when Rhea SmartRouter is unreachable or returns an error
    }
    return this.quoteIntearRheaRoute(tokenIn, tokenOut, amountIn, slippageBps, trader);
  }

  async quoteBuy(tokenAddress: string, usdAmount: number, slippageBps: number, tokenUsdPrice: number): Promise<BuyQuoteResult> {
    const nearUsd = await this.getNearUsdPrice();
    const amountInYocto = BigInt(Math.round((usdAmount / nearUsd) * 1e6)) * 10n ** 18n;
    const rt = await this.quoteRheaRoute(WRAP, tokenAddress, amountInYocto, slippageBps, this.floatId);
    let storageMin = DEFAULT_TOKEN_STORAGE;
    try {
      const bounds = await this.view<{ min?: string }>(tokenAddress, "storage_balance_bounds", {});
      if (bounds?.min) storageMin = BigInt(bounds.min);
    } catch {}
    if (storageMin > MAX_NEAR_TOKEN_STORAGE) {
      throw new Error(`Refusing malicious NEAR token with extreme storage_balance_bounds.min (${storageMin} > cap ${MAX_NEAR_TOKEN_STORAGE})`);
    }

    const overheadUsd = Number(NEAR_OVERHEAD_YOCTO) / 1e24 * nearUsd;
    const outUsd = tokenUsdPrice > 0 ? usdAmount * 0.995 : usdAmount * 0.99;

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
      rawContext: {
        actions: rt.actions,
        tokenStorageMin: storageMin.toString(),
        amountInYocto: amountInYocto.toString(),
        nearUsdPrice: nearUsd,
      } satisfies NearBuyContext,
    };
  }

  /**
   * Fast 1-RPC authoritative finality check on primary RPC (`this.rpcs[0]`, `wait_until: "FINAL"`),
   * failing over IMMEDIATELY to backup RPC (`this.rpcs[1]`) on transport/HTTP/timeout errors,
   * while continuing to poll on transient `UNKNOWN_TRANSACTION` (~15s+ combined window).
   */
  private async verifyFinality(txHash: string, senderAccountId: string) {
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
              params: { tx_hash: txHash, sender_account_id: senderAccountId, wait_until: "FINAL" },
            }),
            signal: AbortSignal.timeout(12_000),
          });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const j = (await r.json()) as {
            result?: { status?: { Failure?: unknown }; receipts_outcome?: Array<{ outcome?: { status?: { Failure?: unknown } } }> };
            error?: { cause?: { name?: string }; name?: string };
          };
          if (j.result) {
            const fail =
              Boolean(j.result.status?.Failure) ||
              (j.result.receipts_outcome ?? []).some((ro) => Boolean(ro.outcome?.status?.Failure));
            return { found: true as const, ok: !fail };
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
      return { found: false as const, ok: false };
    };

    const hasBackup = Boolean(this.rpcs[1] && this.rpcs[1] !== this.rpcs[0]);
    const primary = await pollUrl(this.rpcs[0], 10, 600, hasBackup);
    if (primary.found) {
      return [{ rpc: this.rpcs[0], ok: primary.ok }];
    }

    if (hasBackup) {
      const backupUrl = this.rpcs[1]!;
      const backup = await pollUrl(backupUrl, 15, 600, false);
      return [{ rpc: backupUrl, ok: backup.ok }];
    }

    return [{ rpc: this.rpcs[0], ok: false }];
  }

  async executeBuy(quote: BuyQuoteResult, recipientW: string): Promise<ExecutedBuyResult> {
    const t0 = performance.now();
    const ctx = quote.rawContext as NearBuyContext;
    const amountIn = BigInt(ctx.amountInYocto);
    const storageMin = BigInt(ctx.tokenStorageMin);
    if (storageMin < 0n || storageMin > MAX_NEAR_TOKEN_STORAGE) {
      throw new Error(`Refusing NEAR token storage_deposit (${storageMin}) exceeding safety cap (${MAX_NEAR_TOKEN_STORAGE})`);
    }

    // Execute NEAR setup transactions strictly sequentially (never pipeline multiple
    // nonces — NEAR only enforces tx.nonce > ak.nonce, so an out-of-order higher nonce
    // permanently drops the lower nonce such as storage_deposit).
    // Pre-buy read checks are independent and run in parallel via Promise.all.
    const additionalTxHashes: string[] = [];

    const [wrapBal, wExists, initialTokStorage] = await Promise.all([
      this.view<string>(WRAP, "ft_balance_of", { account_id: this.floatId }, "optimistic")
        .then((v) => BigInt(v))
        .catch(() => 0n),
      this.rpc("query", { request_type: "view_account", finality: "optimistic", account_id: recipientW })
        .then(() => true)
        .catch((e) => {
          if ((e as { isUnknown?: boolean }).isUnknown) return false;
          throw e;
        }),
      this.view<unknown>(quote.tokenOut, "storage_balance_of", { account_id: recipientW }, "optimistic").catch(() => null),
    ]);

    // 1. Ensure float has wrap.near storage & pre-wrapped wNEAR buffer so 75%+ of buys skip near_deposit
    if (wrapBal < amountIn) {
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
      await this.dispatchAndAwaitOptimistic(WRAP, wrapActs);
    }

    // 2. Ensure implicit W exists on-chain before swap (required for later NEP-366 sell)
    if (!wExists) {
      additionalTxHashes.push((await this.dispatchAndAwaitOptimistic(recipientW, [A.transfer(IMPLICIT_INIT)])).txHash);
    }

    // 3. Ensure W has NEP-145 token storage registered BEFORE swapping so Ref
    // Finance can never race storage_deposit and divert bought tokens into lostfound.
    let tokStorage = initialTokStorage;
    if (!tokStorage) {
      const storageRes = await this.dispatchAndAwaitOptimistic(quote.tokenOut, [
        A.functionCall("storage_deposit", { account_id: recipientW, registration_only: true }, 15n * TGAS, storageMin),
      ]);
      additionalTxHashes.push(storageRes.txHash);
      const storageConfirmUrl = storageRes.checks.find((c) => c.ok)?.rpc ?? this.rpcs[0];
      const altStorageUrl = this.rpcs.find((u) => u !== storageConfirmUrl);
      for (let i = 0; i < 4; i++) {
        const targetUrl = i === 2 && altStorageUrl ? altStorageUrl : storageConfirmUrl;
        const fin: "optimistic" | "final" = i >= 3 ? "final" : "optimistic";
        tokStorage = await this.view<unknown>(quote.tokenOut, "storage_balance_of", { account_id: recipientW }, fin, targetUrl).catch(() => null);
        if (tokStorage) break;
        if (i + 1 < 4) await new Promise((r) => setTimeout(r, 250));
      }
      if (!tokStorage) {
        throw new Error(`NEAR token storage_deposit finalized but storage_balance_of(${recipientW}) is still null`);
      }
    }

    // 4. Execute swap into registered W using fast EXECUTED_OPTIMISTIC confirmation
    const [preTokBalRaw, b, swapNonce] = await Promise.all([
      this.view<string>(quote.tokenOut, "ft_balance_of", { account_id: recipientW }, "optimistic"),
      this.rpc<{ header: { hash: string } }>("block", { finality: "final" }),
      this.nextFloatNonce(),
    ]);
    const preTokBal = BigInt(preTokBalRaw);
    const blkHash = baseDecode(b.header.hash);
    const swapMsg = { actions: ctx.actions, swap_out_recipient: recipientW, skip_unwrap_near: true, skip_degen_price_sync: true };
    const swapTx = createTransaction(
      this.floatId,
      this.kp.getPublicKey(),
      WRAP,
      swapNonce,
      [A.functionCall("ft_transfer_call", { receiver_id: REF, amount: amountIn.toString(), msg: JSON.stringify(swapMsg) }, 100n * TGAS, 1n)],
      blkHash,
    );
    const { signedTransaction, txHash } = await this.signer.signTransaction(swapTx);
    const swapTxHash = baseEncode(txHash);
    const minOut = BigInt(quote.minAmountOut);

    let swapChecks;
    let deliveredDelta = 0n;
    try {
      swapChecks = await this.sendTxOptimistic(Buffer.from(signedTransaction.encode()).toString("base64"), swapTxHash);
      if (!swapChecks.every((c) => c.ok)) throw new Error("NEAR buy tx failed on-chain finality verification");
      const swapConfirmUrl = swapChecks.find((c) => c.ok)?.rpc ?? this.rpcs[0];
      const altSwapUrl = this.rpcs.find((u) => u !== swapConfirmUrl);
      for (let i = 0; i < 4; i++) {
        const targetUrl = i === 2 && altSwapUrl ? altSwapUrl : swapConfirmUrl;
        const fin: "optimistic" | "final" = i >= 3 ? "final" : "optimistic";
        const bal = await this.view<string>(quote.tokenOut, "ft_balance_of", { account_id: recipientW }, fin, targetUrl);
        deliveredDelta = BigInt(bal) > preTokBal ? BigInt(bal) - preTokBal : 0n;
        if (deliveredDelta >= minOut) break;
        if (i + 1 < 4) await new Promise((r) => setTimeout(r, 250));
      }
    } catch (e) {
      throw new BroadcastError((e as Error).message, swapTxHash);
    }
    if (deliveredDelta < minOut) {
      throw new BroadcastError(`NEAR delivered delta ${deliveredDelta} < minAmountOut ${quote.minAmountOut}`, swapTxHash);
    }

    return {
      txHash: swapTxHash,
      additionalTxHashes,
      deliveredAmount: deliveredDelta.toString(),
      explorerUrl: `${EXPLORER_TX_URL.near}${swapTxHash}`,
      chainMs: Math.round(performance.now() - t0),
      rpcChecks: swapChecks,
    };
  }

  private async nextFloatNonce(): Promise<bigint> {
    const ak = await this.rpc<{ nonce: string }>("query", {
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

  private async sendTxOptimistic(signedTxBase64: string, txHash: string): Promise<{ rpc: string; ok: boolean }[]> {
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
            params: { signed_tx_base64: signedTxBase64, wait_until: "EXECUTED_OPTIMISTIC" },
          }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!r.ok) {
          if (r.status >= 500) hadAmbiguousSend = true;
          throw new Error(`send_tx (${candidate}): HTTP ${r.status}`);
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
          const rpcErr = new Error(`send_tx (${candidate}): ${errStr}`);
          // Clean immediate validation rejection on attempt 0 (no prior 5xx/transport ambiguity): never mask with verifyFinality
          if (idx === 0 && !hadAmbiguousSend && /INVALID_TRANSACTION|InvalidTxError/i.test(errStr)) {
            throw Object.assign(rpcErr, { isCleanValidationReject: true });
          }
          throw rpcErr;
        }
        broadcastAccepted = true;
        const parsed = parseNearExecutionOutcome(j.result);
        if (parsed.executed) {
          return [{ rpc: candidate, ok: parsed.ok }];
        }
        // RPC returned NONE / INCLUDED / non-execution ack -> fall back cleanly to verifyFinality
        return this.verifyFinality(txHash, this.floatId);
      } catch (e) {
        if ((e as { isCleanValidationReject?: boolean }).isCleanValidationReject) {
          throw e;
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
      return this.verifyFinality(txHash, this.floatId);
    }
    if (hadAmbiguousSend) {
      // Primary may have broadcast before 5xx/transport error causing backup to reject (e.g. InvalidNonce/Expired).
      // Check authoritative finality before surfacing lastErr.
      const checks = await this.verifyFinality(txHash, this.floatId);
      if (checks.every((c) => c.ok)) {
        return checks;
      }
    }
    throw lastErr;
  }

  private async dispatchAndAwaitOptimistic(
    receiver: string,
    acts: Parameters<typeof createTransaction>[4],
  ): Promise<{ txHash: string; checks: { rpc: string; ok: boolean }[] }> {
    const [b, nonce] = await Promise.all([
      this.rpc<{ header: { hash: string } }>("block", { finality: "final" }),
      this.nextFloatNonce(),
    ]);
    const tx = createTransaction(this.floatId, this.kp.getPublicKey(), receiver, nonce, acts, baseDecode(b.header.hash));
    const { signedTransaction, txHash } = await this.signer.signTransaction(tx);
    const hash = baseEncode(txHash);
    const checks = await this.sendTxOptimistic(Buffer.from(signedTransaction.encode()).toString("base64"), hash);
    if (!checks.every((c) => c.ok)) throw new Error(`NEAR tx ${hash} failed on-chain finality check`);
    return { txHash: hash, checks };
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
    const onChainBal = BigInt(
      await this.view<string>(req.tokenAddress, "ft_balance_of", { account_id: req.walletAddressW }).catch(() => "0"),
    );
    if (sellAmt > onChainBal) {
      throw new Error(`Insufficient NEAR on-chain token balance: requested ${sellAmt} > held ${onChainBal}`);
    }

    const nearUsd = await this.getNearUsdPrice();
    const [rt, b, ak] = await Promise.all([
      this.quoteRheaRoute(req.tokenAddress, WRAP, sellAmt, req.slippageBps, req.walletAddressW),
      this.rpc<{ header: { height: number } }>("block", { finality: "final" }),
      this.rpc<{ nonce: string }>("query", {
        request_type: "view_access_key",
        finality: "optimistic",
        account_id: req.walletAddressW,
        public_key: req.walletPublicKeyW,
      }),
    ]);
    const delKey = `${req.walletAddressW}:${req.walletPublicKeyW}`;
    const chainNonce = BigInt(ak.nonce);
    const prevNonce = this.lastDelegateNonces.get(delKey) ?? 0n;
    const nonce = (chainNonce > prevNonce ? chainNonce : prevNonce) + 1n;
    const maxBlockHeight = BigInt(b.header.height) + 600n;
    const innerMsg = JSON.stringify({
      actions: rt.actions,
      swap_out_recipient: this.floatId,
      skip_unwrap_near: true,
      skip_degen_price_sync: true,
    });
    const argsJson = JSON.stringify({ receiver_id: REF, amount: req.amountIn, msg: innerMsg });
    const gas = 100n * TGAS;
    const deposit = 1n;

    const expiresAtMs = Date.now() + 25_000;
    this.pendingSells.set(req.quoteId, {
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
        actions: [{ methodName: "ft_transfer_call", argsJson, gas: gas.toString(), deposit: deposit.toString() }],
      },
    };
  }

  async submitSell(req: SellSubmitRequest): Promise<ExecutedSellResult> {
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
        actions: [{ methodName: "ft_transfer_call", argsJson: pending.innerMsg, gas: pending.innerGas, deposit: pending.innerDeposit }],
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

    const innerAct = A.functionCall("ft_transfer_call", JSON.parse(pending.innerMsg) as Record<string, unknown>, pending.innerGas, pending.innerDeposit);
    const da = buildDelegateAction({
      actions: [innerAct],
      maxBlockHeight: pending.maxBlockHeight,
      nonce: pending.nonce,
      publicKey: PublicKey.fromString(pending.walletPubKey),
      receiverId: pending.receiverId,
      senderId: pending.walletW,
    });
    const sigObj = new Signature({ keyType: 0, data: userSigBytes });
    const wBefore = BigInt(await this.view<string>(WRAP, "ft_balance_of", { account_id: this.floatId }, "optimistic").catch(() => "0"));

    const { txHash, checks: chks } = await this.dispatchAndAwaitOptimistic(pending.walletW, [
      A.signedDelegate({ delegateAction: da, signature: sigObj }) as unknown as ReturnType<typeof A.functionCall>,
    ]);

    const delKey = `${pending.walletW}:${pending.walletPubKey}`;
    const prevDelNonce = this.lastDelegateNonces.get(delKey) ?? 0n;
    if (pending.nonce > prevDelNonce) {
      this.lastDelegateNonces.set(delKey, pending.nonce);
    }

    const sellConfirmUrl = chks.find((c) => c.ok)?.rpc ?? this.rpcs[0];
    const altSellUrl = this.rpcs.find((u) => u !== sellConfirmUrl);
    let delta = 0n;
    for (let i = 0; i < 4; i++) {
      const targetUrl = i === 2 && altSellUrl ? altSellUrl : sellConfirmUrl;
      const fin: "optimistic" | "final" = i >= 3 ? "final" : "optimistic";
      const wAfter = BigInt(await this.view<string>(WRAP, "ft_balance_of", { account_id: this.floatId }, fin, targetUrl));
      delta = wAfter > wBefore ? wAfter - wBefore : 0n;
      if (delta >= pending.minOutYocto) break;
      if (i + 1 < 4) await new Promise((r) => setTimeout(r, 250));
    }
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
  }
}
