import type {
  AttestationReport,
  ChainId,
  FeeBreakdownSummary,
  SolverFillRequest,
  SolverFillResponse,
  SolverQuoteRequest,
  SolverQuoteResponse,
} from "../types.js";

export const BLINDFILL_PROTOCOL_VERSION = "v1";

export interface SellPrepareRequest {
  readonly chain: ChainId;
  readonly tokenAddress: string;
  readonly amountIn: string;
  readonly walletAddressW: string;
  readonly walletPublicKeyW?: string;
  readonly slippageBps: number;
  readonly userFarId: string;
}

export interface SellPrepareResponse {
  readonly quoteId: string;
  readonly chain: ChainId;
  readonly expectedOut: string;
  readonly minAmountOut: string;
  readonly expectedOutUsd: number;
  readonly solverChainAddress: string;
  readonly expiresAtMs: number;
  readonly feeBreakdown?: FeeBreakdownSummary;
  /** Solana: base64 VersionedTransaction built by Solver; NEAR: NEP-366 actions payload; EVM: unsigned steps. */
  readonly signingPayload:
    | { readonly kind: "solana-vtx"; readonly txBase64: string }
    | {
        readonly kind: "near-delegate";
        readonly receiverId: string;
        readonly nonce: string;
        readonly maxBlockHeight: string;
        readonly actions: readonly {
          readonly methodName: string;
          readonly argsJson: string;
          readonly gas: string;
          readonly deposit: string;
        }[];
      }
    | {
        readonly kind: "evm-steps";
        readonly chainId: number;
        readonly steps: readonly {
          readonly stepId: string;
          readonly to: string;
          readonly value: string;
          readonly data: string;
          readonly nonce: number;
          readonly gasLimit: string;
          readonly maxFeePerGas: string;
          readonly maxPriorityFeePerGas: string;
        }[];
      };
}

export interface SellSubmitRequest {
  readonly quoteId: string;
  readonly chain: ChainId;
  readonly userFarId: string;
  readonly walletAddressW: string;
  readonly signedPayload:
    | { readonly kind: "solana-vtx"; readonly signedTxBase64: string }
    | {
        readonly kind: "near-delegate";
        readonly delegateActionBase64: string;
        readonly signature: string;
      }
    | { readonly kind: "evm-steps"; readonly signedTxsHex: readonly string[] };
}

export interface BlindFillSolverTransport {
  quote(req: SolverQuoteRequest): Promise<SolverQuoteResponse>;
  fill(req: SolverFillRequest): Promise<SolverFillResponse>;
  prepareSell(req: SellPrepareRequest): Promise<SellPrepareResponse>;
  submitSell(req: SellSubmitRequest): Promise<SolverFillResponse>;
  getAttestation(): Promise<AttestationReport>;
}
