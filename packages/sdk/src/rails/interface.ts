import type {
  ChainId,
  DepositInstructions,
  DepositRequest,
  PrivatePaymentRequest,
  RailAccount,
  RailId,
  TokenBalance,
  TxReceipt,
  UnsignedPrivatePayment,
  WithdrawRequest,
} from "../types.js";

/** Pluggable privacy rail contract (NEAR Confidential Intents, Helius SPR, 0xbow ASP). */
export interface PrivacyRail {
  readonly id: RailId;
  readonly supportedChains: readonly ChainId[];
  getPrivateBalance(account: RailAccount): Promise<readonly TokenBalance[]>;
  getDepositInstructions(req: DepositRequest): Promise<DepositInstructions>;
  createPaymentIntent(req: PrivatePaymentRequest): Promise<UnsignedPrivatePayment>;
  withdrawToAddress(req: WithdrawRequest): Promise<TxReceipt>;
}
