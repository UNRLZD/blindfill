import {
  type ChainId,
  type SellPrepareResponse,
  type SellSubmitRequest,
} from "@unrlzd/blindfill";
import { encodeFunctionData, keccak256, parseAbi, parseEther, parseTransaction, recoverTransactionAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { EXPLORER_TX_URL } from "../config.js";
import { AsyncKeyedMutex } from "../fs-atomic.js";
import { BroadcastError, type BuyQuoteResult, type ChainExecutor, type ExecutedBuyResult, type ExecutedSellResult } from "./interface.js";
import { redactRpcUrl } from "./near.js";
import { getLiveNativeUsdPrice } from "./price-cache.js";

const MC3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const NATIVE = "0x0000000000000000000000000000000000000000";
const RELAY_QUOTE_URL = "https://api.relay.link/quote/v3";
/** Tight per-topup cap (0.00025 ETH) so partial-sell gas top-ups can never be abused. */
const MAX_GAS_TOPUP_WEI = 250_000_000_000_000n;
const L2_GAS_BUFFER_WEI = 2_000_000_000_000n;
const MC_ABI = parseAbi([
  "struct Call3Value { address target; bool allowFailure; uint256 value; bytes callData; }",
  "function aggregate3Value(Call3Value[] calls) payable returns ((bool success, bytes returnData)[] returnData)",
]);
const ERC20_ABI = parseAbi(["function balanceOf(address owner) view returns (uint256)"]);

function isEvmSimulationRevert(err: { code?: number; message?: string }): boolean {
  const msg = err.message ?? "";
  if (/insufficient funds for (?:gas|transfer)/i.test(msg)) return false;
  return err.code === 3 || /(?:execution reverted|CALL_EXCEPTION)/i.test(msg);
}

interface RelayStepTxData {
  readonly to: string;
  readonly value?: string | number;
  readonly data: string;
  readonly gas?: string | number;
  readonly from?: string;
  readonly chainId?: number;
  readonly maxFeePerGas?: string;
  readonly maxPriorityFeePerGas?: string;
}

interface RelayQuoteStep {
  readonly id?: string;
  readonly items?: ReadonlyArray<{ readonly data?: RelayStepTxData }>;
  readonly data?: RelayStepTxData;
}

function isValidRelayStepTx(tx: unknown): tx is RelayStepTxData {
  if (!tx || typeof tx !== "object") return false;
  const candidate = tx as { to?: unknown; data?: unknown };
  return (
    typeof candidate.to === "string" &&
    candidate.to.length > 0 &&
    typeof candidate.data === "string" &&
    candidate.data.length > 0
  );
}

function extractRelayStepTxs(step: RelayQuoteStep): RelayStepTxData[] {
  if (isValidRelayStepTx(step.data)) {
    return [step.data];
  }
  if (Array.isArray(step.items) && step.items.length > 0) {
    const out: RelayStepTxData[] = [];
    for (const item of step.items) {
      if (isValidRelayStepTx(item?.data)) {
        out.push(item.data);
      }
    }
    return out;
  }
  return [];
}

interface EvmBuyContext {
  readonly routerTo: string;
  readonly routerValue: string;
  readonly routerData: string;
  readonly gasDustWei: string;
  readonly ethUsdPrice: number;
}

interface ExpectedEvmStep {
  readonly to: string;
  readonly value: bigint;
  readonly data: string;
  readonly nonce: number;
  readonly chainId: number;
}

interface PendingEvmSell {
  readonly walletW: string;
  readonly tokenAddress: string;
  readonly soldAmount: string;
  readonly expectedSteps: readonly ExpectedEvmStep[];
  readonly expectedOutWei: bigint;
  readonly minOutWei: bigint;
  readonly targetGasWei: bigint;
  readonly baseFee: bigint;
  readonly prio: bigint;
  readonly ethUsdPrice: number;
  readonly expiresAtMs: number;
}

/**
 * Uniform parameterized EVM executor powering both Base (8453) and Robinhood Chain (4663).
 * Uses Multicall3.aggregate3Value for atomic 1-tx buy (`recipient=W` + calibrated single-sell ETH gas dust).
 */
export class EvmExecutor implements ChainExecutor {
  readonly chain: "base" | "robinhood";
  private readonly chainId: number;
  private readonly account;
  private readonly rpcs: readonly [string, string];
  private readonly dustWei: bigint;
  private readonly relayApiKey?: string;
  private readonly pendingSells = new Map<string, PendingEvmSell>();
  private readonly floatMutex = new AsyncKeyedMutex();

  constructor(opts: {
    readonly chain: "base" | "robinhood";
    readonly chainId: number;
    readonly privateKeyHex: string;
    readonly rpcs: readonly [string, string];
    readonly dustWei: bigint;
    readonly relayApiKey?: string;
  }) {
    this.chain = opts.chain;
    this.chainId = opts.chainId;
    const hex = opts.privateKeyHex.startsWith("0x") ? opts.privateKeyHex : `0x${opts.privateKeyHex}`;
    this.account = privateKeyToAccount(hex as `0x${string}`);
    this.rpcs = opts.rpcs;
    this.dustWei = opts.dustWei;
    this.relayApiKey = opts.relayApiKey?.trim() || undefined;
  }

  getSolverAddress(): string {
    return this.account.address;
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

  private async rpc<T>(method: string, params: unknown[], url = this.rpcs[0]): Promise<T> {
    let lastErr: unknown;
    for (const candidate of [url, ...this.rpcs.filter((u) => u !== url)]) {
      try {
        const r = await fetch(candidate, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!r.ok) throw new Error(`${method} (${redactRpcUrl(candidate)}): HTTP ${r.status}`);
        const j = (await r.json()) as { result?: T; error?: { message?: string } };
        if (j.error) throw new Error(`${method} (${redactRpcUrl(candidate)}): ${j.error.message ?? JSON.stringify(j.error)}`);
        return j.result as T;
      } catch (e) {
        lastErr = e;
      }
    }
    throw this.sanitizeRpcError(lastErr);
  }

  async getFloatBalance(): Promise<bigint> {
    return BigInt(await this.rpc<string>("eth_getBalance", [this.account.address, "latest"]));
  }

  private async getEthUsdPrice(): Promise<number> {
    return getLiveNativeUsdPrice("ETH");
  }

  private async relayQuote(user: string, recipient: string, originCurrency: string, destinationCurrency: string, amountWei: bigint, slippageBps: number) {
    const r = await fetch(RELAY_QUOTE_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.relayApiKey ? { "x-api-key": this.relayApiKey } : {}),
      },
      body: JSON.stringify({
        user,
        recipient,
        originChainId: this.chainId,
        destinationChainId: this.chainId,
        originCurrency,
        destinationCurrency,
        amount: amountWei.toString(),
        tradeType: "EXACT_INPUT",
        slippageTolerance: String(slippageBps),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const j = (await r.json()) as {
      steps?: readonly RelayQuoteStep[];
      details?: {
        currencyOut?: { amount: string; minimumAmount?: string; amountUsd?: string };
      };
      message?: string;
    };
    const hasExecutableTx = Boolean(j.steps?.some((s) => extractRelayStepTxs(s).length > 0));
    if (!r.ok || !j.steps?.length || !hasExecutableTx || !j.details?.currencyOut) {
      throw new Error(`Relay ${this.chain} quote failed (${r.status}): ${j.message ?? JSON.stringify(j).slice(0, 200)}`);
    }
    return j;
  }

  private async tokenBalance(token: string, owner: string): Promise<bigint> {
    const data = encodeFunctionData({ abi: ERC20_ABI, functionName: "balanceOf", args: [owner as `0x${string}`] });
    const hex = await this.rpc<string>("eth_call", [{ to: token, data }, "latest"]);
    return BigInt(hex || "0x0");
  }

  private async simulateBuyStep(step: RelayStepTxData, fallbackValueWei: bigint): Promise<void> {
    const valStr = step.value !== undefined && step.value !== null && String(step.value).length > 0 ? String(step.value) : undefined;
    const valueHex = `0x${BigInt(valStr ?? fallbackValueWei.toString()).toString(16)}`;
    const candidates = this.rpcs[1] && this.rpcs[1] !== this.rpcs[0] ? [this.rpcs[0], this.rpcs[1]] : [this.rpcs[0]];
    for (const url of candidates) {
      let j: { result?: string; error?: { code?: number; message?: string } } | null;
      try {
        const r = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "eth_estimateGas",
            params: [{ from: this.account.address, to: step.to, value: valueHex, data: step.data }],
          }),
          signal: AbortSignal.timeout(4_000),
        });
        if (!r.ok) continue;
        j = (await r.json()) as { result?: string; error?: { code?: number; message?: string } } | null;
      } catch {
        // Transient RPC timeout / HTTP gateway HTML / network failure: try backup or degrade gracefully
        continue;
      }
      if (!j || typeof j !== "object") continue;
      if (j.error) {
        if (isEvmSimulationRevert(j.error)) {
          throw new Error(
            `Token contract reverted swap simulation on ${this.chain} (unsupported fee-on-transfer tax or honeypot)`,
          );
        }
        // Non-revert RPC error (e.g. insufficient solver float balance or rate limit): do not false-reject quote
        continue;
      }
      if (typeof j.result === "string") return;
    }
  }

  async quoteBuy(tokenAddress: string, usdAmount: number, slippageBps: number, _tokenUsdPrice: number): Promise<BuyQuoteResult> {
    const ethUsd = await this.getEthUsdPrice();
    const ethDecimal = (usdAmount / ethUsd).toFixed(6);
    const amountWei = parseEther(ethDecimal);
    // Quote with recipient = placeholder (re-quoted at executeBuy with recipient = W)
    const q = await this.relayQuote(this.account.address, this.account.address, NATIVE, tokenAddress, amountWei, slippageBps);
    const buyTxs = q.steps!.flatMap(extractRelayStepTxs);
    if (buyTxs.length !== 1) {
      throw new Error(`Relay ${this.chain} buy quote returned ${buyTxs.length} tx steps (expected 1)`);
    }
    const step = buyTxs[0]!;
    await this.simulateBuyStep(step, amountWei);
    const stepValStr = step.value !== undefined && step.value !== null && String(step.value).length > 0 ? String(step.value) : undefined;
    const expectedOut = q.details!.currencyOut!.amount;
    const minOut = q.details!.currencyOut!.minimumAmount ?? ((BigInt(expectedOut) * BigInt(10_000 - slippageBps)) / 10_000n).toString();
    const parsedOutUsd = Number(q.details!.currencyOut!.amountUsd);
    const outUsd = Number.isFinite(parsedOutUsd) && parsedOutUsd > 0 ? parsedOutUsd : usdAmount * 0.99;

    return {
      chain: this.chain,
      tokenOut: tokenAddress,
      amountInNative: amountWei.toString(),
      amountInUsd: usdAmount,
      expectedOut,
      minAmountOut: minOut,
      expectedOutUsd: outUsd,
      slippageBps,
      refundableOverhead: {
        nativeAmount: this.dustWei.toString(),
        nativeSymbol: "ETH",
        usdEstimate: Number(((Number(this.dustWei) / 1e18) * ethUsd).toFixed(4)),
        description: `ETH gas dust (${(Number(this.dustWei) / 1e18).toFixed(6)} ETH) bundled atomically into buy tx for partial/full sells`,
      },
      solverChainAddress: this.account.address,
      rawContext: {
        routerTo: step.to,
        routerValue: stepValStr ?? amountWei.toString(),
        routerData: step.data,
        gasDustWei: this.dustWei.toString(),
        ethUsdPrice: ethUsd,
      } satisfies EvmBuyContext,
    };
  }

  private async rpcSingle<T>(url: string, method: string, params: unknown[]): Promise<T> {
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(12_000),
      });
      if (!r.ok) throw new Error(`${method} (${redactRpcUrl(url)}): HTTP ${r.status}`);
      const j = (await r.json()) as { result?: T; error?: { message?: string } };
      if (j.error) throw new Error(`${method} (${redactRpcUrl(url)}): ${j.error.message ?? JSON.stringify(j.error)}`);
      return j.result as T;
    } catch (e) {
      throw this.sanitizeRpcError(e);
    }
  }

  private async isTxSeenOnChain(txHash: string, candidates: readonly string[]): Promise<boolean> {
    for (const url of candidates) {
      const [rec, tx] = await Promise.all([
        this.rpcSingle<unknown | null>(url, "eth_getTransactionReceipt", [txHash]).catch(() => null),
        this.rpcSingle<unknown | null>(url, "eth_getTransactionByHash", [txHash]).catch(() => null),
      ]);
      if (rec || tx) return true;
    }
    return false;
  }

  private async sendRawTxSafe(rawSigned: string): Promise<string> {
    const computedHash = keccak256(rawSigned as `0x${string}`);
    const candidates = this.rpcs[1] && this.rpcs[1] !== this.rpcs[0] ? [this.rpcs[0], this.rpcs[1]] : [this.rpcs[0]];
    let hadAmbiguousSend = false;
    let lastErr: unknown;

    for (let idx = 0; idx < candidates.length; idx++) {
      const candidate = candidates[idx]!;
      try {
        const r = await fetch(candidate, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [rawSigned] }),
          signal: AbortSignal.timeout(12_000),
        });
        if (!r.ok) {
          if (r.status >= 500) {
            hadAmbiguousSend = true;
          }
          throw new Error(`eth_sendRawTransaction (${redactRpcUrl(candidate)}): HTTP ${r.status}`);
        }
        const j = (await r.json()) as { result?: string; error?: { code?: number; message?: string } };
        if (j.error) {
          const msg = j.error.message ?? JSON.stringify(j.error);
          const rpcErr = new Error(`eth_sendRawTransaction (${redactRpcUrl(candidate)}): ${msg}`);
          if (/already known|known transaction/i.test(msg)) {
            return computedHash;
          }
          if (
            idx === 0 &&
            !hadAmbiguousSend &&
            /insufficient funds|nonce too low|invalid sender|execution reverted|intrinsic gas too low/i.test(msg)
          ) {
            throw Object.assign(rpcErr, { isDeterministicReject: true });
          }
          hadAmbiguousSend = true;
          throw rpcErr;
        }
        if (typeof j.result === "string" && j.result.startsWith("0x")) {
          return j.result;
        }
        hadAmbiguousSend = true;
        throw new Error(`eth_sendRawTransaction (${redactRpcUrl(candidate)}): missing txHash result`);
      } catch (e) {
        if ((e as { isDeterministicReject?: boolean }).isDeterministicReject) {
          throw this.sanitizeRpcError(e);
        }
        lastErr = e;
        if (!String((e as Error)?.message ?? "").startsWith("eth_sendRawTransaction (")) {
          hadAmbiguousSend = true;
        }
      }
    }

    if (hadAmbiguousSend) {
      for (const delayMs of [0, 350, 700]) {
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        if (await this.isTxSeenOnChain(computedHash, candidates)) {
          return computedHash;
        }
      }
      throw new BroadcastError(this.sanitizeRpcError(lastErr).message, computedHash);
    }
    throw this.sanitizeRpcError(lastErr);
  }

  /**
   * Fast 1-RPC authoritative receipt verification on primary RPC (`this.rpcs[0]`),
   * failing over IMMEDIATELY to backup RPC (`this.rpcs[1]`) if primary throws a transport/timeout error,
   * or after primary polling if the receipt is still not indexed (generous ~15-20s combined window).
   */
  private async verifyFinality(txHash: string): Promise<Array<{ rpc: string; ok: boolean; blockNumber: number | null }>> {
    const pollUrl = async (url: string, attempts: number, delayMs: number, bailOnError: boolean) => {
      for (let i = 0; i < attempts; i++) {
        try {
          const rec = await this.rpcSingle<{ status?: string; blockNumber?: string } | null>(url, "eth_getTransactionReceipt", [txHash]);
          if (rec) {
            return {
              found: true as const,
              ok: rec.status === "0x1",
              blockNumber: rec.blockNumber ? Number(rec.blockNumber) : null,
            };
          }
        } catch {
          // Transport/timeout/HTTP error on primary: fail over immediately instead of burning retries
          if (bailOnError) break;
        }
        if (i + 1 < attempts) await new Promise((r) => setTimeout(r, delayMs));
      }
      return { found: false as const, ok: false, blockNumber: null };
    };

    const hasBackup = Boolean(this.rpcs[1] && this.rpcs[1] !== this.rpcs[0]);
    const primary = await pollUrl(this.rpcs[0], 40, 150, hasBackup);
    if (primary.found) {
      return [{ rpc: redactRpcUrl(this.rpcs[0]), ok: primary.ok, blockNumber: primary.blockNumber }];
    }

    if (hasBackup) {
      const backupUrl = this.rpcs[1]!;
      const backup = await pollUrl(backupUrl, 16, 600, false);
      return [{ rpc: redactRpcUrl(backupUrl), ok: backup.ok, blockNumber: backup.blockNumber }];
    }

    return [{ rpc: redactRpcUrl(this.rpcs[0]), ok: false, blockNumber: null }];
  }

  private async waitReceiptPrimary(txHash: string): Promise<void> {
    for (let i = 0; i < 20; i++) {
      const rec = await this.rpc<{ status?: string } | null>("eth_getTransactionReceipt", [txHash], this.rpcs[0]).catch(() => null);
      if (rec) {
        if (rec.status !== "0x1") throw new Error(`${this.chain} gas top-up tx ${txHash} reverted`);
        return;
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    throw new Error(`${this.chain} gas top-up tx ${txHash} confirm timeout`);
  }

  /**
   * Tops up W with exact missing gas wei (capped at <= 0.00025 ETH) strictly inside submitSell
   * after signed txs pass verification. Holds floatMutex ONLY for nonce+sign+broadcast (never across receipt wait).
   */
  private async topUpWalletGas(walletW: string, amountWei: bigint, baseFee: bigint, prio: bigint): Promise<string> {
    if (amountWei <= 0n) return "";
    if (amountWei > MAX_GAS_TOPUP_WEI) {
      throw new Error(`${this.chain} sell gas top-up (${amountWei} wei) exceeds safety cap (${MAX_GAS_TOPUP_WEI} wei)`);
    }
    const txHash = await this.floatMutex.runExclusive("float", async () => {
      const nonceHex = await this.rpc<string>("eth_getTransactionCount", [this.account.address, "pending"]);
      const maxFeePerGas = baseFee * 2n + prio + 1_000_000n;
      const rawSigned = await this.account.signTransaction({
        type: "eip1559",
        chainId: this.chainId,
        nonce: Number(BigInt(nonceHex)),
        to: walletW as `0x${string}`,
        value: amountWei,
        data: "0x",
        gas: 25_000n,
        maxFeePerGas,
        maxPriorityFeePerGas: prio,
      });
      return this.sendRawTxSafe(rawSigned);
    });
    await this.waitReceiptPrimary(txHash);
    return txHash;
  }

  async executeBuy(quote: BuyQuoteResult, recipientW: string): Promise<ExecutedBuyResult> {
    const t0 = performance.now();
    const ctx = quote.rawContext as EvmBuyContext;
    // Re-quote targeting recipient = recipientW and read pre-buy token balance in parallel
    const [freshQ, preTokBal] = await Promise.all([
      this.relayQuote(this.account.address, recipientW, NATIVE, quote.tokenOut, BigInt(quote.amountInNative), quote.slippageBps || 350),
      this.tokenBalance(quote.tokenOut, recipientW),
    ]);
    const buyTxs = freshQ.steps!.flatMap(extractRelayStepTxs);
    if (buyTxs.length !== 1) {
      throw new Error(`Relay ${this.chain} buy re-quote returned ${buyTxs.length} tx steps (expected 1)`);
    }
    const step = buyTxs[0]!;
    const stepValStr = step.value !== undefined && step.value !== null && String(step.value).length > 0 ? String(step.value) : undefined;
    const routerVal = BigInt(stepValStr ?? quote.amountInNative);
    const dust = BigInt(ctx.gasDustWei);
    const mcData = encodeFunctionData({
      abi: MC_ABI,
      functionName: "aggregate3Value",
      args: [[
        { target: step.to as `0x${string}`, allowFailure: false, value: routerVal, callData: step.data as `0x${string}` },
        { target: recipientW as `0x${string}`, allowFailure: false, value: dust, callData: "0x" },
      ]],
    });
    const totalValue = routerVal + dust;

    const txHash = await this.floatMutex.runExclusive("float", async () => {
      const [nonceHex, block, prioHex, estGasHex] = await Promise.all([
        this.rpc<string>("eth_getTransactionCount", [this.account.address, "pending"]),
        this.rpc<{ baseFeePerGas?: string }>("eth_getBlockByNumber", ["latest", false]),
        this.rpc<string>("eth_maxPriorityFeePerGas", []).catch(() => "0x0"),
        this.rpc<string>("eth_estimateGas", [
          { from: this.account.address, to: MC3, value: `0x${totalValue.toString(16)}`, data: mcData },
        ]),
      ]);
      const baseFee = BigInt(block.baseFeePerGas ?? "0x1");
      const prio = BigInt(prioHex);
      const maxFeePerGas = baseFee * 2n + prio + 1_000_000n;
      const estGas = BigInt(estGasHex);
      const rawSigned = await this.account.signTransaction({
        type: "eip1559",
        chainId: this.chainId,
        nonce: Number(BigInt(nonceHex)),
        to: MC3 as `0x${string}`,
        value: totalValue,
        data: mcData,
        gas: (estGas * 130n) / 100n,
        maxFeePerGas,
        maxPriorityFeePerGas: prio,
      });

      return this.sendRawTxSafe(rawSigned);
    });
    let checks;
    let postTokBal;
    try {
      checks = await this.verifyFinality(txHash);
      if (!checks.every((c) => c.ok)) throw new Error(`${this.chain} buy tx ${txHash} failed on-chain finality verification`);
      postTokBal = await this.tokenBalance(quote.tokenOut, recipientW);
    } catch (e) {
      throw new BroadcastError((e as Error).message, txHash);
    }
    const deliveredDelta = postTokBal > preTokBal ? postTokBal - preTokBal : 0n;
    if (deliveredDelta === 0n) throw new BroadcastError(`${this.chain} delivered 0 tokens to ${recipientW}`, txHash);
    if (deliveredDelta < BigInt(quote.minAmountOut)) {
      throw new BroadcastError(`${this.chain} delivered delta ${deliveredDelta} < minAmountOut ${quote.minAmountOut}`, txHash);
    }

    return {
      txHash,
      deliveredAmount: deliveredDelta.toString(),
      gasDustWei: dust.toString(),
      explorerUrl: `${EXPLORER_TX_URL[this.chain as ChainId]}${txHash}`,
      chainMs: Math.round(performance.now() - t0),
      rpcChecks: checks,
    };
  }

  async prepareSell(req: {
    readonly quoteId: string;
    readonly tokenAddress: string;
    readonly amountIn: string;
    readonly walletAddressW: string;
    readonly slippageBps: number;
  }): Promise<SellPrepareResponse> {
    const sellAmt = BigInt(req.amountIn);
    if (sellAmt <= 0n) throw new Error(`${this.chain} sell amountIn must be positive`);
    const onChainBal = await this.tokenBalance(req.tokenAddress, req.walletAddressW);
    if (sellAmt > onChainBal) {
      throw new Error(`Insufficient ${this.chain} on-chain token balance: requested ${sellAmt} > held ${onChainBal}`);
    }

    const ethUsd = await this.getEthUsdPrice();
    const [q, nonceHex, block, prioHex] = await Promise.all([
      this.relayQuote(req.walletAddressW, this.account.address, req.tokenAddress, NATIVE, sellAmt, req.slippageBps),
      this.rpc<string>("eth_getTransactionCount", [req.walletAddressW, "pending"]),
      this.rpc<{ baseFeePerGas?: string }>("eth_getBlockByNumber", ["latest", false]),
      this.rpc<string>("eth_maxPriorityFeePerGas", []).catch(() => "0x0"),
    ]);
    let nonce = Number(BigInt(nonceHex));
    const baseFee = BigInt(block.baseFeePerGas ?? "0x1");
    const prio = BigInt(prioHex);
    const maxFeePerGas = baseFee * 2n + prio + 1_000_000n;

    const stepsOut: Array<{
      readonly stepId: string;
      readonly to: string;
      readonly value: string;
      readonly data: string;
      readonly nonce: number;
      readonly gasLimit: string;
      readonly maxFeePerGas: string;
      readonly maxPriorityFeePerGas: string;
    }> = [];
    const expectedSteps: ExpectedEvmStep[] = [];

    for (const step of q.steps ?? []) {
      const stepId = step.id ?? "swap";
      for (const d of extractRelayStepTxs(step)) {
        const valStr = d.value !== undefined && d.value !== null && String(d.value).length > 0 ? String(d.value) : "0";
        const val = BigInt(valStr);
        expectedSteps.push({
          to: d.to.toLowerCase(),
          value: val,
          data: (d.data || "0x").toLowerCase(),
          nonce,
          chainId: this.chainId,
        });
        const gasStr = d.gas !== undefined && d.gas !== null ? String(d.gas) : "";
        const relayGas = /^\d+$/.test(gasStr) ? (BigInt(gasStr) * 130n) / 100n : 0n;
        let gasLimit = relayGas > 600_000n ? relayGas : 600_000n;
        try {
          const est = BigInt(
            await this.rpc<string>("eth_estimateGas", [
              { from: req.walletAddressW, to: d.to, value: `0x${val.toString(16)}`, data: d.data },
            ]),
          );
          gasLimit = (est * 130n) / 100n;
        } catch {
          if (stepId === "approve") gasLimit = 65_000n;
        }
        stepsOut.push({
          stepId,
          to: d.to,
          value: valStr,
          data: d.data,
          nonce,
          gasLimit: gasLimit.toString(),
          maxFeePerGas: maxFeePerGas.toString(),
          maxPriorityFeePerGas: prio.toString(),
        });
        nonce += 1;
      }
    }
    if (stepsOut.length === 0) {
      throw new Error(`Relay ${this.chain} sell quote returned zero executable transaction steps`);
    }

    const expectedOutWei = BigInt(q.details!.currencyOut!.amount);
    const minOutWei = BigInt(q.details!.currencyOut!.minimumAmount ?? ((expectedOutWei * BigInt(10_000 - req.slippageBps)) / 10_000n).toString());
    const expectedOutUsd = Number(((Number(expectedOutWei) / 1e18) * ethUsd).toFixed(4));

    // Compute gas-only requirement (never include s.value so external quote API cannot inflate top-up);
    // ZERO on-chain transfer in prepareSell — actual top-up occurs only in submitSell after signed tx verification.
    let requiredGasWei = 0n;
    for (const s of stepsOut) {
      requiredGasWei += BigInt(s.gasLimit) * BigInt(s.maxFeePerGas);
    }
    const targetGasWei = (requiredGasWei * 120n) / 100n + L2_GAS_BUFFER_WEI;

    const expiresAtMs = Date.now() + 25_000;

    this.pendingSells.set(req.quoteId, {
      walletW: req.walletAddressW.toLowerCase(),
      tokenAddress: req.tokenAddress.toLowerCase(),
      soldAmount: req.amountIn,
      expectedSteps,
      expectedOutWei,
      minOutWei,
      targetGasWei,
      baseFee,
      prio,
      ethUsdPrice: ethUsd,
      expiresAtMs,
    });

    return {
      quoteId: req.quoteId,
      chain: this.chain,
      expectedOut: expectedOutWei.toString(),
      minAmountOut: minOutWei.toString(),
      expectedOutUsd,
      solverChainAddress: this.account.address,
      expiresAtMs,
      signingPayload: { kind: "evm-steps", chainId: this.chainId, steps: stepsOut },
    };
  }

  async submitSell(req: SellSubmitRequest): Promise<ExecutedSellResult> {
    if (req.signedPayload.kind !== "evm-steps") throw new Error("Expected evm-steps signedPayload");
    const pending = this.pendingSells.get(req.quoteId);
    if (!pending) throw new Error(`Unknown or expired ${this.chain} sell quote ${req.quoteId}`);
    this.pendingSells.delete(req.quoteId);
    if (Date.now() > pending.expiresAtMs) throw new Error(`${this.chain} sell quote ${req.quoteId} expired`);
    if (req.walletAddressW.toLowerCase() !== pending.walletW) {
      throw new Error(`${this.chain} sell wallet mismatch (${req.walletAddressW} != ${pending.walletW})`);
    }

    const t0 = performance.now();
    if (req.signedPayload.signedTxsHex.length !== pending.expectedSteps.length) {
      throw new Error(`Expected ${pending.expectedSteps.length} signed txs, got ${req.signedPayload.signedTxsHex.length}`);
    }
    for (let i = 0; i < req.signedPayload.signedTxsHex.length; i++) {
      const hex = req.signedPayload.signedTxsHex[i] as `0x02${string}`;
      const exp = pending.expectedSteps[i]!;
      const parsed = parseTransaction(hex);
      const signer = await recoverTransactionAddress({ serializedTransaction: hex });
      if (signer.toLowerCase() !== pending.walletW) {
        throw new Error(`EVM sell tx signer ${signer} != expected W ${pending.walletW}`);
      }
      if (parsed.chainId !== exp.chainId) {
        throw new Error(`EVM sell tx chainId ${parsed.chainId} != expected ${exp.chainId}`);
      }
      if (parsed.nonce !== exp.nonce) {
        throw new Error(`EVM sell tx nonce ${parsed.nonce} != expected ${exp.nonce}`);
      }
      if ((parsed.to ?? "").toLowerCase() !== exp.to) {
        throw new Error(`EVM sell tx target ${parsed.to} != allowlisted ${exp.to}`);
      }
      if ((parsed.value ?? 0n) !== exp.value) {
        throw new Error(`EVM sell tx value ${parsed.value} != allowlisted ${exp.value}`);
      }
      if ((parsed.data ?? "0x").toLowerCase() !== exp.data) {
        throw new Error(`EVM sell tx calldata does not match prepared allowlisted swap`);
      }
    }
    // Strictly AFTER every signed tx is verified against expectedSteps & walletW:
    // top up W only if short of gas for this partial sell, capped at <= MAX_GAS_TOPUP_WEI and < minOutWei.
    let topUpWei = 0n;
    const wBalWei = BigInt(await this.rpc<string>("eth_getBalance", [pending.walletW, "latest"]));
    if (wBalWei < pending.targetGasWei) {
      topUpWei = pending.targetGasWei - wBalWei;
      if (topUpWei > MAX_GAS_TOPUP_WEI) {
        throw new Error(`${this.chain} sell gas top-up (${topUpWei} wei) exceeds safety cap (${MAX_GAS_TOPUP_WEI} wei)`);
      }
      if (topUpWei >= pending.minOutWei) {
        throw new Error(`${this.chain} sell gas top-up (${topUpWei} wei) exceeds guaranteed swap proceeds (${pending.minOutWei} wei)`);
      }
      await this.topUpWalletGas(pending.walletW, topUpWei, pending.baseFee, pending.prio);
    }

    // Measure float pre-balance AFTER any top-up has confirmed so delta reflects pure swap inflow
    const preBal = await this.getFloatBalance();
    const hashes: string[] = [];

    let checks: Array<{ rpc: string; ok: boolean; blockNumber: number | null }> = [];
    for (const rawHex of req.signedPayload.signedTxsHex) {
      const hash = await this.sendRawTxSafe(rawHex);
      hashes.push(hash);
      checks = await this.verifyFinality(hash);
      if (!checks.every((c) => c.ok)) throw new Error(`${this.chain} sell step ${hash} failed on-chain finality check`);
    }

    const lastHash = hashes.at(-1)!;
    let delta = 0n;
    const blk = checks.find((c) => c.blockNumber !== null)?.blockNumber;
    if (blk && blk > 1) {
      try {
        const bBefore = BigInt(await this.rpc<string>("eth_getBalance", [this.account.address, `0x${(blk - 1).toString(16)}`]));
        const bAfter = BigInt(await this.rpc<string>("eth_getBalance", [this.account.address, `0x${blk.toString(16)}`]));
        if (bAfter > bBefore) delta = bAfter - bBefore;
      } catch {}
    }
    if (delta === 0n) {
      const postBal = await this.getFloatBalance();
      delta = postBal > preBal ? postBal - preBal : 0n;
    }
    if (delta < pending.minOutWei) {
      throw new Error(`${this.chain} sell proceeds ${delta} below minOut ${pending.minOutWei}`);
    }

    // Self-funding deduction: deduct any solver-advanced gas top-up from user's credited proceeds
    const netProceedsWei = delta > topUpWei ? delta - topUpWei : 0n;
    const proceedsUsd = (Number(netProceedsWei) / 1e18) * pending.ethUsdPrice;
    return {
      txHash: lastHash,
      additionalTxHashes: hashes.slice(0, -1),
      walletAddressW: pending.walletW,
      tokenAddress: pending.tokenAddress,
      soldAmount: pending.soldAmount,
      proceedsNative: netProceedsWei.toString(),
      proceedsUsd: Number(proceedsUsd.toFixed(4)),
      explorerUrl: `${EXPLORER_TX_URL[this.chain as ChainId]}${lastHash}`,
      chainMs: Math.round(performance.now() - t0),
      rpcChecks: checks,
    };
  }
}
