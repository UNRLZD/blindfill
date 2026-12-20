import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { deriveFarAccount, expandRootSeed } from "@unrlzd/blindfill";
import { atomicWriteJson, readJsonSafe } from "./fs-atomic.js";

export interface DemoSession {
  readonly sessionToken: string;
  readonly inviteId: string;
  /** Empty string ("") for browser-generated zero-custody keys; legacy 32-byte hex only when clientFarAccountId omitted. */
  readonly disposableRootHex: string;
  readonly farAccountId: string;
  /** First browser-generated farAccountId bound to this invite (if using browser-only demo keys). */
  readonly boundFarAccountId?: string;
  readonly budgetCapUsd: number;
  readonly maxSwapUsd: number;
  readonly spentUsd: number;
  readonly remainingUsd: number;
  readonly swapTimestampsMs: number[];
  readonly fundedInitialUsd: number;
}

export type InviteTelemetryStatus = "NOT_OPENED" | "LOGGED_IN" | "TRADED";

export interface InviteTelemetryRow {
  readonly index: number;
  readonly inviteId: string;
  readonly code: string;
  readonly codeHint: string;
  readonly status: InviteTelemetryStatus;
  readonly fundedUsd: number;
  readonly spentUsd: number;
  readonly budgetCapUsd: number;
  readonly totalSwapCount: number;
  readonly swapsLastHour: number;
  readonly firstLoginAt: string | null;
  readonly lastActiveAt: string | null;
  readonly hasBoundKey: boolean;
  readonly farAccountIdPrefix: string | null;
}

interface PersistedInviteUsage {
  spentUsd: number;
  fundedInitialUsd: number;
  swapTimestampsMs: number[];
  boundFarAccountId?: string;
  firstLoginAtMs?: number;
  lastActiveAtMs?: number;
  totalSwapCount?: number;
}

const FAR_ACCOUNT_ID_RE = /^[0-9a-f]{64}$/i;

function maskInviteCode(code: string): string {
  const trimmed = code.trim();
  if (trimmed.length >= 10) {
    return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
  }
  if (trimmed.length >= 8) {
    return `${trimmed.slice(0, 2)}...${trimmed.slice(-2)}`;
  }
  return "***";
}

/**
 * Demo Guard:
 * - Never exposes a shared or operator root key to any browser.
 * - Each invite code deterministically unlocks its own isolated disposable demo root
 *   capped by `maxBudgetUsd` (`DEMO_MAX_SESSION_USD`, default $10) total faucet outlay,
 *   configurable `maxSwapUsd` (`DEMO_MAX_SWAP_USD`, default $2) per swap,
 *   configurable `maxSwapsPerHour` (`DEMO_MAX_SWAPS_PER_HOUR`, default 30/hr),
 *   external withdraw lock, and an operator pause switch.
 * - Users may freely recycle their own funded USDC across buy/sell cycles without tripping
 *   a cumulative gross-volume lockout.
 * - Note: `disposableRootHex` stays browser-held ONLY for that invite's isolated disposable root
 *   so Zero-Custody Inspector and in-browser key derivation work cleanly without risking shared float.
 */
export class DemoGuard {
  private readonly masterSecret: string;
  private readonly inviteHashes = new Map<string, string>();
  private readonly configuredInvites: Array<{
    readonly index: number;
    readonly inviteId: string;
    readonly code: string;
    readonly codeHint: string;
  }> = [];
  private readonly sessionsByToken = new Map<string, DemoSession>();
  private readonly sessionsByInvite = new Map<string, DemoSession>();
  private readonly sessionsByInviteAndAccount = new Map<string, DemoSession>();
  private readonly persistedUsage = new Map<string, PersistedInviteUsage>();
  private readonly inFlightFunding = new Set<string>();
  private readonly statePath?: string;
  private paused = false;

  readonly maxBudgetUsd: number;
  readonly maxSwapUsd: number;
  readonly maxSwapsPerHour: number;

  constructor(opts: {
    readonly masterSecret: string;
    readonly inviteCodes: readonly string[];
    readonly maxBudgetUsd?: number;
    readonly maxSwapUsd?: number;
    readonly maxSwapsPerHour?: number;
    readonly stateDir?: string;
  }) {
    this.masterSecret = opts.masterSecret;
    this.maxBudgetUsd = opts.maxBudgetUsd ?? 10;
    this.maxSwapUsd = opts.maxSwapUsd ?? 2;
    this.maxSwapsPerHour = opts.maxSwapsPerHour ?? 30;
    for (let i = 0; i < opts.inviteCodes.length; i++) {
      const code = opts.inviteCodes[i]!;
      const id = `invite-${i + 1}-${createHmac("sha256", this.masterSecret).update(code).digest("hex").slice(0, 8)}`;
      this.inviteHashes.set(code, id);
      this.configuredInvites.push({
        index: i + 1,
        inviteId: id,
        code,
        codeHint: maskInviteCode(code),
      });
    }
    if (opts.stateDir) {
      mkdirSync(opts.stateDir, { recursive: true, mode: 0o700 });
      this.statePath = join(opts.stateDir, "demo-usage.json");
      const saved = readJsonSafe<Record<string, PersistedInviteUsage>>(this.statePath);
      if (saved && typeof saved === "object") {
        for (const [k, v] of Object.entries(saved)) {
          if (!v || typeof v !== "object") continue;
          const bound =
            typeof v.boundFarAccountId === "string" && FAR_ACCOUNT_ID_RE.test(v.boundFarAccountId.trim())
              ? v.boundFarAccountId.trim().toLowerCase()
              : undefined;
          const swapTimestampsMs = Array.isArray(v.swapTimestampsMs)
            ? v.swapTimestampsMs.filter((n) => typeof n === "number" && Number.isFinite(n))
            : [];
          const totalSwapCount =
            typeof v.totalSwapCount === "number" && Number.isFinite(v.totalSwapCount) && v.totalSwapCount >= 0
              ? Math.max(Math.floor(v.totalSwapCount), swapTimestampsMs.length)
              : swapTimestampsMs.length;
          const firstLoginAtMs =
            typeof v.firstLoginAtMs === "number" && Number.isFinite(v.firstLoginAtMs) ? v.firstLoginAtMs : undefined;
          const lastActiveAtMs =
            typeof v.lastActiveAtMs === "number" && Number.isFinite(v.lastActiveAtMs) ? v.lastActiveAtMs : undefined;
          this.persistedUsage.set(k, {
            spentUsd: typeof v.spentUsd === "number" && Number.isFinite(v.spentUsd) ? v.spentUsd : 0,
            fundedInitialUsd: typeof v.fundedInitialUsd === "number" && Number.isFinite(v.fundedInitialUsd) ? v.fundedInitialUsd : 0,
            swapTimestampsMs,
            totalSwapCount,
            ...(bound ? { boundFarAccountId: bound } : {}),
            ...(firstLoginAtMs !== undefined ? { firstLoginAtMs } : {}),
            ...(lastActiveAtMs !== undefined ? { lastActiveAtMs } : {}),
          });
        }
      }
    }
  }

  private persistUsage(): void {
    if (!this.statePath) return;
    atomicWriteJson(this.statePath, Object.fromEntries(this.persistedUsage.entries()));
  }

  isPaused(): boolean {
    return this.paused;
  }

  setPaused(next: boolean): void {
    this.paused = next;
  }

  authenticateInvite(code: string, clientFarAccountId?: string, nowMs = Date.now()): DemoSession {
    if (this.paused) throw new Error("Demo mode is temporarily paused by operator");
    let matchedId: string | null = null;
    const givenBuf = Buffer.from(code.trim(), "utf8");
    for (const [expected, id] of this.inviteHashes.entries()) {
      const expBuf = Buffer.from(expected, "utf8");
      if (givenBuf.length === expBuf.length && timingSafeEqual(givenBuf, expBuf)) {
        matchedId = id;
        break;
      }
    }
    if (!matchedId) throw new Error("Invalid invite password");

    const trimmedClientId = typeof clientFarAccountId === "string" ? clientFarAccountId.trim() : "";
    const existingUsage = this.persistedUsage.get(matchedId);
    // Preserve pre-existing funded legacy invites (`fundedInitialUsd > 0 && !boundFarAccountId`) even when
    // browsers start sending `clientFarAccountId`, so already-funded accounts (e.g. vcCode/qaCode) are never orphaned.
    const preserveLegacyFunded = Boolean(existingUsage && existingUsage.fundedInitialUsd > 0 && !existingUsage.boundFarAccountId);

    if (trimmedClientId.length > 0) {
      if (!FAR_ACCOUNT_ID_RE.test(trimmedClientId)) {
        throw new Error("Invalid clientFarAccountId (expected 64-character hex public account ID)");
      }
    }

    if (trimmedClientId.length > 0 && !preserveLegacyFunded) {
      const normalizedClientId = trimmedClientId.toLowerCase();
      const baseSwapTimestamps = existingUsage?.swapTimestampsMs ?? [];
      const usage: PersistedInviteUsage = {
        spentUsd: existingUsage?.spentUsd ?? 0,
        fundedInitialUsd: existingUsage?.fundedInitialUsd ?? 0,
        swapTimestampsMs: baseSwapTimestamps,
        totalSwapCount: existingUsage?.totalSwapCount ?? baseSwapTimestamps.length,
        boundFarAccountId: existingUsage?.boundFarAccountId ?? normalizedClientId,
        firstLoginAtMs: existingUsage?.firstLoginAtMs ?? nowMs,
        lastActiveAtMs: nowMs,
      };
      this.persistedUsage.set(matchedId, usage);
      this.persistUsage();

      const boundFarAccountId = usage.boundFarAccountId!;
      const isPrimaryBound = boundFarAccountId === normalizedClientId;
      const acctKey = `${matchedId}:${normalizedClientId}`;
      const existingAcct = this.sessionsByInviteAndAccount.get(acctKey);
      if (existingAcct) {
        const refreshed: DemoSession = {
          ...existingAcct,
          boundFarAccountId,
          spentUsd: usage.spentUsd,
          fundedInitialUsd: usage.fundedInitialUsd,
          remainingUsd: isPrimaryBound ? Math.max(0, this.maxBudgetUsd - usage.fundedInitialUsd) : 0,
          swapTimestampsMs: [...usage.swapTimestampsMs],
        };
        this.sessionsByToken.set(refreshed.sessionToken, refreshed);
        this.sessionsByInviteAndAccount.set(acctKey, refreshed);
        if (isPrimaryBound) this.sessionsByInvite.set(matchedId, refreshed);
        return refreshed;
      }

      const sessionToken = createHmac("sha256", this.masterSecret)
        .update(`session:${matchedId}:${normalizedClientId}:${nowMs}`)
        .digest("hex");
      const session: DemoSession = {
        sessionToken,
        inviteId: matchedId,
        disposableRootHex: "",
        farAccountId: normalizedClientId,
        boundFarAccountId,
        budgetCapUsd: this.maxBudgetUsd,
        maxSwapUsd: this.maxSwapUsd,
        spentUsd: usage.spentUsd,
        remainingUsd: isPrimaryBound ? Math.max(0, this.maxBudgetUsd - usage.fundedInitialUsd) : 0,
        swapTimestampsMs: [...usage.swapTimestampsMs],
        fundedInitialUsd: usage.fundedInitialUsd,
      };
      this.sessionsByToken.set(sessionToken, session);
      this.sessionsByInviteAndAccount.set(acctKey, session);
      if (isPrimaryBound) this.sessionsByInvite.set(matchedId, session);
      return session;
    }

    const baseSwapTimestamps = existingUsage?.swapTimestampsMs ?? [];
    const usage: PersistedInviteUsage = {
      spentUsd: existingUsage?.spentUsd ?? 0,
      fundedInitialUsd: existingUsage?.fundedInitialUsd ?? 0,
      swapTimestampsMs: baseSwapTimestamps,
      totalSwapCount: existingUsage?.totalSwapCount ?? baseSwapTimestamps.length,
      ...(existingUsage?.boundFarAccountId ? { boundFarAccountId: existingUsage.boundFarAccountId } : {}),
      firstLoginAtMs: existingUsage?.firstLoginAtMs ?? nowMs,
      lastActiveAtMs: nowMs,
    };
    this.persistedUsage.set(matchedId, usage);
    this.persistUsage();

    const existing = this.sessionsByInvite.get(matchedId);
    if (existing && existing.disposableRootHex !== "") return existing;

    // Legacy CLI / test fallback when clientFarAccountId is omitted: derive isolated disposable demo root per invite.
    const rawRoot = createHmac("sha256", this.masterSecret).update(`disposable-root:${matchedId}`).digest();
    const disposableRoot = expandRootSeed(new Uint8Array(rawRoot), "demo-invite-root");
    const far = deriveFarAccount(disposableRoot);
    const sessionToken = createHmac("sha256", this.masterSecret).update(`session:${matchedId}:${nowMs}`).digest("hex");
    const isBoundElsewhere = Boolean(usage.boundFarAccountId && usage.boundFarAccountId !== far.account.accountId.toLowerCase());

    const session: DemoSession = {
      sessionToken,
      inviteId: matchedId,
      disposableRootHex: Buffer.from(disposableRoot).toString("hex"),
      farAccountId: far.account.accountId,
      ...(usage.boundFarAccountId ? { boundFarAccountId: usage.boundFarAccountId } : {}),
      budgetCapUsd: this.maxBudgetUsd,
      maxSwapUsd: this.maxSwapUsd,
      spentUsd: usage.spentUsd,
      remainingUsd: isBoundElsewhere ? 0 : Math.max(0, this.maxBudgetUsd - usage.fundedInitialUsd),
      swapTimestampsMs: [...usage.swapTimestampsMs],
      fundedInitialUsd: usage.fundedInitialUsd,
    };
    this.sessionsByToken.set(sessionToken, session);
    if (!isBoundElsewhere) this.sessionsByInvite.set(matchedId, session);
    return session;
  }

  getSession(token: string | undefined): DemoSession | null {
    if (!token) return null;
    return this.sessionsByToken.get(token) ?? null;
  }

  /** Atomically claims initial invite funding lock BEFORE awaiting network I/O (prevents parallel login drain & cross-browser double-funding). */
  tryBeginFunding(inviteId: string, farAccountId?: string): boolean {
    if (this.inFlightFunding.has(inviteId)) return false;
    const cur = this.sessionsByInvite.get(inviteId);
    const usage = this.persistedUsage.get(inviteId);
    if (!cur && !usage) return false;

    const fundedSoFar = Math.max(usage?.fundedInitialUsd ?? 0, cur?.fundedInitialUsd ?? 0);
    if (fundedSoFar > 0 || fundedSoFar >= this.maxBudgetUsd) return false;

    const targetAcct = farAccountId?.trim().toLowerCase();
    if (usage?.boundFarAccountId && targetAcct && usage.boundFarAccountId !== targetAcct) {
      return false;
    }
    if (cur && targetAcct && cur.farAccountId.toLowerCase() !== targetAcct) {
      return false;
    }

    this.inFlightFunding.add(inviteId);
    return true;
  }

  finishFunding(inviteId: string, usdAmount: number, succeeded: boolean, nowMs = Date.now()): void {
    this.inFlightFunding.delete(inviteId);
    if (!succeeded) return;
    const prevUsage = this.persistedUsage.get(inviteId);
    const primary = this.sessionsByInvite.get(inviteId);
    if (!primary && !prevUsage) return;

    const fundedInitialUsd = Math.max(prevUsage?.fundedInitialUsd ?? 0, primary?.fundedInitialUsd ?? 0) + usdAmount;
    const swapTimestampsMs = prevUsage?.swapTimestampsMs ?? primary?.swapTimestampsMs ?? [];
    const nextUsage: PersistedInviteUsage = {
      spentUsd: prevUsage?.spentUsd ?? primary?.spentUsd ?? 0,
      fundedInitialUsd,
      swapTimestampsMs,
      totalSwapCount: prevUsage?.totalSwapCount ?? swapTimestampsMs.length,
      ...(prevUsage?.boundFarAccountId ? { boundFarAccountId: prevUsage.boundFarAccountId } : {}),
      ...(prevUsage?.firstLoginAtMs !== undefined ? { firstLoginAtMs: prevUsage.firstLoginAtMs } : {}),
      lastActiveAtMs: nowMs,
    };
    this.persistedUsage.set(inviteId, nextUsage);
    this.persistUsage();

    for (const [tok, sess] of this.sessionsByToken.entries()) {
      if (sess.inviteId !== inviteId) continue;
      const isPrimary = !nextUsage.boundFarAccountId || sess.farAccountId.toLowerCase() === nextUsage.boundFarAccountId;
      const updated: DemoSession = {
        ...sess,
        fundedInitialUsd,
        remainingUsd: isPrimary ? Math.max(0, sess.budgetCapUsd - fundedInitialUsd) : 0,
      };
      this.sessionsByToken.set(tok, updated);
      if (updated.disposableRootHex === "") {
        this.sessionsByInviteAndAccount.set(`${inviteId}:${updated.farAccountId.toLowerCase()}`, updated);
      }
      if (primary && primary.sessionToken === tok) {
        this.sessionsByInvite.set(inviteId, updated);
      }
    }
  }

  markFunded(token: string, usdAmount: number): DemoSession {
    const s = this.sessionsByToken.get(token);
    if (!s) throw new Error("Invalid demo session");
    this.finishFunding(s.inviteId, usdAmount, true);
    return this.sessionsByToken.get(token)!;
  }

  /**
   * Enforces pause switch, configurable per-swap cap (`maxSwapUsd`), and sliding hourly rate limit (`maxSwapsPerHour`).
   * Faucet outlay is strictly bounded by `maxBudgetUsd` on initial funding, so users can freely
   * recycle their own funded USDC across buy/sell loops without hitting a gross-volume lockout.
   */
  assertSwapAllowed(token: string, usdAmount: number, nowMs = Date.now()): DemoSession {
    if (this.paused) throw new Error("Demo mode is paused by founder kill switch");
    const s = this.sessionsByToken.get(token);
    if (!s) throw new Error("Unauthorized demo session");
    if (!Number.isFinite(usdAmount) || usdAmount <= 0) throw new Error("Swap amount must be positive");
    if (usdAmount > s.maxSwapUsd + 0.05) {
      throw new Error(`Demo per-swap cap exceeded: $${usdAmount.toFixed(2)} > $${s.maxSwapUsd.toFixed(2)} max`);
    }
    const prevUsage = this.persistedUsage.get(s.inviteId);
    const sharedTimestamps = prevUsage?.swapTimestampsMs ?? s.swapTimestampsMs;
    const recentSwaps = sharedTimestamps.filter((t) => nowMs - t < 3_600_000);
    if (recentSwaps.length >= this.maxSwapsPerHour) {
      throw new Error(`Demo rate limit reached (${this.maxSwapsPerHour} swaps/hr)`);
    }
    const nextSpent = (prevUsage?.spentUsd ?? s.spentUsd) + usdAmount;
    const nextFunded = Math.max(prevUsage?.fundedInitialUsd ?? 0, s.fundedInitialUsd);
    const nextTimestamps = [...recentSwaps, nowMs];
    const prevTotalSwapCount = prevUsage?.totalSwapCount ?? sharedTimestamps.length;
    const nextUsage: PersistedInviteUsage = {
      spentUsd: nextSpent,
      fundedInitialUsd: nextFunded,
      swapTimestampsMs: nextTimestamps,
      totalSwapCount: prevTotalSwapCount + 1,
      ...(prevUsage?.boundFarAccountId ? { boundFarAccountId: prevUsage.boundFarAccountId } : {}),
      ...(prevUsage?.firstLoginAtMs !== undefined ? { firstLoginAtMs: prevUsage.firstLoginAtMs } : {}),
      lastActiveAtMs: nowMs,
    };
    this.persistedUsage.set(s.inviteId, nextUsage);
    this.persistUsage();

    const isPrimary = !nextUsage.boundFarAccountId || s.farAccountId.toLowerCase() === nextUsage.boundFarAccountId;
    const updated: DemoSession = {
      ...s,
      spentUsd: nextSpent,
      fundedInitialUsd: nextFunded,
      remainingUsd: isPrimary ? Math.max(0, s.budgetCapUsd - nextFunded) : 0,
      swapTimestampsMs: nextTimestamps,
    };
    this.sessionsByToken.set(token, updated);
    if (updated.disposableRootHex === "") {
      this.sessionsByInviteAndAccount.set(`${s.inviteId}:${updated.farAccountId.toLowerCase()}`, updated);
    }
    if (this.sessionsByInvite.get(s.inviteId)?.sessionToken === token) {
      this.sessionsByInvite.set(s.inviteId, updated);
    }
    return updated;
  }

  getInviteTelemetry(nowMs = Date.now()): readonly InviteTelemetryRow[] {
    return this.configuredInvites.map(({ index, inviteId, code, codeHint }) => {
      const usage = this.persistedUsage.get(inviteId);
      const fundedUsd = usage?.fundedInitialUsd ?? 0;
      const spentUsd = usage?.spentUsd ?? 0;
      const swapTimestampsMs = usage?.swapTimestampsMs ?? [];
      const totalSwapCount = usage?.totalSwapCount ?? swapTimestampsMs.length;
      const swapsLastHour = swapTimestampsMs.filter((t) => nowMs - t < 3_600_000).length;
      const boundFarAccountId = usage?.boundFarAccountId;
      const status: InviteTelemetryStatus =
        totalSwapCount > 0 || spentUsd > 0 || swapTimestampsMs.length > 0
          ? "TRADED"
          : usage?.firstLoginAtMs != null || fundedUsd > 0 || Boolean(boundFarAccountId)
            ? "LOGGED_IN"
            : "NOT_OPENED";

      return {
        index,
        inviteId,
        code,
        codeHint,
        status,
        fundedUsd,
        spentUsd,
        budgetCapUsd: this.maxBudgetUsd,
        totalSwapCount,
        swapsLastHour,
        firstLoginAt: usage?.firstLoginAtMs != null ? new Date(usage.firstLoginAtMs).toISOString() : null,
        lastActiveAt: usage?.lastActiveAtMs != null ? new Date(usage.lastActiveAtMs).toISOString() : null,
        hasBoundKey: Boolean(boundFarAccountId),
        farAccountIdPrefix: boundFarAccountId ? boundFarAccountId.slice(0, 12) : null,
      };
    });
  }

  /** External withdrawals are strictly locked in Demo Mode (fails closed whenever demoModeOnly or demo token present). */
  assertWithdrawAllowed(token: string | undefined, demoModeOnly = true): void {
    if (demoModeOnly || (token && this.sessionsByToken.has(token))) {
      throw new Error("External withdrawals are locked in Demo Mode (Sovereign Exit demo uses public RPC verification)");
    }
  }
}
