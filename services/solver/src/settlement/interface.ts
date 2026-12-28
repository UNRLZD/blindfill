import type { SignedFarIntent } from "@unrlzd/blindfill";

export interface SettlementSubmitResult {
  readonly intentId: string;
  readonly ackMs: number;
}

export interface FinalizedPayment {
  readonly intentId: string;
  readonly status: "SUCCESS" | "REFUNDED" | "FAILED";
  readonly settlementMs: number;
  readonly amountIn: string;
  readonly amountOut: string;
}

export interface PreparedPaymentIntent {
  readonly quoteId: string;
  readonly depositAddress: string;
  readonly unsignedPayload: string;
  readonly amountIn: string;
}

export interface SubmittedPrivateCredit {
  readonly intentId: string;
  readonly depositAddress: string;
  readonly ackMs: number;
  readonly waitForFinality: () => Promise<FinalizedPayment>;
}

/** Pluggable settlement rail transport (1Click CONFIDENTIAL_INTENTS HTTP). */
export interface SettlementTransport {
  readonly mode: "oneclick-far-http" | "solver-bus-ws";
  preparePaymentForQuote?(req: {
    readonly userFarId: string;
    readonly assetId: string;
    readonly amount: string;
  }): Promise<PreparedPaymentIntent>;
  submitUserPayment(signedIntent: SignedFarIntent, depositAddress: string): Promise<SettlementSubmitResult>;
  waitForFinality(
    intentId: string,
    depositAddress: string,
    options: { readonly timeoutMs: number; readonly allowOptimisticDemoAck?: false },
  ): Promise<FinalizedPayment>;
  creditUserPrivateBalance(
    userFarId: string,
    assetId: string,
    amount: bigint,
    onBeforeSubmit?: (refundDepositAddress: string) => void,
  ): Promise<FinalizedPayment>;
  /**
   * Fast-ACK sell credit: prepares, signs, journals via `onBeforeSubmit`, and submits to `/v0/submit-intent`,
   * returning immediately on ACK with a background `waitForFinality()` handle so sell responses don't block 1.5–2.5 s.
   */
  submitUserPrivateCredit?(
    userFarId: string,
    assetId: string,
    amount: bigint,
    onBeforeSubmit?: (refundDepositAddress: string) => void,
  ): Promise<SubmittedPrivateCredit>;
}
