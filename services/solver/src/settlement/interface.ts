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

/** Pluggable settlement rail transport (Gear 1: 1Click HTTP -> Gear 2: Solver Bus WS). */
export interface PreparedPaymentIntent {
  readonly quoteId: string;
  readonly depositAddress: string;
  readonly unsignedPayload: string;
  readonly amountIn: string;
}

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
    options: { readonly timeoutMs: number; readonly allowOptimisticDemoAck?: boolean },
  ): Promise<FinalizedPayment>;
  creditUserPrivateBalance(
    userFarId: string,
    assetId: string,
    amount: bigint,
    onBeforeSubmit?: (refundDepositAddress: string) => void,
  ): Promise<FinalizedPayment>;
}
