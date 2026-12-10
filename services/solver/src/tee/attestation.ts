import type { AttestationReport, ChainId } from "@unrlzd/blindfill";

/**
 * Generates the live `/v1/attestation` payload.
 * Phase 1 honestly discloses non-TEE POC mode; Phase 2 plugs in Intel TDX (`dstack`)
 * with `SHA256(TLS_pubkey || solverFarId || chain_addresses)` inside `report_data`.
 */
export function buildAttestationReport(opts: {
  readonly mode: "phase1-non-tee" | "phase2-intel-tdx";
  readonly solverFarId: string;
  readonly chainAddresses: Readonly<Record<ChainId, string>>;
  readonly measurementSha384?: string | null;
  readonly reportDataHex?: string | null;
  readonly tlsPubkeySha256?: string | null;
  readonly rawQuoteHex?: string | null;
  readonly appId?: string | null;
  readonly composeHash?: string | null;
  readonly verificationUrl?: string | null;
  readonly rtmrs?: Readonly<Record<string, string>> | null;
  readonly disclosure?: string;
}): AttestationReport {
  if (opts.mode === "phase2-intel-tdx") {
    return {
      mode: "phase2-intel-tdx",
      teeVerified: Boolean(opts.measurementSha384 && opts.reportDataHex),
      measurementSha384: opts.measurementSha384 ?? null,
      reportDataHex: opts.reportDataHex ?? null,
      tlsPubkeySha256: opts.tlsPubkeySha256 ?? null,
      rawQuoteHex: opts.rawQuoteHex ?? null,
      appId: opts.appId ?? null,
      composeHash: opts.composeHash ?? null,
      verificationUrl: opts.verificationUrl ?? null,
      rtmrs: opts.rtmrs ?? null,
      solverFarId: opts.solverFarId,
      chainAddresses: opts.chainAddresses,
      disclosure:
        opts.disclosure ??
        "Attested Intel TDX enclave (Phala dstack); zero mapping logs between userFarId and W.",
    };
  }
  return {
    mode: "phase1-non-tee",
    teeVerified: false,
    measurementSha384: null,
    reportDataHex: null,
    tlsPubkeySha256: null,
    solverFarId: opts.solverFarId,
    chainAddresses: opts.chainAddresses,
    disclosure:
      opts.disclosure ??
      "Phase 1 POC Mode (non-TEE): UNRLZD operator host holds only bounded ~$200 working float; browser uses disposable <=$10 per-invite roots. Phase 2 moves Solver into pinned Intel TDX TEE.",
  };
}
