import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { b58Decode } from "@unrlzd/blindfill";
import { atomicWriteJson, readJsonSafe } from "./fs-atomic.js";

const FAR_ACCOUNT_ID_RE = /^[0-9a-f]{64}$/i;
const HEX_128_RE = /^[0-9a-f]{128}$/i;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_PENDING_CHALLENGES = 500;
const MAX_ACTIVE_SESSIONS_PRUNE_THRESHOLD = 1_000;
const ONE_HOUR_MS = 3_600_000;
const ONE_DAY_MS = 86_400_000;

export interface BetaAuthOptions {
  readonly masterSecret: string;
  readonly inviteSpecs: readonly string[];
  readonly maxSwapUsd?: number;
  readonly maxSwapsPerHour?: number;
  readonly maxAccountsPerMultiCode?: number;
  readonly persistDebounceMs?: number;
  readonly sessionTtlMs?: number;
  readonly challengeTtlMs?: number;
  readonly journalDir?: string;
  readonly now?: () => number;
}

export interface BetaChallenge {
  readonly challengeId: string;
  readonly inviteId: string;
  readonly farAccountId: string;
  readonly challenge: string;
  readonly expiresAtMs: number;
}

export interface BetaSession {
  readonly sessionToken: string;
  readonly tier: "beta_invite";
  readonly inviteId: string;
  readonly farAccountId: string;
  readonly maxSwapUsd: number;
  readonly isFoundingBeta: boolean;
  readonly isDiscounted?: boolean;
  readonly kolId?: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

export interface BetaRailQuoteRequest {
  readonly swapType?: unknown;
  readonly depositType?: unknown;
  readonly recipientType?: unknown;
  readonly recipient?: unknown;
  readonly refundTo?: unknown;
  readonly refundType?: unknown;
}

export interface UserReferralOldCode {
  readonly code: string;
  readonly untilMs: number;
}

export interface UserInviteProfile {
  readonly autoCode: string;
  readonly link: string | null;
  readonly linkAtMs: number | null;
  readonly oldLinks: readonly UserReferralOldCode[];
  readonly friendsCount: number;
  readonly canRenameAtMs: number | null;
}

interface PersistedUserReferral {
  readonly farAccountId: string;
  readonly autoCode: string;
  customCode?: string;
  customCodeAtMs?: number;
  oldCodes: UserReferralOldCode[];
  referredAccountHashes: string[];
}

export type InviteCodeCheckStatus = "ok" | "used" | "wrong";

export type BetaInviteStatus = "UNBOUND" | "BOUND" | "TRADED";

export interface BetaInviteTelemetryRow {
  readonly index: number;
  readonly inviteId: string;
  readonly code: string | null;
  readonly codeHint: string;
  readonly isFoundingBeta: boolean;
  readonly kolId: string | null;
  readonly status: BetaInviteStatus;
  readonly totalSwapCount: number;
  readonly swapsLastHour: number;
  readonly totalVolumeUsd: number;
  readonly boundAt: string | null;
  readonly firstLoginAt: string | null;
  readonly lastActiveAt: string | null;
  readonly farAccountIdPrefix: string | null;
}

export interface BetaFunnelTelemetry {
  readonly paused: boolean;
  readonly maxSwapUsd: number;
  readonly maxSwapsPerHour: number;
  readonly totalInvites: number;
  readonly boundCount: number;
  readonly activeCount: number;
  readonly tradedCount: number;
  readonly totalSwapCount: number;
  readonly totalVolumeUsd: number;
  readonly invites: readonly BetaInviteTelemetryRow[];
}

interface ConfiguredBetaInvite {
  readonly index: number;
  readonly inviteId: string;
  readonly codeDigest: Buffer;
  readonly code?: string;
  readonly codeHint: string;
  readonly isFoundingBeta: boolean;
  readonly multiUse?: boolean;
  readonly kolId?: string;
}

interface PersistedDynamicInvite {
  readonly inviteId: string;
  readonly codeDigestHex: string;
  readonly codeSealed?: string;
  readonly codeHint: string;
  readonly isFoundingBeta: boolean;
  readonly multiUse?: boolean;
  readonly kolId?: string;
  readonly revoked?: boolean;
  readonly createdAtMs: number;
}

export interface MintedBetaInviteResult {
  readonly inviteId: string;
  readonly codeHint: string;
  readonly isFoundingBeta: boolean;
  readonly multiUse: boolean;
  readonly kolId: string | null;
  readonly alreadyExists: boolean;
}

interface PendingChallengeRecord {
  readonly challengeId: string;
  readonly inviteId: string;
  readonly farAccountId: string;
  readonly publicKeyBytes: Uint8Array;
  readonly challenge: string;
  readonly isFoundingBeta: boolean;
  readonly isDiscounted: boolean;
  readonly multiUse: boolean;
  readonly kolId?: string;
  readonly ownerFarAccountId?: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

interface PersistedBetaBinding {
  boundFarAccountId: string;
  boundAtMs: number;
  firstLoginAtMs: number;
  lastActiveAtMs: number;
  totalSwapCount: number;
  totalVolumeUsd: number;
  swapTimestampsMs: number[];
  originalInviteId?: string;
  isFoundingBeta?: boolean;
  isDiscounted?: boolean;
  firstReferrerKolId?: string;
}

function roundUsd6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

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

const WEEK_MS = 7 * ONE_DAY_MS;
export const REFERRAL_RENAME_COOLDOWN_MS = 4 * WEEK_MS;
export const REFERRAL_OLD_CODE_GRACE_MS = 12 * WEEK_MS;
const REFERRAL_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const RESERVED_REFERRAL_CODES = new Set(["UNRLZD", "ADMIN", "SUPPORT", "MOON"]);
const CUSTOM_REFERRAL_CODE_RE = /^[A-Z0-9-]{3,24}$/;

export function deriveAutoReferralCode(farAccountId: string, secret?: string): string {
  const clean = farAccountId.trim().toLowerCase();
  const sourceHex = secret
    ? createHmac("sha256", secret).update(`blindfill-auto-ref:${clean}`).digest("hex")
    : clean;
  return Array.from({ length: 6 }, (_, i) => {
    const n = Number.parseInt(sourceHex.slice(i * 4, i * 4 + 4), 16);
    return REFERRAL_CODE_ALPHABET[(Number.isNaN(n) ? i : n) % REFERRAL_CODE_ALPHABET.length]!;
  }).join("");
}

function parseInviteSpec(rawSpec: string): { code: string; isFoundingBeta: boolean; multiUse: boolean; kolId?: string } | null {
  const trimmed = rawSpec.trim();
  if (!trimmed) return null;

  let remaining = trimmed;
  let isFoundingBeta = false;
  let multiUse = false;
  let kolId: string | undefined;

  while (true) {
    const colonIdx = remaining.lastIndexOf(":");
    if (colonIdx < 0) break;
    const suffix = remaining.slice(colonIdx + 1).trim();
    if (/^founding$/i.test(suffix)) {
      isFoundingBeta = true;
      remaining = remaining.slice(0, colonIdx);
      continue;
    }
    if (/^multi$/i.test(suffix)) {
      multiUse = true;
      remaining = remaining.slice(0, colonIdx);
      continue;
    }
    const kolMatch = /^kol=(.*)$/i.exec(suffix);
    if (kolMatch) {
      const parsedKol = kolMatch[1]!.trim();
      if (!parsedKol || /\s/.test(parsedKol)) {
        throw new Error(`Invalid empty or whitespace kol modifier in beta invite spec`);
      }
      kolId = parsedKol;
      remaining = remaining.slice(0, colonIdx);
      continue;
    }
    break;
  }

  const code = remaining.trim();
  if (!code) {
    throw new Error("Beta invite spec is missing invite code");
  }
  return { code, isFoundingBeta, multiUse, ...(kolId ? { kolId } : {}) };
}

function parseEd25519PublicKey(publicKey: string): Uint8Array {
  const trimmed = typeof publicKey === "string" ? publicKey.trim() : "";
  if (!trimmed) {
    throw new Error("Ed25519 public key is required");
  }
  if (trimmed.startsWith("ed25519:")) {
    const b58Part = trimmed.slice("ed25519:".length).trim();
    if (!b58Part) throw new Error("Invalid ed25519 public key");
    let decoded: Uint8Array;
    try {
      decoded = b58Decode(b58Part);
    } catch {
      throw new Error("Invalid base58 in ed25519 public key");
    }
    if (decoded.length !== 32) {
      throw new Error(`Invalid ed25519 public key length: expected 32 bytes, got ${decoded.length}`);
    }
    return decoded;
  }
  if (FAR_ACCOUNT_ID_RE.test(trimmed)) {
    return new Uint8Array(Buffer.from(trimmed, "hex"));
  }
  throw new Error("Invalid publicKey format (expected ed25519:<base58> or 64-character hex)");
}

function parseEd25519Signature(signature: string): Uint8Array {
  const trimmed = typeof signature === "string" ? signature.trim() : "";
  if (!trimmed) {
    throw new Error("Ed25519 signature is required");
  }
  if (trimmed.startsWith("ed25519:")) {
    const b58Part = trimmed.slice("ed25519:".length).trim();
    if (!b58Part) throw new Error("Invalid ed25519 signature");
    let decoded: Uint8Array;
    try {
      decoded = b58Decode(b58Part);
    } catch {
      throw new Error("Invalid base58 in ed25519 signature");
    }
    if (decoded.length !== 64) {
      throw new Error(`Invalid ed25519 signature length: expected 64 bytes, got ${decoded.length}`);
    }
    return decoded;
  }
  if (HEX_128_RE.test(trimmed)) {
    return new Uint8Array(Buffer.from(trimmed, "hex"));
  }
  if (BASE64_RE.test(trimmed) && trimmed.length % 4 !== 1) {
    const buf = Buffer.from(trimmed, "base64");
    const canonical = buf.toString("base64").replace(/=+$/, "");
    if (buf.length === 64 && canonical === trimmed.replace(/=+$/, "")) {
      return new Uint8Array(buf);
    }
  }
  throw new Error("Invalid signature format (expected ed25519:<base58>, base64, or 128-character hex)");
}

function validatePositiveFinite(name: string, value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive finite number`);
  }
  return value;
}

/**
 * Beta Auth Guard:
 * - Cleanly separated from DemoGuard (never touches demo_code or disposable roots).
 * - Authenticates self-funded beta invites via constant-time HMAC lookup + single-use
 *   Ed25519 challenge-response ownership proof.
 * - Enforces permanent 1-to-1 invite -> farAccountId binding persisted atomically to disk.
 * - Scopes 1Click rail quotes strictly to the authenticated session's own farAccountId.
 */
export class BetaAuthGuard {
  private readonly masterSecret: string;
  private readonly now: () => number;
  private readonly configuredInvites: ConfiguredBetaInvite[] = [];
  private readonly invitesById = new Map<string, ConfiguredBetaInvite>();
  private readonly dynamicInvites = new Map<string, PersistedDynamicInvite>();
  private readonly revokedInviteIds = new Set<string>();
  private readonly pendingChallenges = new Map<string, PendingChallengeRecord>();
  private readonly sessionsByToken = new Map<string, BetaSession>();
  private readonly persistedBindings = new Map<string, PersistedBetaBinding>();
  private readonly accountBindings = new Map<string, PersistedBetaBinding>();
  private readonly userReferrals = new Map<string, PersistedUserReferral>();
  private readonly statePath?: string;
  private readonly accountStatePath?: string;
  private readonly dynamicInvitesPath?: string;
  private readonly referralsPath?: string;
  private readonly persistDebounceMs: number;
  private readonly dirtyStores = new Set<"bindings" | "accountBindings" | "referrals">();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private paused = false;

  readonly maxSwapUsd: number;
  readonly maxSwapsPerHour: number;
  readonly maxAccountsPerMultiCode: number;
  readonly sessionTtlMs: number;
  readonly challengeTtlMs: number;

  constructor(opts: BetaAuthOptions) {
    if (typeof opts.masterSecret !== "string" || opts.masterSecret.trim().length === 0) {
      throw new Error("BetaAuthGuard requires a non-empty masterSecret");
    }
    this.masterSecret = opts.masterSecret;
    this.now = opts.now ?? (() => Date.now());
    this.maxSwapUsd = validatePositiveFinite("maxSwapUsd", opts.maxSwapUsd ?? 500);
    this.maxSwapsPerHour = Math.floor(validatePositiveFinite("maxSwapsPerHour", opts.maxSwapsPerHour ?? 120));
    this.maxAccountsPerMultiCode = Math.floor(
      validatePositiveFinite("maxAccountsPerMultiCode", opts.maxAccountsPerMultiCode ?? 500),
    );
    this.persistDebounceMs =
      typeof opts.persistDebounceMs === "number" && Number.isFinite(opts.persistDebounceMs) && opts.persistDebounceMs > 0
        ? Math.floor(opts.persistDebounceMs)
        : 0;
    this.sessionTtlMs = validatePositiveFinite("sessionTtlMs", opts.sessionTtlMs ?? 12 * ONE_HOUR_MS);
    this.challengeTtlMs = validatePositiveFinite("challengeTtlMs", opts.challengeTtlMs ?? 120_000);

    const seenDigests = new Set<string>();
    let idx = 0;
    for (const rawSpec of opts.inviteSpecs) {
      const parsed = parseInviteSpec(rawSpec);
      if (!parsed) continue;
      const digest = this.digestInviteCode(parsed.code);
      const digestHex = digest.toString("hex");
      if (seenDigests.has(digestHex)) continue;
      seenDigests.add(digestHex);
      idx += 1;
      const inviteId = `beta-${digestHex.slice(0, 12)}`;
      const invite: ConfiguredBetaInvite = {
        index: idx,
        inviteId,
        codeDigest: digest,
        code: parsed.code,
        codeHint: maskInviteCode(parsed.code),
        isFoundingBeta: parsed.isFoundingBeta,
        ...(parsed.multiUse ? { multiUse: true } : {}),
        ...(parsed.kolId ? { kolId: parsed.kolId } : {}),
      };
      this.configuredInvites.push(invite);
      this.invitesById.set(inviteId, invite);
    }

    if (opts.journalDir) {
      mkdirSync(opts.journalDir, { recursive: true, mode: 0o700 });
      this.statePath = join(opts.journalDir, "beta-auth.json");
      this.accountStatePath = join(opts.journalDir, "beta-account-bindings.json");
      this.dynamicInvitesPath = join(opts.journalDir, "beta-invites.json");
      this.referralsPath = join(opts.journalDir, "beta-referrals.json");
      const savedDynamic = readJsonSafe<Record<string, PersistedDynamicInvite>>(this.dynamicInvitesPath);
      if (savedDynamic && typeof savedDynamic === "object") {
        for (const [id, rec] of Object.entries(savedDynamic)) {
          if (!rec || typeof rec !== "object") continue;
          if (typeof rec.codeDigestHex !== "string" || !/^[0-9a-f]{64}$/i.test(rec.codeDigestHex)) continue;
          const cleanId = typeof rec.inviteId === "string" && rec.inviteId.trim() ? rec.inviteId.trim() : id;
          this.dynamicInvites.set(cleanId, rec);
          if (rec.revoked) {
            this.revokedInviteIds.add(cleanId);
            continue;
          }
          if (seenDigests.has(rec.codeDigestHex.toLowerCase()) || this.invitesById.has(cleanId)) continue;
          seenDigests.add(rec.codeDigestHex.toLowerCase());
          idx += 1;
          const unsealed = typeof rec.codeSealed === "string" ? this.unsealCode(rec.codeSealed) : undefined;
          const invite: ConfiguredBetaInvite = {
            index: idx,
            inviteId: cleanId,
            codeDigest: Buffer.from(rec.codeDigestHex, "hex"),
            ...(unsealed ? { code: unsealed } : {}),
            codeHint: typeof rec.codeHint === "string" ? rec.codeHint : "***",
            isFoundingBeta: Boolean(rec.isFoundingBeta),
            ...(rec.multiUse ? { multiUse: true } : {}),
            ...(typeof rec.kolId === "string" && rec.kolId.trim() ? { kolId: rec.kolId.trim() } : {}),
          };
          this.configuredInvites.push(invite);
          this.invitesById.set(cleanId, invite);
        }
      }
      const savedReferrals = readJsonSafe<Record<string, PersistedUserReferral>>(this.referralsPath);
      if (savedReferrals && typeof savedReferrals === "object") {
        for (const [acctKey, rec] of Object.entries(savedReferrals)) {
          if (!rec || typeof rec !== "object") continue;
          const farId = (typeof rec.farAccountId === "string" ? rec.farAccountId : acctKey).trim().toLowerCase();
          if (!FAR_ACCOUNT_ID_RE.test(farId)) continue;
          const autoCode =
            typeof rec.autoCode === "string" && rec.autoCode.trim()
              ? rec.autoCode.trim().toUpperCase()
              : deriveAutoReferralCode(farId, this.masterSecret);
          const oldCodes = Array.isArray(rec.oldCodes)
            ? rec.oldCodes.filter(
                (o): o is UserReferralOldCode =>
                  Boolean(o) && typeof o.code === "string" && typeof o.untilMs === "number" && Number.isFinite(o.untilMs),
              )
            : [];
          const referredAccountHashes = Array.isArray(rec.referredAccountHashes)
            ? rec.referredAccountHashes.filter((h): h is string => typeof h === "string" && h.length > 0)
            : [];
          this.userReferrals.set(farId, {
            farAccountId: farId,
            autoCode,
            ...(typeof rec.customCode === "string" && rec.customCode.trim() ? { customCode: rec.customCode.trim().toUpperCase() } : {}),
            ...(typeof rec.customCodeAtMs === "number" && Number.isFinite(rec.customCodeAtMs) ? { customCodeAtMs: rec.customCodeAtMs } : {}),
            oldCodes,
            referredAccountHashes,
          });
        }
      }
      const savedAccountBindings = readJsonSafe<Record<string, PersistedBetaBinding>>(this.accountStatePath);
      if (savedAccountBindings && typeof savedAccountBindings === "object") {
        for (const [acctKey, row] of Object.entries(savedAccountBindings)) {
          if (!row || typeof row !== "object") continue;
          const farId = (typeof row.boundFarAccountId === "string" ? row.boundFarAccountId : acctKey).trim().toLowerCase();
          if (!FAR_ACCOUNT_ID_RE.test(farId)) continue;
          const swapTimestampsMs = Array.isArray(row.swapTimestampsMs)
            ? row.swapTimestampsMs.filter((n) => typeof n === "number" && Number.isFinite(n))
            : [];
          this.accountBindings.set(farId, {
            boundFarAccountId: farId,
            boundAtMs: typeof row.boundAtMs === "number" && Number.isFinite(row.boundAtMs) ? row.boundAtMs : 0,
            firstLoginAtMs: typeof row.firstLoginAtMs === "number" && Number.isFinite(row.firstLoginAtMs) ? row.firstLoginAtMs : 0,
            lastActiveAtMs: typeof row.lastActiveAtMs === "number" && Number.isFinite(row.lastActiveAtMs) ? row.lastActiveAtMs : 0,
            totalSwapCount: typeof row.totalSwapCount === "number" && Number.isFinite(row.totalSwapCount) ? Math.floor(row.totalSwapCount) : swapTimestampsMs.length,
            totalVolumeUsd: typeof row.totalVolumeUsd === "number" && Number.isFinite(row.totalVolumeUsd) ? roundUsd6(row.totalVolumeUsd) : 0,
            swapTimestampsMs,
            ...(typeof row.originalInviteId === "string" && row.originalInviteId.trim()
              ? { originalInviteId: row.originalInviteId.trim() }
              : {}),
            ...(typeof row.isFoundingBeta === "boolean" ? { isFoundingBeta: row.isFoundingBeta } : {}),
            ...(typeof row.isDiscounted === "boolean" ? { isDiscounted: row.isDiscounted } : {}),
            ...(typeof row.firstReferrerKolId === "string" && row.firstReferrerKolId.trim()
              ? { firstReferrerKolId: row.firstReferrerKolId.trim() }
              : {}),
          });
        }
      }
      const saved = readJsonSafe<Record<string, PersistedBetaBinding>>(this.statePath);
      if (saved && typeof saved === "object") {
        for (const [inviteId, row] of Object.entries(saved)) {
          if (!row || typeof row !== "object") continue;
          if (typeof row.boundFarAccountId !== "string" || !FAR_ACCOUNT_ID_RE.test(row.boundFarAccountId.trim())) {
            continue;
          }
          const boundFarAccountId = row.boundFarAccountId.trim().toLowerCase();
          const swapTimestampsMs = Array.isArray(row.swapTimestampsMs)
            ? row.swapTimestampsMs.filter((n) => typeof n === "number" && Number.isFinite(n))
            : [];
          const totalSwapCount =
            typeof row.totalSwapCount === "number" && Number.isFinite(row.totalSwapCount) && row.totalSwapCount >= 0
              ? Math.max(Math.floor(row.totalSwapCount), swapTimestampsMs.length)
              : swapTimestampsMs.length;
          const totalVolumeUsd =
            typeof row.totalVolumeUsd === "number" && Number.isFinite(row.totalVolumeUsd) && row.totalVolumeUsd >= 0
              ? roundUsd6(row.totalVolumeUsd)
              : 0;
          const boundAtMs =
            typeof row.boundAtMs === "number" && Number.isFinite(row.boundAtMs) ? row.boundAtMs : 0;
          const firstLoginAtMs =
            typeof row.firstLoginAtMs === "number" && Number.isFinite(row.firstLoginAtMs)
              ? row.firstLoginAtMs
              : boundAtMs;
          const lastActiveAtMs =
            typeof row.lastActiveAtMs === "number" && Number.isFinite(row.lastActiveAtMs)
              ? row.lastActiveAtMs
              : firstLoginAtMs;

          this.persistedBindings.set(inviteId, {
            boundFarAccountId,
            boundAtMs,
            firstLoginAtMs,
            lastActiveAtMs,
            totalSwapCount,
            totalVolumeUsd,
            swapTimestampsMs,
            ...(typeof row.originalInviteId === "string" && row.originalInviteId.trim()
              ? { originalInviteId: row.originalInviteId.trim() }
              : { originalInviteId: inviteId }),
            ...(typeof row.isFoundingBeta === "boolean" ? { isFoundingBeta: row.isFoundingBeta } : {}),
            ...(typeof row.isDiscounted === "boolean" ? { isDiscounted: row.isDiscounted } : {}),
            ...(typeof row.firstReferrerKolId === "string" && row.firstReferrerKolId.trim()
              ? { firstReferrerKolId: row.firstReferrerKolId.trim() }
              : {}),
          });
        }
      }
    }
  }

  private sealKey(): Buffer {
    return createHash("sha256").update(`beta-code-seal:${this.masterSecret}`).digest();
  }

  private sealCode(rawCode: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.sealKey(), iv);
    const ct = Buffer.concat([cipher.update(rawCode, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString("hex")}.${tag.toString("hex")}.${ct.toString("hex")}`;
  }

  private unsealCode(sealed: string): string | undefined {
    const parts = sealed.split(".");
    if (parts.length !== 3) return undefined;
    try {
      const iv = Buffer.from(parts[0]!, "hex");
      const tag = Buffer.from(parts[1]!, "hex");
      const ct = Buffer.from(parts[2]!, "hex");
      if (iv.length !== 12 || tag.length !== 16) return undefined;
      const decipher = createDecipheriv("aes-256-gcm", this.sealKey(), iv, { authTagLength: 16 });
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
    } catch {
      return undefined;
    }
  }

  private digestInviteCode(rawCode: string): Buffer {
    return createHmac("sha256", this.masterSecret).update(`beta-invite:${rawCode.trim()}`).digest();
  }

  private matchInviteConstantTime(inviteCode: string): ConfiguredBetaInvite | null {
    const trimmed = typeof inviteCode === "string" ? inviteCode.trim() : "";
    if (!trimmed) return null;
    const givenDigest = this.digestInviteCode(trimmed);
    let matched: ConfiguredBetaInvite | null = null;
    for (const invite of this.configuredInvites) {
      if (timingSafeEqual(givenDigest, invite.codeDigest)) {
        matched = invite;
      }
    }
    if (matched && this.revokedInviteIds.has(matched.inviteId)) return null;
    return matched;
  }

  private persistDynamicInvites(): void {
    if (!this.dynamicInvitesPath) return;
    atomicWriteJson(this.dynamicInvitesPath, Object.fromEntries(this.dynamicInvites.entries()));
  }

  /**
   * Dynamically mints a Private Beta / KOL invite at runtime (persisted as HMAC-SHA256 digest only — zero raw codes on disk).
   */
  addInvite(rawSpec: string): MintedBetaInviteResult {
    const parsed = parseInviteSpec(rawSpec);
    if (!parsed) throw new Error("Beta invite spec cannot be empty");
    const digest = this.digestInviteCode(parsed.code);
    const digestHex = digest.toString("hex");
    const inviteId = `beta-${digestHex.slice(0, 12)}`;
    const existing = this.invitesById.get(inviteId);
    if (existing && !this.revokedInviteIds.has(inviteId)) {
      return {
        inviteId: existing.inviteId,
        codeHint: existing.codeHint,
        isFoundingBeta: existing.isFoundingBeta,
        multiUse: Boolean(existing.multiUse),
        kolId: existing.kolId ?? null,
        alreadyExists: true,
      };
    }
    this.revokedInviteIds.delete(inviteId);
    const codeHint = maskInviteCode(parsed.code);
    const invite: ConfiguredBetaInvite = {
      index: this.configuredInvites.length + 1,
      inviteId,
      codeDigest: digest,
      code: parsed.code,
      codeHint,
      isFoundingBeta: parsed.isFoundingBeta,
      ...(parsed.multiUse ? { multiUse: true } : {}),
      ...(parsed.kolId ? { kolId: parsed.kolId } : {}),
    };
    const pos = this.configuredInvites.findIndex((i) => i.inviteId === inviteId);
    if (pos >= 0) {
      this.configuredInvites[pos] = invite;
    } else {
      this.configuredInvites.push(invite);
    }
    this.invitesById.set(inviteId, invite);
    this.dynamicInvites.set(inviteId, {
      inviteId,
      codeDigestHex: digestHex,
      codeSealed: this.sealCode(parsed.code),
      codeHint,
      isFoundingBeta: parsed.isFoundingBeta,
      ...(parsed.multiUse ? { multiUse: true } : {}),
      ...(parsed.kolId ? { kolId: parsed.kolId } : {}),
      createdAtMs: this.now(),
    });
    this.persistDynamicInvites();
    return {
      inviteId,
      codeHint,
      isFoundingBeta: invite.isFoundingBeta,
      multiUse: Boolean(invite.multiUse),
      kolId: invite.kolId ?? null,
      alreadyExists: false,
    };
  }

  /** Revokes a beta invite immediately and invalidates any active bearer sessions for it. */
  revokeInvite(inviteId: string): { revoked: boolean; inviteId: string } {
    const cleanId = typeof inviteId === "string" ? inviteId.trim() : "";
    if (!cleanId) throw new Error("inviteId is required");
    const existing = this.invitesById.get(cleanId);
    if (!existing) return { revoked: false, inviteId: cleanId };
    this.revokedInviteIds.add(cleanId);
    for (const [tok, sess] of this.sessionsByToken.entries()) {
      if (sess.inviteId === cleanId || this.isAccountRevoked(sess.farAccountId)) {
        this.sessionsByToken.delete(tok);
      }
    }
    for (const [cid, ch] of this.pendingChallenges.entries()) {
      if (ch.inviteId === cleanId || this.isAccountRevoked(ch.farAccountId)) {
        this.pendingChallenges.delete(cid);
      }
    }
    const prevDyn = this.dynamicInvites.get(cleanId);
    this.dynamicInvites.set(cleanId, {
      inviteId: cleanId,
      codeDigestHex: prevDyn?.codeDigestHex ?? existing.codeDigest.toString("hex"),
      codeHint: existing.codeHint,
      isFoundingBeta: existing.isFoundingBeta,
      ...(existing.kolId ? { kolId: existing.kolId } : {}),
      revoked: true,
      createdAtMs: prevDyn?.createdAtMs ?? this.now(),
    });
    this.persistDynamicInvites();
    return { revoked: true, inviteId: cleanId };
  }

  private schedulePersist(kind: "bindings" | "accountBindings" | "referrals"): void {
    if (this.persistDebounceMs <= 0) {
      if (kind === "bindings" && this.statePath) {
        atomicWriteJson(this.statePath, Object.fromEntries(this.persistedBindings.entries()));
      } else if (kind === "accountBindings" && this.accountStatePath) {
        atomicWriteJson(this.accountStatePath, Object.fromEntries(this.accountBindings.entries()));
      } else if (kind === "referrals" && this.referralsPath) {
        atomicWriteJson(this.referralsPath, Object.fromEntries(this.userReferrals.entries()));
      }
      return;
    }
    this.dirtyStores.add(kind);
    if (!this.persistTimer) {
      this.persistTimer = setTimeout(() => {
        this.flush();
      }, this.persistDebounceMs);
      this.persistTimer.unref();
    }
  }

  /** Flushes any debounced disk writes atomically (safe to call on shutdown or in tests). */
  flush(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.dirtyStores.has("bindings") && this.statePath) {
      atomicWriteJson(this.statePath, Object.fromEntries(this.persistedBindings.entries()));
    }
    if (this.dirtyStores.has("accountBindings") && this.accountStatePath) {
      atomicWriteJson(this.accountStatePath, Object.fromEntries(this.accountBindings.entries()));
    }
    if (this.dirtyStores.has("referrals") && this.referralsPath) {
      atomicWriteJson(this.referralsPath, Object.fromEntries(this.userReferrals.entries()));
    }
    this.dirtyStores.clear();
  }

  private persistBindings(): void {
    if (!this.statePath) return;
    this.schedulePersist("bindings");
  }

  private persistAccountBindings(): void {
    if (!this.accountStatePath) return;
    this.schedulePersist("accountBindings");
  }

  private persistReferrals(): void {
    if (!this.referralsPath) return;
    this.schedulePersist("referrals");
  }

  private findCanonicalAccountBinding(farAccountId: string): PersistedBetaBinding | null {
    const clean = farAccountId.trim().toLowerCase();
    const acct = this.accountBindings.get(clean);
    if (acct) return acct;
    for (const [invId, row] of this.persistedBindings.entries()) {
      if (row.boundFarAccountId.toLowerCase() !== clean) continue;
      const inv = this.invitesById.get(invId);
      const isFoundingBeta = row.isFoundingBeta ?? Boolean(inv?.isFoundingBeta);
      const firstReferrerKolId = row.firstReferrerKolId ?? inv?.kolId;
      const isDiscounted = row.isDiscounted ?? (isFoundingBeta || Boolean(firstReferrerKolId));
      return {
        ...row,
        originalInviteId: row.originalInviteId ?? invId,
        isFoundingBeta,
        isDiscounted,
        ...(firstReferrerKolId ? { firstReferrerKolId } : {}),
      };
    }
    return null;
  }

  private isAccountRevoked(farAccountId: string): boolean {
    const clean = farAccountId.trim().toLowerCase();
    const canonical = this.findCanonicalAccountBinding(clean);
    if (canonical?.originalInviteId && this.revokedInviteIds.has(canonical.originalInviteId)) {
      return true;
    }
    for (const [invId, row] of this.persistedBindings.entries()) {
      if (row.boundFarAccountId.toLowerCase() === clean && this.revokedInviteIds.has(invId)) {
        return true;
      }
    }
    return false;
  }

  private countAccountsBoundToInvite(inviteId: string): number {
    let count = 0;
    for (const row of this.accountBindings.values()) {
      if (row.originalInviteId === inviteId) count += 1;
    }
    return count;
  }

  private hashAccountForReferral(farAccountId: string): string {
    return createHmac("sha256", this.masterSecret).update(`ref-friend:${farAccountId.toLowerCase()}`).digest("hex").slice(0, 24);
  }

  private ensureUserReferralProfile(farAccountId: string): PersistedUserReferral {
    const clean = farAccountId.trim().toLowerCase();
    let profile = this.userReferrals.get(clean);
    if (!profile) {
      profile = {
        farAccountId: clean,
        autoCode: deriveAutoReferralCode(clean, this.masterSecret),
        oldCodes: [],
        referredAccountHashes: [],
      };
      this.userReferrals.set(clean, profile);
      this.persistReferrals();
    }
    return profile;
  }

  private matchUserReferralCode(rawCode: string, nowMs = this.now()): PersistedUserReferral | null {
    const upper = typeof rawCode === "string" ? rawCode.trim().toUpperCase() : "";
    if (!upper) return null;
    for (const profile of this.userReferrals.values()) {
      if (this.isAccountRevoked(profile.farAccountId)) continue;
      if (profile.autoCode === upper || profile.customCode === upper) {
        return profile;
      }
      if (profile.oldCodes.some((o) => o.code === upper && o.untilMs > nowMs)) {
        return profile;
      }
    }
    return null;
  }

  /** Public zero-leak invite status check for `POST /v1/beta/check-code`. */
  checkInviteCodeStatus(rawCode: string, nowMs = this.now()): InviteCodeCheckStatus {
    const trimmed = typeof rawCode === "string" ? rawCode.trim() : "";
    if (!trimmed) return "wrong";
    const configured = this.matchInviteConstantTime(trimmed) ?? this.matchInviteConstantTime(trimmed.toUpperCase());
    if (configured) {
      if (!configured.multiUse && this.persistedBindings.has(configured.inviteId)) {
        return "used";
      }
      return "ok";
    }
    if (this.matchUserReferralCode(trimmed, nowMs)) {
      return "ok";
    }
    return "wrong";
  }

  getUserInviteProfile(farAccountId: string, nowMs = this.now()): UserInviteProfile {
    const profile = this.ensureUserReferralProfile(farAccountId);
    const activeOld = profile.oldCodes.filter((o) => o.untilMs > nowMs);
    const canRenameAtMs =
      profile.customCodeAtMs !== undefined && nowMs < profile.customCodeAtMs + REFERRAL_RENAME_COOLDOWN_MS
        ? profile.customCodeAtMs + REFERRAL_RENAME_COOLDOWN_MS
        : null;
    return {
      autoCode: profile.autoCode,
      link: profile.customCode ?? null,
      linkAtMs: profile.customCodeAtMs ?? null,
      oldLinks: activeOld,
      friendsCount: profile.referredAccountHashes.length,
      canRenameAtMs,
    };
  }

  setUserCustomInviteCode(farAccountId: string, rawCode: string, nowMs = this.now()): UserInviteProfile {
    const cleanAcct = farAccountId.trim().toLowerCase();
    if (!FAR_ACCOUNT_ID_RE.test(cleanAcct)) {
      throw new Error("Invalid farAccountId");
    }
    const code = typeof rawCode === "string" ? rawCode.trim().toUpperCase() : "";
    if (!CUSTOM_REFERRAL_CODE_RE.test(code)) {
      throw new Error("Invite code must be 3-24 characters (A-Z, 0-9, or hyphen)");
    }
    if (/^-|-$|--/.test(code)) {
      throw new Error("Invite code cannot start, end, or repeat hyphens");
    }
    if (RESERVED_REFERRAL_CODES.has(code)) {
      throw new Error("That invite code is reserved");
    }

    const profile = this.ensureUserReferralProfile(cleanAcct);
    if (code === (profile.customCode ?? profile.autoCode)) {
      throw new Error("That is already your active invite code");
    }
    if (profile.customCodeAtMs !== undefined && nowMs < profile.customCodeAtMs + REFERRAL_RENAME_COOLDOWN_MS) {
      const daysLeft = Math.ceil((profile.customCodeAtMs + REFERRAL_RENAME_COOLDOWN_MS - nowMs) / ONE_DAY_MS);
      throw new Error(`Invite code can be changed again in ${daysLeft} day${daysLeft === 1 ? "" : "s"}`);
    }

    if (this.matchInviteConstantTime(code)) {
      throw new Error("That invite code is already taken");
    }
    const existingOwner = this.matchUserReferralCode(code, nowMs);
    if (existingOwner && existingOwner.farAccountId !== cleanAcct) {
      throw new Error("That invite code is already taken");
    }

    if (profile.customCode && profile.customCode !== code) {
      profile.oldCodes = [
        ...profile.oldCodes.filter((o) => o.untilMs > nowMs && o.code !== profile.customCode),
        { code: profile.customCode, untilMs: nowMs + REFERRAL_OLD_CODE_GRACE_MS },
      ];
    }
    profile.customCode = code;
    profile.customCodeAtMs = nowMs;
    this.persistReferrals();
    return this.getUserInviteProfile(cleanAcct, nowMs);
  }

  private pruneChallenges(nowMs: number): void {
    for (const [id, rec] of this.pendingChallenges.entries()) {
      if (rec.expiresAtMs <= nowMs) {
        this.pendingChallenges.delete(id);
      }
    }
    while (this.pendingChallenges.size >= MAX_PENDING_CHALLENGES) {
      const oldestKey = this.pendingChallenges.keys().next().value;
      if (oldestKey === undefined) break;
      this.pendingChallenges.delete(oldestKey);
    }
  }

  private pruneExpiredSessions(nowMs: number): void {
    if (this.sessionsByToken.size < MAX_ACTIVE_SESSIONS_PRUNE_THRESHOLD) return;
    for (const [tok, sess] of this.sessionsByToken.entries()) {
      if (sess.expiresAtMs <= nowMs) {
        this.sessionsByToken.delete(tok);
      }
    }
  }

  isPaused(): boolean {
    return this.paused;
  }

  setPaused(next: boolean): void {
    this.paused = next;
  }

  /**
   * Step 1 of Ed25519 ownership proof:
   * Validates beta invite (single-use or multi-use/referral), verifies publicKey maps 1:1 to farAccountId,
   * enforces permanent 1-to-1 binding for single-use invites, and issues a single-use random challenge.
   */
  issueChallenge(inviteCode: string, farAccountId: string, publicKey: string): BetaChallenge {
    if (this.paused) {
      throw new Error("Beta mode is temporarily paused by operator");
    }
    const trimmedAccount = typeof farAccountId === "string" ? farAccountId.trim() : "";
    if (!FAR_ACCOUNT_ID_RE.test(trimmedAccount)) {
      throw new Error("Invalid farAccountId (expected 64-character hex public account ID)");
    }
    const normalizedAccount = trimmedAccount.toLowerCase();

    const rawPubKey32 = parseEd25519PublicKey(publicKey);
    const derivedAccountBuf = Buffer.from(rawPubKey32);
    const expectedAccountBuf = Buffer.from(normalizedAccount, "hex");
    if (!timingSafeEqual(derivedAccountBuf, expectedAccountBuf)) {
      throw new Error("Ed25519 public key does not match farAccountId");
    }

    const nowMs = this.now();
    const configured = this.matchInviteConstantTime(inviteCode);
    const referralOwner = !configured ? this.matchUserReferralCode(inviteCode, nowMs) : null;

    if (!configured && !referralOwner) {
      throw new Error("Invalid beta invite code");
    }

    if (this.isAccountRevoked(normalizedAccount)) {
      throw new Error("Beta invite has been revoked");
    }

    const existingAccount = this.findCanonicalAccountBinding(normalizedAccount);

    let inviteId: string;
    let isFoundingBeta: boolean;
    let isDiscounted: boolean;
    let multiUse: boolean;
    let kolId: string | undefined;
    let ownerFarAccountId: string | undefined;

    if (configured) {
      inviteId = configured.inviteId;
      multiUse = Boolean(configured.multiUse);
      if (!multiUse) {
        const existingBinding = this.persistedBindings.get(inviteId);
        if (existingBinding && existingBinding.boundFarAccountId !== normalizedAccount) {
          throw new Error("Beta invite code is already bound to another account");
        }
      } else if (!existingAccount && this.countAccountsBoundToInvite(inviteId) >= this.maxAccountsPerMultiCode) {
        throw new Error("Multi-use invite code account limit reached");
      }

      if (existingAccount) {
        // Pin immutable original invite, tier, and first-referrer attribution
        inviteId = existingAccount.originalInviteId ?? configured.inviteId;
        isFoundingBeta = Boolean(existingAccount.isFoundingBeta);
        kolId = existingAccount.firstReferrerKolId;
        isDiscounted = Boolean(existingAccount.isDiscounted ?? (isFoundingBeta || Boolean(kolId)));
      } else {
        isFoundingBeta = configured.isFoundingBeta;
        kolId = configured.kolId;
        isDiscounted = isFoundingBeta || Boolean(kolId);
      }
    } else {
      ownerFarAccountId = referralOwner!.farAccountId;
      multiUse = true;
      const isSelfCode = ownerFarAccountId === normalizedAccount;
      if (isSelfCode) {
        if (!existingAccount) {
          throw new Error("Invalid beta invite code");
        }
        inviteId = existingAccount.originalInviteId ?? `ref-${normalizedAccount.slice(0, 12)}`;
        isFoundingBeta = Boolean(existingAccount.isFoundingBeta);
        kolId = existingAccount.firstReferrerKolId;
        isDiscounted = Boolean(existingAccount.isDiscounted ?? (isFoundingBeta || Boolean(kolId)));
      } else if (existingAccount) {
        // Existing account re-signing in with another user's code keeps original tier & immutable first referrer
        inviteId = existingAccount.originalInviteId ?? `ref-${ownerFarAccountId.slice(0, 12)}`;
        isFoundingBeta = Boolean(existingAccount.isFoundingBeta);
        kolId = existingAccount.firstReferrerKolId;
        isDiscounted = Boolean(existingAccount.isDiscounted ?? (isFoundingBeta || Boolean(kolId)));
      } else {
        inviteId = `ref-${ownerFarAccountId.slice(0, 12)}`;
        if (this.countAccountsBoundToInvite(inviteId) >= this.maxAccountsPerMultiCode) {
          throw new Error("Multi-use invite code account limit reached");
        }
        isFoundingBeta = true;
        isDiscounted = true;
        kolId = ownerFarAccountId;
      }
    }

    if (this.revokedInviteIds.has(inviteId)) {
      throw new Error("Beta invite has been revoked");
    }

    this.pruneChallenges(nowMs);

    const challengeId = `chl_${randomBytes(16).toString("hex")}`;
    const nonceHex = randomBytes(32).toString("hex");
    const expiresAtMs = nowMs + this.challengeTtlMs;
    const challenge = `blindfill-beta-auth:v1:${inviteId}:${normalizedAccount}:${nonceHex}:${expiresAtMs}`;

    this.pendingChallenges.set(challengeId, {
      challengeId,
      inviteId,
      farAccountId: normalizedAccount,
      publicKeyBytes: rawPubKey32,
      challenge,
      isFoundingBeta,
      isDiscounted,
      multiUse,
      ...(kolId ? { kolId } : {}),
      ...(ownerFarAccountId ? { ownerFarAccountId } : {}),
      createdAtMs: nowMs,
      expiresAtMs,
    });

    return {
      challengeId,
      inviteId,
      farAccountId: normalizedAccount,
      challenge,
      expiresAtMs,
    };
  }

  /**
   * Step 2 of Ed25519 ownership proof:
   * Immediately consumes single-use challenge, verifies expiry and Ed25519 signature,
   * binds invite (1-to-1 for single-use, per-account for multi-use/referral),
   * and issues a short-lived random bearer session token.
   */
  verifyChallenge(challengeId: string, signature: string): BetaSession {
    if (this.paused) {
      throw new Error("Beta mode is temporarily paused by operator");
    }
    const trimmedId = typeof challengeId === "string" ? challengeId.trim() : "";
    if (!trimmedId) {
      throw new Error("Challenge ID is required");
    }
    const record = this.pendingChallenges.get(trimmedId);
    if (!record) {
      throw new Error("Unknown or already-consumed beta auth challenge");
    }
    // Consume immediately before expiry/signature checks so replays or retries on the same challenge always fail.
    this.pendingChallenges.delete(trimmedId);

    const nowMs = this.now();
    if (nowMs >= record.expiresAtMs) {
      throw new Error("Beta auth challenge has expired");
    }

    if (this.isAccountRevoked(record.farAccountId) || this.revokedInviteIds.has(record.inviteId)) {
      throw new Error("Beta invite has been revoked");
    }
    if (record.ownerFarAccountId && this.isAccountRevoked(record.ownerFarAccountId)) {
      throw new Error("Referral invite is no longer active");
    }

    if (!record.ownerFarAccountId) {
      const invite = this.invitesById.get(record.inviteId);
      const hasExistingAccount = Boolean(this.findCanonicalAccountBinding(record.farAccountId));
      if (!hasExistingAccount && (!invite || this.revokedInviteIds.has(record.inviteId))) {
        throw new Error("Configured beta invite no longer exists");
      }
      // Re-check permanent 1-to-1 binding for single-use invites to defeat concurrent challenge races.
      if (!record.multiUse && invite) {
        const existingBinding = this.persistedBindings.get(invite.inviteId);
        if (existingBinding && existingBinding.boundFarAccountId !== record.farAccountId) {
          throw new Error("Beta invite code is already bound to another account");
        }
      }
    }

    const sigBytes = parseEd25519Signature(signature);
    const challengeBytes = new TextEncoder().encode(record.challenge);
    let verified = false;
    try {
      verified = ed25519.verify(sigBytes, challengeBytes, record.publicKeyBytes);
    } catch {
      verified = false;
    }
    if (!verified) {
      throw new Error("Invalid Ed25519 signature for beta auth challenge");
    }

    const existingAccount = this.findCanonicalAccountBinding(record.farAccountId);
    const isBrandNewAccount = !existingAccount;

    if (isBrandNewAccount && record.multiUse) {
      if (this.countAccountsBoundToInvite(record.inviteId) >= this.maxAccountsPerMultiCode) {
        throw new Error("Multi-use invite code account limit reached");
      }
    }

    const effectiveInviteId = existingAccount?.originalInviteId ?? record.inviteId;
    const effectiveIsFoundingBeta = existingAccount ? Boolean(existingAccount.isFoundingBeta) : record.isFoundingBeta;
    const effectiveKolId = existingAccount ? existingAccount.firstReferrerKolId : record.kolId;
    const effectiveIsDiscounted = existingAccount
      ? Boolean(existingAccount.isDiscounted ?? (effectiveIsFoundingBeta || Boolean(effectiveKolId)))
      : record.isDiscounted;

    // Always maintain one unified canonical per-account binding so hourly swap limits and
    // original invite/tier/referrer metadata can never diverge across login codes.
    const nextAcct: PersistedBetaBinding = existingAccount
      ? {
          ...existingAccount,
          originalInviteId: effectiveInviteId,
          isFoundingBeta: effectiveIsFoundingBeta,
          isDiscounted: effectiveIsDiscounted,
          ...(effectiveKolId ? { firstReferrerKolId: effectiveKolId } : {}),
          lastActiveAtMs: nowMs,
        }
      : {
          boundFarAccountId: record.farAccountId,
          boundAtMs: nowMs,
          firstLoginAtMs: nowMs,
          lastActiveAtMs: nowMs,
          totalSwapCount: 0,
          totalVolumeUsd: 0,
          swapTimestampsMs: [],
          originalInviteId: effectiveInviteId,
          isFoundingBeta: effectiveIsFoundingBeta,
          isDiscounted: effectiveIsDiscounted,
          ...(effectiveKolId ? { firstReferrerKolId: effectiveKolId } : {}),
        };
    this.accountBindings.set(record.farAccountId, nextAcct);
    this.persistAccountBindings();

    if (!record.multiUse && !record.ownerFarAccountId) {
      const existingBinding = this.persistedBindings.get(record.inviteId);
      const nextBinding: PersistedBetaBinding = existingBinding
        ? {
            ...existingBinding,
            lastActiveAtMs: nowMs,
          }
        : {
            boundFarAccountId: record.farAccountId,
            boundAtMs: nowMs,
            firstLoginAtMs: nowMs,
            lastActiveAtMs: nowMs,
            totalSwapCount: 0,
            totalVolumeUsd: 0,
            swapTimestampsMs: [],
            originalInviteId: effectiveInviteId,
            isFoundingBeta: effectiveIsFoundingBeta,
            isDiscounted: effectiveIsDiscounted,
            ...(effectiveKolId ? { firstReferrerKolId: effectiveKolId } : {}),
          };
      this.persistedBindings.set(record.inviteId, nextBinding);
      this.persistBindings();
    } else if (isBrandNewAccount && record.ownerFarAccountId && record.ownerFarAccountId !== record.farAccountId) {
      const ownerProfile = this.ensureUserReferralProfile(record.ownerFarAccountId);
      const friendHash = this.hashAccountForReferral(record.farAccountId);
      if (!ownerProfile.referredAccountHashes.includes(friendHash)) {
        ownerProfile.referredAccountHashes.push(friendHash);
        this.persistReferrals();
      }
    }

    // Ensure every authenticated beta account has its own shareable referral autoCode ready immediately.
    this.ensureUserReferralProfile(record.farAccountId);

    this.pruneExpiredSessions(nowMs);
    const sessionToken = randomBytes(32).toString("hex");
    const session: BetaSession = {
      sessionToken,
      tier: "beta_invite",
      inviteId: effectiveInviteId,
      farAccountId: record.farAccountId,
      maxSwapUsd: this.maxSwapUsd,
      isFoundingBeta: effectiveIsFoundingBeta,
      isDiscounted: effectiveIsDiscounted,
      ...(effectiveKolId ? { kolId: effectiveKolId } : {}),
      createdAtMs: nowMs,
      expiresAtMs: nowMs + this.sessionTtlMs,
    };
    this.sessionsByToken.set(sessionToken, session);
    return session;
  }

  getSession(token: string | undefined): BetaSession | null {
    if (!token) return null;
    const sess = this.sessionsByToken.get(token);
    if (!sess) return null;
    if (this.now() >= sess.expiresAtMs || this.revokedInviteIds.has(sess.inviteId) || this.isAccountRevoked(sess.farAccountId)) {
      this.sessionsByToken.delete(token);
      return null;
    }
    return sess;
  }

  /** Enforces pause, expiry, revocation, and unified per-account sliding hourly rate limit. */
  assertRateLimitAllowed(session: BetaSession): void {
    if (this.paused) {
      throw new Error("Beta mode is paused by operator");
    }
    const nowMs = this.now();
    if (nowMs >= session.expiresAtMs) {
      throw new Error("Beta session has expired");
    }
    if (this.revokedInviteIds.has(session.inviteId) || this.isAccountRevoked(session.farAccountId)) {
      throw new Error("Beta invite has been revoked");
    }
    const binding = this.findCanonicalAccountBinding(session.farAccountId) ?? this.persistedBindings.get(session.inviteId);
    const recentSwaps = (binding?.swapTimestampsMs ?? []).filter((t) => nowMs - t < ONE_HOUR_MS);
    if (recentSwaps.length >= this.maxSwapsPerHour) {
      throw new Error(`Beta rate limit reached (${this.maxSwapsPerHour} swaps/hr)`);
    }
  }

  assertSwapAllowed(session: BetaSession, usdAmount: number): void {
    this.assertRateLimitAllowed(session);
    if (!Number.isFinite(usdAmount) || usdAmount <= 0) {
      throw new Error("Swap amount must be positive");
    }
    const effectiveCapUsd = Math.min(session.maxSwapUsd, this.maxSwapUsd);
    if (usdAmount > effectiveCapUsd) {
      throw new Error(`Beta per-swap cap exceeded: $${usdAmount.toFixed(2)} > $${effectiveCapUsd.toFixed(2)} max`);
    }
  }

  recordSwap(session: BetaSession, usdAmount: number): void {
    if (!Number.isFinite(usdAmount) || usdAmount <= 0) {
      throw new Error("Swap amount must be positive");
    }
    const nowMs = this.now();
    const farKey = session.farAccountId.toLowerCase();
    const prevAcct = this.findCanonicalAccountBinding(farKey);
    const recentAcctSwaps = (prevAcct?.swapTimestampsMs ?? []).filter((t) => nowMs - t < ONE_HOUR_MS);
    recentAcctSwaps.push(nowMs);
    const nextAcct: PersistedBetaBinding = {
      ...(prevAcct ?? {}),
      boundFarAccountId: farKey,
      boundAtMs: prevAcct?.boundAtMs ?? session.createdAtMs,
      firstLoginAtMs: prevAcct?.firstLoginAtMs ?? session.createdAtMs,
      lastActiveAtMs: nowMs,
      totalSwapCount: (prevAcct?.totalSwapCount ?? 0) + 1,
      totalVolumeUsd: roundUsd6((prevAcct?.totalVolumeUsd ?? 0) + usdAmount),
      swapTimestampsMs: recentAcctSwaps,
      originalInviteId: prevAcct?.originalInviteId ?? session.inviteId,
      isFoundingBeta: prevAcct?.isFoundingBeta ?? session.isFoundingBeta,
      isDiscounted: prevAcct?.isDiscounted ?? (session.isDiscounted ?? (session.isFoundingBeta || Boolean(session.kolId))),
      ...(prevAcct?.firstReferrerKolId ?? session.kolId
        ? { firstReferrerKolId: prevAcct?.firstReferrerKolId ?? session.kolId }
        : {}),
    };
    this.accountBindings.set(farKey, nextAcct);
    this.persistAccountBindings();

    const singleInviteId = nextAcct.originalInviteId ?? session.inviteId;
    const singleInv = this.invitesById.get(singleInviteId);
    if (singleInv && !singleInv.multiUse) {
      const prevInv = this.persistedBindings.get(singleInviteId);
      const recentInvSwaps = (prevInv?.swapTimestampsMs ?? []).filter((t) => nowMs - t < ONE_HOUR_MS);
      recentInvSwaps.push(nowMs);
      this.persistedBindings.set(singleInviteId, {
        ...(prevInv ?? {}),
        boundFarAccountId: prevInv?.boundFarAccountId ?? farKey,
        boundAtMs: prevInv?.boundAtMs ?? session.createdAtMs,
        firstLoginAtMs: prevInv?.firstLoginAtMs ?? session.createdAtMs,
        lastActiveAtMs: nowMs,
        totalSwapCount: (prevInv?.totalSwapCount ?? 0) + 1,
        totalVolumeUsd: roundUsd6((prevInv?.totalVolumeUsd ?? 0) + usdAmount),
        swapTimestampsMs: recentInvSwaps,
      });
      this.persistBindings();
    }
  }

  /**
   * Scopes 1Click `/v0/quote` proxy access strictly to the authenticated beta session:
   * - Self-funded deposits: ORIGIN_CHAIN -> CONFIDENTIAL_INTENTS (recipient === session.farAccountId)
   * - Self-funded withdrawals: CONFIDENTIAL_INTENTS (refundTo === session.farAccountId) -> DESTINATION_CHAIN
   * - Optional Solver payment (when solverFarId passed): CONFIDENTIAL_INTENTS (refundTo === session.farAccountId)
   *   -> CONFIDENTIAL_INTENTS (recipient === solverFarId)
   * Rejects every cross-account, missing-refundTo, or non-session proxy attempt fail-closed.
   */
  assertRailQuoteAllowed(
    session: BetaSession,
    quoteReq: BetaRailQuoteRequest,
    opts?: { readonly solverFarId?: string },
  ): void {
    if (this.paused) {
      throw new Error("Beta mode is paused by operator");
    }
    if (this.now() >= session.expiresAtMs) {
      throw new Error("Beta session has expired");
    }

    const sessionFar = session.farAccountId.trim().toLowerCase();
    const swapType = typeof quoteReq.swapType === "string" ? quoteReq.swapType.trim() : "EXACT_INPUT";
    const depositType = typeof quoteReq.depositType === "string" ? quoteReq.depositType.trim() : "";
    const recipientType = typeof quoteReq.recipientType === "string" ? quoteReq.recipientType.trim() : "";
    const recipient = typeof quoteReq.recipient === "string" ? quoteReq.recipient.trim() : "";
    const refundTo = typeof quoteReq.refundTo === "string" ? quoteReq.refundTo.trim() : "";
    const refundType = typeof quoteReq.refundType === "string" ? quoteReq.refundType.trim() : undefined;

    if (swapType !== "EXACT_INPUT" && swapType !== "FLEX_INPUT") {
      throw new Error(`Unsupported rail quote swapType: ${swapType}`);
    }

    // 1. Self-funded deposit into the authenticated session's own private farAccountId (supports EXACT_INPUT & FLEX_INPUT)
    if (depositType === "ORIGIN_CHAIN" && recipientType === "CONFIDENTIAL_INTENTS") {
      if (recipient.toLowerCase() !== sessionFar) {
        throw new Error("Beta rail deposit quote must target the authenticated session farAccountId");
      }
      if (refundType === "CONFIDENTIAL_INTENTS" && refundTo.toLowerCase() !== sessionFar) {
        throw new Error("Beta rail deposit quote refundTo must match the authenticated session farAccountId");
      }
      if (refundType !== undefined && refundType !== "ORIGIN_CHAIN" && refundType !== "CONFIDENTIAL_INTENTS") {
        throw new Error("Beta rail deposit quote refundType must be ORIGIN_CHAIN or CONFIDENTIAL_INTENTS");
      }
      return;
    }

    // 2. Self-funded withdrawal from the authenticated session's own private farAccountId to an external chain address
    if (depositType === "CONFIDENTIAL_INTENTS" && recipientType === "DESTINATION_CHAIN") {
      if (swapType !== "EXACT_INPUT") {
        throw new Error("Beta rail withdrawal quote requires EXACT_INPUT swapType");
      }
      if (!recipient) {
        throw new Error("Beta rail withdrawal quote requires a destination recipient address");
      }
      if (!refundTo || refundTo.toLowerCase() !== sessionFar) {
        throw new Error("Beta rail withdrawal quote refundTo must match the authenticated session farAccountId");
      }
      if (refundType !== undefined && refundType !== "CONFIDENTIAL_INTENTS") {
        throw new Error("Beta rail withdrawal quote refundType must be CONFIDENTIAL_INTENTS");
      }
      return;
    }

    // 3. Optional Solver-bound confidential payment when caller explicitly supplies solverFarId
    if (
      opts?.solverFarId &&
      depositType === "CONFIDENTIAL_INTENTS" &&
      recipientType === "CONFIDENTIAL_INTENTS" &&
      recipient.toLowerCase() === opts.solverFarId.trim().toLowerCase() &&
      refundTo.toLowerCase() === sessionFar
    ) {
      return;
    }

    throw new Error("Beta rail quote rejected: only self-funded deposits and withdrawals for the authenticated session are allowed");
  }

  /** Sanitized founder funnel telemetry (zero raw invite codes, zero full keys/account IDs, zero session tokens). */
  getFunnelTelemetry(nowMs = this.now()): BetaFunnelTelemetry {
    let boundCount = 0;
    let activeCount = 0;
    let tradedCount = 0;
    let totalSwapCount = 0;
    let totalVolumeUsd = 0;

    const activeConfigured = this.configuredInvites.filter((inv) => !this.revokedInviteIds.has(inv.inviteId));
    const invites: BetaInviteTelemetryRow[] = activeConfigured.map((inv) => {
      const binding = this.persistedBindings.get(inv.inviteId);
      const swapTimestampsMs = binding?.swapTimestampsMs ?? [];
      const rowSwapCount = binding?.totalSwapCount ?? 0;
      const rowVolumeUsd = roundUsd6(binding?.totalVolumeUsd ?? 0);
      const swapsLastHour = swapTimestampsMs.filter((t) => nowMs - t < ONE_HOUR_MS && t <= nowMs).length;
      const status: BetaInviteStatus =
        rowSwapCount > 0 || rowVolumeUsd > 0 ? "TRADED" : binding ? "BOUND" : "UNBOUND";

      if (status !== "UNBOUND") boundCount += 1;
      if (status === "TRADED") tradedCount += 1;
      if (binding && nowMs - binding.lastActiveAtMs < ONE_DAY_MS && binding.lastActiveAtMs <= nowMs) {
        activeCount += 1;
      }
      totalSwapCount += rowSwapCount;
      totalVolumeUsd = roundUsd6(totalVolumeUsd + rowVolumeUsd);

      return {
        index: inv.index,
        inviteId: inv.inviteId,
        code: inv.code ?? null,
        codeHint: inv.codeHint,
        isFoundingBeta: inv.isFoundingBeta,
        kolId: inv.kolId ?? null,
        status,
        totalSwapCount: rowSwapCount,
        swapsLastHour,
        totalVolumeUsd: rowVolumeUsd,
        boundAt: binding?.boundAtMs ? new Date(binding.boundAtMs).toISOString() : null,
        firstLoginAt: binding?.firstLoginAtMs ? new Date(binding.firstLoginAtMs).toISOString() : null,
        lastActiveAt: binding?.lastActiveAtMs ? new Date(binding.lastActiveAtMs).toISOString() : null,
        farAccountIdPrefix: binding ? binding.boundFarAccountId.slice(0, 12) : null,
      };
    });

    return {
      paused: this.paused,
      maxSwapUsd: this.maxSwapUsd,
      maxSwapsPerHour: this.maxSwapsPerHour,
      totalInvites: invites.length,
      boundCount,
      activeCount,
      tradedCount,
      totalSwapCount,
      totalVolumeUsd,
      invites,
    };
  }
}
