import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  BlindFillClient,
  deriveFarAccount,
  deriveFreshWallet,
  type ChainId,
  type FillEvent,
} from "@unrlzd/blindfill";
import { afterEach, describe, expect, it } from "vitest";
import { BetaAuthGuard, REFERRAL_OLD_CODE_GRACE_MS, REFERRAL_RENAME_COOLDOWN_MS } from "./beta-auth.js";
import { DEFAULT_FAR_USDC, loadConfigFromEnv } from "./config.js";
import { DemoGuard } from "./demo-guard.js";
import { BroadcastError, type BuyQuoteResult, type ChainExecutor, type PreparedBuyStorage } from "./executors/interface.js";
import { FeeLedger } from "./ledger/fee-ledger.js";
import { FloatLedger } from "./ledger/float-ledger.js";
import { createSolverServer, type SolverDependencies } from "./server.js";

const SOL_MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const BASE_TOKEN = "0x1111111111111111111111111111111111111111";

function rootOf(byte: number): Uint8Array {
  return new Uint8Array(32).fill(byte);
}

function makeMockExecutor(
  chain: ChainId,
  opts: {
    readonly overheadUsd?: number;
    readonly failPreBroadcast?: boolean;
    readonly failBroadcastUncertain?: string;
    readonly failSellSubmit?: boolean;
    readonly delayMs?: number;
  } = {},
): ChainExecutor {
  const addr =
    chain === "solana"
      ? "11111111111111111111111111111111"
      : chain === "near"
        ? "solver.near"
        : "0x02151d84EF543e4EcEF117a1a17A7Eaa9b424f52";
  const overheadUsd = opts.overheadUsd ?? 0.04;
  return {
    chain,
    getSolverAddress: () => addr,
    getFloatBalance: async () => 10_000_000_000_000_000_000_000_000n,
    quoteBuy: async (tokenOut, usdAmount, slippageBps) => ({
      chain,
      tokenOut,
      amountInNative: "1000000",
      amountInUsd: usdAmount,
      expectedOut: String(Math.max(1, Math.round(usdAmount * 1_000_000))),
      minAmountOut: String(Math.max(1, Math.round(usdAmount * 950_000))),
      expectedOutUsd: usdAmount,
      slippageBps,
      refundableOverhead: {
        nativeAmount: "10000",
        nativeSymbol: chain === "solana" ? "SOL" : chain === "near" ? "NEAR" : "ETH",
        usdEstimate: overheadUsd,
        description: "gas deposit",
      },
      solverChainAddress: addr,
      rawContext: {},
    }),
    executeBuy: async (quote: BuyQuoteResult, _recipientW: string, _prep?: PreparedBuyStorage, onBroadcast?: (txHash: string) => void) => {
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      if (opts.failPreBroadcast) {
        throw new Error("DEX route unavailable before broadcast");
      }
      const txHash = opts.failBroadcastUncertain ?? `0x${chain}tx0001`;
      onBroadcast?.(txHash);
      if (opts.failBroadcastUncertain) {
        throw new BroadcastError("RPC timeout after broadcast", opts.failBroadcastUncertain);
      }
      return {
        txHash,
        deliveredAmount: quote.expectedOut,
        explorerUrl: `https://explorer.local/tx/${txHash}`,
        chainMs: 25,
        rpcChecks: [{ rpc: "mock", ok: true }],
      };
    },
    prepareSell: async (req) => ({
      quoteId: req.quoteId,
      chain,
      expectedOut: "100000",
      minAmountOut: "95000",
      expectedOutUsd: 4.0,
      solverChainAddress: addr,
      expiresAtMs: Date.now() + 25_000,
      signingPayload: {
        kind: "evm-steps",
        chainId: 8453,
        steps: [],
      },
    }),
    submitSell: async (req) => {
      if (opts.failSellSubmit) {
        throw new Error("Sell route reverted pre-broadcast");
      }
      return {
        txHash: `0x${chain}sell0001`,
        walletAddressW: req.walletAddressW,
        tokenAddress: BASE_TOKEN,
        soldAmount: "1000000",
        proceedsNative: "100000",
        proceedsUsd: 4.0,
        explorerUrl: "https://explorer.local/tx/sell1",
        chainMs: 20,
        rpcChecks: [{ rpc: "mock", ok: true }],
      };
    },
  };
}

function makeMockSettlement(
  solverFarId: string,
  opts: {
    readonly failSubmitPayment?: boolean;
    readonly creditStatus?: "SUCCESS" | "REFUNDED" | "FAILED";
  } = {},
): SolverDependencies["settlement"] & NonNullable<SolverDependencies["demoFaucetTransport"]> {
  const balances = new Map<string, bigint>([[solverFarId, 100_000_000n]]);
  return {
    mode: "oneclick-far-http",
    getSolverFarId: () => solverFarId,
    getSolverPrivateUsdcBalance: async () => balances.get(solverFarId) ?? 100_000_000n,
    preparePaymentForQuote: async ({ userFarId, assetId, amount }) => {
      const depositAddress = `dep_${Math.random().toString(16).slice(2, 10)}.near`;
      const unsignedPayload = JSON.stringify({
        signer_id: userFarId,
        verifying_contract: "intents.far",
        deadline: new Date(Date.now() + 600_000).toISOString(),
        nonce: "123456",
        intents: [{ intent: "transfer", receiver_id: depositAddress, tokens: { [assetId]: amount } }],
      });
      return { depositAddress, unsignedPayload, quoteId: depositAddress, amountIn: amount };
    },
    submitUserPayment: async () => {
      if (opts.failSubmitPayment) {
        throw new Error("Simulated intents.far payment rejection");
      }
      return { intentId: "intent_far_1", ackMs: 8 };
    },
    waitForFinality: async () => ({
      status: "SUCCESS",
      intentId: "intent_far_1",
      settlementMs: 12,
      amountIn: "0",
      amountOut: "0",
    }),
    creditUserPrivateBalance: async (userFarId, _assetId, amountRaw, onDepositCreated) => {
      onDepositCreated?.("refund_dep.near");
      if ((opts.creditStatus ?? "SUCCESS") === "SUCCESS") {
        balances.set(userFarId, (balances.get(userFarId) ?? 0n) + amountRaw);
      }
      return {
        status: opts.creditStatus ?? "SUCCESS",
        intentId: "credit_1",
        settlementMs: 10,
        amountIn: amountRaw.toString(),
        amountOut: amountRaw.toString(),
      };
    },
  };
}

async function loginBeta(baseUrl: string, inviteCode: string, root: Uint8Array) {
  const far = deriveFarAccount(root);
  const chRes = await fetch(`${baseUrl}/v1/beta/challenge`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      inviteCode,
      farAccountId: far.account.accountId,
      publicKey: far.account.publicKey,
    }),
  });
  const ch = (await chRes.json()) as { challengeId: string; challenge: string; error?: string };
  if (!chRes.ok) throw new Error(ch.error ?? `challenge ${chRes.status}`);
  const sig = Buffer.from(ed25519.sign(new TextEncoder().encode(ch.challenge), far.privateKey)).toString("hex");
  const verRes = await fetch(`${baseUrl}/v1/beta/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ challengeId: ch.challengeId, signature: sig }),
  });
  const sess = (await verRes.json()) as {
    sessionToken: string;
    farAccountId: string;
    isFoundingBeta: boolean;
    kolId?: string;
    error?: string;
  };
  if (!verRes.ok) throw new Error(sess.error ?? `verify ${verRes.status}`);
  return { far, session: sess };
}

describe("Wave 5 CT v2 Solver & SDK alignment", () => {
  const origFetch = globalThis.fetch;
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    globalThis.fetch = origFetch;
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function startServer(opts: {
    readonly betaSpecs?: readonly string[];
    readonly now?: () => number;
    readonly executorOpts?: Parameters<typeof makeMockExecutor>[1];
    readonly settlementOpts?: Parameters<typeof makeMockSettlement>[1];
    readonly demoInitialFundUsd?: number;
    readonly maxSwapsPerHour?: number;
    readonly maxAccountsPerMultiCode?: number;
    readonly persistDebounceMs?: number;
    readonly trustProxy?: boolean;
    readonly checkCodeGlobalMissLimit?: number;
    readonly maxFillStreamsPerAccount?: number;
    readonly maxFillStreamsGlobal?: number;
    readonly maxFillStreamLifetimeMs?: number;
  } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "bf-ct-v2-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const { config } = loadConfigFromEnv({
      BLINDFILL_INVITE_CODES: "DEMO-10-TEST",
      JOURNAL_DIR: dir,
    });
    const solverFarId = "f".repeat(64);
    const settlement = makeMockSettlement(solverFarId, opts.settlementOpts);
    const ledger = new FloatLedger({ persistDir: dir });
    const feeLedger = new FeeLedger({ hmacSecret: "test-hmac", journalDir: dir, now: opts.now });
    const demoGuard = new DemoGuard({
      masterSecret: "test-demo-secret",
      inviteCodes: ["DEMO-10-TEST"],
      maxBudgetUsd: config.demoMaxSessionUsd,
      maxSwapUsd: config.demoMaxSwapUsd,
      stateDir: dir,
    });
    const betaAuth = new BetaAuthGuard({
      masterSecret: "test-beta-secret",
      inviteSpecs: opts.betaSpecs ?? ["SINGLE-1:founding", "OPEN-BETA:founding:multi"],
      journalDir: dir,
      ...(opts.maxSwapsPerHour !== undefined ? { maxSwapsPerHour: opts.maxSwapsPerHour } : {}),
      ...(opts.maxAccountsPerMultiCode !== undefined ? { maxAccountsPerMultiCode: opts.maxAccountsPerMultiCode } : {}),
      ...(opts.persistDebounceMs !== undefined ? { persistDebounceMs: opts.persistDebounceMs } : {}),
      now: opts.now,
    });

    const { server, refreshFloats } = createSolverServer({
      config,
      oneClickApiKey: "test-oneclick-key",
      ledger,
      feeLedger,
      demoGuard,
      betaAuth,
      settlement,
      demoFaucetTransport: settlement,
      ...(opts.demoInitialFundUsd !== undefined ? { demoInitialFundUsd: opts.demoInitialFundUsd } : {}),
      ...(opts.trustProxy !== undefined ? { trustProxy: opts.trustProxy } : {}),
      ...(opts.checkCodeGlobalMissLimit !== undefined ? { checkCodeGlobalMissLimit: opts.checkCodeGlobalMissLimit } : {}),
      ...(opts.maxFillStreamsPerAccount !== undefined ? { maxFillStreamsPerAccount: opts.maxFillStreamsPerAccount } : {}),
      ...(opts.maxFillStreamsGlobal !== undefined ? { maxFillStreamsGlobal: opts.maxFillStreamsGlobal } : {}),
      ...(opts.maxFillStreamLifetimeMs !== undefined ? { maxFillStreamLifetimeMs: opts.maxFillStreamLifetimeMs } : {}),
      executors: {
        solana: makeMockExecutor("solana", opts.executorOpts),
        base: makeMockExecutor("base", opts.executorOpts),
        near: makeMockExecutor("near", opts.executorOpts),
        bnb: makeMockExecutor("bnb", opts.executorOpts),
        robinhood: makeMockExecutor("robinhood", opts.executorOpts),
      },
      demoModeOnly: true,
    });
    await refreshFloats();

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    cleanups.push(() => {
      betaAuth.flush();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return { baseUrl: `http://127.0.0.1:${port}`, betaAuth, feeLedger, demoGuard, config, dir };
  }

  it("enforces payTotal <= typed amount strictly across tricky rounding values and keeps amountIn compatible", async () => {
    const { baseUrl } = await startServer({ executorOpts: { overheadUsd: 0.037 } });
    const { far, session } = await loginBeta(baseUrl, "OPEN-BETA", rootOf(0x11));

    const testAmounts = [1_000_000, 5_000_000, 25_000_000, 25_010_000, 33_330_000, 99_990_000, 100_000_000, 250_000_000];
    for (const payTotalMicro of testAmounts) {
      const r = await fetch(`${baseUrl}/v1/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-beta-token": session.sessionToken },
        body: JSON.stringify({
          chain: "base",
          side: "buy",
          tokenIn: DEFAULT_FAR_USDC,
          tokenOut: BASE_TOKEN,
          payTotal: String(payTotalMicro),
          slippageBps: 300,
          userFarId: far.account.accountId,
        }),
      });
      expect(r.status).toBe(200);
      const q = (await r.json()) as { payAmount: string; payAmountUsd: number; feeBreakdown: { totalFeeBps: number } };
      expect(BigInt(q.payAmount)).toBeLessThanOrEqual(BigInt(payTotalMicro));
      expect(BigInt(q.payAmount)).toBeGreaterThan(BigInt(payTotalMicro) - 10n);
      expect(q.feeBreakdown.totalFeeBps).toBe(120);
    }

    // Legacy amountIn still works identically (adds fee + overhead on top)
    const legacyRes = await fetch(`${baseUrl}/v1/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": session.sessionToken },
      body: JSON.stringify({
        chain: "base",
        side: "buy",
        tokenIn: DEFAULT_FAR_USDC,
        tokenOut: BASE_TOKEN,
        amountIn: "25000000",
        slippageBps: 300,
        userFarId: far.account.accountId,
      }),
    });
    expect(legacyRes.status).toBe(200);
    const legacyQ = (await legacyRes.json()) as { payAmount: string };
    expect(BigInt(legacyQ.payAmount)).toBeGreaterThan(25_000_000n);

    // payTotal smaller than refundable gas deposit fails cleanly
    const tinyRes = await fetch(`${baseUrl}/v1/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": session.sessionToken },
      body: JSON.stringify({
        chain: "base",
        side: "buy",
        tokenIn: DEFAULT_FAR_USDC,
        tokenOut: BASE_TOKEN,
        payTotal: "20000",
        slippageBps: 300,
        userFarId: far.account.accountId,
      }),
    });
    expect(tinyRes.status).toBe(400);
  });

  it("aligns Demo defaults to $10 funded, $5 max swap, and standard 150/50 bps fees", async () => {
    const { baseUrl, config } = await startServer();
    expect(config.demoMaxSessionUsd).toBe(10);
    expect(config.demoMaxSwapUsd).toBe(5);
    expect(config.allowOrigins).toContain("https://blindfill.unrealized.trade");
    expect(config.allowOrigins).toContain("https://unrealized.trade");

    const demoRoot = rootOf(0x22);
    const demoFar = deriveFarAccount(demoRoot);
    const loginRes = await fetch(`${baseUrl}/v1/demo/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ inviteCode: "DEMO-10-TEST", clientFarAccountId: demoFar.account.accountId }),
    });
    expect(loginRes.status).toBe(200);
    const login = (await loginRes.json()) as {
      sessionToken: string;
      budgetCapUsd: number;
      maxSwapUsd: number;
      fundedInitialUsd: number;
      fundedNote: string;
    };
    expect(login.budgetCapUsd).toBe(10);
    expect(login.maxSwapUsd).toBe(5);
    expect(login.fundedInitialUsd).toBe(10);
    expect(login.fundedNote).toBe("funded-$10.00");

    // $5.00 payTotal succeeds with 150 bps standard fee
    const q5 = await fetch(`${baseUrl}/v1/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-demo-token": login.sessionToken },
      body: JSON.stringify({
        chain: "base",
        side: "buy",
        tokenIn: DEFAULT_FAR_USDC,
        tokenOut: BASE_TOKEN,
        payTotal: "5000000",
        slippageBps: 300,
      }),
    });
    expect(q5.status).toBe(200);
    const q5Json = (await q5.json()) as { payAmount: string; feeBreakdown: { totalFeeBps: number } };
    expect(BigInt(q5Json.payAmount)).toBeLessThanOrEqual(5_000_000n);
    expect(q5Json.feeBreakdown.totalFeeBps).toBe(150);

    // $5.50 exceeds $5 demo cap
    const qOver = await fetch(`${baseUrl}/v1/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-demo-token": login.sessionToken },
      body: JSON.stringify({
        chain: "base",
        side: "buy",
        tokenIn: DEFAULT_FAR_USDC,
        tokenOut: BASE_TOKEN,
        payTotal: "5500000",
        slippageBps: 300,
      }),
    });
    expect(qOver.status).toBe(400);
  });

  it("supports single-use vs multi-use invites, user referral codes, 4w cooldown, 12w grace, 24w buckets, and check-code rate limit", async () => {
    let fakeNow = Date.UTC(2026, 11, 28, 12, 0, 0); // Monday
    const { baseUrl } = await startServer({ now: () => fakeNow });

    // Single-use invite binds 1-to-1 and reports "used" after bind
    const chkBefore = await fetch(`${baseUrl}/v1/beta/check-code`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "SINGLE-1" }),
    });
    expect(await chkBefore.json()).toEqual({ status: "ok" });

    const { far: farA, session: sessA } = await loginBeta(baseUrl, "SINGLE-1", rootOf(0x31));
    const chkAfter = await fetch(`${baseUrl}/v1/beta/check-code`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "SINGLE-1" }),
    });
    expect(await chkAfter.json()).toEqual({ status: "used" });
    await expect(loginBeta(baseUrl, "SINGLE-1", rootOf(0x32))).rejects.toThrow(/already bound/);

    // Multi-use invite accepts multiple distinct accounts
    await loginBeta(baseUrl, "OPEN-BETA", rootOf(0x33));
    await loginBeta(baseUrl, "OPEN-BETA", rootOf(0x34));

    // User A reads autoCode and renames to custom code
    const invA1Res = await fetch(`${baseUrl}/v1/beta/me/invites`, {
      headers: { "x-beta-token": sessA.sessionToken },
    });
    expect(invA1Res.status).toBe(200);
    const invA1 = (await invA1Res.json()) as { autoCode: string; friendsCount: number; weeks: Array<{ startIso: string; earnedCents: number }> };
    expect(invA1.autoCode).toMatch(/^[A-Z2-9]{6}$/);
    expect(invA1.weeks).toHaveLength(24);

    // Reject reserved / invalid codes
    const badCode = await fetch(`${baseUrl}/v1/beta/me/invite-code`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": sessA.sessionToken },
      body: JSON.stringify({ code: "ADMIN" }),
    });
    expect(badCode.status).toBe(400);

    const rename1 = await fetch(`${baseUrl}/v1/beta/me/invite-code`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": sessA.sessionToken },
      body: JSON.stringify({ code: "ALPHA-REF" }),
    });
    expect(rename1.status).toBe(200);

    // 4-week rename cooldown enforced
    const renameTooSoon = await fetch(`${baseUrl}/v1/beta/me/invite-code`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": sessA.sessionToken },
      body: JSON.stringify({ code: "BETA-REF" }),
    });
    expect(renameTooSoon.status).toBe(400);

    // Advance 4 weeks + 1 min -> re-auth session (12h TTL expired) -> second rename archives ALPHA-REF for 12 weeks
    fakeNow += REFERRAL_RENAME_COOLDOWN_MS + 60_000;
    const { session: sessARenewed } = await loginBeta(baseUrl, "ALPHA-REF", rootOf(0x31));
    const rename2 = await fetch(`${baseUrl}/v1/beta/me/invite-code`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": sessARenewed.sessionToken },
      body: JSON.stringify({ code: "GAMMA-REF" }),
    });
    expect(rename2.status).toBe(200);
    const rename2Json = (await rename2.json()) as { link: string; oldLinks: Array<{ code: string; untilMs: number }> };
    expect(rename2Json.link).toBe("GAMMA-REF");
    expect(rename2Json.oldLinks[0]!.code).toBe("ALPHA-REF");

    // Friend B signs up using old code ALPHA-REF during 12-week grace window and trades $100
    const { far: farB, session: sessB } = await loginBeta(baseUrl, "ALPHA-REF", rootOf(0x35));
    expect(sessB.isFoundingBeta).toBe(true);
    expect(sessB.kolId).toBe(farA.account.accountId);

    const qRes = await fetch(`${baseUrl}/v1/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": sessB.sessionToken },
      body: JSON.stringify({
        chain: "base",
        side: "buy",
        tokenIn: DEFAULT_FAR_USDC,
        tokenOut: BASE_TOKEN,
        amountIn: "100000000",
        slippageBps: 300,
        userFarId: farB.account.accountId,
      }),
    });
    const q = (await qRes.json()) as { quoteId: string; depositAddress: string; unsignedPaymentPayload: string };
    const signedPay = farB.signRawPayload(q.unsignedPaymentPayload);
    const fillRes = await fetch(`${baseUrl}/v1/fill`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": sessB.sessionToken },
      body: JSON.stringify({
        quoteId: q.quoteId,
        recipientW: deriveFreshWallet(rootOf(0x35), "base", 1).address,
        signedPaymentIntent: signedPay,
        depositAddress: q.depositAddress,
      }),
    });
    expect(fillRes.status).toBe(200);

    // Re-login User A (after fakeNow moved past 12h session) and verify friend count + weekly earnings bucket!
    const { session: sessA2 } = await loginBeta(baseUrl, "GAMMA-REF", rootOf(0x31));
    expect(sessA2.kolId).toBeUndefined(); // Self-referral never grants KOL rev-share
    const invA2Res = await fetch(`${baseUrl}/v1/beta/me/invites`, {
      headers: { "x-beta-token": sessA2.sessionToken },
    });
    const invA2 = (await invA2Res.json()) as {
      friendsCount: number;
      nextPayoutCents: number;
      weeks: Array<{ startIso: string; feesCents: number; earnedCents: number }>;
    };
    expect(invA2.friendsCount).toBe(1);
    expect(invA2.nextPayoutCents).toBe(36); // 30% of 1.20% ($1.20) = $0.36 = 36 cents
    expect(invA2.weeks[invA2.weeks.length - 1]!.earnedCents).toBe(36);

    // After 12-week grace expires, ALPHA-REF is rejected
    fakeNow += REFERRAL_OLD_CODE_GRACE_MS + 60_000;
    const chkExpired = await fetch(`${baseUrl}/v1/beta/check-code`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "10.0.0.99" },
      body: JSON.stringify({ code: "ALPHA-REF" }),
    });
    expect(await chkExpired.json()).toEqual({ status: "wrong" });

    // IP rate limit on /v1/beta/check-code: 5 misses per 30s -> 6th returns 429
    for (let i = 0; i < 4; i++) {
      const r = await fetch(`${baseUrl}/v1/beta/check-code`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "10.0.0.99" },
        body: JSON.stringify({ code: `NOPE-${i}` }),
      });
      expect(r.status).toBe(200);
    }
    const rLimited = await fetch(`${baseUrl}/v1/beta/check-code`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "10.0.0.99" },
      body: JSON.stringify({ code: "NOPE-6" }),
    });
    expect(rLimited.status).toBe(429);
  });

  it("streams live SSE fill progress to quote owner and rejects unauthenticated or cross-user peeking", async () => {
    const { baseUrl } = await startServer({ executorOpts: { delayMs: 40 } });
    const { far: farA, session: sessA } = await loginBeta(baseUrl, "OPEN-BETA", rootOf(0x41));
    const { session: sessB } = await loginBeta(baseUrl, "OPEN-BETA", rootOf(0x42));

    const qRes = await fetch(`${baseUrl}/v1/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": sessA.sessionToken },
      body: JSON.stringify({
        chain: "solana",
        side: "buy",
        tokenIn: DEFAULT_FAR_USDC,
        tokenOut: SOL_MINT,
        payTotal: "25000000",
        slippageBps: 300,
        userFarId: farA.account.accountId,
      }),
    });
    const q = (await qRes.json()) as { quoteId: string; depositAddress: string; unsignedPaymentPayload: string };

    // Security: unauthenticated -> 401; User B -> 403 on BOTH snapshot & SSE!
    expect((await fetch(`${baseUrl}/v1/fills/${q.quoteId}`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/v1/fills/${q.quoteId}/events`)).status).toBe(401);
    expect(
      (await fetch(`${baseUrl}/v1/fills/${q.quoteId}`, { headers: { "x-beta-token": sessB.sessionToken } })).status,
    ).toBe(403);
    expect(
      (await fetch(`${baseUrl}/v1/fills/${q.quoteId}/events`, { headers: { "x-beta-token": sessB.sessionToken } })).status,
    ).toBe(403);

    // Owner A subscribes via SDK subscribeFillEvents concurrently with /v1/fill
    const clientA = new BlindFillClient({ solverUrl: baseUrl, betaToken: sessA.sessionToken });
    const received: FillEvent[] = [];
    const streamPromise = clientA.subscribeFillEvents(q.quoteId, (ev) => received.push(ev));

    await new Promise((r) => setTimeout(r, 15));
    const signedPay = farA.signRawPayload(q.unsignedPaymentPayload);
    const fillRes = await fetch(`${baseUrl}/v1/fill`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": sessA.sessionToken },
      body: JSON.stringify({
        quoteId: q.quoteId,
        recipientW: deriveFreshWallet(rootOf(0x41), "solana", 1).address,
        signedPaymentIntent: signedPay,
        depositAddress: q.depositAddress,
      }),
    });
    expect(fillRes.status).toBe(200);
    await streamPromise;

    expect(received.map((e) => e.state)).toEqual([
      "INTENT_SUBMITTED",
      "PAID",
      "BUY_STARTED",
      "BUY_BROADCAST",
      "FILLED",
    ]);
    const broadcastEv = received.find((e) => e.state === "BUY_BROADCAST");
    expect(broadcastEv && "txHash" in broadcastEv ? broadcastEv.txHash : "").toBe("0xsolanatx0001");

    // Reload recovery JSON snapshot
    const snap = await clientA.getFillStatus(q.quoteId);
    expect(snap.state).toBe("FILLED");
    expect(snap.fill?.txHash).toBe("0xsolanatx0001");
  });

  it("emits REFUNDED on pre-broadcast failure and UNCERTAIN on BroadcastError", async () => {
    const s1 = await startServer({ executorOpts: { failPreBroadcast: true } });
    const { far: far1, session: sess1 } = await loginBeta(s1.baseUrl, "OPEN-BETA", rootOf(0x51));
    const q1 = (await (
      await fetch(`${s1.baseUrl}/v1/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-beta-token": sess1.sessionToken },
        body: JSON.stringify({
          chain: "base",
          side: "buy",
          tokenIn: DEFAULT_FAR_USDC,
          tokenOut: BASE_TOKEN,
          payTotal: "10000000",
          slippageBps: 300,
          userFarId: far1.account.accountId,
        }),
      })
    ).json()) as { quoteId: string; depositAddress: string; unsignedPaymentPayload: string };

    const f1 = await fetch(`${s1.baseUrl}/v1/fill`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": sess1.sessionToken },
      body: JSON.stringify({
        quoteId: q1.quoteId,
        recipientW: deriveFreshWallet(rootOf(0x51), "base", 1).address,
        signedPaymentIntent: far1.signRawPayload(q1.unsignedPaymentPayload),
        depositAddress: q1.depositAddress,
      }),
    });
    expect(f1.status).toBe(400);
    const snap1 = await new BlindFillClient({ solverUrl: s1.baseUrl, betaToken: sess1.sessionToken }).getFillStatus(q1.quoteId);
    expect(snap1.state).toBe("REFUNDED");

    const s2 = await startServer({ executorOpts: { failBroadcastUncertain: "0xuncertain99" } });
    const { far: far2, session: sess2 } = await loginBeta(s2.baseUrl, "OPEN-BETA", rootOf(0x52));
    const q2 = (await (
      await fetch(`${s2.baseUrl}/v1/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-beta-token": sess2.sessionToken },
        body: JSON.stringify({
          chain: "base",
          side: "buy",
          tokenIn: DEFAULT_FAR_USDC,
          tokenOut: BASE_TOKEN,
          payTotal: "10000000",
          slippageBps: 300,
          userFarId: far2.account.accountId,
        }),
      })
    ).json()) as { quoteId: string; depositAddress: string; unsignedPaymentPayload: string };

    const f2 = await fetch(`${s2.baseUrl}/v1/fill`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": sess2.sessionToken },
      body: JSON.stringify({
        quoteId: q2.quoteId,
        recipientW: deriveFreshWallet(rootOf(0x52), "base", 1).address,
        signedPaymentIntent: far2.signRawPayload(q2.unsignedPaymentPayload),
        depositAddress: q2.depositAddress,
      }),
    });
    expect(f2.status).toBe(400);
    const snap2 = await new BlindFillClient({ solverUrl: s2.baseUrl, betaToken: sess2.sessionToken }).getFillStatus(q2.quoteId);
    expect(snap2.state).toBe("UNCERTAIN");
  });

  it("proxies /v1/rail/tokens, allows FLEX_INPUT deposits with depositMemo, enforces CORS, and guards RPC proxy broadcasts", async () => {
    const { baseUrl } = await startServer();
    const { far, session } = await loginBeta(baseUrl, "OPEN-BETA", rootOf(0x61));

    // CORS preflight for blindfill.unrealized.trade
    const optRes = await fetch(`${baseUrl}/v1/quote`, {
      method: "OPTIONS",
      headers: { Origin: "https://blindfill.unrealized.trade" },
    });
    expect(optRes.status).toBe(204);
    expect(optRes.headers.get("access-control-allow-origin")).toBe("https://blindfill.unrealized.trade");
    expect(optRes.headers.get("access-control-allow-headers")).toContain("x-beta-token");
    expect(optRes.headers.get("access-control-allow-headers")).toContain("x-demo-token");

    // Mock upstream 1Click & RPC fetch calls (passing localhost server calls through)
    let tokenUpstreamCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (u.startsWith(baseUrl)) return origFetch(input, init);
      if (u === "https://1click.chaindefuser.com/v0/tokens") {
        tokenUpstreamCalls += 1;
        return new Response(JSON.stringify([{ assetId: "nep141:xlm.omft.near", symbol: "XLM", decimals: 7, blockchain: "stellar" }]), { status: 200 });
      }
      if (u === "https://1click.chaindefuser.com/v0/quote") {
        return new Response(
          JSON.stringify({
            quote: { depositAddress: "GSTELLAR123", depositMemo: "MEMO-77", timeEstimate: 30 },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1" }), { status: 200 });
    }) as typeof fetch;

    // /v1/rail/tokens cached across calls
    const t1 = await fetch(`${baseUrl}/v1/rail/tokens`);
    expect(t1.status).toBe(200);
    const t2 = await fetch(`${baseUrl}/v1/rail/v0/tokens`);
    expect(t2.status).toBe(200);
    expect(tokenUpstreamCalls).toBe(1);

    // FLEX_INPUT deposit quote allowed for session's own farAccountId + passes depositMemo
    const flexOk = await fetch(`${baseUrl}/v1/rail/v0/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": session.sessionToken },
      body: JSON.stringify({
        swapType: "FLEX_INPUT",
        depositType: "ORIGIN_CHAIN",
        recipientType: "CONFIDENTIAL_INTENTS",
        recipient: far.account.accountId,
        refundTo: far.account.accountId,
        refundType: "CONFIDENTIAL_INTENTS",
        originAsset: "nep141:xlm.omft.near",
        destinationAsset: DEFAULT_FAR_USDC,
        amount: "0",
      }),
    });
    expect(flexOk.status).toBe(200);
    const flexBody = (await flexOk.json()) as { quote: { depositMemo: string } };
    expect(flexBody.quote.depositMemo).toBe("MEMO-77");

    // Cross-account FLEX_INPUT deposit rejected 403
    const flexBad = await fetch(`${baseUrl}/v1/rail/v0/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": session.sessionToken },
      body: JSON.stringify({
        swapType: "FLEX_INPUT",
        depositType: "ORIGIN_CHAIN",
        recipientType: "CONFIDENTIAL_INTENTS",
        recipient: "e".repeat(64),
        refundTo: far.account.accountId,
        refundType: "CONFIDENTIAL_INTENTS",
      }),
    });
    expect(flexBad.status).toBe(403);

    // RPC proxy: real Solana getTokenAccountsByOwner allowed, fake getParsedTokenAccountsByOwner & cross-chain blocked 403
    const solRead = await fetch(`${baseUrl}/v1/rpc-proxy/solana`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTokenAccountsByOwner", params: [] }),
    });
    expect(solRead.status).toBe(200);

    const fakeSolMethod = await fetch(`${baseUrl}/v1/rpc-proxy/solana`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getParsedTokenAccountsByOwner", params: [] }),
    });
    expect(fakeSolMethod.status).toBe(403);

    const crossChainBlocked = await fetch(`${baseUrl}/v1/rpc-proxy/solana`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [] }),
    });
    expect(crossChainBlocked.status).toBe(403);

    // RPC proxy broadcast: unauthenticated -> 401; authenticated -> 200; > 20/min -> 429
    const unauthBroadcast = await fetch(`${baseUrl}/v1/rpc-proxy/base`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: ["0x00"] }),
    });
    expect(unauthBroadcast.status).toBe(401);

    for (let i = 0; i < 20; i++) {
      const okB = await fetch(`${baseUrl}/v1/rpc-proxy/base`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-beta-token": session.sessionToken },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: ["0x00"] }),
      });
      expect(okB.status).toBe(200);
    }
    const rateLimitedB = await fetch(`${baseUrl}/v1/rpc-proxy/base`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": session.sessionToken },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: ["0x00"] }),
    });
    expect(rateLimitedB.status).toBe(429);
  });

  it("blocks self-code revocation bypass, unauthorized founding discount, and duplicate hourly swap allowance", async () => {
    const { baseUrl, betaAuth } = await startServer({
      betaSpecs: ["SINGLE-FOUND:founding", "SINGLE-STD", "OPEN-STD:multi"],
      maxSwapsPerHour: 1,
    });

    // 1. Revoked user cannot log back in via own autoCode/customCode, and their referral codes are disabled
    const { far: farRevoked, session: sessRevoked } = await loginBeta(baseUrl, "SINGLE-FOUND", rootOf(0x71));
    const invBefore = (await (
      await fetch(`${baseUrl}/v1/beta/me/invites`, { headers: { "x-beta-token": sessRevoked.sessionToken } })
    ).json()) as { autoCode: string };
    const renameRes = await fetch(`${baseUrl}/v1/beta/me/invite-code`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": sessRevoked.sessionToken },
      body: JSON.stringify({ code: "REVOKED-CODE" }),
    });
    expect(renameRes.status).toBe(200);

    const inviteRow = betaAuth.getFunnelTelemetry().invites.find((r) => r.farAccountIdPrefix === farRevoked.account.accountId.slice(0, 12));
    expect(inviteRow).toBeDefined();
    expect(betaAuth.revokeInvite(inviteRow!.inviteId).revoked).toBe(true);

    // Existing session is immediately invalidated
    const afterRevokeInv = await fetch(`${baseUrl}/v1/beta/me/invites`, {
      headers: { "x-beta-token": sessRevoked.sessionToken },
    });
    expect(afterRevokeInv.status).toBe(401);

    // Revoked user cannot log back in with own autoCode, customCode, OR an open multi-use invite
    await expect(loginBeta(baseUrl, invBefore.autoCode, rootOf(0x71))).rejects.toThrow(/revoked|invalid/i);
    await expect(loginBeta(baseUrl, "REVOKED-CODE", rootOf(0x71))).rejects.toThrow(/revoked|invalid/i);
    await expect(loginBeta(baseUrl, "OPEN-STD", rootOf(0x71))).rejects.toThrow(/revoked/i);

    // Revoked user's referral codes cannot onboard new users and check-code reports "wrong"
    const chkRevAuto = await fetch(`${baseUrl}/v1/beta/check-code`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: invBefore.autoCode }),
    });
    expect(await chkRevAuto.json()).toEqual({ status: "wrong" });
    await expect(loginBeta(baseUrl, "REVOKED-CODE", rootOf(0x72))).rejects.toThrow(/invalid/i);

    // 2. Non-founding user logging in with own autoCode must NOT receive founding discount (stays 150 bps, not 120 bps)
    const { far: farStd, session: sessStd1 } = await loginBeta(baseUrl, "SINGLE-STD", rootOf(0x73));
    expect(sessStd1.isFoundingBeta).toBe(false);
    const stdInv = (await (
      await fetch(`${baseUrl}/v1/beta/me/invites`, { headers: { "x-beta-token": sessStd1.sessionToken } })
    ).json()) as { autoCode: string };

    const { session: sessStdSelf } = await loginBeta(baseUrl, stdInv.autoCode, rootOf(0x73));
    expect(sessStdSelf.isFoundingBeta).toBe(false);
    const qStd = (await (
      await fetch(`${baseUrl}/v1/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-beta-token": sessStdSelf.sessionToken },
        body: JSON.stringify({
          chain: "base",
          side: "buy",
          tokenIn: DEFAULT_FAR_USDC,
          tokenOut: BASE_TOKEN,
          amountIn: "10000000",
          slippageBps: 300,
          userFarId: farStd.account.accountId,
        }),
      })
    ).json()) as { quoteId: string; depositAddress: string; unsignedPaymentPayload: string; solverSpreadBps: number };
    expect(qStd.solverSpreadBps).toBe(150);

    // 3. Unified hourly swap limit: 1st fill succeeds; re-logging in via own autoCode or OPEN-STD cannot grant a 2nd hourly allowance
    const fill1 = await fetch(`${baseUrl}/v1/fill`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": sessStdSelf.sessionToken },
      body: JSON.stringify({
        quoteId: qStd.quoteId,
        recipientW: deriveFreshWallet(rootOf(0x73), "base", 1).address,
        signedPaymentIntent: farStd.signRawPayload(qStd.unsignedPaymentPayload),
        depositAddress: qStd.depositAddress,
      }),
    });
    expect(fill1.status).toBe(200);

    const { session: sessStdMulti } = await loginBeta(baseUrl, "OPEN-STD", rootOf(0x73));
    const qBlocked = await fetch(`${baseUrl}/v1/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": sessStdMulti.sessionToken },
      body: JSON.stringify({
        chain: "base",
        side: "buy",
        tokenIn: DEFAULT_FAR_USDC,
        tokenOut: BASE_TOKEN,
        amountIn: "10000000",
        slippageBps: 300,
        userFarId: farStd.account.accountId,
      }),
    });
    expect(qBlocked.status).toBe(400);
    const qBlockedJson = (await qBlocked.json()) as { error?: string };
    expect(qBlockedJson.error).toMatch(/hourly|rate limit/i);
  });

  it("pins firstReferrerKolId immutably on first bind so re-logins cannot hijack or strip KOL rev-share", async () => {
    const { baseUrl } = await startServer({
      betaSpecs: ["KOL-A:founding", "KOL-C:founding", "OPEN-BETA:founding:multi"],
    });

    const { far: farA, session: sessA } = await loginBeta(baseUrl, "KOL-A", rootOf(0x81));
    const { session: sessC } = await loginBeta(baseUrl, "KOL-C", rootOf(0x83));
    const invA = (await (
      await fetch(`${baseUrl}/v1/beta/me/invites`, { headers: { "x-beta-token": sessA.sessionToken } })
    ).json()) as { autoCode: string };
    const invC = (await (
      await fetch(`${baseUrl}/v1/beta/me/invites`, { headers: { "x-beta-token": sessC.sessionToken } })
    ).json()) as { autoCode: string };

    // Friend B first binds via User A's referral code
    const { far: farB, session: sessB1 } = await loginBeta(baseUrl, invA.autoCode, rootOf(0x82));
    expect(sessB1.kolId).toBe(farA.account.accountId);
    const invB = (await (
      await fetch(`${baseUrl}/v1/beta/me/invites`, { headers: { "x-beta-token": sessB1.sessionToken } })
    ).json()) as { autoCode: string };

    // Friend B attempts to re-login with User C's code, own autoCode, and OPEN-BETA -> kolId MUST stay pinned to User A!
    const { session: sessBviaC } = await loginBeta(baseUrl, invC.autoCode, rootOf(0x82));
    expect(sessBviaC.kolId).toBe(farA.account.accountId);

    const { session: sessBself } = await loginBeta(baseUrl, invB.autoCode, rootOf(0x82));
    expect(sessBself.kolId).toBe(farA.account.accountId);

    const { session: sessBopen } = await loginBeta(baseUrl, "OPEN-BETA", rootOf(0x82));
    expect(sessBopen.kolId).toBe(farA.account.accountId);

    // Trade executed under sessBviaC still credits User A, and User C's friendsCount stays 0
    const qRes = await fetch(`${baseUrl}/v1/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": sessBviaC.sessionToken },
      body: JSON.stringify({
        chain: "base",
        side: "buy",
        tokenIn: DEFAULT_FAR_USDC,
        tokenOut: BASE_TOKEN,
        amountIn: "100000000",
        slippageBps: 300,
        userFarId: farB.account.accountId,
      }),
    });
    const q = (await qRes.json()) as { quoteId: string; depositAddress: string; unsignedPaymentPayload: string };
    const fillRes = await fetch(`${baseUrl}/v1/fill`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": sessBviaC.sessionToken },
      body: JSON.stringify({
        quoteId: q.quoteId,
        recipientW: deriveFreshWallet(rootOf(0x82), "base", 1).address,
        signedPaymentIntent: farB.signRawPayload(q.unsignedPaymentPayload),
        depositAddress: q.depositAddress,
      }),
    });
    expect(fillRes.status).toBe(200);

    const invAAfter = (await (
      await fetch(`${baseUrl}/v1/beta/me/invites`, { headers: { "x-beta-token": sessA.sessionToken } })
    ).json()) as { friendsCount: number; nextPayoutCents: number };
    const invCAfter = (await (
      await fetch(`${baseUrl}/v1/beta/me/invites`, { headers: { "x-beta-token": sessC.sessionToken } })
    ).json()) as { friendsCount: number; nextPayoutCents: number };
    expect(invAAfter.friendsCount).toBe(1);
    expect(invAAfter.nextPayoutCents).toBe(36);
    expect(invCAfter.friendsCount).toBe(0);
    expect(invCAfter.nextPayoutCents).toBe(0);
  });

  it("defeats spoofed x-forwarded-for rate-limit bypass, enforces global check-code cap, multi-use binding cap, and debounced atomic persistence", async () => {
    // 1. trustProxy: false -> rotating spoofed x-forwarded-for & cf-connecting-ip still hits 429 on 6th miss
    const sNoProxy = await startServer({ trustProxy: false });
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${sNoProxy.baseUrl}/v1/beta/check-code`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": `198.51.100.${i + 1}`,
          "cf-connecting-ip": `203.0.113.${i + 1}`,
        },
        body: JSON.stringify({ code: `BAD-${i}` }),
      });
      expect(r.status).toBe(200);
    }
    const spoofBlocked = await fetch(`${sNoProxy.baseUrl}/v1/beta/check-code`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.99",
        "cf-connecting-ip": "203.0.113.99",
      },
      body: JSON.stringify({ code: "BAD-6" }),
    });
    expect(spoofBlocked.status).toBe(429);

    // 2. trustProxy: true -> leftmost spoofed XFF ignored (rightmost non-private edge IP used) + global miss cap enforced
    const sProxy = await startServer({
      trustProxy: true,
      checkCodeGlobalMissLimit: 7,
      maxAccountsPerMultiCode: 2,
      persistDebounceMs: 40,
    });
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${sProxy.baseUrl}/v1/beta/check-code`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": `198.51.100.${i + 10}, 203.0.113.50`,
        },
        body: JSON.stringify({ code: `XFF-${i}` }),
      });
      expect(r.status).toBe(200);
    }
    const xffBlocked = await fetch(`${sProxy.baseUrl}/v1/beta/check-code`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.250, 203.0.113.50",
      },
      body: JSON.stringify({ code: "XFF-6" }),
    });
    expect(xffBlocked.status).toBe(429);

    // 2 more misses from distinct cf-connecting-ip reach global limit 7 -> next distinct IP gets 429 globally
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${sProxy.baseUrl}/v1/beta/check-code`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": `203.0.113.${80 + i}`,
        },
        body: JSON.stringify({ code: `GLOB-${i}` }),
      });
      expect(r.status).toBe(200);
    }
    const globalBlocked = await fetch(`${sProxy.baseUrl}/v1/beta/check-code`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.99",
      },
      body: JSON.stringify({ code: "GLOB-OVER" }),
    });
    expect(globalBlocked.status).toBe(429);

    // 3. Multi-use invite code account cap (2 max): 1st & 2nd succeed, 3rd rejected, existing #1 can still re-login
    await loginBeta(sProxy.baseUrl, "OPEN-BETA", rootOf(0x91));
    await loginBeta(sProxy.baseUrl, "OPEN-BETA", rootOf(0x92));
    await expect(loginBeta(sProxy.baseUrl, "OPEN-BETA", rootOf(0x93))).rejects.toThrow(/account limit reached/i);
    const relogin = await loginBeta(sProxy.baseUrl, "OPEN-BETA", rootOf(0x91));
    expect(relogin.session.isFoundingBeta).toBe(true);

    // 4. Debounced persistence flushes atomically and reloads cleanly (multi-use cap of 2 still enforced on fresh instance)
    sProxy.betaAuth.flush();
    const reloaded = new BetaAuthGuard({
      masterSecret: "test-beta-secret",
      inviteSpecs: ["SINGLE-1:founding", "OPEN-BETA:founding:multi"],
      journalDir: sProxy.dir,
      maxAccountsPerMultiCode: 2,
    });
    const far93 = deriveFarAccount(rootOf(0x93));
    expect(() =>
      reloaded.issueChallenge("OPEN-BETA", far93.account.accountId, far93.account.publicKey),
    ).toThrow(/account limit reached/i);
    const far91 = deriveFarAccount(rootOf(0x91));
    expect(reloaded.issueChallenge("OPEN-BETA", far91.account.accountId, far91.account.publicKey).challengeId).toBeTruthy();
  });

  it("caps concurrent SSE fill streams, enforces max stream lifetime, and guarantees terminal events on every fill/sell failure", async () => {
    // 1. Per-account SSE stream cap (2) + hard stream lifetime (100ms)
    const sCap = await startServer({ maxFillStreamsPerAccount: 2, maxFillStreamLifetimeMs: 120 });
    const { far: farCap, session: sessCap } = await loginBeta(sCap.baseUrl, "OPEN-BETA", rootOf(0xa1));
    const qCap = (await (
      await fetch(`${sCap.baseUrl}/v1/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-beta-token": sessCap.sessionToken },
        body: JSON.stringify({
          chain: "solana",
          side: "buy",
          tokenIn: DEFAULT_FAR_USDC,
          tokenOut: SOL_MINT,
          payTotal: "15000000",
          slippageBps: 300,
          userFarId: farCap.account.accountId,
        }),
      })
    ).json()) as { quoteId: string };

    const s1Res = await fetch(`${sCap.baseUrl}/v1/fills/${qCap.quoteId}/events`, {
      headers: { "x-beta-token": sessCap.sessionToken },
    });
    const s2Res = await fetch(`${sCap.baseUrl}/v1/fills/${qCap.quoteId}/events`, {
      headers: { "x-beta-token": sessCap.sessionToken },
    });
    expect(s1Res.status).toBe(200);
    expect(s2Res.status).toBe(200);

    const s3Res = await fetch(`${sCap.baseUrl}/v1/fills/${qCap.quoteId}/events`, {
      headers: { "x-beta-token": sessCap.sessionToken },
    });
    expect(s3Res.status).toBe(429);

    // Idle streams close automatically once hard maxFillStreamLifetimeMs elapses (never hang!)
    await Promise.all([s1Res.text(), s2Res.text()]);

    // 2. Payment failure on /v1/fill emits terminal FAILED so subscribeFillEvents resolves cleanly
    const sPayFail = await startServer({ settlementOpts: { failSubmitPayment: true } });
    const { far: farPf, session: sessPf } = await loginBeta(sPayFail.baseUrl, "OPEN-BETA", rootOf(0xa2));
    const qPf = (await (
      await fetch(`${sPayFail.baseUrl}/v1/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-beta-token": sessPf.sessionToken },
        body: JSON.stringify({
          chain: "base",
          side: "buy",
          tokenIn: DEFAULT_FAR_USDC,
          tokenOut: BASE_TOKEN,
          payTotal: "10000000",
          slippageBps: 300,
          userFarId: farPf.account.accountId,
        }),
      })
    ).json()) as { quoteId: string; depositAddress: string; unsignedPaymentPayload: string };

    const clientPf = new BlindFillClient({ solverUrl: sPayFail.baseUrl, betaToken: sessPf.sessionToken });
    const pfEvents: FillEvent[] = [];
    const pfStream = clientPf.subscribeFillEvents(qPf.quoteId, (ev) => pfEvents.push(ev));
    await new Promise((r) => setTimeout(r, 15));
    const pfRes = await fetch(`${sPayFail.baseUrl}/v1/fill`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": sessPf.sessionToken },
      body: JSON.stringify({
        quoteId: qPf.quoteId,
        recipientW: deriveFreshWallet(rootOf(0xa2), "base", 1).address,
        signedPaymentIntent: farPf.signRawPayload(qPf.unsignedPaymentPayload),
        depositAddress: qPf.depositAddress,
      }),
    });
    expect(pfRes.status).toBe(400);
    await pfStream;
    expect(pfEvents[pfEvents.length - 1]?.state).toBe("FAILED");

    // 3. Non-SUCCESS refund credit on pre-broadcast failure emits UNCERTAIN (never hangs)
    const sRefundUncertain = await startServer({
      executorOpts: { failPreBroadcast: true },
      settlementOpts: { creditStatus: "FAILED" },
    });
    const { far: farRu, session: sessRu } = await loginBeta(sRefundUncertain.baseUrl, "OPEN-BETA", rootOf(0xa3));
    const qRu = (await (
      await fetch(`${sRefundUncertain.baseUrl}/v1/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-beta-token": sessRu.sessionToken },
        body: JSON.stringify({
          chain: "base",
          side: "buy",
          tokenIn: DEFAULT_FAR_USDC,
          tokenOut: BASE_TOKEN,
          payTotal: "10000000",
          slippageBps: 300,
          userFarId: farRu.account.accountId,
        }),
      })
    ).json()) as { quoteId: string; depositAddress: string; unsignedPaymentPayload: string };

    const clientRu = new BlindFillClient({ solverUrl: sRefundUncertain.baseUrl, betaToken: sessRu.sessionToken });
    const ruEvents: FillEvent[] = [];
    const ruStream = clientRu.subscribeFillEvents(qRu.quoteId, (ev) => ruEvents.push(ev));
    await new Promise((r) => setTimeout(r, 15));
    const ruRes = await fetch(`${sRefundUncertain.baseUrl}/v1/fill`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": sessRu.sessionToken },
      body: JSON.stringify({
        quoteId: qRu.quoteId,
        recipientW: deriveFreshWallet(rootOf(0xa3), "base", 1).address,
        signedPaymentIntent: farRu.signRawPayload(qRu.unsignedPaymentPayload),
        depositAddress: qRu.depositAddress,
      }),
    });
    expect(ruRes.status).toBe(400);
    await ruStream;
    expect(ruEvents[ruEvents.length - 1]?.state).toBe("UNCERTAIN");

    // 4. Failed /v1/sell-submit emits terminal FAILED so subscribers never hang
    const sSellFail = await startServer({ executorOpts: { failSellSubmit: true } });
    const { far: farSf, session: sessSf } = await loginBeta(sSellFail.baseUrl, "OPEN-BETA", rootOf(0xa4));
    const wSell = deriveFreshWallet(rootOf(0xa4), "base", 1).address;
    // Buy first to establish closed-loop provenance on wSell
    const qBuySf = (await (
      await fetch(`${sSellFail.baseUrl}/v1/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-beta-token": sessSf.sessionToken },
        body: JSON.stringify({
          chain: "base",
          side: "buy",
          tokenIn: DEFAULT_FAR_USDC,
          tokenOut: BASE_TOKEN,
          payTotal: "10000000",
          slippageBps: 300,
          userFarId: farSf.account.accountId,
        }),
      })
    ).json()) as { quoteId: string; depositAddress: string; unsignedPaymentPayload: string };
    const buySfRes = await fetch(`${sSellFail.baseUrl}/v1/fill`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": sessSf.sessionToken },
      body: JSON.stringify({
        quoteId: qBuySf.quoteId,
        recipientW: wSell,
        signedPaymentIntent: farSf.signRawPayload(qBuySf.unsignedPaymentPayload),
        depositAddress: qBuySf.depositAddress,
      }),
    });
    expect(buySfRes.status).toBe(200);

    const prepSellRes = await fetch(`${sSellFail.baseUrl}/v1/sell-prepare`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": sessSf.sessionToken },
      body: JSON.stringify({
        chain: "base",
        tokenAddress: BASE_TOKEN,
        amountIn: "1000000",
        walletAddressW: wSell,
        slippageBps: 300,
        userFarId: farSf.account.accountId,
      }),
    });
    expect(prepSellRes.status).toBe(200);
    const prepSell = (await prepSellRes.json()) as { quoteId: string };

    const clientSf = new BlindFillClient({ solverUrl: sSellFail.baseUrl, betaToken: sessSf.sessionToken });
    const sfEvents: FillEvent[] = [];
    const sfStream = clientSf.subscribeFillEvents(prepSell.quoteId, (ev) => sfEvents.push(ev));
    await new Promise((r) => setTimeout(r, 15));
    const sfRes = await fetch(`${sSellFail.baseUrl}/v1/sell-submit`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": sessSf.sessionToken },
      body: JSON.stringify({
        quoteId: prepSell.quoteId,
        chain: "base",
        walletAddressW: wSell,
        userFarId: farSf.account.accountId,
        signedTxs: { kind: "evm-steps", signedRawTxs: ["0x02f8"] },
      }),
    });
    expect(sfRes.status).toBe(400);
    await sfStream;
    expect(sfEvents[sfEvents.length - 1]?.state).toBe("FAILED");
  });

  it("isolates shared memo-chain depositAddress ownership by (depositAddress, depositMemo) and forwards depositMemo on /v0/status", async () => {
    const { baseUrl } = await startServer();
    const { far: farA, session: sessA } = await loginBeta(baseUrl, "OPEN-BETA", rootOf(0xb1));
    const { far: farB, session: sessB } = await loginBeta(baseUrl, "OPEN-BETA", rootOf(0xb2));

    let quoteCall = 0;
    const seenUpstreamStatusUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (u.startsWith(baseUrl)) return origFetch(input, init);
      if (u === "https://1click.chaindefuser.com/v0/quote") {
        quoteCall += 1;
        return new Response(
          JSON.stringify({
            quote: {
              depositAddress: "GSTELLAR_SHARED_POOL",
              depositMemo: quoteCall === 1 ? "MEMO-USER-A" : "MEMO-USER-B",
              timeEstimate: 30,
            },
          }),
          { status: 200 },
        );
      }
      if (u.startsWith("https://1click.chaindefuser.com/v0/status")) {
        seenUpstreamStatusUrls.push(u);
        return new Response(JSON.stringify({ status: "PENDING_DEPOSIT" }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    // Both User A and User B receive the SAME shared Stellar depositAddress with distinct memos
    const qA = await fetch(`${baseUrl}/v1/rail/v0/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": sessA.sessionToken },
      body: JSON.stringify({
        swapType: "FLEX_INPUT",
        depositType: "ORIGIN_CHAIN",
        depositMode: "MEMO",
        recipientType: "CONFIDENTIAL_INTENTS",
        recipient: farA.account.accountId,
        refundTo: farA.account.accountId,
        refundType: "CONFIDENTIAL_INTENTS",
        originAsset: "nep141:xlm.omft.near",
        destinationAsset: DEFAULT_FAR_USDC,
        amount: "0",
      }),
    });
    expect(qA.status).toBe(200);

    const qB = await fetch(`${baseUrl}/v1/rail/v0/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-beta-token": sessB.sessionToken },
      body: JSON.stringify({
        swapType: "FLEX_INPUT",
        depositType: "ORIGIN_CHAIN",
        depositMode: "MEMO",
        recipientType: "CONFIDENTIAL_INTENTS",
        recipient: farB.account.accountId,
        refundTo: farB.account.accountId,
        refundType: "CONFIDENTIAL_INTENTS",
        originAsset: "nep141:xlm.omft.near",
        destinationAsset: DEFAULT_FAR_USDC,
        amount: "0",
      }),
    });
    expect(qB.status).toBe(200);

    // User A still owns (GSTELLAR_SHARED_POOL, MEMO-USER-A) even after User B requested the same depositAddress!
    const stAOk = await fetch(
      `${baseUrl}/v1/rail/v0/status?depositAddress=GSTELLAR_SHARED_POOL&depositMemo=MEMO-USER-A`,
      { headers: { "x-beta-token": sessA.sessionToken } },
    );
    expect(stAOk.status).toBe(200);

    // User A cannot read User B's memo or omit memo
    const stACross = await fetch(
      `${baseUrl}/v1/rail/v0/status?depositAddress=GSTELLAR_SHARED_POOL&depositMemo=MEMO-USER-B`,
      { headers: { "x-beta-token": sessA.sessionToken } },
    );
    expect(stACross.status).toBe(403);
    const stANoMemo = await fetch(
      `${baseUrl}/v1/rail/v0/status?depositAddress=GSTELLAR_SHARED_POOL`,
      { headers: { "x-beta-token": sessA.sessionToken } },
    );
    expect(stANoMemo.status).toBe(403);

    // User B owns MEMO-USER-B and cannot read MEMO-USER-A
    const stBOk = await fetch(
      `${baseUrl}/v1/rail/v0/status?depositAddress=GSTELLAR_SHARED_POOL&depositMemo=MEMO-USER-B`,
      { headers: { "x-beta-token": sessB.sessionToken } },
    );
    expect(stBOk.status).toBe(200);
    const stBCross = await fetch(
      `${baseUrl}/v1/rail/v0/status?depositAddress=GSTELLAR_SHARED_POOL&depositMemo=MEMO-USER-A`,
      { headers: { "x-beta-token": sessB.sessionToken } },
    );
    expect(stBCross.status).toBe(403);

    // Upstream 1Click status requests received exact depositMemo query param
    expect(seenUpstreamStatusUrls).toHaveLength(2);
    expect(new URL(seenUpstreamStatusUrls[0]!).searchParams.get("depositMemo")).toBe("MEMO-USER-A");
    expect(new URL(seenUpstreamStatusUrls[1]!).searchParams.get("depositMemo")).toBe("MEMO-USER-B");
  });
});
