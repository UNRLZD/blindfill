import { b58Decode, b58Encode, buildVersionedNonce, utf8ToBytes } from "../encoding.js";
import {
  SUPPORTED_CHAINS,
  type ChainId,
  DepositInstructions,
  DepositRequest,
  PrivatePaymentRequest,
  RailAccount,
  RailStatusSnapshot,
  RailTokenInfo,
  SignedFarIntent,
  TokenBalance,
  TxReceipt,
  UnsignedPrivatePayment,
  UnsignedWithdrawIntent,
  WithdrawRequest,
} from "../types.js";
import type { PrivacyRail } from "./interface.js";

const DEFAULT_ONECLICK_URL = "https://1click.chaindefuser.com";
const DEFAULT_NEAR_RPC = "https://free.rpc.fastnear.com";
const DEFAULT_SALT = "252812b3";

const MEMO_REQUIRED_ORIGIN_RE = /^(?:nep141|nep245|1cs_v1):(?:xlm|stellar|xrp|ripple|ton)(?:[.\-:]|$)/i;

/** Returns true when a 1Click origin asset belongs to a shared-address memo chain (Stellar, XRP, TON). */
export function isMemoRequiredOriginAsset(originAsset: string): boolean {
  return MEMO_REQUIRED_ORIGIN_RE.test(originAsset.trim());
}

export interface ConfidentialIntentsOptions {
  /** Direct 1Click base URL (or POC server proxy URL so API keys stay server-side). */
  readonly baseUrl?: string;
  /** Optional 1Click partner JWT (server-side only; never pass in browser builds). */
  readonly apiKey?: string;
  /** Optional NEAR RPC URL used to read live intents.near current_salt. */
  readonly nearRpcUrl?: string;
  /** Optional extra headers sent with requests (e.g. demo session headers for proxy). */
  readonly headers?: Readonly<Record<string, string>>;
  /** Optional custom fetch implementation. */
  readonly fetchFn?: typeof fetch;
}

interface QuoteApiResult {
  readonly correlationId?: string;
  readonly quoteRequest?: Record<string, unknown>;
  readonly quote?: {
    readonly depositAddress?: string;
    readonly depositMemo?: string;
    readonly amountIn?: string;
    readonly amountOut?: string;
    readonly minAmountOut?: string;
    readonly amountInUsd?: string;
    readonly amountOutUsd?: string;
    readonly timeEstimate?: number;
    readonly deadline?: string;
  };
}

/**
 * Rail 1: NEAR Confidential Intents (`intents.far`, $70M+ shared compliant crowd).
 * Signs `raw_ed25519` payloads locally on device without any public `add_public_key` link.
 */
export class ConfidentialIntentsRail implements PrivacyRail {
  readonly id = "confidential-intents" as const;
  readonly supportedChains: readonly ChainId[] = SUPPORTED_CHAINS;

  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly nearRpcUrl: string;
  private readonly extraHeaders?: Readonly<Record<string, string>>;
  private readonly fetchFn: typeof fetch;
  private readonly sessions = new Map<string, { token: string; fetchedAt: number }>();

  constructor(opts: ConfidentialIntentsOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_ONECLICK_URL).replace(/\/$/, "");
    this.apiKey = opts.apiKey;
    this.nearRpcUrl = opts.nearRpcUrl ?? DEFAULT_NEAR_RPC;
    this.extraHeaders = opts.headers;
    this.fetchFn = opts.fetchFn ?? fetch.bind(globalThis);
  }

  private async request<T>(method: string, path: string, body?: unknown, bearer?: string | null): Promise<{ status: number; ok: boolean; ms: number; data: T }> {
    const t0 = performance.now();
    const headers: Record<string, string> = { ...this.extraHeaders, "content-type": "application/json" };
    const authToken = bearer === undefined ? this.apiKey : bearer;
    if (authToken) headers.authorization = `Bearer ${authToken}`;
    const res = await this.fetchFn(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(25_000),
    });
    const text = await res.text();
    let data: T;
    try {
      data = JSON.parse(text) as T;
    } catch {
      data = { message: text.slice(0, 300) } as T;
    }
    return { status: res.status, ok: res.ok, ms: Math.round(performance.now() - t0), data };
  }

  /** Reads live `intents.near` `current_salt`, falling back safely to known production salt. */
  async readCurrentSalt(): Promise<string> {
    try {
      const argsB64 = typeof Buffer !== "undefined" ? Buffer.from("{}").toString("base64") : btoa("{}");
      const r = await this.fetchFn(this.nearRpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "query",
          params: {
            request_type: "call_function",
            finality: "final",
            account_id: "intents.near",
            method_name: "current_salt",
            args_base64: argsB64,
          },
        }),
        signal: AbortSignal.timeout(6_000),
      });
      const j = (await r.json()) as { result?: { result?: number[] } };
      if (!j.result?.result) return DEFAULT_SALT;
      const bytes = new Uint8Array(j.result.result);
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as string;
      return typeof parsed === "string" && /^[0-9a-f]{8}$/i.test(parsed) ? parsed : DEFAULT_SALT;
    } catch {
      return DEFAULT_SALT;
    }
  }

  /**
   * Authenticates a `raw_ed25519` private account for balance reads on `/v0/account/balances`.
   * Caches JWTs for 10 minutes (tokens expire in 900s).
   */
  async authenticate(
    account: RailAccount,
    signRawPayload: (payload: string) => Promise<SignedFarIntent> | SignedFarIntent,
  ): Promise<string> {
    const cached = this.sessions.get(account.accountId);
    if (cached && Date.now() - cached.fetchedAt < 600_000) return cached.token;

    const salt = await this.readCurrentSalt();
    const deadline = new Date(Date.now() + 5 * 60_000);
    // 1Click CONFIDENTIAL_INTENTS `/v0/auth/authenticate` domain validates signatures against `intents.near`,
    // whereas `/v0/submit-intent` private transfers verify against `intents.far` (verified on mainnet Probe 0.1).
    const payload = JSON.stringify({
      signer_id: account.accountId,
      verifying_contract: "intents.near",
      deadline: deadline.toISOString(),
      nonce: buildVersionedNonce(salt, deadline.getTime() + 60_000),
      intents: [],
    });
    const signedData = await signRawPayload(payload);
    const r = await this.request<{ accessToken?: string; message?: string }>(
      "POST",
      "/v0/auth/authenticate",
      { signedData },
      null,
    );
    if (!r.ok || !r.data.accessToken) {
      throw new Error(`intents.far auth failed (${r.status}): ${r.data.message ?? "unknown"}`);
    }
    this.sessions.set(account.accountId, { token: r.data.accessToken, fetchedAt: Date.now() });
    return r.data.accessToken;
  }

  setSessionToken(accountId: string, token: string): void {
    this.sessions.set(accountId, { token, fetchedAt: Date.now() });
  }

  async getPrivateBalance(account: RailAccount): Promise<readonly TokenBalance[]> {
    const session = this.sessions.get(account.accountId);
    if (!session) throw new Error(`No active intents.far session for ${account.accountId}; call authenticate() first`);
    const r = await this.request<{ balances?: Array<{ tokenId: string; available: string; source?: string }>; message?: string }>(
      "GET",
      "/v0/account/balances",
      undefined,
      session.token,
    );
    if (!r.ok) throw new Error(`Balance query failed (${r.status}): ${r.data.message ?? "unknown"}`);
    if (!Array.isArray(r.data?.balances)) {
      throw new Error("Balance query returned malformed payload (missing balances array)");
    }
    return r.data.balances.map((b) => ({
      tokenId: b.tokenId,
      available: b.available,
      source: "private" as const,
    }));
  }

  async getRailTokens(): Promise<readonly RailTokenInfo[]> {
    const r = await this.request<RailTokenInfo[] | { tokens?: RailTokenInfo[]; message?: string }>("GET", "/v0/tokens");
    if (!r.ok) {
      const msg = !Array.isArray(r.data) ? r.data?.message : undefined;
      throw new Error(`Rail tokens query failed (${r.status}): ${msg ?? "unknown"}`);
    }
    if (Array.isArray(r.data)) return r.data;
    return Array.isArray(r.data?.tokens) ? r.data.tokens : [];
  }

  async getDepositInstructions(req: DepositRequest): Promise<DepositInstructions> {
    const swapType = req.swapType ?? "EXACT_INPUT";
    const refundType = req.refundType ?? (req.refundTo ? "ORIGIN_CHAIN" : "CONFIDENTIAL_INTENTS");
    const refundTo = req.refundTo ?? req.account.accountId;
    const memoRequired = req.depositMode === "MEMO" || isMemoRequiredOriginAsset(req.originAsset);
    const r = await this.request<QuoteApiResult>("POST", "/v0/quote", {
      dry: false,
      swapType,
      slippageTolerance: req.slippageBps ?? 100,
      originAsset: req.originAsset,
      destinationAsset: req.destinationAsset,
      amount: req.amount,
      depositType: "ORIGIN_CHAIN",
      ...(memoRequired ? { depositMode: "MEMO" } : {}),
      recipient: req.account.accountId,
      recipientType: "CONFIDENTIAL_INTENTS",
      refundTo,
      refundType,
      deadline: new Date(Date.now() + 30 * 60_000).toISOString(),
    });
    const q = r.data.quote;
    const hasExactAmounts = Boolean(q?.amountIn && q.amountOut && q.minAmountOut);
    if (!r.ok || !q?.depositAddress || (swapType === "EXACT_INPUT" && !hasExactAmounts)) {
      throw new Error(`Deposit quote failed (${r.status}): ${JSON.stringify(r.data).slice(0, 200)}`);
    }
    const depositMemo = typeof q.depositMemo === "string" && q.depositMemo.trim().length > 0 ? q.depositMemo.trim() : undefined;
    if (memoRequired && !depositMemo) {
      throw new Error(`Deposit quote for memo-required asset ${req.originAsset} did not return depositMemo`);
    }
    return {
      depositAddress: q.depositAddress,
      ...(depositMemo ? { depositMemo } : {}),
      amountIn: q.amountIn ?? req.amount,
      expectedOut: q.amountOut ?? "0",
      minAmountOut: q.minAmountOut ?? "0",
      timeEstimateSec: q.timeEstimate ?? 25,
      expiresAt: q.deadline,
    };
  }

  async createPaymentIntent(req: PrivatePaymentRequest): Promise<UnsignedPrivatePayment> {
    const qRes = await this.request<QuoteApiResult>("POST", "/v0/quote", {
      dry: req.dry ?? false,
      swapType: "EXACT_INPUT",
      slippageTolerance: req.slippageBps ?? 100,
      originAsset: req.assetId,
      destinationAsset: req.assetId,
      amount: req.amount,
      depositType: "CONFIDENTIAL_INTENTS",
      recipient: req.toFarAccountId,
      recipientType: "CONFIDENTIAL_INTENTS",
      refundTo: req.from.accountId,
      refundType: "CONFIDENTIAL_INTENTS",
      deadline: new Date(Date.now() + 10 * 60_000).toISOString(),
    });
    const q = qRes.data.quote;
    if (!qRes.ok || !q?.depositAddress || !q.amountIn || !q.amountOut || !q.minAmountOut) {
      throw new Error(`Private payment quote failed (${qRes.status}): ${JSON.stringify(qRes.data).slice(0, 200)}`);
    }
    if (BigInt(q.amountIn) !== BigInt(req.amount)) {
      throw new Error(`Private payment quote amountIn ${q.amountIn} != requested ${req.amount}`);
    }

    const gRes = await this.request<{ intent?: { standard?: string; payload?: string }; message?: string }>(
      "POST",
      "/v0/generate-intent",
      {
        type: "swap_transfer",
        standard: "raw_ed25519",
        signerId: req.from.accountId,
        depositAddress: q.depositAddress,
      },
    );
    const intent = gRes.data.intent;
    if (!gRes.ok || intent?.standard !== "raw_ed25519" || typeof intent.payload !== "string") {
      throw new Error(`generate-intent failed (${gRes.status}): ${gRes.data.message ?? "unexpected shape"}`);
    }

    verifyTransferIntentPayload(intent.payload, req.from.accountId, q.depositAddress, req.assetId, req.amount);

    return {
      quoteId: qRes.data.correlationId ?? q.depositAddress,
      depositAddress: q.depositAddress,
      verifyingContract: "intents.far",
      payload: intent.payload,
      amountIn: q.amountIn,
      amountOut: q.amountOut,
      minAmountOut: q.minAmountOut,
      amountInUsd: q.amountInUsd ?? "0",
      amountOutUsd: q.amountOutUsd ?? "0",
      quoteMs: qRes.ms,
      generateMs: gRes.ms,
    };
  }

  async submitPaymentIntent(signedData: SignedFarIntent): Promise<{ intentHash: string; ackMs: number }> {
    const r = await this.request<{ intentHash?: string; message?: string }>("POST", "/v0/submit-intent", {
      type: "swap_transfer",
      signedData,
    });
    if (!r.ok || !r.data.intentHash) {
      throw new Error(`submit-intent failed (${r.status}): ${r.data.message ?? "unknown"}`);
    }
    return { intentHash: r.data.intentHash, ackMs: r.ms };
  }

  async getRailStatus(depositAddress: string, depositMemo?: string): Promise<RailStatusSnapshot> {
    const qs = new URLSearchParams({ depositAddress });
    if (depositMemo && depositMemo.trim().length > 0) {
      qs.set("depositMemo", depositMemo.trim());
    }
    const r = await this.request<{
      status?: string;
      updatedAt?: string;
      message?: string;
      swapDetails?: {
        amountIn?: string;
        amountOut?: string;
        amountInFormatted?: string;
        amountOutFormatted?: string;
        destinationChainTxHashes?: Array<{ hash: string }>;
        intentHashes?: string[];
      };
    }>("GET", `/v0/status?${qs.toString()}`);
    if (!r.ok) {
      throw new Error(`1Click status failed (${r.status}): ${r.data?.message ?? "unknown"}`);
    }
    return {
      status: r.data.status ?? "PENDING_DEPOSIT",
      intentHash: r.data.swapDetails?.intentHashes?.[0],
      destinationTxHashes: (r.data.swapDetails?.destinationChainTxHashes ?? []).map((x) => x.hash),
      amountIn: r.data.swapDetails?.amountIn,
      amountOut: r.data.swapDetails?.amountOut,
      amountInFormatted: r.data.swapDetails?.amountInFormatted,
      amountOutFormatted: r.data.swapDetails?.amountOutFormatted,
      updatedAt: r.data.updatedAt,
    };
  }

  async waitForStatus(depositAddress: string, timeoutMs = 45_000, depositMemo?: string): Promise<TxReceipt> {
    const t0 = performance.now();
    while (performance.now() - t0 < timeoutMs) {
      try {
        const snap = await this.getRailStatus(depositAddress, depositMemo);
        if (["SUCCESS", "REFUNDED", "FAILED"].includes(snap.status)) {
          return {
            status: snap.status as "SUCCESS" | "REFUNDED" | "FAILED",
            intentHash: snap.intentHash,
            destinationTxHashes: snap.destinationTxHashes,
            ...(snap.amountIn ? { amountIn: snap.amountIn } : {}),
            ...(snap.amountOut ? { amountOut: snap.amountOut } : {}),
            settlementMs: Math.round(performance.now() - t0),
          };
        }
      } catch {
        // Keep polling until timeout
      }
      await new Promise((res) => setTimeout(res, 150));
    }
    throw new Error(`1Click status timeout after ${timeoutMs}ms`);
  }

  async prepareWithdraw(req: Omit<WithdrawRequest, "signIntent">): Promise<UnsignedWithdrawIntent> {
    const qRes = await this.request<QuoteApiResult>("POST", "/v0/quote", {
      dry: false,
      swapType: "EXACT_INPUT",
      slippageTolerance: req.slippageBps ?? 100,
      originAsset: req.originAsset,
      destinationAsset: req.destinationAsset,
      amount: req.amount,
      depositType: "CONFIDENTIAL_INTENTS",
      recipient: req.recipientAddress,
      recipientType: "DESTINATION_CHAIN",
      refundTo: req.from.accountId,
      refundType: "CONFIDENTIAL_INTENTS",
      deadline: new Date(Date.now() + 15 * 60_000).toISOString(),
    });
    const q = qRes.data.quote;
    if (!qRes.ok || !q?.depositAddress || !q.amountIn) {
      throw new Error(`Withdraw quote failed (${qRes.status}): ${JSON.stringify(qRes.data).slice(0, 200)}`);
    }
    if (BigInt(q.amountIn) !== BigInt(req.amount)) {
      throw new Error(`Withdraw quote amountIn ${q.amountIn} != requested ${req.amount}`);
    }
    const gRes = await this.request<{ intent?: { standard?: string; payload?: string } }>("POST", "/v0/generate-intent", {
      type: "swap_transfer",
      standard: "raw_ed25519",
      signerId: req.from.accountId,
      depositAddress: q.depositAddress,
    });
    const payload = gRes.data.intent?.payload;
    if (!gRes.ok || !payload) throw new Error("Withdraw generate-intent failed");
    verifyTransferIntentPayload(payload, req.from.accountId, q.depositAddress, req.originAsset, req.amount);
    return {
      quoteId: qRes.data.correlationId ?? q.depositAddress,
      depositAddress: q.depositAddress,
      payload,
      amountIn: q.amountIn,
      expectedOut: q.amountOut ?? "0",
      minAmountOut: q.minAmountOut ?? "0",
      timeEstimateSec: q.timeEstimate ?? 30,
      expiresAt: q.deadline,
    };
  }

  async submitWithdraw(signedData: SignedFarIntent): Promise<{ intentHash: string; ackMs: number }> {
    return this.submitPaymentIntent(signedData);
  }

  async withdrawToAddress(req: WithdrawRequest): Promise<TxReceipt> {
    const prepared = await this.prepareWithdraw(req);
    const signed = await req.signIntent(prepared.payload);
    const sub = await this.submitWithdraw(signed);
    const final = await this.waitForStatus(prepared.depositAddress, 90_000);
    return { ...final, intentHash: final.intentHash ?? sub.intentHash };
  }
}

/**
 * Verifies a 1Click `generate-intent` JSON payload locally before signing:
 * - verifying_contract must be `intents.far`
 * - signer_id must match the user's account
 * - deadline must be <= 4 days
 * - every action must be `transfer` strictly to `depositAddress` moving only `assetId` up to `maxIn`
 */
export function verifyTransferIntentPayload(
  payloadStr: string,
  expectedSignerId: string,
  expectedDepositAddress: string,
  expectedAssetId: string,
  maxAmountIn: string,
): void {
  const p = JSON.parse(payloadStr) as {
    signer_id?: string;
    verifying_contract?: string;
    deadline?: string;
    intents?: Array<{ intent?: string; receiver_id?: string; tokens?: Record<string, string> }>;
  };
  if (p.signer_id !== expectedSignerId) {
    throw new Error(`Intent signer_id mismatch: got ${p.signer_id}, expected ${expectedSignerId}`);
  }
  if (p.verifying_contract !== "intents.far") {
    throw new Error(`Unexpected verifying_contract: ${p.verifying_contract}`);
  }
  const deadlineMs = Date.parse(p.deadline ?? "");
  if (!Number.isFinite(deadlineMs) || deadlineMs - Date.now() > 4 * 86_400_000) {
    throw new Error(`Suspicious intent deadline: ${p.deadline}`);
  }
  let total = 0n;
  for (const act of p.intents ?? []) {
    if (act.intent !== "transfer" || act.receiver_id !== expectedDepositAddress) {
      throw new Error(`Refusing non-transfer or mismatched receiver intent: ${JSON.stringify(act)}`);
    }
    for (const [tokenKey, amt] of Object.entries(act.tokens ?? {})) {
      const imtMatch = /^imt:[a-zA-Z0-9_-]+:(.+)$/.exec(tokenKey);
      if (tokenKey !== expectedAssetId && imtMatch?.[1] !== expectedAssetId) {
        throw new Error(`Intent attempts to move unexpected asset ${tokenKey}`);
      }
      if (!/^[1-9]\d*$/.test(amt)) {
        throw new Error(`Invalid integer transfer amount in intent: ${amt}`);
      }
      total += BigInt(amt);
    }
  }
  if (total <= 0n || total > BigInt(maxAmountIn)) {
    throw new Error(`Intent transfer total ${total} outside allowed (0, ${maxAmountIn}]`);
  }
}

/** Helper to verify an `ed25519` public key format cleanly. */
export function formatEd25519Key(pub32: Uint8Array): string {
  return `ed25519:${b58Encode(pub32)}`;
}

export function parseEd25519Key(prefixed: string): Uint8Array {
  return b58Decode(prefixed.replace(/^ed25519:/, ""));
}

export function encodePayloadBytes(payload: string): Uint8Array {
  return utf8ToBytes(payload);
}
