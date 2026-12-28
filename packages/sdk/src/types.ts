export const SUPPORTED_CHAINS = ["near", "solana", "base", "robinhood", "bnb"] as const;

export type ChainId = (typeof SUPPORTED_CHAINS)[number];

export type RailId = "confidential-intents" | "solana-privacy-rings" | "privacy-pools-v2";

export interface RailAccount {
  readonly accountId: string;
  readonly publicKey: string;
  readonly standard: "raw_ed25519";
}

export interface TokenBalance {
  readonly tokenId: string;
  readonly symbol?: string;
  readonly available: string;
  readonly decimals?: number;
  readonly source: "private" | "public";
}

export interface DepositRequest {
  readonly account: RailAccount;
  readonly originAsset: string;
  readonly destinationAsset: string;
  readonly amount: string;
  readonly refundTo?: string;
  readonly refundType?: "ORIGIN_CHAIN" | "CONFIDENTIAL_INTENTS";
  readonly swapType?: "EXACT_INPUT" | "FLEX_INPUT";
  readonly depositMode?: "SIMPLE" | "MEMO";
  readonly slippageBps?: number;
}

export interface DepositInstructions {
  readonly depositAddress: string;
  readonly depositMemo?: string;
  readonly amountIn: string;
  readonly expectedOut: string;
  readonly minAmountOut: string;
  readonly timeEstimateSec: number;
  readonly expiresAt?: string;
}

export interface UnsignedWithdrawIntent {
  readonly quoteId: string;
  readonly depositAddress: string;
  readonly payload: string;
  readonly amountIn: string;
  readonly expectedOut: string;
  readonly minAmountOut: string;
  readonly timeEstimateSec: number;
  readonly expiresAt?: string;
}

export interface RailStatusSnapshot {
  readonly status: "PENDING_DEPOSIT" | "KNOWN_DEPOSIT_TX" | "PROCESSING" | "SUCCESS" | "REFUNDED" | "FAILED" | string;
  readonly intentHash?: string;
  readonly destinationTxHashes: readonly string[];
  readonly amountIn?: string;
  readonly amountOut?: string;
  readonly amountInFormatted?: string;
  readonly amountOutFormatted?: string;
  readonly updatedAt?: string;
}

export interface RailTokenInfo {
  readonly assetId: string;
  readonly symbol: string;
  readonly decimals: number;
  readonly blockchain: string;
  readonly contractAddress?: string;
  readonly price?: number;
  readonly [key: string]: unknown;
}

export interface PrivatePaymentRequest {
  readonly from: RailAccount;
  readonly toFarAccountId: string;
  readonly assetId: string;
  readonly amount: string;
  readonly slippageBps?: number;
  readonly dry?: boolean;
}

export interface UnsignedPrivatePayment {
  readonly quoteId: string;
  readonly depositAddress: string;
  readonly verifyingContract: "intents.far";
  readonly payload: string;
  readonly amountIn: string;
  readonly amountOut: string;
  readonly minAmountOut: string;
  readonly amountInUsd: string;
  readonly amountOutUsd: string;
  readonly quoteMs: number;
  readonly generateMs: number;
}

export interface SignedFarIntent {
  readonly standard: "raw_ed25519";
  readonly payload: string;
  readonly public_key: string;
  readonly signature: string;
}

export interface WithdrawRequest {
  readonly from: RailAccount;
  readonly originAsset: string;
  readonly destinationAsset: string;
  readonly amount: string;
  readonly recipientAddress: string;
  readonly slippageBps?: number;
  readonly signIntent: (payload: string) => Promise<SignedFarIntent> | SignedFarIntent;
}

export interface TxReceipt {
  readonly status: "SUCCESS" | "REFUNDED" | "FAILED";
  readonly intentHash?: string;
  readonly destinationTxHashes: readonly string[];
  readonly amountIn?: string;
  readonly amountOut?: string;
  readonly settlementMs: number;
}

export interface TraceStep {
  readonly step: string;
  readonly label: string;
  readonly ms: number;
  readonly detail?: string;
  readonly txHash?: string;
  readonly explorerUrl?: string;
}

export interface RefundableOverhead {
  readonly nativeAmount: string;
  readonly nativeSymbol: string;
  readonly usdEstimate: number;
  readonly description: string;
}

export interface SolverQuoteRequest {
  readonly chain: ChainId;
  readonly side: "buy" | "sell";
  readonly tokenIn: string;
  readonly tokenOut: string;
  /** Net swap amount in 6-decimal USDC micro-units. Provide either `amountIn` or `payTotal`. */
  readonly amountIn?: string;
  /** Exact total 6-decimal USDC micro-units leaving user balance (includes fee + refundable overhead). */
  readonly payTotal?: string;
  readonly slippageBps: number;
  readonly userFarId?: string;
  readonly builderCode?: string;
  readonly builderFeeBps?: number;
}

export interface FeeBreakdownSummary {
  readonly mode: "terminal" | "partner_sdk" | "demo";
  readonly isDiscounted: boolean;
  readonly headlineFeeBps: number;
  readonly totalFeeBps: number;
  readonly protocolFeeBps: number;
  readonly terminalFeeBps: number;
  readonly kolShareBps: number;
  readonly partnerMarkupBps: number;
  readonly totalFeeUsd: number;
}

export interface InstantLimits {
  readonly maxInstantBuyUsd: Readonly<Record<ChainId, number>>;
  readonly maxInstantSellUsd: number;
}

export interface SolverQuoteResponse {
  readonly quoteId: string;
  readonly chain: ChainId;
  readonly side: "buy" | "sell";
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly solverFarId: string;
  readonly solverChainAddress: string;
  readonly payAsset: string;
  readonly payAmount: string;
  readonly payAmountUsd: number;
  readonly depositAddress?: string;
  readonly unsignedPaymentPayload?: string;
  readonly expectedOut: string;
  readonly minAmountOut: string;
  readonly expectedOutUsd: number;
  readonly solverSpreadBps: number;
  readonly builderFeeBps: number;
  readonly refundableOverhead: RefundableOverhead;
  readonly gasIncluded: boolean;
  readonly expiresAtMs: number;
  readonly teeAttestationHash?: string;
  readonly demoCapped?: boolean;
  readonly feeBreakdown?: FeeBreakdownSummary;
}

export interface SolverFillRequest {
  readonly quoteId: string;
  readonly recipientW: string;
  readonly signedPaymentIntent?: SignedFarIntent;
  readonly depositAddress?: string;
  readonly signedSellTxs?: readonly string[];
  readonly userFarId?: string;
}

export interface SolverFillResponse {
  readonly fillId: string;
  readonly status: "FILLED" | "REFUNDED" | "FAILED";
  readonly chain: ChainId;
  readonly txHash: string;
  readonly additionalTxHashes?: readonly string[];
  readonly explorerUrl: string;
  readonly deliveredAmount: string;
  readonly gasDustWei?: string;
  readonly settlementMs: number;
  readonly solverChainAddress: string;
  readonly recipientW: string;
  readonly creditedIntentHash?: string;
  readonly creditedUsd?: number;
  readonly creditStatus?: "settled" | "settling";
  readonly traceSteps: readonly TraceStep[];
}

export type FillEvent =
  | { readonly state: "INTENT_SUBMITTED" | "PAID" | "BUY_STARTED"; readonly at: number }
  | { readonly state: "BUY_BROADCAST"; readonly txHash: string; readonly at: number }
  | { readonly state: "FILLED"; readonly fill: SolverFillResponse; readonly at: number }
  | { readonly state: "CREDIT_SETTLED"; readonly creditedIntentHash?: string; readonly creditedUsd?: number; readonly at: number }
  | { readonly state: "REFUND_SUBMITTED" | "REFUNDED"; readonly code?: string; readonly at: number }
  | { readonly state: "FAILED"; readonly code?: string; readonly at: number }
  | { readonly state: "UNCERTAIN"; readonly txHash: string | null; readonly at: number };

export interface FillStatusSnapshot {
  readonly quoteId: string;
  readonly state: FillEvent["state"];
  readonly events: readonly FillEvent[];
  readonly fill?: SolverFillResponse;
  readonly updatedAtMs: number;
}

export interface AttestationReport {
  readonly mode: "phase1-non-tee" | "phase2-intel-tdx";
  readonly teeVerified: boolean;
  readonly measurementSha384: string | null;
  readonly reportDataHex: string | null;
  readonly tlsPubkeySha256: string | null;
  readonly rawQuoteHex?: string | null;
  readonly appId?: string | null;
  readonly composeHash?: string | null;
  readonly verificationUrl?: string | null;
  readonly rtmrs?: Readonly<Record<string, string>> | null;
  readonly solverFarId: string;
  readonly chainAddresses: Readonly<Record<ChainId, string>>;
  readonly disclosure: string;
}

export interface BuilderConfig {
  readonly builderCode: string;
  readonly builderFeeBps?: number;
}
