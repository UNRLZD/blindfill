import { useEffect, useState } from "react";
import type { AttestationReport } from "@unrlzd/blindfill";
import { evaluateLiveAttestation, type EvaluatedAttestation } from "../api.js";
import { type CheckId, type Report, inspect } from "./report.js";

const CHECK_FAILURE_REASON: Record<CheckId, string> = {
  chip: "Hardware signature chain failed Intel root check",
  closed: "Enclave reports debug mode enabled",
  code: "Running code or compose hash does not match pinned release",
  keys: "Quote report_data does not match solver TLS key, account, or float addresses",
};

export interface VerifiedAttestationState {
  readonly attEval: EvaluatedAttestation;
  readonly report: Report | null;
  /** True only when both pinned metadata and Intel-root quote cryptography passed. */
  readonly verified: boolean;
  /** True while async WebCrypto quote verification is still running for the current attestation. */
  readonly checking: boolean;
  readonly failedReason: string | null;
}

export function resolveAttestationCheck(
  attestation: AttestationReport | null | undefined,
  report: Report | null | undefined,
  pending: boolean,
): VerifiedAttestationState {
  const attEval = evaluateLiveAttestation(attestation);
  if (!attestation) {
    return { attEval, report: null, verified: false, checking: false, failedReason: null };
  }
  if (attestation.mode === "phase1-non-tee") {
    return {
      attEval,
      report: null,
      verified: false,
      checking: false,
      failedReason: "Phase 1 non-TEE preview mode",
    };
  }
  if (!attEval.verified) {
    return {
      attEval,
      report: report ?? null,
      verified: false,
      checking: false,
      failedReason: attEval.check?.reason ?? "Pinned attestation check failed",
    };
  }
  if (pending || report === undefined) {
    return { attEval, report: null, verified: false, checking: true, failedReason: null };
  }
  if (!report) {
    return {
      attEval,
      report: null,
      verified: false,
      checking: false,
      failedReason: "Hardware quote could not be parsed or verified",
    };
  }
  const failedId = (["chip", "closed", "code", "keys"] as const).find((id) => !report.ok[id]);
  if (failedId) {
    return {
      attEval,
      report,
      verified: false,
      checking: false,
      failedReason: CHECK_FAILURE_REASON[failedId],
    };
  }
  return { attEval, report, verified: true, checking: false, failedReason: null };
}

export function useVerifiedAttestation(
  attestation: AttestationReport | null | undefined,
): VerifiedAttestationState {
  const [state, setState] = useState<{
    readonly source: AttestationReport | null | undefined;
    readonly report: Report | null;
  } | null>(null);

  useEffect(() => {
    if (!attestation || attestation.mode !== "phase2-intel-tdx") {
      setState(null);
      return;
    }
    let live = true;
    inspect(attestation)
      .then((report) => {
        if (live) setState({ source: attestation, report });
      })
      .catch(() => {
        if (live) setState({ source: attestation, report: null });
      });
    return () => {
      live = false;
    };
  }, [attestation]);

  const currentMatched = Boolean(state && state.source === attestation);
  const pending = Boolean(attestation && attestation.mode === "phase2-intel-tdx" && !currentMatched);
  return resolveAttestationCheck(attestation, currentMatched ? state!.report : undefined, pending);
}
