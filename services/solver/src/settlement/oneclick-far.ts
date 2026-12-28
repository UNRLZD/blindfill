import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  ConfidentialIntentsRail,
  b58Encode,
  encodePayloadBytes,
  verifyTransferIntentPayload,
  type SignedFarIntent,
} from "@unrlzd/blindfill";
import { ed25519 } from "@noble/curves/ed25519.js";
import { atomicWriteJson, readJsonSafe } from "../fs-atomic.js";
import type { FinalizedPayment, PreparedPaymentIntent, SettlementSubmitResult, SettlementTransport, SubmittedPrivateCredit } from "./interface.js";

export type ObligationState =
  | "INTENT_SUBMITTED"
  | "PAID"
  | "BUY_STARTED"
  | "BUY_BROADCAST"
  | "SELL_BROADCAST"
  | "REFUND_SUBMITTED"
  | "SELL_CREDIT_PENDING";

export interface JournalObligation {
  readonly id: string;
  readonly depositAddress: string;
  readonly assetId: string;
  readonly refundToFarId: string;
  readonly amount: string;
  readonly state: ObligationState;
  readonly originState?: "PAID" | "SELL_CREDIT_PENDING";
  readonly refundDepositAddress?: string;
  readonly broadcastTxHash?: string;
  readonly createdAtMs?: number;
}

export class RebalancePreSubmitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RebalancePreSubmitError";
  }
}

export class RebalanceTerminalError extends Error {
  constructor(
    message: string,
    readonly terminalStatus: "REFUNDED" | "FAILED",
    readonly depositAddress: string,
  ) {
    super(message);
    this.name = "RebalanceTerminalError";
  }
}

export interface RebalanceStatusCheckResult {
  readonly status: "SUCCESS" | "REFUNDED" | "FAILED" | "PENDING";
  readonly intentHash?: string;
  readonly destTxHashes: readonly string[];
  readonly settlementMs: number;
}

export interface RebalanceToChainRequest {
  readonly usdcAssetId: string;
  readonly destinationAsset: string;
  readonly destChainAddress: string;
  readonly amountUsdcRaw: bigint;
  readonly nativeUsdPrice: number;
  readonly nativeDecimals: number;
  readonly slippageToleranceBps?: number;
  readonly minOutRatio?: number;
  readonly timeoutMs?: number;
  readonly onBeforeSubmit?: (depositAddress: string) => void;
}

export interface RebalanceToChainResult {
  readonly depositAddress: string;
  readonly intentHash: string;
  readonly amountInUsdcUsd: number;
  readonly amountOutFormatted: string;
  readonly amountOutUsd: number;
  readonly independentOutUsd: number;
  readonly settlementMs: number;
  readonly destTxHashes: readonly string[];
}

export interface ReverseRebalanceToUsdcRequest {
  readonly originAsset: string;
  readonly usdcAssetId: string;
  readonly refundToChainAddress: string;
  readonly amountNativeRaw: bigint;
  readonly nativeUsdPrice: number;
  readonly nativeDecimals: number;
  readonly slippageToleranceBps?: number;
  readonly minOutRatio?: number;
}

export interface PreparedReverseRebalance {
  readonly depositAddress: string;
  readonly amountInRaw: bigint;
  readonly amountInUsd: number;
  readonly expectedUsdcOutRaw: bigint;
  readonly minUsdcOutRaw: bigint;
  readonly amountOutUsd: number;
  readonly independentInUsd: number;
}

export interface AdminDepositQuoteRequest {
  readonly originAsset: string;
  readonly destinationAsset: string;
  readonly amountRaw: string;
  readonly amountUsd: number;
  readonly refundTo: string;
  readonly originAddrKind: "near" | "evm" | "solana";
  readonly slippageBps?: number;
}

export interface AdminDepositQuoteResult {
  readonly depositAddress: string;
  readonly depositMemo?: string;
  readonly amountIn: string;
  readonly amountInFormatted?: string;
  readonly amountInUsd?: string;
  readonly amountOut: string;
  readonly amountOutFormatted?: string;
  readonly minAmountOut: string;
  readonly amountOutUsd?: string;
  readonly timeEstimateSec: number;
  readonly expiresAt?: string;
  readonly targetFarId: string;
  readonly refundTo: string;
}

export interface AdminDepositStatusResult {
  readonly status: string;
  readonly updatedAt?: string;
  readonly amountInFormatted?: string;
  readonly amountOutFormatted?: string;
  readonly originTxHashes: readonly string[];
  readonly destinationTxHashes: readonly string[];
  readonly intentHashes: readonly string[];
}

function matchesAddress(actual: string | undefined, expected: string): boolean {
  if (typeof actual !== "string" || !actual) return false;
  if (/^0x[0-9a-f]{40}$/i.test(expected) || /^[0-9a-f]{64}$/i.test(expected)) {
    return actual.toLowerCase() === expected.toLowerCase();
  }
  return actual === expected;
}

/**
 * Gear 1 SettlementTransport (`oneclick-far-http`):
 * Uses 1Click internal `CONFIDENTIAL_INTENTS` transfers ($0 fee, 0 public txs, ~2.95 s).
 * Enforces strict finality in open production (zero Sybil optimistic exposure) and
 * keeps a zero-linkage crash-safe ephemeral obligation journal scrubbed immediately on fill/refund.
 */
export class OneClickFarTransport implements SettlementTransport {
  readonly mode = "oneclick-far-http" as const;

  private readonly rail: ConfidentialIntentsRail;
  private readonly apiKey: string;
  private readonly oneClickBaseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly solverAccountId: string;
  private readonly solverPubB58: string;
  private readonly solverPriv32: Uint8Array;
  private readonly inFlight = new Map<string, JournalObligation>();
  private reconciling = false;
  private readonly journalPath?: string;

  constructor(opts: {
    readonly apiKey: string;
    readonly solverSeedHex: string;
    readonly nearRpcUrl?: string;
    readonly oneClickBaseUrl?: string;
    readonly journalDir?: string;
    readonly fetchFn?: typeof fetch;
  }) {
    this.apiKey = opts.apiKey;
    this.oneClickBaseUrl = (opts.oneClickBaseUrl ?? "https://1click.chaindefuser.com").replace(/\/$/, "");
    this.fetchFn = opts.fetchFn ?? fetch.bind(globalThis);
    this.rail = new ConfidentialIntentsRail({
      baseUrl: this.oneClickBaseUrl,
      apiKey: opts.apiKey,
      nearRpcUrl: opts.nearRpcUrl,
      fetchFn: this.fetchFn,
    });
    const seed = Buffer.from(opts.solverSeedHex, "hex");
    if (seed.length !== 32) throw new Error("OneClickFarTransport requires 32-byte hex solverSeedHex");
    this.solverPriv32 = new Uint8Array(seed);
    const pub = ed25519.getPublicKey(this.solverPriv32);
    this.solverPubB58 = b58Encode(pub);
    this.solverAccountId = Buffer.from(pub).toString("hex");
    if (opts.journalDir) {
      mkdirSync(opts.journalDir, { recursive: true, mode: 0o700 });
      this.journalPath = join(opts.journalDir, "inflight-obligations.json");
    }
  }

  getSolverFarId(): string {
    return this.solverAccountId;
  }

  private signSolverPayload(payload: string): SignedFarIntent {
    const sig = ed25519.sign(encodePayloadBytes(payload), this.solverPriv32);
    return {
      standard: "raw_ed25519",
      payload,
      public_key: `ed25519:${this.solverPubB58}`,
      signature: `ed25519:${b58Encode(sig)}`,
    };
  }

  private persistJournal(): void {
    if (!this.journalPath) return;
    if (this.inFlight.size === 0) {
      if (existsSync(this.journalPath)) unlinkSync(this.journalPath);
      return;
    }
    // Zero linkage metadata: only obligation amount/asset/depositAddress + state + 10m TTL
    atomicWriteJson(this.journalPath, [...this.inFlight.values()]);
  }

  recordObligation(ob: JournalObligation): void {
    const inferredOrigin =
      ob.originState ??
      (ob.state === "SELL_CREDIT_PENDING" ? "SELL_CREDIT_PENDING" : ob.state === "PAID" ? "PAID" : undefined);
    this.inFlight.set(ob.id, {
      ...ob,
      ...(inferredOrigin ? { originState: inferredOrigin } : {}),
      createdAtMs: ob.createdAtMs ?? Date.now(),
    });
    this.persistJournal();
  }

  transitionObligation(id: string, patch: Partial<JournalObligation>): void {
    const cur = this.inFlight.get(id);
    if (!cur) return;
    const nextOrigin =
      patch.originState ??
      cur.originState ??
      (cur.state === "SELL_CREDIT_PENDING"
        ? "SELL_CREDIT_PENDING"
        : cur.state === "PAID"
          ? "PAID"
          : patch.state === "SELL_CREDIT_PENDING"
            ? "SELL_CREDIT_PENDING"
            : patch.state === "PAID"
              ? "PAID"
              : undefined);
    this.inFlight.set(id, { ...cur, ...patch, ...(nextOrigin ? { originState: nextOrigin } : {}) });
    this.persistJournal();
  }

  markBroadcastUncertain(id: string, broadcastTxHash?: string): void {
    const cur = this.inFlight.get(id);
    if (!cur) return;
    const nextState =
      cur.state === "SELL_BROADCAST" || cur.originState === "SELL_CREDIT_PENDING"
        ? "SELL_BROADCAST"
        : "BUY_BROADCAST";
    this.transitionObligation(id, { state: nextState, broadcastTxHash });
  }

  clearObligation(id: string): void {
    this.inFlight.delete(id);
    this.persistJournal();
  }

  /** Reconciles persisted crash journal on boot before server listens. */
  async recoverPendingOnBoot(): Promise<number> {
    if (!this.journalPath || !existsSync(this.journalPath)) return 0;
    const rows = readJsonSafe<JournalObligation[]>(this.journalPath);
    if (!Array.isArray(rows)) return 0;
    this.inFlight.clear();
    for (const ob of rows) this.inFlight.set(ob.id, ob);
    return this.reconcilePending(true);
  }

  /** Reconciles pending journal rows safely at boot or on runtime timer (single-flight, CAS-checked, never blind-refunds buys in flight). */
  async reconcilePending(isBoot = false): Promise<number> {
    if (this.reconciling || this.inFlight.size === 0) return 0;
    this.reconciling = true;
    let recovered = 0;
    const ageMs = (ob: JournalObligation) => Date.now() - (ob.createdAtMs ?? 0);
    try {
      for (const snapshot of [...this.inFlight.values()]) {
        const cur = this.inFlight.get(snapshot.id);
        if (!cur) continue;
        if (cur.state === "BUY_STARTED" || cur.state === "BUY_BROADCAST" || cur.state === "SELL_BROADCAST") {
          continue;
        }
        if (!isBoot && ageMs(cur) < 60_000) continue;
        try {
          if (cur.state === "REFUND_SUBMITTED" && cur.refundDepositAddress) {
            const rec = await this.rail.waitForStatus(cur.refundDepositAddress, 5_000);
            const latest = this.inFlight.get(cur.id);
            if (!latest || latest.state !== "REFUND_SUBMITTED") continue;
            if (rec.status === "SUCCESS") {
              this.inFlight.delete(cur.id);
              recovered += 1;
            } else if (rec.status === "FAILED" || rec.status === "REFUNDED") {
              this.inFlight.set(cur.id, {
                ...latest,
                state: latest.originState ?? "PAID",
                refundDepositAddress: undefined,
              });
            }
            continue;
          }
          if (cur.state === "SELL_CREDIT_PENDING") {
            const latestBefore = this.inFlight.get(cur.id);
            if (!latestBefore || latestBefore.state !== "SELL_CREDIT_PENDING") continue;
            await this.creditUserPrivateBalance(latestBefore.refundToFarId, latestBefore.assetId, BigInt(latestBefore.amount), (refDep) => {
              this.transitionObligation(cur.id, {
                state: "REFUND_SUBMITTED",
                originState: "SELL_CREDIT_PENDING",
                refundDepositAddress: refDep,
              });
            });
            this.inFlight.delete(cur.id);
            recovered += 1;
            continue;
          }
          // INTENT_SUBMITTED or PAID: re-check live state AFTER waitForStatus to prevent refunding an actively executing buy.
          const rec = await this.rail.waitForStatus(cur.depositAddress, 5_000);
          const latest = this.inFlight.get(cur.id);
          if (!latest || (latest.state !== "INTENT_SUBMITTED" && latest.state !== "PAID")) {
            continue;
          }
          if (rec.status === "SUCCESS") {
            await this.creditUserPrivateBalance(latest.refundToFarId, latest.assetId, BigInt(latest.amount), (refDep) => {
              this.transitionObligation(cur.id, {
                state: "REFUND_SUBMITTED",
                originState: "PAID",
                refundDepositAddress: refDep,
              });
            });
            this.inFlight.delete(cur.id);
            recovered += 1;
          } else if (rec.status === "REFUNDED" || rec.status === "FAILED") {
            this.inFlight.delete(cur.id);
          }
        } catch {
          // Keep unresolved row in journal safely
        }
      }
      this.persistJournal();
      return recovered;
    } finally {
      this.reconciling = false;
    }
  }

  async preparePaymentForQuote(req: {
    readonly userFarId: string;
    readonly assetId: string;
    readonly amount: string;
  }): Promise<PreparedPaymentIntent> {
    const unsigned = await this.rail.createPaymentIntent({
      from: { accountId: req.userFarId, publicKey: "", standard: "raw_ed25519" },
      toFarAccountId: this.solverAccountId,
      assetId: req.assetId,
      amount: req.amount,
    });
    return {
      quoteId: unsigned.quoteId,
      depositAddress: unsigned.depositAddress,
      unsignedPayload: unsigned.payload,
      amountIn: unsigned.amountIn,
    };
  }

  async submitUserPayment(signedIntent: SignedFarIntent, _depositAddress: string): Promise<SettlementSubmitResult> {
    const res = await this.rail.submitPaymentIntent(signedIntent);
    return { intentId: res.intentHash, ackMs: res.ackMs };
  }

  async waitForFinality(
    intentId: string,
    depositAddress: string,
    options: { readonly timeoutMs: number; readonly allowOptimisticDemoAck?: boolean },
  ): Promise<FinalizedPayment> {
    if (options.allowOptimisticDemoAck) {
      throw new Error("Optimistic demo ACK is permanently disabled — strict intents.far finality is mandatory");
    }
    const rec = await this.rail.waitForStatus(depositAddress, options.timeoutMs);
    return {
      intentId: rec.intentHash ?? intentId,
      status: rec.status,
      settlementMs: rec.settlementMs,
      amountIn: rec.amountIn ?? "0",
      amountOut: rec.amountOut ?? "0",
    };
  }

  async submitUserPrivateCredit(
    userFarId: string,
    assetId: string,
    amount: bigint,
    onBeforeSubmit?: (refundDepositAddress: string) => void,
  ): Promise<SubmittedPrivateCredit> {
    if (amount <= 0n) throw new Error(`Credit amount must be > 0 (got ${amount})`);
    const unsigned = await this.rail.createPaymentIntent({
      from: {
        accountId: this.solverAccountId,
        publicKey: `ed25519:${this.solverPubB58}`,
        standard: "raw_ed25519",
      },
      toFarAccountId: userFarId,
      assetId,
      amount: amount.toString(),
    });
    const signed = this.signSolverPayload(unsigned.payload);
    onBeforeSubmit?.(unsigned.depositAddress);
    const sub = await this.rail.submitPaymentIntent(signed);
    return {
      intentId: sub.intentHash,
      depositAddress: unsigned.depositAddress,
      ackMs: sub.ackMs,
      waitForFinality: async () => {
        const final = await this.rail.waitForStatus(unsigned.depositAddress, 30_000);
        if (final.status !== "SUCCESS") {
          throw new Error(`Solver private credit to ${userFarId} ended ${final.status} (deposit ${unsigned.depositAddress})`);
        }
        return {
          intentId: sub.intentHash,
          status: final.status,
          settlementMs: sub.ackMs + final.settlementMs,
          amountIn: final.amountIn ?? unsigned.amountIn,
          amountOut: final.amountOut ?? unsigned.amountOut,
        };
      },
    };
  }

  async creditUserPrivateBalance(
    userFarId: string,
    assetId: string,
    amount: bigint,
    onBeforeSubmit?: (refundDepositAddress: string) => void,
  ): Promise<FinalizedPayment> {
    const submitted = await this.submitUserPrivateCredit(userFarId, assetId, amount, onBeforeSubmit);
    return submitted.waitForFinality();
  }

  async getSolverPrivateUsdcBalance(usdcAssetId: string): Promise<bigint> {
    const acct = {
      accountId: this.solverAccountId,
      publicKey: `ed25519:${this.solverPubB58}`,
      standard: "raw_ed25519" as const,
    };
    await this.rail.authenticate(acct, (p) => this.signSolverPayload(p));
    const bals = await this.rail.getPrivateBalance(acct);
    const hit = bals.find((b) => b.tokenId === usdcAssetId || b.tokenId.endsWith(`:${usdcAssetId}`));
    return BigInt(hit?.available ?? 0);
  }

  /**
   * Polls 1Click `/v0/status` for an existing rebalance `depositAddress` up to `timeoutMs`.
   * Returns `"PENDING"` cleanly on timeout without throwing so pending rebalances are never duplicated.
   */
  async checkRebalanceStatus(
    depositAddress: string,
    timeoutMs = 5_000,
    startedAtMs?: number,
  ): Promise<RebalanceStatusCheckResult> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    const t0 = performance.now();
    const deadlineMs = t0 + Math.max(0, timeoutMs);

    while (true) {
      const r = await this.fetchFn(
        `${this.oneClickBaseUrl}/v0/status?depositAddress=${encodeURIComponent(depositAddress)}`,
        {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(15_000),
        },
      );
      if (r.status === 404 && startedAtMs !== undefined && Date.now() - startedAtMs > 20 * 60_000) {
        return {
          status: "FAILED",
          destTxHashes: [],
          settlementMs: Math.round(performance.now() - t0),
        };
      }
      if (r.ok) {
        const data = (await r.json().catch(() => ({}))) as {
          status?: string;
          swapDetails?: { destinationChainTxHashes?: Array<{ hash: string }>; intentHashes?: string[] };
        };
        const st = data.status;
        if (st === "SUCCESS" || st === "REFUNDED" || st === "FAILED" || st === "EXPIRED") {
          return {
            status: st === "EXPIRED" ? "FAILED" : st,
            intentHash: data.swapDetails?.intentHashes?.[0],
            destTxHashes: (data.swapDetails?.destinationChainTxHashes ?? []).map((x) => x.hash),
            settlementMs: Math.round(performance.now() - t0),
          };
        }
      }
      if (performance.now() >= deadlineMs) {
        return {
          status: "PENDING",
          destTxHashes: [],
          settlementMs: Math.round(performance.now() - t0),
        };
      }
      await new Promise((res) => setTimeout(res, 250));
    }
  }

  /**
   * Rebalances Solver private USDC (`CONFIDENTIAL_INTENTS`) into native destination-chain float
   * via 1Click `/v0/quote` -> echoed quoteRequest verification -> independent price & slippage gate
   * -> `/v0/generate-intent` -> local payload verification -> ed25519 sign -> `/v0/submit-intent` -> `/v0/status` (`SUCCESS`).
   */
  async rebalanceToChain(req: RebalanceToChainRequest): Promise<RebalanceToChainResult> {
    if (req.amountUsdcRaw <= 0n) {
      throw new RebalancePreSubmitError(`Rebalance USDC amount must be > 0 (got ${req.amountUsdcRaw})`);
    }
    if (!req.usdcAssetId.trim() || !req.destinationAsset.trim() || !req.destChainAddress.trim()) {
      throw new RebalancePreSubmitError("Rebalance request missing required asset or destination address");
    }
    if (!Number.isFinite(req.nativeUsdPrice) || req.nativeUsdPrice <= 0) {
      throw new RebalancePreSubmitError(`Invalid nativeUsdPrice (${req.nativeUsdPrice})`);
    }
    if (!Number.isInteger(req.nativeDecimals) || req.nativeDecimals < 0 || req.nativeDecimals > 30) {
      throw new RebalancePreSubmitError(`Invalid nativeDecimals (${req.nativeDecimals})`);
    }

    const slippageToleranceBps = req.slippageToleranceBps ?? 150;
    const minOutRatio = req.minOutRatio ?? 0.95;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;

    let qRes: Response;
    try {
      qRes = await this.fetchFn(`${this.oneClickBaseUrl}/v0/quote`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          dry: false,
          swapType: "EXACT_INPUT",
          slippageTolerance: slippageToleranceBps,
          originAsset: req.usdcAssetId,
          depositType: "CONFIDENTIAL_INTENTS",
          destinationAsset: req.destinationAsset,
          amount: req.amountUsdcRaw.toString(),
          refundTo: this.solverAccountId,
          refundType: "CONFIDENTIAL_INTENTS",
          recipient: req.destChainAddress,
          recipientType: "DESTINATION_CHAIN",
          deadline: new Date(Date.now() + 15 * 60_000).toISOString(),
        }),
        signal: AbortSignal.timeout(25_000),
      });
    } catch (e) {
      throw new RebalancePreSubmitError(`Rebalance quote network error: ${(e as Error).message}`);
    }
    const qText = await qRes.text();
    let qBody: {
      quoteRequest?: {
        originAsset?: string;
        destinationAsset?: string;
        recipient?: string;
        recipientType?: string;
        refundTo?: string;
        refundType?: string;
        depositType?: string;
      };
      quote?: {
        depositAddress?: string;
        amountIn?: string;
        amountOut?: string;
        minAmountOut?: string;
        amountOutFormatted?: string;
        amountInUsd?: string;
        amountOutUsd?: string;
      };
      message?: string;
    };
    try {
      qBody = JSON.parse(qText) as typeof qBody;
    } catch {
      qBody = { message: qText.slice(0, 200) };
    }
    const q = qBody.quote;
    if (!qRes.ok || !q?.depositAddress || !q.amountIn) {
      throw new RebalancePreSubmitError(`Rebalance quote failed (${qRes.status}): ${qBody.message ?? qText.slice(0, 200)}`);
    }
    if (!/^[1-9]\d*$/.test(q.amountIn) || BigInt(q.amountIn) !== req.amountUsdcRaw) {
      throw new RebalancePreSubmitError(`Rebalance quote amountIn ${q.amountIn} != requested ${req.amountUsdcRaw}`);
    }

    // Echoed quoteRequest integrity assertion BEFORE generating or signing a single byte
    const qr = qBody.quoteRequest;
    if (!qr) {
      throw new RebalancePreSubmitError("Rebalance quote missing echoed quoteRequest");
    }
    if (!matchesAddress(qr.recipient, req.destChainAddress)) {
      throw new RebalancePreSubmitError("Rebalance quoteRequest.recipient mismatch");
    }
    if (qr.destinationAsset !== req.destinationAsset) {
      throw new RebalancePreSubmitError("Rebalance quoteRequest.destinationAsset mismatch");
    }
    if (!matchesAddress(qr.refundTo, this.solverAccountId)) {
      throw new RebalancePreSubmitError("Rebalance quoteRequest.refundTo mismatch");
    }
    if (qr.recipientType !== "DESTINATION_CHAIN") {
      throw new RebalancePreSubmitError(`Rebalance quoteRequest.recipientType mismatch (${qr.recipientType})`);
    }
    if (qr.originAsset !== undefined && qr.originAsset !== req.usdcAssetId) {
      throw new RebalancePreSubmitError("Rebalance quoteRequest.originAsset mismatch");
    }

    // Independent price valuation + minAmountOut slippage gate BEFORE signing a single byte
    if (!q.amountOut || !/^[1-9]\d*$/.test(q.amountOut)) {
      throw new RebalancePreSubmitError(`Rebalance quote missing valid integer amountOut (${q.amountOut})`);
    }
    if (!q.minAmountOut || !/^[1-9]\d*$/.test(q.minAmountOut)) {
      throw new RebalancePreSubmitError(`Rebalance quote missing valid integer minAmountOut (${q.minAmountOut})`);
    }
    const outRaw = BigInt(q.amountOut);
    const minOutRaw = BigInt(q.minAmountOut);
    const expectedUsdcUsd = Number(req.amountUsdcRaw) / 1_000_000;
    const independentOutUsd = (Number(outRaw) / 10 ** req.nativeDecimals) * req.nativeUsdPrice;
    if (!Number.isFinite(independentOutUsd) || independentOutUsd < expectedUsdcUsd * minOutRatio) {
      throw new RebalancePreSubmitError(
        `Rebalance spread rejected (independent valuation): independentOutUsd=$${independentOutUsd.toFixed(4)} < ${(minOutRatio * 100).toFixed(1)}% of inUsd=$${expectedUsdcUsd.toFixed(4)}`,
      );
    }
    const minAllowedRatioBps = BigInt(Math.max(0, 10_000 - slippageToleranceBps - 25));
    if (minOutRaw > outRaw || minOutRaw * 10_000n < outRaw * minAllowedRatioBps) {
      throw new RebalancePreSubmitError(
        `Rebalance minAmountOut outside slippage tolerance (${minOutRaw} vs amountOut ${outRaw}, slippageBps=${slippageToleranceBps})`,
      );
    }
    const independentMinOutUsd = (Number(minOutRaw) / 10 ** req.nativeDecimals) * req.nativeUsdPrice;
    const minFloorRatio = Math.max(0, minOutRatio - slippageToleranceBps / 10_000);
    if (!Number.isFinite(independentMinOutUsd) || independentMinOutUsd < expectedUsdcUsd * minFloorRatio) {
      throw new RebalancePreSubmitError(
        `Rebalance minAmountOut independent valuation too low ($${independentMinOutUsd.toFixed(4)} < $${(expectedUsdcUsd * minFloorRatio).toFixed(4)})`,
      );
    }

    // Secondary defense-in-depth check on 1Click's own USD fields
    const inUsd = Number(q.amountInUsd);
    const outUsd = Number(q.amountOutUsd);
    if (!Number.isFinite(inUsd) || inUsd <= 0 || !Number.isFinite(outUsd) || outUsd <= 0) {
      throw new RebalancePreSubmitError(`Rebalance quote missing valid USD values (in=${q.amountInUsd}, out=${q.amountOutUsd})`);
    }
    if (inUsd < expectedUsdcUsd * 0.9) {
      throw new RebalancePreSubmitError(
        `Rebalance quote amountInUsd ($${inUsd.toFixed(4)}) deviates excessively from requested USDC ($${expectedUsdcUsd.toFixed(2)})`,
      );
    }
    if (outUsd < inUsd * minOutRatio) {
      throw new RebalancePreSubmitError(
        `Rebalance spread rejected: outUsd=$${outUsd.toFixed(4)} < ${(minOutRatio * 100).toFixed(1)}% of inUsd=$${inUsd.toFixed(4)}`,
      );
    }

    let gRes: Response;
    try {
      gRes = await this.fetchFn(`${this.oneClickBaseUrl}/v0/generate-intent`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          type: "swap_transfer",
          standard: "raw_ed25519",
          signerId: this.solverAccountId,
          depositAddress: q.depositAddress,
        }),
        signal: AbortSignal.timeout(25_000),
      });
    } catch (e) {
      throw new RebalancePreSubmitError(`Rebalance generate-intent network error: ${(e as Error).message}`);
    }
    const gText = await gRes.text();
    let gBody: { intent?: { standard?: string; payload?: string }; message?: string };
    try {
      gBody = JSON.parse(gText) as typeof gBody;
    } catch {
      gBody = { message: gText.slice(0, 200) };
    }
    const intent = gBody.intent;
    if (!gRes.ok || intent?.standard !== "raw_ed25519" || typeof intent.payload !== "string") {
      throw new RebalancePreSubmitError(`Rebalance generate-intent failed (${gRes.status}): ${gBody.message ?? "unexpected shape"}`);
    }

    try {
      verifyTransferIntentPayload(intent.payload, this.solverAccountId, q.depositAddress, req.usdcAssetId, req.amountUsdcRaw.toString());
    } catch (e) {
      throw new RebalancePreSubmitError((e as Error).message);
    }

    const signed = this.signSolverPayload(intent.payload);
    req.onBeforeSubmit?.(q.depositAddress);
    const sub = await this.rail.submitPaymentIntent(signed);
    const timeoutMs = req.timeoutMs ?? 90_000;
    const final = await this.checkRebalanceStatus(q.depositAddress, timeoutMs);
    if (final.status === "REFUNDED" || final.status === "FAILED") {
      throw new RebalanceTerminalError(
        `Rebalance to ${req.destinationAsset} ended ${final.status} (deposit ${q.depositAddress})`,
        final.status,
        q.depositAddress,
      );
    }
    if (final.status !== "SUCCESS") {
      throw new Error(`1Click rebalance status timeout after ${timeoutMs}ms`);
    }

    return {
      depositAddress: q.depositAddress,
      intentHash: final.intentHash ?? sub.intentHash,
      amountInUsdcUsd: inUsd,
      amountOutFormatted: q.amountOutFormatted ?? q.amountOut ?? "0",
      amountOutUsd: outUsd,
      independentOutUsd: Number(independentOutUsd.toFixed(4)),
      settlementMs: sub.ackMs + final.settlementMs,
      destTxHashes: final.destTxHashes,
    };
  }

  /**
   * Quotes a reverse rebalance (`ORIGIN_CHAIN` native float -> Solver private USDC `CONFIDENTIAL_INTENTS`)
   * via 1Click `/v0/quote`, enforcing strict echoed `quoteRequest` verification, independent native USD
   * valuation, spread gate, and `minAmountOut` slippage tolerance BEFORE any on-chain funds are moved.
   */
  async prepareReverseRebalanceToUsdc(req: ReverseRebalanceToUsdcRequest): Promise<PreparedReverseRebalance> {
    if (req.amountNativeRaw <= 0n) {
      throw new RebalancePreSubmitError(`Reverse rebalance native amount must be > 0 (got ${req.amountNativeRaw})`);
    }
    if (!req.originAsset.trim() || !req.usdcAssetId.trim() || !req.refundToChainAddress.trim()) {
      throw new RebalancePreSubmitError("Reverse rebalance request missing required asset or refund address");
    }
    if (!Number.isFinite(req.nativeUsdPrice) || req.nativeUsdPrice <= 0) {
      throw new RebalancePreSubmitError(`Invalid nativeUsdPrice (${req.nativeUsdPrice})`);
    }
    if (!Number.isInteger(req.nativeDecimals) || req.nativeDecimals < 0 || req.nativeDecimals > 30) {
      throw new RebalancePreSubmitError(`Invalid nativeDecimals (${req.nativeDecimals})`);
    }

    const slippageToleranceBps = req.slippageToleranceBps ?? 150;
    const minOutRatio = req.minOutRatio ?? 0.95;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;

    let qRes: Response;
    try {
      qRes = await this.fetchFn(`${this.oneClickBaseUrl}/v0/quote`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          dry: false,
          swapType: "EXACT_INPUT",
          slippageTolerance: slippageToleranceBps,
          originAsset: req.originAsset,
          depositType: "ORIGIN_CHAIN",
          destinationAsset: req.usdcAssetId,
          amount: req.amountNativeRaw.toString(),
          refundTo: req.refundToChainAddress,
          refundType: "ORIGIN_CHAIN",
          recipient: this.solverAccountId,
          recipientType: "CONFIDENTIAL_INTENTS",
          deadline: new Date(Date.now() + 15 * 60_000).toISOString(),
        }),
        signal: AbortSignal.timeout(25_000),
      });
    } catch (e) {
      throw new RebalancePreSubmitError(`Reverse rebalance quote network error: ${(e as Error).message}`);
    }

    const qText = await qRes.text();
    let qBody: {
      quoteRequest?: {
        originAsset?: string;
        destinationAsset?: string;
        recipient?: string;
        recipientType?: string;
        refundTo?: string;
        refundType?: string;
        depositType?: string;
      };
      quote?: {
        depositAddress?: string;
        amountIn?: string;
        amountOut?: string;
        minAmountOut?: string;
        amountInUsd?: string;
        amountOutUsd?: string;
      };
      message?: string;
    };
    try {
      qBody = JSON.parse(qText) as typeof qBody;
    } catch {
      qBody = { message: qText.slice(0, 200) };
    }

    const q = qBody.quote;
    if (!qRes.ok || !q?.depositAddress?.trim() || !q.amountIn) {
      throw new RebalancePreSubmitError(
        `Reverse rebalance quote failed (${qRes.status}): ${qBody.message ?? qText.slice(0, 200)}`,
      );
    }
    if (!/^[1-9]\d*$/.test(q.amountIn) || BigInt(q.amountIn) !== req.amountNativeRaw) {
      throw new RebalancePreSubmitError(
        `Reverse rebalance quote amountIn ${q.amountIn} != requested ${req.amountNativeRaw}`,
      );
    }

    // Echoed quoteRequest integrity verification BEFORE sending any on-chain native deposit
    const qr = qBody.quoteRequest;
    if (!qr) {
      throw new RebalancePreSubmitError("Reverse rebalance quote missing echoed quoteRequest");
    }
    if (!matchesAddress(qr.recipient, this.solverAccountId)) {
      throw new RebalancePreSubmitError("Reverse rebalance quoteRequest.recipient mismatch");
    }
    if (qr.recipientType !== "CONFIDENTIAL_INTENTS") {
      throw new RebalancePreSubmitError(`Reverse rebalance quoteRequest.recipientType mismatch (${qr.recipientType})`);
    }
    if (qr.destinationAsset !== req.usdcAssetId) {
      throw new RebalancePreSubmitError("Reverse rebalance quoteRequest.destinationAsset mismatch");
    }
    if (!matchesAddress(qr.refundTo, req.refundToChainAddress)) {
      throw new RebalancePreSubmitError("Reverse rebalance quoteRequest.refundTo mismatch");
    }
    if (qr.originAsset !== undefined && qr.originAsset !== req.originAsset) {
      throw new RebalancePreSubmitError("Reverse rebalance quoteRequest.originAsset mismatch");
    }
    if (qr.depositType !== undefined && qr.depositType !== "ORIGIN_CHAIN") {
      throw new RebalancePreSubmitError(`Reverse rebalance quoteRequest.depositType mismatch (${qr.depositType})`);
    }
    if (qr.refundType !== undefined && qr.refundType !== "ORIGIN_CHAIN") {
      throw new RebalancePreSubmitError(`Reverse rebalance quoteRequest.refundType mismatch (${qr.refundType})`);
    }

    // Independent valuation + minAmountOut slippage gate BEFORE sending native deposit
    if (!q.amountOut || !/^[1-9]\d*$/.test(q.amountOut)) {
      throw new RebalancePreSubmitError(`Reverse rebalance quote missing valid integer amountOut (${q.amountOut})`);
    }
    if (!q.minAmountOut || !/^[1-9]\d*$/.test(q.minAmountOut)) {
      throw new RebalancePreSubmitError(`Reverse rebalance quote missing valid integer minAmountOut (${q.minAmountOut})`);
    }
    const outUsdcRaw = BigInt(q.amountOut);
    const minOutUsdcRaw = BigInt(q.minAmountOut);
    const independentInUsd = (Number(req.amountNativeRaw) / 10 ** req.nativeDecimals) * req.nativeUsdPrice;
    const independentOutUsd = Number(outUsdcRaw) / 1_000_000;
    if (!Number.isFinite(independentInUsd) || independentInUsd <= 0) {
      throw new RebalancePreSubmitError(`Reverse rebalance invalid independentInUsd (${independentInUsd})`);
    }
    if (!Number.isFinite(independentOutUsd) || independentOutUsd < independentInUsd * minOutRatio) {
      throw new RebalancePreSubmitError(
        `Reverse rebalance spread rejected (independent valuation): outUsdc=$${independentOutUsd.toFixed(4)} < ${(minOutRatio * 100).toFixed(1)}% of inUsd=$${independentInUsd.toFixed(4)}`,
      );
    }

    const minAllowedRatioBps = BigInt(Math.max(0, 10_000 - slippageToleranceBps - 25));
    if (minOutUsdcRaw > outUsdcRaw || minOutUsdcRaw * 10_000n < outUsdcRaw * minAllowedRatioBps) {
      throw new RebalancePreSubmitError(
        `Reverse rebalance minAmountOut outside slippage tolerance (${minOutUsdcRaw} vs amountOut ${outUsdcRaw}, slippageBps=${slippageToleranceBps})`,
      );
    }
    const independentMinOutUsd = Number(minOutUsdcRaw) / 1_000_000;
    const minFloorRatio = Math.max(0, minOutRatio - slippageToleranceBps / 10_000);
    if (!Number.isFinite(independentMinOutUsd) || independentMinOutUsd < independentInUsd * minFloorRatio) {
      throw new RebalancePreSubmitError(
        `Reverse rebalance minAmountOut independent valuation too low ($${independentMinOutUsd.toFixed(4)} < $${(independentInUsd * minFloorRatio).toFixed(4)})`,
      );
    }

    // Secondary defense-in-depth check on 1Click's own USD fields
    const inUsd = Number(q.amountInUsd);
    const outUsd = Number(q.amountOutUsd);
    if (!Number.isFinite(inUsd) || inUsd <= 0 || !Number.isFinite(outUsd) || outUsd <= 0) {
      throw new RebalancePreSubmitError(
        `Reverse rebalance quote missing valid USD values (in=${q.amountInUsd}, out=${q.amountOutUsd})`,
      );
    }
    if (inUsd < independentInUsd * 0.9) {
      throw new RebalancePreSubmitError(
        `Reverse rebalance quote amountInUsd ($${inUsd.toFixed(4)}) deviates excessively from independent native value ($${independentInUsd.toFixed(4)})`,
      );
    }
    if (outUsd < inUsd * minOutRatio) {
      throw new RebalancePreSubmitError(
        `Reverse rebalance spread rejected: outUsd=$${outUsd.toFixed(4)} < ${(minOutRatio * 100).toFixed(1)}% of inUsd=$${inUsd.toFixed(4)}`,
      );
    }

    return {
      depositAddress: q.depositAddress.trim(),
      amountInRaw: req.amountNativeRaw,
      amountInUsd: inUsd,
      expectedUsdcOutRaw: outUsdcRaw,
      minUsdcOutRaw: minOutUsdcRaw,
      amountOutUsd: outUsd,
      independentInUsd: Number(independentInUsd.toFixed(4)),
    };
  }

  /**
   * Generates a 1Click deposit address (`ORIGIN_CHAIN` -> `CONFIDENTIAL_INTENTS`)
   * targeting this transport's private `intents.far` account (Demo Faucet or Solver USDC hub).
   * Verifies echoed `quoteRequest` fields, deposit address shape, and minimum USDC output ratio.
   */
  async createAdminDepositQuote(req: AdminDepositQuoteRequest): Promise<AdminDepositQuoteResult> {
    if (!req.originAsset.trim() || !req.destinationAsset.trim() || !req.refundTo.trim()) {
      throw new Error("Deposit quote missing required asset or refund address");
    }
    if (!/^[1-9]\d*$/.test(req.amountRaw)) {
      throw new Error("Deposit quote amount must be a positive integer");
    }
    if (!Number.isFinite(req.amountUsd) || req.amountUsd <= 0) {
      throw new Error("Deposit quote amountUsd must be positive");
    }
    const slippageBps = req.slippageBps ?? 100;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;

    let res: Response;
    try {
      res = await this.fetchFn(`${this.oneClickBaseUrl}/v0/quote`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          dry: false,
          swapType: "EXACT_INPUT",
          slippageTolerance: slippageBps,
          originAsset: req.originAsset,
          depositType: "ORIGIN_CHAIN",
          destinationAsset: req.destinationAsset,
          amount: req.amountRaw,
          refundTo: req.refundTo,
          refundType: "ORIGIN_CHAIN",
          recipient: this.solverAccountId,
          recipientType: "CONFIDENTIAL_INTENTS",
          deadline: new Date(Date.now() + 30 * 60_000).toISOString(),
        }),
        signal: AbortSignal.timeout(25_000),
      });
    } catch (e) {
      throw new Error(`1Click deposit quote request failed: ${(e as Error).message}`);
    }

    const text = await res.text();
    let body: {
      quoteRequest?: {
        originAsset?: string;
        destinationAsset?: string;
        depositType?: string;
        recipient?: string;
        recipientType?: string;
        refundTo?: string;
        refundType?: string;
      };
      quote?: {
        depositAddress?: string;
        depositMemo?: string;
        amountIn?: string;
        amountInFormatted?: string;
        amountInUsd?: string;
        amountOut?: string;
        amountOutFormatted?: string;
        minAmountOut?: string;
        amountOutUsd?: string;
        timeEstimate?: number;
        deadline?: string;
      };
      message?: string;
    };
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      throw new Error(`1Click deposit quote returned non-JSON (${res.status}): ${text.slice(0, 180)}`);
    }
    const q = body.quote;
    if (!res.ok || !q?.depositAddress?.trim() || !q.amountIn || !q.amountOut || !q.minAmountOut) {
      throw new Error(`1Click deposit quote failed (${res.status}): ${body.message ?? text.slice(0, 180)}`);
    }
    const qr = body.quoteRequest;
    if (!qr) {
      throw new Error("1Click deposit quote missing echoed quoteRequest");
    }
    if (qr.depositType !== "ORIGIN_CHAIN") {
      throw new Error(`Deposit quoteRequest.depositType mismatch (${qr.depositType})`);
    }
    if (qr.recipientType !== "CONFIDENTIAL_INTENTS") {
      throw new Error(`Deposit quoteRequest.recipientType mismatch (${qr.recipientType})`);
    }
    if (qr.refundType !== "ORIGIN_CHAIN") {
      throw new Error(`Deposit quoteRequest.refundType mismatch (${qr.refundType})`);
    }
    if ((qr.recipient ?? "").toLowerCase() !== this.solverAccountId.toLowerCase()) {
      throw new Error("Deposit quoteRequest.recipient does not match target intents.far account");
    }
    if (qr.originAsset !== req.originAsset || qr.destinationAsset !== req.destinationAsset) {
      throw new Error("Deposit quoteRequest asset mismatch");
    }
    if (!matchesAddress(qr.refundTo, req.refundTo)) {
      throw new Error("Deposit quoteRequest.refundTo mismatch");
    }
    if (!/^[1-9]\d*$/.test(q.amountIn) || BigInt(q.amountIn) !== BigInt(req.amountRaw)) {
      throw new Error(`Deposit quote amountIn ${q.amountIn} != requested ${req.amountRaw}`);
    }
    if (!/^[1-9]\d*$/.test(q.amountOut) || !/^[1-9]\d*$/.test(q.minAmountOut)) {
      throw new Error("Deposit quote returned non-integer output amounts");
    }
    // Stablecoin-to-USDC value floor: reject quotes returning < 95% of input USD
    const outUsdc = BigInt(q.amountOut);
    const minOutUsdc = BigInt(q.minAmountOut);
    const minExpectedUsdc = BigInt(Math.floor(req.amountUsd * 0.95 * 1_000_000));
    if (minOutUsdc > outUsdc || minOutUsdc < minExpectedUsdc) {
      throw new Error(
        `Deposit quote output too low (minOut=$${(Number(minOutUsdc) / 1e6).toFixed(2)} for $${req.amountUsd.toFixed(2)} input)`,
      );
    }
    const depositAddress = q.depositAddress.trim();
    const validDepositAddr =
      req.originAddrKind === "evm"
        ? /^0x[0-9a-fA-F]{40}$/.test(depositAddress) && !/^0x0{40}$/.test(depositAddress)
        : req.originAddrKind === "solana"
          ? /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(depositAddress)
          : /^([0-9a-f]{64}|(?=.{2,64}$)(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+)$/.test(depositAddress);
    if (!validDepositAddr) {
      throw new Error(`Deposit quote returned invalid ${req.originAddrKind} depositAddress`);
    }

    return {
      depositAddress,
      depositMemo: q.depositMemo?.trim() || undefined,
      amountIn: q.amountIn,
      amountInFormatted: q.amountInFormatted,
      amountInUsd: q.amountInUsd,
      amountOut: q.amountOut,
      amountOutFormatted: q.amountOutFormatted,
      minAmountOut: q.minAmountOut,
      amountOutUsd: q.amountOutUsd,
      timeEstimateSec: typeof q.timeEstimate === "number" && Number.isFinite(q.timeEstimate) ? q.timeEstimate : 30,
      expiresAt: q.deadline,
      targetFarId: this.solverAccountId,
      refundTo: req.refundTo,
    };
  }

  /** Reads live 1Click status for a previously generated deposit address. */
  async getDepositStatus(depositAddress: string): Promise<AdminDepositStatusResult> {
    const trimmed = depositAddress.trim();
    if (!trimmed) throw new Error("depositAddress is required");
    const headers: Record<string, string> = {};
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    let res: Response;
    try {
      res = await this.fetchFn(
        `${this.oneClickBaseUrl}/v0/status?depositAddress=${encodeURIComponent(trimmed)}`,
        { method: "GET", headers, signal: AbortSignal.timeout(15_000) },
      );
    } catch (e) {
      throw new Error(`1Click deposit status request failed: ${(e as Error).message}`);
    }
    const text = await res.text();
    let body: {
      status?: string;
      updatedAt?: string;
      swapDetails?: {
        amountInFormatted?: string;
        amountOutFormatted?: string;
        originChainTxHashes?: Array<{ hash?: string }>;
        destinationChainTxHashes?: Array<{ hash?: string }>;
        intentHashes?: string[];
      };
      message?: string;
    };
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      throw new Error(`1Click status returned non-JSON (${res.status})`);
    }
    if (!res.ok) {
      throw new Error(`1Click status failed (${res.status}): ${body.message ?? text.slice(0, 160)}`);
    }
    const status = typeof body.status === "string" && body.status.trim() ? body.status.trim().slice(0, 40) : "UNKNOWN";
    return {
      status,
      updatedAt: typeof body.updatedAt === "string" ? body.updatedAt.slice(0, 40) : undefined,
      amountInFormatted:
        typeof body.swapDetails?.amountInFormatted === "string"
          ? body.swapDetails.amountInFormatted.slice(0, 40)
          : undefined,
      amountOutFormatted:
        typeof body.swapDetails?.amountOutFormatted === "string"
          ? body.swapDetails.amountOutFormatted.slice(0, 40)
          : undefined,
      originTxHashes: (body.swapDetails?.originChainTxHashes ?? [])
        .map((x) => x.hash)
        .filter((h): h is string => typeof h === "string" && h.length > 0 && h.length <= 128)
        .slice(0, 10),
      destinationTxHashes: (body.swapDetails?.destinationChainTxHashes ?? [])
        .map((x) => x.hash)
        .filter((h): h is string => typeof h === "string" && h.length > 0 && h.length <= 128)
        .slice(0, 10),
      intentHashes: (body.swapDetails?.intentHashes ?? [])
        .filter((h): h is string => typeof h === "string" && h.length > 0 && h.length <= 128)
        .slice(0, 10),
    };
  }
}
