import { createServer, request as httpRequest } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { Keypair, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { parseTransaction } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { KeyPair, KeyPairSigner, actions as nearActions, buildDelegateAction, encodeDelegateAction } from "near-api-js";
import { describe, expect, it, vi } from "vitest";
import { DemoGuard } from "./demo-guard.js";
import { EvmExecutor } from "./executors/evm.js";
import {
  SOLANA_MAX_TX_BYTES,
  SOLANA_ROUTE_TIERS,
  SolanaExecutor,
  selectFittingSolanaRoute,
} from "./executors/solana.js";
import {
  expireCandleCacheForTests,
  fetchSpotTickers,
  fetchTokenCandles,
  isGeckoBackedOff,
  noteGecko429,
  parseCandleTf,
  resetMarketDataCaches,
  seedGeckoPoolCache,
} from "./candles.js";
import { expireInsightsCacheForTests, fetchTokenInsights, resetInsightsCaches } from "./insights.js";
import {
  expireCodexCachesForTests,
  fetchCodexCandles,
  fetchCodexTokenTrades,
  getCodexBudgetState,
  initCodexBudgetPersistence,
  isCodexBackedOff,
  resetCodexCaches,
} from "./codex.js";
import { fetchProxiedLogo, resetLogoProxyCache } from "./logo-proxy.js";
import {
  expireTokenCatalogCacheForTests,
  getLiveTokenCatalog,
  resetTokenCatalogCaches,
  type CatalogToken,
} from "./tokens.js";
import { FloatLedger } from "./ledger/float-ledger.js";
import { createSolverServer } from "./server.js";
import { loadConfigFromEnv } from "./config.js";
import { atomicWriteJson } from "./fs-atomic.js";
import { OneClickFarTransport } from "./settlement/oneclick-far.js";
import { NearExecutor } from "./executors/near.js";
import { computeNearDelegateActionHash, deriveFarAccount, deriveFreshWallet, signNearDelegateAction } from "@unrlzd/blindfill";

describe("@unrlzd/blindfill-solver", () => {
  it("matches near-api-js encodeDelegateAction and KeyPairSigner signature byte-for-byte", async () => {
    const w = deriveFreshWallet(new Uint8Array(32).fill(0x42), "near", 0);
    const innerArgs = { receiver_id: "v2.ref-finance.near", amount: "1000", msg: "{}" };
    const sdkSig = signNearDelegateAction(
      {
        senderId: w.address,
        publicKey: w.publicKey,
        nonce: 42n,
        maxBlockHeight: 228_300_500n,
        receiverId: "nene-2250.meme-cooking.near",
        actions: [{ methodName: "ft_transfer_call", argsJson: JSON.stringify(innerArgs), gas: 100n * 10n ** 12n, deposit: 1n }],
      },
      w.privateKey,
    );

    const kp = KeyPair.fromRandom("ed25519");
    const signer = new KeyPairSigner(kp);
    const da = buildDelegateAction({
      actions: [nearActions.functionCall("ft_transfer_call", innerArgs, 100n * 10n ** 12n, 1n)],
      maxBlockHeight: 228_300_500n,
      nonce: 42n,
      publicKey: kp.getPublicKey(),
      receiverId: "nene-2250.meme-cooking.near",
      senderId: Buffer.from(kp.getPublicKey().data).toString("hex"),
    });
    const refSigned = await signer.signDelegateAction(da);
    const encoded = encodeDelegateAction(da);
    expect(Buffer.from(encoded).readUInt32LE(0)).toBe((1 << 30) + 366);
    expect(kp.verify(computeNearDelegateActionHash(encoded.subarray(4)), refSigned.signedDelegate.signature.data)).toBe(true);
    expect(sdkSig.delegateActionBase64.length).toBeGreaterThan(20);
  });

  it("isolates per-invite disposable demo roots, allows recycled trading past $10 volume, and enforces swap/rate/pause/withdraw guards", () => {
    const dir = mkdtempSync(join(tmpdir(), "bf-guard-"));
    try {
      const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: "alpha-vc,beta-vc" });
      expect(config.demoMaxSwapsPerHour).toBe(30);

      const guard = new DemoGuard({
        masterSecret: "test-master-secret",
        inviteCodes: ["alpha-vc", "beta-vc"],
        maxBudgetUsd: 10,
        maxSwapUsd: 2,
        stateDir: dir,
      });
      expect(guard.maxSwapsPerHour).toBe(30);

      const a = guard.authenticateInvite("alpha-vc");
      const b = guard.authenticateInvite("beta-vc");
      expect(deriveFarAccount(Buffer.from(a.disposableRootHex, "hex")).account.accountId).toBe(a.farAccountId);
      expect(a.disposableRootHex).not.toBe(b.disposableRootHex);
      expect(a.farAccountId).not.toBe(b.farAccountId);
      expect(() => guard.authenticateInvite("wrong-code")).toThrow(/Invalid/);

      // Synchronous funding mutex prevents parallel login double-spend & bounds faucet outlay to maxBudgetUsd
      expect(guard.tryBeginFunding(a.inviteId)).toBe(true);
      expect(guard.tryBeginFunding(a.inviteId)).toBe(false);
      guard.finishFunding(a.inviteId, 4, true);
      expect(guard.tryBeginFunding(a.inviteId)).toBe(false);
      expect(guard.getSession(a.sessionToken)?.remainingUsd).toBe(6);

      // Reject > $2 per swap
      expect(() => guard.assertSwapAllowed(a.sessionToken, 2.5)).toThrow(/cap exceeded/);

      // Recycled trading regression: 6 x $2 buys = $12 cumulative buy volume (> $10) succeeds without false budget lockout
      const baseNow = 1_700_000_000_000;
      for (let i = 0; i < 6; i++) {
        guard.assertSwapAllowed(a.sessionToken, 2.0, baseNow + i * 1_000);
      }
      expect(guard.getSession(a.sessionToken)?.spentUsd).toBe(12);

      // Sliding hourly rate limit still enforced at 30 swaps/hr, then recovers after 1 hour
      for (let i = 6; i < 30; i++) {
        guard.assertSwapAllowed(a.sessionToken, 1.0, baseNow + i * 1_000);
      }
      expect(() => guard.assertSwapAllowed(a.sessionToken, 1.0, baseNow + 30_000)).toThrow(/rate limit reached \(30 swaps\/hr\)/);
      // 1 hour later, sliding window clears and swap is allowed again
      expect(guard.assertSwapAllowed(a.sessionToken, 1.0, baseNow + 3_600_001).spentUsd).toBe(37);

      // External withdrawals fail CLOSED in Demo Mode even without token
      expect(() => guard.assertWithdrawAllowed(undefined, true)).toThrow(/locked/);
      expect(() => guard.assertWithdrawAllowed(a.sessionToken, true)).toThrow(/locked/);

      // 1-click pause switch blocks new invites & swaps on b
      guard.setPaused(true);
      expect(() => guard.assertSwapAllowed(b.sessionToken, 1.0)).toThrow(/paused/);
      expect(() => guard.authenticateInvite("beta-vc")).toThrow(/paused/);

      // Reload from disk preserves funded & cumulative volume state across restarts
      const reloaded = new DemoGuard({ masterSecret: "test-master-secret", inviteCodes: ["alpha-vc", "beta-vc"], stateDir: dir });
      const a2 = reloaded.authenticateInvite("alpha-vc");
      expect(a2.fundedInitialUsd).toBe(4);
      expect(a2.spentUsd).toBe(37);
      expect(a2.remainingUsd).toBe(6);
      expect(reloaded.tryBeginFunding(a2.inviteId)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces atomic pinned reservations, persistent closed-loop provenance, and single-use deposit/sell replay guards", () => {
    const dir = mkdtempSync(join(tmpdir(), "bf-ledger-"));
    try {
      const ledger = new FloatLedger({ persistDir: dir });
      ledger.setChainFloat("solana", 100_000_000n, 10_000_000n);

      ledger.reserve("q1", "solana", 50_000_000n, 1_000, 1_000);
      expect(() => ledger.reserve("q2", "solana", 45_000_000n, 15_000, 1_500)).toThrow(/INSUFFICIENT_SOLVER_FLOAT/);
      // Pinning protects in-flight reservation past initial TTL
      expect(ledger.pin("q1")).toBe(true);
      ledger.pruneExpired(999_999);
      expect(ledger.getChainState("solana")?.reservedRaw).toBe(50_000_000n);
      ledger.release("q1");
      ledger.reserve("q2", "solana", 45_000_000n, 15_000);
      ledger.consume("q2");
      expect(ledger.getChainState("solana")?.availableRaw).toBe(55_000_000n);

      // Single-use buy deposit replay guard
      ledger.claimBuyDeposit("dep_addr_1");
      expect(() => ledger.claimBuyDeposit("dep_addr_1")).toThrow(/Replay rejected/);

      // Closed-loop sell provenance check + restart persistence
      expect(ledger.verifyClosedLoopSell("solana", "WalletW", "MintX", 1000n)).toBe(false);
      ledger.recordDelivery("solana", "WalletW", "MintX", 1000n);
      expect(ledger.verifyClosedLoopSell("solana", "WalletW", "MintX", 1000n)).toBe(true);
      expect(ledger.verifyClosedLoopSell("solana", "WalletW", "MintX", 1001n)).toBe(false);

      // Single-use (quoteId, txHash) sell replay prevention
      ledger.claimSellReceipt("solana", "sq1", ["txHash1"]);
      expect(() => ledger.claimSellReceipt("solana", "sq1", ["txHash2"])).toThrow(/Duplicate/);
      expect(() => ledger.claimSellReceipt("solana", "sq2", ["txHash1"])).toThrow(/Replay/);

      // Reload from disk preserves closed-loop positions and replay guards
      const reloaded = new FloatLedger({ persistDir: dir });
      expect(reloaded.verifyClosedLoopSell("solana", "WalletW", "MintX", 1000n)).toBe(true);
      expect(() => reloaded.claimBuyDeposit("dep_addr_1")).toThrow(/Replay rejected/);
      expect(() => reloaded.claimSellReceipt("solana", "sq1", ["txHash99"])).toThrow(/Duplicate/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("locks /v1/rail withdrawals, /v1/quote, and sell routes against unauthenticated and non-solver abuse", async () => {
    const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: "demo-123" });
    const ledger = new FloatLedger();
    ledger.setChainFloat("base", 10_000_000_000_000_000n, 500_000_000_000_000n);
    const demoGuard = new DemoGuard({ masterSecret: "s", inviteCodes: config.inviteCodes });
    const sess = demoGuard.authenticateInvite("demo-123");

    const { server } = createSolverServer({
      config,
      oneClickApiKey: "fake",
      founderAdminToken: "admin-secret",
      demoModeOnly: true,
      settlement: {
        mode: "oneclick-far-http",
        getSolverFarId: () => "a".repeat(64),
        submitUserPayment: async () => ({ intentId: "i1", ackMs: 100 }),
        waitForFinality: async () => ({ intentId: "i1", status: "SUCCESS", settlementMs: 500, amountIn: "1", amountOut: "1" }),
        creditUserPrivateBalance: async () => ({ intentId: "c1", status: "SUCCESS", settlementMs: 500, amountIn: "1", amountOut: "1" }),
      },
      ledger,
      demoGuard,
      executors: {},
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const addr = server.address() as { port: number };
      const base = `http://127.0.0.1:${addr.port}`;

      const h = await fetch(`${base}/healthz`);
      expect(h.status).toBe(200);

      for (const ep of ["/v1/quote", "/v1/sell-prepare", "/v1/sell-submit", "/v1/rail/v0/quote"]) {
        const res = await fetch(`${base}${ep}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
        expect(res.status).toBe(401);
      }

      // Attacker with valid demo token tries /v1/rail/v0/quote sending to their own FAR account -> 403
      const railDrain = await fetch(`${base}/v1/rail/v0/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-demo-token": sess.sessionToken },
        body: JSON.stringify({
          depositType: "CONFIDENTIAL_INTENTS",
          recipientType: "CONFIDENTIAL_INTENTS",
          recipient: "b".repeat(64),
          originAsset: config.farUsdcAssetId,
          destinationAsset: config.farUsdcAssetId,
        }),
      });
      expect(railDrain.status).toBe(403);

      const pBad = await fetch(`${base}/v1/demo/pause`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "wrong" },
        body: JSON.stringify({ paused: true }),
      });
      expect(pBad.status).toBe(403);

      const pOk = await fetch(`${base}/v1/demo/pause`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "admin-secret" },
        body: JSON.stringify({ paused: true }),
      });
      expect(pOk.status).toBe(200);
      expect(demoGuard.isPaused()).toBe(true);
    } finally {
      server.close();
    }
  });

  it("never auto-refunds BUY_STARTED rows and resolves REFUND_SUBMITTED idempotently on boot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bf-journal-"));
    try {
      let submittedCalls = 0;
      const mockFetch: typeof fetch = async (input) => {
        const u = String(input);
        if (u.includes("/v0/status?depositAddress=ref_dep_1")) {
          return new Response(JSON.stringify({ status: "SUCCESS", swapDetails: {} }), { status: 200 });
        }
        submittedCalls += 1;
        return new Response(JSON.stringify({ status: "PROCESSING" }), { status: 200 });
      };
      atomicWriteJson(join(dir, "inflight-obligations.json"), [
        {
          id: "dep_buy_started",
          depositAddress: "dep_buy_started",
          assetId: "USDC",
          refundToFarId: "b".repeat(64),
          amount: "1000000",
          state: "BUY_STARTED",
          createdAtMs: 0,
        },
        {
          id: "dep_ref_sub",
          depositAddress: "dep_ref_sub",
          assetId: "USDC",
          refundToFarId: "c".repeat(64),
          amount: "1000000",
          state: "REFUND_SUBMITTED",
          refundDepositAddress: "ref_dep_1",
          createdAtMs: 0,
        },
      ]);
      const t = new OneClickFarTransport({
        apiKey: "k",
        solverSeedHex: "11".repeat(32),
        journalDir: dir,
        fetchFn: mockFetch,
      });
      const recovered = await t.recoverPendingOnBoot();
      expect(recovered).toBe(1);
      expect(submittedCalls).toBe(0); // Never double-submitted refund or queried BUY_STARTED!
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("NearExecutor runs implicit init and storage_deposit strictly sequentially before swap with monotonic nonces", async () => {
    const kp = KeyPair.fromRandom("ed25519");
    const floatId = "a".repeat(64);
    const recipientW = "b".repeat(64);
    const events: string[] = [];
    let storageRegistered = false;
    let tokBalance = "0";
    const origFetch = globalThis.fetch;

    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: Record<string, unknown> };
      const jsonResp = (result: unknown) =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });

      if (body.method === "block") {
        return jsonResp({ header: { hash: "11111111111111111111111111111111", height: 228_300_000 } });
      }
      if (body.method === "query") {
        const p = body.params;
        if (p.request_type === "view_account" && p.account_id === recipientW) {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: 1, error: { cause: { name: "UNKNOWN_ACCOUNT" } } }),
            { status: 200 },
          );
        }
        if (p.request_type === "view_access_key") {
          // Deliberately return stale cached nonce 100 every time to verify monotonic lastFloatNonce
          return jsonResp({ nonce: "100" });
        }
        if (p.request_type === "call_function") {
          if (p.account_id === "wrap.near" && p.method_name === "ft_balance_of") {
            return jsonResp({ result: [...Buffer.from(JSON.stringify("5000000000000000000000000"))] });
          }
          if (p.method_name === "storage_balance_of") {
            return jsonResp({ result: [...Buffer.from(JSON.stringify(storageRegistered ? { total: "1250000000000000000000" } : null))] });
          }
          if (p.method_name === "ft_balance_of") {
            return jsonResp({ result: [...Buffer.from(JSON.stringify(tokBalance))] });
          }
        }
      }
      if (body.method === "send_tx") {
        const raw = Buffer.from(String(body.params.signed_tx_base64), "base64");
        const step = events.filter((e) => e.startsWith("send_tx:")).length + 1;
        // Verify nonce bytes (101, 102, 103) appear strictly increasing inside Borsh signed tx
        const expectedNonce = Buffer.alloc(8);
        expectedNonce.writeBigUInt64LE(BigInt(100 + step));
        expect(raw.includes(expectedNonce)).toBe(true);
        events.push(`send_tx:${step}`);
        return jsonResp({ ok: true });
      }
      if (body.method === "EXPERIMENTAL_tx_status") {
        const step = events.filter((e) => e.startsWith("send_tx:")).length;
        events.push(`verify:${step}`);
        if (step === 2) storageRegistered = true;
        if (step === 3) tokBalance = "40000000000000000000";
        return jsonResp({ status: { SuccessValue: "" }, receipts_outcome: [{ outcome: { status: { SuccessValue: "" } } }] });
      }
      throw new Error(`Unexpected RPC call: ${body.method}`);
    }) as typeof fetch;

    try {
      const exec = new NearExecutor({
        accountId: floatId,
        privateKey: kp.toString(),
        rpcs: ["https://rpc-a.invalid", "https://rpc-b.invalid"],
      });
      const res = await exec.executeBuy(
        {
          chain: "near",
          tokenOut: "token.rhealab.near",
          amountInNative: "355000000000000000000000",
          amountInUsd: 1,
          expectedOut: "40000000000000000000",
          minAmountOut: "38000000000000000000",
          expectedOutUsd: 0.99,
          slippageBps: 150,
          refundableOverhead: { nativeAmount: "15000000000000000000000", nativeSymbol: "NEAR", usdEstimate: 0.04, description: "" },
          solverChainAddress: floatId,
          rawContext: {
            actions: [{ pool_id: 1 }],
            tokenStorageMin: "1250000000000000000000",
            amountInYocto: "355000000000000000000000",
            nearUsdPrice: 2.8,
          },
        },
        recipientW,
      );
      expect(res.deliveredAmount).toBe("40000000000000000000");
      expect(res.additionalTxHashes).toHaveLength(2);
      // Every tx MUST be confirmed sequentially on primary RPC (1-RPC fast finality) before next tx is sent!
      expect(events).toEqual([
        "send_tx:1", "verify:1",
        "send_tx:2", "verify:2",
        "send_tx:3", "verify:3",
      ]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("fetches multi-chain USD candles with SSRF validation, NEAR USD conversion, dedup/cache, and 429 fallback", async () => {
    resetMarketDataCaches();
    let nearCalls = 0;
    let geckoPoolCalls = 0;
    let geckoOhlcvCalls = 0;

    const mockFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.startsWith("https://api.unrealized.trade/api/token/token.rhealab.near/candles?tf=5m&limit=200")) {
        nearCalls += 1;
        return new Response(
          JSON.stringify({
            candles: [
              { t: 1796816700000, o: 0.01, h: 0.012, l: 0.009, c: 0.011, vNear: 50 },
              { t: 1796816400000, o: 0.009, h: 0.01, l: 0.008, c: 0.01, vNear: 25 },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes("/networks/base/tokens/0x940181a94a35a4569e4529a3cdfb74e38fd98631/pools?page=1")) {
        geckoPoolCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return new Response(
          JSON.stringify({
            data: [
              {
                attributes: { address: "0x6cdcb1c4a4d1c3c6d054b27ac5b77e89eafb971d" },
                relationships: {
                  base_token: { data: { id: "base_0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" } },
                  quote_token: { data: { id: "base_0x940181a94a35a4569e4529a3cdfb74e38fd98631" } },
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes("/networks/base/pools/0x6cdcb1c4a4d1c3c6d054b27ac5b77e89eafb971d/ohlcv/hour?aggregate=1&limit=200&currency=usd&token=quote")) {
        geckoOhlcvCalls += 1;
        return new Response(
          JSON.stringify({
            data: {
              attributes: {
                ohlcv_list: [
                  [1796817600, 0.31, 0.32, 0.30, 0.315, 1200],
                  [1796814000, 0.30, 0.31, 0.29, 0.31, 900],
                ],
              },
            },
          }),
          { status: 200 },
        );
      }
      if (u.includes("/networks/robinhood/")) {
        return new Response(JSON.stringify({ status: { error_code: 429 } }), { status: 429 });
      }
      throw new Error(`Unexpected mock URL: ${u}`);
    };

    // NEAR: converts priceNear -> USD and ms -> seconds, sorted ascending
    const nearRes = await fetchTokenCandles(
      { chain: "near", address: "token.rhealab.near", tf: "5m" },
      { fetchFn: mockFetch, getNativePriceFn: async () => 3.0 },
    );
    expect(nearRes.candles).toHaveLength(2);
    expect(nearRes.candles[0]!.t).toBe(1796816400);
    expect(nearRes.candles[0]!.o).toBeCloseTo(0.027, 10);
    expect(nearRes.candles[0]!.h).toBeCloseTo(0.03, 10);
    expect(nearRes.candles[0]!.l).toBeCloseTo(0.024, 10);
    expect(nearRes.candles[0]!.c).toBeCloseTo(0.03, 10);
    expect(nearRes.candles[0]!.v).toBeCloseTo(75, 10);
    expect(nearRes.candles[1]!.t).toBe(1796816700);
    expect(nearRes.candles[1]!.o).toBeCloseTo(0.03, 10);
    expect(nearRes.candles[1]!.h).toBeCloseTo(0.036, 10);
    expect(nearRes.candles[1]!.l).toBeCloseTo(0.027, 10);
    expect(nearRes.candles[1]!.c).toBeCloseTo(0.033, 10);
    expect(nearRes.candles[1]!.v).toBeCloseTo(150, 10);
    // 30s cache hit avoids repeat upstream fetch
    await fetchTokenCandles(
      { chain: "near", address: "token.rhealab.near", tf: "5m" },
      { fetchFn: mockFetch, getNativePriceFn: async () => 3.0 },
    );
    expect(nearCalls).toBe(1);

    // Base: concurrent callers deduplicate in-flight GeckoTerminal pool + OHLCV fetches, detects quote side, sorts ascending
    const [b1, b2] = await Promise.all([
      fetchTokenCandles({ chain: "base", address: "0x940181a94a35a4569e4529a3cdfb74e38fd98631", tf: "1h" }, { fetchFn: mockFetch }),
      fetchTokenCandles({ chain: "base", address: "0x940181a94a35a4569e4529a3cdfb74e38fd98631", tf: "1h" }, { fetchFn: mockFetch }),
    ]);
    expect(geckoPoolCalls).toBe(1);
    expect(geckoOhlcvCalls).toBe(1);
    expect(b1.candles.map((c) => c.t)).toEqual([1796814000, 1796817600]);
    expect(b2.candles).toEqual(b1.candles);

    // Graceful empty fallback on upstream 429 (never throws 500)
    const hoodRes = await fetchTokenCandles(
      { chain: "robinhood", address: "0x020bfc650a365f8bb26819deaabf3e21291018b4", tf: "5m" },
      { fetchFn: mockFetch },
    );
    expect(hoodRes).toEqual({
      chain: "robinhood",
      address: "0x020bfc650a365f8bb26819deaabf3e21291018b4",
      tf: "5m",
      candles: [],
    });

    // Seed offline catalog so HTTP /v1/candles test makes zero external network calls
    resetTokenCatalogCaches();
    await getLiveTokenCatalog(undefined, async () => new Response("{}", { status: 503 }));

    // HTTP endpoint validation rejects SSRF / path traversal / bad chain / bad tf with 400
    const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: "demo-123" });
    const { server } = createSolverServer({
      config,
      oneClickApiKey: "fake",
      demoModeOnly: true,
      settlement: {
        mode: "oneclick-far-http",
        getSolverFarId: () => "a".repeat(64),
        submitUserPayment: async () => ({ intentId: "i1", ackMs: 10 }),
        waitForFinality: async () => ({ intentId: "i1", status: "SUCCESS", settlementMs: 10, amountIn: "1", amountOut: "1" }),
        creditUserPrivateBalance: async () => ({ intentId: "c1", status: "SUCCESS", settlementMs: 10, amountIn: "1", amountOut: "1" }),
      },
      ledger: new FloatLedger(),
      demoGuard: new DemoGuard({ masterSecret: "s", inviteCodes: config.inviteCodes }),
      executors: {},
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      for (const badQuery of [
        "chain=ethereum&address=0x940181a94a35a4569e4529a3cdfb74e38fd98631",
        "chain=base&address=../../etc/passwd",
        "chain=base&address=0x1234/pools?evil=1",
        "chain=base&address=abc",
        "chain=base&address=0x940181a94a35a4569e4529a3cdfb74e38fd98631&tf=2h",
      ]) {
        const r = await fetch(`${base}/v1/candles?${badQuery}`);
        expect(r.status).toBe(400);
      }
      // Valid cached query returns 200 JSON matching exact contract
      const ok = await fetch(`${base}/v1/candles?chain=near&address=token.rhealab.near&tf=5m`);
      expect(ok.status).toBe(200);
      const okJson = (await ok.json()) as { chain: string; address: string; tf: string; candles: unknown[] };
      expect(okJson.chain).toBe("near");
      expect(okJson.address).toBe("token.rhealab.near");
      expect(okJson.tf).toBe("5m");
      expect(okJson.candles).toHaveLength(2);

      // Default tf=5m works when omitted
      const defTf = await fetch(`${base}/v1/candles?chain=near&address=token.rhealab.near`);
      expect(defTf.status).toBe(200);
      expect(((await defTf.json()) as { tf: string }).tf).toBe("5m");
    } finally {
      server.close();
      resetMarketDataCaches();
    }
  });

  it("serves /v1/tickers with 30s cache, in-flight dedup, and fallback when Binance is 451 geo-blocked", async () => {
    resetMarketDataCaches();
    let healthzCalls = 0;

    const mockFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.startsWith("https://api.binance.com/")) {
        return new Response("geo-blocked", { status: 451 });
      }
      if (u === "https://api.unrealized.trade/healthz") {
        healthzCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
        return new Response(
          JSON.stringify({
            status: {
              tickers: [
                { symbol: "NEAR", usd: 2.8, change24hPct: -5.5 },
                { symbol: "BTC", usd: 48600, change24hPct: 1.5 },
                { symbol: "ETH", usd: 1445, change24hPct: -0.8 },
              ],
              strip: {
                majors: [{ symbol: "SOL", usd: 60.7, change24hPct: 0.7 }],
              },
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected ticker fetch: ${u}`);
    };

    // Concurrent calls deduplicate in-flight requests
    const [t1, t2] = await Promise.all([
      fetchSpotTickers({ fetchFn: mockFetch }),
      fetchSpotTickers({ fetchFn: mockFetch }),
    ]);
    expect(healthzCalls).toBe(1);
    expect(t1).toEqual(t2);
    expect(t1.tickers).toEqual([
      { symbol: "NEAR", priceUsd: 2.8, change24hPct: -5.5 },
      { symbol: "SOL", priceUsd: 60.7, change24hPct: 0.7 },
      { symbol: "ETH", priceUsd: 1445, change24hPct: -0.8 },
      { symbol: "BTC", priceUsd: 48600, change24hPct: 1.5 },
    ]);

    // Subsequent call within 30s serves from cache (including via HTTP route GET /v1/tickers)
    const t3 = await fetchSpotTickers({ fetchFn: mockFetch });
    expect(healthzCalls).toBe(1);
    expect(t3.tickers).toHaveLength(4);

    const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: "demo-123" });
    const { server } = createSolverServer({
      config,
      oneClickApiKey: "fake",
      demoModeOnly: true,
      settlement: {
        mode: "oneclick-far-http",
        getSolverFarId: () => "a".repeat(64),
        submitUserPayment: async () => ({ intentId: "i1", ackMs: 10 }),
        waitForFinality: async () => ({ intentId: "i1", status: "SUCCESS", settlementMs: 10, amountIn: "1", amountOut: "1" }),
        creditUserPrivateBalance: async () => ({ intentId: "c1", status: "SUCCESS", settlementMs: 10, amountIn: "1", amountOut: "1" }),
      },
      ledger: new FloatLedger(),
      demoGuard: new DemoGuard({ masterSecret: "s", inviteCodes: config.inviteCodes }),
      executors: {},
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const res = await fetch(`${base}/v1/tickers`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { tickers: Array<{ symbol: string; priceUsd: number; change24hPct: number }> };
      expect(body.tickers).toEqual(t1.tickers);
    } finally {
      server.close();
    }

    // Total spot API outage falls back to getLiveNativeUsdPrice without throwing
    resetMarketDataCaches();
    const downFetch: typeof fetch = async () => new Response("error", { status: 503 });
    const fb = await fetchSpotTickers({
      fetchFn: downFetch,
      getNativePriceFn: async (a) => (a === "NEAR" ? 2.79 : a === "SOL" ? 60.5 : 1440),
    });
    expect(fb.tickers).toEqual([
      { symbol: "NEAR", priceUsd: 2.79, change24hPct: 0 },
      { symbol: "SOL", priceUsd: 60.5, change24hPct: 0 },
      { symbol: "ETH", priceUsd: 1440, change24hPct: 0 },
    ]);
    resetMarketDataCaches();
  });

  it("preserves last non-zero MarketStats and enforces 15s GeckoTerminal 429 backoff in getLiveTokenCatalog", async () => {
    resetTokenCatalogCaches();
    resetMarketDataCaches();
    let geckoMode: "ok" | "429" = "ok";
    let geckoCallsDuringBackoff = 0;

    const mockFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.includes("api.unrealized.trade/v1/trending")) {
        return new Response(
          JSON.stringify({ upsert: [{ id: "token.rhealab.near", symbol: "RHEA", priceUsd: 0.025, liquidityUsd: 600_000, vol24hUsd: 30_000, mcapUsd: 25_000_000 }] }),
          { status: 200 },
        );
      }
      if (u.includes("api.unrealized.trade/v1/token/")) {
        return new Response(JSON.stringify({ token: { id: "x", priceUsd: 0.001, liquidityUsd: 10_000, vol24hUsd: 500, mcapUsd: 100_000 } }), { status: 200 });
      }
      if (u.includes("api.jup.ag/tokens/v2/search")) {
        return new Response(
          JSON.stringify([
            { id: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", usdPrice: 0.2, liquidity: 3_000_000, mcap: 650_000_000 },
          ]),
          { status: 200 },
        );
      }
      if (u.includes("api.jup.ag/tokens/v2/toptraded")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (u.includes("api.geckoterminal.com/")) {
        if (geckoMode === "429") {
          geckoCallsDuringBackoff += 1;
          return new Response(JSON.stringify({ status: { error_code: 429 } }), { status: 429 });
        }
        if (u.includes("/trending_pools")) {
          return new Response(JSON.stringify({ data: [], included: [] }), { status: 200 });
        }
        if (u.includes("/tokens/0x940181a94a35a4569e4529a3cdfb74e38fd98631")) {
          return new Response(
            JSON.stringify({
              data: { attributes: { price_usd: "0.32", total_reserve_in_usd: "3100000", volume_usd: { h24: "1500000" }, market_cap_usd: "66000000" } },
            }),
            { status: 200 },
          );
        }
        if (u.includes("/tokens/0x020bfc650a365f8bb26819deaabf3e21291018b4")) {
          return new Response(
            JSON.stringify({
              data: { attributes: { price_usd: "0.047", total_reserve_in_usd: "500000", volume_usd: { h24: "120000" }, market_cap_usd: "46000000" } },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            data: { attributes: { price_usd: "0.01", total_reserve_in_usd: "100000", volume_usd: { h24: "20000" }, market_cap_usd: "1000000" } },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    try {
      // 1st fetch populates non-zero stats for AERO & CASHCAT
      const first = await getLiveTokenCatalog(undefined, mockFetch);
      const aero1 = first.find((t) => t.chain === "base" && t.symbol === "AERO")!;
      const cat1 = first.find((t) => t.chain === "robinhood" && t.symbol === "CASHCAT")!;
      expect(aero1.priceUsd).toBeCloseTo(0.32, 6);
      expect(cat1.priceUsd).toBeCloseTo(0.047, 6);

      // Expire 20s cache and simulate GeckoTerminal 429 storm
      geckoMode = "429";
      expireTokenCatalogCacheForTests();
      const second = await getLiveTokenCatalog(undefined, mockFetch);
      const aero2 = second.find((t) => t.chain === "base" && t.symbol === "AERO")!;
      const cat2 = second.find((t) => t.chain === "robinhood" && t.symbol === "CASHCAT")!;
      // Preserves last non-zero stats — never flashes ZERO_STATS!
      expect(aero2.priceUsd).toBeCloseTo(0.32, 6);
      expect(aero2.liquidityUsd).toBeCloseTo(3_100_000, 0);
      expect(cat2.priceUsd).toBeCloseTo(0.047, 6);

      // 3rd fetch inside 15s backoff window skips GeckoTerminal entirely while still preserving stats
      const callsBefore = geckoCallsDuringBackoff;
      expireTokenCatalogCacheForTests();
      const third = await getLiveTokenCatalog(undefined, mockFetch);
      expect(geckoCallsDuringBackoff).toBe(callsBefore);
      expect(third.find((t) => t.chain === "base" && t.symbol === "AERO")!.priceUsd).toBeCloseTo(0.32, 6);
    } finally {
      resetTokenCatalogCaches();
      resetMarketDataCaches();
    }
  });

  it("supports 4h and 1d candle timeframes (case-insensitive) and falls back NEAR 4h -> 1h on upstream rejection", async () => {
    resetMarketDataCaches();
    const seenUrls: string[] = [];

    expect(parseCandleTf("4H")).toBe("4h");
    expect(parseCandleTf("1D")).toBe("1d");

    const mockFetch: typeof fetch = async (input) => {
      const u = String(input);
      seenUrls.push(u);
      if (u.includes("/networks/base/tokens/0x940181a94a35a4569e4529a3cdfb74e38fd98631/pools?page=1")) {
        return new Response(
          JSON.stringify({
            data: [{ attributes: { address: "0x6cdcb1c4a4d1c3c6d054b27ac5b77e89eafb971d" }, relationships: { base_token: { data: { id: "base_0x940181a94a35a4569e4529a3cdfb74e38fd98631" } } } }],
          }),
          { status: 200 },
        );
      }
      if (u.includes("/ohlcv/hour?aggregate=4&limit=200&currency=usd&token=base")) {
        return new Response(
          JSON.stringify({ data: { attributes: { ohlcv_list: [[1796817600, 0.31, 0.33, 0.30, 0.32, 5000]] } } }),
          { status: 200 },
        );
      }
      if (u.includes("/ohlcv/day?aggregate=1&limit=200&currency=usd&token=base")) {
        return new Response(
          JSON.stringify({ data: { attributes: { ohlcv_list: [[1796774400, 0.29, 0.33, 0.28, 0.32, 200000]] } } }),
          { status: 200 },
        );
      }
      if (u.includes("/api/token/token.rhealab.near/candles?tf=4h&limit=200")) {
        return new Response(JSON.stringify({ error: "unsupported tf" }), { status: 400 });
      }
      if (u.includes("/api/token/token.rhealab.near/candles?tf=1h&limit=200")) {
        // Two 1h bars in the same 4h UTC bucket (1796817600 = 124779 * 14400) + one bar in next bucket
        return new Response(
          JSON.stringify({
            candles: [
              { t: 1796817600000, o: 0.01, h: 0.012, l: 0.009, c: 0.011, vNear: 100 },
              { t: 1796821200000, o: 0.011, h: 0.015, l: 0.008, c: 0.013, vNear: 250 },
              { t: 1796832000000, o: 0.013, h: 0.014, l: 0.012, c: 0.0125, vNear: 50 },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    try {
      const b4h = await fetchTokenCandles(
        { chain: "base", address: "0x940181a94a35a4569e4529a3cdfb74e38fd98631", tf: "4h" },
        { fetchFn: mockFetch },
      );
      expect(b4h.candles).toHaveLength(1);
      expect(b4h.candles[0]!.c).toBeCloseTo(0.32, 6);

      const b1d = await fetchTokenCandles(
        { chain: "base", address: "0x940181a94a35a4569e4529a3cdfb74e38fd98631", tf: "1d" },
        { fetchFn: mockFetch },
      );
      expect(b1d.candles).toHaveLength(1);
      expect(b1d.candles[0]!.v).toBeCloseTo(200000, 2);

      // NEAR 4h rejects -> fetches 1h and aggregates into proper 4h UTC buckets (open=first, high=max, low=min, close=last, v=sum)
      const n4h = await fetchTokenCandles(
        { chain: "near", address: "token.rhealab.near", tf: "4h" },
        { fetchFn: mockFetch, getNativePriceFn: async () => 2.8 },
      );
      expect(n4h.candles).toHaveLength(2);
      expect(n4h.candles[0]!.t).toBe(1796817600);
      expect(n4h.candles[0]!.o).toBeCloseTo(0.01 * 2.8, 8);
      expect(n4h.candles[0]!.h).toBeCloseTo(0.015 * 2.8, 8);
      expect(n4h.candles[0]!.l).toBeCloseTo(0.008 * 2.8, 8);
      expect(n4h.candles[0]!.c).toBeCloseTo(0.013 * 2.8, 8);
      expect(n4h.candles[0]!.v).toBeCloseTo(350 * 2.8, 8);
      expect(n4h.candles[1]!.t).toBe(1796832000);
      expect(n4h.candles[1]!.v).toBeCloseTo(50 * 2.8, 8);
      expect(seenUrls.some((u) => u.includes("tf=4h&limit=200"))).toBe(true);
      expect(seenUrls.some((u) => u.includes("tf=1h&limit=200"))).toBe(true);
    } finally {
      resetMarketDataCaches();
    }
  });

  it("serves /v1/token-insights with exact multi-chain schema, catalog guard, dedup/cache, and stale fallback", async () => {
    resetInsightsCaches();
    resetMarketDataCaches();
    let nearCalls = 0;

    const nearTok: CatalogToken = {
      chain: "near",
      address: "token.rhealab.near",
      symbol: "RHEA",
      name: "Rhea Finance",
      decimals: 18,
      priceUsd: 0.025,
      liquidityUsd: 670_000,
      vol24hUsd: 30_000,
      mcapUsd: 25_000_000,
      change5mPct: 0,
      change24hPct: 2.5,
      venue: "Rhea 24-Venue",
      verifiedPool: true,
    };
    const solTok: CatalogToken = {
      chain: "solana",
      address: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
      symbol: "JUP",
      name: "Jupiter",
      decimals: 6,
      priceUsd: 0.2,
      liquidityUsd: 3_400_000,
      vol24hUsd: 3_100_000,
      mcapUsd: 670_000_000,
      change5mPct: 0.1,
      change24hPct: 1.0,
      venue: "Jupiter",
      verifiedPool: true,
    };
    const baseTok: CatalogToken = {
      chain: "base",
      address: "0x940181a94a35a4569e4529a3cdfb74e38fd98631",
      symbol: "AERO",
      name: "Aerodrome",
      decimals: 18,
      priceUsd: 0.32,
      liquidityUsd: 3_100_000,
      vol24hUsd: 1_500_000,
      mcapUsd: 66_000_000,
      change5mPct: 0.5,
      change24hPct: 3.1,
      venue: "Aerodrome",
      verifiedPool: true,
    };

    const mockFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u === "https://api.unrealized.trade/api/token/token.rhealab.near") {
        nearCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
        return new Response(
          JSON.stringify({
            token: {
              id: "token.rhealab.near",
              symbol: "RHEA",
              name: "Rhea",
              decimals: 18,
              chainCreatedAtMs: 1746532308333,
              priceNear: 0.0089,
              priceUsd: 0.025,
              mcapUsd: 25_200_000,
              liquidityUsd: 672_000,
              holders: 17284,
              top10Pct: 34.6,
              sellablePct: 99.4,
              socials: { website: "https://rhea.finance", twitter: "@rhea_finance" },
              windows: {
                "5m": { changePct: -0.2 },
                "1h": { changePct: -1.3 },
                "4h": { changePct: -0.9 },
                "24h": { changePct: 2.96, volUsd: 30333, buyUsd: 17325, sellUsd: 13008, buys: 160, sells: 184, buyers: 17, sellers: 13 },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (u === "https://api.unrealized.trade/api/token/token.rhealab.near/trades?limit=40") {
        return new Response(
          JSON.stringify({
            trades: [
              {
                id: "tr1",
                txHash: "4PwHitV7W2ZRNY39boP7BoQpZUTNNQ2Uvv7kJQSNF3nD",
                trader: "lolr.near",
                side: "buy",
                tokenAmount: "400000000000000000000",
                priceNear: 0.0089,
                usd: 10,
                tsMs: 1796820765187,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.startsWith("https://api.jup.ag/tokens/v2/search?query=JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN")) {
        return new Response(
          JSON.stringify([
            {
              id: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
              symbol: "JUP",
              name: "Jupiter",
              usdPrice: 0.203,
              mcap: 674_000_000,
              liquidity: 3_450_000,
              holderCount: 835090,
              website: "https://jup.ag",
              twitter: "https://twitter.com/JupiterExchange",
              firstPool: { createdAt: "2024-01-29T17:33:29Z" },
              stats5m: { priceChange: 0.6 },
              stats1h: { priceChange: 2.8 },
              stats6h: { priceChange: 3.4 },
              stats24h: { priceChange: 1.03, buyVolume: 1_500_000, sellVolume: 1_600_000, numBuys: 30000, numSells: 29000, numTraders: 4900 },
              audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true },
            },
          ]),
          { status: 200 },
        );
      }
      if (u.includes("/networks/solana/tokens/JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN/pools?page=1")) {
        return new Response(
          JSON.stringify({ data: [{ attributes: { address: "C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg" }, relationships: { base_token: { data: { id: "solana_JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN" } } } }] }),
          { status: 200 },
        );
      }
      if (u.includes("/networks/solana/pools/C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg/trades?trade_volume_in_usd_greater_than=1")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "sol_tr_1",
                attributes: {
                  block_timestamp: "2026-12-09T12:48:04Z",
                  tx_hash: "2QR2omN7854xoxuZR6U3J7P3f5ez3BP8ps3pkZYMJiGErU4hcqPCSzBFYEy2Ec1Q3XnnZerViBJhJMH4xCC3Rhwe",
                  tx_from_address: "78XwCxCTgBZqEsbcaYYfSbaGsu8cqJhwA2qgHf5t3K6z",
                  kind: "sell",
                  from_token_address: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
                  to_token_address: "So11111111111111111111111111111111111111112",
                  from_token_amount: "265.88",
                  to_token_amount: "0.87",
                  price_from_in_usd: "0.2026",
                  price_to_in_usd: "61.9",
                  volume_in_usd: "53.86",
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes("/networks/base/tokens/0x940181a94a35a4569e4529a3cdfb74e38fd98631?include=top_pools")) {
        return new Response(
          JSON.stringify({
            data: { attributes: { symbol: "AERO", name: "Aerodrome", price_usd: "0.3205", market_cap_usd: "66226129", total_reserve_in_usd: "3155646", volume_usd: { h24: "1601803" } } },
            included: [
              {
                type: "pool",
                attributes: {
                  address: "0x6cdcb1c4a4d1c3c6d054b27ac5b77e89eafb971d",
                  pool_created_at: "2023-09-07T22:50:55Z",
                  price_change_percentage: { m5: "0.8", h1: "4.6", h6: "4.62", h24: "3.12" },
                  transactions: { h24: { buys: 637, sells: 825, buyers: 256, sellers: 355 } },
                  volume_usd: { h24: "212457" },
                },
                relationships: { base_token: { data: { id: "base_0x940181a94a35a4569e4529a3cdfb74e38fd98631" } } },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes("/networks/base/tokens/0x940181a94a35a4569e4529a3cdfb74e38fd98631/info")) {
        return new Response(
          JSON.stringify({
            data: {
              attributes: {
                websites: ["https://aerodrome.finance"],
                twitter_handle: "aerodromefi",
                telegram_handle: null,
                gt_verified: true,
                gt_score: 94.0,
                holders: { count: 730573 },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (u.includes("/networks/base/pools/0x6cdcb1c4a4d1c3c6d054b27ac5b77e89eafb971d/trades")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "base_tr_1",
                attributes: {
                  block_timestamp: "2026-12-09T12:52:12Z",
                  tx_hash: "0xa76dbd319f8dc31f6b216694e838314bd6b4b3f76b5ab69e1c4ebe0ff75df913",
                  tx_from_address: "0xadc466c00aa0b577d53adac200f517f039b85aaf",
                  kind: "buy",
                  from_token_address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
                  to_token_address: "0x940181a94a35a4569e4529a3cdfb74e38fd98631",
                  from_token_amount: "184.96",
                  to_token_amount: "579.18",
                  price_from_in_usd: "1.003",
                  price_to_in_usd: "0.3205",
                  volume_in_usd: "185.64",
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected insights URL: ${u}`);
    };

    try {
      // NEAR: concurrent dedup + exact schema + atomic tokenAmount conversion
      const [n1, n2] = await Promise.all([
        fetchTokenInsights(nearTok, { fetchFn: mockFetch }),
        fetchTokenInsights(nearTok, { fetchFn: mockFetch }),
      ]);
      expect(nearCalls).toBe(1);
      expect(n1).toEqual(n2);
      expect(n1.holders).toBe(17284);
      expect(n1.changes).toEqual({ m5: -0.2, h1: -1.3, h4: -0.9, h24: 2.96 });
      expect(n1.activity24h).toEqual({ buys: 160, sells: 184, buyVolUsd: 17325, sellVolUsd: 13008, buyers: 17, sellers: 13 });
      expect(n1.socials).toEqual({
        website: "https://rhea.finance/",
        twitter: "https://x.com/rhea_finance",
        explorerUrl: "https://nearblocks.io/token/token.rhealab.near",
      });
      expect(n1.recentTrades).toHaveLength(1);
      expect(n1.recentTrades[0]!.tokenAmount).toBeCloseTo(400, 6);
      expect(n1.recentTrades[0]!.priceUsd).toBeCloseTo(0.025, 6);
      expect(n1.security.passedCount).toBeGreaterThanOrEqual(4);
      expect(n1.security.watchCount).toBe(0);

      // Solana: Jupiter audit checks + GeckoTerminal trades
      const s1 = await fetchTokenInsights(solTok, { fetchFn: mockFetch });
      expect(s1.holders).toBe(835090);
      expect(s1.security.checks.some((c) => c.label === "Mint Authority" && c.status === "pass")).toBe(true);
      expect(s1.security.checks.some((c) => c.label === "Freeze Authority" && c.status === "pass")).toBe(true);
      expect(s1.recentTrades[0]!.side).toBe("sell");
      expect(s1.recentTrades[0]!.tokenAmount).toBeCloseTo(265.88, 2);

      // Base: GeckoTerminal token?include=top_pools + /info + /trades
      const b1 = await fetchTokenInsights(baseTok, { fetchFn: mockFetch });
      expect(b1.holders).toBe(730573);
      expect(b1.socials.website).toBe("https://aerodrome.finance/");
      expect(b1.socials.twitter).toBe("https://x.com/aerodromefi");
      expect(b1.activity24h.buys).toBe(637);
      expect(b1.activity24h.sells).toBe(825);
      expect(b1.recentTrades[0]!.side).toBe("buy");
      expect(b1.recentTrades[0]!.txUrl).toContain("https://basescan.org/tx/");

      // Seed offline token catalog so HTTP route tests never hit external network
      resetTokenCatalogCaches();
      await getLiveTokenCatalog(undefined, async () => new Response("{}", { status: 503 }));

      // HTTP /v1/token-insights: rejects SSRF with 400, rejects non-catalog address with 404, serves cached catalog token with 200
      const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: "demo-123" });
      const { server } = createSolverServer({
        config,
        oneClickApiKey: "fake",
        demoModeOnly: true,
        settlement: {
          mode: "oneclick-far-http",
          getSolverFarId: () => "a".repeat(64),
          submitUserPayment: async () => ({ intentId: "i1", ackMs: 10 }),
          waitForFinality: async () => ({ intentId: "i1", status: "SUCCESS", settlementMs: 10, amountIn: "1", amountOut: "1" }),
          creditUserPrivateBalance: async () => ({ intentId: "c1", status: "SUCCESS", settlementMs: 10, amountIn: "1", amountOut: "1" }),
        },
        ledger: new FloatLedger(),
        demoGuard: new DemoGuard({ masterSecret: "s", inviteCodes: config.inviteCodes }),
        executors: {},
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      try {
        const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const badAddr = await fetch(`${baseUrl}/v1/token-insights?chain=base&address=../../etc/passwd`);
        expect(badAddr.status).toBe(400);

        const nonCatalog = await fetch(`${baseUrl}/v1/token-insights?chain=base&address=0x1111111111111111111111111111111111111111`);
        expect(nonCatalog.status).toBe(404);

        const ok = await fetch(`${baseUrl}/v1/token-insights?chain=near&address=token.rhealab.near`);
        expect(ok.status).toBe(200);
        const okJson = (await ok.json()) as { symbol: string; holders: number; recentTrades: unknown[] };
        expect(okJson.symbol).toBe("RHEA");
        expect(okJson.holders).toBe(17284);
        expect(okJson.recentTrades).toHaveLength(1);
      } finally {
        server.close();
      }

      // Stale-cache fallback on upstream 429 preserves previous trades & re-stamps with 15s cooldown TTL
      expireInsightsCacheForTests();
      let retryCalls = 0;
      const rateLimitedFetch: typeof fetch = async () => {
        retryCalls += 1;
        return new Response("429", { status: 429 });
      };
      const nStale = await fetchTokenInsights(nearTok, { fetchFn: rateLimitedFetch });
      expect(nStale.holders).toBe(17284);
      expect(nStale.recentTrades).toHaveLength(1);
      const callsAfterFirstRetry = retryCalls;
      // Second immediate call hits the re-stamped 15s stale cooldown — zero upstream fan-out!
      const nStale2 = await fetchTokenInsights(nearTok, { fetchFn: rateLimitedFetch });
      expect(nStale2).toEqual(nStale);
      expect(retryCalls).toBe(callsAfterFirstRetry);

      // P1-1: Solana exact case-sensitive mint match — never falls back to another token's audit badge
      resetInsightsCaches();
      const spoofedSolTok: CatalogToken = { ...solTok, address: "FakeMint11111111111111111111111111111111111", symbol: "FAKE" };
      const jupMismatchFetch: typeof fetch = async (input) => {
        const u = String(input);
        if (u.startsWith("https://api.jup.ag/tokens/v2/search")) {
          return new Response(
            JSON.stringify([
              {
                id: "DifferentMint22222222222222222222222222222",
                symbol: "SAFE",
                audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true },
              },
            ]),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 404 });
      };
      const fakeIns = await fetchTokenInsights(spoofedSolTok, { fetchFn: jupMismatchFetch });
      expect(fakeIns.security.checks.some((c) => c.label === "Mint Authority")).toBe(false);
      expect(fakeIns.security.checks.some((c) => c.label === "Freeze Authority")).toBe(false);

      // P1-2: Shared GeckoTerminal 429 backoff prevents GeckoTerminal fan-out across insights/candles
      resetInsightsCaches();
      resetMarketDataCaches();
      noteGecko429();
      expect(isGeckoBackedOff()).toBe(true);
      let geckoHitsWhileBackedOff = 0;
      const countingFetch: typeof fetch = async (input) => {
        if (String(input).includes("geckoterminal.com")) geckoHitsWhileBackedOff += 1;
        return new Response("{}", { status: 200 });
      };
      await fetchTokenInsights(baseTok, { fetchFn: countingFetch });
      await fetchTokenCandles({ chain: "base", address: baseTok.address, tf: "5m" }, { fetchFn: countingFetch });
      expect(geckoHitsWhileBackedOff).toBe(0);

      // P1-3: EVM quote-side token uses quote_token_price_usd and never inherits base token's mcap/fdv/changes
      resetInsightsCaches();
      resetMarketDataCaches();
      const quoteTok: CatalogToken = {
        ...baseTok,
        address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        symbol: "QTOK",
        priceUsd: 1.0,
        mcapUsd: 5_000_000,
        change5mPct: 0.25,
        change24hPct: 1.5,
      };
      seedGeckoPoolCache("base", quoteTok.address, "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "quote");
      const quotePoolFetch: typeof fetch = async (input) => {
        const u = String(input);
        if (u.includes("?include=top_pools")) return new Response("not found", { status: 404 });
        if (u.includes("/info")) return new Response("not found", { status: 404 });
        if (u.includes("/pools/0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/trades")) {
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        }
        if (u.includes("/pools/0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")) {
          return new Response(
            JSON.stringify({
              data: {
                attributes: {
                  base_token_price_usd: "9999.99",
                  quote_token_price_usd: "1.42",
                  market_cap_usd: "999000000000",
                  fdv_usd: "999000000000",
                  reserve_in_usd: "400000",
                  price_change_percentage: { m5: "88.0", h1: "77.0", h6: "66.0", h24: "55.0" },
                  transactions: { h24: { buys: 10, sells: 5, buyers: 8, sellers: 4 } },
                  volume_usd: { h24: "15000" },
                },
              },
            }),
            { status: 200 },
          );
        }
        throw new Error(`Unexpected quote-side URL: ${u}`);
      };
      const qIns = await fetchTokenInsights(quoteTok, { fetchFn: quotePoolFetch });
      expect(qIns.priceUsd).toBeCloseTo(1.42, 6);
      expect(qIns.mcapUsd).toBe(5_000_000); // preserved from catalog, NOT base token's 999B!
      expect(qIns.changes).toEqual({ m5: 0.25, h1: 0, h4: 0, h24: 1.5 });
    } finally {
      resetInsightsCaches();
      resetMarketDataCaches();
      resetTokenCatalogCaches();
    }
  });

  it("supports multi-step partial sells (20% + 30% + 50%) on ledger + server and rejects 1 extra raw unit", async () => {
    resetTokenCatalogCaches();
    await getLiveTokenCatalog(undefined, async () => new Response("{}", { status: 503 }));

    const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: "demo-123" });
    const ledger = new FloatLedger();
    const demoGuard = new DemoGuard({ masterSecret: "s", inviteCodes: config.inviteCodes });
    const sess = demoGuard.authenticateInvite("demo-123");
    const walletW = Keypair.generate().publicKey.toBase58();
    const jupMint = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
    ledger.recordDelivery("solana", walletW, jupMint, 1_000_000n);

    let seq = 0;
    const preparedAmt = new Map<string, string>();
    const { server } = createSolverServer({
      config,
      oneClickApiKey: "fake",
      demoModeOnly: true,
      settlement: {
        mode: "oneclick-far-http",
        getSolverFarId: () => "a".repeat(64),
        submitUserPayment: async () => ({ intentId: "i1", ackMs: 10 }),
        waitForFinality: async () => ({ intentId: "i1", status: "SUCCESS", settlementMs: 10, amountIn: "1", amountOut: "1" }),
        creditUserPrivateBalance: async () => ({ intentId: `c_${seq}`, status: "SUCCESS", settlementMs: 10, amountIn: "1", amountOut: "1" }),
      },
      ledger,
      demoGuard,
      executors: {
        solana: {
          chain: "solana",
          getSolverAddress: () => "FloatPubkey1111111111111111111111111111111",
          getFloatBalance: async () => 1_000_000_000n,
          quoteBuy: async () => {
            throw new Error("unused");
          },
          executeBuy: async () => {
            throw new Error("unused");
          },
          prepareSell: async (req) => {
            preparedAmt.set(req.quoteId, req.amountIn);
            return {
              quoteId: req.quoteId,
              chain: "solana",
              expectedOut: "2000000",
              minAmountOut: "1900000",
              expectedOutUsd: Number(req.amountIn) / 1_000_000,
              solverChainAddress: "FloatPubkey1111111111111111111111111111111",
              expiresAtMs: Date.now() + 25_000,
              signingPayload: { kind: "solana-vtx", txBase64: "AA==" },
            };
          },
          submitSell: async (req) => {
            seq += 1;
            const amt = preparedAmt.get(req.quoteId)!;
            const remBefore = ledger.getDeliveredPosition("solana", walletW, jupMint);
            const isFull = BigInt(amt) >= remBefore;
            return {
              txHash: `sig_partial_${seq}`,
              walletAddressW: req.walletAddressW,
              tokenAddress: jupMint,
              soldAmount: amt,
              proceedsNative: "2000000",
              proceedsUsd: Number(amt) / 1_000_000,
              ...(isFull ? { rentReclaimedNative: "2039280" } : {}),
              explorerUrl: `https://solscan.io/tx/sig_partial_${seq}`,
              chainMs: 50,
              rpcChecks: [{ rpc: "a", ok: true }],
            };
          },
        },
      },
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const hdrs = { "content-type": "application/json", "x-demo-token": sess.sessionToken };

      const doSell = async (amountIn: string) => {
        const pRes = await fetch(`${base}/v1/sell-prepare`, {
          method: "POST",
          headers: hdrs,
          body: JSON.stringify({
            chain: "solana",
            tokenAddress: jupMint,
            amountIn,
            walletAddressW: walletW,
            slippageBps: 300,
            userFarId: sess.farAccountId,
          }),
        });
        if (!pRes.ok) return { prepStatus: pRes.status, err: (await pRes.json()) as { error: string } };
        const prep = (await pRes.json()) as { quoteId: string };
        const sRes = await fetch(`${base}/v1/sell-submit`, {
          method: "POST",
          headers: hdrs,
          body: JSON.stringify({
            quoteId: prep.quoteId,
            chain: "solana",
            walletAddressW: walletW,
            userFarId: sess.farAccountId,
            signedPayload: { kind: "solana-vtx", signedTxBase64: "AA==" },
          }),
        });
        return { prepStatus: 200, submitStatus: sRes.status, body: (await sRes.json()) as { traceSteps?: Array<{ step: string; label: string }> } };
      };

      // 1) Sell 20% (200_000) -> 800_000 remains, trace labeled partial (no ATA close)
      const s1 = await doSell("200000");
      expect(s1.submitStatus).toBe(200);
      expect(ledger.getDeliveredPosition("solana", walletW, jupMint)).toBe(800_000n);
      expect(s1.body?.traceSteps?.[0]?.label).toBe("Sold partial position from W -> Solver float");

      // 2) Sell 30% (300_000) -> 500_000 remains, trace labeled partial
      const s2 = await doSell("300000");
      expect(s2.submitStatus).toBe(200);
      expect(ledger.getDeliveredPosition("solana", walletW, jupMint)).toBe(500_000n);
      expect(s2.body?.traceSteps?.[0]?.label).toBe("Sold partial position from W -> Solver float");

      // 3) Attempting to sell 1 raw unit beyond remaining (500_001) rejects with closed-loop compliance guard
      const over = await doSell("500001");
      expect(over.prepStatus).toBe(400);
      expect(over.err?.error).toMatch(/Closed-loop compliance guard/);

      // 4) Sell final 50% (500_000) -> 0 remains, trace labeled 100% + ATA rent closed
      const s3 = await doSell("500000");
      expect(s3.submitStatus).toBe(200);
      expect(ledger.getDeliveredPosition("solana", walletW, jupMint)).toBe(0n);
      expect(s3.body?.traceSteps?.[0]?.label).toBe("Sold 100% from W -> Solver float + ATA rent closed");

      // 5) Selling 1 more raw unit after full close rejects cleanly
      const afterClose = await doSell("1");
      expect(afterClose.prepStatus).toBe(400);
      expect(afterClose.err?.error).toMatch(/Closed-loop compliance guard/);
    } finally {
      server.close();
      resetTokenCatalogCaches();
    }
  });

  it("SolanaExecutor omits CloseAccount & ATA rent on partial sells, includes both on 100% sells, and rejects excess balance", async () => {
    const floatKp = Keypair.generate();
    const wKp = Keypair.generate();
    const mint = Keypair.generate().publicKey;
    const wAta = getAssociatedTokenAddressSync(mint, wKp.publicKey, true, TOKEN_PROGRAM_ID);
    const dummyTargetProg = Keypair.generate().publicKey;
    const heldTokens = 1_000_000n;
    const ataRent = 2_039_280;
    const swapOutLamports = 5_000_000;
    const swapMinLamports = 4_800_000;

    // Real 165-byte SPL Token Account data layout with amount (u64 LE) at byte offset 64
    const ataData = Buffer.alloc(165);
    mint.toBuffer().copy(ataData, 0);
    wKp.publicKey.toBuffer().copy(ataData, 32);
    ataData.writeBigUInt64LE(heldTokens, 64);

    let lastExpectedPostFloat = 100_000_000 + swapOutLamports;
    const solRpcServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(typeof c === "string" ? Buffer.from(c) : (c as Buffer));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; method: string; params?: unknown[] };
      const sendOk = (result: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      };
      if (body.method === "getAccountInfo") {
        const pub = String(body.params?.[0] ?? "");
        if (pub === mint.toBase58()) {
          sendOk({ context: { slot: 1 }, value: { data: ["", "base64"], executable: false, lamports: 1_461_600, owner: TOKEN_PROGRAM_ID.toBase58(), rentEpoch: 0 } });
          return;
        }
        if (pub === wAta.toBase58()) {
          sendOk({ context: { slot: 1 }, value: { data: [ataData.toString("base64"), "base64"], executable: false, lamports: ataRent, owner: TOKEN_PROGRAM_ID.toBase58(), rentEpoch: 0 } });
          return;
        }
        sendOk({ context: { slot: 1 }, value: null });
        return;
      }
      if (body.method === "getBalance") {
        sendOk({ context: { slot: 1 }, value: 100_000_000 });
        return;
      }
      if (body.method === "simulateTransaction") {
        sendOk({
          context: { slot: 1 },
          value: {
            err: null,
            logs: [],
            accounts: [
              { lamports: lastExpectedPostFloat, data: ["", "base64"], owner: "11111111111111111111111111111111", executable: false, rentEpoch: 0 },
              { lamports: 0, data: ["", "base64"], owner: "11111111111111111111111111111111", executable: false, rentEpoch: 0 },
            ],
          },
        });
        return;
      }
      if (body.method === "sendTransaction") {
        sendOk("sig_sol_mock");
        return;
      }
      if (body.method === "getSignatureStatuses") {
        sendOk({ context: { slot: 2 }, value: [{ slot: 2, confirmations: 1, err: null, confirmationStatus: "confirmed" }] });
        return;
      }
      if (body.method === "getTransaction") {
        sendOk({
          slot: 2,
          version: 0,
          transaction: {
            signatures: ["sig_sol_mock"],
            message: {
              header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 0 },
              accountKeys: [floatKp.publicKey.toBase58(), wKp.publicKey.toBase58()],
              recentBlockhash: "11111111111111111111111111111111",
              instructions: [],
              addressTableLookups: [],
            },
          },
          meta: {
            err: null,
            fee: 20_000,
            preBalances: [100_000_000, 0],
            postBalances: [lastExpectedPostFloat, 0],
            innerInstructions: [],
            logMessages: [],
            preTokenBalances: [],
            postTokenBalances: [],
            loadedAddresses: { writable: [], readonly: [] },
          },
        });
        return;
      }
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: `Unexpected ${body.method}` } }));
    });
    await new Promise<void>((r) => solRpcServer.listen(0, "127.0.0.1", r));
    const solRpcUrl = `http://127.0.0.1:${(solRpcServer.address() as { port: number }).port}`;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u.startsWith(solRpcUrl)) {
        return origFetch(input as string, init);
      }
      if (u.startsWith("https://api.jup.ag/price/v3")) {
        return new Response(
          JSON.stringify({ So11111111111111111111111111111111111111112: { usdPrice: 60 } }),
          { status: 200 },
        );
      }
      if (u.startsWith("https://api.jup.ag/swap/v2/build")) {
        return new Response(
          JSON.stringify({
            outAmount: String(swapOutLamports),
            otherAmountThreshold: String(swapMinLamports),
            setupInstructions: [],
            swapInstruction: {
              programId: dummyTargetProg.toBase58(),
              accounts: [
                { pubkey: wKp.publicKey.toBase58(), isSigner: true, isWritable: true },
                { pubkey: wAta.toBase58(), isSigner: false, isWritable: true },
              ],
              data: Buffer.from([1, 2, 3, 4]).toString("base64"),
            },
            computeBudgetInstructions: [],
            blockhashWithMetadata: { blockhash: Array.from(new Uint8Array(32).fill(7)) },
            routePlan: [{ swapInfo: { label: "Pump.fun" } }],
          }),
          { status: 200 },
        );
      }
      if (u.includes("jito.wtf")) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" }), { status: 200 });
      }
      throw new Error(`Unexpected Solana test fetch: ${u}`);
    }) as typeof fetch;

    const hasCloseAccountIx = (txBase64: string): boolean => {
      const vtx = VersionedTransaction.deserialize(Buffer.from(txBase64, "base64"));
      const keys = vtx.message.staticAccountKeys;
      return vtx.message.compiledInstructions.some((ix) => {
        const prog = keys[ix.programIdIndex];
        return prog?.equals(TOKEN_PROGRAM_ID) && ix.data.length > 0 && ix.data[0] === 9;
      });
    };

    try {
      const exec = new SolanaExecutor({
        floatSecret: Array.from(floatKp.secretKey),
        rpcs: [solRpcUrl, solRpcUrl],
      });

      // 1) Excess amount > on-chain balance rejects cleanly
      await expect(
        exec.prepareSell({
          quoteId: "sq_excess",
          tokenAddress: mint.toBase58(),
          amountIn: "1000001",
          walletAddressW: wKp.publicKey.toBase58(),
          slippageBps: 300,
        }),
      ).rejects.toThrow(/Insufficient Solana on-chain token balance/);

      // 2) Partial sell (200_000 of 1_000_000): NO CloseAccount ix, NO ATA rent added, rentReclaimedNative omitted
      lastExpectedPostFloat = 100_000_000 + swapOutLamports - 20_000;
      const partialPrep = await exec.prepareSell({
        quoteId: "sq_partial",
        tokenAddress: mint.toBase58(),
        amountIn: "200000",
        walletAddressW: wKp.publicKey.toBase58(),
        slippageBps: 300,
      });
      expect(partialPrep.signingPayload.kind).toBe("solana-vtx");
      if (partialPrep.signingPayload.kind !== "solana-vtx") throw new Error("unexpected");
      expect(hasCloseAccountIx(partialPrep.signingPayload.txBase64)).toBe(false);
      expect(partialPrep.expectedOut).toBe(String(swapOutLamports));
      expect(partialPrep.minAmountOut).toBe(String(swapMinLamports));

      const partialTx = VersionedTransaction.deserialize(Buffer.from(partialPrep.signingPayload.txBase64, "base64"));
      partialTx.sign([wKp]);
      const partialSold = await exec.submitSell({
        quoteId: "sq_partial",
        chain: "solana",
        walletAddressW: wKp.publicKey.toBase58(),
        userFarId: "a".repeat(64),
        signedPayload: { kind: "solana-vtx", signedTxBase64: Buffer.from(partialTx.serialize()).toString("base64") },
      });
      expect(partialSold.rentReclaimedNative).toBeUndefined();

      // 3) Full 100% sell (1_000_000 of 1_000_000): INCLUDES CloseAccount ix + ATA rent reclaimed
      lastExpectedPostFloat = 100_000_000 + swapOutLamports + ataRent - 20_000;
      const fullPrep = await exec.prepareSell({
        quoteId: "sq_full",
        tokenAddress: mint.toBase58(),
        amountIn: "1000000",
        walletAddressW: wKp.publicKey.toBase58(),
        slippageBps: 300,
      });
      if (fullPrep.signingPayload.kind !== "solana-vtx") throw new Error("unexpected");
      expect(hasCloseAccountIx(fullPrep.signingPayload.txBase64)).toBe(true);
      expect(fullPrep.expectedOut).toBe(String(swapOutLamports + ataRent));
      expect(fullPrep.minAmountOut).toBe(String(swapMinLamports + ataRent));

      const fullTx = VersionedTransaction.deserialize(Buffer.from(fullPrep.signingPayload.txBase64, "base64"));
      fullTx.sign([wKp]);
      const fullSold = await exec.submitSell({
        quoteId: "sq_full",
        chain: "solana",
        walletAddressW: wKp.publicKey.toBase58(),
        userFarId: "a".repeat(64),
        signedPayload: { kind: "solana-vtx", signedTxBase64: Buffer.from(fullTx.serialize()).toString("base64") },
      });
      expect(fullSold.rentReclaimedNative).toBe(String(ataRent));
    } finally {
      globalThis.fetch = origFetch;
      solRpcServer.close();
    }
  });

  it("EvmExecutor never tops up in prepareSell; tops up in submitSell after sig check, deducts topUpWei from proceeds, and enforces cap & minOut bounds", async () => {
    const floatPriv = "0x" + "11".repeat(32);
    const wAccount = privateKeyToAccount(("0x" + "22".repeat(32)) as `0x${string}`);
    const attackerAccount = privateKeyToAccount(("0x" + "33".repeat(32)) as `0x${string}`);
    const wAddr = wAccount.address;
    const floatAddr = privateKeyToAccount(floatPriv as `0x${string}`).address;
    const tokenAddr = "0x940181a94a35a4569e4529a3cdfb74e38fd98631";
    const routerAddr = "0x3333333333333333333333333333333333333333";

    let wEthBalWei = 100_000_000_000_000n; // 0.0001 ETH (funded)
    let baseFeeWei = 10_000_000n; // 0.01 gwei
    let quoteMinOutWei = 480_000_000_000_000n; // 0.00048 ETH
    let quoteOutWei = 500_000_000_000_000n; // 0.00050 ETH
    const floatBalBeforeBlk = 1_000_000_000_000_000_000n;
    const sentTopUps: bigint[] = [];
    const sentSwapTxs: string[] = [];

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u === "https://api.unrealized.trade/healthz") {
        return new Response(JSON.stringify({ status: { nearUsd: 2.8, tickers: [{ symbol: "ETH", usd: 1500 }] } }), { status: 200 });
      }
      if (u === "https://api.relay.link/quote/v2") {
        return new Response(
          JSON.stringify({
            steps: [
              {
                id: "swap",
                // Include non-zero value to confirm requiredGasWei ignores s.value (cannot inflate top-up)
                items: [{ data: { to: routerAddr, value: "0", data: "0x1234", gas: "200000" } }],
              },
            ],
            details: { currencyOut: { amount: quoteOutWei.toString(), minimumAmount: quoteMinOutWei.toString() } },
          }),
          { status: 200 },
        );
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: unknown[] };
      const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
      if (body.method === "eth_call") {
        return ok("0x" + (1_000_000n).toString(16).padStart(64, "0"));
      }
      if (body.method === "eth_getTransactionCount") return ok("0x5");
      if (body.method === "eth_getBlockByNumber") return ok({ baseFeePerGas: `0x${baseFeeWei.toString(16)}` });
      if (body.method === "eth_maxPriorityFeePerGas") return ok("0x3b9aca0"); // 0.0625 gwei
      if (body.method === "eth_estimateGas") return ok("0x30d40"); // 200_000
      if (body.method === "eth_getBalance") {
        const who = String(body.params[0] ?? "").toLowerCase();
        const tag = String(body.params[1] ?? "latest");
        if (who === wAddr.toLowerCase()) return ok(`0x${wEthBalWei.toString(16)}`);
        if (who === floatAddr.toLowerCase()) {
          if (tag === "0xf") return ok(`0x${floatBalBeforeBlk.toString(16)}`);
          if (tag === "0x10") return ok(`0x${(floatBalBeforeBlk + quoteOutWei).toString(16)}`);
          return ok(`0x${floatBalBeforeBlk.toString(16)}`);
        }
        return ok("0x0");
      }
      if (body.method === "eth_sendRawTransaction") {
        const raw = String(body.params[0]) as `0x02${string}`;
        const parsed = parseTransaction(raw);
        if ((parsed.to ?? "").toLowerCase() === wAddr.toLowerCase()) {
          sentTopUps.push(parsed.value ?? 0n);
          wEthBalWei += parsed.value ?? 0n;
          return ok("0x" + "aa".repeat(32));
        }
        sentSwapTxs.push(raw);
        return ok("0x" + "bb".repeat(32));
      }
      if (body.method === "eth_getTransactionReceipt") {
        const hash = String(body.params[0]);
        return ok({ status: "0x1", blockNumber: hash === "0x" + "aa".repeat(32) ? "0x0e" : "0x10" });
      }
      throw new Error(`Unexpected EVM RPC: ${body.method}`);
    }) as typeof fetch;

    const signSteps = async (
      prep: Awaited<ReturnType<EvmExecutor["prepareSell"]>>,
      acct: ReturnType<typeof privateKeyToAccount>,
    ): Promise<string[]> => {
      if (prep.signingPayload.kind !== "evm-steps") throw new Error("unexpected");
      const out: string[] = [];
      for (const s of prep.signingPayload.steps) {
        out.push(
          await acct.signTransaction({
            type: "eip1559",
            chainId: prep.signingPayload.chainId,
            nonce: s.nonce,
            to: s.to as `0x${string}`,
            value: BigInt(s.value),
            data: s.data as `0x${string}`,
            gas: BigInt(s.gasLimit),
            maxFeePerGas: BigInt(s.maxFeePerGas),
            maxPriorityFeePerGas: BigInt(s.maxPriorityFeePerGas),
          }),
        );
      }
      return out;
    };

    try {
      const evm = new EvmExecutor({
        chain: "base",
        chainId: 8453,
        privateKeyHex: floatPriv,
        rpcs: ["https://base-a.invalid", "https://base-b.invalid"],
        dustWei: 22_000_000_000_000n,
      });

      // 1) Low-gas W: prepareSell MUST send ZERO top-up transactions (no prepare-loop ETH drain!)
      wEthBalWei = 1_000_000_000_000n;
      const p1 = await evm.prepareSell({ quoteId: "evm_q1", tokenAddress: tokenAddr, amountIn: "200000", walletAddressW: wAddr, slippageBps: 300 });
      expect(sentTopUps).toHaveLength(0);

      // 2) Forged signer in submitSell rejects BEFORE any top-up is sent!
      const forgedSigs = await signSteps(p1, attackerAccount);
      await expect(
        evm.submitSell({
          quoteId: "evm_q1",
          chain: "base",
          walletAddressW: wAddr,
          userFarId: "a".repeat(64),
          signedPayload: { kind: "evm-steps", signedTxsHex: forgedSigs },
        }),
      ).rejects.toThrow(/signer/);
      expect(sentTopUps).toHaveLength(0);

      // 3) Valid signed submitSell on low-gas W sends exact topUpWei AFTER sig check & deducts topUpWei from credited proceeds
      const p2 = await evm.prepareSell({ quoteId: "evm_q2", tokenAddress: tokenAddr, amountIn: "300000", walletAddressW: wAddr, slippageBps: 300 });
      expect(sentTopUps).toHaveLength(0);
      const validSigs2 = await signSteps(p2, wAccount);
      const sold2 = await evm.submitSell({
        quoteId: "evm_q2",
        chain: "base",
        walletAddressW: wAddr,
        userFarId: "a".repeat(64),
        signedPayload: { kind: "evm-steps", signedTxsHex: validSigs2 },
      });
      expect(sentTopUps).toHaveLength(1);
      expect(sentSwapTxs).toHaveLength(1);
      const topUpUsed = sentTopUps[0]!;
      expect(topUpUsed).toBeGreaterThan(0n);
      // Economic self-funding: proceedsNative === delta - topUpWei
      expect(BigInt(sold2.proceedsNative)).toBe(quoteOutWei - topUpUsed);

      // 4) Funded W -> submitSell sends ZERO top-up and credits full delta
      wEthBalWei = 100_000_000_000_000n;
      const p3 = await evm.prepareSell({ quoteId: "evm_q3", tokenAddress: tokenAddr, amountIn: "200000", walletAddressW: wAddr, slippageBps: 300 });
      const sold3 = await evm.submitSell({
        quoteId: "evm_q3",
        chain: "base",
        walletAddressW: wAddr,
        userFarId: "a".repeat(64),
        signedPayload: { kind: "evm-steps", signedTxsHex: await signSteps(p3, wAccount) },
      });
      expect(sentTopUps).toHaveLength(1);
      expect(BigInt(sold3.proceedsNative)).toBe(quoteOutWei);

      // 5) Shortfall >= minOutWei rejects cleanly in submitSell without broadcasting a top-up
      wEthBalWei = 0n;
      quoteOutWei = 10_000_000_000_000n;
      quoteMinOutWei = 9_000_000_000_000n;
      const p4 = await evm.prepareSell({ quoteId: "evm_q4", tokenAddress: tokenAddr, amountIn: "100000", walletAddressW: wAddr, slippageBps: 300 });
      await expect(
        evm.submitSell({
          quoteId: "evm_q4",
          chain: "base",
          walletAddressW: wAddr,
          userFarId: "a".repeat(64),
          signedPayload: { kind: "evm-steps", signedTxsHex: await signSteps(p4, wAccount) },
        }),
      ).rejects.toThrow(/exceeds guaranteed swap proceeds/);
      expect(sentTopUps).toHaveLength(1);

      // 6) Extreme gas spike requiring > 0.00025 ETH rejects cleanly in submitSell without broadcasting a top-up
      quoteOutWei = 500_000_000_000_000n;
      quoteMinOutWei = 480_000_000_000_000n;
      baseFeeWei = 2_000_000_000n; // 2 gwei -> > 0.00025 ETH cap
      const p5 = await evm.prepareSell({ quoteId: "evm_q5", tokenAddress: tokenAddr, amountIn: "300000", walletAddressW: wAddr, slippageBps: 300 });
      await expect(
        evm.submitSell({
          quoteId: "evm_q5",
          chain: "base",
          walletAddressW: wAddr,
          userFarId: "a".repeat(64),
          signedPayload: { kind: "evm-steps", signedTxsHex: await signSteps(p5, wAccount) },
        }),
      ).rejects.toThrow(/exceeds safety cap/);
      expect(sentTopUps).toHaveLength(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("NearExecutor validates live ft_balance_of and increments NEP-366 delegate nonces monotonically across partial sells", async () => {
    const floatKp = KeyPair.fromRandom("ed25519");
    const wWallet = deriveFreshWallet(new Uint8Array(32).fill(0x55), "near", 0);
    const wAccount = wWallet.address;
    const wPubStr = wWallet.publicKey;
    const floatId = "f".repeat(64);
    let wNearFloatBal = 1_000_000_000_000_000_000_000_000n;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u === "https://api.unrealized.trade/healthz") {
        return new Response(JSON.stringify({ status: { nearUsd: 2.8 } }), { status: 200 });
      }
      if (u.startsWith("https://router.intear.tech/route")) {
        const innerArgs = Buffer.from(JSON.stringify({ receiver_id: "v2.ref-finance.near", msg: JSON.stringify({ actions: [{ pool_id: 1 }] }) })).toString("base64");
        return new Response(
          JSON.stringify([
            {
              dex_id: "Rhea",
              estimated_amount: { amount_out: "200000000000000000000000" },
              worst_case_amount: { amount_out: "190000000000000000000000" },
              execution_instructions: [
                {
                  NearTransaction: {
                    receiver_id: "token.rhealab.near",
                    actions: [{ FunctionCall: { method_name: "ft_transfer_call", args: innerArgs } }],
                  },
                },
              ],
            },
          ]),
          { status: 200 },
        );
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: Record<string, unknown> };
      const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
      if (body.method === "block") return ok({ header: { hash: "11111111111111111111111111111111", height: 228_300_000 } });
      if (body.method === "query") {
        const p = body.params;
        if (p.request_type === "view_access_key") {
          // Deliberately return stale nonce 50 every time to verify monotonic delegate nonce tracking
          return ok({ nonce: "50" });
        }
        if (p.request_type === "call_function" && p.method_name === "ft_balance_of") {
          if (p.account_id === "wrap.near") {
            return ok({ result: [...Buffer.from(JSON.stringify(wNearFloatBal.toString()))] });
          }
          return ok({ result: [...Buffer.from(JSON.stringify("1000000"))] });
        }
      }
      if (body.method === "send_tx") {
        wNearFloatBal += 200_000_000_000_000_000_000_000n;
        return ok({ ok: true });
      }
      if (body.method === "EXPERIMENTAL_tx_status") {
        return ok({ status: { SuccessValue: "" }, receipts_outcome: [{ outcome: { status: { SuccessValue: "" } } }] });
      }
      throw new Error(`Unexpected NEAR RPC: ${body.method} (${u})`);
    }) as typeof fetch;

    try {
      const near = new NearExecutor({
        accountId: floatId,
        privateKey: floatKp.toString(),
        rpcs: ["https://near-a.invalid", "https://near-b.invalid"],
      });

      // Excess amount > live ft_balance_of(W) rejects
      await expect(
        near.prepareSell({
          quoteId: "nq_over",
          tokenAddress: "token.rhealab.near",
          amountIn: "1000001",
          walletAddressW: wAccount,
          walletPublicKeyW: wPubStr,
          slippageBps: 300,
        }),
      ).rejects.toThrow(/Insufficient NEAR on-chain token balance/);

      // Partial sell #1 gets nonce 51
      const p1 = await near.prepareSell({
        quoteId: "nq_1",
        tokenAddress: "token.rhealab.near",
        amountIn: "200000",
        walletAddressW: wAccount,
        walletPublicKeyW: wPubStr,
        slippageBps: 300,
      });
      expect(p1.signingPayload.kind).toBe("near-delegate");
      if (p1.signingPayload.kind !== "near-delegate") throw new Error("unexpected");
      expect(p1.signingPayload.nonce).toBe("51");

      // Sign & submit partial sell #1
      const sig1 = signNearDelegateAction(
        {
          senderId: wAccount,
          publicKey: wPubStr,
          nonce: BigInt(p1.signingPayload.nonce),
          maxBlockHeight: BigInt(p1.signingPayload.maxBlockHeight),
          receiverId: p1.signingPayload.receiverId,
          actions: p1.signingPayload.actions.map((a) => ({
            methodName: a.methodName,
            argsJson: a.argsJson,
            gas: BigInt(a.gas),
            deposit: BigInt(a.deposit),
          })),
        },
        wWallet.privateKey,
      );
      await near.submitSell({
        quoteId: "nq_1",
        chain: "near",
        walletAddressW: wAccount,
        userFarId: "a".repeat(64),
        signedPayload: {
          kind: "near-delegate",
          delegateActionBase64: sig1.delegateActionBase64,
          signature: sig1.signature,
        },
      });

      // Partial sell #2 gets nonce 52 even though RPC still returned stale nonce 50!
      const p2 = await near.prepareSell({
        quoteId: "nq_2",
        tokenAddress: "token.rhealab.near",
        amountIn: "300000",
        walletAddressW: wAccount,
        walletPublicKeyW: wPubStr,
        slippageBps: 300,
      });
      if (p2.signingPayload.kind !== "near-delegate") throw new Error("unexpected");
      expect(p2.signingPayload.nonce).toBe("52");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("uses fast 1-RPC primary finality and fails over to backup RPC ONLY when primary fails", async () => {
    const floatKp = KeyPair.fromRandom("ed25519");
    const wWallet = deriveFreshWallet(new Uint8Array(32).fill(0x77), "near", 0);
    const floatId = "e".repeat(64);
    let primaryDown = false;
    let primaryStatusHits = 0;
    let backupStatusHits = 0;
    let wNearFloatBal = 1_000_000_000_000_000_000_000_000n;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u === "https://api.unrealized.trade/healthz") {
        return new Response(JSON.stringify({ status: { nearUsd: 2.8 } }), { status: 200 });
      }
      if (u.startsWith("https://router.intear.tech/route")) {
        const innerArgs = Buffer.from(JSON.stringify({ receiver_id: "v2.ref-finance.near", msg: JSON.stringify({ actions: [{ pool_id: 1 }] }) })).toString("base64");
        return new Response(
          JSON.stringify([
            {
              dex_id: "Rhea",
              estimated_amount: { amount_out: "200000000000000000000000" },
              worst_case_amount: { amount_out: "190000000000000000000000" },
              execution_instructions: [
                {
                  NearTransaction: {
                    receiver_id: "token.rhealab.near",
                    actions: [{ FunctionCall: { method_name: "ft_transfer_call", args: innerArgs } }],
                  },
                },
              ],
            },
          ]),
          { status: 200 },
        );
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: Record<string, unknown> };
      const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
      if (body.method === "EXPERIMENTAL_tx_status") {
        if (u === "https://near-primary.invalid") {
          primaryStatusHits += 1;
          if (primaryDown) return new Response("unavailable", { status: 503 });
          return ok({ status: { SuccessValue: "" }, receipts_outcome: [{ outcome: { status: { SuccessValue: "" } } }] });
        }
        if (u === "https://near-backup.invalid") {
          backupStatusHits += 1;
          return ok({ status: { SuccessValue: "" }, receipts_outcome: [{ outcome: { status: { SuccessValue: "" } } }] });
        }
      }
      if (body.method === "block") return ok({ header: { hash: "11111111111111111111111111111111", height: 228_300_000 } });
      if (body.method === "query") {
        const p = body.params;
        if (p.request_type === "view_access_key") return ok({ nonce: "10" });
        if (p.request_type === "call_function" && p.method_name === "ft_balance_of") {
          if (p.account_id === "wrap.near") return ok({ result: [...Buffer.from(JSON.stringify(wNearFloatBal.toString()))] });
          return ok({ result: [...Buffer.from(JSON.stringify("1000000"))] });
        }
      }
      if (body.method === "send_tx") {
        wNearFloatBal += 200_000_000_000_000_000_000_000n;
        return ok({ ok: true });
      }
      throw new Error(`Unexpected RPC: ${body.method} (${u})`);
    }) as typeof fetch;

    try {
      const near = new NearExecutor({
        accountId: floatId,
        privateKey: floatKp.toString(),
        rpcs: ["https://near-primary.invalid", "https://near-backup.invalid"],
      });

      const runOneSell = async (qid: string) => {
        const prep = await near.prepareSell({
          quoteId: qid,
          tokenAddress: "token.rhealab.near",
          amountIn: "200000",
          walletAddressW: wWallet.address,
          walletPublicKeyW: wWallet.publicKey,
          slippageBps: 300,
        });
        if (prep.signingPayload.kind !== "near-delegate") throw new Error("unexpected");
        const sig = signNearDelegateAction(
          {
            senderId: wWallet.address,
            publicKey: wWallet.publicKey,
            nonce: BigInt(prep.signingPayload.nonce),
            maxBlockHeight: BigInt(prep.signingPayload.maxBlockHeight),
            receiverId: prep.signingPayload.receiverId,
            actions: prep.signingPayload.actions.map((a) => ({
              methodName: a.methodName,
              argsJson: a.argsJson,
              gas: BigInt(a.gas),
              deposit: BigInt(a.deposit),
            })),
          },
          wWallet.privateKey,
        );
        return near.submitSell({
          quoteId: qid,
          chain: "near",
          walletAddressW: wWallet.address,
          userFarId: "a".repeat(64),
          signedPayload: { kind: "near-delegate", delegateActionBase64: sig.delegateActionBase64, signature: sig.signature },
        });
      };

      // 1) Primary healthy -> 1 status call on primary, ZERO on backup
      const r1 = await runOneSell("fast_q1");
      expect(r1.rpcChecks).toEqual([{ rpc: "https://near-primary.invalid", ok: true }]);
      expect(primaryStatusHits).toBe(1);
      expect(backupStatusHits).toBe(0);

      // 2) Primary fails with 503 -> fails over IMMEDIATELY on first error (no retry burn on dead primary!)
      primaryDown = true;
      const r2 = await runOneSell("fast_q2");
      expect(r2.rpcChecks).toEqual([{ rpc: "https://near-backup.invalid", ok: true }]);
      expect(primaryStatusHits).toBe(2); // exactly 1 hit on primary before immediate failover!
      expect(backupStatusHits).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("retains last-good candles & trades through GeckoTerminal 429 while updating live price/volume from DexScreener", async () => {
    resetMarketDataCaches();
    resetInsightsCaches();
    let geckoRateLimited = false;
    const baseTok: CatalogToken = {
      chain: "base",
      address: "0x940181a94a35a4569e4529a3cdfb74e38fd98631",
      symbol: "AERO",
      name: "Aerodrome",
      decimals: 18,
      priceUsd: 0.30,
      liquidityUsd: 3_000_000,
      vol24hUsd: 1_000_000,
      mcapUsd: 60_000_000,
      change5mPct: 0,
      change24hPct: 0,
      venue: "Aerodrome",
      verifiedPool: true,
    };

    const mockFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.includes("api.geckoterminal.com")) {
        if (geckoRateLimited) return new Response("429", { status: 429 });
        if (u.includes("?include=top_pools")) {
          return new Response(
            JSON.stringify({
              data: { attributes: { symbol: "AERO", name: "Aerodrome", price_usd: "0.31", market_cap_usd: "62000000", total_reserve_in_usd: "3100000", volume_usd: { h24: "1200000" } } },
              included: [
                {
                  type: "pool",
                  attributes: {
                    address: "0x6cdcb1c4a4d1c3c6d054b27ac5b77e89eafb971d",
                    price_change_percentage: { m5: "0.5", h1: "1.2", h6: "2.3", h24: "3.4" },
                    transactions: { h24: { buys: 500, sells: 400, buyers: 200, sellers: 180 } },
                    volume_usd: { h24: "1200000" },
                  },
                  relationships: { base_token: { data: { id: "base_0x940181a94a35a4569e4529a3cdfb74e38fd98631" } } },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (u.includes("/info")) return new Response(JSON.stringify({ data: { attributes: { holders: { count: 700000 } } } }), { status: 200 });
        if (u.includes("/trades")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: "t_good_1",
                  attributes: {
                    block_timestamp: "2026-12-09T12:52:12Z",
                    tx_hash: "0x" + "ab".repeat(32),
                    tx_from_address: "0x1111111111111111111111111111111111111111",
                    kind: "buy",
                    from_token_address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
                    to_token_address: "0x940181a94a35a4569e4529a3cdfb74e38fd98631",
                    from_token_amount: "100",
                    to_token_amount: "320",
                    price_from_in_usd: "1",
                    price_to_in_usd: "0.31",
                    volume_in_usd: "100",
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (u.includes("/ohlcv/")) {
          return new Response(
            JSON.stringify({ data: { attributes: { ohlcv_list: [[1796817600, 0.30, 0.32, 0.29, 0.31, 5000]] } } }),
            { status: 200 },
          );
        }
      }
      if (u.startsWith("https://api.dexscreener.com/latest/dex/tokens/")) {
        return new Response(
          JSON.stringify({
            pairs: [
              {
                chainId: "base",
                pairAddress: "0x6cdcb1c4a4d1c3c6d054b27ac5b77e89eafb971d",
                baseToken: { address: "0x940181a94a35a4569e4529a3cdfb74e38fd98631" },
                priceUsd: "0.345",
                liquidity: { usd: 3_500_000 },
                marketCap: 69_000_000,
                volume: { h24: 1_800_000 },
                txns: { h24: { buys: 900, sells: 700 } },
                priceChange: { m5: 1.1, h1: 2.2, h6: 3.3, h24: 8.5 },
              },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    try {
      // Initial healthy fetch populates last-good insights, trades, and candles
      const ins1 = await fetchTokenInsights(baseTok, { fetchFn: mockFetch });
      const can1 = await fetchTokenCandles({ chain: "base", address: baseTok.address, tf: "5m" }, { fetchFn: mockFetch });
      expect(ins1.recentTrades).toHaveLength(1);
      expect(can1.candles).toHaveLength(1);

      // Now simulate GeckoTerminal 429 storm + expire fresh caches
      geckoRateLimited = true;
      expireCandleCacheForTests();
      expireInsightsCacheForTests();

      // Candles MUST retain last-good bar (never wiped to [])
      const can2 = await fetchTokenCandles({ chain: "base", address: baseTok.address, tf: "5m" }, { fetchFn: mockFetch });
      expect(can2.candles).toHaveLength(1);
      expect(can2.candles[0]!.c).toBeCloseTo(0.31, 6);

      // Insights MUST retain last-good trades while DexScreener updates live priceUsd/txns/volume
      const ins2 = await fetchTokenInsights(baseTok, { fetchFn: mockFetch });
      expect(ins2.recentTrades).toHaveLength(1);
      expect(ins2.recentTrades[0]!.id).toBe("t_good_1");
      expect(ins2.priceUsd).toBeCloseTo(0.345, 6);
      expect(ins2.activity24h.buys).toBe(900);
    } finally {
      resetMarketDataCaches();
      resetInsightsCaches();
    }
  });

  it("proxies CORS-safe token logos with strict SSRF/size/content-type guards and LRU cache", async () => {
    resetLogoProxyCache();
    let upstreamHits = 0;
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
    const tailscaleLookup = async () => [{ address: "100.100.10.5", family: 4 }];
    const mockFetch: typeof fetch = async (input) => {
      upstreamHits += 1;
      const u = String(input);
      if (u.includes("html.png")) return new Response("<html>nope</html>", { status: 200, headers: { "content-type": "text/html" } });
      if (u.includes("huge.png")) {
        return new Response(new Uint8Array(600_000), { status: 200, headers: { "content-type": "image/png" } });
      }
      return new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } });
    };

    try {
      // Reject non-HTTPS, localhost, IP literals, integer IP tricks, Tailscale/RFC1918 DNS
      for (const bad of [
        "http://cdn.example.com/a.png",
        "https://localhost/a.png",
        "https://foo.local/a.png",
        "https://127.0.0.1/a.png",
        "https://169.254.169.254/latest/meta-data",
        "https://10.0.0.1/a.png",
        "https://100.64.0.1/a.png",
        "https://[::1]/a.png",
        "https://2130706433/a.png",
      ]) {
        await expect(fetchProxiedLogo(bad, { fetchFn: mockFetch, lookupFn: publicLookup })).rejects.toThrow();
      }
      await expect(fetchProxiedLogo("https://ts-node.example.com/a.png", { fetchFn: mockFetch, lookupFn: tailscaleLookup })).rejects.toThrow(/rejected target URL/);
      await expect(fetchProxiedLogo("https://cdn.example.com/html.png", { fetchFn: mockFetch, lookupFn: publicLookup })).rejects.toThrow(/non-image/);
      await expect(fetchProxiedLogo("https://cdn.example.com/huge.png", { fetchFn: mockFetch, lookupFn: publicLookup })).rejects.toThrow(/size limit/);

      // Valid PNG succeeds and hits LRU cache on 2nd call
      const hitsBefore = upstreamHits;
      const ok1 = await fetchProxiedLogo("https://cdn.example.com/rhea.png", { fetchFn: mockFetch, lookupFn: publicLookup });
      const ok2 = await fetchProxiedLogo("https://cdn.example.com/rhea.png", { fetchFn: mockFetch, lookupFn: publicLookup });
      expect(ok1.contentType).toBe("image/png");
      expect(ok1.body.equals(pngBytes)).toBe(true);
      expect(ok2.body.equals(pngBytes)).toBe(true);
      expect(upstreamHits).toBe(hitsBefore + 1);

      // Seed offline catalog with RHEA having allowlisted icon URL https://cdn.example.com/rhea.png
      resetTokenCatalogCaches();
      await getLiveTokenCatalog(undefined, async (input) => {
        const u = String(input);
        if (u.includes("api.unrealized.trade/v1/trending")) {
          return new Response(
            JSON.stringify({
              upsert: [
                { id: "token.rhealab.near", symbol: "RHEA", priceUsd: 0.025, liquidityUsd: 600_000, vol24hUsd: 30_000, mcapUsd: 25_000_000, icon: "https://cdn.example.com/rhea.png" },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 503 });
      });

      // HTTP /v1/logo-proxy: 400 on SSRF syntax, 403 on non-catalog URL, 200 + CORS on allowlisted catalog logo
      const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: "demo-123" });
      const { server } = createSolverServer({
        config,
        oneClickApiKey: "fake",
        demoModeOnly: true,
        settlement: {
          mode: "oneclick-far-http",
          getSolverFarId: () => "a".repeat(64),
          submitUserPayment: async () => ({ intentId: "i1", ackMs: 10 }),
          waitForFinality: async () => ({ intentId: "i1", status: "SUCCESS", settlementMs: 10, amountIn: "1", amountOut: "1" }),
          creditUserPrivateBalance: async () => ({ intentId: "c1", status: "SUCCESS", settlementMs: 10, amountIn: "1", amountOut: "1" }),
        },
        ledger: new FloatLedger(),
        demoGuard: new DemoGuard({ masterSecret: "s", inviteCodes: config.inviteCodes }),
        executors: {},
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      try {
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const badRes = await fetch(`${base}/v1/logo-proxy?url=${encodeURIComponent("http://127.0.0.1/secret")}`);
        expect(badRes.status).toBe(400);

        const openProxyRes = await fetch(`${base}/v1/logo-proxy?url=${encodeURIComponent("https://evil.example.com/other.png")}`);
        expect(openProxyRes.status).toBe(403);

        const goodRes = await fetch(`${base}/v1/logo-proxy?url=${encodeURIComponent("https://cdn.example.com/rhea.png")}`);
        expect(goodRes.status).toBe(200);
        expect(goodRes.headers.get("access-control-allow-origin")).toBe("*");
        expect(goodRes.headers.get("cache-control")).toBe("public, max-age=86400, immutable");
        expect(goodRes.headers.get("content-type")).toBe("image/png");
        expect(Buffer.from(await goodRes.arrayBuffer()).equals(pngBytes)).toBe(true);
      } finally {
        server.close();
        resetTokenCatalogCaches();
      }
    } finally {
      resetLogoProxyCache();
    }
  });

  it("streams valid SSE snapshot frames on GET /v1/stream and cleans up cleanly on disconnect", async () => {
    resetTokenCatalogCaches();
    resetMarketDataCaches();
    resetInsightsCaches();

    // Seed offline catalog, candles, and insights so SSE stream test makes zero external calls
    const nearTok: CatalogToken = {
      chain: "near",
      address: "token.rhealab.near",
      symbol: "RHEA",
      name: "Rhea Finance",
      decimals: 18,
      priceUsd: 0.025,
      liquidityUsd: 670_000,
      vol24hUsd: 30_000,
      mcapUsd: 25_000_000,
      change5mPct: 0,
      change24hPct: 2,
      venue: "Rhea 24-Venue",
      verifiedPool: true,
    };
    await getLiveTokenCatalog(undefined, async () => new Response("{}", { status: 503 }));
    const mockFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.includes("/candles?")) {
        return new Response(JSON.stringify({ candles: [{ t: 1796816700000, o: 0.009, h: 0.01, l: 0.0085, c: 0.0095, vNear: 50 }] }), { status: 200 });
      }
      if (u.includes("/trades?")) {
        return new Response(
          JSON.stringify({
            trades: [{ id: "sse_t1", txHash: "TxHash1", trader: "a.near", side: "buy", tokenAmount: "100000000000000000000", priceNear: 0.0095, usd: 2.66, tsMs: 1796820765187 }],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ token: { id: "token.rhealab.near", priceNear: 0.0095, priceUsd: 0.0266, mcapUsd: 26_600_000, liquidityUsd: 670_000 } }), { status: 200 });
    };
    await fetchTokenCandles({ chain: "near", address: "token.rhealab.near", tf: "5m" }, { fetchFn: mockFetch, getNativePriceFn: async () => 2.8 });
    await fetchTokenInsights(nearTok, { fetchFn: mockFetch, getNativePriceFn: async () => 2.8 });

    const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: "demo-123" });
    const { server } = createSolverServer({
      config,
      oneClickApiKey: "fake",
      demoModeOnly: true,
      settlement: {
        mode: "oneclick-far-http",
        getSolverFarId: () => "a".repeat(64),
        submitUserPayment: async () => ({ intentId: "i1", ackMs: 10 }),
        waitForFinality: async () => ({ intentId: "i1", status: "SUCCESS", settlementMs: 10, amountIn: "1", amountOut: "1" }),
        creditUserPrivateBalance: async () => ({ intentId: "c1", status: "SUCCESS", settlementMs: 10, amountIn: "1", amountOut: "1" }),
      },
      ledger: new FloatLedger(),
      demoGuard: new DemoGuard({ masterSecret: "s", inviteCodes: config.inviteCodes }),
      executors: {},
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));

    const ac = new AbortController();
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      // Non-catalog address rejected with 404
      const miss = await fetch(`${base}/v1/stream?chain=base&address=0x1111111111111111111111111111111111111111`);
      expect(miss.status).toBe(404);

      const res = await fetch(`${base}/v1/stream?chain=near&address=token.rhealab.near&tf=5m`, { signal: ac.signal });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const reader = res.body!.getReader();
      let buf = "";
      while (!buf.includes("\n\n")) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += new TextDecoder().decode(value);
      }
      ac.abort();
      await reader.cancel().catch(() => {});

      expect(buf).toContain("event: snapshot\n");
      const dataLine = buf.split("\n").find((l) => l.startsWith("data: "));
      expect(dataLine).toBeTruthy();
      const parsed = JSON.parse(dataLine!.slice(6)) as { priceUsd: number; candle: { c: number } | null; trades: unknown[]; updatedAt: number };
      expect(parsed.priceUsd).toBeCloseTo(0.0266, 6);
      expect(parsed.candle?.c).toBeCloseTo(0.0266, 6);
      expect(parsed.trades).toHaveLength(1);
      expect(parsed.updatedAt).toBeGreaterThan(0);

      // Per-IP cap: 6 concurrent streams allowed from same IP, 7th returns 429
      const controllers: AbortController[] = [];
      try {
        for (let i = 0; i < 6; i++) {
          const c = new AbortController();
          controllers.push(c);
          const sr = await fetch(`${base}/v1/stream?chain=near&address=token.rhealab.near&tf=5m`, { signal: c.signal });
          expect(sr.status).toBe(200);
        }
        const seventh = await fetch(`${base}/v1/stream?chain=near&address=token.rhealab.near&tf=5m`);
        expect(seventh.status).toBe(429);
      } finally {
        for (const c of controllers) c.abort();
      }
    } finally {
      ac.abort();
      await new Promise<void>((r) => server.close(() => r()));
      resetTokenCatalogCaches();
      resetMarketDataCaches();
      resetInsightsCaches();
    }
  });

  it("Codex GraphQL parses getBars & getTokenEvents with raw Authorization, 5m/45s cache, 0 NEAR calls, allowCodex:false guard, and daily CU budget fallback", async () => {
    resetMarketDataCaches();
    resetInsightsCaches();
    resetCodexCaches();

    const baseAddr = "0x940181a94a35a4569e4529a3cdfb74e38fd98631";
    const solAddr = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
    const codexCalls: Array<{ auth: string | null; query: string; variables: Record<string, unknown> }> = [];
    let geckoFallbackCalls = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const u = String(input);
      if (u === "https://graph.codex.io/graphql") {
        const hdrs = new Headers(init?.headers);
        const body = JSON.parse(String(init?.body ?? "{}")) as { query: string; variables: Record<string, unknown> };
        codexCalls.push({ auth: hdrs.get("authorization"), query: body.query, variables: body.variables });
        if (body.query.includes("getBars")) {
          return new Response(
            JSON.stringify({
              data: {
                getBars: {
                  t: [1_775_000_300, 1_775_000_000],
                  o: [1.1, 1.0],
                  h: [1.2, 1.15],
                  l: [1.05, 0.95],
                  c: [1.18, 1.1],
                  volume: ["4200.5", "1800.25"],
                },
              },
            }),
            { status: 200 },
          );
        }
        if (body.query.includes("getTokenEvents")) {
          return new Response(
            JSON.stringify({
              data: {
                getTokenEvents: {
                  items: [
                    {
                      id: "ev-buy-1",
                      timestamp: 1_775_000_500,
                      transactionHash: "0xdeadbeef01",
                      maker: "0x1111111111111111111111111111111111111111",
                      eventDisplayType: "Buy",
                      token0Address: "0x4200000000000000000000000000000000000006",
                      token1Address: baseAddr,
                      token0SwapValueUsd: "235.9",
                      token1SwapValueUsd: "236.0",
                      data: { priceUsd: "1.18", priceUsdTotal: "236.0", amount0: "1", amount1: "200", amountNonLiquidityToken: "200" },
                    },
                    {
                      timestamp: 1_775_000_400,
                      transactionHash: "0xdeadbeef02",
                      maker: "0x2222222222222222222222222222222222222222",
                      eventDisplayType: "Sell",
                      token0Address: baseAddr,
                      token1Address: "0x4200000000000000000000000000000000000006",
                      token0SwapValueUsd: "115.0",
                      token1SwapValueUsd: "114.8",
                      data: { priceUsd: "1.15", priceUsdTotal: "-115.0", amount0: "100", amount1: "1", amountNonLiquidityToken: "-100" },
                    },
                  ],
                },
              },
            }),
            { status: 200 },
          );
        }
      }
      if (u.includes("api.unrealized.trade/api/token/token.rhealab.near/candles")) {
        return new Response(
          JSON.stringify({ candles: [{ t: 1_775_000_000_000, o: 0.01, h: 0.012, l: 0.009, c: 0.011, vNear: 100 }] }),
          { status: 200 },
        );
      }
      if (u.includes("api.geckoterminal.com/api/v2/networks/solana/tokens/") && u.includes("/pools")) {
        geckoFallbackCalls += 1;
        return new Response(
          JSON.stringify({
            data: [
              {
                attributes: { address: "SolPoolFallback111111111111111111111111111" },
                relationships: { base_token: { data: { id: `solana_${solAddr}` } } },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes("api.geckoterminal.com/api/v2/networks/solana/pools/SolPoolFallback111111111111111111111111111/ohlcv")) {
        geckoFallbackCalls += 1;
        return new Response(
          JSON.stringify({
            data: { attributes: { ohlcv_list: [[1_775_000_000, 0.5, 0.55, 0.48, 0.52, 9000]] } },
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 404 });
    };

    try {
      // 1) NEAR NEVER calls Codex (0 CUs)
      const nearBars = await fetchTokenCandles(
        { chain: "near", address: "token.rhealab.near", tf: "5m" },
        {
          fetchFn: mockFetch,
          getNativePriceFn: async () => 2.5,
          codexApiKey: "codex-raw-secret-key",
          codexMaxCallsPerDay: 2,
        },
      );
      expect(nearBars.candles).toHaveLength(1);
      expect(codexCalls).toHaveLength(0);
      expect(await fetchCodexCandles("near", "token.rhealab.near", "5m", { codexApiKey: "codex-raw-secret-key", fetchFn: mockFetch })).toBeNull();
      expect(await fetchCodexTokenTrades("near", "token.rhealab.near", 1, { codexApiKey: "codex-raw-secret-key", fetchFn: mockFetch })).toBeNull();

      // 2) allowCodex: false (boot pre-warm & 4s SSE ticks) NEVER calls Codex
      const noCodexBars = await fetchTokenCandles(
        { chain: "solana", address: solAddr, tf: "5m" },
        { fetchFn: mockFetch, codexApiKey: "codex-raw-secret-key", codexMaxCallsPerDay: 2, allowCodex: false },
      );
      expect(noCodexBars.candles).toHaveLength(1);
      expect(codexCalls).toHaveLength(0);
      expect(geckoFallbackCalls).toBe(2);

      // 3) Base getBars: raw Authorization header (NO "Bearer "), ascending sort, 5m cache + single-flight dedup (1 call total)
      const [b1, b2] = await Promise.all([
        fetchTokenCandles(
          { chain: "base", address: baseAddr, tf: "15m" },
          { fetchFn: mockFetch, codexApiKey: "codex-raw-secret-key", codexMaxCallsPerDay: 2 },
        ),
        fetchTokenCandles(
          { chain: "base", address: baseAddr, tf: "15m" },
          { fetchFn: mockFetch, codexApiKey: "codex-raw-secret-key", codexMaxCallsPerDay: 2 },
        ),
      ]);
      const b3 = await fetchTokenCandles(
        { chain: "base", address: baseAddr, tf: "15m" },
        { fetchFn: mockFetch, codexApiKey: "codex-raw-secret-key", codexMaxCallsPerDay: 2 },
      );
      expect(b1.candles).toHaveLength(2);
      expect(b1.candles[0]!.t).toBe(1_775_000_000);
      expect(b1.candles[1]!.t).toBe(1_775_000_300);
      expect(b1.candles[1]!.v).toBeCloseTo(4200.5, 4);
      expect(b2.candles).toEqual(b1.candles);
      expect(b3.candles).toEqual(b1.candles);
      expect(codexCalls).toHaveLength(1);
      expect(codexCalls[0]!.auth).toBe("codex-raw-secret-key");
      expect(codexCalls[0]!.query).toContain("symbolType: TOKEN");
      expect(codexCalls[0]!.query).toContain("removeEmptyBars: true");
      expect(codexCalls[0]!.query).toContain("countback: 200");
      expect(codexCalls[0]!.variables.symbol).toBe(`${baseAddr}:8453`);
      expect(codexCalls[0]!.variables.resolution).toBe("15");
      expect(codexCalls[0]!.variables.currencyCode).toBe("USD");

      // 4) Base getTokenEvents: parsed swaps, 45s cache hit -> only 1 upstream call (total Codex calls = 2 = daily cap)
      const t1 = await fetchCodexTokenTrades("base", baseAddr, 1.1, {
        codexApiKey: "codex-raw-secret-key",
        codexMaxCallsPerDay: 2,
        fetchFn: mockFetch,
      });
      const t2 = await fetchCodexTokenTrades("base", baseAddr, 1.1, {
        codexApiKey: "codex-raw-secret-key",
        codexMaxCallsPerDay: 2,
        fetchFn: mockFetch,
      });
      expect(t1).toHaveLength(2);
      expect(t1![0]!.side).toBe("buy");
      expect(t1![0]!.amountUsd).toBeCloseTo(236, 4);
      expect(t1![0]!.tokenAmount).toBeCloseTo(200, 4);
      expect(t1![0]!.txUrl).toBe("https://basescan.org/tx/0xdeadbeef01");
      expect(t1![1]!.side).toBe("sell");
      expect(t1![1]!.amountUsd).toBeCloseTo(115, 4);
      expect(t1![1]!.tokenAmount).toBeCloseTo(100, 4);
      expect(t2).toEqual(t1);
      expect(codexCalls).toHaveLength(2);
      expect(codexCalls[1]!.query).toContain("token0Address");
      expect(codexCalls[1]!.query).toContain("amountNonLiquidityToken");
      expect(codexCalls[1]!.query).not.toContain("amount0Shifted");
      expect(codexCalls[1]!.query).not.toContain("amount1Shifted");
      expect(getCodexBudgetState(2).remaining).toBe(0);

      // 5) Daily CU cap reached (2/2 used): new uncached tf MUST skip Codex and fall back cleanly to GeckoTerminal
      expireCandleCacheForTests();
      expireCodexCachesForTests();
      const cappedFallback = await fetchTokenCandles(
        { chain: "solana", address: solAddr, tf: "1h" },
        { fetchFn: mockFetch, codexApiKey: "codex-raw-secret-key", codexMaxCallsPerDay: 2 },
      );
      expect(cappedFallback.candles).toHaveLength(1);
      expect(cappedFallback.candles[0]!.c).toBeCloseTo(0.52, 6);
      expect(codexCalls).toHaveLength(2); // Zero extra Codex calls once daily cap is hit!
    } finally {
      resetCodexCaches();
      resetMarketDataCaches();
      resetInsightsCaches();
    }
  });

  it("FloatLedger HMAC-hashes deliveredPositions on disk (zero plaintext W) and migrates legacy plaintext keys on boot", () => {
    const dir = mkdtempSync(join(tmpdir(), "bf-ledger-hmac-"));
    const salt = "test-hmac-disk-salt-secret";
    const walletW = "0xAbCdEf0123456789AbCdEf0123456789AbCdEf01";
    const tokenAddr = "0x940181a94a35a4569e4529a3cdfb74e38fd98631";
    const legacyW = "LegacySolanaWallet1111111111111111111111111";
    const legacyTok = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";

    try {
      // 1) Write with diskSalt -> raw ledger-state.json MUST NOT contain plaintext walletW or tokenAddr
      const ledger1 = new FloatLedger({ persistDir: dir, diskSalt: salt });
      ledger1.recordDelivery("base", walletW, tokenAddr, 500_000n);
      expect(ledger1.verifyClosedLoopSell("base", walletW, tokenAddr, 200_000n)).toBe(true);

      const rawDisk1 = readFileSync(join(dir, "ledger-state.json"), "utf8");
      expect(rawDisk1.toLowerCase()).not.toContain(walletW.toLowerCase());
      expect(rawDisk1.toLowerCase()).not.toContain(tokenAddr.toLowerCase());

      // Reload with same salt -> position preserved identically & partial consume works
      const ledger2 = new FloatLedger({ persistDir: dir, diskSalt: salt });
      expect(ledger2.getDeliveredPosition("base", walletW, tokenAddr)).toBe(500_000n);
      expect(ledger2.consumeSellPosition("base", walletW, tokenAddr, 200_000n)).toBe(300_000n);
      expect(ledger2.verifyClosedLoopSell("base", walletW, tokenAddr, 300_000n)).toBe(true);
      expect(ledger2.verifyClosedLoopSell("base", walletW, tokenAddr, 300_001n)).toBe(false);

      // 2) Legacy plaintext migration on boot: write plaintext key -> reload with diskSalt -> re-keyed & scrubbed on disk
      const legacyDir = mkdtempSync(join(tmpdir(), "bf-ledger-legacy-"));
      try {
        atomicWriteJson(join(legacyDir, "ledger-state.json"), {
          deliveredPositions: {
            [`solana:${legacyW.toLowerCase()}:${legacyTok.toLowerCase()}`]: "750000",
          },
          consumedQuotes: [],
          consumedTxHashes: [],
          consumedDeposits: [],
        });

        const migrated = new FloatLedger({ persistDir: legacyDir, diskSalt: salt });
        expect(migrated.getDeliveredPosition("solana", legacyW, legacyTok)).toBe(750_000n);
        expect(migrated.verifyClosedLoopSell("solana", legacyW, legacyTok, 750_000n)).toBe(true);

        // Pre-migration backup saved once before scrubbing ledger-state.json
        const backupPath = join(legacyDir, "ledger-state.pre-hmac.bak.json");
        expect(existsSync(backupPath)).toBe(true);
        const rawBackup = readFileSync(backupPath, "utf8");
        expect(rawBackup.toLowerCase()).toContain(legacyW.toLowerCase());

        const rawAfterMigration = readFileSync(join(legacyDir, "ledger-state.json"), "utf8");
        expect(rawAfterMigration.toLowerCase()).not.toContain(legacyW.toLowerCase());
        expect(rawAfterMigration.toLowerCase()).not.toContain(legacyTok.toLowerCase());
      } finally {
        rmSync(legacyDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("POST /v1/demo/login supports browser-only clientFarAccountId (disposableRootHex === ''), binds & funds once, and refuses incognito double-funding", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bf-demo-browser-keys-"));
    const clientFarA = "a".repeat(64);
    const clientFarB = "b".repeat(64);
    const fundedCalls: Array<{ farId: string; units: bigint }> = [];

    const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: "vc-zero-custody" });
    const demoGuard = new DemoGuard({
      masterSecret: "demo-test-master",
      inviteCodes: config.inviteCodes,
      maxBudgetUsd: 10,
      maxSwapUsd: 2,
      stateDir: dir,
    });

    const fakeFaucet = {
      getSolverPrivateUsdcBalance: async () => 50_000_000n,
      creditUserPrivateBalance: async (farId: string, _asset: string, units: bigint) => {
        fundedCalls.push({ farId, units });
        return { intentId: "faucet_1", status: "SUCCESS", settlementMs: 5, amountIn: units.toString(), amountOut: units.toString() };
      },
    } as unknown as OneClickFarTransport;

    const { server } = createSolverServer({
      config,
      oneClickApiKey: "fake",
      demoModeOnly: true,
      demoInitialFundUsd: 4,
      demoFaucetTransport: fakeFaucet,
      settlement: {
        mode: "oneclick-far-http",
        getSolverFarId: () => "f".repeat(64),
        submitUserPayment: async () => ({ intentId: "i1", ackMs: 5 }),
        waitForFinality: async () => ({ intentId: "i1", status: "SUCCESS", settlementMs: 5, amountIn: "1", amountOut: "1" }),
        creditUserPrivateBalance: async () => ({ intentId: "c1", status: "SUCCESS", settlementMs: 5, amountIn: "1", amountOut: "1" }),
      },
      ledger: new FloatLedger(),
      demoGuard,
      executors: {},
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

      // 1) Malformed clientFarAccountId rejects with 400
      const bad = await fetch(`${base}/v1/demo/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ inviteCode: "vc-zero-custody", clientFarAccountId: "not-64-hex" }),
      });
      expect(bad.status).toBe(400);

      // 2) First browser login binds & funds clientFarA ONCE and returns disposableRootHex === ""
      const resA1 = await fetch(`${base}/v1/demo/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ inviteCode: "vc-zero-custody", clientFarAccountId: clientFarA }),
      });
      expect(resA1.status).toBe(200);
      const bodyA1 = (await resA1.json()) as {
        sessionToken: string;
        disposableRootHex: string;
        farAccountId: string;
        boundFarAccountId: string;
        remainingUsd: number;
        fundedNote: string;
      };
      expect(bodyA1.disposableRootHex).toBe("");
      expect(bodyA1.farAccountId).toBe(clientFarA);
      expect(bodyA1.boundFarAccountId).toBe(clientFarA);
      expect(bodyA1.remainingUsd).toBe(6);
      expect(bodyA1.fundedNote).toBe("funded-$4.00");
      expect(fundedCalls).toEqual([{ farId: clientFarA, units: 4_000_000n }]);

      // 3) Same browser re-login does NOT double-fund
      const resA2 = await fetch(`${base}/v1/demo/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ inviteCode: "vc-zero-custody", clientFarAccountId: clientFarA }),
      });
      expect(resA2.status).toBe(200);
      const bodyA2 = (await resA2.json()) as typeof bodyA1;
      expect(bodyA2.disposableRootHex).toBe("");
      expect(bodyA2.boundFarAccountId).toBe(clientFarA);
      expect(fundedCalls).toHaveLength(1);

      // 4) Second incognito browser (clientFarB) authenticates with remainingUsd === 0, exposes boundFarAccountId === clientFarA, and NEVER double-funds
      const resB = await fetch(`${base}/v1/demo/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ inviteCode: "vc-zero-custody", clientFarAccountId: clientFarB }),
      });
      expect(resB.status).toBe(200);
      const bodyB = (await resB.json()) as typeof bodyA1;
      expect(bodyB.disposableRootHex).toBe("");
      expect(bodyB.farAccountId).toBe(clientFarB);
      expect(bodyB.boundFarAccountId).toBe(clientFarA);
      expect(bodyB.remainingUsd).toBe(0);
      expect(bodyB.fundedNote).toBe("invite-already-bound");
      expect(fundedCalls).toHaveLength(1);

      // 5) Restarting DemoGuard from disk preserves boundFarAccountId and still blocks funding for clientFarB
      const restarted = new DemoGuard({
        masterSecret: "demo-test-master",
        inviteCodes: config.inviteCodes,
        maxBudgetUsd: 10,
        maxSwapUsd: 2,
        stateDir: dir,
      });
      const sessARestarted = restarted.authenticateInvite("vc-zero-custody", clientFarA);
      expect(sessARestarted.disposableRootHex).toBe("");
      expect(sessARestarted.boundFarAccountId).toBe(clientFarA);
      expect(sessARestarted.remainingUsd).toBe(6);

      const sessBRestarted = restarted.authenticateInvite("vc-zero-custody", clientFarB);
      expect(sessBRestarted.disposableRootHex).toBe("");
      expect(sessBRestarted.boundFarAccountId).toBe(clientFarA);
      expect(sessBRestarted.remainingUsd).toBe(0);
      expect(restarted.tryBeginFunding(sessBRestarted.inviteId, clientFarB)).toBe(false);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Codex failure triggers 60s circuit breaker + negative cache, and daily CU budget persists across restarts", async () => {
    const budgetDir = mkdtempSync(join(tmpdir(), "bf-codex-budget-"));
    resetCodexCaches();
    let upstreamHits = 0;
    let shouldFail = true;
    const hoodToken = "0x3333333333333333333333333333333333333333";

    const mockFetch: typeof fetch = async () => {
      upstreamHits += 1;
      if (shouldFail) {
        return new Response(JSON.stringify({ errors: [{ message: "upstream boom" }] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          data: {
            getBars: { t: [1_775_000_000], o: [10], h: [11], l: [9], c: [10.5], volume: ["500"] },
          },
        }),
        { status: 200 },
      );
    };

    try {
      initCodexBudgetPersistence(budgetDir);
      // 1) Failed GraphQL response triggers 60s backoff & negative cache (no CU burn storm)
      const r1 = await fetchCodexCandles("robinhood", hoodToken, "5m", {
        codexApiKey: "k",
        codexMaxCallsPerDay: 5,
        fetchFn: mockFetch,
      });
      expect(r1).toBeNull();
      expect(upstreamHits).toBe(1);
      expect(isCodexBackedOff()).toBe(true);

      // Immediate retry (same key or different token) consumes 0 upstream calls during 60s backoff
      const r2 = await fetchCodexCandles("robinhood", hoodToken, "5m", {
        codexApiKey: "k",
        codexMaxCallsPerDay: 5,
        fetchFn: mockFetch,
      });
      const r3 = await fetchCodexCandles("base", "0x4444444444444444444444444444444444444444", "5m", {
        codexApiKey: "k",
        codexMaxCallsPerDay: 5,
        fetchFn: mockFetch,
      });
      expect(r2).toBeNull();
      expect(r3).toBeNull();
      expect(upstreamHits).toBe(1);

      // 2) After backoff expires, a successful call increments persisted budget to 2/5
      shouldFail = false;
      expireCodexCachesForTests();
      const okBars = await fetchCodexCandles("robinhood", hoodToken, "5m", {
        codexApiKey: "k",
        codexMaxCallsPerDay: 5,
        fetchFn: mockFetch,
      });
      expect(okBars).toHaveLength(1);
      expect(upstreamHits).toBe(2);
      expect(getCodexBudgetState(5).usedToday).toBe(2);

      // 3) Simulate full container restart: reset in-memory state, reload from codex-budget.json -> 2/5 preserved!
      resetCodexCaches();
      expect(getCodexBudgetState(5).usedToday).toBe(0);
      initCodexBudgetPersistence(budgetDir);
      expect(getCodexBudgetState(5).usedToday).toBe(2);
      expect(getCodexBudgetState(5).remaining).toBe(3);
    } finally {
      resetCodexCaches();
      rmSync(budgetDir, { recursive: true, force: true });
    }
  });

  it("DemoGuard preserves pre-existing funded legacy invites even when browser sends clientFarAccountId", () => {
    const dir = mkdtempSync(join(tmpdir(), "bf-legacy-funded-"));
    try {
      // Simulate pre-deploy state: founder's vcCode was funded ($4) under legacy server-derived root (no boundFarAccountId)
      const g1 = new DemoGuard({
        masterSecret: "legacy-secret",
        inviteCodes: ["vc-legacy-funded", "vc-brand-new"],
        maxBudgetUsd: 10,
        maxSwapUsd: 2,
        stateDir: dir,
      });
      const legacyOrig = g1.authenticateInvite("vc-legacy-funded");
      expect(legacyOrig.disposableRootHex.length).toBe(128);
      expect(g1.tryBeginFunding(legacyOrig.inviteId)).toBe(true);
      g1.finishFunding(legacyOrig.inviteId, 4, true);

      // Simulate restart after deploying browser-only demo keys:
      const g2 = new DemoGuard({
        masterSecret: "legacy-secret",
        inviteCodes: ["vc-legacy-funded", "vc-brand-new"],
        maxBudgetUsd: 10,
        maxSwapUsd: 2,
        stateDir: dir,
      });
      const browserClientId = "c".repeat(64);

      // 1) Already-funded legacy invite MUST preserve its existing server-derived root & farAccountId (NOT orphaned!)
      const preserved = g2.authenticateInvite("vc-legacy-funded", browserClientId);
      expect(preserved.disposableRootHex).toBe(legacyOrig.disposableRootHex);
      expect(preserved.farAccountId).toBe(legacyOrig.farAccountId);
      expect(preserved.boundFarAccountId).toBeUndefined();
      expect(g2.tryBeginFunding(preserved.inviteId, preserved.farAccountId)).toBe(false);

      // 2) Brand-new unfunded invite binds strictly to clientFarAccountId with disposableRootHex === ""
      const fresh = g2.authenticateInvite("vc-brand-new", browserClientId);
      expect(fresh.disposableRootHex).toBe("");
      expect(fresh.farAccountId).toBe(browserClientId);
      expect(fresh.boundFarAccountId).toBe(browserClientId);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("SolanaExecutor retries tighter Jupiter tiers when compiled V0 tx exceeds 1232 bytes on sell & buy, falls back to skipping optional ATA close, and fails fast if all tiers oversize", async () => {
    const floatKp = Keypair.generate();
    const wKp = Keypair.generate();
    const mint = Keypair.generate().publicKey;
    const dummyTargetProg = Keypair.generate().publicKey;
    const wAta = getAssociatedTokenAddressSync(mint, wKp.publicKey, true, TOKEN_PROGRAM_ID);
    const ataRent = 2_039_280;
    const swapOutLamports = 50_000_000;
    const swapMinLamports = 48_000_000;
    const heldTokens = 1_000_000n;
    const boughtTokens = 500_000n;

    const makeAtaData = (bal: bigint) => {
      const buf = Buffer.alloc(165);
      mint.toBuffer().copy(buf, 0);
      wKp.publicKey.toBuffer().copy(buf, 32);
      buf.writeBigUInt64LE(bal, 64);
      return buf;
    };

    let mode: "sell_tier2_fits" | "buy_tier3_fits" | "sell_skip_post_fits" | "all_oversized" = "sell_tier2_fits";
    let wAtaExists = true;
    let wAtaBal = heldTokens;
    let lastExpectedPostFloat = 100_000_000 + swapOutLamports + ataRent - 20_000;
    let simulateCalls = 0;
    const jupBuildQueries: string[] = [];

    const solRpcServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(typeof c === "string" ? Buffer.from(c) : (c as Buffer));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; method: string; params?: unknown[] };
      const sendOk = (result: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      };
      if (body.method === "getAccountInfo") {
        const pub = String(body.params?.[0] ?? "");
        if (pub === mint.toBase58()) {
          sendOk({ context: { slot: 1 }, value: { data: ["", "base64"], executable: false, lamports: 1_461_600, owner: TOKEN_PROGRAM_ID.toBase58(), rentEpoch: 0 } });
          return;
        }
        if (pub === wAta.toBase58()) {
          if (!wAtaExists) {
            sendOk({ context: { slot: 1 }, value: null });
            return;
          }
          sendOk({ context: { slot: 1 }, value: { data: [makeAtaData(wAtaBal).toString("base64"), "base64"], executable: false, lamports: ataRent, owner: TOKEN_PROGRAM_ID.toBase58(), rentEpoch: 0 } });
          return;
        }
        sendOk({ context: { slot: 1 }, value: null });
        return;
      }
      if (body.method === "getBalance") {
        sendOk({ context: { slot: 1 }, value: 100_000_000 });
        return;
      }
      if (body.method === "simulateTransaction") {
        simulateCalls += 1;
        const b64 = String(body.params?.[0] ?? "");
        const rawBytes = Buffer.from(b64, "base64").length;
        if (rawBytes > 1232) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              error: { code: -32602, message: `base64 encoded data too large: ${b64.length} bytes (max: encoded/raw 1644/1232)` },
            }),
          );
          return;
        }
        sendOk({
          context: { slot: 1 },
          value: {
            err: null,
            logs: [],
            accounts: [
              { lamports: lastExpectedPostFloat, data: ["", "base64"], owner: "11111111111111111111111111111111", executable: false, rentEpoch: 0 },
              { lamports: 0, data: ["", "base64"], owner: "11111111111111111111111111111111", executable: false, rentEpoch: 0 },
            ],
          },
        });
        return;
      }
      if (body.method === "sendTransaction") {
        if (mode === "buy_tier3_fits") {
          wAtaExists = true;
          wAtaBal = boughtTokens;
        }
        sendOk("sig_sol_size_fix");
        return;
      }
      if (body.method === "getSignatureStatuses") {
        sendOk({ context: { slot: 2 }, value: [{ slot: 2, confirmations: 1, err: null, confirmationStatus: "confirmed" }] });
        return;
      }
      if (body.method === "getTransaction") {
        sendOk({
          slot: 2,
          version: 0,
          transaction: {
            signatures: ["sig_sol_size_fix"],
            message: {
              header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 0 },
              accountKeys: [floatKp.publicKey.toBase58(), wKp.publicKey.toBase58()],
              recentBlockhash: "11111111111111111111111111111111",
              instructions: [],
              addressTableLookups: [],
            },
          },
          meta: {
            err: null,
            fee: 20_000,
            preBalances: [100_000_000, 0],
            postBalances: [lastExpectedPostFloat, 0],
            innerInstructions: [],
            logMessages: [],
            preTokenBalances: [],
            postTokenBalances: [],
            loadedAddresses: { writable: [], readonly: [] },
          },
        });
        return;
      }
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: `Unexpected ${body.method}` } }));
    });
    await new Promise<void>((r) => solRpcServer.listen(0, "127.0.0.1", r));
    const solRpcUrl = `http://127.0.0.1:${(solRpcServer.address() as { port: number }).port}`;

    // Build a deterministic JupBuildBody whose compiled V0 tx has controllable raw byte size
    const makeJupBuild = (dataBytes: number, isBuy: boolean) => ({
      outAmount: String(isBuy ? boughtTokens : swapOutLamports),
      otherAmountThreshold: String(isBuy ? boughtTokens - 10_000n : swapMinLamports),
      setupInstructions: [],
      swapInstruction: {
        programId: dummyTargetProg.toBase58(),
        accounts: isBuy
          ? [
              { pubkey: floatKp.publicKey.toBase58(), isSigner: true, isWritable: true },
              { pubkey: wAta.toBase58(), isSigner: false, isWritable: true },
            ]
          : [
              { pubkey: wKp.publicKey.toBase58(), isSigner: true, isWritable: true },
              { pubkey: wAta.toBase58(), isSigner: false, isWritable: true },
            ],
        data: Buffer.alloc(dataBytes, 1).toString("base64"),
      },
      computeBudgetInstructions: [],
      blockhashWithMetadata: { blockhash: Array.from(new Uint8Array(32).fill(7)) },
      routePlan: [{ swapInfo: { label: "Meteora" } }],
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u.startsWith(solRpcUrl)) return origFetch(input as string, init);
      if (u.startsWith("https://api.jup.ag/price/v3")) {
        return new Response(JSON.stringify({ So11111111111111111111111111111111111111112: { usdPrice: 60 } }), { status: 200 });
      }
      if (u.startsWith("https://api.jup.ag/swap/v2/build")) {
        const parsed = new URL(u);
        const maxAccounts = parsed.searchParams.get("maxAccounts") ?? "";
        const direct = parsed.searchParams.get("onlyDirectRoutes") ?? "";
        jupBuildQueries.push(`${maxAccounts}:${direct}`);

        if (mode === "sell_tier2_fits") {
          // Tier 1 (max40) -> 1245B raw (1660B base64) with CloseAccount (> 1232); Tier 2 (max30) -> compact <= 1232B
          const pad = maxAccounts === "40" || maxAccounts === "44" ? 850 : 200;
          return new Response(JSON.stringify(makeJupBuild(pad, false)), { status: 200 });
        }
        if (mode === "buy_tier3_fits") {
          // Tier 1 (max40) -> oversized (> 1232); Tier 2 (max30) -> No routes found; Tier 3 (max24 direct) -> fits
          if (maxAccounts === "40" || maxAccounts === "44") {
            return new Response(JSON.stringify(makeJupBuild(845, true)), { status: 200 });
          }
          if (maxAccounts === "30") {
            return new Response(JSON.stringify({ error: "No routes found" }), { status: 400 });
          }
          return new Response(JSON.stringify(makeJupBuild(200, true)), { status: 200 });
        }
        if (mode === "sell_skip_post_fits") {
          // Every tier compiles to 1245B WITH CloseAccount, but ~1205B WITHOUT CloseAccount (<= 1232B)
          return new Response(JSON.stringify(makeJupBuild(850, false)), { status: 200 });
        }
        // all_oversized: even without optional post, exceeds 1232 bytes on every tier
        return new Response(JSON.stringify(makeJupBuild(1050, false)), { status: 200 });
      }
      if (u.includes("jito.wtf")) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${u}`);
    }) as typeof fetch;

    const hasCloseAccountIx = (txBase64: string): boolean => {
      const vtx = VersionedTransaction.deserialize(Buffer.from(txBase64, "base64"));
      const keys = vtx.message.staticAccountKeys;
      return vtx.message.compiledInstructions.some((ix) => {
        const prog = keys[ix.programIdIndex];
        return prog?.equals(TOKEN_PROGRAM_ID) && ix.data.length > 0 && ix.data[0] === 9;
      });
    };

    try {
      const exec = new SolanaExecutor({
        floatSecret: Array.from(floatKp.secretKey),
        rpcs: [solRpcUrl, solRpcUrl],
      });

      // 1) Sell: Tier 1 compiles > 1232B -> retries Tier 2 (maxAccounts=30) -> fits <= 1232B WITH CloseAccount & rent
      mode = "sell_tier2_fits";
      jupBuildQueries.length = 0;
      simulateCalls = 0;
      const sellRes = await exec.prepareSell({
        quoteId: "sq_size_retry",
        tokenAddress: mint.toBase58(),
        amountIn: String(heldTokens),
        walletAddressW: wKp.publicKey.toBase58(),
        slippageBps: 300,
      });
      if (sellRes.signingPayload.kind !== "solana-vtx") throw new Error("unexpected payload");
      expect(Buffer.from(sellRes.signingPayload.txBase64, "base64").length).toBeLessThanOrEqual(1232);
      expect(jupBuildQueries).toEqual(["40:", "30:"]);
      expect(simulateCalls).toBe(1);
      expect(hasCloseAccountIx(sellRes.signingPayload.txBase64)).toBe(true);
      expect(sellRes.expectedOut).toBe(String(swapOutLamports + ataRent));

      // 2) Buy: Tier 1 oversized -> Tier 2 No routes found -> Tier 3 (max24 + onlyDirectRoutes=true) succeeds
      mode = "buy_tier3_fits";
      wAtaExists = false;
      wAtaBal = 0n;
      jupBuildQueries.length = 0;
      simulateCalls = 0;
      const buyRes = await exec.executeBuy(
        {
          chain: "solana",
          tokenOut: mint.toBase58(),
          amountInNative: "10000000",
          amountInUsd: 1,
          expectedOut: String(boughtTokens),
          minAmountOut: String(boughtTokens - 10_000n),
          expectedOutUsd: 0.99,
          slippageBps: 350,
          refundableOverhead: { nativeAmount: String(ataRent), nativeSymbol: "SOL", usdEstimate: 0.12, description: "" },
          solverChainAddress: floatKp.publicKey.toBase58(),
          rawContext: { amountLamports: "10000000", slippageBps: 350, solUsd: 60 },
        },
        wKp.publicKey.toBase58(),
      );
      expect(buyRes.deliveredAmount).toBe(String(boughtTokens));
      expect(jupBuildQueries).toEqual(["40:", "30:", "24:true"]);
      expect(simulateCalls).toBe(1);

      // 3) Full sell where even Tier 4 exceeds 1232B WITH CloseAccount: skips optional post ATA close & zeroes rentLamports
      mode = "sell_skip_post_fits";
      wAtaExists = true;
      wAtaBal = heldTokens;
      lastExpectedPostFloat = 100_000_000 + swapOutLamports - 20_000;
      jupBuildQueries.length = 0;
      simulateCalls = 0;
      const noPostRes = await exec.prepareSell({
        quoteId: "sq_skip_post",
        tokenAddress: mint.toBase58(),
        amountIn: String(heldTokens),
        walletAddressW: wKp.publicKey.toBase58(),
        slippageBps: 300,
      });
      if (noPostRes.signingPayload.kind !== "solana-vtx") throw new Error("unexpected payload");
      expect(Buffer.from(noPostRes.signingPayload.txBase64, "base64").length).toBeLessThanOrEqual(1232);
      expect(jupBuildQueries).toEqual(["40:", "30:", "24:true", "18:true"]);
      expect(hasCloseAccountIx(noPostRes.signingPayload.txBase64)).toBe(false);
      expect(noPostRes.expectedOut).toBe(String(swapOutLamports));
      expect(noPostRes.minAmountOut).toBe(String(swapMinLamports));

      const signedNoPost = VersionedTransaction.deserialize(Buffer.from(noPostRes.signingPayload.txBase64, "base64"));
      signedNoPost.sign([wKp]);
      const submittedNoPost = await exec.submitSell({
        quoteId: "sq_skip_post",
        chain: "solana",
        walletAddressW: wKp.publicKey.toBase58(),
        userFarId: "a".repeat(64),
        signedPayload: { kind: "solana-vtx", signedTxBase64: Buffer.from(signedNoPost.serialize()).toString("base64") },
      });
      expect(submittedNoPost.rentReclaimedNative).toBeUndefined();

      // 4) All tiers exceed 1232B even without optional post -> throws diagnostic error without calling RPC simulateTransaction
      mode = "all_oversized";
      jupBuildQueries.length = 0;
      simulateCalls = 0;
      await expect(
        exec.prepareSell({
          quoteId: "sq_all_oversized",
          tokenAddress: mint.toBase58(),
          amountIn: String(heldTokens),
          walletAddressW: wKp.publicKey.toBase58(),
          slippageBps: 300,
        }),
      ).rejects.toThrow(/1232/);
      expect(jupBuildQueries).toEqual(["40:", "30:", "24:true", "18:true"]);
      expect(simulateCalls).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
      solRpcServer.close();
    }
  });

  it("selectFittingSolanaRoute enforces 1232B cap across tiers, handles No routes found + >2048B overruns, and fails fast on non-route errors", async () => {
    expect(SOLANA_MAX_TX_BYTES).toBe(1232);
    expect(SOLANA_ROUTE_TIERS.map((t) => t.params)).toEqual([
      { maxAccounts: "40" },
      { maxAccounts: "30" },
      { maxAccounts: "24", onlyDirectRoutes: "true" },
      { maxAccounts: "18", onlyDirectRoutes: "true" },
    ]);

    const payer = Keypair.generate().publicKey;
    const prog = Keypair.generate().publicKey;
    const buildRealVtx = (targetRawBytes: number): VersionedTransaction => {
      const make = (dataLen: number) =>
        new VersionedTransaction(
          new TransactionMessage({
            payerKey: payer,
            recentBlockhash: "11111111111111111111111111111111",
            instructions: [new TransactionInstruction({ programId: prog, keys: [], data: Buffer.alloc(dataLen, 1) })],
          }).compileToV0Message([]),
        );
      // MessageV0.serialize() uses a fixed 1232B buffer (65B sig + 1232B msg = 1297B max before RangeError)
      if (targetRawBytes > 1297) return make(targetRawBytes);
      const baseLen = make(128).serialize().length;
      const exactTx = make(128 + (targetRawBytes - baseLen));
      expect(exactTx.serialize().length).toBe(targetRawBytes);
      return exactTx;
    };

    // 1) Tier 1 = 1245B (>1232) -> warns and retries Tier 2 (1180B <= 1232)
    const warnings1: Array<Record<string, unknown>> = [];
    const seen1: string[] = [];
    const r1 = await selectFittingSolanaRoute({
      fetchRoute: async (tier) => {
        seen1.push(tier.label);
        return tier.label === "tier1:max40" ? { size: 1245 } : { size: 1180 };
      },
      compileTx: (built) => buildRealVtx(built.size),
      onWarn: (w) => warnings1.push(w),
    });
    expect(seen1).toEqual(["tier1:max40", "tier2:max30"]);
    expect(r1.rawLen).toBe(1180);
    expect(r1.tier.label).toBe("tier2:max30");
    expect(r1.skippedOptionalPost).toBe(false);
    expect(warnings1).toEqual([
      expect.objectContaining({ msg: "solana_tx_oversized_retry", tier: "tier1:max40", rawLen: 1245, maxBytes: 1232 }),
    ]);

    // 2) Tier 1 throws No routes found -> Tier 2 overruns web3.js MessageV0 1232B buffer -> Tier 3 (direct) fits at 1232B exact
    const seen2: string[] = [];
    const r2 = await selectFittingSolanaRoute({
      fetchRoute: async (tier) => {
        seen2.push(tier.label);
        if (tier.label === "tier1:max40") throw new Error('Jupiter /swap/v2/build HTTP 400: {"error":"No routes found"}');
        if (tier.label === "tier2:max30") return { size: 1400 };
        return { size: 1232 };
      },
      compileTx: (built) => buildRealVtx(built.size),
      onWarn: () => {},
    });
    expect(seen2).toEqual(["tier1:max40", "tier2:max30", "tier3:max24-direct"]);
    expect(r2.rawLen).toBe(1232);
    expect(r2.tier.label).toBe("tier3:max24-direct");

    // 3) All tiers exceed 1232B even at tightest tier -> throws clear diagnostic error listing all tiers
    await expect(
      selectFittingSolanaRoute({
        fetchRoute: async (tier) => ({ size: tier.label === "tier4:max18-direct" ? 1245 : 1280 }),
        compileTx: (built) => buildRealVtx(built.size),
        onWarn: () => {},
      }),
    ).rejects.toThrow(/exceeds 1232-byte packet limit across all route tiers.*tier1:max40=1280B.*tier4:max18-direct=1245B/);

    // 4) Non-route upstream error (e.g. HTTP 500) propagates immediately without retrying tighter tiers
    const seen4: string[] = [];
    await expect(
      selectFittingSolanaRoute({
        fetchRoute: async (tier) => {
          seen4.push(tier.label);
          throw new Error("Jupiter /swap/v2/build HTTP 500: upstream gateway timeout");
        },
        compileTx: () => buildRealVtx(500),
        onWarn: () => {},
      }),
    ).rejects.toThrow(/HTTP 500/);
    expect(seen4).toEqual(["tier1:max40"]);

    // 5) Optional-post fallback iterates in forward order so best-priced Tier 1 (max40) wins over direct-only Tier 4
    const r5 = await selectFittingSolanaRoute({
      fetchRoute: async (tier) => ({ tierLabel: tier.label }),
      compileTx: (_built, includeOptionalPost) => buildRealVtx(includeOptionalPost ? 1245 : 1200),
      hasOptionalPost: true,
      onWarn: () => {},
    });
    expect(r5.skippedOptionalPost).toBe(true);
    expect(r5.tier.label).toBe("tier1:max40");
    expect(r5.rawLen).toBe(1200);
  });

  it("sets 65s Keep-Alive timeouts and gzip-compresses JSON responses >= 1024B with Vary: Accept-Encoding", async () => {
    resetTokenCatalogCaches();
    resetMarketDataCaches();
    await getLiveTokenCatalog(undefined, async () => new Response("{}", { status: 503 }));

    const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: "demo-123" });
    const { server } = createSolverServer({
      config,
      oneClickApiKey: "fake",
      demoModeOnly: true,
      settlement: {
        mode: "oneclick-far-http",
        getSolverFarId: () => "a".repeat(64),
        submitUserPayment: async () => ({ intentId: "i1", ackMs: 10 }),
        waitForFinality: async () => ({ intentId: "i1", status: "SUCCESS", settlementMs: 10, amountIn: "1", amountOut: "1" }),
        creditUserPrivateBalance: async () => ({ intentId: "c1", status: "SUCCESS", settlementMs: 10, amountIn: "1", amountOut: "1" }),
      },
      ledger: new FloatLedger(),
      demoGuard: new DemoGuard({ masterSecret: "s", inviteCodes: config.inviteCodes }),
      executors: {},
    });

    expect(server.keepAliveTimeout).toBe(65_000);
    expect(server.headersTimeout).toBe(66_000);

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;

    const rawGet = (path: string, headers: Record<string, string>) =>
      new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
        const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET", headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        });
        req.on("error", reject);
        req.end();
      });

    try {
      // Large payload (/v1/tokens > 1024B) with Accept-Encoding: gzip -> valid gzip + Vary: Origin, Accept-Encoding
      const gzRes = await rawGet("/v1/tokens", {
        "accept-encoding": "br, gzip, deflate",
        origin: "http://localhost:5173",
      });
      expect(gzRes.status).toBe(200);
      expect(gzRes.headers["content-encoding"]).toBe("gzip");
      expect(String(gzRes.headers.vary)).toContain("Origin");
      expect(String(gzRes.headers.vary)).toContain("Accept-Encoding");
      // Verify gzip magic bytes and valid decompressed JSON
      expect(gzRes.body[0]).toBe(0x1f);
      expect(gzRes.body[1]).toBe(0x8b);
      const decoded = gunzipSync(gzRes.body);
      expect(decoded.length).toBeGreaterThanOrEqual(1024);
      expect(gzRes.body.length).toBeLessThan(decoded.length);
      const parsed = JSON.parse(decoded.toString("utf8")) as { tokens: CatalogToken[] };
      expect(parsed.tokens.length).toBeGreaterThan(0);

      // Large payload without gzip -> uncompressed JSON + Vary: Accept-Encoding
      const plainRes = await rawGet("/v1/tokens", { "accept-encoding": "identity" });
      expect(plainRes.status).toBe(200);
      expect(plainRes.headers["content-encoding"]).toBeUndefined();
      expect(String(plainRes.headers.vary)).toContain("Accept-Encoding");
      expect(JSON.parse(plainRes.body.toString("utf8"))).toEqual(parsed);

      // Small payload (/healthz < 1024B) with Accept-Encoding: gzip -> stays uncompressed
      const smallRes = await rawGet("/healthz", { "accept-encoding": "gzip" });
      expect(smallRes.status).toBe(200);
      expect(smallRes.body.length).toBeLessThan(1024);
      expect(smallRes.headers["content-encoding"]).toBeUndefined();
    } finally {
      server.close();
      resetTokenCatalogCaches();
      resetMarketDataCaches();
    }
  });

  it("getLiveTokenCatalog returns stale cache immediately while refreshing in background (deduplicated)", async () => {
    resetTokenCatalogCaches();
    resetMarketDataCaches();

    let nowMs = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);

    let trendingCalls = 0;
    const makeTrendingResponse = (priceUsd: number) =>
      new Response(
        JSON.stringify({
          upsert: [
            {
              id: "token.rhealab.near",
              symbol: "RHEA",
              priceUsd,
              liquidityUsd: 600_000,
              vol24hUsd: 50_000,
              mcapUsd: 25_000_000,
            },
          ],
        }),
        { status: 200 },
      );

    try {
      // 1) Cold boot: awaits upstream fetch synchronously
      const initial = await getLiveTokenCatalog(undefined, async (input) => {
        if (String(input).includes("api.unrealized.trade/v1/trending")) {
          trendingCalls += 1;
          return makeTrendingResponse(0.025);
        }
        return new Response("{}", { status: 503 });
      });
      expect(trendingCalls).toBe(1);
      expect(initial.find((t) => t.symbol === "RHEA")?.priceUsd).toBeCloseTo(0.025, 6);

      // 2) Expire 20s TTL: next calls return stale 0.025 IMMEDIATELY while triggering a SINGLE background refresh
      nowMs += 25_000;
      let resolveRefresh!: () => void;
      const refreshGate = new Promise<void>((r) => {
        resolveRefresh = r;
      });
      let bgTrendingCalls = 0;
      const slowFetch: typeof fetch = async (input) => {
        if (String(input).includes("api.unrealized.trade/v1/trending")) {
          bgTrendingCalls += 1;
          await refreshGate;
          return makeTrendingResponse(0.099);
        }
        return new Response("{}", { status: 503 });
      };

      const stale1 = await getLiveTokenCatalog(undefined, slowFetch);
      const stale2 = await getLiveTokenCatalog(undefined, slowFetch);
      // Both returned immediately before refreshGate resolved, with only 1 deduplicated background fetch
      expect(stale1.find((t) => t.symbol === "RHEA")?.priceUsd).toBeCloseTo(0.025, 6);
      expect(stale2.find((t) => t.symbol === "RHEA")?.priceUsd).toBeCloseTo(0.025, 6);
      expect(bgTrendingCalls).toBe(1);

      // Finish background refresh and confirm subsequent read gets fresh 0.099
      resolveRefresh();
      await new Promise((r) => setTimeout(r, 25));
      const fresh = await getLiveTokenCatalog(undefined, slowFetch);
      expect(fresh.find((t) => t.symbol === "RHEA")?.priceUsd).toBeCloseTo(0.099, 6);
      expect(bgTrendingCalls).toBe(1);

      // 3) Background error when stale: never rejects caller or crashes process, and allows next retry
      nowMs += 25_000;
      const failingFetch: typeof fetch = async () => {
        throw new Error("simulated network outage");
      };
      const staleOnErr = await getLiveTokenCatalog(undefined, failingFetch);
      expect(staleOnErr.find((t) => t.symbol === "RHEA")?.priceUsd).toBeCloseTo(0.099, 6);
      await new Promise((r) => setTimeout(r, 15));
    } finally {
      nowSpy.mockRestore();
      resetTokenCatalogCaches();
      resetMarketDataCaches();
    }
  });

  it("SolanaExecutor caches mint program, verifies buys via fast getSignatureStatuses (rejecting st.err != null), and fails over to backup RPC", async () => {
    const floatKp = Keypair.generate();
    const wKp = Keypair.generate();
    const mint = Keypair.generate().publicKey;
    const dummyTargetProg = Keypair.generate().publicKey;
    const wAta = getAssociatedTokenAddressSync(mint, wKp.publicKey, true, TOKEN_PROGRAM_ID);
    const boughtTokens = 5_000_000n;
    const ataRent = 2_039_280;

    let wAtaBal = 0n;
    let mintAccountInfoCalls = 0;
    let primaryGetTxCalls = 0;
    let primarySigStatusCalls = 0;
    let backupSigStatusCalls = 0;
    let primaryPostBuyAtaCalls = 0;
    let backupAtaAccountInfoCalls = 0;
    let inPostBuyPhase = false;
    let primaryPostBuyAtaFails = false;
    let primarySigStatusBehavior: "ok" | "fail_on_verify" | "transport_err_on_verify" = "ok";

    const encodeTokenAccount = (amount: bigint): string => {
      const buf = Buffer.alloc(165);
      mint.toBuffer().copy(buf, 0);
      wKp.publicKey.toBuffer().copy(buf, 32);
      buf.writeBigUInt64LE(amount, 64);
      buf[108] = 1;
      return buf.toString("base64");
    };

    const makeRpcHandler = (isBackup: boolean) => async (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; method: string; params?: unknown[] };
      const sendOk = (result: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      };

      if (body.method === "getAccountInfo") {
        const pub = String(body.params?.[0] ?? "");
        if (pub === mint.toBase58()) {
          mintAccountInfoCalls += 1;
          sendOk({
            context: { slot: 1 },
            value: { data: [Buffer.alloc(82).toString("base64"), "base64"], executable: false, lamports: 1_461_600, owner: TOKEN_PROGRAM_ID.toBase58(), rentEpoch: 0 },
          });
          return;
        }
        if (pub === wAta.toBase58()) {
          if (isBackup) {
            backupAtaAccountInfoCalls += 1;
          } else if (inPostBuyPhase) {
            primaryPostBuyAtaCalls += 1;
            if (primaryPostBuyAtaFails) {
              res.writeHead(502, { "content-type": "text/plain" });
              res.end("primary post-buy ATA read 502");
              return;
            }
          }
          sendOk({
            context: { slot: 1 },
            value:
              wAtaBal > 0n
                ? { data: [encodeTokenAccount(wAtaBal), "base64"], executable: false, lamports: ataRent, owner: TOKEN_PROGRAM_ID.toBase58(), rentEpoch: 0 }
                : null,
          });
          return;
        }
      }
      if (body.method === "simulateTransaction") {
        sendOk({ context: { slot: 1 }, value: { err: null, logs: [] } });
        return;
      }
      if (body.method === "sendTransaction") {
        wAtaBal += boughtTokens;
        inPostBuyPhase = true;
        sendOk("sig_fast_buy_check");
        return;
      }
      if (body.method === "getSignatureStatuses") {
        if (isBackup) {
          backupSigStatusCalls += 1;
          sendOk({ context: { slot: 3 }, value: [{ slot: 3, confirmations: null, err: null, confirmationStatus: "finalized" }] });
          return;
        }
        primarySigStatusCalls += 1;
        // Odd calls are sendAndConfirm; even calls (2nd call per buy) are verifyFinality
        const isVerifyCall = primarySigStatusCalls % 2 === 0;
        if (isVerifyCall && primarySigStatusBehavior === "fail_on_verify") {
          sendOk({
            context: { slot: 3 },
            value: [{ slot: 3, confirmations: 1, err: { InstructionError: [0, "Custom"] }, confirmationStatus: "confirmed" }],
          });
          return;
        }
        if (isVerifyCall && primarySigStatusBehavior === "transport_err_on_verify") {
          res.writeHead(502, { "content-type": "text/plain" });
          res.end("upstream primary rpc 502");
          return;
        }
        sendOk({ context: { slot: 2 }, value: [{ slot: 2, confirmations: 1, err: null, confirmationStatus: "confirmed" }] });
        return;
      }
      if (body.method === "getTransaction") {
        primaryGetTxCalls += 1;
        sendOk(null);
        return;
      }
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: `Unexpected ${body.method}` } }));
    };

    const primaryServer = createServer(makeRpcHandler(false));
    const backupServer = createServer(makeRpcHandler(true));
    await new Promise<void>((r) => primaryServer.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => backupServer.listen(0, "127.0.0.1", r));
    const primaryUrl = `http://127.0.0.1:${(primaryServer.address() as { port: number }).port}`;
    const backupUrl = `http://127.0.0.1:${(backupServer.address() as { port: number }).port}`;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u.startsWith(primaryUrl) || u.startsWith(backupUrl)) return origFetch(input as string, init);
      if (u.startsWith("https://api.jup.ag/swap/v2/build")) {
        return new Response(
          JSON.stringify({
            outAmount: String(boughtTokens),
            otherAmountThreshold: String(boughtTokens - 10_000n),
            setupInstructions: [],
            swapInstruction: {
              programId: dummyTargetProg.toBase58(),
              accounts: [
                { pubkey: floatKp.publicKey.toBase58(), isSigner: true, isWritable: true },
                { pubkey: wAta.toBase58(), isSigner: false, isWritable: true },
              ],
              data: Buffer.alloc(64, 1).toString("base64"),
            },
            computeBudgetInstructions: [],
            blockhashWithMetadata: { blockhash: Array.from(new Uint8Array(32).fill(9)) },
            routePlan: [{ swapInfo: { label: "Meteora" } }],
          }),
          { status: 200 },
        );
      }
      if (u.includes("jito.wtf")) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${u}`);
    }) as typeof fetch;

    const quote = {
      chain: "solana" as const,
      tokenOut: mint.toBase58(),
      amountInNative: "10000000",
      amountInUsd: 1,
      expectedOut: String(boughtTokens),
      minAmountOut: String(boughtTokens - 10_000n),
      expectedOutUsd: 0.99,
      slippageBps: 350,
      refundableOverhead: { nativeAmount: String(ataRent), nativeSymbol: "SOL", usdEstimate: 0.12, description: "" },
      solverChainAddress: floatKp.publicKey.toBase58(),
      rawContext: { amountLamports: "10000000", slippageBps: 350, solUsd: 60 },
    };

    try {
      const exec = new SolanaExecutor({
        floatSecret: Array.from(floatKp.secretKey),
        rpcs: [primaryUrl, backupUrl],
      });

      // 1) First buy confirms fast via getSignatureStatuses without ever calling getTransaction
      inPostBuyPhase = false;
      const buy1 = await exec.executeBuy(quote, wKp.publicKey.toBase58());
      expect(buy1.deliveredAmount).toBe(String(boughtTokens));
      expect(buy1.rpcChecks).toEqual([{ rpc: primaryUrl, ok: true }]);
      expect(primaryGetTxCalls).toBe(0);
      expect(primarySigStatusCalls).toBe(2);
      expect(mintAccountInfoCalls).toBe(1);

      // 2) Second buy on same mint hits mintProgramCache (zero extra getAccountInfo(mint) RPC call)
      inPostBuyPhase = false;
      const buy2 = await exec.executeBuy(quote, wKp.publicKey.toBase58());
      expect(buy2.deliveredAmount).toBe(String(boughtTokens));
      expect(mintAccountInfoCalls).toBe(1);
      expect(primaryGetTxCalls).toBe(0);

      // 3) Buy verifyFinality rejects st.err != null immediately as BroadcastError
      inPostBuyPhase = false;
      primarySigStatusBehavior = "fail_on_verify";
      await expect(exec.executeBuy(quote, wKp.publicKey.toBase58())).rejects.toThrow(/failed on-chain finality verification/);
      expect(primaryGetTxCalls).toBe(0);

      // 4) Primary RPC fails during verifyFinality AND on post-buy ATA read -> backup confirms & supplies post-buy ATA balance directly
      inPostBuyPhase = false;
      primaryPostBuyAtaCalls = 0;
      primarySigStatusBehavior = "transport_err_on_verify";
      primaryPostBuyAtaFails = true;
      const buy4 = await exec.executeBuy(quote, wKp.publicKey.toBase58());
      expect(buy4.deliveredAmount).toBe(String(boughtTokens));
      expect(buy4.rpcChecks).toEqual([{ rpc: backupUrl, ok: true }]);
      expect(backupSigStatusCalls).toBe(1);
      expect(backupAtaAccountInfoCalls).toBe(1);
      expect(primaryPostBuyAtaCalls).toBe(0);
      expect(primaryGetTxCalls).toBe(0);

      // 5) Primary confirms in verifyFinality, then throws transiently on post-buy ATA read -> falls back to backup RPC cleanly
      inPostBuyPhase = false;
      primaryPostBuyAtaCalls = 0;
      primarySigStatusBehavior = "ok";
      primaryPostBuyAtaFails = true;
      const buy5 = await exec.executeBuy(quote, wKp.publicKey.toBase58());
      expect(buy5.deliveredAmount).toBe(String(boughtTokens));
      expect(buy5.rpcChecks).toEqual([{ rpc: primaryUrl, ok: true }]);
      expect(primaryPostBuyAtaCalls).toBe(1);
      expect(backupAtaAccountInfoCalls).toBe(2);
      expect(primaryGetTxCalls).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
      primaryServer.close();
      backupServer.close();
    }
  });

  it("gates GET /v1/admin/invites strictly by x-admin-token, tracks NOT_OPENED -> LOGGED_IN -> TRADED telemetry, persists across reload, preserves totalSwapCount past 1h, and leaks zero secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bf-admin-invites-"));
    try {
      const masterSecret = "super-secret-demo-master-key-9999";
      const adminToken = "founder-admin-token-42";
      const codes = ["AGLS-4821-F39C", "BETA-9012-K88M", "short7", "EIGHTCHR"] as const;
      const boundClientFar = "abcdef0123456789".repeat(4);

      const guard = new DemoGuard({
        masterSecret,
        inviteCodes: codes,
        maxBudgetUsd: 10,
        maxSwapUsd: 2,
        maxSwapsPerHour: 30,
        stateDir: dir,
      });

      const makeServer = (demoGuard: DemoGuard, founderAdminToken?: string) => {
        const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: codes.join(",") });
        return createSolverServer({
          config,
          oneClickApiKey: "fake",
          founderAdminToken,
          demoModeOnly: true,
          settlement: {
            mode: "oneclick-far-http",
            getSolverFarId: () => "a".repeat(64),
            submitUserPayment: async () => ({ intentId: "i1", ackMs: 10 }),
            waitForFinality: async () => ({ intentId: "i1", status: "SUCCESS", settlementMs: 10, amountIn: "1", amountOut: "1" }),
            creditUserPrivateBalance: async () => ({ intentId: "c1", status: "SUCCESS", settlementMs: 10, amountIn: "1", amountOut: "1" }),
          },
          ledger: new FloatLedger(),
          demoGuard,
          executors: {},
        });
      };

      // 1) Unset founderAdminToken -> always 403 even with header
      const { server: noAdminSrv } = makeServer(guard, undefined);
      await new Promise<void>((r) => noAdminSrv.listen(0, "127.0.0.1", r));
      try {
        const noAdminBase = `http://127.0.0.1:${(noAdminSrv.address() as { port: number }).port}`;
        const rUnset = await fetch(`${noAdminBase}/v1/admin/invites`, { headers: { "x-admin-token": adminToken } });
        expect(rUnset.status).toBe(403);
        expect(await rUnset.json()).toEqual({ error: "Forbidden" });
      } finally {
        noAdminSrv.close();
      }

      const { server } = makeServer(guard, adminToken);
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      try {
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

        // 2) Auth gating: missing, wrong length, wrong value, same UTF-16 length multi-byte UTF-8 -> 403
        for (const badHeaders of [
          {},
          { "x-admin-token": "short" },
          { "x-admin-token": "founder-admin-token-43" },
          { "x-admin-token": `founder-admin-token-4é` },
        ] as Array<Record<string, string>>) {
          const r = await fetch(`${base}/v1/admin/invites`, { headers: badHeaders });
          expect(r.status).toBe(403);
          expect(await r.json()).toEqual({ error: "Forbidden" });
        }

        // 3) Initial state: all 4 NOT_OPENED, cache-control: no-store
        const r0 = await fetch(`${base}/v1/admin/invites`, { headers: { "x-admin-token": adminToken } });
        expect(r0.status).toBe(200);
        expect(r0.headers.get("cache-control")).toBe("no-store");
        const body0 = (await r0.json()) as {
          paused: boolean;
          maxBudgetUsd: number;
          maxSwapUsd: number;
          totalInvites: number;
          openedCount: number;
          tradedCount: number;
          invites: Array<{
            index: number;
            inviteId: string;
            codeHint: string;
            status: string;
            fundedUsd: number;
            spentUsd: number;
            budgetCapUsd: number;
            totalSwapCount: number;
            swapsLastHour: number;
            firstLoginAt: string | null;
            lastActiveAt: string | null;
            hasBoundKey: boolean;
            farAccountIdPrefix: string | null;
          }>;
        };
        expect(body0.paused).toBe(false);
        expect(body0.maxBudgetUsd).toBe(10);
        expect(body0.maxSwapUsd).toBe(2);
        expect(body0.totalInvites).toBe(4);
        expect(body0.openedCount).toBe(0);
        expect(body0.tradedCount).toBe(0);
        expect(body0.invites.map((i) => i.index)).toEqual([1, 2, 3, 4]);
        expect(body0.invites.map((i) => i.codeHint)).toEqual(["AGLS...F39C", "BETA...K88M", "***", "EI...HR"]);
        expect(body0.invites.every((i) => i.status === "NOT_OPENED" && i.firstLoginAt === null && i.lastActiveAt === null && !i.hasBoundKey && i.farAccountIdPrefix === null)).toBe(true);

        // 4) Transitions: invite 1 logs in with bound browser key -> funded -> trades; invite 2 logs in legacy (no swaps)
        const t0 = Date.now() - 3_700_000; // > 1 hour ago
        const sess1 = guard.authenticateInvite(codes[0], boundClientFar, t0);
        expect(guard.tryBeginFunding(sess1.inviteId, boundClientFar)).toBe(true);
        guard.finishFunding(sess1.inviteId, 10, true, t0 + 1_000);

        const sess2 = guard.authenticateInvite(codes[1], undefined, t0 + 2_000);

        // Mid-check: invite 1 & 2 are LOGGED_IN (0 traded)
        const r1 = await fetch(`${base}/v1/admin/invites`, { headers: { "x-admin-token": adminToken } });
        expect(r1.status).toBe(200);
        const body1 = (await r1.json()) as typeof body0;
        expect(body1.openedCount).toBe(2);
        expect(body1.tradedCount).toBe(0);
        expect(body1.invites[0]!.status).toBe("LOGGED_IN");
        expect(body1.invites[0]!.fundedUsd).toBe(10);
        expect(body1.invites[0]!.hasBoundKey).toBe(true);
        expect(body1.invites[0]!.farAccountIdPrefix).toBe("abcdef012345");
        expect(body1.invites[0]!.firstLoginAt).toBe(new Date(t0).toISOString());
        expect(body1.invites[0]!.lastActiveAt).toBe(new Date(t0 + 1_000).toISOString());
        expect(body1.invites[1]!.status).toBe("LOGGED_IN");
        expect(body1.invites[1]!.hasBoundKey).toBe(false);
        expect(body1.invites[1]!.farAccountIdPrefix).toBeNull();

        // Execute 2 swaps > 1 hour ago, then 1 recent swap -> rolling window prunes first 2, totalSwapCount preserves all 3!
        guard.assertSwapAllowed(sess1.sessionToken, 1.5, t0 + 5_000);
        guard.assertSwapAllowed(sess1.sessionToken, 1.5, t0 + 10_000);
        const tRecent = Date.now() - 10_000;
        guard.assertSwapAllowed(sess1.sessionToken, 2.0, tRecent);

        const r2 = await fetch(`${base}/v1/admin/invites`, { headers: { "x-admin-token": adminToken } });
        expect(r2.status).toBe(200);
        const rawText = await r2.text();
        const body2 = JSON.parse(rawText) as typeof body0;
        expect(body2.openedCount).toBe(2);
        expect(body2.tradedCount).toBe(1);
        expect(body2.invites[0]!.status).toBe("TRADED");
        expect(body2.invites[0]!.spentUsd).toBe(5);
        expect(body2.invites[0]!.totalSwapCount).toBe(3);
        expect(body2.invites[0]!.swapsLastHour).toBe(1);
        expect(body2.invites[0]!.firstLoginAt).toBe(new Date(t0).toISOString());
        expect(body2.invites[0]!.lastActiveAt).toBe(new Date(tRecent).toISOString());

        // Zero secret exposure anywhere in response payload
        for (const secret of [
          ...codes,
          masterSecret,
          adminToken,
          sess1.sessionToken,
          sess2.sessionToken,
          sess2.disposableRootHex,
          boundClientFar,
        ]) {
          expect(secret.length).toBeGreaterThan(0);
          expect(rawText).not.toContain(secret);
        }

        // Also verify swapsLastHour drops to 0 after 1 hour while totalSwapCount stays 3 & status stays TRADED
        const futureTelemetry = guard.getInviteTelemetry(tRecent + 3_600_001);
        expect(futureTelemetry[0]!.totalSwapCount).toBe(3);
        expect(futureTelemetry[0]!.swapsLastHour).toBe(0);
        expect(futureTelemetry[0]!.status).toBe("TRADED");
      } finally {
        server.close();
      }

      // 5) Reload DemoGuard from disk -> preserves all telemetry accurately
      const reloaded = new DemoGuard({
        masterSecret,
        inviteCodes: codes,
        maxBudgetUsd: 10,
        maxSwapUsd: 2,
        stateDir: dir,
      });
      const reloadedRows = reloaded.getInviteTelemetry();
      expect(reloadedRows[0]!.status).toBe("TRADED");
      expect(reloadedRows[0]!.totalSwapCount).toBe(3);
      expect(reloadedRows[0]!.swapsLastHour).toBe(1);
      expect(reloadedRows[0]!.fundedUsd).toBe(10);
      expect(reloadedRows[0]!.spentUsd).toBe(5);
      expect(reloadedRows[0]!.hasBoundKey).toBe(true);
      expect(reloadedRows[0]!.farAccountIdPrefix).toBe("abcdef012345");
      expect(reloadedRows[1]!.status).toBe("LOGGED_IN");
      expect(reloadedRows[2]!.status).toBe("NOT_OPENED");

      // 6) Backward-compatibility: legacy demo-usage.json without totalSwapCount / firstLoginAtMs / lastActiveAtMs
      const legacyDir = mkdtempSync(join(tmpdir(), "bf-admin-legacy-"));
      try {
        const legacyProbe = new DemoGuard({ masterSecret, inviteCodes: codes });
        const legacyRowsProbe = legacyProbe.getInviteTelemetry();
        const id1 = legacyRowsProbe[0]!.inviteId;
        const id2 = legacyRowsProbe[1]!.inviteId;
        const now = Date.now();
        atomicWriteJson(join(legacyDir, "demo-usage.json"), {
          [id1]: {
            spentUsd: 3.5,
            fundedInitialUsd: 10,
            swapTimestampsMs: [now - 120_000, now - 60_000],
            boundFarAccountId: boundClientFar,
          },
          [id2]: {
            spentUsd: 0,
            fundedInitialUsd: 10,
            swapTimestampsMs: [],
          },
        });
        const legacyLoaded = new DemoGuard({ masterSecret, inviteCodes: codes, stateDir: legacyDir });
        const legacyRows = legacyLoaded.getInviteTelemetry(now);
        expect(legacyRows[0]!.status).toBe("TRADED");
        expect(legacyRows[0]!.totalSwapCount).toBe(2);
        expect(legacyRows[0]!.swapsLastHour).toBe(2);
        expect(legacyRows[0]!.firstLoginAt).toBeNull();
        expect(legacyRows[0]!.lastActiveAt).toBeNull();
        expect(legacyRows[1]!.status).toBe("LOGGED_IN");
        expect(legacyRows[1]!.totalSwapCount).toBe(0);
        expect(legacyRows[2]!.status).toBe("NOT_OPENED");
      } finally {
        rmSync(legacyDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
