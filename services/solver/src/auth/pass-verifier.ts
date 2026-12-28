/**
 * Stateless Ed25519 access-pass verifier for external Ops/Auth delegation (`x-blindfill-pass`).
 * Format: `<base64url(jsonPayload)>.<base64url(ed25519Sig64)>`
 * Zero enclave state, zero network hops, zero privacy leak (Ops/Auth never sees trade details).
 */
import { ed25519 } from "@noble/curves/ed25519.js";

export interface VerifiedExternalPass {
  readonly farAccountId: string;
  readonly inviteId: string;
  readonly mode: "demo" | "beta";
  readonly maxSwapUsd: number;
  readonly isDiscounted: boolean;
  readonly isFoundingBeta: boolean;
  readonly kolId?: string;
  readonly jti: string;
  readonly expMs: number;
}

const FAR_ACCOUNT_RE = /^[0-9a-f]{64}$/i;
const PUBKEY_HEX_RE = /^[0-9a-f]{64}$/i;

export class ExternalPassVerifier {
  private readonly pubKeyBytes: Uint8Array;

  constructor(pubKeyHex: string) {
    const clean = pubKeyHex.trim().toLowerCase();
    if (!PUBKEY_HEX_RE.test(clean)) {
      throw new Error("OPS_AUTH_PUBKEY_HEX must be a 64-char hex Ed25519 public key");
    }
    this.pubKeyBytes = new Uint8Array(Buffer.from(clean, "hex"));
  }

  verify(rawToken: string, nowMs = Date.now()): VerifiedExternalPass | null {
    const trimmed = rawToken.trim();
    const dot = trimmed.indexOf(".");
    if (dot <= 0 || dot !== trimmed.lastIndexOf(".")) return null;
    const payloadB64 = trimmed.slice(0, dot);
    const sigB64 = trimmed.slice(dot + 1);
    if (!payloadB64 || !sigB64 || payloadB64.length > 2048 || sigB64.length > 128) return null;

    let sigBytes: Uint8Array;
    let payloadStr: string;
    try {
      sigBytes = new Uint8Array(Buffer.from(sigB64, "base64url"));
      if (sigBytes.length !== 64) return null;
      if (!ed25519.verify(sigBytes, new Uint8Array(Buffer.from(payloadB64, "utf8")), this.pubKeyBytes)) {
        return null;
      }
      payloadStr = Buffer.from(payloadB64, "base64url").toString("utf8");
    } catch {
      return null;
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(payloadStr) as Record<string, unknown>;
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object") return null;

    const farAccountId = typeof parsed.farAccountId === "string" ? parsed.farAccountId.trim().toLowerCase() : "";
    const inviteId = typeof parsed.inviteId === "string" ? parsed.inviteId.trim() : "";
    const mode = parsed.mode === "beta" || parsed.mode === "demo" ? parsed.mode : null;
    const maxSwapUsd = typeof parsed.maxSwapUsd === "number" ? parsed.maxSwapUsd : Number.NaN;
    const expMs = typeof parsed.expMs === "number" ? parsed.expMs : Number.NaN;
    const jti = typeof parsed.jti === "string" ? parsed.jti.trim() : "";

    if (!FAR_ACCOUNT_RE.test(farAccountId) || !inviteId || !mode || !jti) return null;
    if (!Number.isFinite(maxSwapUsd) || maxSwapUsd <= 0 || maxSwapUsd > 50_000) return null;
    if (!Number.isFinite(expMs) || expMs <= nowMs) return null;

    return {
      farAccountId,
      inviteId,
      mode,
      maxSwapUsd,
      isDiscounted: Boolean(parsed.isDiscounted),
      isFoundingBeta: Boolean(parsed.isFoundingBeta),
      ...(typeof parsed.kolId === "string" && parsed.kolId.trim() ? { kolId: parsed.kolId.trim() } : {}),
      jti,
      expMs,
    };
  }
}
