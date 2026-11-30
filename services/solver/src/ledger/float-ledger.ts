import { createHmac } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ChainId } from "@unrlzd/blindfill";
import { atomicWriteJson, readJsonSafe } from "../fs-atomic.js";

export interface FloatState {
  readonly chain: ChainId;
  availableRaw: bigint;
  reservedRaw: bigint;
  minFloorRaw: bigint;
  paused: boolean;
}

interface Reservation {
  readonly quoteId: string;
  readonly chain: ChainId;
  readonly amountRaw: bigint;
  expiresAtMs: number;
  pinned: boolean;
}

interface PersistedLedgerState {
  deliveredPositions: Record<string, string>;
  consumedQuotes: string[];
  consumedTxHashes: string[];
  consumedDeposits: string[];
}

/**
 * Atomic per-chain Solver float reservation ledger, closed-loop sell provenance registry,
 * and single-use `(depositAddress, quoteId, txHash)` replay guards (optionally persisted to disk).
 */
export class FloatLedger {
  private readonly floats = new Map<ChainId, FloatState>();
  private readonly reservations = new Map<string, Reservation>();
  /** Closed-loop provenance: HMAC-SHA256 digest (when `diskSalt` set) or `chain:walletWLower:tokenLower` -> raw delivered by Solver. */
  private readonly deliveredPositions = new Map<string, bigint>();
  /** Single-use replay guards for buy deposit addresses and sell credits. */
  private readonly consumedQuotes = new Set<string>();
  private readonly consumedTxHashes = new Set<string>();
  private readonly consumedDeposits = new Set<string>();
  private readonly persistPath?: string;
  private readonly diskSalt?: string;

  constructor(opts?: { readonly persistDir?: string; readonly diskSalt?: string }) {
    this.diskSalt = opts?.diskSalt && opts.diskSalt.length > 0 ? opts.diskSalt : undefined;
    if (opts?.persistDir) {
      mkdirSync(opts.persistDir, { recursive: true, mode: 0o700 });
      this.persistPath = join(opts.persistDir, "ledger-state.json");
      const saved = readJsonSafe<PersistedLedgerState>(this.persistPath);
      if (saved && typeof saved === "object") {
        let migratedLegacy = false;
        for (const [k, v] of Object.entries(saved.deliveredPositions ?? {})) {
          if (!/^\d+$/.test(v) || BigInt(v) <= 0n) continue;
          const amt = BigInt(v);
          // Backward-compatible boot migration: re-key legacy plaintext `chain:walletW:token` keys under HMAC digest.
          if (this.diskSalt && k.includes(":")) {
            const hashed = this.hashPosKey(k.toLowerCase());
            this.deliveredPositions.set(hashed, (this.deliveredPositions.get(hashed) ?? 0n) + amt);
            migratedLegacy = true;
          } else {
            this.deliveredPositions.set(k, (this.deliveredPositions.get(k) ?? 0n) + amt);
          }
        }
        for (const q of saved.consumedQuotes ?? []) this.consumedQuotes.add(q);
        for (const h of saved.consumedTxHashes ?? []) this.consumedTxHashes.add(h);
        for (const d of saved.consumedDeposits ?? []) this.consumedDeposits.add(d);
        if (migratedLegacy) {
          const backupPath = join(opts.persistDir, "ledger-state.pre-hmac.bak.json");
          if (!existsSync(backupPath)) {
            copyFileSync(this.persistPath, backupPath);
            chmodSync(backupPath, 0o600);
          }
          this.persistState();
        }
      }
    }
  }

  private persistState(): void {
    if (!this.persistPath) return;
    const deliveredPositions: Record<string, string> = {};
    for (const [k, v] of this.deliveredPositions.entries()) deliveredPositions[k] = v.toString();
    atomicWriteJson(this.persistPath, {
      deliveredPositions,
      consumedQuotes: [...this.consumedQuotes].slice(-5_000),
      consumedTxHashes: [...this.consumedTxHashes].slice(-10_000),
      consumedDeposits: [...this.consumedDeposits].slice(-10_000),
    } satisfies PersistedLedgerState);
  }

  setChainFloat(chain: ChainId, availableRaw: bigint, minFloorRaw: bigint): void {
    const existing = this.floats.get(chain);
    const reserved = existing?.reservedRaw ?? 0n;
    const paused = availableRaw < minFloorRaw;
    this.floats.set(chain, { chain, availableRaw, reservedRaw: reserved, minFloorRaw, paused });
  }

  getChainState(chain: ChainId): FloatState | undefined {
    this.pruneExpired();
    return this.floats.get(chain);
  }

  isChainPaused(chain: ChainId): boolean {
    return this.getChainState(chain)?.paused ?? true;
  }

  snapshot(): Readonly<Record<ChainId, { availableRaw: string; reservedRaw: string; paused: boolean }>> {
    this.pruneExpired();
    const out = {} as Record<ChainId, { availableRaw: string; reservedRaw: string; paused: boolean }>;
    for (const chain of ["near", "solana", "base", "robinhood"] as const) {
      const s = this.floats.get(chain);
      out[chain] = s
        ? { availableRaw: s.availableRaw.toString(), reservedRaw: s.reservedRaw.toString(), paused: s.paused }
        : { availableRaw: "0", reservedRaw: "0", paused: true };
    }
    return out;
  }

  pruneExpired(nowMs = Date.now()): void {
    for (const [id, res] of this.reservations.entries()) {
      if (!res.pinned && res.expiresAtMs <= nowMs) {
        const f = this.floats.get(res.chain);
        if (f) {
          f.reservedRaw = f.reservedRaw > res.amountRaw ? f.reservedRaw - res.amountRaw : 0n;
        }
        this.reservations.delete(id);
      }
    }
  }

  /** Atomically reserves `amountRaw` against `available - reserved` for `ttlMs` (15 s default). */
  reserve(quoteId: string, chain: ChainId, amountRaw: bigint, ttlMs = 15_000, nowMs = Date.now()): void {
    this.pruneExpired(nowMs);
    const st = this.floats.get(chain);
    if (!st) throw new Error(`Chain ${chain} float not initialized`);
    if (st.paused) throw new Error(`Chain ${chain} auto-paused below float floor`);
    const free = st.availableRaw - st.reservedRaw;
    if (amountRaw > free || free - amountRaw < st.minFloorRaw) {
      throw new Error(`INSUFFICIENT_SOLVER_FLOAT on ${chain}: requested=${amountRaw}, free=${free}`);
    }
    st.reservedRaw += amountRaw;
    this.reservations.set(quoteId, { quoteId, chain, amountRaw, expiresAtMs: nowMs + ttlMs, pinned: false });
  }

  /** Pins an in-flight quote reservation so RPC confirmation latencies never expire and leak float. */
  pin(quoteId: string): boolean {
    const res = this.reservations.get(quoteId);
    if (!res) return false;
    res.pinned = true;
    res.expiresAtMs = Number.MAX_SAFE_INTEGER;
    return true;
  }

  consume(quoteId: string, fallback?: { readonly chain: ChainId; readonly amountRaw: bigint }): void {
    const res = this.reservations.get(quoteId);
    if (!res) {
      if (fallback) {
        const st = this.floats.get(fallback.chain);
        if (st) {
          st.availableRaw = st.availableRaw > fallback.amountRaw ? st.availableRaw - fallback.amountRaw : 0n;
          if (st.availableRaw < st.minFloorRaw) st.paused = true;
        }
      }
      return;
    }
    const st = this.floats.get(res.chain);
    if (st) {
      st.reservedRaw = st.reservedRaw > res.amountRaw ? st.reservedRaw - res.amountRaw : 0n;
      st.availableRaw = st.availableRaw > res.amountRaw ? st.availableRaw - res.amountRaw : 0n;
      if (st.availableRaw < st.minFloorRaw) st.paused = true;
    }
    this.reservations.delete(quoteId);
  }

  release(quoteId: string): void {
    const res = this.reservations.get(quoteId);
    if (!res) return;
    const st = this.floats.get(res.chain);
    if (st) {
      st.reservedRaw = st.reservedRaw > res.amountRaw ? st.reservedRaw - res.amountRaw : 0n;
    }
    this.reservations.delete(quoteId);
  }

  /** Enforces strict single-use `depositAddress` replay prevention before Solver fills a buy. */
  claimBuyDeposit(depositAddress: string): void {
    const key = depositAddress.trim().toLowerCase();
    if (!key) throw new Error("Deposit address is required");
    if (this.consumedDeposits.has(key)) {
      throw new Error(`Replay rejected: deposit address ${depositAddress} already used`);
    }
    this.consumedDeposits.add(key);
    this.persistState();
  }

  private hashPosKey(rawKey: string): string {
    return this.diskSalt ? createHmac("sha256", this.diskSalt).update(rawKey).digest("hex") : rawKey;
  }

  private posKey(chain: ChainId, walletW: string, token: string): string {
    return this.hashPosKey(`${chain}:${walletW.toLowerCase()}:${token.toLowerCase()}`);
  }

  recordDelivery(chain: ChainId, walletW: string, token: string, amountRaw: bigint): void {
    if (amountRaw <= 0n) return;
    const k = this.posKey(chain, walletW, token);
    this.deliveredPositions.set(k, (this.deliveredPositions.get(k) ?? 0n) + amountRaw);
    this.persistState();
  }

  getDeliveredPosition(chain: ChainId, walletW: string, token: string): bigint {
    return this.deliveredPositions.get(this.posKey(chain, walletW, token)) ?? 0n;
  }

  /**
   * Closed-loop sell provenance guard:
   * Verifies that tokens being sold from `W` were delivered by a BlindFill Solver fill.
   */
  verifyClosedLoopSell(chain: ChainId, walletW: string, token: string, amountRaw: bigint): boolean {
    const held = this.getDeliveredPosition(chain, walletW, token);
    return held >= amountRaw && amountRaw > 0n;
  }

  /** Subtracts sold raw amount from delivered position and returns remaining raw balance. */
  consumeSellPosition(chain: ChainId, walletW: string, token: string, amountRaw: bigint): bigint {
    const k = this.posKey(chain, walletW, token);
    const held = this.deliveredPositions.get(k) ?? 0n;
    const next = held > amountRaw ? held - amountRaw : 0n;
    if (next === 0n) this.deliveredPositions.delete(k);
    else this.deliveredPositions.set(k, next);
    this.persistState();
    return next;
  }

  /** Enforces single-use `(quoteId, txHash)` uniqueness before crediting `intents.far`. */
  claimSellReceipt(chain: ChainId, quoteId: string, txHashes: readonly string[]): void {
    if (!txHashes.length) throw new Error("At least one verified txHash is required");
    if (this.consumedQuotes.has(quoteId)) throw new Error(`Duplicate sell quoteId ${quoteId}`);
    for (const h of txHashes) {
      const k = `${chain}:${h.toLowerCase()}`;
      if (this.consumedTxHashes.has(k)) throw new Error(`Replay rejected: tx ${h} already credited`);
    }
    this.consumedQuotes.add(quoteId);
    for (const h of txHashes) this.consumedTxHashes.add(`${chain}:${h.toLowerCase()}`);
    this.persistState();
  }
}
