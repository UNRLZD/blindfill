import type { SignedFarIntent } from "@unrlzd/blindfill";
import type { FinalizedPayment, SettlementSubmitResult, SettlementTransport } from "./interface.js";

/**
 * Gear 2 SettlementTransport (`solver-bus-ws`, ~200 ms PBFT finality on NEAR Private Shard).
 * Activated in Phase 2 via 1-module config swap once `partners.near-intents.org`
 * approves UNRLZD's Confidential Solver Slot (`TEE_ENABLED=true`).
 */
export class SolverBusWsTransport implements SettlementTransport {
  readonly mode = "solver-bus-ws" as const;

  constructor(
    readonly wsUrl = "wss://solver-relay-v2.chaindefuser.com/ws",
    readonly partnerJwt = "",
  ) {}

  async submitUserPayment(_signedIntent: SignedFarIntent): Promise<SettlementSubmitResult> {
    throw new Error(`SolverBusWsTransport (${this.wsUrl}) activates in Phase 2 after Confidential Solver Slot approval`);
  }

  async waitForFinality(): Promise<FinalizedPayment> {
    throw new Error("SolverBusWsTransport awaits Phase 2 activation");
  }

  async creditUserPrivateBalance(): Promise<FinalizedPayment> {
    throw new Error("SolverBusWsTransport awaits Phase 2 activation");
  }
}
