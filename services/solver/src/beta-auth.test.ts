import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { b58Encode } from "@unrlzd/blindfill";
import { afterEach, describe, expect, it } from "vitest";
import { BetaAuthGuard } from "./beta-auth.js";

function makeTestIdentity(seedByte: number) {
  const priv = new Uint8Array(32).fill(seedByte);
  const pub = ed25519.getPublicKey(priv);
  const farAccountId = Buffer.from(pub).toString("hex");
  const publicKeyB58 = `ed25519:${b58Encode(pub)}`;
  const publicKeyHex = farAccountId;
  return {
    priv,
    pub,
    farAccountId,
    publicKeyB58,
    publicKeyHex,
    signBase58(msg: string): string {
      const sig = ed25519.sign(new TextEncoder().encode(msg), priv);
      return `ed25519:${b58Encode(sig)}`;
    },
    signBase64(msg: string, stripPadding = false): string {
      const sig = ed25519.sign(new TextEncoder().encode(msg), priv);
      const b64 = Buffer.from(sig).toString("base64");
      return stripPadding ? b64.replace(/=+$/, "") : b64;
    },
    signHex(msg: string): string {
      const sig = ed25519.sign(new TextEncoder().encode(msg), priv);
      return Buffer.from(sig).toString("hex");
    },
  };
}

describe("BetaAuthGuard", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "blindfill-beta-auth-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("completes Ed25519 challenge-response across base58, base64, and 128-hex signatures with invite metadata", () => {
    let clock = 1_750_000_000_000;
    const guard = new BetaAuthGuard({
      masterSecret: "test-beta-master-secret",
      inviteSpecs: [
        "beta-plain-alpha-001",
        "beta-founder-002:founding",
        "beta-kol-only-003:kol=cryptowhale",
        "beta-both-004:founding:kol=alice_defi",
        "beta-reversed-005:kol=bob.near:founding",
      ],
      now: () => clock,
    });

    const user1 = makeTestIdentity(11);
    const ch1 = guard.issueChallenge("beta-plain-alpha-001", user1.farAccountId, user1.publicKeyB58);
    expect(ch1.challenge).toMatch(
      new RegExp(`^blindfill-beta-auth:v1:${ch1.inviteId}:${user1.farAccountId}:[0-9a-f]{64}:${ch1.expiresAtMs}$`),
    );
    expect(ch1.expiresAtMs).toBe(clock + 120_000);

    const s1 = guard.verifyChallenge(ch1.challengeId, user1.signBase58(ch1.challenge));
    expect(s1.tier).toBe("beta_invite");
    expect(s1.farAccountId).toBe(user1.farAccountId);
    expect(s1.isFoundingBeta).toBe(false);
    expect(s1.kolId).toBeUndefined();
    expect(s1.maxSwapUsd).toBe(500);
    expect(s1.expiresAtMs).toBe(clock + 12 * 3_600_000);
    expect("disposableRootHex" in s1).toBe(false);
    expect(guard.getSession(s1.sessionToken)).toEqual(s1);

    // Founding + raw 64-hex pubkey + padded base64 sig
    const user2 = makeTestIdentity(22);
    const ch2 = guard.issueChallenge("beta-founder-002", user2.farAccountId.toUpperCase(), user2.publicKeyHex);
    const s2 = guard.verifyChallenge(ch2.challengeId, user2.signBase64(ch2.challenge));
    expect(s2.isFoundingBeta).toBe(true);
    expect(s2.kolId).toBeUndefined();
    expect(s2.farAccountId).toBe(user2.farAccountId);

    // KOL-only + unpadded base64 sig
    const user3 = makeTestIdentity(33);
    const ch3 = guard.issueChallenge("beta-kol-only-003", user3.farAccountId, user3.publicKeyB58);
    const s3 = guard.verifyChallenge(ch3.challengeId, user3.signBase64(ch3.challenge, true));
    expect(s3.isFoundingBeta).toBe(false);
    expect(s3.kolId).toBe("cryptowhale");

    // Founding + KOL + 128-hex sig
    const user4 = makeTestIdentity(44);
    const ch4 = guard.issueChallenge("beta-both-004", user4.farAccountId, user4.publicKeyB58);
    const s4 = guard.verifyChallenge(ch4.challengeId, user4.signHex(ch4.challenge));
    expect(s4.isFoundingBeta).toBe(true);
    expect(s4.kolId).toBe("alice_defi");

    // Reversed modifier order (`:kol=...:founding`)
    const user5 = makeTestIdentity(55);
    const ch5 = guard.issueChallenge("beta-reversed-005", user5.farAccountId, user5.publicKeyB58);
    const s5 = guard.verifyChallenge(ch5.challengeId, user5.signHex(ch5.challenge));
    expect(s5.isFoundingBeta).toBe(true);
    expect(s5.kolId).toBe("bob.near");

    // Session expires strictly after TTL
    clock += 12 * 3_600_000 + 1;
    expect(guard.getSession(s1.sessionToken)).toBeNull();
    expect(() => guard.assertSwapAllowed(s1, 10)).toThrow(/expired/i);
  });

  it("rejects invalid invite codes, pubkey/account mismatches, bad signatures, replays, and expired challenges", () => {
    let clock = 1_750_000_000_000;
    const guard = new BetaAuthGuard({
      masterSecret: "test-secret-security",
      inviteSpecs: ["beta-valid-invite-999:founding"],
      challengeTtlMs: 60_000,
      now: () => clock,
    });

    const alice = makeTestIdentity(1);
    const bob = makeTestIdentity(2);

    // Invalid invite code
    expect(() => guard.issueChallenge("wrong-code", alice.farAccountId, alice.publicKeyB58)).toThrow(
      /Invalid beta invite code/,
    );

    // Malformed farAccountId
    expect(() => guard.issueChallenge("beta-valid-invite-999", "not-64-hex", alice.publicKeyB58)).toThrow(
      /Invalid farAccountId/,
    );

    // Wrong pubkey for farAccountId (Bob's pubkey with Alice's farAccountId)
    expect(() => guard.issueChallenge("beta-valid-invite-999", alice.farAccountId, bob.publicKeyB58)).toThrow(
      /does not match farAccountId/,
    );

    // Invalid public key format
    expect(() => guard.issueChallenge("beta-valid-invite-999", alice.farAccountId, "ed25519:short")).toThrow(
      /Invalid ed25519 public key length/,
    );

    // Challenge signed by wrong key fails AND consumes challenge (single-use prevents brute-force retry)
    const chBad = guard.issueChallenge("beta-valid-invite-999", alice.farAccountId, alice.publicKeyB58);
    expect(() => guard.verifyChallenge(chBad.challengeId, bob.signBase58(chBad.challenge))).toThrow(
      /Invalid Ed25519 signature/,
    );
    expect(() => guard.verifyChallenge(chBad.challengeId, alice.signBase58(chBad.challenge))).toThrow(
      /Unknown or already-consumed/,
    );

    // Valid verification succeeds, then replay of same (challengeId, sig) fails immediately
    const chOk = guard.issueChallenge("beta-valid-invite-999", alice.farAccountId, alice.publicKeyB58);
    const sigOk = alice.signBase58(chOk.challenge);
    const session = guard.verifyChallenge(chOk.challengeId, sigOk);
    expect(session.farAccountId).toBe(alice.farAccountId);
    expect(() => guard.verifyChallenge(chOk.challengeId, sigOk)).toThrow(/Unknown or already-consumed/);

    // Expired challenge fails
    const chExp = guard.issueChallenge("beta-valid-invite-999", alice.farAccountId, alice.publicKeyB58);
    clock += 60_001;
    expect(() => guard.verifyChallenge(chExp.challengeId, alice.signBase58(chExp.challenge))).toThrow(/expired/i);
  });

  it("enforces permanent 1-to-1 invite binding against hijacks, concurrent races, and restarts", () => {
    const dir = makeTempDir();
    let clock = 1_750_000_000_000;
    const rawCodeA = "beta-exclusive-alpha-1111";
    const rawCodeB = "beta-exclusive-bravo-2222";

    const guard1 = new BetaAuthGuard({
      masterSecret: "persist-master-secret",
      inviteSpecs: [`${rawCodeA}:founding:kol=kol_one`, rawCodeB],
      journalDir: dir,
      now: () => clock,
    });

    const alice = makeTestIdentity(71);
    const mallory = makeTestIdentity(72);

    // Simulate concurrent challenge race on unbound invite
    const aliceCh = guard1.issueChallenge(rawCodeA, alice.farAccountId, alice.publicKeyB58);
    const malloryCh = guard1.issueChallenge(rawCodeA, mallory.farAccountId, mallory.publicKeyB58);

    // Alice verifies first -> permanently binds invite
    const aliceSess = guard1.verifyChallenge(aliceCh.challengeId, alice.signBase58(aliceCh.challenge));
    expect(aliceSess.farAccountId).toBe(alice.farAccountId);

    // Mallory's already-issued challenge is rejected fail-closed!
    expect(() => guard1.verifyChallenge(malloryCh.challengeId, mallory.signBase58(malloryCh.challenge))).toThrow(
      /Beta invite code is already bound to another account/,
    );

    // Subsequent issueChallenge from Mallory is also rejected fail-closed
    expect(() => guard1.issueChallenge(rawCodeA, mallory.farAccountId, mallory.publicKeyB58)).toThrow(
      /Beta invite code is already bound to another account/,
    );

    // Alice trades and records swap
    guard1.assertSwapAllowed(aliceSess, 250);
    guard1.recordSwap(aliceSess, 250);

    // Verify file permissions (0600) and zero raw invite codes / session tokens on disk
    const diskPath = join(dir, "beta-auth.json");
    const mode = statSync(diskPath).mode & 0o777;
    expect(mode).toBe(0o600);
    const rawDisk = readFileSync(diskPath, "utf8");
    expect(rawDisk).not.toContain(rawCodeA);
    expect(rawDisk).not.toContain(rawCodeB);
    expect(rawDisk).not.toContain(aliceSess.sessionToken);

    // Restart with REORDERED inviteSpecs -> binding & history survive intact!
    clock += 10_000;
    const guard2 = new BetaAuthGuard({
      masterSecret: "persist-master-secret",
      inviteSpecs: [rawCodeB, `${rawCodeA}:founding:kol=kol_one`],
      journalDir: dir,
      now: () => clock,
    });

    // Mallory is still blocked after restart
    expect(() => guard2.issueChallenge(rawCodeA, mallory.farAccountId, mallory.publicKeyB58)).toThrow(
      /Beta invite code is already bound to another account/,
    );

    // Alice can re-authenticate cleanly and keeps historical swap stats
    const aliceCh2 = guard2.issueChallenge(rawCodeA, alice.farAccountId, alice.publicKeyB58);
    const aliceSess2 = guard2.verifyChallenge(aliceCh2.challengeId, alice.signBase58(aliceCh2.challenge));
    expect(aliceSess2.farAccountId).toBe(alice.farAccountId);
    expect(aliceSess2.sessionToken).not.toBe(aliceSess.sessionToken);

    const telemetry = guard2.getFunnelTelemetry(clock);
    expect(telemetry.totalInvites).toBe(2);
    expect(telemetry.boundCount).toBe(1);
    expect(telemetry.tradedCount).toBe(1);
    expect(telemetry.totalSwapCount).toBe(1);
    expect(telemetry.totalVolumeUsd).toBe(250);

    const rowA = telemetry.invites.find((r) => r.inviteId === aliceSess2.inviteId)!;
    expect(rowA.status).toBe("TRADED");
    expect(rowA.isFoundingBeta).toBe(true);
    expect(rowA.kolId).toBe("kol_one");
    expect(rowA.farAccountIdPrefix).toBe(alice.farAccountId.slice(0, 12));
    expect(rowA.codeHint).toBe("beta...1111");

    // Telemetry never leaks raw codes, full farAccountId, pubkeys, or session tokens
    const serialized = JSON.stringify(telemetry);
    expect(serialized).not.toContain(rawCodeA);
    expect(serialized).not.toContain(rawCodeB);
    expect(serialized).not.toContain(alice.farAccountId);
    expect(serialized).not.toContain(alice.publicKeyB58);
    expect(serialized).not.toContain(aliceSess2.sessionToken);
  });

  it("enforces maxSwapUsd cap, sliding hourly rate limit, pause switch, and challenge memory pruning", () => {
    let clock = 1_750_000_000_000;
    const guard = new BetaAuthGuard({
      masterSecret: "rate-limit-secret",
      inviteSpecs: ["beta-rate-cap-001"],
      maxSwapUsd: 500,
      maxSwapsPerHour: 3,
      now: () => clock,
    });

    const user = makeTestIdentity(88);
    const ch = guard.issueChallenge("beta-rate-cap-001", user.farAccountId, user.publicKeyB58);
    const sess = guard.verifyChallenge(ch.challengeId, user.signBase58(ch.challenge));

    // Cap enforcement
    expect(() => guard.assertSwapAllowed(sess, 500)).not.toThrow();
    expect(() => guard.assertSwapAllowed(sess, 500.01)).toThrow(/Beta per-swap cap exceeded/);
    expect(() => guard.assertSwapAllowed(sess, 0)).toThrow(/positive/);
    expect(() => guard.assertSwapAllowed(sess, -5)).toThrow(/positive/);

    // Hourly rate limit (3 swaps/hr)
    for (let i = 0; i < 3; i++) {
      guard.assertSwapAllowed(sess, 100);
      guard.recordSwap(sess, 100);
      clock += 1_000;
    }
    expect(() => guard.assertSwapAllowed(sess, 100)).toThrow(/Beta rate limit reached \(3 swaps\/hr\)/);

    // After 1 hour slides past first swap, swap succeeds again
    clock += 3_600_000;
    expect(() => guard.assertSwapAllowed(sess, 100)).not.toThrow();

    // Operator pause blocks auth & swaps
    guard.setPaused(true);
    expect(guard.isPaused()).toBe(true);
    expect(() => guard.assertSwapAllowed(sess, 10)).toThrow(/paused/i);
    expect(() => guard.issueChallenge("beta-rate-cap-001", user.farAccountId, user.publicKeyB58)).toThrow(/paused/i);
    guard.setPaused(false);

    // Issuing > 500 challenges prunes oldest entry so pending map never grows unbounded
    const firstCh = guard.issueChallenge("beta-rate-cap-001", user.farAccountId, user.publicKeyB58);
    let lastCh = firstCh;
    for (let i = 0; i < 520; i++) {
      lastCh = guard.issueChallenge("beta-rate-cap-001", user.farAccountId, user.publicKeyB58);
    }
    expect(() => guard.verifyChallenge(firstCh.challengeId, user.signBase58(firstCh.challenge))).toThrow(
      /Unknown or already-consumed/,
    );
    expect(guard.verifyChallenge(lastCh.challengeId, user.signBase58(lastCh.challenge)).farAccountId).toBe(
      user.farAccountId,
    );
  });

  it("scopes assertRailQuoteAllowed strictly to self-funded deposits and withdrawals for the session farAccountId", () => {
    const guard = new BetaAuthGuard({
      masterSecret: "rail-scope-secret",
      inviteSpecs: ["beta-rail-001"],
    });
    const alice = makeTestIdentity(91);
    const bob = makeTestIdentity(92);
    const solverFarId = randomBytes(32).toString("hex");

    const ch = guard.issueChallenge("beta-rail-001", alice.farAccountId, alice.publicKeyB58);
    const sess = guard.verifyChallenge(ch.challengeId, alice.signBase58(ch.challenge));

    // Self-funded deposit ALLOWED
    expect(() =>
      guard.assertRailQuoteAllowed(sess, {
        depositType: "ORIGIN_CHAIN",
        recipientType: "CONFIDENTIAL_INTENTS",
        recipient: alice.farAccountId,
        refundTo: "0x1111111111111111111111111111111111111111",
        refundType: "ORIGIN_CHAIN",
      }),
    ).not.toThrow();

    // Deposit to someone else's farAccountId REJECTED
    expect(() =>
      guard.assertRailQuoteAllowed(sess, {
        depositType: "ORIGIN_CHAIN",
        recipientType: "CONFIDENTIAL_INTENTS",
        recipient: bob.farAccountId,
        refundTo: "0x1111111111111111111111111111111111111111",
        refundType: "ORIGIN_CHAIN",
      }),
    ).toThrow(/must target the authenticated session farAccountId/);

    // Self-funded withdrawal ALLOWED
    expect(() =>
      guard.assertRailQuoteAllowed(sess, {
        depositType: "CONFIDENTIAL_INTENTS",
        recipientType: "DESTINATION_CHAIN",
        recipient: "0x2222222222222222222222222222222222222222",
        refundTo: alice.farAccountId.toUpperCase(),
        refundType: "CONFIDENTIAL_INTENTS",
      }),
    ).not.toThrow();

    // Withdrawal with different refundTo REJECTED
    expect(() =>
      guard.assertRailQuoteAllowed(sess, {
        depositType: "CONFIDENTIAL_INTENTS",
        recipientType: "DESTINATION_CHAIN",
        recipient: "0x2222222222222222222222222222222222222222",
        refundTo: bob.farAccountId,
        refundType: "CONFIDENTIAL_INTENTS",
      }),
    ).toThrow(/refundTo must match the authenticated session farAccountId/);

    // Withdrawal with missing refundTo REJECTED
    expect(() =>
      guard.assertRailQuoteAllowed(sess, {
        depositType: "CONFIDENTIAL_INTENTS",
        recipientType: "DESTINATION_CHAIN",
        recipient: "0x2222222222222222222222222222222222222222",
      }),
    ).toThrow(/refundTo must match the authenticated session farAccountId/);

    // Cross-account confidential transfer REJECTED
    expect(() =>
      guard.assertRailQuoteAllowed(sess, {
        depositType: "CONFIDENTIAL_INTENTS",
        recipientType: "CONFIDENTIAL_INTENTS",
        recipient: bob.farAccountId,
        refundTo: alice.farAccountId,
        refundType: "CONFIDENTIAL_INTENTS",
      }),
    ).toThrow(/Beta rail quote rejected/);

    // Arbitrary public bridge proxy attempt (ORIGIN_CHAIN -> DESTINATION_CHAIN) REJECTED
    expect(() =>
      guard.assertRailQuoteAllowed(sess, {
        depositType: "ORIGIN_CHAIN",
        recipientType: "DESTINATION_CHAIN",
        recipient: "0x2222222222222222222222222222222222222222",
        refundTo: "0x1111111111111111111111111111111111111111",
      }),
    ).toThrow(/Beta rail quote rejected/);

    // Optional Solver-bound payment allowed ONLY when opts.solverFarId matches AND refundTo === session.farAccountId
    expect(() =>
      guard.assertRailQuoteAllowed(
        sess,
        {
          depositType: "CONFIDENTIAL_INTENTS",
          recipientType: "CONFIDENTIAL_INTENTS",
          recipient: solverFarId,
          refundTo: alice.farAccountId,
        },
        { solverFarId },
      ),
    ).not.toThrow();

    expect(() =>
      guard.assertRailQuoteAllowed(
        sess,
        {
          depositType: "CONFIDENTIAL_INTENTS",
          recipientType: "CONFIDENTIAL_INTENTS",
          recipient: solverFarId,
          refundTo: bob.farAccountId,
        },
        { solverFarId },
      ),
    ).toThrow(/Beta rail quote rejected/);
  });

  it("rejects malformed constructor config fail-closed", () => {
    expect(() => new BetaAuthGuard({ masterSecret: "", inviteSpecs: ["abc"] })).toThrow(/masterSecret/);
    expect(() => new BetaAuthGuard({ masterSecret: "ok", inviteSpecs: ["code:kol="] })).toThrow(/kol modifier/);
    expect(() => new BetaAuthGuard({ masterSecret: "ok", inviteSpecs: [":founding"] })).toThrow(/missing invite code/);
  });

  it("supports dynamic founder mint/revoke persisted as HMAC digest only (zero raw code on disk) across restarts", () => {
    const dir = mkdtempSync(join(tmpdir(), "beta-dyn-"));
    try {
      const alice = makeTestIdentity(0x91);
      const guard1 = new BetaAuthGuard({ masterSecret: "dyn-secret", inviteSpecs: [], journalDir: dir });
      const minted = guard1.addInvite("founder-beta-live-01:founding:kol=alice");
      expect(minted.alreadyExists).toBe(false);
      expect(minted.isFoundingBeta).toBe(true);
      expect(minted.kolId).toBe("alice");

      // Zero raw invite code persisted on disk
      const diskText = readFileSync(join(dir, "beta-invites.json"), "utf8");
      expect(diskText).not.toContain("founder-beta-live-01");

      // Restart preserves dynamic invite & authenticates cleanly
      const guard2 = new BetaAuthGuard({ masterSecret: "dyn-secret", inviteSpecs: [], journalDir: dir });
      const ch = guard2.issueChallenge("founder-beta-live-01", alice.farAccountId, alice.publicKeyB58);
      const sig = alice.signHex(ch.challenge);
      const sess = guard2.verifyChallenge(ch.challengeId, sig);
      expect(sess.isFoundingBeta).toBe(true);
      expect(sess.kolId).toBe("alice");
      expect(guard2.getSession(sess.sessionToken)).not.toBeNull();

      // Revoking invalidates active session + rejects future logins + persists across restart
      const rev = guard2.revokeInvite(minted.inviteId);
      expect(rev.revoked).toBe(true);
      expect(guard2.getSession(sess.sessionToken)).toBeNull();
      expect(() => guard2.issueChallenge("founder-beta-live-01", alice.farAccountId, alice.publicKeyB58)).toThrow(/Invalid beta invite code/);

      const guard3 = new BetaAuthGuard({ masterSecret: "dyn-secret", inviteSpecs: [], journalDir: dir });
      expect(() => guard3.issueChallenge("founder-beta-live-01", alice.farAccountId, alice.publicKeyB58)).toThrow(/Invalid beta invite code/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
