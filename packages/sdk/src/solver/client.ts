import { sha256, bytesToHex, concatBytes, utf8ToBytes } from "../encoding.js";
import {
  SUPPORTED_CHAINS,
  type AttestationReport,
  type BuilderConfig,
  type ChainId,
  type FillEvent,
  type FillStatusSnapshot,
  type SolverFillRequest,
  type SolverFillResponse,
  type SolverQuoteRequest,
  type SolverQuoteResponse,
} from "../types.js";
import type {
  BlindFillSolverTransport,
  SellPrepareRequest,
  SellPrepareResponse,
  SellSubmitRequest,
} from "./protocol.js";

export interface IndependentPriceOracle {
  /** Returns independent USD value of `amount` units of `token` on `chain`, or null if unavailable. */
  getReferenceUsd(chain: ChainId, token: string, amount: string): Promise<number | null>;
}

export interface BlindFillClientOptions {
  readonly solverUrl: string;
  readonly builder?: BuilderConfig;
  /** Maximum allowed deviation (bps) between Solver quote and independent 1-op market read (default 800 = 8%). */
  readonly maxPriceDeviationBps?: number;
  /** Optional Phase 2 Intel TDX measurement allowlist (empty = Phase 1 POC non-TEE permitted). */
  readonly pinnedMeasurements?: readonly string[];
  readonly requireTeeAttestation?: boolean;
  /** Mandatory hardware DCAP verifier when `requireTeeAttestation` is true. */
  readonly tdxQuoteVerifier?: (report: AttestationReport) => Promise<boolean> | boolean;
  readonly priceOracle?: IndependentPriceOracle;
  readonly demoToken?: string;
  readonly betaToken?: string;
  readonly fetchFn?: typeof fetch;
}

/**
 * Verifies structural field binding inside an Intel TDX attestation report:
 * `SHA256(TLS_pubkey || solverFarId || chain_addresses)` matches `report_data` and MRTD is pinned.
 * Callers requiring hardware authenticity MUST pair this with a DCAP `tdxQuoteVerifier`.
 */
export function verifyTdxAttestation(
  report: AttestationReport,
  pinnedMeasurements: readonly string[],
): { ok: boolean; reason?: string } {
  if (!report.teeVerified || report.mode !== "phase2-intel-tdx") {
    return { ok: false, reason: `Attestation mode is ${report.mode} (teeVerified=${report.teeVerified})` };
  }
  if (!report.measurementSha384 || !pinnedMeasurements.includes(report.measurementSha384)) {
    return { ok: false, reason: "TEE measurement not in pinned allowlist" };
  }
  if (!report.tlsPubkeySha256 || !report.reportDataHex) {
    return { ok: false, reason: "Missing TLS pubkey binding or report_data" };
  }
  const canonicalAddrs = SUPPORTED_CHAINS
    .map((c) => `${c}:${report.chainAddresses[c] ?? ""}`)
    .join("|");
  const expected = bytesToHex(
    sha256(concatBytes(utf8ToBytes(report.tlsPubkeySha256), utf8ToBytes(report.solverFarId), utf8ToBytes(canonicalAddrs))),
  );
  if (!report.reportDataHex.toLowerCase().startsWith(expected.toLowerCase())) {
    return { ok: false, reason: "TDX report_data key binding mismatch" };
  }
  return { ok: true };
}

export class SolverApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly stage?: string;

  constructor(message: string, opts: { readonly status: number; readonly code?: string; readonly stage?: string }) {
    super(message);
    this.name = "SolverApiError";
    this.status = opts.status;
    this.code = opts.code;
    this.stage = opts.stage;
  }
}

/**
 * Open BlindFill Solver HTTP client with built-in client-side 1-op price verification,
 * Builder Code fee attribution, and Phase 2 Intel TDX attestation checks.
 */
export class BlindFillClient implements BlindFillSolverTransport {
  private readonly solverUrl: string;
  private readonly builder?: BuilderConfig;
  private readonly maxPriceDeviationBps: number;
  private readonly pinnedMeasurements: readonly string[];
  private readonly requireTeeAttestation: boolean;
  private readonly tdxQuoteVerifier?: (report: AttestationReport) => Promise<boolean> | boolean;
  private readonly priceOracle?: IndependentPriceOracle;
  private readonly demoToken?: string;
  private readonly betaToken?: string;
  private readonly fetchFn: typeof fetch;
  private attestedReport: AttestationReport | null = null;

  constructor(opts: BlindFillClientOptions) {
    this.solverUrl = opts.solverUrl.replace(/\/$/, "");
    this.builder = opts.builder;
    this.maxPriceDeviationBps = opts.maxPriceDeviationBps ?? 800;
    this.pinnedMeasurements = opts.pinnedMeasurements ?? [];
    this.requireTeeAttestation = opts.requireTeeAttestation ?? false;
    this.tdxQuoteVerifier = opts.tdxQuoteVerifier;
    this.priceOracle = opts.priceOracle;
    this.demoToken = opts.demoToken;
    this.betaToken = opts.betaToken;
    this.fetchFn = opts.fetchFn ?? fetch.bind(globalThis);
  }

  private async ensureVerifiedAttestation(): Promise<AttestationReport | null> {
    if (!this.requireTeeAttestation) return null;
    if (this.attestedReport) return this.attestedReport;
    if (!this.tdxQuoteVerifier) {
      throw new Error("Refusing unverified TDX mode: tdxQuoteVerifier callback is required when requireTeeAttestation is enabled");
    }
    const att = await this.getAttestation();
    const chk = verifyTdxAttestation(att, this.pinnedMeasurements);
    if (!chk.ok) throw new Error(`Refusing unattested Solver: ${chk.reason}`);
    if (!(await this.tdxQuoteVerifier(att))) {
      throw new Error("Refusing Solver: hardware DCAP quote signature verification failed");
    }
    this.attestedReport = att;
    return att;
  }

  private async postJson<T>(path: string, body: unknown): Promise<T> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.demoToken) headers["x-demo-token"] = this.demoToken;
    if (this.betaToken) headers["x-beta-token"] = this.betaToken;
    const r = await this.fetchFn(`${this.solverUrl}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(45_000),
    });
    const text = await r.text();
    let j: T & { error?: string; code?: string; stage?: string };
    try {
      j = JSON.parse(text) as T & { error?: string; code?: string; stage?: string };
    } catch {
      throw new SolverApiError(`Solver ${path} HTTP ${r.status}: ${text.slice(0, 200)}`, { status: r.status });
    }
    if (!r.ok) {
      throw new SolverApiError(j.error ?? `Solver ${path} failed (${r.status})`, {
        status: r.status,
        code: typeof j.code === "string" ? j.code : undefined,
        stage: typeof j.stage === "string" ? j.stage : undefined,
      });
    }
    return j;
  }

  async getAttestation(): Promise<AttestationReport> {
    const r = await this.fetchFn(`${this.solverUrl}/v1/attestation`, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`Attestation HTTP ${r.status}`);
    return (await r.json()) as AttestationReport;
  }

  async quote(req: SolverQuoteRequest): Promise<SolverQuoteResponse> {
    const att = await this.ensureVerifiedAttestation();

    const withBuilder: SolverQuoteRequest = {
      ...req,
      builderCode: req.builderCode ?? this.builder?.builderCode,
      builderFeeBps: req.builderFeeBps ?? this.builder?.builderFeeBps,
    };
    const q = await this.postJson<SolverQuoteResponse>("/v1/quote", withBuilder);

    if (q.chain !== req.chain || q.side !== req.side || q.tokenIn !== req.tokenIn || q.tokenOut !== req.tokenOut) {
      throw new Error(`Solver quote field mismatch (${q.chain}/${q.side}/${q.tokenOut})`);
    }
    if (!/^[1-9]\d*$/.test(q.payAmount) || !/^[1-9]\d*$/.test(q.expectedOut) || !/^\d+$/.test(q.minAmountOut)) {
      throw new Error("Solver quote returned invalid integer amounts");
    }
    if (BigInt(q.minAmountOut) > BigInt(q.expectedOut)) {
      throw new Error("Solver quote minAmountOut exceeds expectedOut");
    }
    if (req.payTotal && /^[1-9]\d*$/.test(req.payTotal) && BigInt(q.payAmount) > BigInt(req.payTotal)) {
      throw new Error(`Solver quote payAmount ${q.payAmount} exceeds requested payTotal ${req.payTotal}`);
    }
    if (att) {
      if (q.solverFarId !== att.solverFarId || q.solverChainAddress !== att.chainAddresses[req.chain]) {
        throw new Error("Solver quote identity does not match attested TEE report");
      }
    }

    if (this.priceOracle) {
      const refPayUsd = await this.priceOracle.getReferenceUsd(req.chain, q.payAsset, q.payAmount);
      const refOutUsd = await this.priceOracle.getReferenceUsd(req.chain, req.tokenOut, q.expectedOut);
      if (
        refPayUsd === null || !Number.isFinite(refPayUsd) || refPayUsd <= 0 ||
        refOutUsd === null || !Number.isFinite(refOutUsd) || refOutUsd <= 0
      ) {
        throw new Error("Price oracle unavailable — refusing unverified Solver quote");
      }
      // Subtract only bounded protocol overhead (ATA rent / NEAR init / EVM sell dust) so tiny swaps verify fairly
      const maxKnownOverheadUsd: Record<ChainId, number> = { solana: 0.25, near: 0.12, base: 0.05, robinhood: 0.08, bnb: 0.25 };
      const trustedOverheadUsd = Math.min(Math.max(0, q.refundableOverhead?.usdEstimate ?? 0), maxKnownOverheadUsd[req.chain]);
      const netPayUsd = Math.max(1e-6, refPayUsd - trustedOverheadUsd);
      const devBps = Math.round(((netPayUsd - refOutUsd) / netPayUsd) * 10_000);
      if (devBps > this.maxPriceDeviationBps) {
        throw new Error(
          `Solver quote deviated ${devBps} bps from independent market price (net pay $${netPayUsd.toFixed(4)} vs out $${refOutUsd.toFixed(4)})`,
        );
      }
    }

    return q;
  }

  async fill(req: SolverFillRequest): Promise<SolverFillResponse> {
    const att = await this.ensureVerifiedAttestation();
    const res = await this.postJson<SolverFillResponse>("/v1/fill", req);
    if (res.recipientW !== req.recipientW) {
      throw new Error(`Solver fill recipient mismatch (${res.recipientW} != ${req.recipientW})`);
    }
    if (att && res.solverChainAddress !== att.chainAddresses[res.chain]) {
      throw new Error("Solver fill address does not match attested TEE report");
    }
    return res;
  }

  async prepareSell(req: SellPrepareRequest): Promise<SellPrepareResponse> {
    const att = await this.ensureVerifiedAttestation();
    const res = await this.postJson<SellPrepareResponse>("/v1/sell-prepare", req);
    if (att && res.solverChainAddress !== att.chainAddresses[res.chain]) {
      throw new Error("Solver prepareSell address does not match attested TEE report");
    }
    return res;
  }

  async submitSell(req: SellSubmitRequest): Promise<SolverFillResponse> {
    const att = await this.ensureVerifiedAttestation();
    const res = await this.postJson<SolverFillResponse>("/v1/sell-submit", req);
    if (att && res.solverChainAddress !== att.chainAddresses[res.chain]) {
      throw new Error("Solver submitSell address does not match attested TEE report");
    }
    return res;
  }

  private authHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.demoToken) headers["x-demo-token"] = this.demoToken;
    if (this.betaToken) headers["x-beta-token"] = this.betaToken;
    return headers;
  }

  async getFillStatus(quoteId: string): Promise<FillStatusSnapshot> {
    const r = await this.fetchFn(`${this.solverUrl}/v1/fills/${encodeURIComponent(quoteId)}`, {
      method: "GET",
      headers: this.authHeaders(),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await r.text();
    let j: FillStatusSnapshot & { error?: string; code?: string; stage?: string };
    try {
      j = JSON.parse(text) as FillStatusSnapshot & { error?: string; code?: string; stage?: string };
    } catch {
      throw new SolverApiError(`Solver /v1/fills HTTP ${r.status}: ${text.slice(0, 200)}`, { status: r.status });
    }
    if (!r.ok) {
      throw new SolverApiError(j.error ?? `Solver /v1/fills failed (${r.status})`, {
        status: r.status,
        code: typeof j.code === "string" ? j.code : undefined,
        stage: typeof j.stage === "string" ? j.stage : undefined,
      });
    }
    return j;
  }

  async subscribeFillEvents(
    quoteId: string,
    onEvent: (ev: FillEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const r = await this.fetchFn(`${this.solverUrl}/v1/fills/${encodeURIComponent(quoteId)}/events`, {
      method: "GET",
      headers: { ...this.authHeaders(), accept: "text/event-stream" },
      signal,
    });
    if (!r.ok) {
      const text = await r.text().catch(() => "");
      throw new SolverApiError(text.slice(0, 200) || `Fill SSE failed (${r.status})`, { status: r.status });
    }
    if (!r.body) return;
    const reader = r.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sepIdx = buffer.indexOf("\n\n");
        while (sepIdx >= 0) {
          const chunk = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          for (const line of chunk.split("\n")) {
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (!payload) continue;
            try {
              onEvent(JSON.parse(payload) as FillEvent);
            } catch {
              // Ignore malformed heartbeat/comment lines
            }
          }
          sepIdx = buffer.indexOf("\n\n");
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
}
