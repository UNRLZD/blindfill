import type { SellPrepareResponse, SellSubmitRequest } from "@unrlzd/blindfill";
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import bs58 from "bs58";
import { CHAIN_DEFAULTS, EXPLORER_TX_URL } from "../config.js";
import { RebalancePreSubmitError } from "../settlement/oneclick-far.js";
import { BroadcastError, type BuyQuoteResult, type ChainExecutor, type ExecutedBuyResult, type ExecutedSellResult, type PreparedBuyStorage } from "./interface.js";
import { getLiveNativeUsdPrice } from "./price-cache.js";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SHARED_BASE_MINTS = new Set([SOL_MINT, USDC_MINT]);
const PUMP = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
const PUMP_AMM = new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");

/** Solana hard raw transaction packet limit (IPv6 MTU 1280 - 48B headers). */
export const SOLANA_MAX_TX_BYTES = 1232;

/** Short TTL for auto-excluding an AMM whose on-chain program failed pre-broadcast simulation (e.g. stale CLMM pool). */
export const DEGRADED_DEX_TTL_MS = 5 * 60_000;
const MAX_SIM_RETRY_ATTEMPTS = 3;
const MAX_EXCLUDED_DEX_LABELS = 8;

const SOLANA_AMM_PROGRAM_TO_JUP_LABEL: Readonly<Record<string, string>> = {
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: "Raydium CLMM",
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": "Raydium",
  CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: "Raydium CP",
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: "Whirlpool",
  LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: "Meteora DLMM",
  cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG: "Meteora DAMM v2",
  Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB: "Meteora",
  pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA: "Pump.fun Amm",
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P": "Pump.fun",
  SoLFiHG9TfgtdUXUjWAxi3LtvYuFyDLVhBWxdMZxyCe: "SolFi",
  SV2EYYJyRz2YhfXwXnhNAevDEui5Q6yrfyo13WtupPF: "SolFi V2",
  "2wT8Yq49kHgDzXuPxZSaeLaH1qbmGXtEyPy64bL7aD3c": "Lifinity V2",
  PhoeNiXZ8ByJGLkxNfZRnkUfjvmuYqLR89jjFHGqdXY: "Phoenix",
  opnb2LAfJYbRMAHHvqjCwQxanZn7ReEHp1k81EohpZb: "OpenBook V2",
};

/**
 * Inspects a failed pre-broadcast Solana simulation and extracts Jupiter `excludeDexes` labels to retry without.
 * - Never blames a DEX when the failure is a fee-payer lamport/rent shortage (`SystemProgram` / `insufficient lamports`).
 * - When logs pinpoint a known AMM program ID (e.g. Raydium CLMM `0x1780 LiquidityInsufficient`), returns ONLY that
 *   exact DEX with `pinpoint: true` so it can be circuit-broken cleanly across tokens for `DEGRADED_DEX_TTL_MS`.
 * - Otherwise falls back to excluding all route labels for the current attempt only (`pinpoint: false`).
 */
export function extractFailedDexLabels(
  routePlan: ReadonlyArray<{
    readonly swapInfo?: { readonly label?: string; readonly inputMint?: string; readonly outputMint?: string };
  }> | undefined,
  simLogs: ReadonlyArray<string> | null | undefined,
  alreadyExcluded: ReadonlySet<string> = new Set(),
): { readonly labels: string[]; readonly pinpoint: boolean; readonly sharedBaseHop: boolean } {
  const logs = simLogs ?? [];
  const joinedLogs = logs.join("\n");
  if (
    /Transfer: insufficient lamports|insufficient funds for rent|Program 11111111111111111111111111111111 failed/i.test(
      joinedLogs,
    )
  ) {
    return { labels: [], pinpoint: false, sharedBaseHop: false };
  }

  const steps = routePlan ?? [];
  const routeLabels = [
    ...new Set(
      steps
        .map((step) => step.swapInfo?.label?.trim() ?? "")
        .filter((lbl) => lbl.length > 0),
    ),
  ];

  // Check if simulation logs pinpoint a specific failing AMM program
  const pinpointed: string[] = [];
  for (const line of logs) {
    const m = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) failed:/i.exec(line.trim());
    if (!m) continue;
    const mapped = SOLANA_AMM_PROGRAM_TO_JUP_LABEL[m[1]!];
    if (mapped && !alreadyExcluded.has(mapped) && !pinpointed.includes(mapped)) {
      pinpointed.push(mapped);
    }
  }
  if (pinpointed.length > 0) {
    // Only apply cross-token global TTL if the failing AMM was routing a shared base pair (e.g. SOL <-> USDC);
    // otherwise scope the TTL strictly to the specific token mint so one bad token pool never degrades a DEX globally.
    const sharedBaseHop = steps.some(
      (s) =>
        s.swapInfo?.label &&
        pinpointed.includes(s.swapInfo.label.trim()) &&
        Boolean(s.swapInfo.inputMint && s.swapInfo.outputMint) &&
        SHARED_BASE_MINTS.has(s.swapInfo.inputMint!) &&
        SHARED_BASE_MINTS.has(s.swapInfo.outputMint!),
    );
    return { labels: pinpointed, pinpoint: true, sharedBaseHop };
  }

  const remaining = routeLabels.filter((lbl) => !alreadyExcluded.has(lbl));
  return { labels: remaining, pinpoint: false, sharedBaseHop: false };
}

export interface SolanaRouteTier {
  readonly label: string;
  readonly params: Readonly<Record<string, string>>;
}

export const SOLANA_ROUTE_TIERS: readonly SolanaRouteTier[] = [
  { label: "tier1:max40", params: { maxAccounts: "40" } },
  { label: "tier2:max30", params: { maxAccounts: "30" } },
  { label: "tier3:max24-direct", params: { maxAccounts: "24", onlyDirectRoutes: "true" } },
  { label: "tier4:max18-direct", params: { maxAccounts: "18", onlyDirectRoutes: "true" } },
];

export interface FittingSolanaRouteResult<TBuilt> {
  readonly built: TBuilt;
  readonly tx: VersionedTransaction;
  readonly rawLen: number;
  readonly tier: SolanaRouteTier;
  readonly skippedOptionalPost: boolean;
}

function isJupRouteUnavailableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /no routes? found|could not find any route|route[_\s-]*unavailable|route not found|COULD_NOT_FIND_ANY_ROUTE|NO_ROUTES_FOUND|too many accounts|transaction too large|exceeds \d+-byte packet limit/i.test(
    msg,
  );
}

function measureSerializedTxBytes(tx: VersionedTransaction): number {
  try {
    return tx.serialize().length;
  } catch (e) {
    // @solana/web3.js allocates fixed buffers (e.g. PACKET_DATA_SIZE 1232B in MessageV0.serialize());
    // any RangeError during serialization indicates an oversized transaction.
    if (e instanceof RangeError) {
      return Number.POSITIVE_INFINITY;
    }
    throw e;
  }
}

function logSolanaWarn(fields: Record<string, unknown>): void {
  console.warn(JSON.stringify({ t: new Date().toISOString(), level: 40, svc: "blindfill-solver", ...fields }));
}

/**
 * Progressively tightens Jupiter route tiers until the FULL compiled V0 transaction
 * (including ComputeBudget, pre, cleanup, and post instructions) fits within `SOLANA_MAX_TX_BYTES` (1232B).
 * If even the tightest tier exceeds 1232B on a full sell with optional post ATA-close instructions,
 * falls back cleanly to compiling without optional post so user exits never fail over rent close bytes.
 */
export async function selectFittingSolanaRoute<TBuilt>(opts: {
  readonly fetchRoute: (tier: SolanaRouteTier) => Promise<TBuilt>;
  readonly compileTx: (built: TBuilt, includeOptionalPost: boolean) => VersionedTransaction;
  readonly hasOptionalPost?: boolean;
  readonly tiers?: readonly SolanaRouteTier[];
  readonly maxBytes?: number;
  readonly onWarn?: (fields: Record<string, unknown>) => void;
}): Promise<FittingSolanaRouteResult<TBuilt>> {
  const tiers = opts.tiers ?? SOLANA_ROUTE_TIERS;
  const maxBytes = opts.maxBytes ?? SOLANA_MAX_TX_BYTES;
  const hasOptionalPost = opts.hasOptionalPost ?? false;
  const warn = opts.onWarn ?? logSolanaWarn;

  const oversizedCandidates: Array<{ tier: SolanaRouteTier; built: TBuilt; rawLen: number }> = [];
  const attempts: string[] = [];
  let lastRouteErr: Error | null = null;

  for (const tier of tiers) {
    let built: TBuilt;
    try {
      built = await opts.fetchRoute(tier);
    } catch (e) {
      if (!isJupRouteUnavailableError(e)) throw e;
      lastRouteErr = e instanceof Error ? e : new Error(String(e));
      attempts.push(`${tier.label}=no_route`);
      warn({ msg: "solana_route_tier_unavailable", tier: tier.label, params: tier.params, err: lastRouteErr.message });
      continue;
    }

    const tx = opts.compileTx(built, true);
    const rawLen = measureSerializedTxBytes(tx);
    if (rawLen <= maxBytes) {
      return { built, tx, rawLen, tier, skippedOptionalPost: false };
    }

    const rawLabel = Number.isFinite(rawLen) ? `${rawLen}B` : `>${maxBytes}B(overrun)`;
    attempts.push(`${tier.label}=${rawLabel}`);
    warn({
      msg: "solana_tx_oversized_retry",
      tier: tier.label,
      params: tier.params,
      rawLen: Number.isFinite(rawLen) ? rawLen : `>${maxBytes}(overrun)`,
      maxBytes,
    });
    oversizedCandidates.push({ tier, built, rawLen });
  }

  if (hasOptionalPost && oversizedCandidates.length > 0) {
    // Prefer best-priced earlier tier (e.g. tier1:max40) without optional post before tighter direct-only routes
    for (const cand of oversizedCandidates) {
      const fallbackTx = opts.compileTx(cand.built, false);
      const fallbackLen = measureSerializedTxBytes(fallbackTx);
      if (fallbackLen <= maxBytes) {
        warn({
          msg: "solana_tx_skipped_optional_post_to_fit",
          tier: cand.tier.label,
          withPostBytes: Number.isFinite(cand.rawLen) ? cand.rawLen : `>${maxBytes}(overrun)`,
          withoutPostBytes: fallbackLen,
          maxBytes,
        });
        return {
          built: cand.built,
          tx: fallbackTx,
          rawLen: fallbackLen,
          tier: cand.tier,
          skippedOptionalPost: true,
        };
      }
      attempts.push(
        `${cand.tier.label}(no-post)=${Number.isFinite(fallbackLen) ? `${fallbackLen}B` : `>${maxBytes}B(overrun)`}`,
      );
    }
  }

  if (oversizedCandidates.length > 0) {
    throw new Error(
      `Solana swap transaction exceeds ${maxBytes}-byte packet limit across all route tiers (${attempts.join(", ")})`,
    );
  }
  if (lastRouteErr) throw lastRouteErr;
  throw new Error("Failed to build Solana swap route");
}

const uva = (u: PublicKey, prog: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("user_volume_accumulator"), u.toBuffer()], prog)[0];

const closeUva = (user: PublicKey, prog: PublicKey) =>
  new TransactionInstruction({
    programId: prog,
    data: Buffer.from([249, 69, 164, 218, 150, 103, 84, 138]),
    keys: [
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: uva(user, prog), isSigner: false, isWritable: true },
      { pubkey: PublicKey.findProgramAddressSync([Buffer.from("__event_authority")], prog)[0], isSigner: false, isWritable: false },
      { pubkey: prog, isSigner: false, isWritable: false },
    ],
  });

const ixFromApi = (ix: { programId: string; accounts: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>; data: string }) =>
  new TransactionInstruction({
    programId: new PublicKey(ix.programId),
    keys: ix.accounts.map((a) => ({ pubkey: new PublicKey(a.pubkey), isSigner: a.isSigner, isWritable: a.isWritable })),
    data: Buffer.from(ix.data, "base64"),
  });

interface JupBuildBody {
  outAmount: string;
  otherAmountThreshold: string;
  setupInstructions: Parameters<typeof ixFromApi>[0][];
  swapInstruction: Parameters<typeof ixFromApi>[0];
  cleanupInstruction?: Parameters<typeof ixFromApi>[0];
  otherInstructions?: Parameters<typeof ixFromApi>[0][];
  computeBudgetInstructions?: Array<{ data: string }>;
  addressesByLookupTableAddress?: Record<string, string[]>;
  blockhashWithMetadata: { blockhash: number[] };
  routePlan: Array<{ swapInfo: { label: string; inputMint?: string; outputMint?: string } }>;
}

interface PendingSolSell {
  readonly expectedMessageBytes: Buffer;
  readonly tokenAddress: string;
  readonly soldAmount: string;
  readonly expectedOutLamports: bigint;
  readonly minOutLamports: bigint;
  readonly solUsdPrice: number;
  readonly walletW: string;
  readonly isFullSell: boolean;
  readonly rentLamports: bigint;
  readonly isPumpAmm: boolean;
  readonly expiresAtMs: number;
}

export class SolanaExecutor implements ChainExecutor {
  readonly chain = "solana" as const;

  private readonly floatKp: Keypair;
  private readonly rpcs: readonly [string, string];
  private readonly conn: Connection;
  private readonly jupKey?: string;
  private readonly pendingSells = new Map<string, PendingSolSell>();
  private readonly mintProgramCache = new Map<string, PublicKey>();
  private readonly degradedDexUntilMs = new Map<string, number>();

  constructor(opts: { readonly floatSecret: number[]; readonly rpcs: readonly [string, string]; readonly jupApiKey?: string }) {
    this.floatKp = Keypair.fromSecretKey(Uint8Array.from(opts.floatSecret));
    this.rpcs = opts.rpcs;
    this.conn = new Connection(opts.rpcs[0], "confirmed");
    this.jupKey = opts.jupApiKey;
  }

  private getDegradedDexLabels(tokenMint: string, nowMs = Date.now()): string[] {
    const active: string[] = [];
    for (const [key, untilMs] of this.degradedDexUntilMs) {
      if (nowMs >= untilMs) {
        this.degradedDexUntilMs.delete(key);
        continue;
      }
      const sep = key.indexOf(":");
      if (sep <= 0) continue;
      const scope = key.slice(0, sep);
      const label = key.slice(sep + 1);
      if ((scope === "*" || scope === tokenMint) && !active.includes(label)) {
        active.push(label);
      }
    }
    return active;
  }

  private markDegradedDexes(tokenMint: string, labels: readonly string[], sharedBaseHop: boolean, nowMs = Date.now()): void {
    const scope = sharedBaseHop ? "*" : tokenMint;
    const untilMs = nowMs + DEGRADED_DEX_TTL_MS;
    for (const label of labels) {
      const clean = label.trim();
      if (clean) this.degradedDexUntilMs.set(`${scope}:${clean}`, untilMs);
    }
  }

  private formatExcludeDexes(tokenMint: string, attemptExcluded: ReadonlySet<string>, includeDegraded: boolean): string | undefined {
    const merged: string[] = [];
    const add = (label: string) => {
      if (label && !merged.includes(label) && merged.length < MAX_EXCLUDED_DEX_LABELS) {
        merged.push(label);
      }
    };
    for (const lbl of attemptExcluded) add(lbl);
    if (includeDegraded) {
      for (const lbl of this.getDegradedDexLabels(tokenMint)) add(lbl);
    }
    return merged.length > 0 ? merged.join(",") : undefined;
  }

  getSolverAddress(): string {
    return this.floatKp.publicKey.toBase58();
  }

  async getFloatBalance(): Promise<bigint> {
    return BigInt(await this.conn.getBalance(this.floatKp.publicKey, "confirmed"));
  }

  /**
   * Sends excess native SOL float to a verified 1Click reverse-rebalance deposit address.
   * Strictly enforces `bal > minFloorRaw + amountRaw + 10_000n` BEFORE signing or broadcasting.
   */
  async sendNativeToDeposit(depositAddress: string, amountRaw: bigint): Promise<{ txHash: string }> {
    if (amountRaw <= 0n || amountRaw > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RebalancePreSubmitError(`solana reverse sweep amount out of range (got ${amountRaw})`);
    }
    const trimmed = depositAddress.trim();
    let destPub: PublicKey;
    try {
      destPub = new PublicKey(trimmed);
    } catch {
      throw new RebalancePreSubmitError(`Invalid solana reverse sweep deposit address: ${depositAddress}`);
    }
    if (destPub.toBase58() !== trimmed || destPub.equals(SystemProgram.programId)) {
      throw new RebalancePreSubmitError(`Invalid solana reverse sweep deposit address: ${depositAddress}`);
    }
    if (destPub.equals(this.floatKp.publicKey)) {
      throw new RebalancePreSubmitError("Refusing self-transfer reverse sweep on solana");
    }

    let bal: bigint;
    try {
      bal = await this.getFloatBalance();
    } catch (e) {
      throw new RebalancePreSubmitError(`solana reverse sweep pre-flight balance RPC failed: ${(e as Error).message}`);
    }
    const minFloorRaw = CHAIN_DEFAULTS.solana.minFloorRaw;
    const gasReserve = 10_000n;
    if (bal <= minFloorRaw + amountRaw + gasReserve) {
      throw new RebalancePreSubmitError(
        `solana reverse sweep rejected: balance ${bal} <= floor ${minFloorRaw} + amount ${amountRaw} + gasReserve ${gasReserve}`,
      );
    }

    let blockhash: string;
    try {
      blockhash = (await this.conn.getLatestBlockhash("confirmed")).blockhash;
    } catch (e) {
      throw new RebalancePreSubmitError(`solana reverse sweep pre-flight blockhash RPC failed: ${(e as Error).message}`);
    }
    const msg = new TransactionMessage({
      payerKey: this.floatKp.publicKey,
      recentBlockhash: blockhash,
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 5_000 }),
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000 }),
        SystemProgram.transfer({
          fromPubkey: this.floatKp.publicKey,
          toPubkey: destPub,
          lamports: Number(amountRaw),
        }),
      ],
    }).compileToV0Message();
    const tx = new VersionedTransaction(msg);
    tx.sign([this.floatKp]);
    const rawSig = bs58.encode(tx.signatures[0]!);
    try {
      const { sig } = await this.sendAndConfirm(tx);
      return { txHash: sig };
    } catch (e) {
      throw new BroadcastError((e as Error).message, rawSig);
    }
  }

  private async jupGet<T>(path: string): Promise<T> {
    const r = await fetch(`https://api.jup.ag${path}`, {
      headers: this.jupKey ? { "x-api-key": this.jupKey } : {},
      signal: AbortSignal.timeout(15_000),
    });
    const j = (await r.json()) as T & { error?: string };
    if (!r.ok) throw new Error(`Jupiter ${path} HTTP ${r.status}: ${JSON.stringify(j).slice(0, 200)}`);
    return j;
  }

  private async getSolUsdPrice(): Promise<number> {
    return getLiveNativeUsdPrice("SOL", this.jupKey);
  }

  private async getMintProgram(mintAddress: string, mint: PublicKey): Promise<PublicKey> {
    const key = mint.toBase58();
    const cached = this.mintProgramCache.get(key);
    if (cached) return cached;
    const mintInfo = await this.conn.getAccountInfo(mint, "confirmed");
    if (!mintInfo) throw new Error(`Solana mint ${mintAddress} not found`);
    if (this.mintProgramCache.size >= 512) this.mintProgramCache.clear();
    this.mintProgramCache.set(key, mintInfo.owner);
    return mintInfo.owner;
  }

  async quoteBuy(tokenAddress: string, usdAmount: number, slippageBps: number, tokenUsdPrice: number): Promise<BuyQuoteResult> {
    const solUsd = await this.getSolUsdPrice();
    const amountLamports = BigInt(Math.max(1_000_000, Math.round((usdAmount / solUsd) * 1e9)));
    type JupQuoteBody = {
      outAmount: string;
      otherAmountThreshold: string;
      inUsdValue?: string;
      outUsdValue?: string;
    };
    const baseQuoteParams: Record<string, string> = {
      inputMint: SOL_MINT,
      outputMint: tokenAddress,
      amount: amountLamports.toString(),
      slippageBps: String(slippageBps),
    };
    const activeExclude = this.formatExcludeDexes(tokenAddress, new Set(), true);
    let q: JupQuoteBody;
    try {
      q = await this.jupGet<JupQuoteBody>(
        `/swap/v2/quote?${new URLSearchParams(activeExclude ? { ...baseQuoteParams, excludeDexes: activeExclude } : baseQuoteParams)}`,
      );
    } catch (e) {
      // Single-venue token guard: if TTL-excluded DEX was the token's only pool, retry cleanly without TTL exclusion
      if (activeExclude && isJupRouteUnavailableError(e)) {
        q = await this.jupGet<JupQuoteBody>(`/swap/v2/quote?${new URLSearchParams(baseQuoteParams)}`);
      } else {
        throw e;
      }
    }

    const parsedOutUsd = Number(q.outUsdValue);
    const expectedOutUsd = Number.isFinite(parsedOutUsd) && parsedOutUsd > 0 ? parsedOutUsd : usdAmount * 0.99;
    const rentLamports = 2_039_280n; // Refundable ATA rent deposit, returned on 100% sell
    return {
      chain: "solana",
      tokenOut: tokenAddress,
      amountInNative: amountLamports.toString(),
      amountInUsd: usdAmount,
      expectedOut: q.outAmount,
      minAmountOut: q.otherAmountThreshold,
      expectedOutUsd,
      slippageBps,
      refundableOverhead: {
        nativeAmount: rentLamports.toString(),
        nativeSymbol: "SOL",
        usdEstimate: Number(((Number(rentLamports) / 1e9) * solUsd).toFixed(4)),
        description: "Refundable Solana ATA rent deposit (~0.002 SOL, reclaimed straight back to intents.far on 100% sell)",
      },
      solverChainAddress: this.floatKp.publicKey.toBase58(),
      rawContext: { amountLamports: amountLamports.toString(), slippageBps, solUsd },
    };
  }

  private rpcLabel(url: string): string {
    return url.includes("helius") ? "mainnet.helius-rpc.com" : url;
  }

  private async sendAndConfirm(
    tx: VersionedTransaction,
    onBroadcast?: (txHash: string) => void,
  ): Promise<{ sig: string; confirmedRpcUrl: string; checks: { rpc: string; ok: boolean }[] }> {
    const raw = tx.serialize();
    const b64 = Buffer.from(raw).toString("base64");
    const sig = bs58.encode(tx.signatures[0]!);
    const hasBackup = Boolean(this.rpcs[1] && this.rpcs[1] !== this.rpcs[0]);
    const backupConn = hasBackup ? new Connection(this.rpcs[1]!, "confirmed") : null;
    let activeUrl = this.rpcs[0];
    let activeConn = this.conn;
    const sendOnce = () =>
      Promise.allSettled([
        activeConn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }),
        fetch("https://mainnet.block-engine.jito.wtf/api/v1/transactions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params: [b64, { encoding: "base64" }] }),
        }),
      ]);
    await sendOnce();
    onBroadcast?.(sig);
    const timer = setInterval(sendOnce, 2_000);
    const t0 = performance.now();
    try {
      while (performance.now() - t0 < 45_000) {
        let st;
        try {
          st = (await activeConn.getSignatureStatuses([sig])).value[0];
        } catch (err) {
          // Immediate failover to backup RPC on primary transport/HTTP/timeout error
          if (backupConn && activeUrl === this.rpcs[0]) {
            activeUrl = this.rpcs[1]!;
            activeConn = backupConn;
            continue;
          }
          throw err;
        }
        if (st?.err != null) {
          throw new Error(`Solana tx ${sig} failed on-chain finality verification: ${JSON.stringify(st.err)}`);
        }
        if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) {
          return {
            sig,
            confirmedRpcUrl: activeUrl,
            checks: [{ rpc: this.rpcLabel(activeUrl), ok: true }],
          };
        }
        if (backupConn && activeUrl === this.rpcs[0] && performance.now() - t0 >= 8_000) {
          activeUrl = this.rpcs[1]!;
          activeConn = backupConn;
          continue;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      throw new Error(`Solana tx ${sig} confirm timeout`);
    } finally {
      clearInterval(timer);
    }
  }

  /**
   * Fast 1-RPC authoritative finality check on primary RPC (`this.rpcs[0]`),
   * failing over IMMEDIATELY to backup RPC (`this.rpcs[1]`) if primary throws a transport/timeout error,
   * or after primary polling if the tx is still not indexed.
   *
   * When `requireMeta: false` (buys, where post-buy token delta is verified directly from `getAccountInfo(wAta)`),
   * polls fast `getSignatureStatuses([sig])` every 250 ms instead of waiting on `getTransaction` historical indexing.
   * When `requireMeta: true` (sells), uses `getTransaction` so exact `preBalances`/`postBalances` lamport inflow is verified.
   */
  private async verifyFinality(
    sig: string,
    opts?: { readonly requireMeta?: boolean },
  ): Promise<{
    checks: { rpc: string; ok: boolean }[];
    txMeta?: { preBalances: number[]; postBalances: number[] };
    confirmedRpcUrl?: string;
  }> {
    const requireMeta = opts?.requireMeta ?? true;
    const labelOf = (url: string) => (url.includes("helius") ? "mainnet.helius-rpc.com" : url);
    const pollRpc = async (url: string, attempts: number, delayMs: number, bailOnError: boolean) => {
      const c = url === this.rpcs[0] ? this.conn : new Connection(url, "confirmed");
      for (let i = 0; i < attempts; i++) {
        try {
          if (!requireMeta) {
            const st = (await c.getSignatureStatuses([sig])).value[0];
            if (st?.err != null) {
              return { found: true as const, ok: false, txMeta: undefined };
            }
            if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) {
              return { found: true as const, ok: true, txMeta: undefined };
            }
          } else {
            const tx = await c.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 1 });
            if (tx) {
              const ok = tx.meta?.err == null;
              const txMeta = tx.meta ? { preBalances: tx.meta.preBalances, postBalances: tx.meta.postBalances } : undefined;
              return { found: true as const, ok, txMeta };
            }
          }
        } catch {
          // Transport/timeout error on primary: fail over immediately instead of burning retries
          if (bailOnError) break;
        }
        if (i + 1 < attempts) await new Promise((r) => setTimeout(r, delayMs));
      }
      return { found: false as const, ok: false, txMeta: undefined };
    };

    const hasBackup = Boolean(this.rpcs[1] && this.rpcs[1] !== this.rpcs[0]);
    const primaryAttempts = requireMeta ? 16 : 40;
    const primaryDelayMs = requireMeta ? 500 : 150;
    const primary = await pollRpc(this.rpcs[0], primaryAttempts, primaryDelayMs, hasBackup);
    if (primary.found) {
      return {
        checks: [{ rpc: labelOf(this.rpcs[0]), ok: primary.ok }],
        txMeta: primary.txMeta,
        ...(primary.ok ? { confirmedRpcUrl: this.rpcs[0] } : {}),
      };
    }

    if (hasBackup) {
      const backupUrl = this.rpcs[1]!;
      const backupAttempts = requireMeta ? 14 : 32;
      const backupDelayMs = requireMeta ? 600 : 250;
      const backup = await pollRpc(backupUrl, backupAttempts, backupDelayMs, false);
      return {
        checks: [{ rpc: labelOf(backupUrl), ok: backup.ok }],
        txMeta: backup.txMeta,
        ...(backup.found && backup.ok ? { confirmedRpcUrl: backupUrl } : {}),
      };
    }

    return { checks: [{ rpc: labelOf(this.rpcs[0]), ok: false }], txMeta: undefined };
  }

  private async buildJupSwapFitting(
    params: Record<string, string>,
    compileTx: (built: JupBuildBody, includeOptionalPost: boolean) => VersionedTransaction,
    opts?: { readonly hasOptionalPost?: boolean },
  ): Promise<FittingSolanaRouteResult<JupBuildBody>> {
    return selectFittingSolanaRoute({
      fetchRoute: (tier) =>
        this.jupGet<JupBuildBody>(
          `/swap/v2/build?${new URLSearchParams({ ...params, ...tier.params })}`,
        ),
      compileTx,
      hasOptionalPost: opts?.hasOptionalPost,
    });
  }

  private compileV0Tx(
    built: JupBuildBody,
    pre: TransactionInstruction[] = [],
    post: TransactionInstruction[] = [],
    cuLimit = 350_000,
    cleanupOverride?: TransactionInstruction | null,
  ): VersionedTransaction {
    const cuRaw = built.computeBudgetInstructions?.[0]?.data;
    const jupCuPrice = cuRaw ? Number(Buffer.from(cuRaw, "base64").readBigUInt64LE(1)) : 15_000;
    const cuPrice = Math.min(Math.max(jupCuPrice, 5_000), 200_000);
    const cleanup = cleanupOverride !== undefined ? cleanupOverride : (built.cleanupInstruction ? ixFromApi(built.cleanupInstruction) : null);
    const ixs = [
      ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: cuPrice }),
      ...pre,
      ...built.setupInstructions.map(ixFromApi),
      ixFromApi(built.swapInstruction),
      ...(cleanup ? [cleanup] : []),
      ...(built.otherInstructions ?? []).map(ixFromApi),
      ...post,
    ];
    const alts = Object.entries(built.addressesByLookupTableAddress ?? {}).map(
      ([k, addrs]) =>
        new AddressLookupTableAccount({
          key: new PublicKey(k),
          state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: addrs.map((a) => new PublicKey(a)) },
        }),
    );
    const recentBlockhash = bs58.encode(Uint8Array.from(built.blockhashWithMetadata.blockhash));
    const msg = new TransactionMessage({
      payerKey: this.floatKp.publicKey,
      recentBlockhash,
      instructions: ixs,
    }).compileToV0Message(alts);
    return new VersionedTransaction(msg);
  }

  private async sendAndConfirmWithMeta(
    tx: VersionedTransaction,
    onBroadcast?: (txHash: string) => void,
  ): Promise<{
    sig: string;
    checks: { rpc: string; ok: boolean }[];
    txMeta: { preBalances: number[]; postBalances: number[] };
  }> {
    const raw = tx.serialize();
    const b64 = Buffer.from(raw).toString("base64");
    const sig = bs58.encode(tx.signatures[0]!);
    const hasBackup = Boolean(this.rpcs[1] && this.rpcs[1] !== this.rpcs[0]);
    const backupConn = hasBackup ? new Connection(this.rpcs[1]!, "confirmed") : null;
    let activeUrl = this.rpcs[0];
    let activeConn = this.conn;
    const sendOnce = () =>
      Promise.allSettled([
        activeConn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }),
        fetch("https://mainnet.block-engine.jito.wtf/api/v1/transactions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params: [b64, { encoding: "base64" }] }),
        }),
      ]);
    await sendOnce();
    onBroadcast?.(sig);
    const timer = setInterval(sendOnce, 2_000);
    const t0 = performance.now();
    try {
      while (performance.now() - t0 < 45_000) {
        try {
          // Race getTransaction directly alongside getSignatureStatuses so we get txMeta on the very first confirmed tick
          const [txRes, statusRes] = await Promise.all([
            activeConn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 1 }).catch(() => null),
            activeConn.getSignatureStatuses([sig]).catch(() => null),
          ]);
          const st = statusRes?.value?.[0];
          if (st?.err != null) {
            throw new BroadcastError(`Solana sell ${sig} failed on-chain: ${JSON.stringify(st.err)}`, sig);
          }
          if (txRes) {
            if (txRes.meta?.err != null || !txRes.meta) {
              throw new BroadcastError(`Solana sell ${sig} failed on-chain txMeta finality verification`, sig);
            }
            return {
              sig,
              checks: [{ rpc: this.rpcLabel(activeUrl), ok: true }],
              txMeta: { preBalances: txRes.meta.preBalances, postBalances: txRes.meta.postBalances },
            };
          }
        } catch (err) {
          if (err instanceof BroadcastError) throw err;
          if (backupConn && activeUrl === this.rpcs[0]) {
            activeUrl = this.rpcs[1]!;
            activeConn = backupConn;
            continue;
          }
          throw err;
        }
        if (backupConn && activeUrl === this.rpcs[0] && performance.now() - t0 >= 8_000) {
          activeUrl = this.rpcs[1]!;
          activeConn = backupConn;
          continue;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      throw new BroadcastError(`Solana sell ${sig} confirm timeout`, sig);
    } finally {
      clearInterval(timer);
    }
  }

  /**
   * Read-only pre-staging executed IN PARALLEL with strict `intents.far` finality (zero SOL spent before finality).
   * Builds and simulates the Jupiter v2 swap + reads pre-buy ATA balance so `executeBuy` broadcasts immediately.
   */
  async prepareBuyStorage(quote: BuyQuoteResult, recipientW: string): Promise<PreparedBuyStorage> {
    const ctx = quote.rawContext as { amountLamports: string; slippageBps: number };
    const mint = new PublicKey(quote.tokenOut);
    const tp = await this.getMintProgram(quote.tokenOut, mint);
    const wPub = new PublicKey(recipientW);
    const wAta = getAssociatedTokenAddressSync(mint, wPub, true, tp);
    const { buyTx, preBal } = await this.buildAndSimulateBuyTx(quote, ctx, mint, tp, wPub, wAta);
    return {
      txHashes: [],
      recipientRegistered: true,
      floatRegistered: true,
      prestaged: { buyTx, preBal, wAta, createdAtMs: Date.now() },
    };
  }

  private async buildAndSimulateBuyTx(
    quote: BuyQuoteResult,
    ctx: { amountLamports: string; slippageBps: number },
    mint: PublicKey,
    tp: PublicKey,
    wPub: PublicKey,
    wAta: PublicKey,
  ): Promise<{ buyTx: VersionedTransaction; preBal: bigint }> {
    const preAtaPromise = this.conn
      .getAccountInfo(wAta, "confirmed")
      .then((value) => ({ ok: true as const, value }))
      .catch((error: unknown) => ({ ok: false as const, error }));
    const baseBuyParams: Record<string, string> = {
      inputMint: SOL_MINT,
      outputMint: quote.tokenOut,
      amount: ctx.amountLamports,
      slippageBps: String(ctx.slippageBps || 350),
      taker: this.floatKp.publicKey.toBase58(),
      payer: this.floatKp.publicKey.toBase58(),
      destinationTokenAccount: wAta.toBase58(),
      computeUnitPricePercentile: "veryHigh",
    };
    const compileBuy = (built: JupBuildBody) =>
      this.compileV0Tx(built, [
        createAssociatedTokenAccountIdempotentInstruction(this.floatKp.publicKey, wAta, wPub, mint, tp),
      ]);

    const minQuotedOut = BigInt(quote.minAmountOut);
    const attemptExcluded = new Set<string>();
    let buyTx: VersionedTransaction | null = null;
    for (let attempt = 1; attempt <= MAX_SIM_RETRY_ATTEMPTS; attempt++) {
      const excludeWithTtl = this.formatExcludeDexes(quote.tokenOut, attemptExcluded, true);
      let usedExclude = excludeWithTtl;
      let fitted: FittingSolanaRouteResult<JupBuildBody>;
      try {
        fitted = await this.buildJupSwapFitting(
          excludeWithTtl ? { ...baseBuyParams, excludeDexes: excludeWithTtl } : baseBuyParams,
          compileBuy,
        );
      } catch (e) {
        const attemptOnly = this.formatExcludeDexes(quote.tokenOut, attemptExcluded, false);
        if (excludeWithTtl && excludeWithTtl !== attemptOnly && isJupRouteUnavailableError(e)) {
          usedExclude = attemptOnly;
          fitted = await this.buildJupSwapFitting(
            attemptOnly ? { ...baseBuyParams, excludeDexes: attemptOnly } : baseBuyParams,
            compileBuy,
          );
        } else {
          throw e;
        }
      }

      if (BigInt(fitted.built.otherAmountThreshold ?? fitted.built.outAmount) < minQuotedOut) {
        throw new Error(
          `Solana buy route minAmountOut shortfall before broadcast: rebuilt minOut ${fitted.built.otherAmountThreshold ?? fitted.built.outAmount} < quoted minAmountOut ${quote.minAmountOut}`,
        );
      }

      const buySim = await this.conn.simulateTransaction(fitted.tx, { sigVerify: false, replaceRecentBlockhash: true });
      if (!buySim.value.err) {
        buyTx = fitted.tx;
        break;
      }

      const excludedForCheck = new Set(usedExclude ? usedExclude.split(",") : []);
      const { labels, pinpoint, sharedBaseHop } = extractFailedDexLabels(fitted.built.routePlan, buySim.value.logs, excludedForCheck);
      if (pinpoint && labels.length > 0) {
        this.markDegradedDexes(quote.tokenOut, labels, sharedBaseHop);
      }
      if (attempt < MAX_SIM_RETRY_ATTEMPTS && labels.length > 0) {
        for (const lbl of labels) attemptExcluded.add(lbl);
        logSolanaWarn({
          msg: "solana_buy_sim_retry_exclude_dex",
          attempt,
          tokenOut: quote.tokenOut,
          excludedNow: labels,
          allExcluded: [...attemptExcluded],
          pinpoint,
          sharedBaseHop,
          simErr: buySim.value.err,
        });
        continue;
      }
      throw new Error(`Solana buy pre-broadcast simulation rejected: ${JSON.stringify(buySim.value.err)}`);
    }
    if (!buyTx) {
      throw new Error("Solana buy pre-broadcast simulation rejected: exhausted route retries");
    }
    const preAtaRes = await preAtaPromise;
    if (!preAtaRes.ok) throw preAtaRes.error;
    const preAtaInfo = preAtaRes.value;
    const preBal = preAtaInfo && preAtaInfo.data.length >= 72 ? preAtaInfo.data.readBigUInt64LE(64) : 0n;
    return { buyTx, preBal };
  }

  async executeBuy(
    quote: BuyQuoteResult,
    recipientW: string,
    preparedStorage?: PreparedBuyStorage,
    onBroadcast?: (txHash: string) => void,
  ): Promise<ExecutedBuyResult> {
    const t0 = performance.now();
    const ctx = quote.rawContext as { amountLamports: string; slippageBps: number };
    const pre = preparedStorage?.prestaged as
      | { readonly buyTx: VersionedTransaction; readonly preBal: bigint; readonly wAta: PublicKey; readonly createdAtMs: number }
      | undefined;

    let buyTx: VersionedTransaction;
    let preBal: bigint;
    let wAta: PublicKey;

    if (pre && Date.now() - pre.createdAtMs < 15_000) {
      buyTx = pre.buyTx;
      preBal = pre.preBal;
      wAta = pre.wAta;
    } else {
      const mint = new PublicKey(quote.tokenOut);
      const tp = await this.getMintProgram(quote.tokenOut, mint);
      const wPub = new PublicKey(recipientW);
      wAta = getAssociatedTokenAddressSync(mint, wPub, true, tp);
      const built = await this.buildAndSimulateBuyTx(quote, ctx, mint, tp, wPub, wAta);
      buyTx = built.buyTx;
      preBal = built.preBal;
    }
    buyTx.sign([this.floatKp]);
    const rawSig = bs58.encode(buyTx.signatures[0]!);
    let sig: string;
    let confirmedRpcUrl: string;
    let checks: { rpc: string; ok: boolean }[];
    let tokAmt = 0n;
    try {
      const confirmed = await this.sendAndConfirm(buyTx, onBroadcast);
      sig = confirmed.sig;
      confirmedRpcUrl = confirmed.confirmedRpcUrl;
      checks = confirmed.checks;

      // Prefer the RPC that confirmed the buy; fall back to the other RPC on lag or transient throw
      const hasBackup = Boolean(this.rpcs[1] && this.rpcs[1] !== this.rpcs[0]);
      const backupConn = hasBackup ? new Connection(this.rpcs[1]!, "confirmed") : null;
      const ataConns: Connection[] =
        confirmedRpcUrl !== this.rpcs[0]
          ? [backupConn ?? new Connection(confirmedRpcUrl, "confirmed"), this.conn]
          : backupConn
            ? [this.conn, backupConn]
            : [this.conn];

      for (let i = 0; i < 10; i++) {
        for (const c of ataConns) {
          try {
            const info = await c.getAccountInfo(wAta, "confirmed");
            if (info && info.data.length >= 72) {
              const bal = info.data.readBigUInt64LE(64);
              if (bal > preBal) {
                tokAmt = bal;
                break;
              }
            }
          } catch {
            // Transient RPC failure: try alternate RPC or retry next tick
          }
        }
        if (tokAmt > preBal) break;
        if (i + 1 < 10) await new Promise((r) => setTimeout(r, 150));
      }
    } catch (e) {
      throw new BroadcastError((e as Error).message, rawSig);
    }
    const deliveredDelta = tokAmt > preBal ? tokAmt - preBal : 0n;
    if (deliveredDelta === 0n) throw new BroadcastError("Solana W ATA token balance unchanged after confirmed buy", sig);
    if (deliveredDelta < BigInt(quote.minAmountOut)) {
      throw new BroadcastError(`Solana delivered delta ${deliveredDelta} < quoted minAmountOut ${quote.minAmountOut}`, sig);
    }

    return {
      txHash: sig,
      deliveredAmount: deliveredDelta.toString(),
      explorerUrl: `${EXPLORER_TX_URL.solana}${sig}`,
      chainMs: Math.round(performance.now() - t0),
      rpcChecks: checks,
    };
  }

  async prepareSell(req: {
    readonly quoteId: string;
    readonly tokenAddress: string;
    readonly amountIn: string;
    readonly walletAddressW: string;
    readonly slippageBps: number;
  }): Promise<SellPrepareResponse> {
    const solUsd = await this.getSolUsdPrice();
    const mint = new PublicKey(req.tokenAddress);
    const tp = await this.getMintProgram(req.tokenAddress, mint);
    const wPub = new PublicKey(req.walletAddressW);
    const wAta = getAssociatedTokenAddressSync(mint, wPub, true, tp);
    const ataInfo = await this.conn.getAccountInfo(wAta, "confirmed");
    const ataLamports = BigInt(ataInfo?.lamports ?? 0);
    const onChainBal = ataInfo && ataInfo.data.length >= 72 ? ataInfo.data.readBigUInt64LE(64) : 0n;
    const sellAmt = BigInt(req.amountIn);
    if (sellAmt <= 0n) {
      throw new Error("Solana sell amountIn must be positive");
    }
    if (sellAmt > onChainBal) {
      throw new Error(`Insufficient Solana on-chain token balance: requested ${sellAmt} > held ${onChainBal}`);
    }
    const isFullSell = sellAmt >= onChainBal;

    // Build solver-sponsored sell tx verified <= SOLANA_MAX_TX_BYTES (1232B) and pre-sign simulated.
    // Automatically excludes any failing AMM (e.g. stale Raydium CLMM pool) and re-routes cleanly.
    const baseSellParams: Record<string, string> = {
      inputMint: req.tokenAddress,
      outputMint: SOL_MINT,
      amount: req.amountIn,
      slippageBps: String(req.slippageBps),
      taker: req.walletAddressW,
      payer: this.floatKp.publicKey.toBase58(),
      nativeDestinationAccount: this.floatKp.publicKey.toBase58(),
      computeUnitPricePercentile: "veryHigh",
    };
    const compileSell = (built: JupBuildBody, includeOptionalPost: boolean) => {
      const cleanup = built.cleanupInstruction ? ixFromApi(built.cleanupInstruction) : null;
      if (cleanup && cleanup.data[0] === 9 && cleanup.keys[1]?.pubkey.equals(wPub)) {
        cleanup.keys[1] = { ...cleanup.keys[1], pubkey: this.floatKp.publicKey };
      }
      const routeLabels = (built.routePlan ?? []).map((r) => r.swapInfo.label);
      // Only close W's ATA and Pump.fun UVA on a 100% full sell; closing on partial sell fails with NonNativeHasBalance.
      const post: TransactionInstruction[] = [];
      if (isFullSell && includeOptionalPost) {
        post.push(createCloseAccountInstruction(wAta, this.floatKp.publicKey, wPub, [], tp));
        if (routeLabels.includes("Pump.fun")) {
          post.push(closeUva(wPub, PUMP));
          post.push(SystemProgram.transfer({ fromPubkey: wPub, toPubkey: this.floatKp.publicKey, lamports: 1_346_200 }));
        }
      }
      return this.compileV0Tx(built, [], post, 350_000, cleanup);
    };

    const sellAttemptExcluded = new Set<string>();
    let fitted: FittingSolanaRouteResult<JupBuildBody> | null = null;
    for (let attempt = 1; attempt <= MAX_SIM_RETRY_ATTEMPTS; attempt++) {
      const excludeWithTtl = this.formatExcludeDexes(req.tokenAddress, sellAttemptExcluded, true);
      let usedExclude = excludeWithTtl;
      let candidate: FittingSolanaRouteResult<JupBuildBody>;
      try {
        candidate = await this.buildJupSwapFitting(
          excludeWithTtl ? { ...baseSellParams, excludeDexes: excludeWithTtl } : baseSellParams,
          compileSell,
          { hasOptionalPost: isFullSell },
        );
      } catch (e) {
        const attemptOnly = this.formatExcludeDexes(req.tokenAddress, sellAttemptExcluded, false);
        if (excludeWithTtl && excludeWithTtl !== attemptOnly && isJupRouteUnavailableError(e)) {
          usedExclude = attemptOnly;
          candidate = await this.buildJupSwapFitting(
            attemptOnly ? { ...baseSellParams, excludeDexes: attemptOnly } : baseSellParams,
            compileSell,
            { hasOptionalPost: isFullSell },
          );
        } else {
          throw e;
        }
      }

      // Pre-sign simulation safety gate: re-read float balance immediately before each sim so concurrent inflows cannot mask a net-negative sell
      const preFloat = await this.conn.getBalance(this.floatKp.publicKey, "confirmed");
      const sim = await this.conn.simulateTransaction(candidate.tx, {
        sigVerify: false,
        replaceRecentBlockhash: true,
        accounts: { encoding: "base64", addresses: [this.floatKp.publicKey.toBase58(), req.walletAddressW] },
      });
      if (!sim.value.err) {
        const postFloat = sim.value.accounts?.[0]?.lamports ?? 0;
        if (postFloat <= preFloat) throw new Error("Solver sell simulation failed net fee-payer inflow check");
        fitted = candidate;
        break;
      }

      const excludedForCheck = new Set(usedExclude ? usedExclude.split(",") : []);
      const { labels, pinpoint, sharedBaseHop } = extractFailedDexLabels(candidate.built.routePlan, sim.value.logs, excludedForCheck);
      if (pinpoint && labels.length > 0) {
        this.markDegradedDexes(req.tokenAddress, labels, sharedBaseHop);
      }
      if (attempt < MAX_SIM_RETRY_ATTEMPTS && labels.length > 0) {
        for (const lbl of labels) sellAttemptExcluded.add(lbl);
        logSolanaWarn({
          msg: "solana_sell_sim_retry_exclude_dex",
          attempt,
          tokenIn: req.tokenAddress,
          excludedNow: labels,
          allExcluded: [...sellAttemptExcluded],
          pinpoint,
          sharedBaseHop,
          simErr: sim.value.err,
        });
        continue;
      }
      throw new Error(`Solver sell simulation rejected: ${JSON.stringify(sim.value.err)}`);
    }
    if (!fitted) {
      throw new Error("Solver sell simulation rejected: exhausted route retries");
    }

    const { built, tx: unsignedTx } = fitted;
    const labels = (built.routePlan ?? []).map((r) => r.swapInfo.label);
    // Cap reclaimed ATA rent at standard SPL ATA rent exemption (2,039,280 lamports) so padded ATAs
    // cannot convert arbitrary external SOL into untaxed private USDC.
    const MAX_SPL_ATA_RENT_LAMPORTS = 2_039_280n;
    const cappedAtaRent = ataLamports > MAX_SPL_ATA_RENT_LAMPORTS ? MAX_SPL_ATA_RENT_LAMPORTS : ataLamports;
    const rentLamports = isFullSell && !fitted.skippedOptionalPost ? cappedAtaRent : 0n;

    const expectedOutLamports = BigInt(built.outAmount) + rentLamports;
    const minOutLamports = BigInt(built.otherAmountThreshold) + rentLamports;
    const expiresAtMs = Date.now() + 25_000;
    if (this.pendingSells.size > 100) {
      const now = Date.now();
      for (const [k, v] of this.pendingSells) {
        if (now > v.expiresAtMs) this.pendingSells.delete(k);
      }
    }
    this.pendingSells.set(req.quoteId, {
      expectedMessageBytes: Buffer.from(unsignedTx.message.serialize()),
      tokenAddress: req.tokenAddress,
      soldAmount: req.amountIn,
      expectedOutLamports,
      minOutLamports,
      solUsdPrice: solUsd,
      walletW: req.walletAddressW,
      isFullSell,
      rentLamports,
      isPumpAmm: labels.includes("Pump.fun Amm"),
      expiresAtMs,
    });

    return {
      quoteId: req.quoteId,
      chain: "solana",
      expectedOut: expectedOutLamports.toString(),
      minAmountOut: minOutLamports.toString(),
      expectedOutUsd: Number(((Number(expectedOutLamports) / 1e9) * solUsd).toFixed(4)),
      solverChainAddress: this.floatKp.publicKey.toBase58(),
      expiresAtMs,
      signingPayload: {
        kind: "solana-vtx",
        txBase64: Buffer.from(unsignedTx.serialize()).toString("base64"),
      },
    };
  }

  async submitSell(req: SellSubmitRequest, onBroadcast?: (txHash: string) => void): Promise<ExecutedSellResult> {
    if (req.signedPayload.kind !== "solana-vtx") throw new Error("Expected solana-vtx signedPayload");
    const pending = this.pendingSells.get(req.quoteId);
    if (!pending) throw new Error(`Unknown or expired Solana sell quote ${req.quoteId}`);
    this.pendingSells.delete(req.quoteId);
    if (Date.now() > pending.expiresAtMs) throw new Error(`Solana sell quote ${req.quoteId} expired`);
    if (req.walletAddressW !== pending.walletW) {
      throw new Error(`Solana sell wallet mismatch (${req.walletAddressW} != ${pending.walletW})`);
    }

    const t0 = performance.now();
    const tx = VersionedTransaction.deserialize(Buffer.from(req.signedPayload.signedTxBase64, "base64"));
    // Verify message bytes match the Solver-built allowlisted transaction identically before co-signing
    if (!Buffer.from(tx.message.serialize()).equals(pending.expectedMessageBytes)) {
      throw new Error("Refusing co-sign: Solana transaction message bytes altered from solver-built payload");
    }

    tx.sign([this.floatKp]);
    const { sig, checks, txMeta } = await this.sendAndConfirmWithMeta(tx, onBroadcast);

    const deltaLamports = BigInt(txMeta.postBalances[0]! - txMeta.preBalances[0]!);
    const minAccepted = pending.minOutLamports > 250_000n ? pending.minOutLamports - 250_000n : 1n;
    if (deltaLamports <= 0n || deltaLamports < minAccepted) {
      throw new BroadcastError(`Solana sell credit mismatch: delta ${deltaLamports} < min ${pending.minOutLamports}`, sig);
    }
    // Cap credited proceeds so extra SOL padded into a closed ATA cannot be laundered into untaxed private USDC.
    const maxCappedProceeds = (pending.expectedOutLamports * 115n) / 100n + 2_039_280n;
    const creditedLamports = deltaLamports > maxCappedProceeds ? maxCappedProceeds : deltaLamports;
    const proceedsUsd = (Number(creditedLamports) / 1e9) * pending.solUsdPrice;

    return {
      txHash: sig,
      walletAddressW: pending.walletW,
      tokenAddress: pending.tokenAddress,
      soldAmount: pending.soldAmount,
      proceedsNative: creditedLamports.toString(),
      proceedsUsd: Number(proceedsUsd.toFixed(4)),
      ...(pending.isFullSell && pending.rentLamports > 0n ? { rentReclaimedNative: pending.rentLamports.toString() } : {}),
      explorerUrl: `${EXPLORER_TX_URL.solana}${sig}`,
      chainMs: Math.round(performance.now() - t0),
      rpcChecks: checks,
    };
  }
}
