import { createHash, X509Certificate } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { DstackClientV0 } from "@phala/dstack-sdk";
import { SUPPORTED_CHAINS, type AttestationReport, type ChainId } from "@unrlzd/blindfill";
import { buildAttestationReport } from "./attestation.js";

const DEFAULT_DSTACK_SOCKET = "/var/run/dstack.sock";
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_RPC_TIMEOUT_MS = 5_000;
const DEFAULT_ERROR_CACHE_TTL_MS = 10_000;
const TDX_QUOTE_V4_VERSION = 4;
const TDX_QUOTE_TEE_TYPE = 0x00000081;
const TDX_QUOTE_V4_MIN_BYTES = 632;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export interface DstackTcbInfoLike {
  readonly mrtd?: string | null;
  readonly rtmr0?: string | null;
  readonly rtmr1?: string | null;
  readonly rtmr2?: string | null;
  readonly rtmr3?: string | null;
  readonly compose_hash?: string | null;
}

export interface DstackInfoResponseLike {
  readonly app_id?: string | Uint8Array | null;
  readonly compose_hash?: string | Uint8Array | null;
  readonly tcb_info?: string | DstackTcbInfoLike | null;
  readonly app_cert?: string | null;
}

export interface DstackQuoteResponseLike {
  readonly quote: string;
  readonly event_log?: string;
  readonly report_data?: string;
  readonly vm_config?: string;
}

export interface DstackClientLike {
  getQuote(reportData: string | Buffer | Uint8Array): Promise<DstackQuoteResponseLike>;
  info(): Promise<DstackInfoResponseLike>;
}

export interface ParsedTdxQuoteV4 {
  readonly version: number;
  readonly teeType: number;
  readonly mrtd: string;
  readonly rtmr0: string;
  readonly rtmr1: string;
  readonly rtmr2: string;
  readonly rtmr3: string;
  readonly reportData: string;
}

export interface DstackAttestationProviderOptions {
  readonly socketPath?: string;
  readonly simulatorEndpoint?: string;
  readonly tlsCertPath?: string;
  readonly tlsPubkeySha256?: string;
  readonly cacheTtlMs?: number;
  readonly rpcTimeoutMs?: number;
  readonly errorCacheTtlMs?: number;
  readonly client?: DstackClientLike;
  readonly env?: Record<string, string | undefined>;
  readonly now?: () => number;
}

export interface AttestationRequestParams {
  readonly solverFarId: string;
  readonly chainAddresses: Readonly<Record<ChainId, string>>;
}

function normalizeHex(value: string | Uint8Array | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) {
    return value.length > 0 ? Buffer.from(value).toString("hex").toLowerCase() : null;
  }
  const stripped = value.trim().replace(/^0x/i, "").toLowerCase();
  return stripped.length > 0 ? stripped : null;
}

function parseTcbInfo(raw: string | DstackTcbInfoLike | null | undefined): DstackTcbInfoLike | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as DstackTcbInfoLike)
        : null;
    } catch {
      return null;
    }
  }
  return typeof raw === "object" ? raw : null;
}

function canonicalChainAddresses(chainAddresses: Readonly<Record<ChainId, string>>): string {
  return SUPPORTED_CHAINS
    .map((c) => `${c}:${chainAddresses[c] ?? ""}`)
    .join("|");
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`dstack ${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Computes the 32-byte SHA-256 report_data digest matching `@unrlzd/blindfill`'s `verifyTdxAttestation`:
 * `SHA256(utf8(tlsPubkeySha256) || utf8(solverFarId) || utf8("near:<near>|solana:<sol>|base:<base>|robinhood:<hood>|bnb:<bnb>"))`.
 */
export function computeReportDataHex(
  tlsPubkeySha256: string,
  solverFarId: string,
  chainAddresses: Readonly<Record<ChainId, string>>,
): string {
  return createHash("sha256")
    .update(tlsPubkeySha256, "utf8")
    .update(solverFarId, "utf8")
    .update(canonicalChainAddresses(chainAddresses), "utf8")
    .digest("hex");
}

/**
 * Extracts the SHA-256 digest of the leaf certificate's DER-encoded SubjectPublicKeyInfo (SPKI)
 * from a PEM certificate or PEM fullchain bundle.
 */
export function extractSpkiSha256FromPem(certPem: string): string {
  const trimmed = certPem.trim();
  if (!trimmed) {
    throw new Error("Empty TLS certificate PEM");
  }
  const cert = new X509Certificate(trimmed);
  const spkiDer = cert.publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(spkiDer).digest("hex");
}

/**
 * Parses MRTD, RTMR0..3, and 64-byte report_data directly from an Intel TDX DCAP Quote v4 binary.
 * Returns null if the buffer is not a valid TDX Quote v4 (version=4, tee_type=0x00000081).
 */
export function parseTdxQuoteV4(quoteHex: string): ParsedTdxQuoteV4 | null {
  const clean = normalizeHex(quoteHex);
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-f]+$/.test(clean)) return null;
  const quoteBytes = Buffer.from(clean, "hex");
  if (quoteBytes.length < TDX_QUOTE_V4_MIN_BYTES) return null;
  const version = quoteBytes.readUInt16LE(0);
  const teeType = quoteBytes.readUInt32LE(4);
  if (version !== TDX_QUOTE_V4_VERSION || teeType !== TDX_QUOTE_TEE_TYPE) return null;
  return {
    version,
    teeType,
    mrtd: quoteBytes.subarray(184, 232).toString("hex"),
    rtmr0: quoteBytes.subarray(376, 424).toString("hex"),
    rtmr1: quoteBytes.subarray(424, 472).toString("hex"),
    rtmr2: quoteBytes.subarray(472, 520).toString("hex"),
    rtmr3: quoteBytes.subarray(520, 568).toString("hex"),
    reportData: quoteBytes.subarray(568, 632).toString("hex"),
  };
}

interface CachedEntry {
  readonly cacheKey: string;
  readonly expiresAtMs: number;
  readonly report: AttestationReport;
}

interface NegativeCacheEntry {
  readonly cacheKey: string;
  readonly expiresAtMs: number;
  readonly error: Error;
}

/**
 * Live Intel TDX attestation provider backed by Phala Cloud `dstack` (`/var/run/dstack.sock`).
 * Automatically falls back to honest `phase1-non-tee` outside a TDX CVM, extracts MRTD and RTMRs
 * from the hardware-signed TDX Quote v4 first, tracks `TLS_CERT_PATH` file mtime/size/inode for
 * seamless cert renewal re-quoting, enforces a 5s RPC timeout, and caches quotes (5m) / errors (10s).
 */
export class DstackAttestationProvider {
  private readonly socketPathOpt?: string;
  private readonly simulatorEndpointOpt?: string;
  private readonly tlsCertPathOpt?: string;
  private readonly tlsPubkeySha256Opt?: string;
  private readonly cacheTtlMs: number;
  private readonly rpcTimeoutMs: number;
  private readonly errorCacheTtlMs: number;
  private readonly injectedClient?: DstackClientLike;
  private readonly env: Record<string, string | undefined>;
  private readonly now: () => number;

  private resolvedClient: { endpoint: string; client: DstackClientLike } | null = null;
  private cache: CachedEntry | null = null;
  private errorCache: NegativeCacheEntry | null = null;
  private inFlight: { cacheKey: string; promise: Promise<AttestationReport> } | null = null;

  constructor(opts: DstackAttestationProviderOptions = {}) {
    this.socketPathOpt = opts.socketPath;
    this.simulatorEndpointOpt = opts.simulatorEndpoint;
    this.tlsCertPathOpt = opts.tlsCertPath;
    this.tlsPubkeySha256Opt = opts.tlsPubkeySha256;
    this.cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.rpcTimeoutMs = opts.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.errorCacheTtlMs = opts.errorCacheTtlMs ?? DEFAULT_ERROR_CACHE_TTL_MS;
    this.injectedClient = opts.client;
    this.env = opts.env ?? process.env;
    this.now = opts.now ?? Date.now;
  }

  private resolveEndpoint(): string | null {
    if (this.injectedClient) return "injected";
    const sim = (this.simulatorEndpointOpt ?? this.env.DSTACK_SIMULATOR_ENDPOINT ?? "").trim();
    if (sim) {
      if (sim.startsWith("http://") || sim.startsWith("https://")) return sim;
      return existsSync(sim) ? sim : null;
    }
    const sock = (this.socketPathOpt ?? this.env.DSTACK_SOCKET_PATH ?? DEFAULT_DSTACK_SOCKET).trim();
    if (!sock) return null;
    return existsSync(sock) ? sock : null;
  }

  isAvailable(): boolean {
    return this.resolveEndpoint() !== null;
  }

  private getClient(endpoint: string): DstackClientLike {
    if (this.injectedClient) return this.injectedClient;
    if (this.resolvedClient && this.resolvedClient.endpoint === endpoint) {
      return this.resolvedClient.client;
    }
    const client: DstackClientLike = new DstackClientV0(endpoint, { timeoutMs: this.rpcTimeoutMs });
    this.resolvedClient = { endpoint, client };
    return client;
  }

  private inspectTlsCertPath(): { path: string | null; present: boolean; signature: string } {
    const path = (this.tlsCertPathOpt ?? this.env.TLS_CERT_PATH ?? "").trim();
    if (!path) return { path: null, present: false, signature: "none" };
    try {
      const st = statSync(path);
      if (st.isFile()) {
        return { path, present: true, signature: `${st.mtimeMs}:${st.size}:${st.ino}` };
      }
      return { path, present: false, signature: "not-file" };
    } catch {
      return { path, present: false, signature: "missing" };
    }
  }

  async getAttestation(params: AttestationRequestParams): Promise<AttestationReport> {
    const endpoint = this.resolveEndpoint();
    if (!endpoint) {
      return buildAttestationReport({
        mode: "phase1-non-tee",
        solverFarId: params.solverFarId,
        chainAddresses: params.chainAddresses,
      });
    }

    const certState = this.inspectTlsCertPath();
    const envTlsHash = normalizeHex(this.tlsPubkeySha256Opt ?? this.env.TLS_PUBKEY_SHA256) ?? "";
    const cacheKey = [
      endpoint,
      params.solverFarId,
      canonicalChainAddresses(params.chainAddresses),
      certState.signature,
      envTlsHash,
    ].join("|");

    const nowMs = this.now();
    if (this.cache && this.cache.cacheKey === cacheKey && nowMs < this.cache.expiresAtMs) {
      return this.cache.report;
    }

    if (this.errorCache && this.errorCache.cacheKey === cacheKey && nowMs < this.errorCache.expiresAtMs) {
      throw this.errorCache.error;
    }

    if (this.inFlight && this.inFlight.cacheKey === cacheKey) {
      return this.inFlight.promise;
    }

    const promise = this.fetchFreshReport(endpoint, params, certState, envTlsHash)
      .then((report) => {
        this.errorCache = null;
        this.cache = {
          cacheKey,
          expiresAtMs: this.now() + this.cacheTtlMs,
          report,
        };
        return report;
      })
      .catch((e: unknown) => {
        const err = e instanceof Error ? e : new Error(String(e));
        this.errorCache = {
          cacheKey,
          expiresAtMs: this.now() + this.errorCacheTtlMs,
          error: err,
        };
        throw err;
      })
      .finally(() => {
        if (this.inFlight?.promise === promise) {
          this.inFlight = null;
        }
      });

    this.inFlight = { cacheKey, promise };
    return promise;
  }

  private async fetchFreshReport(
    endpoint: string,
    params: AttestationRequestParams,
    certState: { path: string | null; present: boolean; signature: string },
    envTlsHash: string,
  ): Promise<AttestationReport> {
    const client = this.getClient(endpoint);

    let tlsPubkeySha256: string | null = null;
    let tlsBinding: "cert-file" | "env" | "enclave-app-cert" | null = null;

    if (certState.present && certState.path) {
      const pem = readFileSync(certState.path, "utf8");
      tlsPubkeySha256 = extractSpkiSha256FromPem(pem);
      tlsBinding = "cert-file";
    } else if (envTlsHash) {
      if (!SHA256_HEX_RE.test(envTlsHash)) {
        throw new Error("Invalid TLS_PUBKEY_SHA256: expected 64-character hex SHA-256 digest");
      }
      tlsPubkeySha256 = envTlsHash;
      tlsBinding = "env";
    }

    let info: DstackInfoResponseLike;
    let quoteRes: DstackQuoteResponseLike;
    let digest32Hex: string;

    if (tlsPubkeySha256 && tlsBinding) {
      digest32Hex = computeReportDataHex(tlsPubkeySha256, params.solverFarId, params.chainAddresses);
      [quoteRes, info] = await Promise.all([
        withTimeout(client.getQuote(Buffer.from(digest32Hex, "hex")), this.rpcTimeoutMs, "getQuote"),
        withTimeout(client.info(), this.rpcTimeoutMs, "info"),
      ]);
    } else {
      info = await withTimeout(client.info(), this.rpcTimeoutMs, "info");
      if (info.app_cert && info.app_cert.includes("BEGIN CERTIFICATE")) {
        tlsPubkeySha256 = extractSpkiSha256FromPem(info.app_cert);
        tlsBinding = "enclave-app-cert";
      } else {
        throw new Error(
          "Cannot verify TDX TLS binding: no TLS_CERT_PATH, TLS_PUBKEY_SHA256, or valid enclave app_cert available",
        );
      }
      digest32Hex = computeReportDataHex(tlsPubkeySha256, params.solverFarId, params.chainAddresses);
      quoteRes = await withTimeout(client.getQuote(Buffer.from(digest32Hex, "hex")), this.rpcTimeoutMs, "getQuote");
    }

    const rawQuoteHex = normalizeHex(quoteRes.quote);
    const parsedQuote = rawQuoteHex ? parseTdxQuoteV4(rawQuoteHex) : null;
    if (!rawQuoteHex || !parsedQuote) {
      throw new Error("Unparseable or unsupported Intel TDX quote");
    }

    if (!parsedQuote.reportData.startsWith(digest32Hex)) {
      throw new Error("Intel TDX quote report_data does not match computed key binding digest");
    }
    const responseReportData = normalizeHex(quoteRes.report_data);
    if (responseReportData && !responseReportData.startsWith(digest32Hex)) {
      throw new Error("Intel TDX response report_data does not match computed key binding digest");
    }

    const tcbInfo = parseTcbInfo(info.tcb_info);
    const tcbMrtd = normalizeHex(tcbInfo?.mrtd);
    if (tcbMrtd && tcbMrtd !== parsedQuote.mrtd) {
      throw new Error("Intel TDX tcb_info.mrtd disagrees with signed quote MRTD");
    }

    // Always derive hardware measurements from the signed TDX Quote v4 body first
    const measurementSha384 = parsedQuote.mrtd;
    const reportDataHex = parsedQuote.reportData;
    const rtmrs: Readonly<Record<string, string>> = {
      rtmr0: parsedQuote.rtmr0,
      rtmr1: parsedQuote.rtmr1,
      rtmr2: parsedQuote.rtmr2,
      rtmr3: parsedQuote.rtmr3,
    };

    const appId = normalizeHex(info.app_id);
    const composeHash = normalizeHex(tcbInfo?.compose_hash) ?? normalizeHex(info.compose_hash);
    const verificationUrl = appId ? `https://trust.phala.com/app/${appId}` : null;

    const disclosure =
      tlsBinding === "cert-file"
        ? "Attested Intel TDX enclave (Phala dstack); live TLS SPKI cert-bound in hardware report_data; zero mapping logs between userFarId and W."
        : tlsBinding === "env"
          ? "Attested Intel TDX enclave (Phala dstack); configured TLS SPKI bound in hardware report_data; zero mapping logs between userFarId and W."
          : "Attested Intel TDX enclave (Phala dstack); enclave app_cert bound in hardware report_data behind Phala TEE Gateway; zero mapping logs between userFarId and W.";

    return buildAttestationReport({
      mode: "phase2-intel-tdx",
      solverFarId: params.solverFarId,
      chainAddresses: params.chainAddresses,
      measurementSha384,
      reportDataHex,
      tlsPubkeySha256,
      rawQuoteHex,
      appId,
      composeHash,
      verificationUrl,
      rtmrs,
      disclosure,
    });
  }
}
