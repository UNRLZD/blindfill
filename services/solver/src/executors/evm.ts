import {
  type ChainId,
  type SellPrepareResponse,
  type SellSubmitRequest,
} from "@unrlzd/blindfill";
import { encodeFunctionData, keccak256, parseAbi, parseEther, parseTransaction, recoverTransactionAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { CHAIN_DEFAULTS, EXPLORER_TX_URL } from "../config.js";
import { AsyncKeyedMutex } from "../fs-atomic.js";
import { RebalancePreSubmitError } from "../settlement/oneclick-far.js";
import {
  BSC_MULTICALL3,
  FOURMEME_MANAGER_V2,
  encodeErc20Approve,
  getFourMemeTokenInfo,
  quoteFourMemeBuy,
  quoteFourMemeSell,
  quotePancakeSwapBuy,
  quotePancakeSwapSell,
  readErc20Allowance,
} from "./fourmeme.js";
import { BroadcastError, type BuyQuoteResult, type ChainExecutor, type ExecutedBuyResult, type ExecutedSellResult, type PreparedBuyStorage } from "./interface.js";
import { redactRpcUrl } from "./near.js";
import { getLiveNativeUsdPrice, type NativeAsset } from "./price-cache.js";

const MC3 = BSC_MULTICALL3;
const NATIVE = "0x0000000000000000000000000000000000000000";
const RELAY_QUOTE_URL = "https://api.relay.link/quote/v3";

const EVM_CHAIN_PARAMS: Readonly<Record<"base" | "robinhood" | "bnb", {
  readonly nativeSymbol: Extract<NativeAsset, "ETH" | "BNB">;
  readonly maxGasTopupWei: bigint;
  readonly gasBufferWei: bigint;
  readonly gasPriceFloorWei: bigint;
}>> = {
  base: {
    nativeSymbol: "ETH",
    maxGasTopupWei: 250_000_000_000_000n, // 0.00025 ETH L2 top-up cap
    gasBufferWei: 2_000_000_000_000n,
    gasPriceFloorWei: 0n,
  },
  robinhood: {
    nativeSymbol: "ETH",
    maxGasTopupWei: 250_000_000_000_000n, // 0.00025 ETH L2 top-up cap
    gasBufferWei: 2_000_000_000_000n,
    gasPriceFloorWei: 0n,
  },
  bnb: {
    nativeSymbol: "BNB",
    maxGasTopupWei: 1_500_000_000_000_000n, // 0.0015 BNB (~$0.65) BSC top-up cap
    gasBufferWei: 25_000_000_000_000n, // 0.000025 BNB (~$0.011) BSC gas cushion
    gasPriceFloorWei: 50_000_000n, // 0.05 gwei BSC floor
  },
};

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
  readonly routeKind: "relay" | "fourmeme" | "pancakeswap";
  readonly routerTo: string;
  readonly routerValue: string;
  readonly routerData: string;
  readonly gasDustWei: string;
  readonly nativeUsdPrice: number;
}

interface ExpectedEvmStep {
  readonly stepId: string;
  readonly to: string;
  readonly value: bigint;
  readonly data: string;
  readonly nonce: number;
  readonly chainId: number;
  readonly gasLimit: bigint;
  readonly maxFeePerGas: bigint;
  readonly isProceedsStep: boolean;
}

interface PendingEvmSell {
  readonly walletW: string;
  readonly tokenAddress: string;
  readonly soldAmount: string;
  readonly expectedSteps: readonly ExpectedEvmStep[];
  readonly isFourMemeCurveSell?: boolean;
  readonly optionalFromIndex?: number;
  readonly reclaimedDustWei?: bigint;
  readonly expectedOutWei: bigint;
  readonly minOutWei: bigint;
  readonly targetGasWei: bigint;
  readonly baseFee: bigint;
  readonly prio: bigint;
  readonly maxFeePerGas: bigint;
  readonly nativeUsdPrice: number;
  readonly expiresAtMs: number;
}

interface PrestagedEvmBuy {
  readonly routeKind: EvmBuyContext["routeKind"];
  readonly preTokBal: bigint;
  readonly to: `0x${string}`;
  readonly value: bigint;
  readonly data: `0x${string}`;
  readonly estGas: bigint;
  readonly feeParams: { readonly baseFee: bigint; readonly prio: bigint; readonly maxFeePerGas: bigint };
  readonly createdAtMs: number;
}

/**
 * Uniform parameterized EVM executor powering Base (8453), Robinhood Chain (4663), and BNB Chain (56).
 * Uses Multicall3.aggregate3Value for Relay/PancakeSwap atomic 1-tx buys, and direct TokenManager2.buyTokenAMAP
 * + calibrated gas dust for active Four.meme bonding curves on BSC.
 */
export class EvmExecutor implements ChainExecutor {
  readonly chain: "base" | "robinhood" | "bnb";
  private readonly chainId: number;
  private readonly account;
  private readonly rpcs: readonly [string, string];
  private readonly dustWei: bigint;
  private readonly relayApiKey?: string;
  private readonly nativeSymbol: Extract<NativeAsset, "ETH" | "BNB">;
  private readonly maxGasTopupWei: bigint;
  private readonly gasBufferWei: bigint;
  private readonly gasPriceFloorWei: bigint;
  private readonly pendingSells = new Map<string, PendingEvmSell>();
  private readonly floatMutex = new AsyncKeyedMutex();
  private readonly enableSyncReceipt: boolean;
  private cachedFeeParams: { readonly baseFee: bigint; readonly prio: bigint; readonly maxFeePerGas: bigint; readonly at: number } | null = null;
  private cachedEoaNonce: { readonly next: number; readonly syncedAtMs: number } | null = null;
  private readonly syncUnsupportedRpcs = new Set<string>();

  constructor(opts: {
    readonly chain: "base" | "robinhood" | "bnb";
    readonly chainId: number;
    readonly privateKeyHex: string;
    readonly rpcs: readonly [string, string];
    readonly dustWei: bigint;
    readonly relayApiKey?: string;
    readonly enableSyncReceipt?: boolean;
  }) {
    this.chain = opts.chain;
    this.chainId = opts.chainId;
    const hex = opts.privateKeyHex.startsWith("0x") ? opts.privateKeyHex : `0x${opts.privateKeyHex}`;
    this.account = privateKeyToAccount(hex as `0x${string}`);
    this.rpcs = opts.rpcs;
    this.dustWei = opts.dustWei;
    this.relayApiKey = opts.relayApiKey?.trim() || undefined;
    this.enableSyncReceipt = Boolean(opts.enableSyncReceipt);
    const params = EVM_CHAIN_PARAMS[opts.chain];
    this.nativeSymbol = params.nativeSymbol;
    this.maxGasTopupWei = params.maxGasTopupWei;
    this.gasBufferWei = params.gasBufferWei;
    this.gasPriceFloorWei = params.gasPriceFloorWei;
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

  private readonly rpcBound = <T>(method: string, params: unknown[]): Promise<T> => this.rpc<T>(method, params);

  async getFloatBalance(): Promise<bigint> {
    return BigInt(await this.rpc<string>("eth_getBalance", [this.account.address, "latest"]));
  }

  /**
   * Sends excess native chain float (ETH / BNB) to a verified 1Click reverse-rebalance deposit address.
   * Serializes inside `floatMutex`, strictly verifies `bal > minFloorRaw + amountRaw + gasReserve`
   * BEFORE signing a single byte, then verifies on-chain finality outside the mutex.
   */
  async sendNativeToDeposit(depositAddress: string, amountRaw: bigint): Promise<{ txHash: string }> {
    if (amountRaw <= 0n) {
      throw new RebalancePreSubmitError(`${this.chain} reverse sweep amount must be > 0 (got ${amountRaw})`);
    }
    const trimmed = depositAddress.trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(trimmed) || trimmed.toLowerCase() === NATIVE) {
      throw new RebalancePreSubmitError(`Invalid ${this.chain} reverse sweep deposit address: ${depositAddress}`);
    }
    if (trimmed.toLowerCase() === this.account.address.toLowerCase()) {
      throw new RebalancePreSubmitError(`Refusing self-transfer reverse sweep on ${this.chain}`);
    }

    const minFloorRaw = CHAIN_DEFAULTS[this.chain].minFloorRaw;

    const txHash = await this.floatMutex.runExclusive("float", async () => {
      let bal: bigint;
      let nonce: number;
      let feeParams: { baseFee: bigint; prio: bigint; maxFeePerGas: bigint };
      let estimatedGasHex: string | null = null;
      try {
        [bal, nonce, feeParams, estimatedGasHex] = await Promise.all([
          this.getFloatBalance(),
          this.acquireSolverNonce(),
          this.readGasFeeParams(),
          this.rpc<string>("eth_estimateGas", [
            { from: this.account.address, to: trimmed, value: `0x${amountRaw.toString(16)}` },
          ]).catch(() => null),
        ]);
      } catch (e) {
        throw new RebalancePreSubmitError(`${this.chain} reverse sweep pre-flight RPC failed: ${(e as Error).message}`);
      }
      // Guard against smart-contract 1Click deposit forwarders that consume > 21,000 gas while capping at 120,000.
      const est = estimatedGasHex && /^0x[0-9a-fA-F]+$/.test(estimatedGasHex) ? BigInt(estimatedGasHex) : 25_000n;
      const bufferedGas = (est * 125n) / 100n;
      const gasLimit = bufferedGas < 25_000n ? 25_000n : bufferedGas > 120_000n ? 120_000n : bufferedGas;
      const gasReserve = gasLimit * feeParams.maxFeePerGas + this.gasBufferWei;
      if (bal <= minFloorRaw + amountRaw + gasReserve) {
        throw new RebalancePreSubmitError(
          `${this.chain} reverse sweep rejected: balance ${bal} <= floor ${minFloorRaw} + amount ${amountRaw} + gasReserve ${gasReserve}`,
        );
      }
      const rawSigned = await this.account.signTransaction({
        type: "eip1559",
        chainId: this.chainId,
        nonce,
        to: trimmed as `0x${string}`,
        value: amountRaw,
        data: "0x",
        gas: gasLimit,
        maxFeePerGas: feeParams.maxFeePerGas,
        maxPriorityFeePerGas: feeParams.prio,
      });
      try {
        const sent = await this.sendRawTxSafe(rawSigned);
        this.advanceSolverNonce(nonce);
        return sent;
      } catch (e) {
        this.resetSolverNonce();
        const msg = (e as Error).message ?? String(e);
        if (
          /insufficient funds|nonce too low|intrinsic gas too low|gas required exceeds allowance|replacement transaction underpriced/i.test(
            msg,
          )
        ) {
          throw new RebalancePreSubmitError(`${this.chain} reverse sweep rejected pre-mempool: ${msg}`);
        }
        throw e;
      }
    });

    let checks;
    try {
      checks = await this.verifyFinality(txHash);
    } catch (e) {
      throw new BroadcastError((e as Error).message, txHash);
    }
    if (!checks.every((c) => c.ok)) {
      throw new BroadcastError(`${this.chain} reverse sweep tx ${txHash} failed on-chain finality verification`, txHash);
    }
    return { txHash };
  }

  private async getNativeUsdPrice(): Promise<number> {
    return getLiveNativeUsdPrice(this.nativeSymbol);
  }

  private async readGasFeeParams(forceFresh = false): Promise<{ baseFee: bigint; prio: bigint; maxFeePerGas: bigint }> {
    const now = Date.now();
    if (!forceFresh && this.cachedFeeParams && now - this.cachedFeeParams.at < 3_000) {
      return {
        baseFee: this.cachedFeeParams.baseFee,
        prio: this.cachedFeeParams.prio,
        maxFeePerGas: this.cachedFeeParams.maxFeePerGas,
      };
    }
    const [block, prioHex, gasPriceHex] = await Promise.all([
      this.rpc<{ baseFeePerGas?: string }>("eth_getBlockByNumber", ["latest", false]),
      this.rpc<string>("eth_maxPriorityFeePerGas", []).catch(() => "0x0"),
      this.chain === "bnb" ? this.rpc<string>("eth_gasPrice", []).catch(() => "0x0") : Promise.resolve("0x0"),
    ]);
    const baseFee = BigInt(block.baseFeePerGas ?? (this.chain === "bnb" ? "0x0" : "0x1"));
    const rawPrio = BigInt(prioHex || "0x0");
    const rawGasPrice = BigInt(gasPriceHex || "0x0");
    const prioCandidate = rawPrio > 0n ? rawPrio : rawGasPrice;
    const prio =
      this.chain === "bnb"
        ? prioCandidate < this.gasPriceFloorWei
          ? this.gasPriceFloorWei
          : prioCandidate
        : rawPrio;
    const eip1559Max = baseFee * 2n + prio + 1_000_000n;
    const bscLegacyBump = this.chain === "bnb" && rawGasPrice > 0n ? (rawGasPrice * 125n) / 100n : 0n;
    const maxFeePerGas = [eip1559Max, bscLegacyBump, prio, this.gasPriceFloorWei].reduce(
      (a, b) => (b > a ? b : a),
      0n,
    );
    this.cachedFeeParams = { baseFee, prio, maxFeePerGas, at: now };
    return { baseFee, prio, maxFeePerGas };
  }

  /** Allocates the next Solver EOA nonce inside `floatMutex` (resyncs from RPC after 15s idle or on error). */
  private async acquireSolverNonce(): Promise<number> {
    const now = Date.now();
    if (this.cachedEoaNonce && now - this.cachedEoaNonce.syncedAtMs < 15_000) {
      return this.cachedEoaNonce.next;
    }
    const nonceHex = await this.rpc<string>("eth_getTransactionCount", [this.account.address, "pending"]);
    const n = Number(BigInt(nonceHex));
    this.cachedEoaNonce = { next: n, syncedAtMs: now };
    return n;
  }

  private advanceSolverNonce(usedNonce: number): void {
    this.cachedEoaNonce = { next: usedNonce + 1, syncedAtMs: Date.now() };
  }

  private resetSolverNonce(): void {
    this.cachedEoaNonce = null;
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

  private async tokenBalance(token: string, owner: string, blockNumber?: number | null): Promise<bigint> {
    const data = encodeFunctionData({ abi: ERC20_ABI, functionName: "balanceOf", args: [owner as `0x${string}`] });
    if (typeof blockNumber === "number" && Number.isInteger(blockNumber) && blockNumber > 0) {
      const hexTag = `0x${blockNumber.toString(16)}`;
      try {
        const hex = await this.rpc<string>("eth_call", [{ to: token, data }, hexTag]);
        const bal = BigInt(hex || "0x0");
        if (bal > 0n) return bal;
      } catch {
        // Fallback to "latest" if RPC rejects historical/brand-new block tag
      }
    }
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
    const nativeUsd = await this.getNativeUsdPrice();
    const nativeDecimal = (usdAmount / nativeUsd).toFixed(6);
    const amountWei = parseEther(nativeDecimal);
    const effectiveSlippageBps = slippageBps || 300;

    let routeKind: EvmBuyContext["routeKind"] = "relay";
    let step: RelayStepTxData;
    let expectedOut: string;
    let minOut: string;
    let outUsd = usdAmount * 0.99;

    if (this.chain === "bnb") {
      const fmInfo = await getFourMemeTokenInfo(tokenAddress, this.rpcBound);
      if (fmInfo.isFourMeme && !fmInfo.liquidityAdded) {
        if (fmInfo.status !== 0n) {
          throw new Error(`Four.meme bonding curve trading is currently halted or graduating (status=${fmInfo.status})`);
        }
        const fmQuote = await quoteFourMemeBuy(
          tokenAddress,
          amountWei,
          this.account.address,
          effectiveSlippageBps,
          this.rpcBound,
        );
        routeKind = "fourmeme";
        step = { to: fmQuote.to, value: fmQuote.value.toString(), data: fmQuote.data };
        expectedOut = fmQuote.expectedOut.toString();
        minOut = fmQuote.minAmountOut.toString();
        await this.simulateBuyStep(step, amountWei);
      } else {
        try {
          const q = await this.relayQuote(this.account.address, this.account.address, NATIVE, tokenAddress, amountWei, effectiveSlippageBps);
          const buyTxs = q.steps!.flatMap(extractRelayStepTxs);
          if (buyTxs.length !== 1) {
            throw new Error(`Relay ${this.chain} buy quote returned ${buyTxs.length} tx steps (expected 1)`);
          }
          step = buyTxs[0]!;
          await this.simulateBuyStep(step, amountWei);
          expectedOut = q.details!.currencyOut!.amount;
          minOut = q.details!.currencyOut!.minimumAmount ?? ((BigInt(expectedOut) * BigInt(10_000 - effectiveSlippageBps)) / 10_000n).toString();
          const parsedOutUsd = Number(q.details!.currencyOut!.amountUsd);
          if (Number.isFinite(parsedOutUsd) && parsedOutUsd > 0) outUsd = parsedOutUsd;
        } catch (relayErr) {
          // Only fall back to PancakeSwap if Relay had no route / failed upstream, NOT if simulation reverted a honeypot
          if (/reverted swap simulation/i.test((relayErr as Error).message)) {
            throw relayErr;
          }
          const pcsQuote = await quotePancakeSwapBuy(
            tokenAddress,
            amountWei,
            this.account.address,
            effectiveSlippageBps,
            this.rpcBound,
          );
          routeKind = "pancakeswap";
          step = { to: pcsQuote.to, value: pcsQuote.value.toString(), data: pcsQuote.data };
          expectedOut = pcsQuote.expectedOut.toString();
          minOut = pcsQuote.minAmountOut.toString();
          await this.simulateBuyStep(step, amountWei);
        }
      }
    } else {
      // Base / Robinhood: Relay Quote v3
      const q = await this.relayQuote(this.account.address, this.account.address, NATIVE, tokenAddress, amountWei, effectiveSlippageBps);
      const buyTxs = q.steps!.flatMap(extractRelayStepTxs);
      if (buyTxs.length !== 1) {
        throw new Error(`Relay ${this.chain} buy quote returned ${buyTxs.length} tx steps (expected 1)`);
      }
      step = buyTxs[0]!;
      await this.simulateBuyStep(step, amountWei);
      expectedOut = q.details!.currencyOut!.amount;
      minOut = q.details!.currencyOut!.minimumAmount ?? ((BigInt(expectedOut) * BigInt(10_000 - effectiveSlippageBps)) / 10_000n).toString();
      const parsedOutUsd = Number(q.details!.currencyOut!.amountUsd);
      if (Number.isFinite(parsedOutUsd) && parsedOutUsd > 0) outUsd = parsedOutUsd;
    }

    const stepValStr = step.value !== undefined && step.value !== null && String(step.value).length > 0 ? String(step.value) : undefined;
    return {
      chain: this.chain,
      tokenOut: tokenAddress,
      amountInNative: amountWei.toString(),
      amountInUsd: usdAmount,
      expectedOut,
      minAmountOut: minOut,
      expectedOutUsd: outUsd,
      slippageBps: effectiveSlippageBps,
      refundableOverhead: {
        nativeAmount: this.dustWei.toString(),
        nativeSymbol: this.nativeSymbol,
        usdEstimate: Number(((Number(this.dustWei) / 1e18) * nativeUsd).toFixed(4)),
        description: `${this.nativeSymbol} gas dust (${(Number(this.dustWei) / 1e18).toFixed(6)} ${this.nativeSymbol}) bundled for partial/full sells`,
      },
      solverChainAddress: this.account.address,
      rawContext: {
        routeKind,
        routerTo: step.to,
        routerValue: stepValStr ?? amountWei.toString(),
        routerData: step.data,
        gasDustWei: this.dustWei.toString(),
        nativeUsdPrice: nativeUsd,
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

  private uniqueRpcs(): string[] {
    const out: string[] = [];
    for (const u of this.rpcs) {
      if (u && !out.includes(u)) out.push(u);
    }
    return out;
  }

  private async readWalletBalanceAtMinBlock(wallet: string, minBlock: number | null): Promise<bigint> {
    if (minBlock === null) {
      return BigInt(await this.rpc<string>("eth_getBalance", [wallet, "latest"]));
    }
    const candidates = this.uniqueRpcs();
    const blockTag = `0x${minBlock.toString(16)}`;
    const deadlineMs = Date.now() + 4_000;
    const delays = [0, 350, 650, 1_000];

    // Query explicit blockTag >= minBlock atomically across all RPCs in parallel so a load balancer
    // cannot split eth_blockNumber and eth_getBalance across two different nodes.
    for (const delayMs of delays) {
      if (delayMs > 0) {
        const remaining = deadlineMs - Date.now();
        if (remaining <= 0) break;
        await new Promise((r) => setTimeout(r, Math.min(delayMs, remaining)));
      }
      if (Date.now() >= deadlineMs) break;
      try {
        return await Promise.any(
          candidates.map(async (url) => BigInt(await this.rpcSingle<string>(url, "eth_getBalance", [wallet, blockTag]))),
        );
      } catch {
        // All RPCs lagging behind minBlock or transiently failed — retry until deadline
      }
    }
    // Fallback if explicit blockTag unsupported/pruned: read latest across RPCs in parallel
    try {
      return await Promise.any(
        candidates.map(async (url) => BigInt(await this.rpcSingle<string>(url, "eth_getBalance", [wallet, "latest"]))),
      );
    } catch {
      return BigInt(await this.rpc<string>("eth_getBalance", [wallet, "latest"]));
    }
  }

  private async confirmSeenTx(
    txHash: string,
    onBroadcast?: (txHash: string) => void,
  ): Promise<{ txHash: string; checks: Array<{ rpc: string; ok: boolean; blockNumber: number | null }> }> {
    onBroadcast?.(txHash);
    try {
      const checks = await this.verifyFinality(txHash);
      return { txHash, checks };
    } catch (e) {
      throw new BroadcastError((e as Error).message, txHash);
    }
  }

  private async sendRawTxSafe(
    rawSigned: string,
    initialAmbiguous = false,
    preferredRpcs?: readonly string[],
    treatStaleAsRetryable = false,
  ): Promise<string> {
    const computedHash = keccak256(rawSigned as `0x${string}`);
    const candidates = preferredRpcs && preferredRpcs.length > 0 ? [...preferredRpcs] : this.uniqueRpcs();
    let hadAmbiguousSend = initialAmbiguous;
    let sawStale = false;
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
            treatStaleAsRetryable &&
            /insufficient funds|nonce too low|nonce too high|allowance|execution reverted/i.test(msg)
          ) {
            sawStale = true;
            throw Object.assign(rpcErr, { isStaleRpcReject: true });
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
        if (
          !(e as { isStaleRpcReject?: boolean }).isStaleRpcReject &&
          !String((e as Error)?.message ?? "").startsWith("eth_sendRawTransaction (")
        ) {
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
    const sanitized = this.sanitizeRpcError(lastErr);
    if (sawStale) {
      throw Object.assign(sanitized, { isStaleRpcReject: true });
    }
    throw sanitized;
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

  private async waitReceiptPrimary(txHash: string): Promise<number | null> {
    for (let i = 0; i < 20; i++) {
      const rec = await this.rpc<{ status?: string; blockNumber?: string } | null>(
        "eth_getTransactionReceipt",
        [txHash],
        this.rpcs[0],
      ).catch(() => null);
      if (rec) {
        if (rec.status !== "0x1") throw new Error(`${this.chain} gas top-up tx ${txHash} reverted`);
        return rec.blockNumber ? Number(rec.blockNumber) : null;
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    throw new Error(`${this.chain} gas top-up tx ${txHash} confirm timeout`);
  }

  /**
   * Tops up W with exact missing gas wei (strictly capped per chain) inside submitSell
   * after signed txs pass verification. Holds floatMutex ONLY for nonce+sign+broadcast (never across receipt wait).
   */
  private async topUpWalletGas(
    walletW: string,
    amountWei: bigint,
    maxFeePerGas: bigint,
    prio: bigint,
  ): Promise<{ txHash: string; blockNumber: number | null }> {
    if (amountWei <= 0n) return { txHash: "", blockNumber: null };
    if (amountWei > this.maxGasTopupWei) {
      throw new Error(`${this.chain} sell gas top-up (${amountWei} wei) exceeds safety cap (${this.maxGasTopupWei} wei)`);
    }
    const txHash = await this.floatMutex.runExclusive("float", async () => {
      const nonce = await this.acquireSolverNonce();
      const rawSigned = await this.account.signTransaction({
        type: "eip1559",
        chainId: this.chainId,
        nonce,
        to: walletW as `0x${string}`,
        value: amountWei,
        data: "0x",
        gas: 25_000n,
        maxFeePerGas,
        maxPriorityFeePerGas: prio,
      });
      try {
        const sent = await this.sendRawTxSafe(rawSigned);
        this.advanceSolverNonce(nonce);
        return sent;
      } catch (e) {
        this.resetSolverNonce();
        throw e;
      }
    });
    const blockNumber = await this.waitReceiptPrimary(txHash);
    return { txHash, blockNumber };
  }

  /**
   * Fast EIP-7966 `eth_sendRawTransactionSync` broadcast + receipt confirmation in ONE RPC round-trip
   * (supported live on BSC publicnode/binance and Base publicnode/mainnet/Flashblocks).
   * Falls back seamlessly to `sendRawTxSafe` + `verifyFinality` if an RPC returns -32601 (unsupported)
   * or times out, strictly preserving `BroadcastError` semantics so an uncertain tx is NEVER blind-refunded.
   */
  private async sendAndConfirmRawTx(
    rawSigned: string,
    onBroadcast?: (txHash: string) => void,
    opts?: { readonly allowStaleRetry?: boolean; readonly isUserWalletTx?: boolean },
  ): Promise<{ txHash: string; checks: Array<{ rpc: string; ok: boolean; blockNumber: number | null }> }> {
    const computedHash = keccak256(rawSigned as `0x${string}`);
    const candidates = this.uniqueRpcs();
    const allowStaleRetry = Boolean(opts?.allowStaleRetry);
    const retryDelaysMs = allowStaleRetry ? [0, 350, 600, 900, 1_200] : [0];
    const DETERMINISTIC_REJECT_RE = /insufficient funds|nonce too low|invalid sender|execution reverted|intrinsic gas too low/i;
    const STALE_STATE_RE = /insufficient funds|nonce too low|nonce too high|allowance|execution reverted/i;
    let lastStaleErr: unknown = null;

    for (let attempt = 0; attempt < retryDelaysMs.length; attempt++) {
      const delayMs = retryDelaysMs[attempt]!;
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
        if (await this.isTxSeenOnChain(computedHash, candidates)) {
          return this.confirmSeenTx(computedHash, onBroadcast);
        }
      }

      const startIdx = attempt % candidates.length;
      const rotated = [...candidates.slice(startIdx), ...candidates.slice(0, startIdx)];
      const rpcUrl = rotated[0]!;
      const canRetryMore = allowStaleRetry && attempt + 1 < retryDelaysMs.length;
      let syncAmbiguous = false;
      let syncStaleRejected = false;

      if (this.enableSyncReceipt && (this.chain === "bnb" || this.chain === "base") && !this.syncUnsupportedRpcs.has(rpcUrl)) {
        try {
          const r = await fetch(rpcUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransactionSync", params: [rawSigned] }),
            signal: AbortSignal.timeout(10_000),
          });
          if (r.ok) {
            const j = (await r.json()) as {
              result?: { transactionHash?: string; status?: string; blockNumber?: string } | string;
              error?: { code?: number; message?: string };
            };
            if (j.result && typeof j.result === "object" && typeof j.result.status === "string") {
              const txHash = typeof j.result.transactionHash === "string" && j.result.transactionHash.startsWith("0x")
                ? j.result.transactionHash
                : computedHash;
              onBroadcast?.(txHash);
              return {
                txHash,
                checks: [{
                  rpc: redactRpcUrl(rpcUrl),
                  ok: j.result.status === "0x1",
                  blockNumber: j.result.blockNumber ? Number(j.result.blockNumber) : null,
                }],
              };
            }
            if (j.error) {
              const msg = j.error.message ?? JSON.stringify(j.error);
              if (j.error.code === -32601 || /method not found|not supported|unknown method/i.test(msg)) {
                this.syncUnsupportedRpcs.add(rpcUrl);
              } else if (/already known|known transaction/i.test(msg)) {
                return this.confirmSeenTx(computedHash, onBroadcast);
              } else if (canRetryMore && STALE_STATE_RE.test(msg)) {
                lastStaleErr = this.sanitizeRpcError(new Error(`eth_sendRawTransactionSync (${redactRpcUrl(rpcUrl)}): ${msg}`));
                syncStaleRejected = true;
              } else if (DETERMINISTIC_REJECT_RE.test(msg)) {
                if (!opts?.isUserWalletTx) this.resetSolverNonce();
                throw this.sanitizeRpcError(new Error(`eth_sendRawTransactionSync (${redactRpcUrl(rpcUrl)}): ${msg}`));
              } else {
                syncAmbiguous = true;
              }
            }
          } else if (r.status >= 500) {
            syncAmbiguous = true;
          }
        } catch (e) {
          if (e instanceof BroadcastError || (e as Error)?.message?.startsWith("eth_sendRawTransactionSync (")) {
            throw e;
          }
          syncAmbiguous = true;
        }

        if (syncStaleRejected) {
          continue;
        }

        if (syncAmbiguous) {
          // Tx may have entered the mempool despite sync timeout/5xx: check chain before falling back to safe re-send
          if (await this.isTxSeenOnChain(computedHash, candidates)) {
            return this.confirmSeenTx(computedHash, onBroadcast);
          }
        }
      }

      try {
        const txHash = await this.sendRawTxSafe(rawSigned, syncAmbiguous, rotated, canRetryMore);
        return await this.confirmSeenTx(txHash, onBroadcast);
      } catch (e) {
        if (canRetryMore && (e as { isStaleRpcReject?: boolean })?.isStaleRpcReject) {
          lastStaleErr = e;
          continue;
        }
        throw e;
      }
    }

    throw this.sanitizeRpcError(lastStaleErr ?? new Error("EVM transaction broadcast failed after stale-RPC retries"));
  }

  /**
   * Read-only pre-staging executed IN PARALLEL with strict `intents.far` finality (zero on-chain spend before finality).
   * Pre-fetches fresh DEX calldata, pre-buy token balance, gas fee params, and gas estimate so `executeBuy`
   * signs and broadcasts < 50ms after `intents.far` returns `SUCCESS`.
   */
  async prepareBuyStorage(quote: BuyQuoteResult, recipientW: string): Promise<PreparedBuyStorage> {
    const ctx = quote.rawContext as EvmBuyContext;
    const dust = BigInt(ctx.gasDustWei);
    const amountInWei = BigInt(quote.amountInNative);

    let to: `0x${string}`;
    let value: bigint;
    let data: `0x${string}`;
    let preTokBal: bigint;
    let feeParams: { baseFee: bigint; prio: bigint; maxFeePerGas: bigint };

    if (this.chain === "bnb" && ctx.routeKind === "fourmeme") {
      const minOut = BigInt(quote.minAmountOut);
      data = encodeFunctionData({
        abi: [{
          inputs: [
            { name: "token", type: "address" },
            { name: "to", type: "address" },
            { name: "funds", type: "uint256" },
            { name: "minAmount", type: "uint256" },
          ],
          name: "buyTokenAMAP",
          outputs: [],
          stateMutability: "payable",
          type: "function",
        }],
        functionName: "buyTokenAMAP",
        args: [quote.tokenOut as `0x${string}`, recipientW as `0x${string}`, amountInWei, minOut],
      });
      to = FOURMEME_MANAGER_V2 as `0x${string}`;
      value = amountInWei;
      [preTokBal, feeParams] = await Promise.all([
        this.tokenBalance(quote.tokenOut, recipientW),
        this.readGasFeeParams(),
      ]);
    } else {
      let swapTo: string;
      let routerVal: bigint;
      let swapData: string;
      if (ctx.routeKind === "pancakeswap" && this.chain === "bnb") {
        const [pcsFresh, bal, fp] = await Promise.all([
          quotePancakeSwapBuy(quote.tokenOut, amountInWei, recipientW, quote.slippageBps || 300, this.rpcBound),
          this.tokenBalance(quote.tokenOut, recipientW),
          this.readGasFeeParams(),
        ]);
        preTokBal = bal;
        feeParams = fp;
        if (pcsFresh.expectedOut < BigInt(quote.minAmountOut)) {
          throw new Error(
            `PancakeSwap ${this.chain} buy re-quote shortfall before broadcast: expectedOut ${pcsFresh.expectedOut} < minAmountOut ${quote.minAmountOut}`,
          );
        }
        swapTo = pcsFresh.to;
        routerVal = pcsFresh.value;
        swapData = pcsFresh.data;
      } else {
        const [freshQ, bal, fp] = await Promise.all([
          this.relayQuote(
            this.account.address,
            recipientW,
            NATIVE,
            quote.tokenOut,
            amountInWei,
            quote.slippageBps || 300,
          ),
          this.tokenBalance(quote.tokenOut, recipientW),
          this.readGasFeeParams(),
        ]);
        preTokBal = bal;
        feeParams = fp;
        const buyTxs = freshQ.steps!.flatMap(extractRelayStepTxs);
        if (buyTxs.length !== 1) {
          throw new Error(`Relay ${this.chain} buy re-quote returned ${buyTxs.length} tx steps (expected 1)`);
        }
        const freshOutStr = freshQ.details?.currencyOut?.amount;
        if (freshOutStr && /^\d+$/.test(freshOutStr) && BigInt(freshOutStr) < BigInt(quote.minAmountOut)) {
          throw new Error(
            `Relay ${this.chain} buy re-quote shortfall before broadcast: expectedOut ${freshOutStr} < minAmountOut ${quote.minAmountOut}`,
          );
        }
        const step = buyTxs[0]!;
        const stepValStr = step.value !== undefined && step.value !== null && String(step.value).length > 0 ? String(step.value) : undefined;
        swapTo = step.to;
        routerVal = BigInt(stepValStr ?? quote.amountInNative);
        if (routerVal !== amountInWei) {
          throw new Error(`Relay ${this.chain} re-quote routerVal ${routerVal} != quoted amountInNative ${amountInWei}`);
        }
        swapData = step.data;
      }
      data = encodeFunctionData({
        abi: MC_ABI,
        functionName: "aggregate3Value",
        args: [[
          { target: swapTo as `0x${string}`, allowFailure: false, value: routerVal, callData: swapData as `0x${string}` },
          { target: recipientW as `0x${string}`, allowFailure: false, value: dust, callData: "0x" },
        ]],
      });
      to = MC3 as `0x${string}`;
      value = routerVal + dust;
    }

    const estGasHex = await this.rpc<string>("eth_estimateGas", [
      { from: this.account.address, to, value: `0x${value.toString(16)}`, data },
    ]);
    const prestaged: PrestagedEvmBuy = {
      routeKind: ctx.routeKind,
      preTokBal,
      to,
      value,
      data,
      estGas: BigInt(estGasHex),
      feeParams,
      createdAtMs: Date.now(),
    };
    return {
      txHashes: [],
      recipientRegistered: true,
      floatRegistered: true,
      prestaged,
    };
  }

  async executeBuy(
    quote: BuyQuoteResult,
    recipientW: string,
    preparedStorage?: PreparedBuyStorage,
    onBroadcast?: (txHash: string) => void,
  ): Promise<ExecutedBuyResult> {
    const t0 = performance.now();
    const ctx = quote.rawContext as EvmBuyContext;
    const dust = BigInt(ctx.gasDustWei);
    const amountInWei = BigInt(quote.amountInNative);

    // Reuse fresh pre-staged payload if prepared during intents.far finality (< 12s old)
    const rawPre = preparedStorage?.prestaged as PrestagedEvmBuy | undefined;
    const pre =
      rawPre &&
      rawPre.routeKind === ctx.routeKind &&
      Date.now() - rawPre.createdAtMs < 12_000
        ? rawPre
        : null;

    if (this.chain === "bnb" && ctx.routeKind === "fourmeme") {
      // Active Four.meme TokenManager2 refunds rounding dust to msg.sender, so execute directly from Solver EOA
      // (Multicall3 lacks receive()), verify token delivery, then deliver gas dust asynchronously to recipientW.
      const minOut = BigInt(quote.minAmountOut);
      const tm2BuyData = pre
        ? pre.data
        : encodeFunctionData({
            abi: [{
              inputs: [
                { name: "token", type: "address" },
                { name: "to", type: "address" },
                { name: "funds", type: "uint256" },
                { name: "minAmount", type: "uint256" },
              ],
              name: "buyTokenAMAP",
              outputs: [],
              stateMutability: "payable",
              type: "function",
            }],
            functionName: "buyTokenAMAP",
            args: [quote.tokenOut as `0x${string}`, recipientW as `0x${string}`, amountInWei, minOut],
          });

      const preTokBal = pre ? pre.preTokBal : await this.tokenBalance(quote.tokenOut, recipientW);

      let buyTxHash = "";
      let checks: Array<{ rpc: string; ok: boolean; blockNumber: number | null }> = [];
      const rawSigned = await this.floatMutex.runExclusive("float", async () => {
        const [nonce, feeParams, estGas] = await Promise.all([
          this.acquireSolverNonce(),
          pre ? Promise.resolve(pre.feeParams) : this.readGasFeeParams(),
          pre
            ? Promise.resolve(pre.estGas)
            : this.rpc<string>("eth_estimateGas", [
                { from: this.account.address, to: FOURMEME_MANAGER_V2, value: `0x${amountInWei.toString(16)}`, data: tm2BuyData },
              ]).then((h) => BigInt(h)),
        ]);
        const signed = await this.account.signTransaction({
          type: "eip1559",
          chainId: this.chainId,
          nonce,
          to: FOURMEME_MANAGER_V2 as `0x${string}`,
          value: amountInWei,
          data: tm2BuyData,
          gas: (estGas * 130n) / 100n,
          maxFeePerGas: feeParams.maxFeePerGas,
          maxPriorityFeePerGas: feeParams.prio,
        });
        this.advanceSolverNonce(nonce);
        return signed;
      });
      try {
        const res = await this.sendAndConfirmRawTx(rawSigned, onBroadcast);
        buyTxHash = res.txHash;
        checks = res.checks;
      } catch (e) {
        this.resetSolverNonce();
        throw e;
      }

      let postTokBal: bigint;
      try {
        if (!checks.every((c) => c.ok)) throw new Error(`${this.chain} buy tx ${buyTxHash} failed on-chain finality verification`);
        const confirmedBlk = checks.find((c) => c.blockNumber !== null)?.blockNumber;
        postTokBal = await this.tokenBalance(quote.tokenOut, recipientW, confirmedBlk);
      } catch (e) {
        throw new BroadcastError((e as Error).message, buyTxHash);
      }
      const deliveredDelta = postTokBal > preTokBal ? postTokBal - preTokBal : 0n;
      if (deliveredDelta === 0n) throw new BroadcastError(`${this.chain} delivered 0 tokens to ${recipientW}`, buyTxHash);
      if (deliveredDelta < minOut) {
        throw new BroadcastError(`${this.chain} delivered delta ${deliveredDelta} < minAmountOut ${quote.minAmountOut}`, buyTxHash);
      }

      // Broadcast calibrated gas-dust top-up using cached nonce + feeParams (~100ms), then confirm in background
      // so the user receives FILLED without waiting a 2nd BSC block.
      // (If the user sells immediately before dust lands, submitSell automatically covers missing gas via topUpWalletGas.)
      let dustTxHash: string | undefined;
      let sentDust = 0n;
      if (dust > 0n) {
        try {
          dustTxHash = await this.floatMutex.runExclusive("float", async () => {
            const [nonce, feeParams] = await Promise.all([
              this.acquireSolverNonce(),
              this.readGasFeeParams(),
            ]);
            const rawDust = await this.account.signTransaction({
              type: "eip1559",
              chainId: this.chainId,
              nonce,
              to: recipientW as `0x${string}`,
              value: dust,
              data: "0x",
              gas: 25_000n,
              maxFeePerGas: feeParams.maxFeePerGas,
              maxPriorityFeePerGas: feeParams.prio,
            });
            this.advanceSolverNonce(nonce);
            return this.sendRawTxSafe(rawDust);
          });
          sentDust = dust;
          void this.verifyFinality(dustTxHash).catch(() => {});
        } catch {
          this.resetSolverNonce();
          dustTxHash = undefined;
        }
      }

      return {
        txHash: buyTxHash,
        ...(dustTxHash ? { additionalTxHashes: [dustTxHash] } : {}),
        deliveredAmount: deliveredDelta.toString(),
        gasDustWei: sentDust.toString(),
        explorerUrl: `${EXPLORER_TX_URL[this.chain as ChainId]}${buyTxHash}`,
        chainMs: Math.round(performance.now() - t0),
        rpcChecks: checks,
      };
    }

    // Relay v3 or PancakeSwap fallback via atomic Multicall3.aggregate3Value (recipient = W + gas dust)
    let mcData: `0x${string}`;
    let totalValue: bigint;
    let preTokBal: bigint;

    if (pre) {
      mcData = pre.data;
      totalValue = pre.value;
      preTokBal = pre.preTokBal;
    } else {
      let swapTo: string;
      let routerVal: bigint;
      let swapData: string;

      if (ctx.routeKind === "pancakeswap" && this.chain === "bnb") {
        const [pcsFresh, bal] = await Promise.all([
          quotePancakeSwapBuy(quote.tokenOut, amountInWei, recipientW, quote.slippageBps || 300, this.rpcBound),
          this.tokenBalance(quote.tokenOut, recipientW),
        ]);
        preTokBal = bal;
        if (pcsFresh.expectedOut < BigInt(quote.minAmountOut)) {
          throw new Error(
            `PancakeSwap ${this.chain} buy re-quote shortfall before broadcast: expectedOut ${pcsFresh.expectedOut} < minAmountOut ${quote.minAmountOut}`,
          );
        }
        swapTo = pcsFresh.to;
        routerVal = pcsFresh.value;
        swapData = pcsFresh.data;
      } else {
        const [freshQ, bal] = await Promise.all([
          this.relayQuote(
            this.account.address,
            recipientW,
            NATIVE,
            quote.tokenOut,
            amountInWei,
            quote.slippageBps || 300,
          ),
          this.tokenBalance(quote.tokenOut, recipientW),
        ]);
        preTokBal = bal;
        const buyTxs = freshQ.steps!.flatMap(extractRelayStepTxs);
        if (buyTxs.length !== 1) {
          throw new Error(`Relay ${this.chain} buy re-quote returned ${buyTxs.length} tx steps (expected 1)`);
        }
        const freshOutStr = freshQ.details?.currencyOut?.amount;
        if (freshOutStr && /^\d+$/.test(freshOutStr) && BigInt(freshOutStr) < BigInt(quote.minAmountOut)) {
          throw new Error(
            `Relay ${this.chain} buy re-quote shortfall before broadcast: expectedOut ${freshOutStr} < minAmountOut ${quote.minAmountOut}`,
          );
        }
        const step = buyTxs[0]!;
        const stepValStr = step.value !== undefined && step.value !== null && String(step.value).length > 0 ? String(step.value) : undefined;
        swapTo = step.to;
        routerVal = BigInt(stepValStr ?? quote.amountInNative);
        if (routerVal !== amountInWei) {
          throw new Error(`Relay ${this.chain} re-quote routerVal ${routerVal} != quoted amountInNative ${amountInWei}`);
        }
        swapData = step.data;
      }

      mcData = encodeFunctionData({
        abi: MC_ABI,
        functionName: "aggregate3Value",
        args: [[
          { target: swapTo as `0x${string}`, allowFailure: false, value: routerVal, callData: swapData as `0x${string}` },
          { target: recipientW as `0x${string}`, allowFailure: false, value: dust, callData: "0x" },
        ]],
      });
      totalValue = routerVal + dust;
    }

    const rawSigned = await this.floatMutex.runExclusive("float", async () => {
      const [nonce, feeParams, estGas] = await Promise.all([
        this.acquireSolverNonce(),
        pre ? Promise.resolve(pre.feeParams) : this.readGasFeeParams(),
        pre
          ? Promise.resolve(pre.estGas)
          : this.rpc<string>("eth_estimateGas", [
              { from: this.account.address, to: MC3, value: `0x${totalValue.toString(16)}`, data: mcData },
            ]).then((h) => BigInt(h)),
      ]);
      const signed = await this.account.signTransaction({
        type: "eip1559",
        chainId: this.chainId,
        nonce,
        to: MC3 as `0x${string}`,
        value: totalValue,
        data: mcData,
        gas: (estGas * 130n) / 100n,
        maxFeePerGas: feeParams.maxFeePerGas,
        maxPriorityFeePerGas: feeParams.prio,
      });
      this.advanceSolverNonce(nonce);
      return signed;
    });

    let txHash = "";
    let checks: Array<{ rpc: string; ok: boolean; blockNumber: number | null }> = [];
    try {
      const res = await this.sendAndConfirmRawTx(rawSigned, onBroadcast);
      txHash = res.txHash;
      checks = res.checks;
    } catch (e) {
      this.resetSolverNonce();
      throw e;
    }
    let postTokBal: bigint;
    try {
      if (!checks.every((c) => c.ok)) throw new Error(`${this.chain} buy tx ${txHash} failed on-chain finality verification`);
      const confirmedBlk = checks.find((c) => c.blockNumber !== null)?.blockNumber;
      postTokBal = await this.tokenBalance(quote.tokenOut, recipientW, confirmedBlk);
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
    const effectiveSlippageBps = Math.min(Math.max(50, req.slippageBps || 300), 5_000);
    if (this.pendingSells.size > 100) {
      const now = Date.now();
      for (const [k, v] of this.pendingSells) {
        if (now > v.expiresAtMs) this.pendingSells.delete(k);
      }
    }

    const onChainBal = await this.tokenBalance(req.tokenAddress, req.walletAddressW);
    if (sellAmt > onChainBal) {
      throw new Error(`Insufficient ${this.chain} on-chain token balance: requested ${sellAmt} > held ${onChainBal}`);
    }
    const isFullExit = sellAmt === onChainBal;

    const [nativeUsd, nonceHex, feeParams, wBalWei] = await Promise.all([
      this.getNativeUsdPrice(),
      this.rpc<string>("eth_getTransactionCount", [req.walletAddressW, "pending"]),
      this.readGasFeeParams(true),
      isFullExit
        ? this.rpc<string>("eth_getBalance", [req.walletAddressW, "latest"]).then((h) => BigInt(h))
        : Promise.resolve(0n),
    ]);
    let nonce = Number(BigInt(nonceHex));
    const { baseFee, prio, maxFeePerGas } = feeParams;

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

    let expectedOutWei = 0n;
    let minOutWei = 0n;
    let isFourMemeCurveSell = false;
    let optionalFromIndex: number | undefined;

    const appendStep = async (
      stepId: string,
      to: string,
      val: bigint,
      data: string,
      defaultGas: bigint,
      hintedGas = 0n,
      isProceedsStep = false,
    ) => {
      let gasLimit = hintedGas > defaultGas ? hintedGas : defaultGas;
      if (data !== "0x") {
        try {
          const est = BigInt(
            await this.rpc<string>("eth_estimateGas", [
              { from: req.walletAddressW, to, value: `0x${val.toString(16)}`, data },
            ]),
          );
          gasLimit = (est * 130n) / 100n;
        } catch {
          if (stepId === "approve") gasLimit = 65_000n;
        }
      }
      expectedSteps.push({
        stepId,
        to: to.toLowerCase(),
        value: val,
        data: (data || "0x").toLowerCase(),
        nonce,
        chainId: this.chainId,
        gasLimit,
        maxFeePerGas,
        isProceedsStep,
      });
      stepsOut.push({
        stepId,
        to,
        value: val.toString(),
        data,
        nonce,
        gasLimit: gasLimit.toString(),
        maxFeePerGas: maxFeePerGas.toString(),
        maxPriorityFeePerGas: prio.toString(),
      });
      nonce += 1;
    };

    const appendRelaySteps = async (q: {
      steps?: readonly RelayQuoteStep[];
      details?: { currencyOut?: { amount: string; minimumAmount?: string } };
    }) => {
      for (const step of q.steps ?? []) {
        const stepId = step.id ?? "swap";
        for (const d of extractRelayStepTxs(step)) {
          const valStr = d.value !== undefined && d.value !== null && String(d.value).length > 0 ? String(d.value) : "0";
          const val = BigInt(valStr);
          const gasStr = d.gas !== undefined && d.gas !== null ? String(d.gas) : "";
          const relayGas = /^\d+$/.test(gasStr) ? (BigInt(gasStr) * 130n) / 100n : 0n;
          await appendStep(stepId, d.to, val, d.data, 600_000n, relayGas, stepId !== "approve");
        }
      }
      expectedOutWei = BigInt(q.details!.currencyOut!.amount);
      const rawMin = (q.details!.currencyOut!.minimumAmount
        ? BigInt(q.details!.currencyOut!.minimumAmount)
        : (expectedOutWei * BigInt(10_000 - effectiveSlippageBps)) / 10_000n);
      minOutWei = rawMin > 0n ? rawMin : 1n;
    };

    if (this.chain === "bnb") {
      const fmInfo = await getFourMemeTokenInfo(req.tokenAddress, this.rpcBound);
      if (fmInfo.isFourMeme && !fmInfo.liquidityAdded) {
        if (fmInfo.status !== 0n) {
          throw new Error(`Four.meme bonding curve trading is currently halted or graduating (status=${fmInfo.status})`);
        }
        isFourMemeCurveSell = true;
        const fmSell = await quoteFourMemeSell(req.tokenAddress, sellAmt, effectiveSlippageBps, this.rpcBound);
        expectedOutWei = fmSell.expectedOutWei;
        minOutWei = fmSell.minFundsOutWei;

        const curAllowance = await readErc20Allowance(req.tokenAddress, req.walletAddressW, fmSell.spender, this.rpcBound);
        if (curAllowance < sellAmt) {
          await appendStep("approve", req.tokenAddress, 0n, encodeErc20Approve(fmSell.spender, sellAmt), 65_000n, 0n, false);
        }
        await appendStep("sell", fmSell.to, 0n, fmSell.data, 320_000n, 0n, false);
      } else {
        try {
          const q = await this.relayQuote(req.walletAddressW, this.account.address, req.tokenAddress, NATIVE, sellAmt, effectiveSlippageBps);
          await appendRelaySteps(q);
        } catch {
          const pcsSell = await quotePancakeSwapSell(
            req.tokenAddress,
            sellAmt,
            this.account.address,
            effectiveSlippageBps,
            this.rpcBound,
          );
          expectedOutWei = pcsSell.expectedOutWei;
          minOutWei = pcsSell.minOutWei;
          const curAllowance = await readErc20Allowance(req.tokenAddress, req.walletAddressW, pcsSell.spender, this.rpcBound);
          if (curAllowance < sellAmt) {
            await appendStep("approve", req.tokenAddress, 0n, encodeErc20Approve(pcsSell.spender, sellAmt), 65_000n, 0n, false);
          }
          await appendStep("swap", pcsSell.to, 0n, pcsSell.data, 350_000n, 0n, true);
        }
      }
    } else {
      const q = await this.relayQuote(req.walletAddressW, this.account.address, req.tokenAddress, NATIVE, sellAmt, effectiveSlippageBps);
      await appendRelaySteps(q);
    }

    if (stepsOut.length === 0) {
      throw new Error(`Sell quote on ${this.chain} returned zero executable transaction steps`);
    }

    // On BNB, append sweep steps:
    // - Full-exit gas dust reclaim is strictly capped at <= this.dustWei (never credits arbitrary external BNB deposited into W).
    // - Four.meme sellToken delivers BNB to W, so mandatory Step N sweeps minOutWei (+ capped dust), and 1-2 optional bonus steps recover curve upside cleanly.
    let swapAndApproveGasWei = 0n;
    for (const s of stepsOut) {
      swapAndApproveGasWei += BigInt(s.gasLimit) * BigInt(s.maxFeePerGas);
    }
    const oneSweepGasWei = 25_000n * maxFeePerGas;

    let reclaimedDustWei = 0n;
    if (isFourMemeCurveSell) {
      const bonusWei = expectedOutWei > minOutWei ? expectedOutWei - minOutWei : 0n;
      const splitBonus = bonusWei >= 40_000_000_000_000n;
      const maxSweepCount = bonusWei === 0n ? 1n : splitBonus ? 3n : 2n;
      const totalSweepGasWei = oneSweepGasWei * maxSweepCount;
      const fullExitReserve = ((swapAndApproveGasWei + totalSweepGasWei) * 120n) / 100n + this.gasBufferWei;
      const rawReclaim =
        isFullExit && wBalWei > fullExitReserve + 10_000_000_000_000n ? wBalWei - fullExitReserve : 0n;
      reclaimedDustWei = rawReclaim > this.dustWei ? this.dustWei : rawReclaim;
      const guaranteedSweepWei = minOutWei + reclaimedDustWei;
      await appendStep("sweep", this.account.address, guaranteedSweepWei, "0x", 25_000n, 25_000n, true);
      if (bonusWei > 0n) {
        optionalFromIndex = stepsOut.length;
        if (splitBonus) {
          const half = bonusWei / 2n;
          await appendStep("sweep-bonus", this.account.address, half, "0x", 25_000n, 25_000n, true);
          await appendStep("sweep-bonus", this.account.address, bonusWei - half, "0x", 25_000n, 25_000n, true);
        } else {
          await appendStep("sweep-bonus", this.account.address, bonusWei, "0x", 25_000n, 25_000n, true);
        }
      }
    } else if (isFullExit) {
      const fullExitReserve = ((swapAndApproveGasWei + oneSweepGasWei) * 120n) / 100n + this.gasBufferWei;
      const minSweepDust = this.chain === "bnb" ? 10_000_000_000_000n : 2_000_000_000_000n;
      const rawReclaim = wBalWei > fullExitReserve + minSweepDust ? wBalWei - fullExitReserve : 0n;
      reclaimedDustWei = rawReclaim > this.dustWei ? this.dustWei : rawReclaim;
      if (reclaimedDustWei > 0n) {
        await appendStep("sweep", this.account.address, reclaimedDustWei, "0x", 25_000n, 25_000n, true);
      }
    }

    const expectedOutUsd = Number(((Number(expectedOutWei) / 1e18) * nativeUsd).toFixed(4));

    // Compute gas-only requirement (never include s.value so external quote API cannot inflate top-up);
    // ZERO on-chain transfer in prepareSell — actual top-up occurs only in submitSell after signed tx verification.
    let requiredGasWei = 0n;
    for (const s of stepsOut) {
      requiredGasWei += BigInt(s.gasLimit) * BigInt(s.maxFeePerGas);
    }
    const targetGasWei = (requiredGasWei * 120n) / 100n + this.gasBufferWei;

    const expiresAtMs = Date.now() + 25_000;

    this.pendingSells.set(req.quoteId, {
      walletW: req.walletAddressW.toLowerCase(),
      tokenAddress: req.tokenAddress.toLowerCase(),
      soldAmount: req.amountIn,
      expectedSteps,
      isFourMemeCurveSell,
      optionalFromIndex,
      reclaimedDustWei,
      expectedOutWei,
      minOutWei,
      targetGasWei,
      baseFee,
      prio,
      maxFeePerGas,
      nativeUsdPrice: nativeUsd,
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

  async submitSell(req: SellSubmitRequest, onBroadcast?: (txHash: string) => void): Promise<ExecutedSellResult> {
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
      if (parsed.gas !== exp.gasLimit || parsed.maxFeePerGas !== exp.maxFeePerGas) {
        throw new Error(`EVM sell tx gas params do not match prepared allowlisted swap`);
      }
    }
    // Strictly AFTER every signed tx is verified against expectedSteps & walletW:
    // top up W only if short of gas for this sell, capped at <= maxGasTopupWei and < minOutWei.
    let topUpWei = 0n;
    let topUpBlk: number | null = null;
    const wBalWei = BigInt(await this.rpc<string>("eth_getBalance", [pending.walletW, "latest"]));
    if (wBalWei < pending.targetGasWei) {
      topUpWei = pending.targetGasWei - wBalWei;
      if (topUpWei > this.maxGasTopupWei) {
        throw new Error(`${this.chain} sell gas top-up (${topUpWei} wei) exceeds safety cap (${this.maxGasTopupWei} wei)`);
      }
      if (topUpWei >= pending.minOutWei) {
        throw new Error(`${this.chain} sell gas top-up (${topUpWei} wei) exceeds guaranteed swap proceeds (${pending.minOutWei} wei)`);
      }
      topUpBlk = (await this.topUpWalletGas(pending.walletW, topUpWei, pending.maxFeePerGas, pending.prio)).blockNumber;
    }

    // Measure float pre-balance AFTER any top-up has confirmed so delta reflects pure swap inflow
    const preBal = await this.getFloatBalance();
    const hashes: string[] = [];
    const proceedsBlocks: number[] = [];
    let sweptCurveWei = 0n;
    let firstBroadcastHash = "";

    let minRequiredBlock: number | null = topUpBlk;
    let checks: Array<{ rpc: string; ok: boolean; blockNumber: number | null }> = [];
    for (let i = 0; i < req.signedPayload.signedTxsHex.length; i++) {
      const exp = pending.expectedSteps[i]!;
      if (pending.optionalFromIndex !== undefined && i >= pending.optionalFromIndex) {
        const wCurBal = await this.readWalletBalanceAtMinBlock(pending.walletW, minRequiredBlock);
        const needWei = exp.value + exp.gasLimit * exp.maxFeePerGas;
        if (wCurBal < needWei) {
          continue;
        }
      }
      const rawHex = req.signedPayload.signedTxsHex[i]!;
      try {
        const res = await this.sendAndConfirmRawTx(
          rawHex,
          (h) => {
            if (!firstBroadcastHash) {
              firstBroadcastHash = h;
              onBroadcast?.(h);
            }
          },
          { allowStaleRetry: i > 0 || topUpBlk !== null, isUserWalletTx: true },
        );
        hashes.push(res.txHash);
        checks = res.checks;
        if (!checks.every((c) => c.ok)) {
          throw new BroadcastError(`${this.chain} sell step ${res.txHash} failed on-chain finality check`, res.txHash);
        }
        const stepBlk = checks.find((c) => c.blockNumber !== null)?.blockNumber;
        if (stepBlk !== undefined && stepBlk !== null) {
          minRequiredBlock = minRequiredBlock === null ? stepBlk : Math.max(minRequiredBlock, stepBlk);
        }
      } catch (e) {
        if (e instanceof BroadcastError) throw e;
        if (firstBroadcastHash) {
          throw new BroadcastError((e as Error).message, firstBroadcastHash);
        }
        throw e;
      }
      if (exp.isProceedsStep) {
        if (pending.isFourMemeCurveSell && (exp.stepId === "sweep" || exp.stepId === "sweep-bonus")) {
          sweptCurveWei += exp.value;
        }
        const blkNum = checks.find((c) => c.blockNumber !== null)?.blockNumber;
        if (blkNum !== undefined && blkNum !== null) proceedsBlocks.push(blkNum);
      }
    }

    const lastHash = hashes.at(-1)!;
    let delta = 0n;
    if (pending.isFourMemeCurveSell) {
      // Exact verified sweep sum: immune to any concurrent unrelated BNB inflows to Solver float.
      delta = sweptCurveWei;
    } else {
      if (proceedsBlocks.length > 0) {
        const minBlk = Math.min(...proceedsBlocks);
        const maxBlk = Math.max(...proceedsBlocks);
        if (minBlk > 1 && (topUpBlk === null || minBlk > topUpBlk)) {
          try {
            const bBefore = BigInt(await this.rpc<string>("eth_getBalance", [this.account.address, `0x${(minBlk - 1).toString(16)}`]));
            const bAfter = BigInt(await this.rpc<string>("eth_getBalance", [this.account.address, `0x${maxBlk.toString(16)}`]));
            if (bAfter > bBefore) delta = bAfter - bBefore;
          } catch {}
        }
      }
      if (delta === 0n) {
        const postBal = await this.getFloatBalance();
        delta = postBal > preBal ? postBal - preBal : 0n;
      }
      // Cap credited delta against quote bounds so unrelated concurrent ETH/BNB inflows to the solver cannot inflate credit
      const maxCreditedDelta = (pending.expectedOutWei * 115n) / 100n + (pending.reclaimedDustWei ?? 0n);
      if (delta > maxCreditedDelta) {
        delta = maxCreditedDelta;
      }
    }
    if (delta < pending.minOutWei) {
      throw new BroadcastError(`${this.chain} sell proceeds ${delta} below minOut ${pending.minOutWei}`, lastHash);
    }

    // Self-funding deduction: deduct any solver-advanced gas top-up from user's credited proceeds
    const netProceedsWei = delta > topUpWei ? delta - topUpWei : 0n;
    const proceedsUsd = (Number(netProceedsWei) / 1e18) * pending.nativeUsdPrice;
    const actualReclaimedDustWei =
      pending.reclaimedDustWei && pending.reclaimedDustWei > 0n && netProceedsWei > 0n
        ? pending.reclaimedDustWei > netProceedsWei
          ? netProceedsWei
          : pending.reclaimedDustWei
        : 0n;
    return {
      txHash: lastHash,
      additionalTxHashes: hashes.slice(0, -1),
      walletAddressW: pending.walletW,
      tokenAddress: pending.tokenAddress,
      soldAmount: pending.soldAmount,
      proceedsNative: netProceedsWei.toString(),
      proceedsUsd: Number(proceedsUsd.toFixed(4)),
      ...(actualReclaimedDustWei > 0n ? { rentReclaimedNative: actualReclaimedDustWei.toString() } : {}),
      explorerUrl: `${EXPLORER_TX_URL[this.chain as ChainId]}${lastHash}`,
      chainMs: Math.round(performance.now() - t0),
      rpcChecks: checks,
    };
  }
}
