import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { gzipSync } from "node:zlib";
import { ed25519 } from "@noble/curves/ed25519.js";
import { PublicKey } from "@solana/web3.js";
import {
  SUPPORTED_CHAINS,
  b58Decode,
  encodePayloadBytes,
  verifyTransferIntentPayload,
  type AttestationReport,
  type ChainId,
  type FeeBreakdownSummary,
  type FillEvent,
  type FillStatusSnapshot,
  type SignedFarIntent,
  type SolverFillRequest,
  type SolverFillResponse,
  type SolverQuoteRequest,
  type SolverQuoteResponse,
  type TraceStep,
} from "@unrlzd/blindfill";
import type { SellPrepareRequest, SellPrepareResponse, SellSubmitRequest } from "@unrlzd/blindfill";
import { BetaAuthGuard, type BetaSession } from "./beta-auth.js";
import {
  TF_SECONDS,
  fetchSpotTickers,
  fetchTokenCandles,
  parseCandleAddress,
  parseCandleChain,
  parseCandleTf,
  type CandleTf,
  type OhlcvCandle,
} from "./candles.js";
import { CHAIN_DEFAULTS, type SolverConfig } from "./config.js";
import { DemoGuard } from "./demo-guard.js";
import {
  SolverClassifiedError,
  classifySolverError,
  isHtmlOrCloudflareBody,
  isUpstreamSettlementUnavailable,
  redactErrorText,
} from "./errors.js";
import { BroadcastError, type BuyQuoteResult, type ChainExecutor, type PreparedBuyStorage } from "./executors/interface.js";
import { redactRpcUrl } from "./executors/near.js";
import { AsyncKeyedMutex, atomicWriteJson, readJsonSafe } from "./fs-atomic.js";
import { FloatLedger } from "./ledger/float-ledger.js";
import {
  computeTradeFee,
  type FeeLedger,
  type TradeFeeBreakdown,
  type TradeFeeMode,
} from "./ledger/fee-ledger.js";
import { fetchFreeLivePriceUsd, fetchTokenInsights } from "./insights.js";
import { fetchProxiedLogo, validateLogoUrlSyntax } from "./logo-proxy.js";
import { fetchRebalanceQuotes } from "./rebalancer/loop.js";
import type { AutoRebalancerStatus, InstantLimitsSnapshot } from "./rebalancer/auto-rebalancer.js";
import {
  DEFAULT_HEALTH_SNAPSHOT,
  type SettlementHealthMonitor,
  type SettlementHealthSnapshot,
} from "./settlement/health-monitor.js";
import {
  OneClickFarTransport,
  type AdminDepositQuoteRequest,
  type AdminDepositQuoteResult,
  type AdminDepositStatusResult,
  type JournalObligation,
} from "./settlement/oneclick-far.js";
import type { FinalizedPayment, SettlementTransport } from "./settlement/interface.js";
import { DstackAttestationProvider, type AttestationRequestParams } from "./tee/dstack.js";
import { getLiveTokenCatalog, resolveVerifiedCatalogToken, type CatalogToken } from "./tokens.js";

const MIN_SELL_USD = 0.05;

const EVM_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const NEAR_ACCOUNT_RE = /^[a-z0-9._-]{2,64}$/;
const EVM_DISALLOWED_ADDRS = new Set([
  "0x0000000000000000000000000000000000000000",
  "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
]);
const SOL_DISALLOWED_MINTS = new Set([
  "So11111111111111111111111111111111111111112",
  "11111111111111111111111111111111",
]);
const NEAR_DISALLOWED_TOKENS = new Set(["near", "wrap.near"]);

/**
 * Validates strict chain-specific token address format and rejects native/zero placeholder
 * addresses so quoting & selling remain permissionless for any valid on-chain token.
 */
export function validateChainTokenAddress(chain: ChainId, rawAddress: unknown): string {
  if (typeof rawAddress !== "string") {
    throw new Error(`Invalid ${chain} token address`);
  }
  const addr = rawAddress.trim();
  if (!addr) {
    throw new Error(`Missing ${chain} token address`);
  }
  if (chain === "solana") {
    let pk: PublicKey;
    try {
      pk = new PublicKey(addr);
    } catch {
      throw new Error(`Invalid Solana token mint address: ${addr}`);
    }
    if (pk.toBase58() !== addr) {
      throw new Error(`Invalid Solana token mint address: ${addr}`);
    }
    if (SOL_DISALLOWED_MINTS.has(addr)) {
      throw new Error(`Native or zero Solana mint ${addr} is not a valid trade token`);
    }
    return addr;
  }
  if (chain === "base" || chain === "robinhood" || chain === "bnb") {
    if (!EVM_ADDR_RE.test(addr)) {
      throw new Error(`Invalid ${chain} ERC-20 token address: ${addr}`);
    }
    if (EVM_DISALLOWED_ADDRS.has(addr.toLowerCase())) {
      throw new Error(`Native or zero ${chain} address ${addr} is not a valid trade token`);
    }
    return addr;
  }
  if (chain === "near") {
    if (
      !NEAR_ACCOUNT_RE.test(addr) ||
      addr.startsWith(".") ||
      addr.endsWith(".") ||
      addr.startsWith("-") ||
      addr.endsWith("-") ||
      addr.includes("..")
    ) {
      throw new Error(`Invalid NEAR token contract address: ${addr}`);
    }
    if (NEAR_DISALLOWED_TOKENS.has(addr)) {
      throw new Error(`Native NEAR token ${addr} is not a valid trade token`);
    }
    return addr;
  }
  throw new Error(`Unsupported chain: ${String(chain)}`);
}

/**
 * Defense-in-depth spot-price sanity guard: rejects anomalous >3x or <1/3x ticks
 * (e.g. fake-liquidity scam pools) relative to a positive reference price.
 */
export function isPlausibleSpotPrice(candidate: number, reference: number): boolean {
  if (!Number.isFinite(candidate) || candidate <= 0) return false;
  if (Number.isFinite(reference) && reference > 0 && (candidate > reference * 3 || candidate < reference / 3)) {
    return false;
  }
  return true;
}

interface StoredBuyQuote {
  readonly response: SolverQuoteResponse;
  readonly buyQuote: BuyQuoteResult;
  readonly reserveAmt: bigint;
  readonly expectedDepositAddress?: string;
  readonly expectedPayload?: string;
  readonly expectedUserFarId?: string;
  readonly feeMode: TradeFeeMode;
  readonly feeBreakdown: TradeFeeBreakdown;
  readonly betaInviteId?: string;
  readonly kolId?: string;
  readonly builderCode?: string;
  readonly createdAtMs: number;
}

interface StoredSellQuote {
  readonly chain: ChainId;
  readonly tokenAddress: string;
  readonly amountIn: string;
  readonly walletAddressW: string;
  readonly userFarId: string;
  readonly feeMode: TradeFeeMode;
  readonly isDiscounted: boolean;
  readonly kolId?: string;
  readonly expiresAtMs: number;
}

function toFeeBreakdownSummary(b: TradeFeeBreakdown): FeeBreakdownSummary {
  return {
    mode: b.mode,
    isDiscounted: b.isDiscounted,
    headlineFeeBps: b.headlineFeeBps,
    totalFeeBps: b.totalFeeBps,
    protocolFeeBps: b.protocolFeeBps,
    terminalFeeBps: b.terminalFeeBps,
    kolShareBps: b.kolShareBps,
    partnerMarkupBps: b.partnerMarkupBps,
    totalFeeUsd: b.totalFeeUsd,
  };
}

function computeTaxableSellUsd(proceedsUsd: number, proceedsNative: string, rentReclaimedNative?: string): number {
  if (!Number.isFinite(proceedsUsd) || proceedsUsd <= 0) return 0;
  if (!rentReclaimedNative || !/^[1-9]\d*$/.test(rentReclaimedNative)) return proceedsUsd;
  if (!/^[1-9]\d*$/.test(proceedsNative)) return proceedsUsd;
  const totalRaw = BigInt(proceedsNative);
  const reclaimedRaw = BigInt(rentReclaimedNative);
  if (reclaimedRaw >= totalRaw) return 0;
  return Number((proceedsUsd * (Number(totalRaw - reclaimedRaw) / Number(totalRaw))).toFixed(6));
}

export interface SolverDependencies {
  readonly config: SolverConfig;
  readonly oneClickApiKey: string;
  readonly jupiterApiKey?: string;
  readonly codexApiKey?: string;
  readonly relayApiKey?: string;
  readonly founderAdminToken?: string;
  readonly demoModeOnly?: boolean;
  readonly demoInitialFundUsd?: number;
  readonly settlement: SettlementTransport & {
    getSolverFarId(): string;
    getSolverPrivateUsdcBalance?: (assetId: string) => Promise<bigint>;
    createAdminDepositQuote?: (req: AdminDepositQuoteRequest) => Promise<AdminDepositQuoteResult>;
    getDepositStatus?: (depositAddress: string) => Promise<AdminDepositStatusResult>;
    recordObligation?: (o: JournalObligation) => void;
    transitionObligation?: (id: string, patch: Partial<JournalObligation>) => void;
    markBroadcastUncertain?: (id: string, txHash?: string) => void;
    clearObligation?: (id: string) => void;
  };
  readonly demoFaucetTransport?: Pick<
    OneClickFarTransport,
    "getSolverFarId" | "getSolverPrivateUsdcBalance" | "creditUserPrivateBalance"
  > &
    Partial<Pick<OneClickFarTransport, "createAdminDepositQuote" | "getDepositStatus">>;
  readonly ledger: FloatLedger;
  readonly feeLedger?: FeeLedger;
  readonly demoGuard: DemoGuard;
  readonly betaAuth?: BetaAuthGuard;
  readonly executors: Partial<Record<ChainId, ChainExecutor>>;
  readonly chainMutex?: AsyncKeyedMutex;
  readonly autoRebalancer?: {
    triggerCheck(chain?: ChainId): Promise<void>;
    notifyFill?(chain: ChainId, side: "buy" | "sell", usd: number): void;
    computeInstantLimits?(betaPerTxCapUsd: number): Promise<InstantLimitsSnapshot>;
    getCachedInstantLimits?(betaPerTxCapUsd: number): InstantLimitsSnapshot | null;
    refreshInstantLimitsCache?(betaPerTxCapUsd: number): Promise<InstantLimitsSnapshot>;
    getStatus(): AutoRebalancerStatus;
  };
  readonly attestationProvider?: {
    getAttestation(params: AttestationRequestParams): Promise<AttestationReport>;
  };
  readonly settlementHealthMonitor?: Pick<
    SettlementHealthMonitor,
    "getSnapshot" | "recordSuccess" | "recordFailure" | "stop"
  >;
  readonly trustProxy?: boolean;
  readonly checkCodeGlobalMissLimit?: number;
  readonly maxFillStreamsPerAccount?: number;
  readonly maxFillStreamsGlobal?: number;
  readonly maxFillStreamLifetimeMs?: number;
}

async function readBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const ch of req) {
    const buf = typeof ch === "string" ? Buffer.from(ch) : (ch as Buffer);
    total += buf.length;
    if (total > 262_144) throw new Error("Payload too large");
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return (text ? JSON.parse(text) : {}) as T;
}

const GZIP_MIN_BYTES = 1024;

function acceptsGzip(header: string | string[] | undefined): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(",") : header;
  for (const part of raw.split(",")) {
    const [encRaw, ...params] = part.trim().toLowerCase().split(";");
    if (encRaw?.trim() !== "gzip") continue;
    let q = 1;
    for (const p of params) {
      const m = /^q\s*=\s*([0-9.]+)$/.exec(p.trim());
      if (m) q = Number(m[1]);
    }
    if (q > 0) return true;
  }
  return false;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  corsOrigin?: string,
  acceptEncoding: string | string[] | undefined = res.req?.headers["accept-encoding"],
): void {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "cache-control": "no-store",
  };
  const varyParts: string[] = [];
  if (corsOrigin) {
    headers["access-control-allow-origin"] = corsOrigin;
    headers["access-control-allow-headers"] = "content-type, authorization, x-demo-token, x-beta-token, x-admin-token";
    headers["access-control-allow-methods"] = "GET, POST, OPTIONS";
    varyParts.push("Origin");
  }
  if (status === 204) {
    if (varyParts.length > 0) headers["vary"] = varyParts.join(", ");
    res.writeHead(status, headers);
    res.end();
    return;
  }
  const raw = Buffer.from(JSON.stringify(body), "utf8");
  let payload: Buffer = raw;
  if (raw.length >= GZIP_MIN_BYTES) {
    varyParts.push("Accept-Encoding");
    if (acceptsGzip(acceptEncoding)) {
      payload = gzipSync(raw);
      headers["content-encoding"] = "gzip";
    }
  }
  if (varyParts.length > 0) {
    headers["vary"] = varyParts.join(", ");
  }
  headers["content-length"] = String(payload.length);
  res.writeHead(status, headers);
  res.end(payload);
}

function isValidAdminToken(req: IncomingMessage, founderAdminToken: string | undefined): boolean {
  if (!founderAdminToken) return false;
  const tokenHeader = typeof req.headers["x-admin-token"] === "string" ? req.headers["x-admin-token"] : "";
  const givenBuf = Buffer.from(tokenHeader, "utf8");
  const expectedBuf = Buffer.from(founderAdminToken, "utf8");
  return givenBuf.length === expectedBuf.length && timingSafeEqual(givenBuf, expectedBuf);
}

function logEvent(level: number, msg: string, fields: Record<string, unknown> = {}): void {
  // Never log secrets or userFarId <-> recipientW mappings
  console.log(JSON.stringify({ t: new Date().toISOString(), level, svc: "blindfill-solver", msg, ...fields }));
}

function verifySignedFarPaymentIntent(
  signed: SignedFarIntent,
  expectedSignerId: string,
  expectedDepositAddress: string,
  expectedAssetId: string,
  expectedAmount: string,
): void {
  if (signed.standard !== "raw_ed25519") throw new Error("Unsupported intent signature standard");
  const pubBytes = b58Decode(signed.public_key.replace(/^ed25519:/, ""));
  if (pubBytes.length !== 32) throw new Error("Invalid ed25519 public key length");
  const pubHex = Buffer.from(pubBytes).toString("hex");
  if (pubHex !== expectedSignerId.toLowerCase()) {
    throw new Error(`Intent public key ${pubHex.slice(0, 10)} does not derive signer_id ${expectedSignerId.slice(0, 10)}`);
  }
  const sigBytes = b58Decode(signed.signature.replace(/^ed25519:/, ""));
  if (!ed25519.verify(sigBytes, encodePayloadBytes(signed.payload), pubBytes)) {
    throw new Error("Invalid ed25519 signature on intents.far payment");
  }
  verifyTransferIntentPayload(signed.payload, expectedSignerId, expectedDepositAddress, expectedAssetId, expectedAmount);
  const parsed = JSON.parse(signed.payload) as { intents?: Array<{ tokens?: Record<string, string> }> };
  let total = 0n;
  for (const act of parsed.intents ?? []) {
    for (const v of Object.values(act.tokens ?? {})) total += BigInt(v);
  }
  if (total !== BigInt(expectedAmount)) {
    throw new Error(`Signed payment amount ${total} != quoted ${expectedAmount}`);
  }
}

type RailDepositOwner = { readonly kind: "solver" } | { readonly kind: "beta"; readonly farAccountId: string };

const MAX_ALLOWED_RAIL_DEPOSITS = 10_000;
const BETA_CHALLENGE_RATE_LIMIT_MAX = 20;
const BETA_CHALLENGE_RATE_WINDOW_MS = 10 * 60_000;
const CHECK_CODE_MISS_LIMIT = 5;
const CHECK_CODE_GLOBAL_MISS_LIMIT_DEFAULT = 60;
const CHECK_CODE_MISS_WINDOW_MS = 30_000;
const RPC_BROADCAST_RATE_LIMIT_MAX = 20;
const RPC_BROADCAST_RATE_WINDOW_MS = 60_000;
const FILL_TRACKER_TTL_MS = 15 * 60_000;
const FILL_TRACKER_MAX_ENTRIES = 2_000;
const MAX_FILL_STREAMS_PER_ACCOUNT_DEFAULT = 4;
const MAX_FILL_STREAMS_GLOBAL_DEFAULT = 200;
const MAX_FILL_STREAM_LIFETIME_MS_DEFAULT = 5 * 60_000;
const RAIL_TOKENS_CACHE_TTL_MS = 5 * 60_000;

function normalizeIp(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.toLowerCase().startsWith("::ffff:")) {
    return trimmed.slice(7);
  }
  return trimmed;
}

function isPrivateOrLoopbackIp(raw: string): boolean {
  const ip = normalizeIp(raw).toLowerCase();
  if (!ip || ip === "::1" || ip === "localhost") return true;
  if (ip.startsWith("127.") || ip.startsWith("10.") || ip.startsWith("192.168.")) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe80:")) return true;
  return false;
}

function railDepositKey(depositAddress: string, depositMemo?: string): string {
  const addr = depositAddress.trim();
  const memo = typeof depositMemo === "string" ? depositMemo.trim() : "";
  return `${addr}:${memo}`;
}

interface TrackedFillRecord {
  readonly quoteId: string;
  readonly farAccountId: string;
  readonly events: FillEvent[];
  fill?: SolverFillResponse;
  updatedAtMs: number;
  readonly subscribers: Set<(ev: FillEvent) => void>;
}

const TERMINAL_FILL_STATES = new Set<FillEvent["state"]>(["FILLED", "REFUNDED", "UNCERTAIN", "FAILED"]);

const RPC_READ_METHODS_BY_CHAIN: Readonly<Record<ChainId, ReadonlySet<string>>> = {
  solana: new Set([
    "getBalance",
    "getAccountInfo",
    "getTokenAccountsByOwner",
    "getTokenAccountBalance",
    "getLatestBlockhash",
  ]),
  near: new Set(["query", "tx"]),
  base: new Set([
    "eth_getBalance",
    "eth_call",
    "eth_gasPrice",
    "eth_estimateGas",
    "eth_getTransactionCount",
    "eth_feeHistory",
    "eth_getTransactionReceipt",
  ]),
  bnb: new Set([
    "eth_getBalance",
    "eth_call",
    "eth_gasPrice",
    "eth_estimateGas",
    "eth_getTransactionCount",
    "eth_feeHistory",
    "eth_getTransactionReceipt",
  ]),
  robinhood: new Set([
    "eth_getBalance",
    "eth_call",
    "eth_gasPrice",
    "eth_estimateGas",
    "eth_getTransactionCount",
    "eth_feeHistory",
    "eth_getTransactionReceipt",
  ]),
};

const RPC_BROADCAST_METHODS_BY_CHAIN: Readonly<Record<ChainId, ReadonlySet<string>>> = {
  solana: new Set(["sendTransaction"]),
  near: new Set(["broadcast_tx_commit", "broadcast_tx_async"]),
  base: new Set(["eth_sendRawTransaction"]),
  bnb: new Set(["eth_sendRawTransaction"]),
  robinhood: new Set(["eth_sendRawTransaction"]),
};

export function createSolverServer(deps: SolverDependencies): { server: Server; refreshFloats: () => Promise<void> } {
  const buyQuotes = new Map<string, StoredBuyQuote>();
  const sellQuotes = new Map<string, StoredSellQuote>();
  const fillTracker = new Map<string, TrackedFillRecord>();
  const allowedRailDeposits = new Map<string, RailDepositOwner>();
  const betaChallengeHitsByIp = new Map<string, number[]>();
  const checkCodeMissesByIp = new Map<string, number[]>();
  let checkCodeGlobalMisses: number[] = [];
  const rpcBroadcastHitsBySession = new Map<string, number[]>();
  let railTokensCache: { readonly text: string; readonly fetchedAtMs: number } | null = null;
  const activeStreams = new Set<() => void>();
  const activeStreamsByIp = new Map<string, number>();
  let activeFillStreamsGlobal = 0;
  const activeFillStreamsByAccount = new Map<string, number>();
  const trustProxy = Boolean(deps.trustProxy);
  const checkCodeGlobalMissLimit = deps.checkCodeGlobalMissLimit ?? CHECK_CODE_GLOBAL_MISS_LIMIT_DEFAULT;
  const maxFillStreamsPerAccount = deps.maxFillStreamsPerAccount ?? MAX_FILL_STREAMS_PER_ACCOUNT_DEFAULT;
  const maxFillStreamsGlobal = deps.maxFillStreamsGlobal ?? MAX_FILL_STREAMS_GLOBAL_DEFAULT;
  const maxFillStreamLifetimeMs = deps.maxFillStreamLifetimeMs ?? MAX_FILL_STREAM_LIFETIME_MS_DEFAULT;
  const chainMutex = deps.chainMutex ?? new AsyncKeyedMutex();
  const attestationProvider = deps.attestationProvider ?? new DstackAttestationProvider();
  const { config, ledger, demoGuard, settlement, executors } = deps;

  const inviteTags = new Map<string, string>();
  const inviteTagsPath = config.journalDir ? join(config.journalDir, "invite-tags.json") : undefined;
  if (inviteTagsPath && config.journalDir) {
    mkdirSync(config.journalDir, { recursive: true, mode: 0o700 });
    const savedTags = readJsonSafe<Record<string, unknown>>(inviteTagsPath);
    if (savedTags && typeof savedTags === "object") {
      for (const [id, rawTag] of Object.entries(savedTags)) {
        if (typeof rawTag === "string" && rawTag.trim()) {
          inviteTags.set(id, rawTag.trim().slice(0, 60));
        }
      }
    }
  }

  function clientIpOf(req: IncomingMessage): string {
    const remote = normalizeIp(req.socket.remoteAddress ?? "");
    if (trustProxy) {
      const cfIp = typeof req.headers["cf-connecting-ip"] === "string" ? normalizeIp(req.headers["cf-connecting-ip"]) : "";
      if (cfIp) return cfIp;
      const xff = typeof req.headers["x-forwarded-for"] === "string" ? req.headers["x-forwarded-for"] : "";
      if (xff) {
        const parts = xff
          .split(",")
          .map((p) => normalizeIp(p))
          .filter(Boolean);
        // Take the rightmost non-private IP (appended by trusted edge proxy), never client-controlled leftmost entry
        for (let i = parts.length - 1; i >= 0; i--) {
          if (!isPrivateOrLoopbackIp(parts[i]!)) return parts[i]!;
        }
        if (parts.length > 0) return parts[parts.length - 1]!;
      }
    }
    return remote || "unknown";
  }

  function checkBetaChallengeRateLimit(req: IncomingMessage): boolean {
    const ip = clientIpOf(req);
    const nowMs = Date.now();
    const recent = (betaChallengeHitsByIp.get(ip) ?? []).filter((t) => nowMs - t < BETA_CHALLENGE_RATE_WINDOW_MS);
    if (recent.length >= BETA_CHALLENGE_RATE_LIMIT_MAX) {
      betaChallengeHitsByIp.set(ip, recent);
      return false;
    }
    recent.push(nowMs);
    betaChallengeHitsByIp.set(ip, recent);
    if (betaChallengeHitsByIp.size > 2_000) {
      for (const [k, v] of betaChallengeHitsByIp.entries()) {
        if (!v.some((t) => nowMs - t < BETA_CHALLENGE_RATE_WINDOW_MS)) betaChallengeHitsByIp.delete(k);
      }
    }
    return true;
  }

  function getCheckCodeRateLimitRetrySec(req: IncomingMessage, nowMs = Date.now()): number {
    checkCodeGlobalMisses = checkCodeGlobalMisses.filter((t) => nowMs - t < CHECK_CODE_MISS_WINDOW_MS);
    if (checkCodeGlobalMisses.length >= checkCodeGlobalMissLimit) {
      const oldestGlobal = checkCodeGlobalMisses[0]!;
      return Math.max(1, Math.ceil((oldestGlobal + CHECK_CODE_MISS_WINDOW_MS - nowMs) / 1_000));
    }
    const ip = clientIpOf(req);
    const recent = (checkCodeMissesByIp.get(ip) ?? []).filter((t) => nowMs - t < CHECK_CODE_MISS_WINDOW_MS);
    checkCodeMissesByIp.set(ip, recent);
    if (recent.length < CHECK_CODE_MISS_LIMIT) return 0;
    const oldest = recent[0]!;
    return Math.max(1, Math.ceil((oldest + CHECK_CODE_MISS_WINDOW_MS - nowMs) / 1_000));
  }

  function recordCheckCodeMiss(req: IncomingMessage, nowMs = Date.now()): void {
    checkCodeGlobalMisses = checkCodeGlobalMisses.filter((t) => nowMs - t < CHECK_CODE_MISS_WINDOW_MS);
    checkCodeGlobalMisses.push(nowMs);
    const ip = clientIpOf(req);
    const recent = (checkCodeMissesByIp.get(ip) ?? []).filter((t) => nowMs - t < CHECK_CODE_MISS_WINDOW_MS);
    recent.push(nowMs);
    checkCodeMissesByIp.set(ip, recent);
    if (checkCodeMissesByIp.size > 2_000) {
      for (const [k, v] of checkCodeMissesByIp.entries()) {
        if (!v.some((t) => nowMs - t < CHECK_CODE_MISS_WINDOW_MS)) checkCodeMissesByIp.delete(k);
      }
    }
  }

  function checkRpcBroadcastRateLimit(sessionKey: string, nowMs = Date.now()): boolean {
    const recent = (rpcBroadcastHitsBySession.get(sessionKey) ?? []).filter(
      (t) => nowMs - t < RPC_BROADCAST_RATE_WINDOW_MS,
    );
    if (recent.length >= RPC_BROADCAST_RATE_LIMIT_MAX) {
      rpcBroadcastHitsBySession.set(sessionKey, recent);
      return false;
    }
    recent.push(nowMs);
    rpcBroadcastHitsBySession.set(sessionKey, recent);
    if (rpcBroadcastHitsBySession.size > 2_000) {
      for (const [k, v] of rpcBroadcastHitsBySession.entries()) {
        if (!v.some((t) => nowMs - t < RPC_BROADCAST_RATE_WINDOW_MS)) rpcBroadcastHitsBySession.delete(k);
      }
    }
    return true;
  }

  function isFillTerminal(rec: TrackedFillRecord): boolean {
    return rec.events.some((ev) => TERMINAL_FILL_STATES.has(ev.state));
  }

  function pruneFillTracker(nowMs = Date.now()): void {
    for (const [qid, rec] of fillTracker.entries()) {
      if (rec.subscribers.size === 0 && nowMs - rec.updatedAtMs > FILL_TRACKER_TTL_MS) {
        fillTracker.delete(qid);
      }
    }
    if (fillTracker.size > FILL_TRACKER_MAX_ENTRIES) {
      // Never evict an active in-flight (!terminal) fill; evict only oldest completed or expired records.
      for (const [qid, rec] of fillTracker.entries()) {
        if (fillTracker.size <= FILL_TRACKER_MAX_ENTRIES) break;
        if (isFillTerminal(rec) || (rec.subscribers.size === 0 && nowMs - rec.updatedAtMs > FILL_TRACKER_TTL_MS)) {
          fillTracker.delete(qid);
        }
      }
    }
  }

  function registerTrackedFill(quoteId: string, farAccountId?: string): void {
    if (!farAccountId) return;
    const nowMs = Date.now();
    pruneFillTracker(nowMs);
    if (!fillTracker.has(quoteId)) {
      fillTracker.set(quoteId, {
        quoteId,
        farAccountId: farAccountId.trim().toLowerCase(),
        events: [],
        updatedAtMs: nowMs,
        subscribers: new Set(),
      });
    }
  }

  function emitFillEvent(quoteId: string, ev: FillEvent, farAccountId?: string): void {
    let rec = fillTracker.get(quoteId);
    if (!rec) {
      if (!farAccountId) return;
      rec = {
        quoteId,
        farAccountId: farAccountId.trim().toLowerCase(),
        events: [],
        updatedAtMs: Date.now(),
        subscribers: new Set(),
      };
      fillTracker.set(quoteId, rec);
    }
    rec.events.push(ev);
    if (ev.state === "FILLED") rec.fill = ev.fill;
    rec.updatedAtMs = Date.now();
    for (const fn of [...rec.subscribers]) {
      try {
        fn(ev);
      } catch {
        // Ignore individual listener write failures
      }
    }
  }

  function emitTerminalFillIfMissing(quoteId: string, ev: FillEvent, farAccountId?: string): void {
    const rec = fillTracker.get(quoteId);
    if (rec && isFillTerminal(rec)) return;
    emitFillEvent(quoteId, ev, farAccountId);
  }

  function toFillStatusSnapshot(rec: TrackedFillRecord): FillStatusSnapshot {
    const last = rec.events[rec.events.length - 1];
    return {
      quoteId: rec.quoteId,
      state: last?.state ?? "INTENT_SUBMITTED",
      events: rec.events,
      ...(rec.fill ? { fill: rec.fill } : {}),
      updatedAtMs: rec.updatedAtMs,
    };
  }

  function registerRailDeposit(depositAddress: string, owner: RailDepositOwner, depositMemo?: string): void {
    const key = railDepositKey(depositAddress, depositMemo);
    const existing = allowedRailDeposits.get(key);
    if (
      existing &&
      existing.kind === "beta" &&
      owner.kind === "beta" &&
      existing.farAccountId !== owner.farAccountId
    ) {
      // Never overwrite an existing user's ownership of an identical (depositAddress, depositMemo) pair
      return;
    }
    allowedRailDeposits.set(key, owner);
    while (allowedRailDeposits.size > MAX_ALLOWED_RAIL_DEPOSITS) {
      const oldest = allowedRailDeposits.keys().next().value;
      if (oldest === undefined) break;
      allowedRailDeposits.delete(oldest);
    }
  }

  function isRailDepositPermitted(depositAddress: string, betaSession: BetaSession | null, depositMemo?: string): boolean {
    const owner = allowedRailDeposits.get(railDepositKey(depositAddress, depositMemo));
    if (!owner) return false;
    if (owner.kind === "solver") return true;
    return Boolean(betaSession && owner.farAccountId === betaSession.farAccountId.toLowerCase());
  }

  function isGloballyPaused(): boolean {
    return demoGuard.isPaused() || Boolean(deps.betaAuth?.isPaused());
  }

  function resolveSession(req: IncomingMessage): {
    readonly betaSession: BetaSession | null;
    readonly demoSession: ReturnType<DemoGuard["getSession"]>;
    readonly invalidBetaToken: boolean;
  } {
    const betaTokenHeader = typeof req.headers["x-beta-token"] === "string" ? req.headers["x-beta-token"].trim() : "";
    if (betaTokenHeader) {
      const betaSession = deps.betaAuth?.getSession(betaTokenHeader) ?? null;
      return { betaSession, demoSession: null, invalidBetaToken: !betaSession };
    }
    const demoToken = typeof req.headers["x-demo-token"] === "string" ? req.headers["x-demo-token"] : undefined;
    const demoSession = demoGuard.getSession(demoToken);
    return { betaSession: null, demoSession, invalidBetaToken: false };
  }

  function getSanitizedSettlementHealth(): SettlementHealthSnapshot {
    const snap = deps.settlementHealthMonitor?.getSnapshot();
    if (!snap) return DEFAULT_HEALTH_SNAPSHOT;
    return {
      status: snap.status === "unavailable" ? "unavailable" : "ok",
      reason: typeof snap.reason === "string" ? snap.reason : null,
      sinceMs: typeof snap.sinceMs === "number" && Number.isFinite(snap.sinceMs) ? snap.sinceMs : null,
      lastCheckedMs: typeof snap.lastCheckedMs === "number" && Number.isFinite(snap.lastCheckedMs) ? snap.lastCheckedMs : null,
    };
  }

  async function buildStreamFrame(tok: CatalogToken, tf: CandleTf) {
    // Hard rule: 4s SSE ticks NEVER call Codex; use cached bars/insights + FREE DexScreener live spot price.
    const [candlesRes, insights, dexLivePrice] = await Promise.all([
      fetchTokenCandles(
        { chain: tok.chain, address: tok.address, tf },
        { jupiterApiKey: deps.jupiterApiKey, allowCodex: false },
      ),
      fetchTokenInsights(tok, { jupiterApiKey: deps.jupiterApiKey, allowCodex: false }),
      tok.chain !== "near" ? fetchFreeLivePriceUsd(tok.chain, tok.address).catch(() => 0) : Promise.resolve(0),
    ]);
    const bucketSec = TF_SECONDS[tf];
    const nowBucket = Math.floor(Date.now() / 1000 / bucketSec) * bucketSec;
    const last = candlesRes.candles.at(-1) ?? null;
    const isPlausible = (candidate: number): boolean => {
      if (!Number.isFinite(candidate) || candidate <= 0) return false;
      if (tok.priceUsd > 0 && !isPlausibleSpotPrice(candidate, tok.priceUsd)) return false;
      if (last && last.c > 0 && !isPlausibleSpotPrice(candidate, last.c)) return false;
      return true;
    };
    const safeDexPrice = isPlausible(dexLivePrice) ? dexLivePrice : 0;
    const safeInsightsPrice = isPlausible(insights.priceUsd) ? insights.priceUsd : 0;
    const safeTokPrice = isPlausible(tok.priceUsd) ? tok.priceUsd : 0;
    const priceUsd =
      safeDexPrice > 0
        ? safeDexPrice
        : safeInsightsPrice > 0
          ? safeInsightsPrice
          : safeTokPrice > 0
            ? safeTokPrice
            : last && last.c > 0
              ? last.c
              : tok.priceUsd;

    let candle: OhlcvCandle | null = last;
    if (priceUsd > 0 && (!last || last.c <= 0 || isPlausibleSpotPrice(priceUsd, last.c))) {
      if (last && last.t === nowBucket) {
        candle = {
          ...last,
          h: Math.max(last.h, priceUsd),
          l: Math.min(last.l, priceUsd),
          c: priceUsd,
        };
      } else if (last && nowBucket > last.t) {
        candle = {
          t: nowBucket,
          o: last.c,
          h: Math.max(last.c, priceUsd),
          l: Math.min(last.c, priceUsd),
          c: priceUsd,
          v: 0,
        };
      } else if (!last) {
        candle = {
          t: nowBucket,
          o: priceUsd,
          h: priceUsd,
          l: priceUsd,
          c: priceUsd,
          v: 0,
        };
      }
    }

    return {
      priceUsd,
      candle,
      trades: insights.recentTrades.slice(0, 30),
      updatedAt: Date.now(),
      settlementHealth: getSanitizedSettlementHealth(),
    };
  }

  async function refreshFloats(): Promise<void> {
    for (const chain of SUPPORTED_CHAINS) {
      const ex = executors[chain];
      if (!ex) continue;
      try {
        const bal = await ex.getFloatBalance();
        ledger.setChainFloat(chain, bal, CHAIN_DEFAULTS[chain].minFloorRaw);
      } catch (e) {
        logEvent(40, "float refresh failed", { chain, err: (e as Error).message });
      }
    }
    // Warm /healthz instant limits cache in background so /healthz never blocks on upstream 1Click or price oracles.
    if (deps.autoRebalancer?.refreshInstantLimitsCache) {
      void deps.autoRebalancer.refreshInstantLimitsCache(config.betaMaxSwapUsd).catch(() => {});
    }
  }

  function buildChainAddresses(): Record<ChainId, string> {
    const out = {} as Record<ChainId, string>;
    for (const chain of SUPPORTED_CHAINS) {
      out[chain] = executors[chain]?.getSolverAddress() ?? "";
    }
    return out;
  }

  function resolveCors(req: IncomingMessage): string | undefined {
    const origin = req.headers.origin;
    if (!origin) return undefined;
    if (config.allowOrigins.includes(origin) || origin.startsWith("http://localhost:") || origin.startsWith("http://127.0.0.1:")) {
      return origin;
    }
    return undefined;
  }

  const server = createServer(async (req, res) => {
    const cors = resolveCors(req);
    if (req.method === "OPTIONS") {
      sendJson(res, 204, {}, cors ?? config.allowOrigins[0]);
      return;
    }

    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const demoToken = typeof req.headers["x-demo-token"] === "string" ? req.headers["x-demo-token"] : undefined;

    try {
      if (req.method === "GET" && path === "/healthz") {
        const chainAddrs = buildChainAddresses();
        // Strictly synchronous cache read — NEVER await 1Click or price oracles inside /healthz (protects Docker healthcheck & dstack-ingress).
        const limits = deps.autoRebalancer?.getCachedInstantLimits?.(config.betaMaxSwapUsd) ?? undefined;
        sendJson(
          res,
          200,
          {
            ok: !isGloballyPaused(),
            paused: isGloballyPaused(),
            mode: settlement.mode,
            solverFarId: settlement.getSolverFarId(),
            chainAddresses: chainAddrs,
            floats: ledger.snapshot(),
            settlementHealth: getSanitizedSettlementHealth(),
            ...(limits ? { limits } : {}),
            ...(deps.autoRebalancer ? { rebalancer: deps.autoRebalancer.getStatus() } : {}),
          },
          cors,
        );
        return;
      }

      if (req.method === "GET" && path === "/v1/attestation") {
        const chainAddrs = buildChainAddresses();
        try {
          const report = await attestationProvider.getAttestation({
            solverFarId: settlement.getSolverFarId(),
            chainAddresses: chainAddrs,
          });
          sendJson(res, 200, report, cors);
        } catch (e) {
          const code = (e as NodeJS.ErrnoException)?.code ?? "ATTESTATION_ERROR";
          logEvent(50, "attestation failed", { code });
          sendJson(res, 503, { error: "Attestation temporarily unavailable" }, cors);
        }
        return;
      }

      if (req.method === "GET" && path === "/v1/tokens") {
        const list = await getLiveTokenCatalog(deps.jupiterApiKey);
        sendJson(res, 200, { tokens: list }, cors);
        return;
      }

      if (req.method === "GET" && path === "/v1/candles") {
        const chain = parseCandleChain(url.searchParams.get("chain"));
        const address = parseCandleAddress(url.searchParams.get("address"));
        const tf = parseCandleTf(url.searchParams.get("tf"));
        const tok = await resolveVerifiedCatalogToken(chain, address, deps.jupiterApiKey);
        if (!tok) {
          sendJson(res, 200, { chain, address, tf, candles: [] }, cors);
          return;
        }
        const data = await fetchTokenCandles(
          { chain, address, tf },
          {
            jupiterApiKey: deps.jupiterApiKey,
            codexApiKey: deps.codexApiKey,
            codexMaxCallsPerDay: config.codexMaxCallsPerDay,
            allowCodex: true,
          },
        );
        sendJson(res, 200, data, cors);
        return;
      }

      if (req.method === "GET" && path === "/v1/tickers") {
        const data = await fetchSpotTickers({ jupiterApiKey: deps.jupiterApiKey });
        sendJson(res, 200, data, cors);
        return;
      }

      if (req.method === "GET" && path === "/v1/token-insights") {
        const chain = parseCandleChain(url.searchParams.get("chain"));
        const address = parseCandleAddress(url.searchParams.get("address"));
        const tok = await resolveVerifiedCatalogToken(chain, address, deps.jupiterApiKey);
        if (!tok) {
          sendJson(res, 404, { error: `Token ${address} on ${chain} is not in verified catalog` }, cors);
          return;
        }
        const data = await fetchTokenInsights(tok, {
          jupiterApiKey: deps.jupiterApiKey,
          codexApiKey: deps.codexApiKey,
          codexMaxCallsPerDay: config.codexMaxCallsPerDay,
          allowCodex: true,
        });
        sendJson(res, 200, data, cors);
        return;
      }

      if (req.method === "GET" && path === "/v1/stream") {
        const chain = parseCandleChain(url.searchParams.get("chain"));
        const address = parseCandleAddress(url.searchParams.get("address"));
        const tf = parseCandleTf(url.searchParams.get("tf"));
        const tok = await resolveVerifiedCatalogToken(chain, address, deps.jupiterApiKey);
        if (req.destroyed || res.destroyed || res.writableEnded) return;
        if (!tok) {
          sendJson(res, 404, { error: `Token ${address} on ${chain} is not in verified catalog` }, cors);
          return;
        }
        const clientIp =
          (typeof req.headers["x-forwarded-for"] === "string" ? req.headers["x-forwarded-for"].split(",")[0]?.trim() : undefined) ||
          req.socket.remoteAddress ||
          "unknown";
        const ipCount = activeStreamsByIp.get(clientIp) ?? 0;
        if (ipCount >= 6) {
          sendJson(res, 429, { error: "Too many active live streams for this client" }, cors);
          return;
        }
        if (activeStreams.size >= 200) {
          sendJson(res, 503, { error: "Too many active live streams" }, cors);
          return;
        }

        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
          ...(cors ? { "access-control-allow-origin": cors, vary: "Origin" } : {}),
        });

        let closed = false;
        let ticking = false;
        let timer: ReturnType<typeof setInterval> | null = null;
        const cleanup = () => {
          if (closed) return;
          closed = true;
          if (timer) {
            clearInterval(timer);
            timer = null;
          }
          activeStreams.delete(cleanup);
          const cur = activeStreamsByIp.get(clientIp) ?? 0;
          if (cur <= 1) activeStreamsByIp.delete(clientIp);
          else activeStreamsByIp.set(clientIp, cur - 1);
          if (!res.writableEnded && !res.destroyed) {
            res.end();
          }
        };
        const writeEvent = (event: "snapshot" | "tick", payload: unknown) => {
          if (closed || req.destroyed || res.destroyed || res.writableEnded) {
            cleanup();
            return;
          }
          try {
            res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
          } catch {
            cleanup();
          }
        };

        activeStreams.add(cleanup);
        activeStreamsByIp.set(clientIp, ipCount + 1);
        req.on("close", cleanup);
        res.on("close", cleanup);

        // Emit immediate snapshot frame
        try {
          const snap = await buildStreamFrame(tok, tf);
          writeEvent("snapshot", snap);
        } catch {
          writeEvent("snapshot", {
            priceUsd: tok.priceUsd,
            candle: null,
            trades: [],
            updatedAt: Date.now(),
            settlementHealth: getSanitizedSettlementHealth(),
          });
        }

        if (!closed && !req.destroyed && !res.destroyed && !res.writableEnded) {
          timer = setInterval(() => {
            if (closed || req.destroyed || res.destroyed || res.writableEnded) {
              cleanup();
              return;
            }
            if (ticking) return;
            ticking = true;
            void buildStreamFrame(tok, tf)
              .then((frame) => writeEvent("tick", frame))
              .catch(() => {})
              .finally(() => {
                ticking = false;
              });
          }, 4_000);
          timer.unref();
        }
        return;
      }

      if (req.method === "GET" && path === "/v1/logo-proxy") {
        const parsedTarget = validateLogoUrlSyntax(url.searchParams.get("url"));
        const normalizedTarget = parsedTarget.toString();
        const catalog = await getLiveTokenCatalog(deps.jupiterApiKey);
        const allowlisted = catalog.some((t) => {
          if (!t.icon) return false;
          try {
            return new URL(t.icon).toString() === normalizedTarget;
          } catch {
            return false;
          }
        });
        if (!allowlisted) {
          sendJson(res, 403, { error: "Logo URL is not on verified catalog allowlist" }, cors);
          return;
        }
        const proxied = await fetchProxiedLogo(normalizedTarget);
        res.writeHead(200, {
          "content-type": proxied.contentType,
          "cache-control": "public, max-age=86400, immutable",
          "access-control-allow-origin": "*",
          "x-content-type-options": "nosniff",
          "content-security-policy": "default-src 'none'; sandbox",
        });
        res.end(proxied.body);
        return;
      }

      if (req.method === "GET" && path === "/v1/rebalance-quotes") {
        const quotes = await fetchRebalanceQuotes({
          oneClickApiKey: deps.oneClickApiKey,
          relayApiKey: deps.relayApiKey,
          hoodAddr: executors.robinhood?.getSolverAddress() ?? "0x9D5c87e2Ea18F5F2C7Cf509FDced53DE5536AD77",
          baseAddr: executors.base?.getSolverAddress() ?? "0x02151d84EF543e4EcEF117a1a17A7Eaa9b424f52",
          bnbAddr: executors.bnb?.getSolverAddress() ?? executors.base?.getSolverAddress() ?? "0x02151d84EF543e4EcEF117a1a17A7Eaa9b424f52",
          solAddr: executors.solana?.getSolverAddress() ?? "GLWAiWU726MQPCFGwZjFFGT2qADL39Wj2LJh6sSyBt6u",
          nearId: executors.near?.getSolverAddress() ?? "87ea8fb0343f98d7ef9bd08bcd4e241c8b15821b46a91788b24c5f3ea12a6b6c",
        });
        sendJson(res, 200, { routes: quotes }, cors);
        return;
      }

      if (req.method === "POST" && path === "/v1/demo/login") {
        const body = await readBody<{ inviteCode: string; clientFarAccountId?: string }>(req);
        const session = demoGuard.authenticateInvite(body.inviteCode ?? "", body.clientFarAccountId);
        // Fund invite account ONCE atomically via synchronous in-flight lock
        let fundedMsg =
          session.boundFarAccountId && session.farAccountId.toLowerCase() !== session.boundFarAccountId.toLowerCase()
            ? "invite-already-bound"
            : "existing-session";
        if (deps.demoFaucetTransport && demoGuard.tryBeginFunding(session.inviteId, session.farAccountId)) {
          let ok = false;
          const targetUsd = Math.min(session.budgetCapUsd, deps.demoInitialFundUsd ?? 10);
          const units = BigInt(Math.round(targetUsd * 1_000_000));
          try {
            const avail = await deps.demoFaucetTransport.getSolverPrivateUsdcBalance(config.farUsdcAssetId);
            if (avail >= units) {
              await deps.demoFaucetTransport.creditUserPrivateBalance(session.farAccountId, config.farUsdcAssetId, units);
              ok = true;
              fundedMsg = `funded-$${targetUsd.toFixed(2)}`;
            }
          } catch (e) {
            logEvent(40, "demo faucet topup skipped", { err: (e as Error).message });
          } finally {
            demoGuard.finishFunding(session.inviteId, targetUsd, ok);
          }
        }
        const cur = demoGuard.getSession(session.sessionToken)!;
        sendJson(
          res,
          200,
          {
            sessionToken: cur.sessionToken,
            inviteId: cur.inviteId,
            disposableRootHex: cur.disposableRootHex,
            farAccountId: cur.farAccountId,
            ...(cur.boundFarAccountId ? { boundFarAccountId: cur.boundFarAccountId } : {}),
            budgetCapUsd: cur.budgetCapUsd,
            maxSwapUsd: cur.maxSwapUsd,
            remainingUsd: cur.remainingUsd,
            fundedInitialUsd: cur.fundedInitialUsd,
            fundedNote: fundedMsg,
          },
          cors,
        );
        return;
      }

      if (req.method === "POST" && path === "/v1/beta/challenge") {
        if (!deps.betaAuth) {
          sendJson(res, 503, { error: "Private beta auth is not configured on this solver" }, cors);
          return;
        }
        if (!checkBetaChallengeRateLimit(req)) {
          sendJson(res, 429, { error: "Too many beta auth attempts — try again in a few minutes" }, cors);
          return;
        }
        const body = await readBody<{ inviteCode?: string; farAccountId?: string; publicKey?: string }>(req);
        const challenge = deps.betaAuth.issueChallenge(
          body.inviteCode ?? "",
          body.farAccountId ?? "",
          body.publicKey ?? "",
        );
        sendJson(res, 200, challenge, cors);
        return;
      }

      if (req.method === "POST" && path === "/v1/beta/verify") {
        if (!deps.betaAuth) {
          sendJson(res, 503, { error: "Private beta auth is not configured on this solver" }, cors);
          return;
        }
        const body = await readBody<{ challengeId?: string; signature?: string }>(req);
        const session = deps.betaAuth.verifyChallenge(body.challengeId ?? "", body.signature ?? "");
        sendJson(res, 200, session, cors);
        return;
      }

      if (req.method === "POST" && path === "/v1/beta/check-code") {
        if (!deps.betaAuth) {
          sendJson(res, 503, { error: "Private beta auth is not configured on this solver" }, cors);
          return;
        }
        const retryAfterSec = getCheckCodeRateLimitRetrySec(req);
        if (retryAfterSec > 0) {
          sendJson(res, 429, { error: "Too many invalid invite attempts", retryAfterSec }, cors);
          return;
        }
        const body = await readBody<{ code?: string }>(req);
        const status = deps.betaAuth.checkInviteCodeStatus(body.code ?? "");
        if (status === "wrong") {
          recordCheckCodeMiss(req);
        }
        sendJson(res, 200, { status }, cors);
        return;
      }

      if (req.method === "GET" && path === "/v1/beta/me/invites") {
        if (!deps.betaAuth) {
          sendJson(res, 503, { error: "Private beta auth is not configured on this solver" }, cors);
          return;
        }
        const { betaSession, invalidBetaToken } = resolveSession(req);
        if (invalidBetaToken || !betaSession) {
          sendJson(res, 401, { error: "Invalid or expired beta session" }, cors);
          return;
        }
        const profile = deps.betaAuth.getUserInviteProfile(betaSession.farAccountId);
        const earnings = deps.feeLedger?.getKolInviteEarnings(betaSession.farAccountId) ?? {
          weeks: [],
          paidCents: 0,
          nextPayoutCents: 0,
        };
        sendJson(
          res,
          200,
          {
            autoCode: profile.autoCode,
            link: profile.link,
            linkAtMs: profile.linkAtMs,
            oldLinks: profile.oldLinks,
            friendsCount: profile.friendsCount,
            canRenameAtMs: profile.canRenameAtMs,
            weeks: earnings.weeks,
            paidCents: earnings.paidCents,
            nextPayoutCents: earnings.nextPayoutCents,
          },
          cors,
        );
        return;
      }

      if (req.method === "POST" && path === "/v1/beta/me/invite-code") {
        if (!deps.betaAuth) {
          sendJson(res, 503, { error: "Private beta auth is not configured on this solver" }, cors);
          return;
        }
        const { betaSession, invalidBetaToken } = resolveSession(req);
        if (invalidBetaToken || !betaSession) {
          sendJson(res, 401, { error: "Invalid or expired beta session" }, cors);
          return;
        }
        const body = await readBody<{ code?: string }>(req);
        const updated = deps.betaAuth.setUserCustomInviteCode(betaSession.farAccountId, body.code ?? "");
        sendJson(res, 200, updated, cors);
        return;
      }

      // Live fill progress SSE + reload-recovery JSON snapshot (strictly owner-scoped)
      if (req.method === "GET" && path.startsWith("/v1/fills/")) {
        const { betaSession, demoSession: sess, invalidBetaToken } = resolveSession(req);
        if (invalidBetaToken || (!betaSession && !sess)) {
          sendJson(res, 401, { error: "Valid demo or beta session required" }, cors);
          return;
        }
        const callerFarId = (betaSession?.farAccountId ?? sess!.farAccountId).trim().toLowerCase();
        const rest = path.slice("/v1/fills/".length);
        const isEventsStream = rest.endsWith("/events");
        const quoteId = decodeURIComponent(isEventsStream ? rest.slice(0, -"/events".length) : rest).trim();
        if (!quoteId || quoteId.includes("/")) {
          sendJson(res, 404, { error: "Fill not found" }, cors);
          return;
        }
        const record = fillTracker.get(quoteId);
        if (!record) {
          sendJson(res, 404, { error: "Unknown or expired fill" }, cors);
          return;
        }
        if (record.farAccountId !== callerFarId) {
          sendJson(res, 403, { error: "Forbidden: fill belongs to another account" }, cors);
          return;
        }

        if (!isEventsStream) {
          sendJson(res, 200, toFillStatusSnapshot(record), cors);
          return;
        }

        // If already terminal, replay completed events and close immediately without consuming a live stream slot.
        if (isFillTerminal(record)) {
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
            "x-accel-buffering": "no",
            ...(cors ? { "access-control-allow-origin": cors, vary: "Origin" } : {}),
          });
          for (const ev of record.events) {
            res.write(`data: ${JSON.stringify(ev)}\n\n`);
          }
          res.end();
          return;
        }

        const acctStreams = activeFillStreamsByAccount.get(callerFarId) ?? 0;
        if (acctStreams >= maxFillStreamsPerAccount || activeFillStreamsGlobal >= maxFillStreamsGlobal) {
          sendJson(res, 429, { error: "Too many concurrent fill event streams" }, cors);
          return;
        }
        activeFillStreamsGlobal += 1;
        activeFillStreamsByAccount.set(callerFarId, acctStreams + 1);

        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
          ...(cors ? { "access-control-allow-origin": cors, vary: "Origin" } : {}),
        });
        res.write(": connected\n\n");
        let closed = false;
        let pingTimer: ReturnType<typeof setInterval> | null = null;
        let lifetimeTimer: ReturnType<typeof setTimeout> | null = null;
        let listener: ((ev: FillEvent) => void) | null = null;
        const cleanup = () => {
          if (closed) return;
          closed = true;
          if (pingTimer) clearInterval(pingTimer);
          if (lifetimeTimer) clearTimeout(lifetimeTimer);
          if (listener) record.subscribers.delete(listener);
          activeStreams.delete(cleanup);
          activeFillStreamsGlobal = Math.max(0, activeFillStreamsGlobal - 1);
          const nextAcct = (activeFillStreamsByAccount.get(callerFarId) ?? 1) - 1;
          if (nextAcct <= 0) activeFillStreamsByAccount.delete(callerFarId);
          else activeFillStreamsByAccount.set(callerFarId, nextAcct);
          try {
            res.end();
          } catch {}
        };
        activeStreams.add(cleanup);
        req.on("close", cleanup);
        res.on("close", cleanup);

        // Replay prior events first
        let sawTerminal = false;
        for (const ev of record.events) {
          res.write(`data: ${JSON.stringify(ev)}\n\n`);
          if (TERMINAL_FILL_STATES.has(ev.state)) sawTerminal = true;
        }
        if (sawTerminal) {
          cleanup();
          return;
        }

        listener = (ev: FillEvent) => {
          if (closed) return;
          res.write(`data: ${JSON.stringify(ev)}\n\n`);
          if (TERMINAL_FILL_STATES.has(ev.state)) {
            cleanup();
          }
        };
        record.subscribers.add(listener);
        pingTimer = setInterval(() => {
          if (!closed) res.write(": ping\n\n");
        }, 20_000);
        pingTimer.unref();
        lifetimeTimer = setTimeout(cleanup, maxFillStreamLifetimeMs);
        lifetimeTimer.unref();
        return;
      }

      if (req.method === "POST" && path === "/v1/demo/pause") {
        if (!isValidAdminToken(req, deps.founderAdminToken)) {
          sendJson(res, 403, { error: "Forbidden" }, cors);
          return;
        }
        const body = await readBody<{ paused: boolean }>(req);
        const nextPaused = Boolean(body.paused);
        demoGuard.setPaused(nextPaused);
        deps.betaAuth?.setPaused(nextPaused);
        logEvent(30, "founder pause toggled", { paused: isGloballyPaused() });
        sendJson(res, 200, { paused: isGloballyPaused() }, cors);
        return;
      }

      if (req.method === "POST" && path === "/v1/admin/demo-invites") {
        if (!isValidAdminToken(req, deps.founderAdminToken)) {
          sendJson(res, 403, { error: "Forbidden" }, cors);
          return;
        }
        const body = await readBody<{ code?: string; codes?: readonly string[] }>(req);
        const rawCodes = Array.isArray(body.codes)
          ? body.codes
          : typeof body.code === "string"
            ? [body.code]
            : [];
        if (rawCodes.length === 0 || rawCodes.length > 50) {
          sendJson(res, 400, { error: "Provide between 1 and 50 demo invite codes" }, cors);
          return;
        }
        const trimmedCodes = rawCodes.map((c) => (typeof c === "string" ? c.trim() : ""));
        if (trimmedCodes.some((c) => !/^[A-Za-z0-9._-]{6,64}$/.test(c))) {
          sendJson(res, 400, { error: "Each demo code must be 6-64 characters using A-Z, a-z, 0-9, '.', '_', or '-'" }, cors);
          return;
        }
        const minted = trimmedCodes.map((c) => demoGuard.addInvite(c));
        logEvent(30, "founder demo invites minted", { count: minted.length });
        sendJson(res, 200, { minted }, cors);
        return;
      }

      if (req.method === "POST" && path === "/v1/admin/beta-invites") {
        if (!isValidAdminToken(req, deps.founderAdminToken)) {
          sendJson(res, 403, { error: "Forbidden" }, cors);
          return;
        }
        if (!deps.betaAuth) {
          sendJson(res, 503, { error: "Private beta auth is not configured on this solver" }, cors);
          return;
        }
        const body = await readBody<{ inviteSpec?: string; inviteSpecs?: readonly string[] }>(req);
        const specs = Array.isArray(body.inviteSpecs)
          ? body.inviteSpecs
          : typeof body.inviteSpec === "string"
            ? [body.inviteSpec]
            : [];
        if (specs.length === 0 || specs.length > 50) {
          sendJson(res, 400, { error: "Provide between 1 and 50 invite specs" }, cors);
          return;
        }
        const minted = specs.map((s) => deps.betaAuth!.addInvite(s));
        logEvent(30, "founder beta invites minted", { count: minted.length });
        sendJson(res, 200, { minted }, cors);
        return;
      }

      if (req.method === "POST" && path === "/v1/admin/beta-invites/revoke") {
        if (!isValidAdminToken(req, deps.founderAdminToken)) {
          sendJson(res, 403, { error: "Forbidden" }, cors);
          return;
        }
        if (!deps.betaAuth) {
          sendJson(res, 503, { error: "Private beta auth is not configured on this solver" }, cors);
          return;
        }
        const body = await readBody<{ inviteId?: string }>(req);
        const result = deps.betaAuth.revokeInvite(body.inviteId ?? "");
        logEvent(30, "founder beta invite revoked", { inviteId: result.inviteId, revoked: result.revoked });
        sendJson(res, 200, result, cors);
        return;
      }

      if (req.method === "POST" && path === "/v1/admin/invite-tag") {
        if (!isValidAdminToken(req, deps.founderAdminToken)) {
          sendJson(res, 403, { error: "Forbidden" }, cors);
          return;
        }
        const body = await readBody<{ inviteId?: string; tag?: string | null }>(req);
        if (!body || typeof body !== "object") {
          sendJson(res, 400, { error: "Valid JSON object is required" }, cors);
          return;
        }
        const inviteId = typeof body.inviteId === "string" ? body.inviteId.trim() : "";
        if (!inviteId || inviteId.length > 80) {
          sendJson(res, 400, { error: "Valid inviteId is required" }, cors);
          return;
        }
        const rawTag = typeof body.tag === "string" ? body.tag.trim().slice(0, 60) : "";
        const nextTags = new Map(inviteTags);
        if (!rawTag) {
          nextTags.delete(inviteId);
        } else {
          if (!nextTags.has(inviteId) && nextTags.size >= 500) {
            sendJson(res, 400, { error: "Invite tag limit reached" }, cors);
            return;
          }
          nextTags.set(inviteId, rawTag);
        }
        if (inviteTagsPath) {
          atomicWriteJson(inviteTagsPath, Object.fromEntries(nextTags.entries()));
        }
        inviteTags.clear();
        for (const [k, v] of nextTags) inviteTags.set(k, v);
        sendJson(res, 200, { inviteId, tag: rawTag || null }, cors);
        return;
      }

      if (req.method === "GET" && path === "/v1/admin/telemetry") {
        if (!isValidAdminToken(req, deps.founderAdminToken)) {
          sendJson(res, 403, { error: "Forbidden" }, cors);
          return;
        }
        const demoInvites = demoGuard.getInviteTelemetry();
        const demoOpened = demoInvites.filter((row) => row.status !== "NOT_OPENED").length;
        const demoTraded = demoInvites.filter((row) => row.status === "TRADED").length;
        const [limits, solverUsdcRaw, faucetUsdcRaw] = await Promise.all([
          deps.autoRebalancer?.computeInstantLimits
            ? deps.autoRebalancer.computeInstantLimits(config.betaMaxSwapUsd).catch(() => null)
            : Promise.resolve(null),
          deps.settlement.getSolverPrivateUsdcBalance
            ? deps.settlement.getSolverPrivateUsdcBalance(config.farUsdcAssetId).catch(() => null)
            : Promise.resolve(null),
          deps.demoFaucetTransport
            ? deps.demoFaucetTransport.getSolverPrivateUsdcBalance(config.farUsdcAssetId).catch(() => null)
            : Promise.resolve(null),
        ]);
        const solverFarId = deps.settlement.getSolverFarId();
        const demoFaucetFarId = deps.demoFaucetTransport?.getSolverFarId() ?? null;
        const rawBeta = deps.betaAuth?.getFunnelTelemetry() ?? null;
        const beta = rawBeta
          ? {
              ...rawBeta,
              invites: rawBeta.invites.map((row) => ({
                ...row,
                tag: inviteTags.get(row.inviteId) ?? null,
              })),
            }
          : null;
        sendJson(
          res,
          200,
          {
            asOf: new Date().toISOString(),
            paused: isGloballyPaused(),
            feeConfig: config.fees,
            fees: deps.feeLedger?.getTelemetrySnapshot() ?? null,
            beta,
            demo: {
              totalInvites: demoInvites.length,
              openedCount: demoOpened,
              tradedCount: demoTraded,
            },
            accounts: {
              solverFarId,
              solverUsdcUsd: solverUsdcRaw !== null ? Number(solverUsdcRaw) / 1e6 : null,
              demoFaucetFarId,
              demoFaucetUsdcUsd: faucetUsdcRaw !== null ? Number(faucetUsdcRaw) / 1e6 : null,
              faucetSameAsSolver: Boolean(demoFaucetFarId && demoFaucetFarId === solverFarId),
            },
            floats: ledger.snapshot(),
            limits,
            rebalancer: deps.autoRebalancer?.getStatus() ?? null,
          },
          cors,
        );
        return;
      }

      if (req.method === "POST" && path === "/v1/admin/topup-quote") {
        if (!isValidAdminToken(req, deps.founderAdminToken)) {
          sendJson(res, 403, { error: "Forbidden" }, cors);
          return;
        }
        const rawBody = await readBody<unknown>(req);
        if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
          sendJson(res, 400, { error: "Invalid JSON body" }, cors);
          return;
        }
        const body = rawBody as {
          target?: unknown;
          assetKey?: unknown;
          amountUsd?: unknown;
          refundTo?: unknown;
        };
        const target =
          body.target === "solver"
            ? "solver"
            : body.target === "faucet" || body.target === undefined
              ? "faucet"
              : null;
        if (!target) {
          sendJson(res, 400, { error: "target must be 'faucet' or 'solver'" }, cors);
          return;
        }
        const TOPUP_ASSETS: Readonly<
          Record<
            string,
            {
              readonly chain: string;
              readonly label: string;
              readonly symbol: string;
              readonly decimals: number;
              readonly assetId: string;
              readonly refundChain?: ChainId;
              readonly addrKind: "near" | "evm" | "solana";
            }
          >
        > = {
          "near-usdc": {
            chain: "near",
            label: "NEAR (USDC)",
            symbol: "USDC",
            decimals: 6,
            assetId: "nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1",
            refundChain: "near",
            addrKind: "near",
          },
          "near-usdt": {
            chain: "near",
            label: "NEAR (USDT)",
            symbol: "USDT",
            decimals: 6,
            assetId: "nep141:usdt.tether-token.near",
            refundChain: "near",
            addrKind: "near",
          },
          "base-usdc": {
            chain: "base",
            label: "Base (USDC)",
            symbol: "USDC",
            decimals: 6,
            assetId: "nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near",
            refundChain: "base",
            addrKind: "evm",
          },
          "bsc-usdc": {
            chain: "bsc",
            label: "BNB Chain (USDC)",
            symbol: "USDC",
            decimals: 18,
            assetId: "nep141:bnb-0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d.omdep.near",
            refundChain: "bnb",
            addrKind: "evm",
          },
          "bsc-usdt": {
            chain: "bsc",
            label: "BNB Chain (USDT)",
            symbol: "USDT",
            decimals: 18,
            assetId: "nep141:bnb-0x55d398326f99059ff775485246999027b3197955.omdep.near",
            refundChain: "bnb",
            addrKind: "evm",
          },
          "sol-usdc": {
            chain: "solana",
            label: "Solana (USDC)",
            symbol: "USDC",
            decimals: 6,
            assetId: "nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near",
            refundChain: "solana",
            addrKind: "solana",
          },
          // No Arbitrum/Ethereum executor in SUPPORTED_CHAINS — require explicit user refundTo so refunds never strand
          "arb-usdc": {
            chain: "arbitrum",
            label: "Arbitrum (USDC)",
            symbol: "USDC",
            decimals: 6,
            assetId: "nep141:arb-0xaf88d065e77c8cc2239327c5edb3a432268e5831.omft.near",
            addrKind: "evm",
          },
          "eth-usdc": {
            chain: "ethereum",
            label: "Ethereum (USDC)",
            symbol: "USDC",
            decimals: 6,
            assetId: "nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near",
            addrKind: "evm",
          },
        };
        const assetKey = typeof body.assetKey === "string" ? body.assetKey.trim().toLowerCase() : "";
        if (!Object.hasOwn(TOPUP_ASSETS, assetKey)) {
          sendJson(res, 400, { error: "Unsupported top-up asset" }, cors);
          return;
        }
        const asset = TOPUP_ASSETS[assetKey]!;
        if (
          typeof body.amountUsd !== "number" ||
          !Number.isFinite(body.amountUsd) ||
          body.amountUsd < 5 ||
          body.amountUsd > 10_000
        ) {
          sendJson(res, 400, { error: "amountUsd must be a number between $5 and $10,000" }, cors);
          return;
        }
        const amountUsd = body.amountUsd;
        const transport = target === "faucet" ? deps.demoFaucetTransport : deps.settlement;
        if (!transport?.createAdminDepositQuote) {
          sendJson(
            res,
            400,
            { error: target === "faucet" ? "Demo faucet is not configured" : "Deposit quote is unavailable on this transport" },
            cors,
          );
          return;
        }
        const customRefund = typeof body.refundTo === "string" ? body.refundTo.trim() : "";
        const defaultRefund = asset.refundChain ? executors[asset.refundChain]?.getSolverAddress() ?? "" : "";
        const refundTo = customRefund || defaultRefund;
        if (!refundTo) {
          sendJson(res, 400, { error: `Enter your own refund address on ${asset.chain}` }, cors);
          return;
        }
        let validRefund = false;
        if (asset.addrKind === "evm") {
          validRefund = /^0x[0-9a-fA-F]{40}$/.test(refundTo) && !/^0x0{40}$/.test(refundTo);
        } else if (asset.addrKind === "solana") {
          try {
            validRefund = b58Decode(refundTo).length === 32;
          } catch {
            validRefund = false;
          }
        } else {
          validRefund =
            /^[0-9a-f]{64}$/.test(refundTo) ||
            /^(?=.{2,64}$)(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/.test(refundTo);
        }
        if (!validRefund) {
          sendJson(res, 400, { error: `Invalid ${asset.chain} refund address format` }, cors);
          return;
        }
        const cents = BigInt(Math.round(amountUsd * 100));
        const normalizedUsd = Number(cents) / 100;
        const amountRaw = (cents * 10n ** BigInt(asset.decimals - 2)).toString();
        const quote = await transport.createAdminDepositQuote({
          originAsset: asset.assetId,
          destinationAsset: config.farUsdcAssetId,
          amountRaw,
          amountUsd: normalizedUsd,
          refundTo,
          originAddrKind: asset.addrKind,
          slippageBps: 100,
        });
        logEvent(30, "founder topup quote created", { target, assetKey, amountUsd: normalizedUsd });
        sendJson(
          res,
          200,
          {
            target,
            assetKey,
            originChain: asset.chain,
            originLabel: asset.label,
            originSymbol: asset.symbol,
            amountUsd: normalizedUsd,
            ...quote,
          },
          cors,
        );
        return;
      }

      if (req.method === "GET" && path === "/v1/admin/topup-status") {
        if (!isValidAdminToken(req, deps.founderAdminToken)) {
          sendJson(res, 403, { error: "Forbidden" }, cors);
          return;
        }
        const depositAddress = (url.searchParams.get("depositAddress") ?? "").trim();
        if (!depositAddress || depositAddress.length < 8 || depositAddress.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(depositAddress)) {
          sendJson(res, 400, { error: "Valid depositAddress is required" }, cors);
          return;
        }
        const faucetGetStatus = deps.demoFaucetTransport?.getDepositStatus;
        const getStatus = deps.settlement.getDepositStatus
          ? (addr: string) => deps.settlement.getDepositStatus!(addr)
          : faucetGetStatus
            ? (addr: string) => faucetGetStatus.call(deps.demoFaucetTransport, addr)
            : null;
        if (!getStatus) {
          sendJson(res, 400, { error: "Deposit status is unavailable on this transport" }, cors);
          return;
        }
        const status = await getStatus(depositAddress);
        sendJson(res, 200, status, cors);
        return;
      }

      if (req.method === "GET" && path === "/v1/admin/invites") {
        if (!isValidAdminToken(req, deps.founderAdminToken)) {
          sendJson(res, 403, { error: "Forbidden" }, cors);
          return;
        }
        const invites = demoGuard.getInviteTelemetry().map((row) => ({
          ...row,
          tag: inviteTags.get(row.inviteId) ?? null,
        }));
        const openedCount = invites.filter((row) => row.status !== "NOT_OPENED").length;
        const tradedCount = invites.filter((row) => row.status === "TRADED").length;
        sendJson(
          res,
          200,
          {
            paused: demoGuard.isPaused(),
            maxBudgetUsd: demoGuard.maxBudgetUsd,
            maxSwapUsd: demoGuard.maxSwapUsd,
            totalInvites: invites.length,
            openedCount,
            tradedCount,
            invites,
          },
          cors,
        );
        return;
      }

      // 1Click proxy keeping ONECLICK_API_KEY strictly server-side, locked in Demo Mode,
      // and strictly session-scoped to self-funded deposits/withdrawals in Private Beta Mode.
      if (path.startsWith("/v1/rail/")) {
        const rawOcPath = path.replace(/^\/v1\/rail/, "");
        const ocPath = rawOcPath === "/tokens" ? "/v0/tokens" : rawOcPath;
        if (req.method === "GET" && ocPath === "/v0/tokens") {
          const nowMs = Date.now();
          if (railTokensCache && nowMs - railTokensCache.fetchedAtMs < RAIL_TOKENS_CACHE_TTL_MS) {
            res.writeHead(200, {
              "content-type": "application/json",
              "cache-control": "public, max-age=300",
              ...(cors ? { "access-control-allow-origin": cors, vary: "Origin" } : {}),
            });
            res.end(railTokensCache.text);
            return;
          }
          const hdrs: Record<string, string> = { accept: "application/json" };
          if (deps.oneClickApiKey) hdrs.authorization = `Bearer ${deps.oneClickApiKey}`;
          const r = await fetch("https://1click.chaindefuser.com/v0/tokens", {
            method: "GET",
            headers: hdrs,
            signal: AbortSignal.timeout(15_000),
          });
          const text = await r.text();
          if (r.ok) {
            railTokensCache = { text, fetchedAtMs: nowMs };
          }
          res.writeHead(r.status, {
            "content-type": "application/json",
            ...(cors ? { "access-control-allow-origin": cors, vary: "Origin" } : {}),
          });
          res.end(text);
          return;
        }
        const allowed = ["/v0/auth/authenticate", "/v0/account/balances", "/v0/quote", "/v0/generate-intent", "/v0/submit-intent", "/v0/status"];
        if (!allowed.includes(ocPath)) {
          sendJson(res, 404, { error: "Unsupported rail proxy path" }, cors);
          return;
        }
        if (isGloballyPaused()) {
          sendJson(res, 503, { error: "Solver paused" }, cors);
          return;
        }
        const { betaSession, demoSession: sess, invalidBetaToken } = resolveSession(req);
        if (invalidBetaToken) {
          sendJson(res, 401, { error: "Invalid or expired beta session" }, cors);
          return;
        }
        if (deps.demoModeOnly && (req.method === "POST" || ocPath === "/v0/status") && !sess && !betaSession) {
          sendJson(res, 401, { error: "Valid demo or beta session required" }, cors);
          return;
        }

        if (req.method === "GET" && ocPath === "/v0/status") {
          const dep = url.searchParams.get("depositAddress")?.trim() ?? "";
          const memo = url.searchParams.get("depositMemo")?.trim() || undefined;
          if (!dep) {
            sendJson(res, 400, { error: "depositAddress is required" }, cors);
            return;
          }
          if (betaSession) {
            if (!isRailDepositPermitted(dep, betaSession, memo)) {
              sendJson(res, 403, { error: "Deposit status permitted only for your session quotes" }, cors);
              return;
            }
          } else if (deps.demoModeOnly || sess) {
            if (!isRailDepositPermitted(dep, null, memo)) {
              sendJson(res, 403, { error: "Demo deposit status permitted only for Solver quote deposits" }, cors);
              return;
            }
          }
        }

        let rawBody: string | undefined;
        if (req.method === "POST") {
          const parsed = await readBody<Record<string, unknown>>(req);
          if (betaSession) {
            if (ocPath === "/v0/quote") {
              try {
                deps.betaAuth!.assertRailQuoteAllowed(betaSession, parsed, {
                  solverFarId: settlement.getSolverFarId(),
                });
              } catch (e) {
                sendJson(res, 403, { error: (e as Error).message }, cors);
                return;
              }
            } else if (ocPath === "/v0/generate-intent") {
              const dep = String(parsed.depositAddress ?? "");
              const signerId = typeof parsed.signerId === "string" ? parsed.signerId.trim().toLowerCase() : "";
              if (!isRailDepositPermitted(dep, betaSession)) {
                sendJson(res, 403, { error: "Beta generate-intent permitted only for your session quotes" }, cors);
                return;
              }
              if (signerId && signerId !== betaSession.farAccountId.toLowerCase()) {
                sendJson(res, 403, { error: "Beta generate-intent signerId must match authenticated account" }, cors);
                return;
              }
            } else if (ocPath === "/v0/submit-intent") {
              const signed = parsed.signedData as { payload?: string } | undefined;
              const p = JSON.parse(String(signed?.payload ?? "{}")) as {
                verifying_contract?: string;
                signer_id?: string;
                intents?: Array<{ intent?: string; receiver_id?: string }>;
              };
              const valid =
                p.verifying_contract === "intents.far" &&
                typeof p.signer_id === "string" &&
                p.signer_id.toLowerCase() === betaSession.farAccountId.toLowerCase() &&
                (p.intents ?? []).length > 0 &&
                (p.intents ?? []).every(
                  (i) => i.intent === "transfer" && i.receiver_id && isRailDepositPermitted(i.receiver_id, betaSession),
                );
              if (!valid) {
                sendJson(res, 403, { error: "Beta submit-intent permitted only for your session quotes" }, cors);
                return;
              }
            }
          } else if (deps.demoModeOnly || sess) {
            if (ocPath === "/v0/quote") {
              if (parsed.recipientType === "DESTINATION_CHAIN") {
                demoGuard.assertWithdrawAllowed(demoToken, Boolean(deps.demoModeOnly));
              }
              if (
                parsed.depositType !== "CONFIDENTIAL_INTENTS" ||
                parsed.recipientType !== "CONFIDENTIAL_INTENTS" ||
                parsed.recipient !== settlement.getSolverFarId() ||
                parsed.originAsset !== config.farUsdcAssetId ||
                parsed.destinationAsset !== config.farUsdcAssetId
              ) {
                sendJson(res, 403, { error: "Demo rail quotes are locked strictly to BlindFill Solver settlements" }, cors);
                return;
              }
            } else if (ocPath === "/v0/generate-intent") {
              const dep = String(parsed.depositAddress ?? "");
              if (!isRailDepositPermitted(dep, null)) {
                sendJson(res, 403, { error: "Demo generate-intent permitted only for Solver quote deposits" }, cors);
                return;
              }
            } else if (ocPath === "/v0/submit-intent") {
              const signed = parsed.signedData as { payload?: string } | undefined;
              const p = JSON.parse(String(signed?.payload ?? "{}")) as {
                verifying_contract?: string;
                intents?: Array<{ intent?: string; receiver_id?: string }>;
              };
              const valid =
                p.verifying_contract === "intents.far" &&
                (p.intents ?? []).length > 0 &&
                (p.intents ?? []).every((i) => i.intent === "transfer" && i.receiver_id && isRailDepositPermitted(i.receiver_id, null));
              if (!valid) {
                sendJson(res, 403, { error: "Demo submit-intent permitted only for Solver quote deposits" }, cors);
                return;
              }
            }
          }
          rawBody = JSON.stringify(parsed);
        }

        const hdrs: Record<string, string> = { "content-type": "application/json" };
        if (ocPath === "/v0/account/balances") {
          if (typeof req.headers.authorization === "string") hdrs.authorization = req.headers.authorization;
        } else if (ocPath !== "/v0/auth/authenticate" && deps.oneClickApiKey) {
          hdrs.authorization = `Bearer ${deps.oneClickApiKey}`;
        }
        const targetUrl = `https://1click.chaindefuser.com${ocPath}${url.search}`;
        let r: Response;
        try {
          r = await fetch(targetUrl, {
            method: req.method,
            headers: hdrs,
            body: rawBody,
            signal: AbortSignal.timeout(25_000),
          });
        } catch (railErr) {
          deps.settlementHealthMonitor?.recordFailure(railErr);
          throw railErr;
        }
        const text = await r.text();
        if (r.ok && (ocPath === "/v0/quote" || ocPath === "/v0/submit-intent")) {
          deps.settlementHealthMonitor?.recordSuccess();
        } else if (!r.ok && (r.status >= 500 || isHtmlOrCloudflareBody(text))) {
          // Never let user-initiated proxied 400s trip global settlementHealth; only 5xx or HTML/Cloudflare outages
          deps.settlementHealthMonitor?.recordFailure(text, r.status);
        }
        if (ocPath === "/v0/quote" && r.ok) {
          try {
            const qj = JSON.parse(text) as { quote?: { depositAddress?: string; depositMemo?: string } };
            if (qj.quote?.depositAddress) {
              registerRailDeposit(
                qj.quote.depositAddress,
                betaSession ? { kind: "beta", farAccountId: betaSession.farAccountId.toLowerCase() } : { kind: "solver" },
                qj.quote.depositMemo,
              );
            }
          } catch {}
        }
        res.writeHead(r.status, {
          "content-type": "application/json",
          ...(cors ? { "access-control-allow-origin": cors } : {}),
        });
        res.end(text);
        return;
      }

      // RPC proxy for privacy-preserving W_i reads and authenticated client-signed broadcasts
      // (prevents single browser IP clustering on public RPCs)
      if (req.method === "POST" && path.startsWith("/v1/rpc-proxy/")) {
        const chain = path.split("/").pop() as ChainId;
        const rpcMap: Record<ChainId, string> = {
          near: config.nearRpcs[0],
          solana: config.solRpcs[0],
          base: config.baseRpcs[0],
          robinhood: config.hoodRpcs[0],
          bnb: config.bnbRpcs[0],
        };
        const target = rpcMap[chain];
        if (!target) {
          sendJson(res, 404, { error: `Unknown chain ${chain}` }, cors);
          return;
        }
        const body = await readBody<Record<string, unknown>>(req);
        const method = String(body.method ?? "");
        const isAllowedRead = RPC_READ_METHODS_BY_CHAIN[chain].has(method);
        const isAllowedBroadcast = RPC_BROADCAST_METHODS_BY_CHAIN[chain].has(method);
        if (!isAllowedRead && !isAllowedBroadcast) {
          sendJson(res, 403, { error: `RPC proxy blocked method (${method}) on ${chain}` }, cors);
          return;
        }
        if (isAllowedBroadcast) {
          const { betaSession, demoSession: sess, invalidBetaToken } = resolveSession(req);
          if (invalidBetaToken || (!betaSession && !sess)) {
            sendJson(res, 401, { error: "Valid session required for RPC broadcast" }, cors);
            return;
          }
          const sessionKey = betaSession?.farAccountId ?? sess!.farAccountId;
          if (!checkRpcBroadcastRateLimit(sessionKey)) {
            sendJson(res, 429, { error: "RPC broadcast rate limit exceeded — try again shortly" }, cors);
            return;
          }
        }
        let r: Response;
        try {
          r = await fetch(target, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(10_000),
          });
        } catch (err) {
          logEvent(40, "rpc-proxy upstream error", {
            chain,
            target: redactRpcUrl(target),
            err: redactErrorText(err, target),
          });
          sendJson(res, 502, { error: `Upstream ${chain} RPC error` }, cors);
          return;
        }
        if (!r.ok) {
          logEvent(40, "rpc-proxy upstream status", {
            chain,
            target: redactRpcUrl(target),
            status: r.status,
          });
          sendJson(res, 502, { error: `Upstream ${chain} RPC error (HTTP ${r.status})` }, cors);
          return;
        }
        const txt = await r.text();
        res.writeHead(r.status, {
          "content-type": "application/json",
          ...(cors ? { "access-control-allow-origin": cors } : {}),
        });
        res.end(txt);
        return;
      }

      if (req.method === "POST" && path === "/v1/quote") {
        if (isGloballyPaused()) throw new Error("Solver paused");
        const { betaSession, demoSession: sess, invalidBetaToken } = resolveSession(req);
        if (invalidBetaToken) {
          sendJson(res, 401, { error: "Invalid or expired beta session" }, cors);
          return;
        }
        if (deps.demoModeOnly && !sess && !betaSession) {
          sendJson(res, 401, { error: "Valid demo or beta session required" }, cors);
          return;
        }
        const body = await readBody<SolverQuoteRequest>(req);
        const ex = executors[body.chain];
        if (!ex) throw new Error(`Executor for ${body.chain} not configured`);

        const hasPayTotal = body.payTotal !== undefined && String(body.payTotal).trim() !== "";
        const hasAmountIn = body.amountIn !== undefined && String(body.amountIn).trim() !== "";
        if (!hasPayTotal && !hasAmountIn) {
          throw new Error("Invalid positive integer amountIn or payTotal");
        }
        if (hasPayTotal && !/^[1-9]\d*$/.test(String(body.payTotal))) {
          throw new Error("Invalid positive integer payTotal");
        }
        if (!hasPayTotal && !/^[1-9]\d*$/.test(String(body.amountIn))) {
          throw new Error("Invalid positive integer amountIn");
        }

        const feeMode: TradeFeeMode = betaSession ? "terminal" : sess ? "demo" : "partner_sdk";
        const isDiscounted = betaSession
          ? Boolean(betaSession.isDiscounted ?? (betaSession.isFoundingBeta || Boolean(betaSession.kolId)))
          : false;
        const demoBuySpreadBps = config.fees.buyFeeBps;
        const computeBuyFeeFor = (swapUsd: number) =>
          computeTradeFee(
            {
              mode: feeMode,
              side: "buy",
              usdAmount: swapUsd,
              isDiscounted,
              kolId: betaSession?.kolId,
              builderCode: body.builderCode,
              builderFeeBps: body.builderFeeBps,
              demoSpreadBps: demoBuySpreadBps,
            },
            config.fees,
          );

        const capCheckUsd = hasPayTotal
          ? Number(body.payTotal) / 1_000_000
          : Number(body.amountIn) / 1_000_000;
        if (!Number.isFinite(capCheckUsd) || capCheckUsd <= 0) throw new Error("Swap amount must be positive");
        if (betaSession) {
          deps.betaAuth!.assertSwapAllowed(betaSession, capCheckUsd);
        } else if (sess && capCheckUsd > sess.maxSwapUsd + 0.05) {
          throw new Error(`Demo swap cap $${sess.maxSwapUsd.toFixed(2)} exceeded ($${capCheckUsd.toFixed(2)})`);
        }

        const tokenOut = validateChainTokenAddress(body.chain, body.tokenOut);
        const tok = await resolveVerifiedCatalogToken(body.chain, tokenOut, deps.jupiterApiKey);

        let bq: BuyQuoteResult;
        let feeBreakdown: ReturnType<typeof computeTradeFee>;
        let payUnits: bigint;

        if (hasPayTotal) {
          const payTotalMicro = BigInt(body.payTotal!);
          const probeRateBps = computeBuyFeeFor(100).totalFeeBps;
          const probeSwapUsd = Math.max(0.05, (Number(payTotalMicro) / 1_000_000) / (1 + probeRateBps / 10_000));
          const probeQuote = await ex.quoteBuy(tokenOut, probeSwapUsd, body.slippageBps || 300, tok?.priceUsd ?? 0);
          const overheadMicro = BigInt(Math.max(0, Math.round(probeQuote.refundableOverhead.usdEstimate * 1_000_000)));
          if (payTotalMicro <= overheadMicro) {
            throw new Error(
              `Amount ($${(Number(payTotalMicro) / 1e6).toFixed(2)}) is too small to cover refundable gas deposit ($${probeQuote.refundableOverhead.usdEstimate.toFixed(2)})`,
            );
          }

          let swapMicro = ((payTotalMicro - overheadMicro) * 10_000n) / BigInt(10_000 + probeRateBps);
          if (swapMicro <= 0n) {
            throw new Error("Swap amount after fee and gas deposit must be positive");
          }
          feeBreakdown = computeBuyFeeFor(Number(swapMicro) / 1_000_000);
          for (let attempt = 0; attempt < 4; attempt++) {
            const candidatePay = swapMicro + overheadMicro + feeBreakdown.totalFeeMicroUsdc;
            if (candidatePay <= payTotalMicro) break;
            const excess = candidatePay - payTotalMicro;
            if (swapMicro <= excess) {
              throw new Error("Swap amount after fee and gas deposit must be positive");
            }
            swapMicro -= excess;
            feeBreakdown = computeBuyFeeFor(Number(swapMicro) / 1_000_000);
          }

          const netSwapUsd = Number(swapMicro) / 1_000_000;
          bq =
            Math.abs(netSwapUsd - probeSwapUsd) < 0.000001
              ? probeQuote
              : await ex.quoteBuy(tokenOut, netSwapUsd, body.slippageBps || 300, tok?.priceUsd ?? 0);
          const finalOverheadMicro = BigInt(Math.max(0, Math.round(bq.refundableOverhead.usdEstimate * 1_000_000)));
          payUnits = swapMicro + finalOverheadMicro + feeBreakdown.totalFeeMicroUsdc;
          if (payUnits > payTotalMicro) {
            const overflow = payUnits - payTotalMicro;
            if (swapMicro <= overflow) {
              throw new Error("Swap amount after fee and gas deposit must be positive");
            }
            swapMicro -= overflow;
            feeBreakdown = computeBuyFeeFor(Number(swapMicro) / 1_000_000);
            bq = await ex.quoteBuy(tokenOut, Number(swapMicro) / 1_000_000, body.slippageBps || 300, tok?.priceUsd ?? 0);
            const clampedOverheadMicro = BigInt(Math.max(0, Math.round(bq.refundableOverhead.usdEstimate * 1_000_000)));
            payUnits = swapMicro + clampedOverheadMicro + feeBreakdown.totalFeeMicroUsdc;
            if (payUnits > payTotalMicro) {
              payUnits = payTotalMicro;
            }
          }
        } else {
          const usdAmount = Number(body.amountIn) / 1_000_000;
          bq = await ex.quoteBuy(tokenOut, usdAmount, body.slippageBps || 300, tok?.priceUsd ?? 0);
          feeBreakdown = computeBuyFeeFor(usdAmount);
          const basePayUnits = BigInt(Math.round((usdAmount + bq.refundableOverhead.usdEstimate) * 1_000_000));
          payUnits = basePayUnits + feeBreakdown.totalFeeMicroUsdc;
        }

        const quoteId = `q_${randomUUID().slice(0, 12)}`;
        const reserveAmt = BigInt(bq.amountInNative) + BigInt(bq.refundableOverhead.nativeAmount);
        ledger.reserve(quoteId, body.chain, reserveAmt, 15_000);
        const payUsd = Number(payUnits) / 1_000_000;

        let expectedDepositAddress: string | undefined;
        let expectedPayload: string | undefined;
        const expectedUserFarId = betaSession?.farAccountId ?? sess?.farAccountId ?? body.userFarId;
        if (settlement.preparePaymentForQuote) {
          if (!expectedUserFarId) {
            ledger.release(quoteId);
            throw new Error("userFarId is required to mint a payment-bound quote");
          }
          try {
            const prepPay = await settlement.preparePaymentForQuote({
              userFarId: expectedUserFarId,
              assetId: config.farUsdcAssetId,
              amount: payUnits.toString(),
            });
            deps.settlementHealthMonitor?.recordSuccess();
            expectedDepositAddress = prepPay.depositAddress;
            expectedPayload = prepPay.unsignedPayload;
            registerRailDeposit(prepPay.depositAddress, { kind: "solver" });
          } catch (e) {
            deps.settlementHealthMonitor?.recordFailure(e);
            ledger.release(quoteId);
            throw e;
          }
        }

        const response: SolverQuoteResponse = {
          quoteId,
          chain: body.chain,
          side: "buy",
          tokenIn: body.tokenIn,
          tokenOut,
          solverFarId: settlement.getSolverFarId(),
          solverChainAddress: bq.solverChainAddress,
          payAsset: config.farUsdcAssetId,
          payAmount: payUnits.toString(),
          payAmountUsd: Number(payUsd.toFixed(4)),
          depositAddress: expectedDepositAddress,
          unsignedPaymentPayload: expectedPayload,
          expectedOut: bq.expectedOut,
          minAmountOut: bq.minAmountOut,
          expectedOutUsd: bq.expectedOutUsd,
          solverSpreadBps: feeMode === "terminal" ? feeBreakdown.totalFeeBps : feeBreakdown.protocolFeeBps,
          builderFeeBps: feeBreakdown.builderFeeBps,
          refundableOverhead: bq.refundableOverhead,
          gasIncluded: true,
          expiresAtMs: Date.now() + 15_000,
          demoCapped: Boolean(sess),
          feeBreakdown: toFeeBreakdownSummary(feeBreakdown),
        };
        buyQuotes.set(quoteId, {
          response,
          buyQuote: bq,
          reserveAmt,
          expectedDepositAddress,
          expectedPayload,
          expectedUserFarId,
          feeMode,
          feeBreakdown,
          ...(betaSession ? { betaInviteId: betaSession.inviteId } : {}),
          ...(betaSession?.kolId ? { kolId: betaSession.kolId } : {}),
          ...(body.builderCode?.trim() ? { builderCode: body.builderCode.trim() } : {}),
          createdAtMs: Date.now(),
        });
        registerTrackedFill(quoteId, expectedUserFarId);
        sendJson(res, 200, response, cors);
        return;
      }

      if (req.method === "POST" && path === "/v1/fill") {
        if (isGloballyPaused()) throw new Error("Solver paused");
        const { betaSession, demoSession: sess, invalidBetaToken } = resolveSession(req);
        if (invalidBetaToken) {
          sendJson(res, 401, { error: "Invalid or expired beta session" }, cors);
          return;
        }
        if (deps.demoModeOnly && !sess && !betaSession) {
          sendJson(res, 401, { error: "Valid demo or beta session required" }, cors);
          return;
        }

        const body = await readBody<SolverFillRequest>(req);
        const stored = buyQuotes.get(body.quoteId);
        if (!stored) throw new Error(`Unknown or expired quoteId ${body.quoteId}`);
        if (Date.now() > stored.response.expiresAtMs + 20_000) {
          ledger.release(body.quoteId);
          buyQuotes.delete(body.quoteId);
          throw new Error("Quote expired");
        }
        if (stored.betaInviteId && (!betaSession || betaSession.inviteId !== stored.betaInviteId)) {
          throw new Error("Quote belongs to a different beta session");
        }
        buyQuotes.delete(body.quoteId);
        ledger.pin(body.quoteId);

        try {
          if (!body.signedPaymentIntent) throw new Error("Missing signedPaymentIntent");
          const depositAddress = stored.expectedDepositAddress ?? body.depositAddress;
          if (!depositAddress) throw new Error("Missing depositAddress");
          if (stored.expectedDepositAddress && body.depositAddress && body.depositAddress !== stored.expectedDepositAddress) {
            throw new Error("Deposit address does not match quote-bound payment intent");
          }
          if (stored.expectedPayload && body.signedPaymentIntent.payload !== stored.expectedPayload) {
            throw new Error("Signed payment payload modified from solver-bound quote");
          }

          const payloadParsed = JSON.parse(body.signedPaymentIntent.payload) as { signer_id?: string };
          const verifiedSignerId = stored.expectedUserFarId ?? payloadParsed.signer_id;
          if (!verifiedSignerId || !/^[0-9a-f]{64}$/i.test(verifiedSignerId)) {
            throw new Error("Payment intent missing valid signer_id");
          }
          if (betaSession && verifiedSignerId.toLowerCase() !== betaSession.farAccountId.toLowerCase()) {
            throw new Error("Payment intent signer does not match authenticated beta session");
          }
          verifySignedFarPaymentIntent(
            body.signedPaymentIntent,
            verifiedSignerId,
            depositAddress,
            stored.response.payAsset,
            stored.response.payAmount,
          );

          if (betaSession) {
            deps.betaAuth!.assertSwapAllowed(betaSession, stored.buyQuote.amountInUsd);
          } else if (sess) {
            demoGuard.assertSwapAllowed(sess.sessionToken, stored.buyQuote.amountInUsd);
          }
          ledger.claimBuyDeposit(depositAddress);

          const tStart = performance.now();
          const traceSteps: TraceStep[] = [];
          settlement.recordObligation?.({
            id: depositAddress,
            depositAddress,
            assetId: stored.response.payAsset,
            refundToFarId: verifiedSignerId,
            amount: stored.response.payAmount,
            state: "INTENT_SUBMITTED",
          });
          emitFillEvent(body.quoteId, { state: "INTENT_SUBMITTED", at: Date.now() }, verifiedSignerId);
          let sub: { readonly intentId: string; readonly ackMs: number };
          try {
            sub = await settlement.submitUserPayment(body.signedPaymentIntent, depositAddress);
          } catch (subErr) {
            deps.settlementHealthMonitor?.recordFailure(subErr);
            throw subErr;
          }
          traceSteps.push({
            step: "far-submit",
            label: "Private intent submitted to intents.far",
            ms: sub.ackMs,
            detail: `0 public NEAR txs · $0.000 fee · intent ${sub.intentId.slice(0, 12)}…`,
          });

          const ex = executors[stored.response.chain]!;
          const storagePrepPromise: Promise<PreparedBuyStorage | undefined> = ex?.prepareBuyStorage
            ? chainMutex
                .runExclusive(stored.response.chain, () => ex.prepareBuyStorage!(stored.buyQuote, body.recipientW))
                .catch((err) => {
                  logEvent(40, "prepareBuyStorage skipped", {
                    chain: stored.response.chain,
                    err: redactErrorText(err),
                  });
                  return undefined;
                })
            : Promise.resolve(undefined);

          // Strict intents.far finality before executing destination-chain buy
          let fin: FinalizedPayment;
          try {
            fin = await settlement.waitForFinality(sub.intentId, depositAddress, {
              timeoutMs: 45_000,
              allowOptimisticDemoAck: false,
            });
          } catch (finErr) {
            deps.settlementHealthMonitor?.recordFailure(finErr);
            await storagePrepPromise;
            const finMsg = redactErrorText(finErr);
            if (isUpstreamSettlementUnavailable(finErr) || /timed?\s*out|timeout/i.test(finMsg)) {
              throw new SolverClassifiedError(
                "Settlement confirmation is delayed while NEAR Intents recovers. Your transaction is tracked for automatic recovery — do not retry.",
                "SETTLEMENT_PENDING",
                "vault",
              );
            }
            throw finErr;
          }
          if (fin.status === "REFUNDED" || fin.status === "FAILED") {
            await storagePrepPromise;
            settlement.clearObligation?.(depositAddress);
            throw new Error(`intents.far settlement ended ${fin.status}`);
          }
          if (fin.status !== "SUCCESS") {
            await storagePrepPromise;
            throw new Error(`intents.far settlement ended ${fin.status}`);
          }
          deps.settlementHealthMonitor?.recordSuccess();
          if (fin.amountIn && /^\d+$/.test(fin.amountIn) && BigInt(fin.amountIn) > 0n && BigInt(fin.amountIn) < BigInt(stored.response.payAmount)) {
            await storagePrepPromise;
            throw new Error(`Settled payment ${fin.amountIn} < quoted ${stored.response.payAmount}`);
          }
          settlement.transitionObligation?.(depositAddress, { state: "PAID" });
          emitFillEvent(body.quoteId, { state: "PAID", at: Date.now() }, verifiedSignerId);
          traceSteps.push({
            step: "far-finality",
            label: "intents.far Private Shard finality confirmed",
            ms: fin.settlementMs,
            detail: `Mode: ${settlement.mode} (strict finality)`,
          });

          let bought;
          try {
            const preparedStorage = await storagePrepPromise;
            settlement.transitionObligation?.(depositAddress, { state: "BUY_STARTED" });
            emitFillEvent(body.quoteId, { state: "BUY_STARTED", at: Date.now() }, verifiedSignerId);
            bought = await chainMutex.runExclusive(stored.response.chain, () =>
              ex.executeBuy(stored.buyQuote, body.recipientW, preparedStorage, (txHash) => {
                emitFillEvent(body.quoteId, { state: "BUY_BROADCAST", txHash, at: Date.now() }, verifiedSignerId);
              }),
            );
          } catch (err) {
            if (err instanceof BroadcastError) {
              // On-chain tx was ALREADY broadcast: record uncertain state and never blind-refund
              settlement.markBroadcastUncertain?.(depositAddress, err.broadcastTxHash);
              emitFillEvent(
                body.quoteId,
                { state: "UNCERTAIN", txHash: err.broadcastTxHash || null, at: Date.now() },
                verifiedSignerId,
              );
              throw new Error(`Buy broadcast ${err.broadcastTxHash} uncertain — queued for reconciliation before any refund`);
            }
            // Proven pre-broadcast failure: transition to idempotent REFUND_SUBMITTED before crediting
            const classifiedBuyErr = classifySolverError(err);
            settlement.transitionObligation?.(depositAddress, { state: "PAID" });
            emitFillEvent(
              body.quoteId,
              { state: "REFUND_SUBMITTED", code: classifiedBuyErr.code, at: Date.now() },
              verifiedSignerId,
            );
            try {
              const cred = await settlement.creditUserPrivateBalance(
                verifiedSignerId,
                stored.response.payAsset,
                BigInt(stored.response.payAmount),
                (refundDep) => settlement.transitionObligation?.(depositAddress, { state: "REFUND_SUBMITTED", refundDepositAddress: refundDep }),
              );
              if (cred.status === "SUCCESS") {
                deps.settlementHealthMonitor?.recordSuccess();
                settlement.clearObligation?.(depositAddress);
                emitFillEvent(
                  body.quoteId,
                  { state: "REFUNDED", code: classifiedBuyErr.code, at: Date.now() },
                  verifiedSignerId,
                );
              } else {
                emitFillEvent(body.quoteId, { state: "UNCERTAIN", txHash: null, at: Date.now() }, verifiedSignerId);
              }
            } catch (credErr) {
              deps.settlementHealthMonitor?.recordFailure(credErr);
              const credMsg = redactErrorText(credErr);
              if (isUpstreamSettlementUnavailable(credErr) || /timed?\s*out|timeout/i.test(credMsg)) {
                emitFillEvent(body.quoteId, { state: "UNCERTAIN", txHash: null, at: Date.now() }, verifiedSignerId);
                throw new SolverClassifiedError(
                  "Settlement confirmation is delayed while NEAR Intents recovers. Your transaction is tracked for automatic recovery — do not retry.",
                  "SETTLEMENT_PENDING",
                  "vault",
                );
              }
              throw credErr;
            }
            throw err;
          }

          settlement.clearObligation?.(depositAddress);
          ledger.consume(body.quoteId, { chain: stored.response.chain, amountRaw: stored.reserveAmt });
          ledger.recordDelivery(stored.response.chain, body.recipientW, stored.response.tokenOut, BigInt(bought.deliveredAmount));
          const fillId = `fill_${randomUUID().slice(0, 12)}`;
          if (betaSession) {
            try {
              deps.betaAuth?.recordSwap(betaSession, stored.buyQuote.amountInUsd);
            } catch (e) {
              logEvent(40, "beta swap telemetry record failed", { err: redactErrorText(e) });
            }
          }
          try {
            deps.feeLedger?.recordFill({
              fillId,
              chain: stored.response.chain,
              side: "buy",
              mode: stored.feeMode,
              volumeUsd: stored.buyQuote.amountInUsd,
              fee: stored.feeBreakdown,
              kolId: stored.kolId,
              builderCode: stored.builderCode,
            });
          } catch (e) {
            logEvent(40, "fee ledger buy record failed", { err: redactErrorText(e) });
          }
          if (deps.autoRebalancer) {
            if (deps.autoRebalancer.notifyFill) {
              deps.autoRebalancer.notifyFill(stored.response.chain, "buy", stored.buyQuote.amountInUsd);
            } else {
              void deps.autoRebalancer.triggerCheck(stored.response.chain).catch(() => {});
            }
          }
          traceSteps.push({
            step: "dex-fill",
            label: `BlindFill Solver atomic DEX swap -> fresh W`,
            ms: bought.chainMs,
            txHash: bought.txHash,
            explorerUrl: bought.explorerUrl,
            detail: "Confirmed on-chain",
          });

          const totalMs = Math.round(performance.now() - tStart);
          const resp: SolverFillResponse = {
            fillId,
            status: "FILLED",
            chain: stored.response.chain,
            txHash: bought.txHash,
            additionalTxHashes: bought.additionalTxHashes,
            explorerUrl: bought.explorerUrl,
            deliveredAmount: bought.deliveredAmount,
            gasDustWei: bought.gasDustWei,
            settlementMs: totalMs,
            solverChainAddress: stored.response.solverChainAddress,
            recipientW: body.recipientW,
            traceSteps,
          };
          emitFillEvent(body.quoteId, { state: "FILLED", fill: resp, at: Date.now() }, verifiedSignerId);
          sendJson(res, 200, resp, cors);
          return;
        } catch (err) {
          const classifiedFillErr = classifySolverError(err);
          emitTerminalFillIfMissing(
            body.quoteId,
            { state: "FAILED", code: classifiedFillErr.code, at: Date.now() },
            stored.expectedUserFarId,
          );
          ledger.release(body.quoteId);
          throw err;
        }
      }

      if (req.method === "POST" && path === "/v1/sell-prepare") {
        if (isGloballyPaused()) throw new Error("Solver paused");
        const { betaSession, demoSession: sess, invalidBetaToken } = resolveSession(req);
        if (invalidBetaToken) {
          sendJson(res, 401, { error: "Invalid or expired beta session" }, cors);
          return;
        }
        if (deps.demoModeOnly && !sess && !betaSession) {
          sendJson(res, 401, { error: "Valid demo or beta session required" }, cors);
          return;
        }
        const body = await readBody<SellPrepareRequest>(req);
        const ex = executors[body.chain];
        if (!ex) throw new Error(`Executor for ${body.chain} not configured`);
        if (!/^[1-9]\d*$/.test(String(body.amountIn ?? ""))) {
          throw new Error("Invalid positive integer amountIn");
        }

        const tokenAddress = validateChainTokenAddress(body.chain, body.tokenAddress);

        // Closed-loop provenance guard: refuse external tokens not delivered by BlindFill Solver
        if (!ledger.verifyClosedLoopSell(body.chain, body.walletAddressW, tokenAddress, BigInt(body.amountIn))) {
          throw new Error("Closed-loop compliance guard: W position was not delivered by a BlindFill Solver fill");
        }

        if (betaSession) {
          deps.betaAuth!.assertRateLimitAllowed(betaSession);
        }
        const sellQuoteId = `sq_${randomUUID().slice(0, 12)}`;
        const prep = await ex.prepareSell({ ...body, tokenAddress, quoteId: sellQuoteId });
        if (prep.expectedOutUsd < MIN_SELL_USD) {
          throw new Error(
            `Sell value ($${prep.expectedOutUsd.toFixed(4)}) is below minimum sell size ($${MIN_SELL_USD.toFixed(2)}). Choose a larger sell percentage.`,
          );
        }
        // Solver USDC solvency guard: refuse on-chain sells larger than available instant USDC payout liquidity.
        const cachedLimits = deps.autoRebalancer?.getCachedInstantLimits?.(config.betaMaxSwapUsd) ?? null;
        if (cachedLimits && prep.expectedOutUsd > cachedLimits.maxInstantSellUsd) {
          throw new Error(
            `Sell size ($${prep.expectedOutUsd.toFixed(2)}) exceeds current instant USDC liquidity ($${cachedLimits.maxInstantSellUsd.toFixed(0)}). Sell in smaller tranches (25%/50%) while liquidity refills.`,
          );
        }
        const sellFeeMode: TradeFeeMode = betaSession ? "terminal" : sess ? "demo" : "partner_sdk";
        const sellIsDiscounted = betaSession
          ? Boolean(betaSession.isDiscounted ?? (betaSession.isFoundingBeta || Boolean(betaSession.kolId)))
          : false;
        const estSellFee =
          sellFeeMode === "terminal"
            ? computeTradeFee(
                {
                  mode: "terminal",
                  side: "sell",
                  usdAmount: prep.expectedOutUsd,
                  isDiscounted: sellIsDiscounted,
                  kolId: betaSession?.kolId,
                },
                config.fees,
              )
            : sellFeeMode === "partner_sdk"
              ? computeTradeFee(
                  {
                    mode: "partner_sdk",
                    side: "sell",
                    usdAmount: prep.expectedOutUsd,
                  },
                  config.fees,
                )
              : computeTradeFee(
                  {
                    mode: "demo",
                    side: "sell",
                    usdAmount: prep.expectedOutUsd,
                    demoSpreadBps: config.fees.sellFeeBps,
                  },
                  config.fees,
                );
        const sellOwnerFarId = betaSession?.farAccountId ?? sess?.farAccountId ?? body.userFarId;
        registerTrackedFill(sellQuoteId, sellOwnerFarId);
        sellQuotes.set(sellQuoteId, {
          chain: body.chain,
          tokenAddress,
          amountIn: body.amountIn,
          walletAddressW: body.walletAddressW,
          userFarId: sellOwnerFarId,
          feeMode: sellFeeMode,
          isDiscounted: sellIsDiscounted,
          ...(betaSession?.kolId ? { kolId: betaSession.kolId } : {}),
          expiresAtMs: prep.expiresAtMs,
        });
        registerTrackedFill(sellQuoteId, sellOwnerFarId);
        const prepResp: SellPrepareResponse = estSellFee
          ? {
              ...prep,
              expectedOutUsd: Number(Math.max(0, prep.expectedOutUsd - estSellFee.totalFeeUsd).toFixed(4)),
              feeBreakdown: toFeeBreakdownSummary(estSellFee),
            }
          : prep;
        sendJson(res, 200, prepResp, cors);
        return;
      }

      if (req.method === "POST" && path === "/v1/sell-submit") {
        if (isGloballyPaused()) throw new Error("Solver paused");
        const { betaSession, demoSession: sess, invalidBetaToken } = resolveSession(req);
        if (invalidBetaToken) {
          sendJson(res, 401, { error: "Invalid or expired beta session" }, cors);
          return;
        }
        if (deps.demoModeOnly && !sess && !betaSession) {
          sendJson(res, 401, { error: "Valid demo or beta session required" }, cors);
          return;
        }
        const body = await readBody<SellSubmitRequest>(req);
        const sq = sellQuotes.get(body.quoteId);
        if (!sq) throw new Error(`Unknown or expired sell quoteId ${body.quoteId}`);
        if (Date.now() > sq.expiresAtMs) {
          sellQuotes.delete(body.quoteId);
          throw new Error(`Sell quote ${body.quoteId} expired`);
        }
        const expectedSessionFarId = betaSession?.farAccountId ?? sess?.farAccountId;
        if (
          body.chain !== sq.chain ||
          body.walletAddressW.toLowerCase() !== sq.walletAddressW.toLowerCase() ||
          (expectedSessionFarId
            ? sq.userFarId.toLowerCase() !== expectedSessionFarId.toLowerCase()
            : body.userFarId !== sq.userFarId)
        ) {
          throw new Error("Sell submit parameters do not match prepared sell quote");
        }
        sellQuotes.delete(body.quoteId);

        const ex = executors[sq.chain];
        if (!ex) {
          emitTerminalFillIfMissing(body.quoteId, { state: "FAILED", code: "UNKNOWN_CHAIN", at: Date.now() }, sq.userFarId);
          throw new Error(`Executor for ${sq.chain} not configured`);
        }

        const tStart = performance.now();
        const traceSteps: TraceStep[] = [];
        try {
          emitFillEvent(body.quoteId, { state: "BUY_STARTED", at: Date.now() }, sq.userFarId);
          // Run closed-loop balance check, on-chain sell execution, receipt claim, and position decrement
          // atomically inside chainMutex so concurrent partial sells on the same W can never race.
          const { sold, remainingPos } = await chainMutex.runExclusive(sq.chain, async () => {
            if (!ledger.verifyClosedLoopSell(sq.chain, sq.walletAddressW, sq.tokenAddress, BigInt(sq.amountIn))) {
              throw new Error("Closed-loop compliance guard: W position no longer held");
            }
            const soldRes = await ex.submitSell(body);
            emitFillEvent(body.quoteId, { state: "BUY_BROADCAST", txHash: soldRes.txHash, at: Date.now() }, sq.userFarId);
            const hashes = [soldRes.txHash, ...(soldRes.additionalTxHashes ?? [])];
            ledger.claimSellReceipt(sq.chain, body.quoteId, hashes);
            const rem = ledger.consumeSellPosition(sq.chain, soldRes.walletAddressW, soldRes.tokenAddress, BigInt(soldRes.soldAmount));
            return { sold: soldRes, remainingPos: rem };
          });

          const isFullClose = remainingPos === 0n;
          const hasRentReclaimed = Boolean(sold.rentReclaimedNative && BigInt(sold.rentReclaimedNative) > 0n);
          traceSteps.push({
            step: "dex-sell",
            label: isFullClose
              ? `Sold 100% from W -> Solver float${hasRentReclaimed ? (sq.chain === "solana" ? " + ATA rent closed" : " + gas dust refunded") : ""}`
              : "Sold partial position from W -> Solver float",
            ms: sold.chainMs,
            txHash: sold.txHash,
            explorerUrl: sold.explorerUrl,
            detail: `Proceeds $${sold.proceedsUsd.toFixed(3)} · Confirmed on-chain`,
          });

          // 100% unused gas-dust / ATA rent refund on full exit: NEVER tax reclaimed rent/dust with sell fee.
          const taxableProceedsUsd = computeTaxableSellUsd(sold.proceedsUsd, sold.proceedsNative, sold.rentReclaimedNative);
          const sellFee =
            sq.feeMode === "terminal"
              ? computeTradeFee(
                  {
                    mode: "terminal",
                    side: "sell",
                    usdAmount: taxableProceedsUsd,
                    isDiscounted: sq.isDiscounted,
                    kolId: sq.kolId,
                  },
                  config.fees,
                )
              : sq.feeMode === "partner_sdk"
                ? computeTradeFee(
                    {
                      mode: "partner_sdk",
                      side: "sell",
                      usdAmount: taxableProceedsUsd,
                    },
                    config.fees,
                  )
                : computeTradeFee(
                    {
                      mode: "demo",
                      side: "sell",
                      usdAmount: taxableProceedsUsd,
                      demoSpreadBps: config.fees.sellFeeBps,
                    },
                    config.fees,
                  );
          const grossCreditUnits = BigInt(Math.max(1, Math.round(sold.proceedsUsd * 1_000_000)));
          const creditUnits =
            grossCreditUnits > sellFee.totalFeeMicroUsdc
              ? grossCreditUnits - sellFee.totalFeeMicroUsdc
              : grossCreditUnits;

          // Journal atomic sell-credit obligation BEFORE crediting user's intents.far balance
          const obId = `sell_${body.quoteId}`;
          settlement.recordObligation?.({
            id: obId,
            depositAddress: sold.txHash,
            assetId: config.farUsdcAssetId,
            refundToFarId: sq.userFarId,
            amount: creditUnits.toString(),
            state: "SELL_CREDIT_PENDING",
          });
          let cred: FinalizedPayment;
          try {
            cred = await settlement.creditUserPrivateBalance(
              sq.userFarId,
              config.farUsdcAssetId,
              creditUnits,
              (refundDep) => settlement.transitionObligation?.(obId, { state: "REFUND_SUBMITTED", refundDepositAddress: refundDep }),
            );
          } catch (credErr) {
            deps.settlementHealthMonitor?.recordFailure(credErr);
            emitFillEvent(body.quoteId, { state: "UNCERTAIN", txHash: sold.txHash, at: Date.now() }, sq.userFarId);
            throw new SolverClassifiedError(
              "On-chain sell succeeded, but private USDC credit is delayed while NEAR Intents recovers. Your credit is journaled for automatic recovery — do not retry.",
              "CREDIT_PENDING",
              "vault",
            );
          }
          if (cred.status !== "SUCCESS") {
            emitFillEvent(body.quoteId, { state: "UNCERTAIN", txHash: sold.txHash, at: Date.now() }, sq.userFarId);
            throw new Error(`Private credit ended ${cred.status}`);
          }
          deps.settlementHealthMonitor?.recordSuccess();
          settlement.clearObligation?.(obId);
          const sellFillId = `sell_${randomUUID().slice(0, 12)}`;
          if (betaSession && taxableProceedsUsd > 0) {
            try {
              deps.betaAuth?.recordSwap(betaSession, taxableProceedsUsd);
            } catch (e) {
              logEvent(40, "beta sell telemetry record failed", { err: redactErrorText(e) });
            }
          }
          try {
            deps.feeLedger?.recordFill({
              fillId: sellFillId,
              chain: sq.chain,
              side: "sell",
              mode: sq.feeMode,
              volumeUsd: taxableProceedsUsd,
              fee: sellFee,
              kolId: sq.kolId,
            });
          } catch (e) {
            logEvent(40, "fee ledger sell record failed", { err: redactErrorText(e) });
          }
          if (deps.autoRebalancer) {
            if (deps.autoRebalancer.notifyFill) {
              deps.autoRebalancer.notifyFill(sq.chain, "sell", sold.proceedsUsd);
            } else {
              void deps.autoRebalancer.triggerCheck(sq.chain).catch(() => {});
            }
          }
          traceSteps.push({
            step: "far-credit",
            label: "Private intents.far balance credited",
            ms: cred.settlementMs,
            detail: `+$${(Number(creditUnits) / 1e6).toFixed(3)} USDC · 0 public NEAR txs`,
          });

          const resp: SolverFillResponse = {
            fillId: sellFillId,
            status: "FILLED",
            chain: sq.chain,
            txHash: sold.txHash,
            additionalTxHashes: sold.additionalTxHashes,
            explorerUrl: sold.explorerUrl,
            deliveredAmount: sold.proceedsNative,
            settlementMs: Math.round(performance.now() - tStart),
            solverChainAddress: ex.getSolverAddress(),
            recipientW: sold.walletAddressW,
            creditedIntentHash: cred.intentId,
            creditedUsd: Number((Number(creditUnits) / 1e6).toFixed(4)),
            traceSteps,
          };
          emitFillEvent(body.quoteId, { state: "FILLED", fill: resp, at: Date.now() }, sq.userFarId);
          sendJson(res, 200, resp, cors);
          return;
        } catch (sellErr) {
          const classifiedSellErr = classifySolverError(sellErr);
          emitTerminalFillIfMissing(
            body.quoteId,
            { state: "FAILED", code: classifiedSellErr.code, at: Date.now() },
            sq.userFarId,
          );
          throw sellErr;
        }
      }

      sendJson(res, 404, { error: "Not found" }, cors);
    } catch (err) {
      const rawMsg = redactErrorText(err);
      const classified = classifySolverError(err);
      logEvent(40, "request error", { path, code: classified.code, stage: classified.stage, err: rawMsg });
      sendJson(res, 400, { error: classified.message, code: classified.code, stage: classified.stage }, cors);
    }
  });

  // Keep persistent HTTP/1.1 connections warm across enclave proxy hops (avoid 5s Node default TLS churn)
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  server.on("close", () => {
    deps.settlementHealthMonitor?.stop();
    for (const cleanup of [...activeStreams]) cleanup();
  });

  return { server, refreshFloats };
}
