import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { gzipSync } from "node:zlib";
import { ed25519 } from "@noble/curves/ed25519.js";
import { PublicKey } from "@solana/web3.js";
import {
  b58Decode,
  encodePayloadBytes,
  verifyTransferIntentPayload,
  type AttestationReport,
  type ChainId,
  type SignedFarIntent,
  type SolverFillRequest,
  type SolverFillResponse,
  type SolverQuoteRequest,
  type SolverQuoteResponse,
  type TraceStep,
} from "@unrlzd/blindfill";
import type { SellPrepareRequest, SellSubmitRequest } from "@unrlzd/blindfill";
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
import { AsyncKeyedMutex } from "./fs-atomic.js";
import { FloatLedger } from "./ledger/float-ledger.js";
import { fetchFreeLivePriceUsd, fetchTokenInsights } from "./insights.js";
import { fetchProxiedLogo, validateLogoUrlSyntax } from "./logo-proxy.js";
import { fetchRebalanceQuotes } from "./rebalancer/loop.js";
import type { AutoRebalancerStatus } from "./rebalancer/auto-rebalancer.js";
import {
  DEFAULT_HEALTH_SNAPSHOT,
  type SettlementHealthMonitor,
  type SettlementHealthSnapshot,
} from "./settlement/health-monitor.js";
import { OneClickFarTransport, type JournalObligation } from "./settlement/oneclick-far.js";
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
  if (chain === "base" || chain === "robinhood") {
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
  readonly createdAtMs: number;
}

interface StoredSellQuote {
  readonly chain: ChainId;
  readonly tokenAddress: string;
  readonly amountIn: string;
  readonly walletAddressW: string;
  readonly userFarId: string;
  readonly expiresAtMs: number;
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
    recordObligation?: (o: JournalObligation) => void;
    transitionObligation?: (id: string, patch: Partial<JournalObligation>) => void;
    markBroadcastUncertain?: (id: string, txHash?: string) => void;
    clearObligation?: (id: string) => void;
  };
  readonly demoFaucetTransport?: OneClickFarTransport;
  readonly ledger: FloatLedger;
  readonly demoGuard: DemoGuard;
  readonly executors: Partial<Record<ChainId, ChainExecutor>>;
  readonly chainMutex?: AsyncKeyedMutex;
  readonly autoRebalancer?: {
    triggerCheck(chain?: ChainId): Promise<void>;
    getStatus(): AutoRebalancerStatus;
  };
  readonly attestationProvider?: {
    getAttestation(params: AttestationRequestParams): Promise<AttestationReport>;
  };
  readonly settlementHealthMonitor?: Pick<
    SettlementHealthMonitor,
    "getSnapshot" | "recordSuccess" | "recordFailure" | "stop"
  >;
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
    headers["access-control-allow-headers"] = "content-type, authorization, x-demo-token, x-admin-token";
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

export function createSolverServer(deps: SolverDependencies): { server: Server; refreshFloats: () => Promise<void> } {
  const buyQuotes = new Map<string, StoredBuyQuote>();
  const sellQuotes = new Map<string, StoredSellQuote>();
  const allowedRailDeposits = new Set<string>();
  const activeStreams = new Set<() => void>();
  const activeStreamsByIp = new Map<string, number>();
  const chainMutex = deps.chainMutex ?? new AsyncKeyedMutex();
  const attestationProvider = deps.attestationProvider ?? new DstackAttestationProvider();
  const { config, ledger, demoGuard, settlement, executors } = deps;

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
    for (const chain of ["near", "solana", "base", "robinhood"] as const) {
      const ex = executors[chain];
      if (!ex) continue;
      try {
        const bal = await ex.getFloatBalance();
        ledger.setChainFloat(chain, bal, CHAIN_DEFAULTS[chain].minFloorRaw);
      } catch (e) {
        logEvent(40, "float refresh failed", { chain, err: (e as Error).message });
      }
    }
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
        const chainAddrs = {
          near: executors.near?.getSolverAddress() ?? "",
          solana: executors.solana?.getSolverAddress() ?? "",
          base: executors.base?.getSolverAddress() ?? "",
          robinhood: executors.robinhood?.getSolverAddress() ?? "",
        };
        sendJson(
          res,
          200,
          {
            ok: !demoGuard.isPaused(),
            paused: demoGuard.isPaused(),
            mode: settlement.mode,
            solverFarId: settlement.getSolverFarId(),
            chainAddresses: chainAddrs,
            floats: ledger.snapshot(),
            settlementHealth: getSanitizedSettlementHealth(),
            ...(deps.autoRebalancer ? { rebalancer: deps.autoRebalancer.getStatus() } : {}),
          },
          cors,
        );
        return;
      }

      if (req.method === "GET" && path === "/v1/attestation") {
        const chainAddrs = {
          near: executors.near?.getSolverAddress() ?? "",
          solana: executors.solana?.getSolverAddress() ?? "",
          base: executors.base?.getSolverAddress() ?? "",
          robinhood: executors.robinhood?.getSolverAddress() ?? "",
        };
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
          const targetUsd = Math.min(session.budgetCapUsd, deps.demoInitialFundUsd ?? 4);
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
            fundedNote: fundedMsg,
          },
          cors,
        );
        return;
      }

      if (req.method === "POST" && path === "/v1/demo/pause") {
        if (!isValidAdminToken(req, deps.founderAdminToken)) {
          sendJson(res, 403, { error: "Forbidden" }, cors);
          return;
        }
        const body = await readBody<{ paused: boolean }>(req);
        demoGuard.setPaused(Boolean(body.paused));
        logEvent(30, "founder pause toggled", { paused: demoGuard.isPaused() });
        sendJson(res, 200, { paused: demoGuard.isPaused() }, cors);
        return;
      }

      if (req.method === "GET" && path === "/v1/admin/invites") {
        if (!isValidAdminToken(req, deps.founderAdminToken)) {
          sendJson(res, 403, { error: "Forbidden" }, cors);
          return;
        }
        const invites = demoGuard.getInviteTelemetry();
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

      // 1Click proxy keeping ONECLICK_API_KEY strictly server-side and locked in Demo Mode
      if (path.startsWith("/v1/rail/")) {
        const ocPath = path.replace(/^\/v1\/rail/, "");
        const allowed = ["/v0/auth/authenticate", "/v0/account/balances", "/v0/quote", "/v0/generate-intent", "/v0/submit-intent", "/v0/status"];
        if (!allowed.includes(ocPath)) {
          sendJson(res, 404, { error: "Unsupported rail proxy path" }, cors);
          return;
        }
        if (demoGuard.isPaused()) {
          sendJson(res, 503, { error: "Solver paused" }, cors);
          return;
        }
        const sess = demoGuard.getSession(demoToken);
        if (deps.demoModeOnly && req.method === "POST" && !sess) {
          sendJson(res, 401, { error: "Valid demo session required" }, cors);
          return;
        }

        let rawBody: string | undefined;
        if (req.method === "POST") {
          const parsed = await readBody<Record<string, unknown>>(req);
          if (deps.demoModeOnly || sess) {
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
              if (!allowedRailDeposits.has(dep)) {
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
                (p.intents ?? []).every((i) => i.intent === "transfer" && i.receiver_id && allowedRailDeposits.has(i.receiver_id));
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
            const qj = JSON.parse(text) as { quote?: { depositAddress?: string } };
            if (qj.quote?.depositAddress) allowedRailDeposits.add(qj.quote.depositAddress);
          } catch {}
        }
        res.writeHead(r.status, {
          "content-type": "application/json",
          ...(cors ? { "access-control-allow-origin": cors } : {}),
        });
        res.end(text);
        return;
      }

      // RPC proxy for privacy-preserving W_i reads (prevents single browser IP clustering on public RPCs)
      if (req.method === "POST" && path.startsWith("/v1/rpc-proxy/")) {
        const chain = path.split("/").pop() as ChainId;
        const rpcMap: Record<ChainId, string> = {
          near: config.nearRpcs[0],
          solana: config.solRpcs[0],
          base: config.baseRpcs[0],
          robinhood: config.hoodRpcs[0],
        };
        const target = rpcMap[chain];
        if (!target) {
          sendJson(res, 404, { error: `Unknown chain ${chain}` }, cors);
          return;
        }
        const body = await readBody<Record<string, unknown>>(req);
        const method = String(body.method ?? "");
        const allowedReadMethods = new Set(["query", "getBalance", "getAccountInfo", "getTokenAccountsByOwner", "eth_getBalance", "eth_call"]);
        if (!allowedReadMethods.has(method)) {
          sendJson(res, 403, { error: `RPC proxy only permits read methods (${method} blocked)` }, cors);
          return;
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
        if (demoGuard.isPaused()) throw new Error("Solver paused");
        const sess = demoGuard.getSession(demoToken);
        if (deps.demoModeOnly && !sess) {
          sendJson(res, 401, { error: "Valid demo session required" }, cors);
          return;
        }
        const body = await readBody<SolverQuoteRequest>(req);
        const ex = executors[body.chain];
        if (!ex) throw new Error(`Executor for ${body.chain} not configured`);
        if (!/^[1-9]\d*$/.test(String(body.amountIn ?? ""))) throw new Error("Invalid positive integer amountIn");

        const usdAmount = Number(body.amountIn) / 1_000_000;
        if (!Number.isFinite(usdAmount) || usdAmount <= 0) throw new Error("Swap amount must be positive");
        if (sess && usdAmount > sess.maxSwapUsd + 0.05) {
          throw new Error(`Demo swap cap $${sess.maxSwapUsd.toFixed(2)} exceeded ($${usdAmount.toFixed(2)})`);
        }

        const tokenOut = validateChainTokenAddress(body.chain, body.tokenOut);
        const tok = await resolveVerifiedCatalogToken(body.chain, tokenOut, deps.jupiterApiKey);

        const bq = await ex.quoteBuy(tokenOut, usdAmount, body.slippageBps || 300, tok?.priceUsd ?? 0);
        const quoteId = `q_${randomUUID().slice(0, 12)}`;
        const reserveAmt = BigInt(bq.amountInNative) + BigInt(bq.refundableOverhead.nativeAmount);
        ledger.reserve(quoteId, body.chain, reserveAmt, 15_000);

        const builderFeeBps = Math.min(100, Math.max(0, body.builderFeeBps ?? 0));
        const totalSpreadUsd = usdAmount * ((config.solverSpreadBps + builderFeeBps) / 10_000);
        const payUsd = usdAmount + bq.refundableOverhead.usdEstimate + totalSpreadUsd;
        const payUnits = BigInt(Math.round(payUsd * 1_000_000));

        let expectedDepositAddress: string | undefined;
        let expectedPayload: string | undefined;
        const expectedUserFarId = sess?.farAccountId ?? body.userFarId;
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
            allowedRailDeposits.add(prepPay.depositAddress);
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
          solverSpreadBps: config.solverSpreadBps,
          builderFeeBps,
          refundableOverhead: bq.refundableOverhead,
          gasIncluded: true,
          expiresAtMs: Date.now() + 15_000,
          demoCapped: Boolean(sess),
        };
        buyQuotes.set(quoteId, {
          response,
          buyQuote: bq,
          reserveAmt,
          expectedDepositAddress,
          expectedPayload,
          expectedUserFarId,
          createdAtMs: Date.now(),
        });
        sendJson(res, 200, response, cors);
        return;
      }

      if (req.method === "POST" && path === "/v1/fill") {
        if (demoGuard.isPaused()) throw new Error("Solver paused");
        const sess = demoGuard.getSession(demoToken);
        if (deps.demoModeOnly && !sess) {
          sendJson(res, 401, { error: "Valid demo session required" }, cors);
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
          verifySignedFarPaymentIntent(
            body.signedPaymentIntent,
            verifiedSignerId,
            depositAddress,
            stored.response.payAsset,
            stored.response.payAmount,
          );

          if (sess) demoGuard.assertSwapAllowed(sess.sessionToken, stored.buyQuote.amountInUsd);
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
            bought = await chainMutex.runExclusive(stored.response.chain, () =>
              ex.executeBuy(stored.buyQuote, body.recipientW, preparedStorage),
            );
          } catch (err) {
            if (err instanceof BroadcastError) {
              // On-chain tx was ALREADY broadcast: record uncertain state and never blind-refund
              settlement.markBroadcastUncertain?.(depositAddress, err.broadcastTxHash);
              throw new Error(`Buy broadcast ${err.broadcastTxHash} uncertain — queued for reconciliation before any refund`);
            }
            // Proven pre-broadcast failure: transition to idempotent REFUND_SUBMITTED before crediting
            settlement.transitionObligation?.(depositAddress, { state: "PAID" });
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
              }
            } catch (credErr) {
              deps.settlementHealthMonitor?.recordFailure(credErr);
              const credMsg = redactErrorText(credErr);
              if (isUpstreamSettlementUnavailable(credErr) || /timed?\s*out|timeout/i.test(credMsg)) {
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
          if (deps.autoRebalancer) {
            void deps.autoRebalancer.triggerCheck(stored.response.chain).catch(() => {});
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
            fillId: `fill_${randomUUID().slice(0, 12)}`,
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
          sendJson(res, 200, resp, cors);
          return;
        } catch (err) {
          ledger.release(body.quoteId);
          throw err;
        }
      }

      if (req.method === "POST" && path === "/v1/sell-prepare") {
        if (demoGuard.isPaused()) throw new Error("Solver paused");
        const sess = demoGuard.getSession(demoToken);
        if (deps.demoModeOnly && !sess) {
          sendJson(res, 401, { error: "Valid demo session required" }, cors);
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

        const sellQuoteId = `sq_${randomUUID().slice(0, 12)}`;
        const prep = await ex.prepareSell({ ...body, tokenAddress, quoteId: sellQuoteId });
        if (prep.expectedOutUsd < MIN_SELL_USD) {
          throw new Error(
            `Sell value ($${prep.expectedOutUsd.toFixed(4)}) is below minimum sell size ($${MIN_SELL_USD.toFixed(2)}). Choose a larger sell percentage.`,
          );
        }
        sellQuotes.set(sellQuoteId, {
          chain: body.chain,
          tokenAddress,
          amountIn: body.amountIn,
          walletAddressW: body.walletAddressW,
          userFarId: sess?.farAccountId ?? body.userFarId,
          expiresAtMs: prep.expiresAtMs,
        });
        sendJson(res, 200, prep, cors);
        return;
      }

      if (req.method === "POST" && path === "/v1/sell-submit") {
        if (demoGuard.isPaused()) throw new Error("Solver paused");
        const sess = demoGuard.getSession(demoToken);
        if (deps.demoModeOnly && !sess) {
          sendJson(res, 401, { error: "Valid demo session required" }, cors);
          return;
        }
        const body = await readBody<SellSubmitRequest>(req);
        const sq = sellQuotes.get(body.quoteId);
        if (!sq) throw new Error(`Unknown or expired sell quoteId ${body.quoteId}`);
        if (Date.now() > sq.expiresAtMs) {
          sellQuotes.delete(body.quoteId);
          throw new Error(`Sell quote ${body.quoteId} expired`);
        }
        if (
          body.chain !== sq.chain ||
          body.walletAddressW.toLowerCase() !== sq.walletAddressW.toLowerCase() ||
          (sess ? sq.userFarId !== sess.farAccountId : body.userFarId !== sq.userFarId)
        ) {
          throw new Error("Sell submit parameters do not match prepared sell quote");
        }
        sellQuotes.delete(body.quoteId);

        const ex = executors[sq.chain];
        if (!ex) throw new Error(`Executor for ${sq.chain} not configured`);

        const tStart = performance.now();
        const traceSteps: TraceStep[] = [];
        // Run closed-loop balance check, on-chain sell execution, receipt claim, and position decrement
        // atomically inside chainMutex so concurrent partial sells on the same W can never race.
        const { sold, remainingPos } = await chainMutex.runExclusive(sq.chain, async () => {
          if (!ledger.verifyClosedLoopSell(sq.chain, sq.walletAddressW, sq.tokenAddress, BigInt(sq.amountIn))) {
            throw new Error("Closed-loop compliance guard: W position no longer held");
          }
          const soldRes = await ex.submitSell(body);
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
            ? `Sold 100% from W -> Solver float${hasRentReclaimed ? " + ATA rent closed" : ""}`
            : "Sold partial position from W -> Solver float",
          ms: sold.chainMs,
          txHash: sold.txHash,
          explorerUrl: sold.explorerUrl,
          detail: `Proceeds $${sold.proceedsUsd.toFixed(3)} · Confirmed on-chain`,
        });

        // Journal atomic sell-credit obligation BEFORE crediting user's intents.far balance
        const creditUnits = BigInt(Math.max(1, Math.round(sold.proceedsUsd * 1_000_000)));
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
          throw new SolverClassifiedError(
            "On-chain sell succeeded, but private USDC credit is delayed while NEAR Intents recovers. Your credit is journaled for automatic recovery — do not retry.",
            "CREDIT_PENDING",
            "vault",
          );
        }
        if (cred.status !== "SUCCESS") {
          throw new Error(`Private credit ended ${cred.status}`);
        }
        deps.settlementHealthMonitor?.recordSuccess();
        settlement.clearObligation?.(obId);
        traceSteps.push({
          step: "far-credit",
          label: "Private intents.far balance credited",
          ms: cred.settlementMs,
          detail: `+$${(Number(creditUnits) / 1e6).toFixed(3)} USDC · 0 public NEAR txs`,
        });

        const resp: SolverFillResponse = {
          fillId: `sell_${randomUUID().slice(0, 12)}`,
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
        sendJson(res, 200, resp, cors);
        return;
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
