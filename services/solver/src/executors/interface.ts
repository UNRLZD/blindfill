import type { ChainId, RefundableOverhead } from "@unrlzd/blindfill";
import type { SellPrepareResponse, SellSubmitRequest } from "@unrlzd/blindfill";

export class BroadcastError extends Error {
  constructor(message: string, readonly broadcastTxHash: string) {
    super(message);
    this.name = "BroadcastError";
  }
}

export interface BuyQuoteResult {
  readonly chain: ChainId;
  readonly tokenOut: string;
  readonly amountInNative: string;
  readonly amountInUsd: number;
  readonly expectedOut: string;
  readonly minAmountOut: string;
  readonly expectedOutUsd: number;
  readonly slippageBps: number;
  readonly refundableOverhead: RefundableOverhead;
  readonly solverChainAddress: string;
  readonly rawContext: unknown;
}

export interface ExecutedBuyResult {
  readonly txHash: string;
  readonly additionalTxHashes?: readonly string[];
  readonly deliveredAmount: string;
  readonly gasDustWei?: string;
  readonly explorerUrl: string;
  readonly chainMs: number;
  readonly rpcChecks: readonly { readonly rpc: string; readonly ok: boolean }[];
}

export interface ExecutedSellResult {
  readonly txHash: string;
  readonly additionalTxHashes?: readonly string[];
  readonly walletAddressW: string;
  readonly tokenAddress: string;
  readonly soldAmount: string;
  readonly proceedsNative: string;
  readonly proceedsUsd: number;
  readonly rentReclaimedNative?: string;
  readonly explorerUrl: string;
  readonly chainMs: number;
  readonly rpcChecks: readonly { readonly rpc: string; readonly ok: boolean }[];
}

export interface PreparedBuyStorage {
  readonly txHashes: readonly string[];
  readonly recipientRegistered: boolean;
  readonly floatRegistered: boolean;
  readonly storageSubmitted?: boolean;
  readonly wrapBufferReady?: boolean;
  /** Optional chain-specific pre-staged execution payload prepared strictly read-only during intents.far finality. */
  readonly prestaged?: unknown;
}

export interface ChainExecutor {
  readonly chain: ChainId;
  getSolverAddress(): string;
  getFloatBalance(): Promise<bigint>;
  sendNativeToDeposit?(depositAddress: string, amountRaw: bigint): Promise<{ txHash: string }>;
  quoteBuy(tokenAddress: string, usdAmount: number, slippageBps: number, tokenUsdPrice: number): Promise<BuyQuoteResult>;
  prepareBuyStorage?(quote: BuyQuoteResult, recipientW: string): Promise<PreparedBuyStorage>;
  executeBuy(
    quote: BuyQuoteResult,
    recipientW: string,
    preparedStorage?: PreparedBuyStorage,
    onBroadcast?: (txHash: string) => void,
  ): Promise<ExecutedBuyResult>;
  prepareSell(req: {
    readonly quoteId: string;
    readonly tokenAddress: string;
    readonly amountIn: string;
    readonly walletAddressW: string;
    readonly walletPublicKeyW?: string;
    readonly slippageBps: number;
  }): Promise<SellPrepareResponse>;
  submitSell(req: SellSubmitRequest, onBroadcast?: (txHash: string) => void): Promise<ExecutedSellResult>;
}
