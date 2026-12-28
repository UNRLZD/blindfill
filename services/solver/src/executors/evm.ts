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

  constructor(opts: {
    readonly chain: "base" | "robinhood" | "bnb";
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
      let nonceHex: string;
      let feeParams: { baseFee: bigint; prio: bigint; maxFeePerGas: bigint };
      let estimatedGasHex: string | null = null;
      try {
        [bal, nonceHex, feeParams, estimatedGasHex] = await Promise.all([
          this.getFloatBalance(),
          this.rpc<string>("eth_getTransactionCount", [this.account.address, "pending"]),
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
        nonce: Number(BigInt(nonceHex)),
        to: trimmed as `0x${string}`,
        value: amountRaw,
        data: "0x",
        gas: gasLimit,
        maxFeePerGas: feeParams.maxFeePerGas,
        maxPriorityFeePerGas: feeParams.prio,
      });
      try {
        return await this.sendRawTxSafe(rawSigned);
      } catch (e) {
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

  private async readGasFeeParams(): Promise<{ baseFee: bigint; prio: bigint; maxFeePerGas: bigint }> {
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
    return { baseFee, prio, maxFeePerGas };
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
      const nonceHex = await this.rpc<string>("eth_getTransactionCount", [this.account.address, "pending"]);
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
    const blockNumber = await this.waitReceiptPrimary(txHash);
    return { txHash, blockNumber };
  }

  async executeBuy(
    quote: BuyQuoteResult,
    recipientW: string,
    _preparedStorage?: PreparedBuyStorage,
    onBroadcast?: (txHash: string) => void,
  ): Promise<ExecutedBuyResult> {
    const t0 = performance.now();
    const ctx = quote.rawContext as EvmBuyContext;
    const dust = BigInt(ctx.gasDustWei);

    if (this.chain === "bnb" && ctx.routeKind === "fourmeme") {
      // Active Four.meme TokenManager2 refunds rounding dust to msg.sender, so execute directly from Solver EOA
      // (Multicall3 lacks receive()), verify token delivery, then deliver gas dust to recipientW.
      const fundsWei = BigInt(quote.amountInNative);
      const minOut = BigInt(quote.minAmountOut);
      const [freshFm, preTokBal] = await Promise.all([
        quoteFourMemeBuy(quote.tokenOut, fundsWei, recipientW, quote.slippageBps || 300, this.rpcBound),
        this.tokenBalance(quote.tokenOut, recipientW),
      ]);
      const tm2BuyData = encodeFunctionData({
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
        args: [quote.tokenOut as `0x${string}`, recipientW as `0x${string}`, fundsWei, minOut],
      });
      void freshFm;

      const buyTxHash = await this.floatMutex.runExclusive("float", async () => {
        const [nonceHex, feeParams, estGasHex] = await Promise.all([
          this.rpc<string>("eth_getTransactionCount", [this.account.address, "pending"]),
          this.readGasFeeParams(),
          this.rpc<string>("eth_estimateGas", [
            { from: this.account.address, to: FOURMEME_MANAGER_V2, value: `0x${fundsWei.toString(16)}`, data: tm2BuyData },
          ]),
        ]);
        const estGas = BigInt(estGasHex);
        const rawSigned = await this.account.signTransaction({
          type: "eip1559",
          chainId: this.chainId,
          nonce: Number(BigInt(nonceHex)),
          to: FOURMEME_MANAGER_V2 as `0x${string}`,
          value: fundsWei,
          data: tm2BuyData,
          gas: (estGas * 130n) / 100n,
          maxFeePerGas: feeParams.maxFeePerGas,
          maxPriorityFeePerGas: feeParams.prio,
        });
        return this.sendRawTxSafe(rawSigned);
      });
      onBroadcast?.(buyTxHash);

      let checks;
      let postTokBal;
      try {
        checks = await this.verifyFinality(buyTxHash);
        if (!checks.every((c) => c.ok)) throw new Error(`${this.chain} buy tx ${buyTxHash} failed on-chain finality verification`);
        postTokBal = await this.tokenBalance(quote.tokenOut, recipientW);
      } catch (e) {
        throw new BroadcastError((e as Error).message, buyTxHash);
      }
      const deliveredDelta = postTokBal > preTokBal ? postTokBal - preTokBal : 0n;
      if (deliveredDelta === 0n) throw new BroadcastError(`${this.chain} delivered 0 tokens to ${recipientW}`, buyTxHash);
      if (deliveredDelta < minOut) {
        throw new BroadcastError(`${this.chain} delivered delta ${deliveredDelta} < minAmountOut ${quote.minAmountOut}`, buyTxHash);
      }

      let dustTxHash: string | undefined;
      let sentDust = 0n;
      if (dust > 0n) {
        try {
          dustTxHash = await this.floatMutex.runExclusive("float", async () => {
            const [nonceHex, feeParams] = await Promise.all([
              this.rpc<string>("eth_getTransactionCount", [this.account.address, "pending"]),
              this.readGasFeeParams(),
            ]);
            const rawSigned = await this.account.signTransaction({
              type: "eip1559",
              chainId: this.chainId,
              nonce: Number(BigInt(nonceHex)),
              to: recipientW as `0x${string}`,
              value: dust,
              data: "0x",
              gas: 25_000n,
              maxFeePerGas: feeParams.maxFeePerGas,
              maxPriorityFeePerGas: feeParams.prio,
            });
            return this.sendRawTxSafe(rawSigned);
          });
          const dustChecks = await this.verifyFinality(dustTxHash);
          if (dustChecks.every((c) => c.ok)) {
            sentDust = dust;
          } else {
            dustTxHash = undefined;
          }
        } catch {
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
    let swapTo: string;
    let routerVal: bigint;
    let swapData: string;
    let preTokBal: bigint;

    if (ctx.routeKind === "pancakeswap" && this.chain === "bnb") {
      const [pcsFresh, bal] = await Promise.all([
        quotePancakeSwapBuy(quote.tokenOut, BigInt(quote.amountInNative), recipientW, quote.slippageBps || 300, this.rpcBound),
        this.tokenBalance(quote.tokenOut, recipientW),
      ]);
      preTokBal = bal;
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
          BigInt(quote.amountInNative),
          quote.slippageBps || 350,
        ),
        this.tokenBalance(quote.tokenOut, recipientW),
      ]);
      preTokBal = bal;
      const buyTxs = freshQ.steps!.flatMap(extractRelayStepTxs);
      if (buyTxs.length !== 1) {
        throw new Error(`Relay ${this.chain} buy re-quote returned ${buyTxs.length} tx steps (expected 1)`);
      }
      const step = buyTxs[0]!;
      const stepValStr = step.value !== undefined && step.value !== null && String(step.value).length > 0 ? String(step.value) : undefined;
      swapTo = step.to;
      routerVal = BigInt(stepValStr ?? quote.amountInNative);
      swapData = step.data;
    }

    const mcData = encodeFunctionData({
      abi: MC_ABI,
      functionName: "aggregate3Value",
      args: [[
        { target: swapTo as `0x${string}`, allowFailure: false, value: routerVal, callData: swapData as `0x${string}` },
        { target: recipientW as `0x${string}`, allowFailure: false, value: dust, callData: "0x" },
      ]],
    });
    const totalValue = routerVal + dust;

    const txHash = await this.floatMutex.runExclusive("float", async () => {
      const [nonceHex, feeParams, estGasHex] = await Promise.all([
        this.rpc<string>("eth_getTransactionCount", [this.account.address, "pending"]),
        this.readGasFeeParams(),
        this.rpc<string>("eth_estimateGas", [
          { from: this.account.address, to: MC3, value: `0x${totalValue.toString(16)}`, data: mcData },
        ]),
      ]);
      const estGas = BigInt(estGasHex);
      const rawSigned = await this.account.signTransaction({
        type: "eip1559",
        chainId: this.chainId,
        nonce: Number(BigInt(nonceHex)),
        to: MC3 as `0x${string}`,
        value: totalValue,
        data: mcData,
        gas: (estGas * 130n) / 100n,
        maxFeePerGas: feeParams.maxFeePerGas,
        maxPriorityFeePerGas: feeParams.prio,
      });

      return this.sendRawTxSafe(rawSigned);
    });
    onBroadcast?.(txHash);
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
      this.readGasFeeParams(),
      this.chain === "bnb"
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
    } else if (this.chain === "bnb" && isFullExit) {
      const fullExitReserve = ((swapAndApproveGasWei + oneSweepGasWei) * 120n) / 100n + this.gasBufferWei;
      const rawReclaim =
        wBalWei > fullExitReserve + 10_000_000_000_000n ? wBalWei - fullExitReserve : 0n;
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

    let checks: Array<{ rpc: string; ok: boolean; blockNumber: number | null }> = [];
    for (let i = 0; i < req.signedPayload.signedTxsHex.length; i++) {
      const exp = pending.expectedSteps[i]!;
      if (pending.optionalFromIndex !== undefined && i >= pending.optionalFromIndex) {
        const wCurBal = BigInt(await this.rpc<string>("eth_getBalance", [pending.walletW, "latest"]));
        const needWei = exp.value + exp.gasLimit * exp.maxFeePerGas;
        if (wCurBal < needWei) {
          continue;
        }
      }
      const rawHex = req.signedPayload.signedTxsHex[i]!;
      const hash = await this.sendRawTxSafe(rawHex);
      hashes.push(hash);
      checks = await this.verifyFinality(hash);
      if (!checks.every((c) => c.ok)) throw new Error(`${this.chain} sell step ${hash} failed on-chain finality check`);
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
    }
    if (delta < pending.minOutWei) {
      throw new Error(`${this.chain} sell proceeds ${delta} below minOut ${pending.minOutWei}`);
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
