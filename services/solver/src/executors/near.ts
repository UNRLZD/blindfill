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
const TGAS = 10n ** 12n;
const ONE_NEAR = 10n ** 24n;
const IMPLICIT_INIT = 2_000_000_000_000_000_000_000n; // 0.002 NEAR
const DEFAULT_TOKEN_STORAGE = 1_250_000_000_000_000_000_000n; // 0.00125 NEAR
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

  private async view<T>(accountId: string, methodName: string, args: unknown): Promise<T> {
    const r = await this.rpc<{ result: number[] }>("query", {
      request_type: "call_function",
      finality: "final",
      account_id: accountId,
      method_name: methodName,
      args_base64: Buffer.from(JSON.stringify(args)).toString("base64"),
    });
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
      wnear = BigInt(await this.view<string>(WRAP, "ft_balance_of", { account_id: this.floatId }));
    } catch {}
    return BigInt(acct.amount) + wnear;
  }

  /**
   * Unwraps any positive `wrap.near` balance held by the Solver float account into native NEAR.
   * Used after a 1Click rebalance to NEAR so 100% of delivered wNEAR becomes liquid native float.
   */
  async unwrapAllWnear(): Promise<{ unwrappedYocto: bigint; txHash?: string }> {
    const wnearBal = BigInt(await this.view<string>(WRAP, "ft_balance_of", { account_id: this.floatId }).catch(() => "0"));
    if (wnearBal <= 0n) {
      return { unwrappedYocto: 0n };
    }
    const { txHash } = await this.dispatchAndAwaitFinal(WRAP, [
      A.functionCall("near_withdraw", { amount: wnearBal.toString() }, 20n * TGAS, 1n),
    ]);
    return { unwrappedYocto: wnearBal, txHash };
  }

  private async getNearUsdPrice(): Promise<number> {
    return getLiveNativeUsdPrice("NEAR");
  }

  private async quoteRheaRoute(tokenIn: string, tokenOut: string, amountIn: bigint, slippageBps: number, trader: string) {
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

  async quoteBuy(tokenAddress: string, usdAmount: number, slippageBps: number, tokenUsdPrice: number): Promise<BuyQuoteResult> {
    const nearUsd = await this.getNearUsdPrice();
    const amountInYocto = BigInt(Math.round((usdAmount / nearUsd) * 1e6)) * 10n ** 18n;
    const rt = await this.quoteRheaRoute(WRAP, tokenAddress, amountInYocto, slippageBps, this.floatId);
    let storageMin = DEFAULT_TOKEN_STORAGE;
    try {
      const bounds = await this.view<{ min?: string }>(tokenAddress, "storage_balance_bounds", {});
      if (bounds?.min) storageMin = BigInt(bounds.min);
    } catch {}
    if (storageMin > 10n * DEFAULT_TOKEN_STORAGE) {
      throw new Error(`Refusing malicious NEAR token with extreme storage_balance_bounds.min (${storageMin})`);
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

    // Execute NEAR setup transactions strictly sequentially (never pipeline multiple
    // nonces with wait_until: NONE — NEAR only enforces tx.nonce > ak.nonce, so an
    // out-of-order higher nonce permanently drops the lower nonce such as storage_deposit).
    const additionalTxHashes: string[] = [];

    // 1. Ensure float has wrap.near storage & wNEAR liquidity
    const wrapBal = BigInt(await this.view<string>(WRAP, "ft_balance_of", { account_id: this.floatId }).catch(() => "0"));
    if (wrapBal < amountIn) {
      const wrapStorage = await this.view<unknown>(WRAP, "storage_balance_of", { account_id: this.floatId }).catch(() => null);
      const wrapActs = [];
      if (!wrapStorage) {
        wrapActs.push(A.functionCall("storage_deposit", { registration_only: true }, 10n * TGAS, DEFAULT_TOKEN_STORAGE));
      }
      wrapActs.push(A.functionCall("near_deposit", {}, 10n * TGAS, amountIn - wrapBal + 10_000_000_000_000_000_000_000n));
      await this.dispatchAndAwaitFinal(WRAP, wrapActs);
    }

    // 2. Ensure implicit W exists on-chain before swap (required for later NEP-366 sell)
    let wExists = true;
    try {
      await this.rpc("query", { request_type: "view_account", finality: "final", account_id: recipientW });
    } catch (e) {
      if ((e as { isUnknown?: boolean }).isUnknown) wExists = false;
      else throw e;
    }
    if (!wExists) {
      additionalTxHashes.push((await this.dispatchAndAwaitFinal(recipientW, [A.transfer(IMPLICIT_INIT)])).txHash);
    }

    // 3. Ensure W has NEP-145 token storage registered & finalized BEFORE swapping so Ref
    // Finance can never race storage_deposit and divert bought tokens into lostfound.
    let tokStorage = await this.view<unknown>(quote.tokenOut, "storage_balance_of", { account_id: recipientW }).catch(() => null);
    if (!tokStorage) {
      additionalTxHashes.push(
        (await this.dispatchAndAwaitFinal(quote.tokenOut, [
          A.functionCall("storage_deposit", { account_id: recipientW, registration_only: true }, 15n * TGAS, storageMin),
        ])).txHash,
      );
      tokStorage = await this.view<unknown>(quote.tokenOut, "storage_balance_of", { account_id: recipientW }).catch(() => null);
      if (!tokStorage) {
        throw new Error(`NEAR token storage_deposit finalized but storage_balance_of(${recipientW}) is still null`);
      }
    }

    // 4. Execute swap into registered W and verify on 2 independent RPCs
    const preTokBal = BigInt(await this.view<string>(quote.tokenOut, "ft_balance_of", { account_id: recipientW }));
    const b = await this.rpc<{ header: { hash: string } }>("block", { finality: "final" });
    const blkHash = baseDecode(b.header.hash);
    const swapNonce = await this.nextFloatNonce();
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

    let swapChecks;
    let bal;
    try {
      await this.rpc("send_tx", { signed_tx_base64: Buffer.from(signedTransaction.encode()).toString("base64"), wait_until: "NONE" }, this.rpcs[0]);
      swapChecks = await this.verifyFinality(swapTxHash, this.floatId);
      if (!swapChecks.every((c) => c.ok)) throw new Error("NEAR buy tx failed on-chain finality verification");
      bal = await this.view<string>(quote.tokenOut, "ft_balance_of", { account_id: recipientW });
    } catch (e) {
      throw new BroadcastError((e as Error).message, swapTxHash);
    }
    const deliveredDelta = BigInt(bal) > preTokBal ? BigInt(bal) - preTokBal : 0n;
    if (deliveredDelta < BigInt(quote.minAmountOut)) {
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
      finality: "final",
      account_id: this.floatId,
      public_key: this.kp.getPublicKey().toString(),
    });
    const chainNonce = BigInt(ak.nonce);
    const next = (chainNonce > this.lastFloatNonce ? chainNonce : this.lastFloatNonce) + 1n;
    this.lastFloatNonce = next;
    return next;
  }

  private async dispatchAndAwaitFinal(receiver: string, acts: Parameters<typeof createTransaction>[4]): Promise<{ txHash: string; checks: { rpc: string; ok: boolean }[] }> {
    const b = await this.rpc<{ header: { hash: string } }>("block", { finality: "final" });
    const nonce = await this.nextFloatNonce();
    const tx = createTransaction(this.floatId, this.kp.getPublicKey(), receiver, nonce, acts, baseDecode(b.header.hash));
    const { signedTransaction, txHash } = await this.signer.signTransaction(tx);
    const hash = baseEncode(txHash);
    await this.rpc("send_tx", { signed_tx_base64: Buffer.from(signedTransaction.encode()).toString("base64"), wait_until: "NONE" }, this.rpcs[0]);
    const checks = await this.verifyFinality(hash, this.floatId);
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
    const rt = await this.quoteRheaRoute(req.tokenAddress, WRAP, sellAmt, req.slippageBps, req.walletAddressW);
    const b = await this.rpc<{ header: { height: number } }>("block", { finality: "final" });
    const ak = await this.rpc<{ nonce: string }>("query", {
      request_type: "view_access_key",
      finality: "final",
      account_id: req.walletAddressW,
      public_key: req.walletPublicKeyW,
    });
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
    const wBefore = BigInt(await this.view<string>(WRAP, "ft_balance_of", { account_id: this.floatId }).catch(() => "0"));

    const { txHash, checks: chks } = await this.dispatchAndAwaitFinal(pending.walletW, [
      A.signedDelegate({ delegateAction: da, signature: sigObj }) as unknown as ReturnType<typeof A.functionCall>,
    ]);

    const delKey = `${pending.walletW}:${pending.walletPubKey}`;
    const prevDelNonce = this.lastDelegateNonces.get(delKey) ?? 0n;
    if (pending.nonce > prevDelNonce) {
      this.lastDelegateNonces.set(delKey, pending.nonce);
    }

    const wAfter = BigInt(await this.view<string>(WRAP, "ft_balance_of", { account_id: this.floatId }));
    const delta = wAfter > wBefore ? wAfter - wBefore : 0n;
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
