import { createServer, request as httpRequest } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { Keypair, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { encodeFunctionResult, keccak256, parseEther, parseTransaction } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { KeyPair, KeyPairSigner, actions as nearActions, buildDelegateAction, encodeDelegateAction } from "near-api-js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it, vi } from "vitest";
import { BetaAuthGuard } from "./beta-auth.js";
import { DemoGuard } from "./demo-guard.js";
import { FeeLedger } from "./ledger/fee-ledger.js";
import { EvmExecutor } from "./executors/evm.js";
import {
  BSC_MULTICALL3,
  FOURMEME_HELPER_ABI,
  FOURMEME_HELPER_3,
  FOURMEME_TM2_ABI,
  FOURMEME_MANAGER_V2,
  PCS_V2_ROUTER,
  PCS_V2_ROUTER_ABI,
  PCS_V3_QUOTER_ABI,
  PCS_V3_QUOTER_V2,
  PCS_V3_SMART_ROUTER,
  WBNB_ADDRESS,
  batchGetFourMemeInfo,
  getFourMemeTokenInfo,
  quoteFourMemeBuy,
  quoteFourMemeSell,
  quotePancakeSwapBuy,
  quotePancakeSwapSell,
  resetFourMemeInfoCache,
} from "./executors/fourmeme.js";
import { getLiveNativeUsdPrice, resetNativePriceCacheForTests } from "./executors/price-cache.js";
import { BroadcastError } from "./executors/interface.js";
import {
  SOLANA_MAX_TX_BYTES,
  SOLANA_ROUTE_TIERS,
  SolanaExecutor,
  extractFailedDexLabels,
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
import { expireInsightsCacheForTests, fetchFreeLivePriceUsd, fetchTokenInsights, resetInsightsCaches } from "./insights.js";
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
  resolveVerifiedCatalogToken,
  type CatalogToken,
} from "./tokens.js";
import { FloatLedger } from "./ledger/float-ledger.js";
import { fetchRebalanceQuotes } from "./rebalancer/loop.js";
import { createSolverServer, isPlausibleSpotPrice, validateChainTokenAddress } from "./server.js";
import { classifySolverError } from "./errors.js";
import { SettlementHealthMonitor } from "./settlement/health-monitor.js";
import { loadConfigFromEnv } from "./config.js";
import { atomicWriteJson } from "./fs-atomic.js";
import { OneClickFarTransport } from "./settlement/oneclick-far.js";
import { extractReceiptBalanceDelta, NearExecutor, redactRpcUrl } from "./executors/near.js";
import { b58Encode, computeNearDelegateActionHash, deriveFarAccount, deriveFreshWallet, encodePayloadBytes, signNearDelegateAction } from "@unrlzd/blindfill";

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

  it("NearExecutor runs storage_deposit sequentially before swap with monotonic nonces and defers IMPLICIT_INIT to background", async () => {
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
        if (step === 1) storageRegistered = true;
        if (step === 2) tokBalance = "40000000000000000000";
        return jsonResp({ status: { SuccessValue: "" }, receipts_outcome: [{ outcome: { status: { SuccessValue: "" } } }] });
      }
      throw new Error(`Unexpected RPC call: ${body.method}`);
    }) as typeof fetch;

    const exec = new NearExecutor({
      accountId: floatId,
      privateKey: kp.toString(),
      rpcs: ["https://rpc-a.invalid", "https://rpc-b.invalid"],
    });
    try {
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
      expect(res.additionalTxHashes).toHaveLength(1);
      // Buy critical path runs ONLY storage_deposit (101) -> swap (102); IMPLICIT_INIT is deferred!
      expect(events).toEqual([
        "send_tx:1", "verify:1",
        "send_tx:2", "verify:2",
      ]);

      // Background IMPLICIT_INIT completes cleanly on nonce 103 when flushed
      await exec.flushPendingInits();
      expect(events).toEqual([
        "send_tx:1", "verify:1",
        "send_tx:2", "verify:2",
        "send_tx:3", "verify:3",
      ]);
    } finally {
      await exec.flushPendingInits();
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
                { symbol: "BNB", usd: 620.5, change24hPct: 2.1 },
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
      { symbol: "BNB", priceUsd: 620.5, change24hPct: 2.1 },
      { symbol: "BTC", priceUsd: 48600, change24hPct: 1.5 },
    ]);

    // Subsequent call within 30s serves from cache (including via HTTP route GET /v1/tickers)
    const t3 = await fetchSpotTickers({ fetchFn: mockFetch });
    expect(healthzCalls).toBe(1);
    expect(t3.tickers).toHaveLength(5);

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
      getNativePriceFn: async (a) => (a === "NEAR" ? 2.79 : a === "SOL" ? 60.5 : a === "BNB" ? 615 : 1440),
    });
    expect(fb.tickers).toEqual([
      { symbol: "NEAR", priceUsd: 2.79, change24hPct: 0 },
      { symbol: "SOL", priceUsd: 60.5, change24hPct: 0 },
      { symbol: "ETH", priceUsd: 1440, change24hPct: 0 },
      { symbol: "BNB", priceUsd: 615, change24hPct: 0 },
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
      if (u === "https://api.relay.link/quote/v3") {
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

  it("auto-excludes failing Solana AMM on pre-broadcast simulation error (e.g. Raydium CLMM 0x1780) across buy, quote, and sell with single-venue fallback", async () => {
    // 1) Pure log/route extractor checks
    const pinShared = extractFailedDexLabels(
      [
        {
          swapInfo: {
            label: "Raydium CLMM",
            inputMint: "So11111111111111111111111111111111111111112",
            outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
          },
        },
        { swapInfo: { label: "Scorch", inputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", outputMint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" } },
      ],
      [
        "Program CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK invoke [2]",
        "Program log: AnchorError occurred. Error Code: LiquidityInsufficient. Error Number: 6016.",
        "Program CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK failed: custom program error: 0x1780",
      ],
    );
    expect(pinShared).toEqual({ labels: ["Raydium CLMM"], pinpoint: true, sharedBaseHop: true });

    const pinTokenScoped = extractFailedDexLabels(
      [{ swapInfo: { label: "Raydium CLMM", inputMint: "So11111111111111111111111111111111111111112", outputMint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" } }],
      ["Program CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK failed: custom program error: 0x1780"],
    );
    expect(pinTokenScoped).toEqual({ labels: ["Raydium CLMM"], pinpoint: true, sharedBaseHop: false });

    const lamportShortage = extractFailedDexLabels(
      [{ swapInfo: { label: "Raydium CLMM" } }],
      [
        "Program 11111111111111111111111111111111 invoke [1]",
        "Transfer: insufficient lamports 1000, need 2039280",
        "Program 11111111111111111111111111111111 failed: custom program error: 0x1",
      ],
    );
    expect(lamportShortage).toEqual({ labels: [], pinpoint: false, sharedBaseHop: false });

    const fallbackAll = extractFailedDexLabels(
      [{ swapInfo: { label: "UnknownDexA" } }, { swapInfo: { label: "UnknownDexB" } }],
      ["Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 failed: custom program error: 0x1771"],
      new Set(["UnknownDexA"]),
    );
    expect(fallbackAll).toEqual({ labels: ["UnknownDexB"], pinpoint: false, sharedBaseHop: false });

    // 2) Live SolanaExecutor executeBuy + quoteBuy + single-venue fallback + prepareSell retry
    const floatKp = Keypair.generate();
    const wKp = Keypair.generate();
    const mint = Keypair.generate().publicKey;
    const singleVenueMint = Keypair.generate().publicKey;
    const dummyProg = Keypair.generate().publicKey;
    const wAta = getAssociatedTokenAddressSync(mint, wKp.publicKey, true, TOKEN_PROGRAM_ID);
    const boughtTokens = 5_000_000n;
    const ataRent = 2_039_280n;
    const makeAtaData = (amount: bigint) => {
      const buf = Buffer.alloc(165);
      mint.toBuffer().copy(buf, 0);
      wKp.publicKey.toBuffer().copy(buf, 32);
      buf.writeBigUInt64LE(amount, 64);
      buf[108] = 1;
      return buf.toString("base64");
    };

    let buySent = false;
    let buySimAttempts = 0;
    let sellSimAttempts = 0;
    const seenBuildExcludes: Array<string | null> = [];
    const seenQuoteExcludes: Array<string | null> = [];

    const rpcServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; method: string; params: unknown[] };
      const reply = (result: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      };
      if (body.method === "getAccountInfo") {
        const addr = String(body.params[0]);
        if (addr === mint.toBase58()) {
          return reply({ context: { slot: 1 }, value: { lamports: 1_461_600, owner: TOKEN_PROGRAM_ID.toBase58(), data: ["", "base64"], executable: false, rentEpoch: 0 } });
        }
        if (addr === wAta.toBase58()) {
          return reply({
            context: { slot: 1 },
            value: buySent
              ? { lamports: Number(ataRent), owner: TOKEN_PROGRAM_ID.toBase58(), data: [makeAtaData(boughtTokens), "base64"], executable: false, rentEpoch: 0 }
              : null,
          });
        }
        return reply({ context: { slot: 1 }, value: null });
      }
      if (body.method === "getBalance") {
        return reply({ context: { slot: 1 }, value: 400_000_000 });
      }
      if (body.method === "simulateTransaction") {
        const opts = (body.params[1] ?? {}) as { accounts?: { addresses?: string[] } };
        if (opts.accounts?.addresses) {
          sellSimAttempts++;
          if (sellSimAttempts === 1) {
            return reply({
              context: { slot: 1 },
              value: {
                err: { InstructionError: [4, { Custom: 6016 }] },
                logs: ["Program whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc failed: custom program error: 0x1780"],
                accounts: null,
              },
            });
          }
          return reply({
            context: { slot: 1 },
            value: {
              err: null,
              logs: ["Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 success"],
              accounts: [
                { lamports: 412_000_000, executable: false, owner: "11111111111111111111111111111111", data: ["", "base64"], rentEpoch: 0 },
                { lamports: 0, executable: false, owner: "11111111111111111111111111111111", data: ["", "base64"], rentEpoch: 0 },
              ],
            },
          });
        }
        buySimAttempts++;
        if (buySimAttempts === 1) {
          return reply({
            context: { slot: 1 },
            value: {
              err: { InstructionError: [7, { Custom: 6016 }] },
              logs: [
                "Program CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK invoke [2]",
                "Program log: AnchorError occurred. Error Code: LiquidityInsufficient. Error Number: 6016.",
                "Program CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK failed: custom program error: 0x1780",
              ],
            },
          });
        }
        return reply({ context: { slot: 1 }, value: { err: null, logs: ["Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 success"] } });
      }
      if (body.method === "sendTransaction") {
        buySent = true;
        return reply("5".repeat(88));
      }
      if (body.method === "getSignatureStatuses") {
        return reply({ context: { slot: 2 }, value: [{ slot: 2, confirmations: 1, err: null, confirmationStatus: "confirmed" }] });
      }
      res.writeHead(400);
      res.end();
    });
    await new Promise<void>((r) => rpcServer.listen(0, "127.0.0.1", r));
    const rpcUrl = `http://127.0.0.1:${(rpcServer.address() as { port: number }).port}`;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u.startsWith(rpcUrl)) return origFetch(input as string, init);
      if (u.startsWith("https://api.jup.ag/price/v3")) {
        return new Response(JSON.stringify({ So11111111111111111111111111111111111111112: { usdPrice: 80 } }), { status: 200 });
      }
      if (u.startsWith("https://api.jup.ag/swap/v2/quote")) {
        const parsed = new URL(u);
        const ex = parsed.searchParams.get("excludeDexes");
        const outMint = parsed.searchParams.get("outputMint");
        seenQuoteExcludes.push(ex);
        if (outMint === singleVenueMint.toBase58() && ex) {
          return new Response(JSON.stringify({ error: "No routes found" }), { status: 400 });
        }
        return new Response(
          JSON.stringify({ outAmount: String(boughtTokens), otherAmountThreshold: String(boughtTokens - 10_000n), outUsdValue: "0.99" }),
          { status: 200 },
        );
      }
      if (u.startsWith("https://api.jup.ag/swap/v2/build")) {
        const parsed = new URL(u);
        const ex = parsed.searchParams.get("excludeDexes");
        seenBuildExcludes.push(ex);
        const isSell = parsed.searchParams.get("outputMint") === "So11111111111111111111111111111111111111112";
        const routeLabel = isSell
          ? ex?.includes("Whirlpool")
            ? "Dynamic Swap"
            : "Whirlpool"
          : ex?.includes("Raydium CLMM")
            ? "Dynamic Swap"
            : "Raydium CLMM";
        return new Response(
          JSON.stringify({
            outAmount: isSell ? "10000000" : String(boughtTokens),
            otherAmountThreshold: isSell ? "9500000" : String(boughtTokens - 10_000n),
            setupInstructions: [],
            swapInstruction: {
              programId: dummyProg.toBase58(),
              accounts: [
                { pubkey: (isSell ? wKp.publicKey : floatKp.publicKey).toBase58(), isSigner: true, isWritable: true },
                { pubkey: wAta.toBase58(), isSigner: false, isWritable: true },
              ],
              data: Buffer.alloc(32, 2).toString("base64"),
            },
            computeBudgetInstructions: [],
            blockhashWithMetadata: { blockhash: Array.from(new Uint8Array(32).fill(7)) },
            routePlan: isSell
              ? [{ swapInfo: { label: routeLabel, inputMint: mint.toBase58(), outputMint: "So11111111111111111111111111111111111111112" } }]
              : [
                  {
                    swapInfo: {
                      label: routeLabel,
                      inputMint: "So11111111111111111111111111111111111111112",
                      outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
                    },
                  },
                ],
          }),
          { status: 200 },
        );
      }
      if (u.includes("jito.wtf")) return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" }), { status: 200 });
      throw new Error(`Unexpected fetch: ${u}`);
    }) as typeof fetch;

    try {
      resetNativePriceCacheForTests();
      const exec = new SolanaExecutor({ floatSecret: Array.from(floatKp.secretKey), rpcs: [rpcUrl, rpcUrl] });
      const quote = {
        chain: "solana" as const,
        tokenOut: mint.toBase58(),
        amountInNative: "10000000",
        amountInUsd: 1,
        expectedOut: String(boughtTokens),
        minAmountOut: String(boughtTokens - 10_000n),
        expectedOutUsd: 0.99,
        slippageBps: 350,
        refundableOverhead: { nativeAmount: String(ataRent), nativeSymbol: "SOL", usdEstimate: 0.16, description: "" },
        solverChainAddress: floatKp.publicKey.toBase58(),
        rawContext: { amountLamports: "10000000", slippageBps: 350, solUsd: 80 },
      };

      // Buy attempt 1 fails Raydium CLMM 0x1780 -> retries with excludeDexes=Raydium CLMM -> succeeds
      const buyRes = await exec.executeBuy(quote, wKp.publicKey.toBase58());
      expect(buyRes.deliveredAmount).toBe(String(boughtTokens));
      expect(buySimAttempts).toBe(2);
      expect(seenBuildExcludes.slice(0, 2)).toEqual([null, "Raydium CLMM"]);

      // Next quoteBuy automatically excludes Raydium CLMM via 5-min TTL circuit breaker
      await exec.quoteBuy(mint.toBase58(), 1, 350, 0.01);
      expect(seenQuoteExcludes[0]).toBe("Raydium CLMM");

      // Single-venue token that ONLY lives on Raydium CLMM falls back cleanly without TTL excludeDexes
      await exec.quoteBuy(singleVenueMint.toBase58(), 1, 350, 0.01);
      expect(seenQuoteExcludes.slice(1)).toEqual(["Raydium CLMM", null]);

      // prepareSell starts with TTL-excluded Raydium CLMM, hits Whirlpool sim failure, retries excluding both, and succeeds
      const sellPrep = await exec.prepareSell({
        quoteId: "sq-retry-1",
        tokenAddress: mint.toBase58(),
        amountIn: String(boughtTokens),
        walletAddressW: wKp.publicKey.toBase58(),
        slippageBps: 350,
      });
      expect(sellPrep.quoteId).toBe("sq-retry-1");
      expect(sellSimAttempts).toBe(2);
      expect(seenBuildExcludes[2]).toBe("Raydium CLMM");
      expect(seenBuildExcludes[3]).toBe("Whirlpool,Raydium CLMM");

      // Pre-sign minAmountOut shortfall rejects BEFORE signing or broadcasting (zero SOL spent)
      await expect(
        exec.executeBuy({ ...quote, minAmountOut: String(boughtTokens + 1n) }, wKp.publicKey.toBase58()),
      ).rejects.toThrow(/minAmountOut shortfall before broadcast/);
    } finally {
      globalThis.fetch = origFetch;
      rpcServer.close();
    }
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
        if (primarySigStatusBehavior === "fail_on_verify") {
          sendOk({
            context: { slot: 3 },
            value: [{ slot: 3, confirmations: 1, err: { InstructionError: [0, "Custom"] }, confirmationStatus: "confirmed" }],
          });
          return;
        }
        if (primarySigStatusBehavior === "transport_err_on_verify") {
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

      // 1) First buy confirms fast via single getSignatureStatuses inside sendAndConfirm (no redundant verifyFinality or getTransaction)
      inPostBuyPhase = false;
      const buy1 = await exec.executeBuy(quote, wKp.publicKey.toBase58());
      expect(buy1.deliveredAmount).toBe(String(boughtTokens));
      expect(buy1.rpcChecks).toEqual([{ rpc: primaryUrl, ok: true }]);
      expect(primaryGetTxCalls).toBe(0);
      expect(primarySigStatusCalls).toBe(1);
      expect(mintAccountInfoCalls).toBe(1);

      // 2) Second buy on same mint hits mintProgramCache (zero extra getAccountInfo(mint) RPC call)
      inPostBuyPhase = false;
      const buy2 = await exec.executeBuy(quote, wKp.publicKey.toBase58());
      expect(buy2.deliveredAmount).toBe(String(boughtTokens));
      expect(mintAccountInfoCalls).toBe(1);
      expect(primarySigStatusCalls).toBe(2);
      expect(primaryGetTxCalls).toBe(0);

      // 3) Buy sendAndConfirm rejects st.err != null immediately as BroadcastError
      inPostBuyPhase = false;
      primarySigStatusBehavior = "fail_on_verify";
      await expect(exec.executeBuy(quote, wKp.publicKey.toBase58())).rejects.toThrow(/failed on-chain finality verification/);
      expect(primaryGetTxCalls).toBe(0);

      // 4) Primary RPC fails during sendAndConfirm AND on post-buy ATA read -> backup confirms & supplies post-buy ATA balance directly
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

      // 5) Primary confirms in sendAndConfirm, then throws transiently on post-buy ATA read -> falls back to backup RPC cleanly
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

        // Founder-authenticated /v1/admin/invites includes full codes for 1-click copy, while still never leaking keys/secrets
        expect(body2.invites.map((i) => (i as { code?: string }).code)).toEqual([...codes]);

        // Founder can save and clear custom tags on invites via POST /v1/admin/invite-tag
        const tagDeny = await fetch(`${base}/v1/admin/invite-tag`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ inviteId: body2.invites[0]!.inviteId, tag: "HackQuest Judge 1" }),
        });
        expect(tagDeny.status).toBe(403);

        const tagOk = await fetch(`${base}/v1/admin/invite-tag`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-admin-token": adminToken },
          body: JSON.stringify({ inviteId: body2.invites[0]!.inviteId, tag: "HackQuest Judge 1" }),
        });
        expect(tagOk.status).toBe(200);
        const afterTag = (await fetch(`${base}/v1/admin/invites`, { headers: { "x-admin-token": adminToken } }).then((r) => r.json())) as {
          invites: Array<{ inviteId: string; tag?: string | null }>;
        };
        expect(afterTag.invites[0]!.tag).toBe("HackQuest Judge 1");

        // Zero secret/key exposure anywhere in response payload
        for (const secret of [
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

  it("quotes & sells arbitrary valid token addresses permissionlessly (no artificial allowlist), keeps verifiedCatalogMemory for metadata/inspect endpoints, and rejects malformed/native addresses", async () => {
    resetTokenCatalogCaches();
    resetMarketDataCaches();
    resetInsightsCaches();

    const buttcoinMint = "Cm6fNnMk7NfzStP9CZpsQA2v3jjzbcYGAxdJySmHpump";
    const arbitraryLongTailSolMint = Keypair.generate().publicKey.toBase58();
    const arbitraryLongTailEvmAddr = "0x3333333333333333333333333333333333333333";
    const arbitraryLongTailNearAddr = "longtail-meme.meme-cooking.near";
    const wSolAddr = Keypair.generate().publicKey.toBase58();
    let includeButtcoin = true;
    let nowMs = 10_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const seenQuotePrices: Array<{ tokenOut: string; priceUsd: number }> = [];

    const mockFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.includes("api.jup.ag/tokens/v2/toptraded/5m")) {
        const list = includeButtcoin
          ? [
              {
                id: buttcoinMint,
                symbol: "BUTTCOIN",
                name: "Buttcoin",
                decimals: 6,
                usdPrice: 0.012,
                liquidity: 250_000,
                mcap: 12_000_000,
                launchpad: "pump.fun",
                stats24h: { buyVolume: 400_000, sellVolume: 350_000, priceChange: 15 },
                audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true },
              },
            ]
          : [];
        return new Response(JSON.stringify(list), { status: 200 });
      }
      if (u.includes("api.jup.ag/tokens/v2/search")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response("{}", { status: 503 });
    };

    try {
      // 0) Unit checks on validateChainTokenAddress across Solana, EVM, and NEAR
      expect(validateChainTokenAddress("solana", arbitraryLongTailSolMint)).toBe(arbitraryLongTailSolMint);
      expect(validateChainTokenAddress("base", arbitraryLongTailEvmAddr)).toBe(arbitraryLongTailEvmAddr);
      expect(validateChainTokenAddress("near", arbitraryLongTailNearAddr)).toBe(arbitraryLongTailNearAddr);
      expect(() => validateChainTokenAddress("solana", "not-a-solana-pubkey")).toThrow(/Invalid Solana/);
      expect(() => validateChainTokenAddress("solana", "So11111111111111111111111111111111111111112")).toThrow(/Native or zero/);
      expect(() => validateChainTokenAddress("solana", "11111111111111111111111111111111")).toThrow(/Native or zero/);
      expect(() => validateChainTokenAddress("base", "0x1234")).toThrow(/Invalid base/);
      expect(() => validateChainTokenAddress("base", "0x0000000000000000000000000000000000000000")).toThrow(/Native or zero/);
      expect(() => validateChainTokenAddress("robinhood", "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE")).toThrow(/Native or zero/);
      expect(() => validateChainTokenAddress("near", "BAD_UPPER.near")).toThrow(/Invalid NEAR/);
      expect(() => validateChainTokenAddress("near", "wrap.near")).toThrow(/Native NEAR/);

      // 1) Initial catalog fetch sees Buttcoin in trending and records it in sticky verifiedCatalogMemory
      const initial = await getLiveTokenCatalog(undefined, mockFetch);
      expect(initial.some((t) => t.chain === "solana" && t.address === buttcoinMint)).toBe(true);

      // 2) 25s later, Buttcoin rotates off Jupiter's top-N trending slice
      includeButtcoin = false;
      nowMs += 25_000;
      expireTokenCatalogCacheForTests();
      const rotated = await getLiveTokenCatalog(undefined, mockFetch);
      expect(rotated.some((t) => t.address === buttcoinMint)).toBe(false);

      // 3) resolveVerifiedCatalogToken still resolves Buttcoin from verifiedCatalogMemory (within 2h TTL)
      const sticky = await resolveVerifiedCatalogToken("solana", buttcoinMint, undefined, mockFetch);
      expect(sticky?.symbol).toBe("BUTTCOIN");
      expect(sticky?.verifiedPool).toBe(true);
      expect(await resolveVerifiedCatalogToken("solana", arbitraryLongTailSolMint, undefined, mockFetch)).toBeNull();

      // 4) Live server POST /v1/quote & POST /v1/sell-prepare:
      //    - Rotated Buttcoin gets cached metadata priceUsd (0.012)
      //    - Arbitrary off-catalog long-tail token quotes permissionlessly (priceUsd = 0 -> DEX router decides!)
      //    - Closed-loop sell-prepare succeeds for arbitrary long-tail token delivered by Solver
      //    - Malformed & native/zero addresses are rejected with 400
      const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: "buttcoin-demo" });
      const demoGuard = new DemoGuard({ masterSecret: "s", inviteCodes: config.inviteCodes });
      const sess = demoGuard.authenticateInvite("buttcoin-demo");
      const ledger = new FloatLedger();
      ledger.setChainFloat("solana", 5_000_000_000n, 10_000_000n);
      ledger.recordDelivery("solana", wSolAddr, arbitraryLongTailSolMint, 1_000_000n);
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
        ledger,
        demoGuard,
        executors: {
          solana: {
            chain: "solana",
            getSolverAddress: () => "SolverSol1111111111111111111111111111111111",
            getFloatBalance: async () => 5_000_000_000n,
            quoteBuy: async (tokenOut, usdAmount, slippageBps, tokenUsdPrice) => {
              seenQuotePrices.push({ tokenOut, priceUsd: tokenUsdPrice });
              return {
                chain: "solana",
                tokenOut,
                amountInNative: "10000000",
                amountInUsd: usdAmount,
                expectedOut: "83000000",
                minAmountOut: "80000000",
                expectedOutUsd: usdAmount * 0.99,
                slippageBps,
                refundableOverhead: { nativeAmount: "2039280", nativeSymbol: "SOL", usdEstimate: 0.12, description: "" },
                solverChainAddress: "SolverSol1111111111111111111111111111111111",
                rawContext: {},
              };
            },
            executeBuy: async () => {
              throw new Error("unused");
            },
            prepareSell: async (req) => ({
              quoteId: req.quoteId,
              chain: "solana",
              expectedOut: "10000000",
              minAmountOut: "9500000",
              expectedOutUsd: 0.95,
              solverChainAddress: "SolverSol1111111111111111111111111111111111",
              expiresAtMs: nowMs + 25_000,
              signingPayload: { kind: "solana-vtx", txBase64: "AA==" },
            }),
            submitSell: async () => {
              throw new Error("unused");
            },
          },
        },
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      try {
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        // 4a) Rotated Buttcoin quotes with sticky verifiedCatalogMemory priceUsd
        const qButt = await fetch(`${base}/v1/quote`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-demo-token": sess.sessionToken },
          body: JSON.stringify({
            chain: "solana",
            tokenIn: config.farUsdcAssetId,
            tokenOut: buttcoinMint,
            amountIn: "1000000",
            slippageBps: 300,
          }),
        });
        expect(qButt.status).toBe(200);
        expect(((await qButt.json()) as { tokenOut: string }).tokenOut).toBe(buttcoinMint);

        // 4b) Arbitrary long-tail token NOT in catalog or memory quotes permissionlessly (priceUsd = 0)
        const qLongTail = await fetch(`${base}/v1/quote`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-demo-token": sess.sessionToken },
          body: JSON.stringify({
            chain: "solana",
            tokenIn: config.farUsdcAssetId,
            tokenOut: arbitraryLongTailSolMint,
            amountIn: "1000000",
            slippageBps: 300,
          }),
        });
        expect(qLongTail.status).toBe(200);
        expect(((await qLongTail.json()) as { tokenOut: string }).tokenOut).toBe(arbitraryLongTailSolMint);
        expect(seenQuotePrices).toEqual([
          { tokenOut: buttcoinMint, priceUsd: 0.012 },
          { tokenOut: arbitraryLongTailSolMint, priceUsd: 0 },
        ]);

        // 4c) Closed-loop sell-prepare succeeds for arbitrary off-catalog token delivered by Solver
        const sellPrep = await fetch(`${base}/v1/sell-prepare`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-demo-token": sess.sessionToken },
          body: JSON.stringify({
            chain: "solana",
            tokenAddress: arbitraryLongTailSolMint,
            amountIn: "500000",
            walletAddressW: wSolAddr,
            userFarId: sess.farAccountId,
            slippageBps: 300,
          }),
        });
        expect(sellPrep.status).toBe(200);

        // 4d) Malformed & native/zero addresses are still cleanly rejected with 400
        for (const badAddr of ["not-a-valid-mint!", "So11111111111111111111111111111111111111112", "11111111111111111111111111111111"]) {
          const badRes = await fetch(`${base}/v1/quote`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-demo-token": sess.sessionToken },
            body: JSON.stringify({
              chain: "solana",
              tokenIn: config.farUsdcAssetId,
              tokenOut: badAddr,
              amountIn: "1000000",
              slippageBps: 300,
            }),
          });
          expect(badRes.status).toBe(400);
        }
      } finally {
        server.close();
      }

      // 5) After 2-hour TTL expires, rotated token is evicted from verifiedCatalogMemory
      nowMs += 2 * 60 * 60 * 1_000 + 1_000;
      expireTokenCatalogCacheForTests();
      expect(await resolveVerifiedCatalogToken("solana", buttcoinMint, undefined, mockFetch)).toBeNull();
    } finally {
      nowSpy.mockRestore();
      resetTokenCatalogCaches();
      resetMarketDataCaches();
      resetInsightsCaches();
    }
  });

  it("fetchDexScreenerPair ignores fake-liquidity JUP/MM ($1,805.36) in favor of JUP/SOL ($0.195) and buildStreamFrame rejects >3x outlier ticks", async () => {
    resetTokenCatalogCaches();
    resetMarketDataCaches();
    resetInsightsCaches();

    const jupMint = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";

    // 1) Unit check on isPlausibleSpotPrice sanity guard
    expect(isPlausibleSpotPrice(0.195, 0.2)).toBe(true);
    expect(isPlausibleSpotPrice(1805.36, 0.195)).toBe(false);
    expect(isPlausibleSpotPrice(0.05, 0.195)).toBe(false);
    expect(isPlausibleSpotPrice(0.195, 0)).toBe(true);

    // 2) DexScreener returns spoofed "SOL" symbol ($50M liq, $9999) + scam JUP/MM ($14.2M liq, $1,805.36) + wrong-case base + canonical WSOL ($3.5M liq, $0.195)
    const dexFetch: typeof fetch = async (input) => {
      if (String(input).includes("api.dexscreener.com/latest/dex/tokens/")) {
        return new Response(
          JSON.stringify({
            pairs: [
              {
                chainId: "solana",
                pairAddress: "SpoofedSolSymbolPool",
                baseToken: { address: jupMint },
                quoteToken: { address: "SpoofedSolMint11111111111111111111111111111", symbol: "SOL" },
                priceUsd: "9999.00",
                liquidity: { usd: 50_000_000 },
              },
              {
                chainId: "solana",
                pairAddress: "ScamPoolMM",
                baseToken: { address: jupMint },
                quoteToken: { address: "FakeMMMint111111111111111111111111111111111", symbol: "MM" },
                priceUsd: "1805.36",
                liquidity: { usd: 14_200_000 },
              },
              {
                chainId: "solana",
                pairAddress: "WrongCaseBase",
                baseToken: { address: jupMint.toLowerCase() },
                quoteToken: { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", symbol: "USDC" },
                priceUsd: "999.99",
                liquidity: { usd: 25_000_000 },
              },
              {
                chainId: "solana",
                pairAddress: "RealJupSolPool",
                baseToken: { address: jupMint },
                quoteToken: { address: "So11111111111111111111111111111111111111112", symbol: "SOL" },
                priceUsd: "0.195",
                liquidity: { usd: 3_500_000 },
              },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${String(input)}`);
    };

    const livePrice = await fetchFreeLivePriceUsd("solana", jupMint, dexFetch);
    expect(livePrice).toBeCloseTo(0.195, 6);

    // 3) Defense-in-depth: even if ONLY an untrusted scam pool ($1,805.36) is returned on SSE stream,
    // buildStreamFrame rejects the >3x outlier against tok.priceUsd & last.c and never injects $1,805.36 into candle!
    resetInsightsCaches();
    resetMarketDataCaches();
    const origFetch = globalThis.fetch;
    const jupTok: CatalogToken = {
      chain: "solana",
      address: jupMint,
      symbol: "JUP",
      name: "Jupiter",
      decimals: 6,
      priceUsd: 0.195,
      liquidityUsd: 3_500_000,
      vol24hUsd: 20_000_000,
      mcapUsd: 650_000_000,
      change5mPct: 0.2,
      change24hPct: 1.5,
      venue: "Jupiter",
      verifiedPool: true,
    };

    const nowSec = Math.floor(Date.now() / 1000);
    const bucketSec = Math.floor(nowSec / 300) * 300;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u.startsWith("http://127.0.0.1:")) return origFetch(input as string, init);
      if (u.includes("api.jup.ag/tokens/v2/search")) {
        return new Response(
          JSON.stringify([{ id: jupMint, symbol: "JUP", name: "Jupiter", usdPrice: 0.195, liquidity: 3_500_000, mcap: 650_000_000 }]),
          { status: 200 },
        );
      }
      if (u.includes("api.dexscreener.com/latest/dex/tokens/")) {
        // Simulate worst case: ONLY scam pool present so DexScreener fallback returns $1,805.36
        return new Response(
          JSON.stringify({
            pairs: [
              {
                chainId: "solana",
                pairAddress: "OnlyScamPoolMM",
                baseToken: { address: jupMint },
                quoteToken: { symbol: "MM" },
                priceUsd: "1805.36",
                liquidity: { usd: 14_200_000 },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes("api.geckoterminal.com/api/v2/networks/solana/tokens/") && u.includes("/pools")) {
        return new Response(
          JSON.stringify({ data: [{ attributes: { address: "RealJupSolPool" }, relationships: { base_token: { data: { id: `solana_${jupMint}` } } } }] }),
          { status: 200 },
        );
      }
      if (u.includes("/ohlcv/")) {
        return new Response(
          JSON.stringify({ data: { attributes: { ohlcv_list: [[bucketSec, 0.193, 0.196, 0.192, 0.194, 50_000]] } } }),
          { status: 200 },
        );
      }
      if (u.includes("/trades")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      return new Response("{}", { status: 503 });
    }) as typeof fetch;

    const ac = new AbortController();
    let srv: ReturnType<typeof createSolverServer>["server"] | null = null;
    try {
      await getLiveTokenCatalog();
      await fetchTokenCandles({ chain: "solana", address: jupMint, tf: "5m" });
      await fetchTokenInsights(jupTok);

      const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: "demo-123" });
      const created = createSolverServer({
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
      srv = created.server;
      await new Promise<void>((r) => srv!.listen(0, "127.0.0.1", r));
      const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

      const sseRes = await origFetch(`${base}/v1/stream?chain=solana&address=${jupMint}&tf=5m`, { signal: ac.signal });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      let buf = "";
      while (!buf.includes("\n\n")) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += new TextDecoder().decode(value);
      }
      ac.abort();
      await reader.cancel().catch(() => {});

      const dataLine = buf.split("\n").find((l) => l.startsWith("data: "));
      expect(dataLine).toBeTruthy();
      const frame = JSON.parse(dataLine!.slice(6)) as { priceUsd: number; candle: { h: number; c: number } | null };
      expect(frame.priceUsd).toBeCloseTo(0.195, 4);
      expect(frame.candle).not.toBeNull();
      expect(frame.candle!.h).toBeLessThan(0.25);
      expect(frame.candle!.c).toBeCloseTo(0.195, 4);
    } finally {
      ac.abort();
      if (srv) await new Promise<void>((r) => srv!.close(() => r()));
      globalThis.fetch = origFetch;
      resetTokenCatalogCaches();
      resetMarketDataCaches();
      resetInsightsCaches();
    }
  });

  it("curates PONS on Robinhood, excludes broken SHRUB from trending, and fetches + caches missing EVM trending token decimals via on-chain eth_call (0x313ce567)", async () => {
    resetTokenCatalogCaches();
    resetMarketDataCaches();

    const excludedShrubAddr = "0x5d9144d2d017386519a7134fcc7f1e4ba22f920c";
    const dynamicHoodAddr = "0x1111111111111111111111111111111111111119";
    const dynamicBaseAddr = "0x2222222222222222222222222222222222222226";
    let hoodDecimalsRpcCalls = 0;
    let baseDecimalsRpcCalls = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const u = String(input);
      if (u.includes("api.geckoterminal.com/api/v2/networks/robinhood/trending_pools")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                attributes: {
                  address: "0xpoolshrub",
                  base_token_price_usd: "0.0009",
                  reserve_in_usd: "90000",
                  volume_usd: { h24: "2200000" },
                  market_cap_usd: "900000",
                },
                relationships: {
                  base_token: { data: { id: `robinhood_${excludedShrubAddr}` } },
                  dex: { data: { id: "uniswap-v2-robinhood" } },
                },
              },
              {
                attributes: {
                  address: "0xpoolhood",
                  base_token_price_usd: "0.042",
                  reserve_in_usd: "120000",
                  volume_usd: { h24: "45000" },
                  market_cap_usd: "1200000",
                },
                relationships: {
                  base_token: { data: { id: `robinhood_${dynamicHoodAddr}` } },
                  dex: { data: { id: "uniswap-v2" } },
                },
              },
            ],
            included: [
              {
                id: `robinhood_${excludedShrubAddr}`,
                attributes: {
                  address: excludedShrubAddr,
                  symbol: "SHRUB",
                  name: "Lil' Shrub",
                  decimals: 9,
                },
              },
              {
                id: `robinhood_${dynamicHoodAddr}`,
                attributes: {
                  address: dynamicHoodAddr,
                  symbol: "NINEDEC",
                  name: "Nine Dec Token",
                  // decimals intentionally omitted (real GeckoTerminal /trending_pools behavior)
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes("api.geckoterminal.com/api/v2/networks/base/trending_pools")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                attributes: {
                  address: "0xpoolbase",
                  base_token_price_usd: "1.25",
                  reserve_in_usd: "250000",
                  volume_usd: { h24: "90000" },
                  market_cap_usd: "5000000",
                },
                relationships: {
                  base_token: { data: { id: `base_${dynamicBaseAddr}` } },
                  dex: { data: { id: "aerodrome" } },
                },
              },
            ],
            included: [
              {
                id: `base_${dynamicBaseAddr}`,
                attributes: {
                  address: dynamicBaseAddr,
                  symbol: "SIXDEC",
                  name: "Six Dec Base",
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (u === "https://rpc.mainnet.chain.robinhood.com") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: [{ to: string; data: string }, string] };
        expect(body.method).toBe("eth_call");
        expect(body.params[0].data).toBe("0x313ce567");
        expect(body.params[0].to).toBe(dynamicHoodAddr);
        hoodDecimalsRpcCalls += 1;
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x0000000000000000000000000000000000000000000000000000000000000009" }), {
          status: 200,
        });
      }
      if (u === "https://base-rpc.publicnode.com") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: [{ to: string; data: string }, string] };
        expect(body.method).toBe("eth_call");
        expect(body.params[0].data).toBe("0x313ce567");
        expect(body.params[0].to).toBe(dynamicBaseAddr);
        baseDecimalsRpcCalls += 1;
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x0000000000000000000000000000000000000000000000000000000000000006" }), {
          status: 200,
        });
      }
      return new Response("{}", { status: 503 });
    };

    try {
      const list1 = await getLiveTokenCatalog(undefined, mockFetch);
      // Curated PONS replaces broken SHRUB on Robinhood, and EXCLUDED_ADDRESSES prevents GeckoTerminal trending from re-injecting SHRUB
      const curatedPons = list1.find((t) => t.chain === "robinhood" && t.address === "0x39dbed3a2bd333467115de45665cc57f813c4571");
      expect(curatedPons?.symbol).toBe("PONS");
      expect(curatedPons?.decimals).toBe(18);
      expect(list1.find((t) => t.chain === "robinhood" && t.address === excludedShrubAddr)).toBeUndefined();
      // Dynamic Robinhood (9-decimal) & Base (6-decimal) trending tokens resolved via eth_call(0x313ce567)
      const dynHood = list1.find((t) => t.chain === "robinhood" && t.address === dynamicHoodAddr);
      const dynBase = list1.find((t) => t.chain === "base" && t.address === dynamicBaseAddr);
      expect(dynHood?.decimals).toBe(9);
      expect(dynBase?.decimals).toBe(6);
      expect(hoodDecimalsRpcCalls).toBe(1);
      expect(baseDecimalsRpcCalls).toBe(1);

      // Second refresh hits evmDecimalsCache (0 additional eth_call RPCs)
      expireTokenCatalogCacheForTests();
      const list2 = await getLiveTokenCatalog(undefined, mockFetch);
      expect(list2.find((t) => t.address === dynamicHoodAddr)?.decimals).toBe(9);
      expect(list2.find((t) => t.address === dynamicBaseAddr)?.decimals).toBe(6);
      expect(hoodDecimalsRpcCalls).toBe(1);
      expect(baseDecimalsRpcCalls).toBe(1);

      // When eth_call fails (e.g. HTTP 500 or "0x"), trending token with missing decimals is skipped instead of silently guessing 18
      resetTokenCatalogCaches();
      const failingRpcFetch: typeof fetch = async (input, init) => {
        const u = String(input);
        if (u === "https://rpc.mainnet.chain.robinhood.com") {
          return new Response("rpc error", { status: 500 });
        }
        if (u === "https://base-rpc.publicnode.com") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x" }), { status: 200 });
        }
        return mockFetch(input, init);
      };
      const listFail = await getLiveTokenCatalog(undefined, failingRpcFetch);
      expect(listFail.find((t) => t.address === dynamicHoodAddr)).toBeUndefined();
      expect(listFail.find((t) => t.address === dynamicBaseAddr)).toBeUndefined();
    } finally {
      resetTokenCatalogCaches();
      resetMarketDataCaches();
    }
  });

  it("NearExecutor runs pre-buy reads in parallel, confirms via EXECUTED_OPTIMISTIC without EXPERIMENTAL_tx_status or post-storage polling, and pre-wraps a 2 NEAR wNEAR buffer", async () => {
    const kp = KeyPair.fromRandom("ed25519");
    const floatId = "a".repeat(64);
    const recipientW = "c".repeat(64);
    const origFetch = globalThis.fetch;

    let inFlightPreReads = 0;
    let maxConcurrentPreReads = 0;
    let wrapBal = 0n; // starts at 0 wNEAR so buy #1 must wrap
    const availNativeFloat = 10_000_000_000_000_000_000_000_000n; // 10 NEAR
    let tokBal = 0n;
    let storageRegistered = false;
    let sendTxCalls = 0;
    let txStatusCalls = 0;
    let postStoragePolls = 0;
    let optimisticPostSwapSeen = false;
    const wrapTxBufs: Buffer[] = [];

    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: Record<string, unknown> };
      const jsonResp = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });

      if (body.method === "block") {
        return jsonResp({ header: { hash: "11111111111111111111111111111111", height: 228_300_000 } });
      }
      if (body.method === "query") {
        const p = body.params;
        // Track concurrency across the 2 initial pre-buy reads (wrap.near ft_balance_of + tokenOut storage_balance_of)
        const isInitialPreRead =
          sendTxCalls === 0 &&
          ((p.request_type === "call_function" && p.account_id === "wrap.near" && p.method_name === "ft_balance_of") ||
            (p.request_type === "call_function" && p.method_name === "storage_balance_of" && p.account_id === "token.rhealab.near"));
        if (isInitialPreRead) {
          inFlightPreReads += 1;
          if (inFlightPreReads > maxConcurrentPreReads) maxConcurrentPreReads = inFlightPreReads;
          await new Promise((r) => setTimeout(r, 15));
          inFlightPreReads -= 1;
        }
        if (p.request_type === "view_account" && p.account_id === recipientW) {
          return jsonResp({ amount: "2000000000000000000000" }); // W already exists
        }
        if (p.request_type === "view_account" && p.account_id === floatId) {
          return jsonResp({ amount: availNativeFloat.toString() });
        }
        if (p.request_type === "view_access_key") {
          return jsonResp({ nonce: "200" });
        }
        if (p.request_type === "call_function") {
          if (p.account_id === "wrap.near" && p.method_name === "ft_balance_of") {
            return jsonResp({ result: [...Buffer.from(JSON.stringify(wrapBal.toString()))] });
          }
          if (p.account_id === "wrap.near" && p.method_name === "storage_balance_of") {
            return jsonResp({ result: [...Buffer.from(JSON.stringify({ total: "1250000000000000000000" }))] });
          }
          if (p.method_name === "storage_balance_of") {
            if (storageRegistered && sendTxCalls === 2) postStoragePolls += 1;
            return jsonResp({ result: [...Buffer.from(JSON.stringify(storageRegistered ? { total: "1250000000000000000000" } : null))] });
          }
          if (p.method_name === "ft_balance_of") {
            if (tokBal > 0n && p.finality === "optimistic") optimisticPostSwapSeen = true;
            return jsonResp({ result: [...Buffer.from(JSON.stringify(tokBal.toString()))] });
          }
        }
      }
      if (body.method === "send_tx") {
        expect(body.params.wait_until).toBe("INCLUDED");
        sendTxCalls += 1;
        const raw = Buffer.from(String(body.params.signed_tx_base64), "base64");
        if (sendTxCalls === 1) {
          // near_deposit wrap buffer tx -> should contain 2 NEAR (2_000_000_000_000_000_000_000_000n) in Borsh u128 LE!
          wrapTxBufs.push(raw);
          wrapBal = 2_000_000_000_000_000_000_000_000n;
        } else if (sendTxCalls === 2) {
          storageRegistered = true;
        } else if (sendTxCalls === 3) {
          wrapBal -= 355_000_000_000_000_000_000_000n;
          tokBal += 40_000_000_000_000_000_000n;
        } else if (sendTxCalls === 4) {
          // Second buy skips near_deposit & storage_deposit -> goes straight to swap!
          wrapBal -= 355_000_000_000_000_000_000_000n;
          tokBal += 40_000_000_000_000_000_000n;
        }
        return jsonResp({
          final_execution_status: "EXECUTED_OPTIMISTIC",
          status: { SuccessValue: "" },
          receipts_outcome: [{ outcome: { status: { SuccessValue: "" } } }],
        });
      }
      if (body.method === "EXPERIMENTAL_tx_status") {
        txStatusCalls += 1;
        return jsonResp({ status: { SuccessValue: "" }, receipts_outcome: [{ outcome: { status: { SuccessValue: "" } } }] });
      }
      throw new Error(`Unexpected NEAR RPC: ${body.method}`);
    }) as typeof fetch;

    const exec = new NearExecutor({
      accountId: floatId,
      privateKey: kp.toString(),
      rpcs: ["https://near-fast.invalid", "https://near-bak.invalid"],
    });
    try {
      const quote = {
        chain: "near" as const,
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
      };

      // Buy #1: 2 parallel pre-reads + wraps 2 NEAR buffer + storage_deposit (0 post-storage polls!) + swap (0 EXPERIMENTAL_tx_status calls!)
      const b1 = await exec.executeBuy(quote, recipientW);
      expect(b1.deliveredAmount).toBe("40000000000000000000");
      expect(maxConcurrentPreReads).toBe(2);
      expect(sendTxCalls).toBe(3);
      expect(txStatusCalls).toBe(0);
      expect(postStoragePolls).toBe(0);
      expect(optimisticPostSwapSeen).toBe(true);

      // Verify Borsh-encoded u128 deposit inside near_deposit tx is exact 2 NEAR buffer
      const twoNearU128 = Buffer.alloc(16);
      const twoNear = 2_000_000_000_000_000_000_000_000n;
      twoNearU128.writeBigUInt64LE(twoNear & ((1n << 64n) - 1n), 0);
      twoNearU128.writeBigUInt64LE(twoNear >> 64n, 8);
      expect(wrapTxBufs[0]?.includes(twoNearU128)).toBe(true);

      // Buy #2: skips near_deposit AND storage_deposit -> 1 single send_tx!
      const b2 = await exec.executeBuy(quote, recipientW);
      expect(b2.deliveredAmount).toBe("40000000000000000000");
      expect(sendTxCalls).toBe(4);
      expect(txStatusCalls).toBe(0);
    } finally {
      await exec.flushPendingInits();
      globalThis.fetch = origFetch;
    }
  });

  it("EvmExecutor runs relayQuote + pre-balance and all 4 pre-send RPCs in parallel with fast 150ms receipt polling", async () => {
    const floatPriv = "0x1111111111111111111111111111111111111111111111111111111111111111";
    const floatAddr = privateKeyToAccount(floatPriv).address;
    const recipientW = "0x2222222222222222222222222222222222222222";
    const tokenOut = "0x940181a94a35a4569e4529a3cdfb74e38fd98631";
    const origFetch = globalThis.fetch;

    let inFlightPreSend = 0;
    let maxConcurrentPreSend = 0;
    let inFlightQuoteAndBal = 0;
    let maxConcurrentQuoteAndBal = 0;
    let swapped = false;
    let receiptPolls = 0;
    const preSendMethods = new Set(["eth_getTransactionCount", "eth_getBlockByNumber", "eth_maxPriorityFeePerGas", "eth_estimateGas"]);

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u === "https://api.relay.link/quote/v3") {
        inFlightQuoteAndBal += 1;
        if (inFlightQuoteAndBal > maxConcurrentQuoteAndBal) maxConcurrentQuoteAndBal = inFlightQuoteAndBal;
        await new Promise((r) => setTimeout(r, 15));
        inFlightQuoteAndBal -= 1;
        return new Response(
          JSON.stringify({
            steps: [{ id: "swap", items: [{ data: { to: "0x3333333333333333333333333333333333333333", value: "500000000000000", data: "0x1234" } }] }],
            details: { currencyOut: { amount: "5000000000000000000", minimumAmount: "4900000000000000000", amountUsd: "1.0" } },
          }),
          { status: 200 },
        );
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: unknown[] };
      const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });

      if (body.method === "eth_call") {
        if (!swapped) {
          inFlightQuoteAndBal += 1;
          if (inFlightQuoteAndBal > maxConcurrentQuoteAndBal) maxConcurrentQuoteAndBal = inFlightQuoteAndBal;
          await new Promise((r) => setTimeout(r, 15));
          inFlightQuoteAndBal -= 1;
          return ok("0x0000000000000000000000000000000000000000000000000000000000000000");
        }
        return ok(`0x${(5_000_000_000_000_000_000n).toString(16).padStart(64, "0")}`);
      }
      if (preSendMethods.has(body.method)) {
        inFlightPreSend += 1;
        if (inFlightPreSend > maxConcurrentPreSend) maxConcurrentPreSend = inFlightPreSend;
        await new Promise((r) => setTimeout(r, 15));
        inFlightPreSend -= 1;
        if (body.method === "eth_getTransactionCount") return ok("0x5");
        if (body.method === "eth_getBlockByNumber") return ok({ baseFeePerGas: "0x3b9aca00" });
        if (body.method === "eth_maxPriorityFeePerGas") return ok("0x5f5e100");
        if (body.method === "eth_estimateGas") return ok("0x30d40");
      }
      if (body.method === "eth_sendRawTransaction") {
        swapped = true;
        return ok(`0x${"ab".repeat(32)}`);
      }
      if (body.method === "eth_getTransactionReceipt") {
        receiptPolls += 1;
        if (receiptPolls === 1) return ok(null); // forces 1 fast 150ms poll sleep
        return ok({ status: "0x1", blockNumber: "0x100" });
      }
      throw new Error(`Unexpected EVM RPC: ${body.method}`);
    }) as typeof fetch;

    try {
      const exec = new EvmExecutor({
        chain: "base",
        chainId: 8453,
        privateKeyHex: floatPriv,
        rpcs: ["https://base-fast.invalid", "https://base-bak.invalid"],
        dustWei: 22_000_000_000_000n,
      });

      const t0 = performance.now();
      const res = await exec.executeBuy(
        {
          chain: "base",
          tokenOut,
          amountInNative: "500000000000000",
          amountInUsd: 1,
          expectedOut: "5000000000000000000",
          minAmountOut: "4900000000000000000",
          expectedOutUsd: 0.99,
          slippageBps: 300,
          refundableOverhead: { nativeAmount: "22000000000000", nativeSymbol: "ETH", usdEstimate: 0.04, description: "" },
          solverChainAddress: floatAddr,
          rawContext: {
            routerTo: "0x3333333333333333333333333333333333333333",
            routerValue: "500000000000000",
            routerData: "0x1234",
            gasDustWei: "22000000000000",
            ethUsdPrice: 2000,
          },
        },
        recipientW,
      );
      const elapsed = performance.now() - t0;

      expect(res.deliveredAmount).toBe("5000000000000000000");
      expect(maxConcurrentQuoteAndBal).toBe(2);
      expect(maxConcurrentPreSend).toBe(4);
      expect(receiptPolls).toBe(2);
      // 1 poll miss at 150ms should complete well under the old 500ms single-poll floor
      expect(elapsed).toBeLessThan(450);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("NearExecutor enforces 0.025 NEAR storage_deposit cap in quoteBuy + executeBuy, recovers primary 502 + backup InvalidNonce via verifyFinality, and reads post-swap balance from confirming RPC", async () => {
    const kp = KeyPair.fromRandom("ed25519");
    const floatId = "a".repeat(64);
    const recipientW = "d".repeat(64);
    const origFetch = globalThis.fetch;

    const primaryUrl = "https://near-p0-primary.invalid";
    const backupUrl = "https://near-p0-backup.invalid";
    let mode: "cap_quote" | "ambiguous_502_invalid_nonce" | "clean_validation_reject" = "cap_quote";
    let verifyFinalityHits = 0;
    let backupPostSwapBalHits = 0;
    let swappedOnBackup = false;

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
              estimated_amount: { amount_out: "40000000000000000000" },
              worst_case_amount: { amount_out: "38000000000000000000" },
              execution_instructions: [
                {
                  NearTransaction: {
                    receiver_id: "wrap.near",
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
        if (p.request_type === "call_function" && p.method_name === "storage_balance_bounds") {
          // Malicious contract demands 50 NEAR (> 0.025 NEAR cap)
          return ok({ result: [...Buffer.from(JSON.stringify({ min: "50000000000000000000000000" }))] });
        }
        if (p.request_type === "view_account") return ok({ amount: "5000000000000000000000000" });
        if (p.request_type === "view_access_key") return ok({ nonce: "300" });
        if (p.request_type === "call_function") {
          if (p.account_id === "wrap.near" && p.method_name === "ft_balance_of") {
            return ok({ result: [...Buffer.from(JSON.stringify("5000000000000000000000000"))] });
          }
          if (p.method_name === "storage_balance_of") {
            return ok({ result: [...Buffer.from(JSON.stringify({ total: "1250000000000000000000" }))] });
          }
          if (p.method_name === "ft_balance_of") {
            // Simulate lagging primary RPC (always 0) while confirming backup RPC immediately reflects post-swap tokens
            if (u === backupUrl && swappedOnBackup) {
              backupPostSwapBalHits += 1;
              return ok({ result: [...Buffer.from(JSON.stringify("40000000000000000000"))] });
            }
            return ok({ result: [...Buffer.from(JSON.stringify("0"))] });
          }
        }
      }
      if (body.method === "send_tx") {
        if (mode === "ambiguous_502_invalid_nonce") {
          if (u === primaryUrl) {
            // Primary forwarded tx to network before failing with HTTP 502!
            swappedOnBackup = true;
            return new Response("Bad Gateway", { status: 502 });
          }
          if (u === backupUrl) {
            // Backup rejects duplicate nonce because tx already landed!
            return new Response(
              JSON.stringify({ jsonrpc: "2.0", id: 1, error: { name: "HANDLER_ERROR", cause: { name: "INVALID_TRANSACTION" }, data: { TxExecutionError: { InvalidTxError: "InvalidNonce" } } } }),
              { status: 200 },
            );
          }
        }
        if (mode === "clean_validation_reject") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: 1, error: { name: "HANDLER_ERROR", cause: { name: "INVALID_TRANSACTION" }, data: { TxExecutionError: { InvalidTxError: "NotEnoughBalance" } } } }),
            { status: 200 },
          );
        }
      }
      if (body.method === "EXPERIMENTAL_tx_status") {
        verifyFinalityHits += 1;
        if (u === primaryUrl) return new Response("Bad Gateway", { status: 502 });
        return ok({ status: { SuccessValue: "" }, receipts_outcome: [{ outcome: { status: { SuccessValue: "" } } }] });
      }
      throw new Error(`Unexpected NEAR RPC: ${body.method} (${u})`);
    }) as typeof fetch;

    const exec = new NearExecutor({
      accountId: floatId,
      privateKey: kp.toString(),
      rpcs: [primaryUrl, backupUrl],
    });
    try {

      // 1a) P0: quoteBuy rejects malicious contract returning storage_balance_bounds.min > 0.025 NEAR
      await expect(exec.quoteBuy("malicious-drain.near", 1, 300, 0)).rejects.toThrow(/storage_balance_bounds\.min/);

      // 1b) P0 defense-in-depth: executeBuy ALSO refuses tokenStorageMin > 0.025 NEAR even if bypassed in rawContext
      await expect(
        exec.executeBuy(
          {
            chain: "near",
            tokenOut: "malicious-drain.near",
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
              tokenStorageMin: "50000000000000000000000000",
              amountInYocto: "355000000000000000000000",
              nearUsdPrice: 2.8,
            },
          },
          recipientW,
        ),
      ).rejects.toThrow(/exceeding safety cap/);

      // 2) P1: primary send_tx returns 502 + backup returns InvalidNonce -> recovers via verifyFinality on backup
      //    AND reads post-swap ft_balance_of directly from confirming backupUrl (ignoring lagging primary at 0!)
      mode = "ambiguous_502_invalid_nonce";
      const validQuote = {
        chain: "near" as const,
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
      };
      const recovered = await exec.executeBuy(validQuote, recipientW);
      expect(recovered.deliveredAmount).toBe("40000000000000000000");
      expect(recovered.rpcChecks).toEqual([{ rpc: backupUrl, ok: true }]);
      expect(verifyFinalityHits).toBe(2); // 1 primary 502 bail + 1 backup confirmation
      expect(backupPostSwapBalHits).toBe(1);

      // 3) P1: clean immediate validation rejection on attempt 0 throws directly without polling verifyFinality
      mode = "clean_validation_reject";
      const hitsBefore = verifyFinalityHits;
      await expect(exec.executeBuy(validQuote, recipientW)).rejects.toThrow(/NotEnoughBalance/);
      expect(verifyFinalityHits).toBe(hitsBefore);
    } finally {
      await exec.flushPendingInits();
      globalThis.fetch = origFetch;
    }
  });

  it("EvmExecutor.quoteBuy simulates swap via eth_estimateGas: rejects contract reverts before Layer 1 payment, passes clean swaps, and degrades gracefully on transient RPC errors", async () => {
    const floatPriv = "0x1111111111111111111111111111111111111111111111111111111111111111";
    const floatAddr = privateKeyToAccount(floatPriv).address;
    const shrubAddr = "0x5d9144d2d017386519a7134fcc7f1e4ba22f920c";
    const ponsAddr = "0x39dbed3a2bd333467115de45665cc57f813c4571";
    const origFetch = globalThis.fetch;

    let simMode: "revert_code3" | "revert_call_exception" | "ok" | "http_502" | "insufficient_funds" = "revert_code3";
    let estimateCalls = 0;
    let lastEstimateParams: unknown = null;

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u === "https://api.unrealized.trade/healthz") {
        return new Response(
          JSON.stringify({ status: { tickers: [{ symbol: "ETH", usd: 2000 }] } }),
          { status: 200 },
        );
      }
      if (u === "https://api.relay.link/quote/v3") {
        return new Response(
          JSON.stringify({
            steps: [
              {
                id: "swap",
                items: [
                  {
                    data: {
                      to: "0xbd665831a520182e944af92b23a317791c5d8efa",
                      value: "500000000000000",
                      data: "0xdeadbeef",
                    },
                  },
                ],
              },
            ],
            details: {
              currencyOut: {
                amount: "9500000000000000000",
                minimumAmount: "9215000000000000000",
                amountUsd: "0.99",
              },
            },
          }),
          { status: 200 },
        );
      }
      if (u === "https://hood-primary.invalid" || u === "https://hood-backup.invalid") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: unknown[] };
        expect(body.method).toBe("eth_estimateGas");
        estimateCalls += 1;
        lastEstimateParams = body.params;
        if (simMode === "revert_code3") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              error: {
                code: 3,
                message: "execution reverted: SafeMath: subtraction overflow",
                data: "0x08c379a0",
              },
            }),
            { status: 200 },
          );
        }
        if (simMode === "revert_call_exception") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              error: { code: -32000, message: "CALL_EXCEPTION: router reverted" },
            }),
            { status: 200 },
          );
        }
        if (simMode === "ok") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x45bed" }), { status: 200 });
        }
        if (simMode === "http_502") {
          return new Response("Bad Gateway", { status: 502 });
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32000, message: "insufficient funds for gas * price + value: have 0 want 500000000000000" },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch in quoteBuy simulation test: ${u}`);
    }) as typeof fetch;

    try {
      const exec = new EvmExecutor({
        chain: "robinhood",
        chainId: 4663,
        privateKeyHex: floatPriv,
        rpcs: ["https://hood-primary.invalid", "https://hood-backup.invalid"],
        dustWei: 22_000_000_000_000n,
      });

      // (a) Contract revert (execution reverted / code 3) rejects immediately before Layer 1 payment without hitting backup RPC
      simMode = "revert_code3";
      estimateCalls = 0;
      await expect(exec.quoteBuy(shrubAddr, 1, 300, 0)).rejects.toThrow(
        "Token contract reverted swap simulation on robinhood (unsupported fee-on-transfer tax or honeypot)",
      );
      expect(estimateCalls).toBe(1);
      expect(lastEstimateParams).toEqual([
        {
          from: floatAddr,
          to: "0xbd665831a520182e944af92b23a317791c5d8efa",
          value: "0x1c6bf52634000",
          data: "0xdeadbeef",
        },
      ]);

      // Also catches CALL_EXCEPTION without code 3
      simMode = "revert_call_exception";
      await expect(exec.quoteBuy(shrubAddr, 1, 300, 0)).rejects.toThrow(/unsupported fee-on-transfer tax or honeypot/);

      // (b) Clean eth_estimateGas simulation returns quote cleanly
      simMode = "ok";
      const okQuote = await exec.quoteBuy(ponsAddr, 1, 300, 0);
      expect(okQuote.chain).toBe("robinhood");
      expect(okQuote.tokenOut).toBe(ponsAddr);
      expect(okQuote.expectedOut).toBe("9500000000000000000");

      // (c) Transient HTTP 502 transport failure does NOT false-reject the quote
      simMode = "http_502";
      const degraded502 = await exec.quoteBuy(ponsAddr, 1, 300, 0);
      expect(degraded502.expectedOut).toBe("9500000000000000000");

      // Non-revert insufficient-balance RPC error also does NOT false-reject the quote
      simMode = "insufficient_funds";
      const degradedFunds = await exec.quoteBuy(ponsAddr, 1, 300, 0);
      expect(degradedFunds.expectedOut).toBe("9500000000000000000");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("NearExecutor routes via Rhea SmartRouter direct findPath (single-hop RHEA, 2-hop PEARL, split validation, slippage fallback) and falls back to Intear on empty routes", async () => {
    const kp = KeyPair.fromRandom("ed25519");
    const floatId = "b".repeat(64);
    const wWallet = deriveFreshWallet(new Uint8Array(32).fill(0x66), "near", 0);
    const usdcContract = "17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";
    const origFetch = globalThis.fetch;

    type SmartMode =
      | "single_hop"
      | "two_hop_pearl"
      | "empty_routes"
      | "bad_split_sum"
      | "missing_min_out"
      | "multi_route_missing_min_out"
      | "sell_single_hop";
    let mode: SmartMode = "single_hop";
    let rheaHits = 0;
    let intearHits = 0;
    let lastRheaUrl = "";

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u === "https://api.unrealized.trade/healthz") {
        return new Response(JSON.stringify({ status: { nearUsd: 2.0 } }), { status: 200 });
      }
      if (u.startsWith("https://smartrouter.rhea.finance/findPath")) {
        rheaHits += 1;
        lastRheaUrl = u;
        const parsed = new URL(u);
        const amtIn = parsed.searchParams.get("amountIn") ?? "500000000000000000000000";
        const tIn = parsed.searchParams.get("tokenIn") ?? "wrap.near";
        const tOut = parsed.searchParams.get("tokenOut") ?? "token.rhealab.near";

        if (mode === "single_hop") {
          return new Response(
            JSON.stringify({
              result_code: 0,
              result_data: {
                routes: [
                  {
                    pools: [
                      {
                        pool_id: "6458",
                        token_in: tIn,
                        token_out: tOut,
                        amount_in: amtIn,
                        amount_out: "0",
                        min_amount_out: "54229429038901832486",
                      },
                    ],
                    amount_in: amtIn,
                    min_amount_out: "54229429038901832486",
                    amount_out: "0",
                  },
                ],
                contract_in: tIn,
                contract_out: tOut,
                amount_in: amtIn,
                amount_out: "55906627875156528337",
              },
            }),
            { status: 200 },
          );
        }
        if (mode === "two_hop_pearl") {
          return new Response(
            JSON.stringify({
              result_code: 0,
              result_data: {
                routes: [
                  {
                    pools: [
                      {
                        pool_id: "4512",
                        token_in: tIn,
                        token_out: usdcContract,
                        amount_in: amtIn,
                        amount_out: "0",
                        min_amount_out: "0",
                      },
                      {
                        pool_id: "9010",
                        token_in: usdcContract,
                        token_out: tOut,
                        amount_in: "0",
                        amount_out: "0",
                        min_amount_out: "78152302",
                      },
                    ],
                    amount_in: amtIn,
                    min_amount_out: "78152302",
                    amount_out: "0",
                  },
                ],
                contract_in: tIn,
                contract_out: tOut,
                amount_in: amtIn,
                amount_out: "80569384",
              },
            }),
            { status: 200 },
          );
        }
        if (mode === "empty_routes") {
          return new Response(
            JSON.stringify({ result_code: 0, result_data: { routes: [], amount_out: "0" } }),
            { status: 200 },
          );
        }
        if (mode === "bad_split_sum") {
          // Malformed partial split whose first-hop amount_in does NOT sum to requested amountIn
          return new Response(
            JSON.stringify({
              result_code: 0,
              result_data: {
                routes: [
                  {
                    pools: [
                      {
                        pool_id: "6458",
                        token_in: tIn,
                        token_out: tOut,
                        amount_in: "100",
                        amount_out: "0",
                        min_amount_out: "50",
                      },
                    ],
                    amount_in: "100",
                    min_amount_out: "50",
                    amount_out: "0",
                  },
                ],
                contract_in: tIn,
                contract_out: tOut,
                amount_in: amtIn,
                amount_out: "1000",
              },
            }),
            { status: 200 },
          );
        }
        if (mode === "missing_min_out") {
          return new Response(
            JSON.stringify({
              result_code: 0,
              result_data: {
                routes: [
                  {
                    pools: [
                      {
                        pool_id: "6458",
                        token_in: tIn,
                        token_out: tOut,
                        amount_in: amtIn,
                        amount_out: "0",
                        min_amount_out: "0",
                      },
                    ],
                    amount_in: amtIn,
                    min_amount_out: "0",
                    amount_out: "0",
                  },
                ],
                contract_in: tIn,
                contract_out: tOut,
                amount_in: amtIn,
                amount_out: "10000",
              },
            }),
            { status: 200 },
          );
        }
        if (mode === "multi_route_missing_min_out") {
          const totalIn = BigInt(amtIn);
          const halfIn = totalIn / 2n;
          const restIn = totalIn - halfIn;
          return new Response(
            JSON.stringify({
              result_code: 0,
              result_data: {
                routes: [
                  {
                    pools: [
                      {
                        pool_id: "6458",
                        token_in: tIn,
                        token_out: tOut,
                        amount_in: halfIn.toString(),
                        amount_out: "0",
                        min_amount_out: "4850",
                      },
                    ],
                    amount_in: halfIn.toString(),
                    min_amount_out: "4850",
                    amount_out: "0",
                  },
                  {
                    pools: [
                      {
                        pool_id: "6459",
                        token_in: tIn,
                        token_out: tOut,
                        amount_in: restIn.toString(),
                        amount_out: "0",
                        min_amount_out: "0",
                      },
                    ],
                    amount_in: restIn.toString(),
                    min_amount_out: "0",
                    amount_out: "0",
                  },
                ],
                contract_in: tIn,
                contract_out: tOut,
                amount_in: amtIn,
                amount_out: "10000",
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            result_code: 0,
            result_data: {
              routes: [
                {
                  pools: [
                    {
                      pool_id: "6458",
                      token_in: tIn,
                      token_out: tOut,
                      amount_in: amtIn,
                      amount_out: "0",
                      min_amount_out: "485000000000000000000000",
                    },
                  ],
                  amount_in: amtIn,
                  min_amount_out: "485000000000000000000000",
                  amount_out: "0",
                },
              ],
              contract_in: tIn,
              contract_out: tOut,
              amount_in: amtIn,
              amount_out: "500000000000000000000000",
            },
          }),
          { status: 200 },
        );
      }
      if (u.startsWith("https://router.intear.tech/route")) {
        intearHits += 1;
        if (mode === "missing_min_out") {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        const innerArgs = Buffer.from(
          JSON.stringify({
            receiver_id: "v2.ref-finance.near",
            msg: JSON.stringify({
              actions: [{ pool_id: 777, token_in: "wrap.near", token_out: "token.rhealab.near", min_amount_out: "100" }],
            }),
          }),
        ).toString("base64");
        return new Response(
          JSON.stringify([
            {
              dex_id: "Rhea",
              estimated_amount: { amount_out: "999000" },
              worst_case_amount: { amount_out: "969000" },
              execution_instructions: [
                {
                  NearTransaction: {
                    receiver_id: "wrap.near",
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
        if (p.request_type === "view_access_key") return ok({ nonce: "10" });
        if (p.request_type === "call_function" && p.method_name === "storage_balance_bounds") {
          return ok({ result: [...Buffer.from(JSON.stringify({ min: "1250000000000000000000" }))] });
        }
        if (p.request_type === "call_function" && p.method_name === "ft_balance_of") {
          return ok({ result: [...Buffer.from(JSON.stringify("500000000000000000000000"))] });
        }
      }
      throw new Error(`Unexpected fetch in Rhea SmartRouter test: ${u}`);
    }) as typeof fetch;

    try {
      const near = new NearExecutor({
        accountId: floatId,
        privateKey: kp.toString(),
        rpcs: ["https://near-sr-a.invalid", "https://near-sr-b.invalid"],
      });

      // 1) Single-hop RHEA parallel quote: SmartRouter beats Intear by output
      mode = "single_hop";
      const qRhea = await near.quoteBuy("token.rhealab.near", 1, 300, 0);
      expect(rheaHits).toBe(1);
      expect(intearHits).toBe(1);
      expect(new URL(lastRheaUrl).searchParams.get("pathDeep")).toBe("3");
      expect(new URL(lastRheaUrl).searchParams.get("slippage")).toBe("0.03");
      expect(qRhea.expectedOut).toBe("55906627875156528337");
      expect(qRhea.minAmountOut).toBe("54229429038901832486");
      const rheaCtx = qRhea.rawContext as { actions: Array<Record<string, unknown>> };
      expect(rheaCtx.actions).toEqual([
        {
          pool_id: 6458,
          token_in: "wrap.near",
          token_out: "token.rhealab.near",
          amount_in: qRhea.amountInNative,
          min_amount_out: "54229429038901832486",
        },
      ]);

      // 2) 2-hop PEARL direct quote: hop 0 keeps amount_in, hop 1 OMITS "0" amount_in, pool_ids are integers
      mode = "two_hop_pearl";
      const qPearl = await near.quoteBuy("prl.omft.near", 1, 300, 0);
      expect(rheaHits).toBe(2);
      expect(intearHits).toBe(2);
      expect(qPearl.expectedOut).toBe("80569384");
      expect(qPearl.minAmountOut).toBe("78152302");
      const pearlCtx = qPearl.rawContext as { actions: Array<Record<string, unknown>> };
      expect(pearlCtx.actions).toEqual([
        {
          pool_id: 4512,
          token_in: "wrap.near",
          token_out: usdcContract,
          amount_in: qPearl.amountInNative,
          min_amount_out: "0",
        },
        {
          pool_id: 9010,
          token_in: usdcContract,
          token_out: "prl.omft.near",
          min_amount_out: "78152302",
        },
      ]);
      expect("amount_in" in pearlCtx.actions[1]!).toBe(false);

      // 3) Single-route missing/zero min_amount_out populates final hop's on-chain min_amount_out with fallbackMinOut (> 0)
      mode = "missing_min_out";
      const qSlip = await near.quoteBuy("token.rhealab.near", 1, 300, 0);
      expect(qSlip.expectedOut).toBe("10000");
      expect(qSlip.minAmountOut).toBe("9700");
      const slipCtx = qSlip.rawContext as { actions: Array<Record<string, unknown>> };
      expect(slipCtx.actions).toEqual([
        {
          pool_id: 6458,
          token_in: "wrap.near",
          token_out: "token.rhealab.near",
          amount_in: qSlip.amountInNative,
          min_amount_out: "9700",
        },
      ]);
      expect(intearHits).toBe(3);

      // 3b) Multi-route response missing per-route min_amount_out is rejected cleanly and falls back to Intear (never submits min_amount_out: "0")
      mode = "multi_route_missing_min_out";
      const qMultiMissingMin = await near.quoteBuy("token.rhealab.near", 1, 300, 0);
      expect(intearHits).toBe(4);
      expect(qMultiMissingMin.expectedOut).toBe("999000");
      expect(qMultiMissingMin.minAmountOut).toBe("969030");

      // 4) Empty routes from Rhea SmartRouter seamlessly fall back to Intear
      mode = "empty_routes";
      const qFallback = await near.quoteBuy("token.rhealab.near", 1, 300, 0);
      expect(intearHits).toBe(5);
      expect(qFallback.expectedOut).toBe("999000");
      expect(qFallback.minAmountOut).toBe("969030");

      // 5) Malformed split-route amount_in sum mismatch is rejected and falls back to Intear
      mode = "bad_split_sum";
      const qBadSplit = await near.quoteBuy("token.rhealab.near", 1, 300, 0);
      expect(intearHits).toBe(6);
      expect(qBadSplit.expectedOut).toBe("999000");

      // 6) prepareSell ALSO queries SmartRouter + Intear in parallel and picks best route
      mode = "sell_single_hop";
      const sellPrep = await near.prepareSell({
        quoteId: "sell_rhea_direct_1",
        tokenAddress: "token.rhealab.near",
        amountIn: "500000000000000000000000",
        walletAddressW: wWallet.address,
        walletPublicKeyW: wWallet.publicKey,
        slippageBps: 300,
      });
      expect(intearHits).toBe(7);
      expect(sellPrep.expectedOut).toBe("500000000000000000000000");
      expect(sellPrep.minAmountOut).toBe("485000000000000000000000");
      expect(sellPrep.signingPayload.kind).toBe("near-delegate");
      if (sellPrep.signingPayload.kind !== "near-delegate") throw new Error("unexpected");
      const outerArgs = JSON.parse(sellPrep.signingPayload.actions[0]!.argsJson) as { receiver_id: string; msg: string };
      expect(outerArgs.receiver_id).toBe("v2.ref-finance.near");
      const innerMsg = JSON.parse(outerArgs.msg) as { actions: Array<Record<string, unknown>> };
      expect(innerMsg.actions[0]).toEqual({
        pool_id: 6458,
        token_in: "token.rhealab.near",
        token_out: "wrap.near",
        amount_in: "500000000000000000000000",
        min_amount_out: "485000000000000000000000",
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("EvmExecutor and fetchRebalanceQuotes call Relay /quote/v3 with x-api-key header, parse flattened v3 step.data for buys & 2-step sells, and keep v2 step.items compatibility", async () => {
    const floatPriv = "0x" + "11".repeat(32);
    const wAccount = privateKeyToAccount(("0x" + "44".repeat(32)) as `0x${string}`);
    const assetAddr = "0x940181a94a35a4569e4529a3cdfb74e38fd98631";
    const routerAddr = "0x3333333333333333333333333333333333333333";
    const origFetch = globalThis.fetch;

    const seenRelayHeaders: Array<Record<string, string>> = [];
    let relayMode: "v3_buy" | "v3_sell_two_step" | "v3_data_with_meta_items" | "v2_buy_compat" = "v3_buy";

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u === "https://api.unrealized.trade/healthz") {
        return new Response(JSON.stringify({ status: { tickers: [{ symbol: "ETH", usd: 2000 }] } }), { status: 200 });
      }
      if (u === "https://api.relay.link/quote/v3") {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        seenRelayHeaders.push({ ...hdrs });

        if (relayMode === "v3_buy") {
          return new Response(
            JSON.stringify({
              steps: [
                {
                  id: "swap",
                  data: {
                    from: wAccount.address,
                    to: routerAddr,
                    value: "500000000000000",
                    data: "0xdeadbeef",
                    chainId: 8453,
                    gas: "220000",
                    maxFeePerGas: "10000000",
                    maxPriorityFeePerGas: "1000000",
                  },
                },
              ],
              details: {
                timeEstimate: 1,
                currencyIn: { amountUsd: "2.00" },
                currencyOut: { amount: "5000000000000000000", minimumAmount: "4850000000000000000", amountUsd: "1.98" },
              },
            }),
            { status: 200 },
          );
        }
        if (relayMode === "v3_sell_two_step") {
          return new Response(
            JSON.stringify({
              steps: [
                {
                  id: "approve",
                  data: {
                    from: wAccount.address,
                    to: assetAddr,
                    value: "0",
                    data: "0x095ea7b30000000000000000000000003333333333333333333333333333333333333333",
                    chainId: 8453,
                    gas: "55000",
                  },
                },
                {
                  id: "swap",
                  data: {
                    from: wAccount.address,
                    to: routerAddr,
                    value: "0",
                    data: "0xabcd1234",
                    chainId: 8453,
                    gas: "250000",
                  },
                },
              ],
              details: {
                currencyOut: { amount: "500000000000000", minimumAmount: "485000000000000", amountUsd: "1.00" },
              },
            }),
            { status: 200 },
          );
        }
        if (relayMode === "v3_data_with_meta_items") {
          return new Response(
            JSON.stringify({
              steps: [
                {
                  id: "swap",
                  items: [{ status: "incomplete" }],
                  data: { to: routerAddr, value: "500000000000000", data: "0xcafebabe" },
                },
              ],
              details: {
                currencyOut: { amount: "5500000000000000000", minimumAmount: "5335000000000000000", amountUsd: "1.99" },
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            steps: [
              {
                id: "swap",
                items: [{ data: { to: routerAddr, value: "500000000000000", data: "0xbeefcafe" } }],
              },
            ],
            details: {
              timeEstimate: 2,
              currencyIn: { amountUsd: "2.00" },
              currencyOut: { amount: "6000000000000000000", minimumAmount: "5820000000000000000", amountUsd: "1.97" },
            },
          }),
          { status: 200 },
        );
      }

      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: unknown[] };
      const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
      if (body.method === "eth_estimateGas") return ok("0x30d40");
      if (body.method === "eth_call") return ok("0x" + (1_000_000n).toString(16).padStart(64, "0"));
      if (body.method === "eth_getTransactionCount") return ok("0x7");
      if (body.method === "eth_getBlockByNumber") return ok({ baseFeePerGas: "0x989680" });
      if (body.method === "eth_maxPriorityFeePerGas") return ok("0x3b9aca0");
      throw new Error(`Unexpected EVM RPC in Relay v3 test: ${body.method} (${u})`);
    }) as typeof fetch;

    try {
      const cfg = loadConfigFromEnv({ RELAY_API_KEY: "  relay-demo-key  " });
      expect(cfg.secrets.relayApiKey).toBe("relay-demo-key");

      const evm = new EvmExecutor({
        chain: "base",
        chainId: 8453,
        privateKeyHex: floatPriv,
        rpcs: ["https://base-v3-a.invalid", "https://base-v3-b.invalid"],
        dustWei: 22_000_000_000_000n,
        relayApiKey: cfg.secrets.relayApiKey,
      });

      // 1) Relay v3 flattened buy step + x-api-key header (never Authorization: Bearer)
      relayMode = "v3_buy";
      const buyQ = await evm.quoteBuy(assetAddr, 1, 300, 0);
      expect(buyQ.expectedOut).toBe("5000000000000000000");
      expect((buyQ.rawContext as { routerTo: string; routerData: string }).routerTo).toBe(routerAddr);
      expect((buyQ.rawContext as { routerTo: string; routerData: string }).routerData).toBe("0xdeadbeef");
      expect(seenRelayHeaders[0]?.["x-api-key"]).toBe("relay-demo-key");
      expect(seenRelayHeaders[0]?.authorization).toBeUndefined();

      // 2) Relay v3 flattened 2-step sell (approve + swap) with sequential nonces
      relayMode = "v3_sell_two_step";
      const sellPrep = await evm.prepareSell({
        quoteId: "relay_v3_sell_1",
        tokenAddress: assetAddr,
        amountIn: "500000",
        walletAddressW: wAccount.address,
        slippageBps: 300,
      });
      expect(sellPrep.signingPayload.kind).toBe("evm-steps");
      if (sellPrep.signingPayload.kind !== "evm-steps") throw new Error("unexpected");
      expect(sellPrep.signingPayload.steps).toHaveLength(2);
      expect(sellPrep.signingPayload.steps[0]).toMatchObject({
        stepId: "approve",
        to: assetAddr,
        nonce: 7,
      });
      expect(sellPrep.signingPayload.steps[1]).toMatchObject({
        stepId: "swap",
        to: routerAddr,
        data: "0xabcd1234",
        nonce: 8,
      });
      expect(seenRelayHeaders[1]?.["x-api-key"]).toBe("relay-demo-key");

      // 3) Flattened v3 step.data still extracts cleanly when step.items contains non-tx metadata
      relayMode = "v3_data_with_meta_items";
      const buyMetaItems = await evm.quoteBuy(assetAddr, 1, 300, 0);
      expect(buyMetaItems.expectedOut).toBe("5500000000000000000");
      expect((buyMetaItems.rawContext as { routerData: string }).routerData).toBe("0xcafebabe");

      // 4) Legacy Relay v2 step.items[0].data compatibility when no API key is configured
      const evmNoKey = new EvmExecutor({
        chain: "base",
        chainId: 8453,
        privateKeyHex: floatPriv,
        rpcs: ["https://base-v3-a.invalid", "https://base-v3-b.invalid"],
        dustWei: 22_000_000_000_000n,
      });
      relayMode = "v2_buy_compat";
      const buyCompat = await evmNoKey.quoteBuy(assetAddr, 1, 300, 0);
      expect(buyCompat.expectedOut).toBe("6000000000000000000");
      expect((buyCompat.rawContext as { routerData: string }).routerData).toBe("0xbeefcafe");
      expect(seenRelayHeaders[3]?.["x-api-key"]).toBeUndefined();

      // 5) fetchRebalanceQuotes calls /quote/v3 with x-api-key and parses both v3 & v2 step shapes
      relayMode = "v3_buy";
      const rebalQuotes = await fetchRebalanceQuotes({
        relayApiKey: "relay-rebal-key",
        hoodAddr: wAccount.address,
        baseAddr: wAccount.address,
        solAddr: "GLWAiWU726MQPCFGwZjFFGT2qADL39Wj2LJh6sSyBt6u",
        nearId: "a".repeat(64),
      });
      expect(rebalQuotes).toHaveLength(2);
      expect(rebalQuotes[0]?.provider).toBe("relay");
      expect(seenRelayHeaders[4]?.["x-api-key"]).toBe("relay-rebal-key");
      expect(seenRelayHeaders[5]?.["x-api-key"]).toBe("relay-rebal-key");

      // 6) Multi-tx buy quotes and buy re-quotes are rejected cleanly instead of silently dropping step 2
      relayMode = "v3_sell_two_step";
      await expect(evm.quoteBuy(assetAddr, 1, 300, 0)).rejects.toThrow(
        "Relay base buy quote returned 2 tx steps (expected 1)",
      );
      await expect(evm.executeBuy(buyQ, wAccount.address)).rejects.toThrow(
        "Relay base buy re-quote returned 2 tx steps (expected 1)",
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("NearExecutor parallel best-route quoting picks RheaDcl when DCL beats V1, prefers Rhea V1 on win or exact tie, and sends max_wait_ms=1000 & dexes=Rhea,RheaDcl", async () => {
    const kp = KeyPair.fromRandom("ed25519");
    const floatId = "c".repeat(64);
    const qtc = "qtc.omft.near";
    const usdc = "17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";
    const dclPools = [`${usdc}|wrap.near|100`, `${usdc}|${qtc}|2000`];
    const origFetch = globalThis.fetch;

    type QuoteCase = "dcl_13x_better" | "v1_beats_dcl" | "exact_tie" | "malformed_dcl_fallback";
    let qCase: QuoteCase = "dcl_13x_better";
    let lastIntearUrl = "";

    const makeDclRoute = (
      expectedOut: string,
      minOut: string | undefined,
      worstOut: string | undefined,
      poolIds: unknown = dclPools,
      outputToken = qtc,
    ) => {
      const swapObj: Record<string, unknown> = {
        pool_ids: poolIds,
        output_token: outputToken,
        skip_unwrap_near: true,
      };
      if (minOut !== undefined) swapObj.min_output_amount = minOut;
      const args = Buffer.from(
        JSON.stringify({
          receiver_id: "dclv2.ref-labs.near",
          amount: "500000000000000000000000",
          msg: JSON.stringify({ Swap: swapObj }),
        }),
      ).toString("base64");
      return {
        dex_id: "RheaDcl",
        estimated_amount: { amount_out: expectedOut },
        worst_case_amount: worstOut !== undefined ? { amount_out: worstOut } : {},
        execution_instructions: [
          {
            NearTransaction: {
              receiver_id: "wrap.near",
              actions: [{ FunctionCall: { method_name: "ft_transfer_call", args } }],
            },
          },
        ],
      };
    };

    const makeV1SmartResp = (amountIn: string, expectedOut: string, minOut: string) => ({
      result_code: 0,
      result_data: {
        routes: [
          {
            pools: [
              {
                pool_id: "5500",
                token_in: "wrap.near",
                token_out: qtc,
                amount_in: amountIn,
                min_amount_out: minOut,
              },
            ],
            amount_in: amountIn,
            min_amount_out: minOut,
          },
        ],
        contract_in: "wrap.near",
        contract_out: qtc,
        amount_in: amountIn,
        amount_out: expectedOut,
      },
    });

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u === "https://api.unrealized.trade/healthz") {
        return new Response(JSON.stringify({ status: { nearUsd: 2.0 } }), { status: 200 });
      }
      if (u.startsWith("https://smartrouter.rhea.finance/findPath")) {
        const amtIn = new URL(u).searchParams.get("amountIn") ?? "500000000000000000000000";
        if (qCase === "dcl_13x_better") {
          return new Response(JSON.stringify(makeV1SmartResp(amtIn, "3200000000", "3100000000")), { status: 200 });
        }
        if (qCase === "v1_beats_dcl") {
          return new Response(JSON.stringify(makeV1SmartResp(amtIn, "50000000000", "48500000000")), { status: 200 });
        }
        if (qCase === "exact_tie") {
          return new Response(JSON.stringify(makeV1SmartResp(amtIn, "42000000000", "40740000000")), { status: 200 });
        }
        return new Response(JSON.stringify(makeV1SmartResp(amtIn, "3200000000", "3100000000")), { status: 200 });
      }
      if (u.startsWith("https://router.intear.tech/route")) {
        lastIntearUrl = u;
        if (qCase === "dcl_13x_better") {
          return new Response(
            JSON.stringify([makeDclRoute("42804024372", "41519903641", "41519903641")]),
            { status: 200 },
          );
        }
        if (qCase === "v1_beats_dcl") {
          return new Response(
            JSON.stringify([makeDclRoute("42000000000", "40740000000", "40740000000")]),
            { status: 200 },
          );
        }
        if (qCase === "exact_tie") {
          return new Response(
            JSON.stringify([makeDclRoute("42000000000", "40740000000", "40740000000")]),
            { status: 200 },
          );
        }
        // Malformed DCL routes (bad pool_id separator, 4 hops, wrong output_token) must all be rejected
        return new Response(
          JSON.stringify([
            makeDclRoute("99999999999", "90000000000", "90000000000", ["bad_pool_without_pipes"]),
            makeDclRoute("99999999999", "90000000000", "90000000000", ["a|b|1", "b|c|1", "c|d|1", "d|e|1"]),
            makeDclRoute("99999999999", "90000000000", "90000000000", dclPools, "wrong.token.near"),
          ]),
          { status: 200 },
        );
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: Record<string, unknown> };
      if (body.method === "query" && body.params.method_name === "storage_balance_bounds") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: 1, result: { result: [...Buffer.from(JSON.stringify({ min: "1250000000000000000000" }))] } }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch: ${u}`);
    }) as typeof fetch;

    try {
      const near = new NearExecutor({
        accountId: floatId,
        privateKey: kp.toString(),
        rpcs: ["https://near-dcl-q1.invalid", "https://near-dcl-q2.invalid"],
      });

      // 1) DCL 13x better than V1 -> picks RheaDcl and passes max_wait_ms=1000 & dexes=Rhea,RheaDcl
      qCase = "dcl_13x_better";
      const qDcl = await near.quoteBuy(qtc, 1, 300, 0);
      const parsedIntear = new URL(lastIntearUrl);
      expect(parsedIntear.searchParams.get("max_wait_ms")).toBe("1000");
      expect(parsedIntear.searchParams.get("dexes")).toBe("Rhea,RheaDcl");
      expect(qDcl.expectedOut).toBe("42804024372");
      expect(qDcl.minAmountOut).toBe("41519903641");
      expect(qDcl.rawContext).toMatchObject({ routeKind: "rhea-dcl", poolIds: dclPools });

      // 2) V1 beats DCL -> picks Rhea V1
      qCase = "v1_beats_dcl";
      const qV1 = await near.quoteBuy(qtc, 1, 300, 0);
      expect(qV1.expectedOut).toBe("50000000000");
      expect(qV1.rawContext).toMatchObject({ routeKind: "rhea-v1" });

      // 3) Exact tie -> prefers Rhea V1 (atomic 1-tx delivery)
      qCase = "exact_tie";
      const qTie = await near.quoteBuy(qtc, 1, 300, 0);
      expect(qTie.expectedOut).toBe("42000000000");
      expect(qTie.rawContext).toMatchObject({ routeKind: "rhea-v1" });

      // 4) Malformed DCL candidates are rejected; valid V1 candidate wins
      qCase = "malformed_dcl_fallback";
      const qClean = await near.quoteBuy(qtc, 1, 300, 0);
      expect(qClean.expectedOut).toBe("3200000000");
      expect(qClean.rawContext).toMatchObject({ routeKind: "rhea-v1" });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("NearExecutor quoteBuy + executeBuy on rhea-dcl batches recipientW + floatId storage into ONE tx, calls dclv2.ref-labs.near with hop-based gas, and delivers via ft_transfer", async () => {
    const kp = KeyPair.fromRandom("ed25519");
    const floatId = "d".repeat(64);
    const recipientW = "e".repeat(64);
    const qtc = "qtc.omft.near";
    const usdc = "17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";
    const twoHopPools = [`${usdc}|wrap.near|100`, `${usdc}|${qtc}|2000`];
    const origFetch = globalThis.fetch;

    let wRegistered = false;
    let floatRegistered = false;
    let floatTokBal = 0n;
    let wTokBal = 0n;
    const sentTxBuffers: Buffer[] = [];
    const storageCheckedFor: string[] = [];

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u === "https://api.unrealized.trade/healthz") {
        return new Response(JSON.stringify({ status: { nearUsd: 2.0 } }), { status: 200 });
      }
      if (u.startsWith("https://smartrouter.rhea.finance/findPath")) {
        return new Response(JSON.stringify({ result_code: 0, result_data: { routes: [], amount_out: "0" } }), { status: 200 });
      }
      if (u.startsWith("https://router.intear.tech/route")) {
        const dclArgs = Buffer.from(
          JSON.stringify({
            receiver_id: "dclv2.ref-labs.near",
            amount: "500000000000000000000000",
            msg: JSON.stringify({
              Swap: {
                pool_ids: twoHopPools,
                output_token: qtc,
                min_output_amount: "41519903641",
                skip_unwrap_near: true,
              },
            }),
          }),
        ).toString("base64");
        return new Response(
          JSON.stringify([
            {
              dex_id: "RheaDcl",
              estimated_amount: { amount_out: "42804024372" },
              worst_case_amount: { amount_out: "41519903641" },
              execution_instructions: [
                {
                  NearTransaction: {
                    receiver_id: "wrap.near",
                    actions: [{ FunctionCall: { method_name: "ft_transfer_call", args: dclArgs } }],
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
        if (p.request_type === "view_account" && p.account_id === recipientW) {
          return ok({ amount: "2000000000000000000000" });
        }
        if (p.request_type === "view_access_key") {
          return ok({ nonce: "400" });
        }
        if (p.request_type === "call_function") {
          const decodedArgs = JSON.parse(Buffer.from(String(p.args_base64), "base64").toString()) as { account_id?: string };
          if (p.method_name === "storage_balance_bounds") {
            return ok({ result: [...Buffer.from(JSON.stringify({ min: "1250000000000000000000" }))] });
          }
          if (p.account_id === "wrap.near" && p.method_name === "ft_balance_of") {
            return ok({ result: [...Buffer.from(JSON.stringify("5000000000000000000000000"))] });
          }
          if (p.account_id === qtc && p.method_name === "storage_balance_of") {
            storageCheckedFor.push(decodedArgs.account_id ?? "");
            const isReg = decodedArgs.account_id === recipientW ? wRegistered : floatRegistered;
            return ok({ result: [...Buffer.from(JSON.stringify(isReg ? { total: "1250000000000000000000" } : null))] });
          }
          if (p.account_id === qtc && p.method_name === "ft_balance_of") {
            const bal = decodedArgs.account_id === recipientW ? wTokBal : floatTokBal;
            return ok({ result: [...Buffer.from(JSON.stringify(bal.toString()))] });
          }
        }
      }
      if (body.method === "send_tx") {
        const raw = Buffer.from(String(body.params.signed_tx_base64), "base64");
        sentTxBuffers.push(raw);
        const step = sentTxBuffers.length;
        if (step === 1) {
          // Single batched tx registering BOTH recipientW and floatId storage on qtc
          wRegistered = true;
          floatRegistered = true;
        } else if (step === 2) {
          // DCL swap on wrap.near -> dclv2.ref-labs.near -> credits floatId
          floatTokBal += 42_500_000_000n;
        } else if (step === 3) {
          // ft_transfer exact floatDelta from floatId -> recipientW
          floatTokBal -= 42_500_000_000n;
          wTokBal += 42_500_000_000n;
        }
        return ok({
          final_execution_status: "EXECUTED_OPTIMISTIC",
          status: { SuccessValue: "" },
          receipts_outcome: [{ outcome: { status: { SuccessValue: "" } } }],
        });
      }
      throw new Error(`Unexpected DCL buy call: ${u} ${JSON.stringify(init?.body ?? "")}`);
    }) as typeof fetch;

    const near = new NearExecutor({
      accountId: floatId,
      privateKey: kp.toString(),
      rpcs: ["https://near-dcl-buy-a.invalid", "https://near-dcl-buy-b.invalid"],
    });
    try {
      const quote = await near.quoteBuy(qtc, 1, 300, 0);
      expect(quote.rawContext).toMatchObject({ routeKind: "rhea-dcl", poolIds: twoHopPools });

      const res = await near.executeBuy(quote, recipientW);
      expect(storageCheckedFor).toContain(recipientW);
      expect(storageCheckedFor).toContain(floatId);
      expect(sentTxBuffers).toHaveLength(3);
      expect(res.deliveredAmount).toBe("42500000000");
      // additionalTxHashes includes 1 batched storage tx + DCL swap tx
      expect(res.additionalTxHashes).toHaveLength(2);

      // Verify tx #1 batches BOTH recipientW and floatId storage_deposit actions into ONE tx on qtc
      const storageTxStr = sentTxBuffers[0]!.toString("utf8");
      expect(storageTxStr).toContain(`"account_id":"${recipientW}"`);
      expect(storageTxStr).toContain(`"account_id":"${floatId}"`);

      // Verify tx #2 (DCL swap) targets dclv2.ref-labs.near with exact Swap msg and 125 TGas (2-hop)
      const swapTxBuf = sentTxBuffers[1]!;
      expect(swapTxBuf.toString("utf8")).toContain("ft_transfer_call");
      const swapArgsOffset = swapTxBuf.indexOf(Buffer.from('{"receiver_id":"dclv2.ref-labs.near"'));
      expect(swapArgsOffset).toBeGreaterThan(4);
      const swapArgsLen = swapTxBuf.readUInt32LE(swapArgsOffset - 4);
      const parsedSwapArgs = JSON.parse(swapTxBuf.subarray(swapArgsOffset, swapArgsOffset + swapArgsLen).toString("utf8")) as {
        receiver_id: string;
        amount: string;
        msg: string;
      };
      expect(parsedSwapArgs.receiver_id).toBe("dclv2.ref-labs.near");
      expect(JSON.parse(parsedSwapArgs.msg)).toEqual({
        Swap: {
          pool_ids: twoHopPools,
          output_token: qtc,
          min_output_amount: "41519903641",
          skip_unwrap_near: true,
        },
      });
      const expected2HopGas = Buffer.alloc(8);
      expected2HopGas.writeBigUInt64LE(125n * 10n ** 12n);
      expect(swapTxBuf.includes(expected2HopGas)).toBe(true);

      // Verify tx #3 (delivery) calls ft_transfer on qtc -> recipientW for exact floatDelta (42500000000) with 30 TGas
      const deliveryTxStr = sentTxBuffers[2]!.toString("utf8");
      expect(deliveryTxStr).toContain("ft_transfer");
      expect(deliveryTxStr).toContain(`"receiver_id":"${recipientW}"`);
      expect(deliveryTxStr).toContain('"amount":"42500000000"');
      const expectedTransferGas = Buffer.alloc(8);
      expectedTransferGas.writeBigUInt64LE(30n * 10n ** 12n);
      expect(sentTxBuffers[2]!.includes(expectedTransferGas)).toBe(true);
    } finally {
      await near.flushPendingInits();
      globalThis.fetch = origFetch;
    }
  });

  it("NearExecutor prepareSell + submitSell on rhea-dcl signs ft_transfer to floatId, verifies NEP-366 sig, relays, swaps via dclv2.ref-labs.near, and verifies wNEAR delta", async () => {
    const floatKp = KeyPair.fromRandom("ed25519");
    const wWallet = deriveFreshWallet(new Uint8Array(32).fill(0x88), "near", 0);
    const floatId = "f".repeat(64);
    const qtc = "qtc.omft.near";
    const usdc = "17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";
    const dclSellPools = [`${usdc}|${qtc}|2000`, `${usdc}|wrap.near|100`];
    const origFetch = globalThis.fetch;

    let floatRegisteredOnQtc = false;
    let floatQtcBal = 0n;
    let wNearFloatBal = 1_000_000_000_000_000_000_000_000n;
    const sentTxBuffers: Buffer[] = [];

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u === "https://api.unrealized.trade/healthz") {
        return new Response(JSON.stringify({ status: { nearUsd: 2.0 } }), { status: 200 });
      }
      if (u.startsWith("https://smartrouter.rhea.finance/findPath")) {
        return new Response(JSON.stringify({ result_code: 0, result_data: { routes: [], amount_out: "0" } }), { status: 200 });
      }
      if (u.startsWith("https://router.intear.tech/route")) {
        const dclArgs = Buffer.from(
          JSON.stringify({
            receiver_id: "dclv2.ref-labs.near",
            amount: "42500000000",
            msg: JSON.stringify({
              Swap: {
                pool_ids: dclSellPools,
                output_token: "wrap.near",
                min_output_amount: "480000000000000000000000",
                skip_unwrap_near: true,
              },
            }),
          }),
        ).toString("base64");
        return new Response(
          JSON.stringify([
            {
              dex_id: "RheaDcl",
              estimated_amount: { amount_out: "495000000000000000000000" },
              worst_case_amount: { amount_out: "480000000000000000000000" },
              execution_instructions: [
                {
                  NearTransaction: {
                    receiver_id: qtc,
                    actions: [{ FunctionCall: { method_name: "ft_transfer_call", args: dclArgs } }],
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
          return ok({ nonce: p.account_id === wWallet.address ? "60" : "500" });
        }
        if (p.request_type === "call_function") {
          const decodedArgs = JSON.parse(Buffer.from(String(p.args_base64), "base64").toString()) as { account_id?: string };
          if (p.method_name === "storage_balance_bounds") {
            return ok({ result: [...Buffer.from(JSON.stringify({ min: "1250000000000000000000" }))] });
          }
          if (p.account_id === qtc && p.method_name === "storage_balance_of") {
            return ok({
              result: [...Buffer.from(JSON.stringify(floatRegisteredOnQtc ? { total: "1250000000000000000000" } : null))],
            });
          }
          if (p.account_id === qtc && p.method_name === "ft_balance_of") {
            const bal = decodedArgs.account_id === wWallet.address ? 42_500_000_000n : floatQtcBal;
            return ok({ result: [...Buffer.from(JSON.stringify(bal.toString()))] });
          }
          if (p.account_id === "wrap.near" && p.method_name === "ft_balance_of") {
            return ok({ result: [...Buffer.from(JSON.stringify(wNearFloatBal.toString()))] });
          }
        }
      }
      if (body.method === "send_tx") {
        const raw = Buffer.from(String(body.params.signed_tx_base64), "base64");
        sentTxBuffers.push(raw);
        const step = sentTxBuffers.length;
        if (step === 1) {
          // prepareSell: storage_deposit for floatId on qtc
          floatRegisteredOnQtc = true;
        } else if (step === 2) {
          // submitSell: relay W's signed ft_transfer delegate to floatId
          floatQtcBal += 42_500_000_000n;
        } else if (step === 3) {
          // submitSell: floatId calls qtc.ft_transfer_call -> dclv2.ref-labs.near -> wrap.near
          floatQtcBal -= 42_500_000_000n;
          wNearFloatBal += 492_000_000_000_000_000_000_000n;
        }
        return ok({
          final_execution_status: "EXECUTED_OPTIMISTIC",
          status: { SuccessValue: "" },
          receipts_outcome: [{ outcome: { status: { SuccessValue: "" } } }],
        });
      }
      throw new Error(`Unexpected DCL sell call: ${u} ${JSON.stringify(init?.body ?? "")}`);
    }) as typeof fetch;

    try {
      const near = new NearExecutor({
        accountId: floatId,
        privateKey: floatKp.toString(),
        rpcs: ["https://near-dcl-sell-a.invalid", "https://near-dcl-sell-b.invalid"],
      });

      const prep = await near.prepareSell({
        quoteId: "sq_dcl_1",
        tokenAddress: qtc,
        amountIn: "42500000000",
        walletAddressW: wWallet.address,
        walletPublicKeyW: wWallet.publicKey,
        slippageBps: 300,
      });
      expect(floatRegisteredOnQtc).toBe(true);
      expect(prep.signingPayload.kind).toBe("near-delegate");
      if (prep.signingPayload.kind !== "near-delegate") throw new Error("unexpected");
      expect(prep.signingPayload.receiverId).toBe(qtc);
      expect(prep.signingPayload.actions).toHaveLength(1);
      expect(prep.signingPayload.actions[0]!.methodName).toBe("ft_transfer");
      expect(prep.signingPayload.actions[0]!.gas).toBe((30n * 10n ** 12n).toString());
      expect(prep.signingPayload.actions[0]!.deposit).toBe("1");
      expect(JSON.parse(prep.signingPayload.actions[0]!.argsJson)).toEqual({
        receiver_id: floatId,
        amount: "42500000000",
      });

      const signed = signNearDelegateAction(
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

      const res = await near.submitSell({
        quoteId: "sq_dcl_1",
        chain: "near",
        walletAddressW: wWallet.address,
        userFarId: "a".repeat(64),
        signedPayload: {
          kind: "near-delegate",
          delegateActionBase64: signed.delegateActionBase64,
          signature: signed.signature,
        },
      });

      expect(sentTxBuffers).toHaveLength(3);
      expect(res.proceedsNative).toBe("492000000000000000000000");
      expect(res.proceedsUsd).toBeCloseTo((492 / 495) * prep.expectedOutUsd, 3);
      expect(res.additionalTxHashes).toHaveLength(1);

      // Verify tx #3 (DCL sell swap) calls qtc.ft_transfer_call -> dclv2.ref-labs.near -> wrap.near with 125 TGas
      const dclSellBuf = sentTxBuffers[2]!;
      expect(dclSellBuf.toString("utf8")).toContain("ft_transfer_call");
      const sellArgsOffset = dclSellBuf.indexOf(Buffer.from('{"receiver_id":"dclv2.ref-labs.near"'));
      expect(sellArgsOffset).toBeGreaterThan(4);
      const sellArgsLen = dclSellBuf.readUInt32LE(sellArgsOffset - 4);
      const parsedSellArgs = JSON.parse(dclSellBuf.subarray(sellArgsOffset, sellArgsOffset + sellArgsLen).toString("utf8")) as {
        receiver_id: string;
        amount: string;
        msg: string;
      };
      expect(parsedSellArgs.receiver_id).toBe("dclv2.ref-labs.near");
      expect(parsedSellArgs.amount).toBe("42500000000");
      expect(JSON.parse(parsedSellArgs.msg)).toEqual({
        Swap: {
          pool_ids: dclSellPools,
          output_token: "wrap.near",
          min_output_amount: "480150000000000000000000",
          skip_unwrap_near: true,
        },
      });
      const expected2HopGas = Buffer.alloc(8);
      expected2HopGas.writeBigUInt64LE(125n * 10n ** 12n);
      expect(dclSellBuf.includes(expected2HopGas)).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("NearExecutor auto-refunds W when DCL sell swap fails post-relay, floors Intear near-zero minOut up to fallbackMinOut, and rejects disconnected/non-numeric DCL pool_ids", async () => {
    const floatKp = KeyPair.fromRandom("ed25519");
    const wWallet = deriveFreshWallet(new Uint8Array(32).fill(0x99), "near", 0);
    const floatId = "a".repeat(64);
    const qtc = "qtc.omft.near";
    const usdc = "17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";
    const validSellPools = [`${usdc}|${qtc}|2000`, `${usdc}|wrap.near|100`];
    const validBuyPools = [`${usdc}|wrap.near|100`, `${usdc}|${qtc}|2000`];
    const origFetch = globalThis.fetch;

    type AuditMode = "dcl_floor_minout" | "v1_floor_minout" | "bad_dcl_chains" | "sell_swap_fail_refund";
    let mode: AuditMode = "dcl_floor_minout";
    let floatQtcBal = 0n;
    const wNearFloatBal = 1_000_000_000_000_000_000_000_000n;
    const sentTxBuffers: Buffer[] = [];

    const mkDclEntry = (
      receiverIn: string,
      outTok: string,
      expectedOut: string,
      minOutputAmount: string,
      poolIds: string[],
    ) => {
      const args = Buffer.from(
        JSON.stringify({
          receiver_id: "dclv2.ref-labs.near",
          amount: "500000000000000000000000",
          msg: JSON.stringify({
            Swap: {
              pool_ids: poolIds,
              output_token: outTok,
              min_output_amount: minOutputAmount,
              skip_unwrap_near: true,
            },
          }),
        }),
      ).toString("base64");
      return {
        dex_id: "RheaDcl",
        estimated_amount: { amount_out: expectedOut },
        worst_case_amount: { amount_out: minOutputAmount },
        execution_instructions: [
          {
            NearTransaction: {
              receiver_id: receiverIn,
              actions: [{ FunctionCall: { method_name: "ft_transfer_call", args } }],
            },
          },
        ],
      };
    };

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u === "https://api.unrealized.trade/healthz") {
        return new Response(JSON.stringify({ status: { nearUsd: 2.0 } }), { status: 200 });
      }
      if (u.startsWith("https://smartrouter.rhea.finance/findPath")) {
        return new Response(JSON.stringify({ result_code: 0, result_data: { routes: [], amount_out: "0" } }), { status: 200 });
      }
      if (u.startsWith("https://router.intear.tech/route")) {
        if (mode === "dcl_floor_minout") {
          // Malicious/stale Intear quote with near-zero min_output_amount ("1")
          return new Response(
            JSON.stringify([mkDclEntry("wrap.near", qtc, "1000000", "1", validBuyPools)]),
            { status: 200 },
          );
        }
        if (mode === "v1_floor_minout") {
          const v1Args = Buffer.from(
            JSON.stringify({
              receiver_id: "v2.ref-finance.near",
              msg: JSON.stringify({
                actions: [{ pool_id: 777, token_in: "wrap.near", token_out: qtc, min_amount_out: "1" }],
              }),
            }),
          ).toString("base64");
          return new Response(
            JSON.stringify([
              {
                dex_id: "Rhea",
                estimated_amount: { amount_out: "1000000" },
                worst_case_amount: { amount_out: "1" },
                execution_instructions: [
                  {
                    NearTransaction: {
                      receiver_id: "wrap.near",
                      actions: [{ FunctionCall: { method_name: "ft_transfer_call", args: v1Args } }],
                    },
                  },
                ],
              },
            ]),
            { status: 200 },
          );
        }
        if (mode === "bad_dcl_chains") {
          return new Response(
            JSON.stringify([
              // Disconnected hop chain: a -> wrap.near, then x -> qtc (doesn't connect!)
              mkDclEntry("wrap.near", qtc, "9999999", "9700000", ["a.near|wrap.near|100", `x.near|${qtc}|2000`]),
              // Zero fee
              mkDclEntry("wrap.near", qtc, "9999999", "9700000", [`wrap.near|${qtc}|0`]),
              // Non-numeric fee
              mkDclEntry("wrap.near", qtc, "9999999", "9700000", [`wrap.near|${qtc}|abc`]),
              // Same token on both sides
              mkDclEntry("wrap.near", qtc, "9999999", "9700000", ["wrap.near|wrap.near|100"]),
            ]),
            { status: 200 },
          );
        }
        // sell_swap_fail_refund
        return new Response(
          JSON.stringify([mkDclEntry(qtc, "wrap.near", "500000000000000000000000", "485000000000000000000000", validSellPools)]),
          { status: 200 },
        );
      }

      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: Record<string, unknown> };
      const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
      if (body.method === "block") return ok({ header: { hash: "11111111111111111111111111111111", height: 228_300_000 } });
      if (body.method === "query") {
        const p = body.params;
        if (p.request_type === "view_access_key") {
          return ok({ nonce: p.account_id === wWallet.address ? "70" : "600" });
        }
        if (p.request_type === "call_function") {
          const decodedArgs = JSON.parse(Buffer.from(String(p.args_base64), "base64").toString()) as { account_id?: string };
          if (p.method_name === "storage_balance_bounds") {
            return ok({ result: [...Buffer.from(JSON.stringify({ min: "1250000000000000000000" }))] });
          }
          if (p.account_id === qtc && p.method_name === "storage_balance_of") {
            return ok({ result: [...Buffer.from(JSON.stringify({ total: "1250000000000000000000" }))] });
          }
          if (p.account_id === qtc && p.method_name === "ft_balance_of") {
            const bal = decodedArgs.account_id === wWallet.address ? 42_500_000_000n : floatQtcBal;
            return ok({ result: [...Buffer.from(JSON.stringify(bal.toString()))] });
          }
          if (p.account_id === "wrap.near" && p.method_name === "ft_balance_of") {
            return ok({ result: [...Buffer.from(JSON.stringify(wNearFloatBal.toString()))] });
          }
        }
      }
      if (body.method === "send_tx") {
        const raw = Buffer.from(String(body.params.signed_tx_base64), "base64");
        sentTxBuffers.push(raw);
        const step = sentTxBuffers.length;
        if (step === 1) {
          // Relay W's ft_transfer to floatId succeeds
          floatQtcBal += 42_500_000_000n;
          return ok({
            final_execution_status: "EXECUTED_OPTIMISTIC",
            status: { SuccessValue: "" },
            receipts_outcome: [{ outcome: { status: { SuccessValue: "" } } }],
          });
        }
        if (step === 2) {
          // DCL swap fails on-chain -> tokens remain on floatId (refunded by NEP-141 ft_resolve_transfer)
          return ok({
            final_execution_status: "EXECUTED_OPTIMISTIC",
            status: { SuccessValue: "" },
            receipts_outcome: [{ outcome: { status: { Failure: { ActionError: "SlippageExceeded" } } } }],
          });
        }
        if (step === 3) {
          // Auto-refund ft_transfer back from floatId -> W succeeds!
          floatQtcBal -= 42_500_000_000n;
          return ok({
            final_execution_status: "EXECUTED_OPTIMISTIC",
            status: { SuccessValue: "" },
            receipts_outcome: [{ outcome: { status: { SuccessValue: "" } } }],
          });
        }
      }
      throw new Error(`Unexpected audit test call: ${u} ${JSON.stringify(init?.body ?? "")}`);
    }) as typeof fetch;

    try {
      const near = new NearExecutor({
        accountId: floatId,
        privateKey: floatKp.toString(),
        rpcs: ["https://near-audit-a.invalid", "https://near-audit-b.invalid"],
      });

      // 1) Intear near-zero min_output_amount ("1") on RheaDcl is floored up to fallbackMinOut (970000 at 300 bps)
      mode = "dcl_floor_minout";
      const qDclFloor = await near.quoteBuy(qtc, 1, 300, 0);
      expect(qDclFloor.expectedOut).toBe("1000000");
      expect(qDclFloor.minAmountOut).toBe("970000");

      // 2) Intear near-zero worst_case_amount ("1") on Rhea V1 is floored up to fallbackMinOut AND last-hop min_amount_out is raised
      mode = "v1_floor_minout";
      const qV1Floor = await near.quoteBuy(qtc, 1, 300, 0);
      expect(qV1Floor.expectedOut).toBe("1000000");
      expect(qV1Floor.minAmountOut).toBe("970000");
      const v1Ctx = qV1Floor.rawContext as { actions: Array<{ min_amount_out?: string }> };
      expect(v1Ctx.actions[0]?.min_amount_out).toBe("970000");

      // 3) Disconnected pool chains and non-numeric/zero fees are rejected cleanly
      mode = "bad_dcl_chains";
      await expect(near.quoteBuy(qtc, 1, 300, 0)).rejects.toThrow(/No Rhea route found/);

      // 4) DCL sell swap failure after relaying W's ft_transfer auto-refunds exact soldAmount back to W
      mode = "sell_swap_fail_refund";
      const prep = await near.prepareSell({
        quoteId: "sq_dcl_refund_1",
        tokenAddress: qtc,
        amountIn: "42500000000",
        walletAddressW: wWallet.address,
        walletPublicKeyW: wWallet.publicKey,
        slippageBps: 300,
      });
      if (prep.signingPayload.kind !== "near-delegate") throw new Error("unexpected");
      const signed = signNearDelegateAction(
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

      await expect(
        near.submitSell({
          quoteId: "sq_dcl_refund_1",
          chain: "near",
          walletAddressW: wWallet.address,
          userFarId: "a".repeat(64),
          signedPayload: {
            kind: "near-delegate",
            delegateActionBase64: signed.delegateActionBase64,
            signature: signed.signature,
          },
        }),
      ).rejects.toThrow(/relayTx=.*auto-refunded 42500000000 to .*refundTx=/);

      expect(sentTxBuffers).toHaveLength(3);
      expect(floatQtcBal).toBe(0n);
      const refundTxBuf = sentTxBuffers[2]!;
      const refundStr = refundTxBuf.toString("utf8");
      expect(refundStr).toContain("ft_transfer");
      expect(refundStr).toContain(`"receiver_id":"${wWallet.address}"`);
      expect(refundStr).toContain('"amount":"42500000000"');
      const expected30Tgas = Buffer.alloc(8);
      expected30Tgas.writeBigUInt64LE(30n * 10n ** 12n);
      expect(refundTxBuf.includes(expected30Tgas)).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("NearExecutor.prepareBuyStorage batches DCL storage into 1 tx, executeBuy skips redundant checks, and /v1/fill overlaps prepareBuyStorage with waitForFinality and handles failures/refunds", async () => {
    const kp = KeyPair.fromRandom("ed25519");
    const floatId = "a".repeat(64);
    const recipientW = "b".repeat(64);
    const qtc = "qtc.omft.near";
    const usdc = "17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";
    const dclPools = [`${usdc}|wrap.near|100`, `${usdc}|${qtc}|2000`];
    const origFetch = globalThis.fetch;

    let wrapBal = 0n;
    let wRegistered = false;
    let floatRegistered = false;
    let postPrepStorageReads = 0;
    let postPrepWrapReads = 0;
    let postPrepBlockCalls = 0;
    let trackingExecutePhase = false;
    const sentTxPayloads: string[] = [];

    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: Record<string, unknown> };
      const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
      if (body.method === "block") {
        if (trackingExecutePhase) postPrepBlockCalls += 1;
        return ok({ header: { hash: "11111111111111111111111111111111", height: 228_300_000 } });
      }
      if (body.method === "query") {
        const p = body.params;
        if (p.request_type === "view_account" && p.account_id === floatId) {
          return ok({ amount: "10000000000000000000000000" });
        }
        if (p.request_type === "view_account" && p.account_id === recipientW) {
          return ok({ amount: "2000000000000000000000" });
        }
        if (p.request_type === "view_access_key") {
          return ok({ nonce: "100", block_hash: "11111111111111111111111111111111" });
        }
        if (p.request_type === "call_function") {
          const decoded = JSON.parse(Buffer.from(String(p.args_base64), "base64").toString()) as { account_id?: string };
          if (p.account_id === "wrap.near" && p.method_name === "ft_balance_of") {
            if (trackingExecutePhase) postPrepWrapReads += 1;
            return ok({ result: [...Buffer.from(JSON.stringify(wrapBal.toString()))] });
          }
          if (p.account_id === "wrap.near" && p.method_name === "storage_balance_of") {
            return ok({ result: [...Buffer.from(JSON.stringify({ total: "1250000000000000000000" }))] });
          }
          if (p.account_id === qtc && p.method_name === "storage_balance_of") {
            if (trackingExecutePhase) postPrepStorageReads += 1;
            const reg = decoded.account_id === recipientW ? wRegistered : floatRegistered;
            return ok({ result: [...Buffer.from(JSON.stringify(reg ? { total: "1250000000000000000000" } : null))] });
          }
          if (p.account_id === qtc && p.method_name === "ft_balance_of") {
            return ok({ result: [...Buffer.from(JSON.stringify("0"))] });
          }
        }
      }
      if (body.method === "send_tx") {
        const str = Buffer.from(String(body.params.signed_tx_base64), "base64").toString("utf8");
        sentTxPayloads.push(str);
        const step = sentTxPayloads.length;
        if (step === 1) {
          wrapBal = 2_000_000_000_000_000_000_000_000n;
          return ok({
            final_execution_status: "EXECUTED_OPTIMISTIC",
            status: { SuccessValue: "" },
            receipts_outcome: [{ outcome: { executor_id: "wrap.near", logs: [], status: { SuccessValue: "" } } }],
          });
        }
        if (step === 2) {
          wRegistered = true;
          floatRegistered = true;
          return ok({
            final_execution_status: "INCLUDED",
            receipts_outcome: [{ outcome: { executor_id: qtc, logs: [], status: { SuccessValue: "" } } }],
          });
        }
        if (step === 3) {
          return ok({
            final_execution_status: "EXECUTED_OPTIMISTIC",
            status: { SuccessValue: "" },
            receipts_outcome: [
              {
                outcome: {
                  executor_id: qtc,
                  logs: [
                    `EVENT_JSON:${JSON.stringify({
                      standard: "nep141",
                      version: "1.0.0",
                      event: "ft_transfer",
                      data: [{ old_owner_id: "dclv2.ref-labs.near", new_owner_id: floatId, amount: "42500000000" }],
                    })}`,
                  ],
                  status: { SuccessValue: "" },
                },
              },
            ],
          });
        }
        if (step === 4) {
          return ok({
            final_execution_status: "EXECUTED_OPTIMISTIC",
            status: { SuccessValue: "" },
            receipts_outcome: [
              {
                outcome: {
                  executor_id: qtc,
                  logs: [
                    `EVENT_JSON:${JSON.stringify({
                      standard: "nep141",
                      version: "1.0.0",
                      event: "ft_transfer",
                      data: [{ old_owner_id: floatId, new_owner_id: recipientW, amount: "42500000000" }],
                    })}`,
                  ],
                  status: { SuccessValue: "" },
                },
              },
            ],
          });
        }
      }
      throw new Error(`Unexpected prepareBuyStorage RPC: ${body.method}`);
    }) as typeof fetch;

    const nearExec = new NearExecutor({
      accountId: floatId,
      privateKey: kp.toString(),
      rpcs: ["https://near-prep-a.invalid", "https://near-prep-b.invalid"],
    });

    try {
      const dclQuote = {
        chain: "near" as const,
        tokenOut: qtc,
        amountInNative: "500000000000000000000000",
        amountInUsd: 1,
        expectedOut: "42804024372",
        minAmountOut: "41519903641",
        expectedOutUsd: 0.99,
        slippageBps: 300,
        refundableOverhead: { nativeAmount: "15000000000000000000000", nativeSymbol: "NEAR", usdEstimate: 0.04, description: "" },
        solverChainAddress: floatId,
        rawContext: {
          routeKind: "rhea-dcl" as const,
          poolIds: dclPools,
          tokenStorageMin: "1250000000000000000000",
          amountInYocto: "500000000000000000000000",
          nearUsdPrice: 2.0,
        },
      };

      // Invalid recipientW is rejected in prepareBuyStorage
      await expect(nearExec.prepareBuyStorage(dclQuote, "invalid/recipient")).rejects.toThrow(/Invalid NEAR recipient/);

      // 1) prepareBuyStorage wraps wNEAR buffer (tx 1) and submits batched W + floatId storage_deposit via INCLUDED (tx 2)
      const prep = await nearExec.prepareBuyStorage(dclQuote, recipientW);
      expect(prep).toEqual({
        txHashes: [expect.any(String)],
        recipientRegistered: false,
        floatRegistered: false,
        storageSubmitted: true,
        wrapBufferReady: true,
      });
      expect(sentTxPayloads).toHaveLength(2);
      expect(sentTxPayloads[1]).toContain(`"account_id":"${recipientW}"`);
      expect(sentTxPayloads[1]).toContain(`"account_id":"${floatId}"`);

      // 2) executeBuy confirms storage in parallel with pre-swap reads (0 extra txs, 1 wrap read, 0 block RPCs via cache) and seeds additionalTxHashes
      trackingExecutePhase = true;
      const bought = await nearExec.executeBuy(dclQuote, recipientW, prep);
      expect(postPrepStorageReads).toBe(2);
      expect(postPrepWrapReads).toBe(1);
      expect(postPrepBlockCalls).toBe(0);
      expect(bought.deliveredAmount).toBe("42500000000");
      expect(bought.additionalTxHashes).toHaveLength(2);
      expect(bought.additionalTxHashes![0]).toBe(prep.txHashes[0]);
    } finally {
      await nearExec.flushPendingInits();
      globalThis.fetch = origFetch;
    }

    // 3) Server /v1/fill overlaps prepareBuyStorage with settlement.waitForFinality(), handles finality failure cleanly, and refunds on fallback storage error
    resetTokenCatalogCaches();
    await getLiveTokenCatalog(undefined, async () => new Response("{}", { status: 503 }));

    const userFar = deriveFarAccount(new Uint8Array(32).fill(0x21));
    const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: "prep-test" });

    let finalityMode: "success" | "failed" = "success";
    let prepMode: "ok" | "slow_ok" | "throw_transient" = "ok";
    let execStorageFail = false;
    let inFlightParallel = 0;
    let maxParallelOverlap = 0;
    let prepCompletedBeforeResp = false;
    let executeCalled = 0;
    let refundCredited = 0;
    let receivedPreparedArg: unknown = "unset";

    const fakeQuote = {
      chain: "near" as const,
      tokenOut: "token.rhealab.near",
      amountInNative: "355000000000000000000000",
      amountInUsd: 1,
      expectedOut: "40000000000",
      minAmountOut: "38000000000",
      expectedOutUsd: 0.99,
      slippageBps: 300,
      refundableOverhead: { nativeAmount: "15000000000000000000000", nativeSymbol: "NEAR", usdEstimate: 0.04, description: "" },
      solverChainAddress: floatId,
      rawContext: { routeKind: "rhea-v1", actions: [{ pool_id: 1 }], tokenStorageMin: "1250000000000000000000", amountInYocto: "355000000000000000000000", nearUsdPrice: 2.8 },
    };

    const ledger = new FloatLedger();
    ledger.setChainFloat("near", 10_000_000_000_000_000_000_000_000n, 200_000_000_000_000_000_000_000n);
    const demoGuard = new DemoGuard({ masterSecret: "s", inviteCodes: config.inviteCodes });
    const sess = demoGuard.authenticateInvite("prep-test", userFar.account.accountId);

    const { server } = createSolverServer({
      config,
      oneClickApiKey: "fake",
      demoModeOnly: true,
      settlement: {
        mode: "oneclick-far-http",
        getSolverFarId: () => "f".repeat(64),
        preparePaymentForQuote: async (req) => {
          const dep = `dep_${randomUuidLike()}`;
          const payload = JSON.stringify({
            signer_id: req.userFarId,
            verifying_contract: "intents.far",
            deadline: new Date(Date.now() + 600_000).toISOString(),
            nonce: "nonce_1",
            intents: [{ intent: "transfer", receiver_id: dep, tokens: { [req.assetId]: req.amount } }],
          });
          return { quoteId: dep, depositAddress: dep, unsignedPayload: payload, amountIn: req.amount };
        },
        submitUserPayment: async () => ({ intentId: "intent_1", ackMs: 5 }),
        waitForFinality: async () => {
          inFlightParallel += 1;
          maxParallelOverlap = Math.max(maxParallelOverlap, inFlightParallel);
          await new Promise((r) => setTimeout(r, 20));
          inFlightParallel -= 1;
          return {
            intentId: "intent_1",
            status: finalityMode === "success" ? "SUCCESS" : "FAILED",
            settlementMs: 20,
            amountIn: "1070000",
            amountOut: "1070000",
          };
        },
        creditUserPrivateBalance: async () => {
          refundCredited += 1;
          return { intentId: "ref_1", status: "SUCCESS", settlementMs: 5, amountIn: "1", amountOut: "1" };
        },
      },
      ledger,
      demoGuard,
      executors: {
        near: {
          chain: "near",
          getSolverAddress: () => floatId,
          getFloatBalance: async () => 10_000_000_000_000_000_000_000_000n,
          quoteBuy: async () => fakeQuote,
          prepareBuyStorage: async () => {
            inFlightParallel += 1;
            maxParallelOverlap = Math.max(maxParallelOverlap, inFlightParallel);
            prepCompletedBeforeResp = false;
            try {
              if (prepMode === "slow_ok") {
                await new Promise((r) => setTimeout(r, 40));
              } else {
                await new Promise((r) => setTimeout(r, 20));
              }
              if (prepMode === "throw_transient") {
                throw new Error("transient storage prep RPC error");
              }
              return { txHashes: ["storage_tx_prep_1"], recipientRegistered: true, floatRegistered: true };
            } finally {
              inFlightParallel -= 1;
              prepCompletedBeforeResp = true;
            }
          },
          executeBuy: async (_q, _recW, prepStorage) => {
            executeCalled += 1;
            receivedPreparedArg = prepStorage;
            if (execStorageFail) {
              throw new Error("NEAR token storage_deposit failed pre-broadcast");
            }
            return {
              txHash: "swap_tx_1",
              additionalTxHashes: [...(prepStorage?.txHashes ?? [])],
              deliveredAmount: "40000000000",
              explorerUrl: "https://nearblocks.io/txns/swap_tx_1",
              chainMs: 10,
              rpcChecks: [{ rpc: "https://near-a.invalid", ok: true }],
            };
          },
          prepareSell: async () => {
            throw new Error("unused");
          },
          submitSell: async () => {
            throw new Error("unused");
          },
        },
      },
    });

    let depCounter = 0;
    function randomUuidLike() {
      depCounter += 1;
      return String(depCounter);
    }

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const hdrs = { "content-type": "application/json", "x-demo-token": sess.sessionToken };

      const doFill = async () => {
        const qRes = await fetch(`${base}/v1/quote`, {
          method: "POST",
          headers: hdrs,
          body: JSON.stringify({ chain: "near", tokenIn: config.farUsdcAssetId, tokenOut: "token.rhealab.near", amountIn: "1000000", slippageBps: 300, userFarId: userFar.account.accountId }),
        });
        expect(qRes.status).toBe(200);
        const q = (await qRes.json()) as { quoteId: string; depositAddress: string; unsignedPaymentPayload: string };
        const signed = userFar.signRawPayload(q.unsignedPaymentPayload);
        return fetch(`${base}/v1/fill`, {
          method: "POST",
          headers: hdrs,
          body: JSON.stringify({ quoteId: q.quoteId, depositAddress: q.depositAddress, signedPaymentIntent: signed, recipientW }),
        });
      };

      // (a) Parallel overlap + preparedStorage passed to executeBuy + additionalTxHashes preserved
      const rOk = await doFill();
      expect(rOk.status).toBe(200);
      const okBody = (await rOk.json()) as { additionalTxHashes?: string[] };
      expect(maxParallelOverlap).toBe(2);
      expect(okBody.additionalTxHashes).toEqual(["storage_tx_prep_1"]);
      expect(receivedPreparedArg).toEqual({
        txHashes: ["storage_tx_prep_1"],
        recipientRegistered: true,
        floatRegistered: true,
      });

      // (b) When waitForFinality returns FAILED while slow prepareBuyStorage is in flight -> awaits storagePrepPromise before returning 400 and NEVER calls executeBuy
      finalityMode = "failed";
      prepMode = "slow_ok";
      const execBeforeFail = executeCalled;
      const rFinFail = await doFill();
      expect(rFinFail.status).toBe(400);
      expect(prepCompletedBeforeResp).toBe(true);
      expect(executeCalled).toBe(execBeforeFail);

      // (c) When prepareBuyStorage throws transient error -> caught safely (returns undefined), executeBuy retries, and pre-broadcast storage failure refunds via creditUserPrivateBalance
      finalityMode = "success";
      prepMode = "throw_transient";
      execStorageFail = true;
      const rRefund = await doFill();
      expect(rRefund.status).toBe(400);
      expect(receivedPreparedArg).toBeUndefined();
      expect(refundCredited).toBe(1);
    } finally {
      server.close();
      resetTokenCatalogCaches();
    }
  });

  it("NearExecutor defers IMPLICIT_INIT off buy path, deduplicates pendingInits, and lazily initializes W in prepareSell on UNKNOWN_ACCOUNT/UNKNOWN_ACCESS_KEY", async () => {
    const floatKp = KeyPair.fromRandom("ed25519");
    const floatId = "a".repeat(64);
    const wNew = deriveFreshWallet(new Uint8Array(32).fill(0xaa), "near", 0);
    const wExisting = deriveFreshWallet(new Uint8Array(32).fill(0xbb), "near", 1);
    const wSellLazy = deriveFreshWallet(new Uint8Array(32).fill(0xcc), "near", 2);
    const origFetch = globalThis.fetch;

    let initTxCountNew = 0;
    let initTxCountExisting = 0;
    let initTxCountSellLazy = 0;
    let wNewExists = false;
    let wSellLazyExists = false;
    let sellLazyKeyErrorMode: "UNKNOWN_ACCOUNT" | "UNKNOWN_ACCESS_KEY" = "UNKNOWN_ACCOUNT";
    let routeFailMode = false;
    let wTokenBal = "1000000";

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u === "https://api.unrealized.trade/healthz") {
        return new Response(JSON.stringify({ status: { nearUsd: 2.5 } }), { status: 200 });
      }
      if (u.startsWith("https://smartrouter.rhea.finance/findPath")) {
        return new Response(JSON.stringify({ result_code: 0, result_data: { routes: [] } }), { status: 200 });
      }
      if (u.startsWith("https://router.intear.tech/route")) {
        if (routeFailMode) return new Response(JSON.stringify([]), { status: 200 });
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
        if (p.request_type === "view_account") {
          if (p.account_id === wNew.address && !wNewExists) {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { cause: { name: "UNKNOWN_ACCOUNT" } } }), { status: 200 });
          }
          return ok({ amount: "2000000000000000000000" });
        }
        if (p.request_type === "view_access_key") {
          if (p.account_id === floatId) return ok({ nonce: "700", block_hash: "11111111111111111111111111111111" });
          if (p.account_id === wNew.address) {
            if (!wNewExists) {
              return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { cause: { name: "UNKNOWN_ACCOUNT" } } }), { status: 200 });
            }
            return ok({ nonce: "1" });
          }
          if (p.account_id === wSellLazy.address && !wSellLazyExists) {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { cause: { name: sellLazyKeyErrorMode } } }), { status: 200 });
          }
          return ok({ nonce: "10" });
        }
        if (p.request_type === "call_function") {
          if (p.account_id === "wrap.near" && p.method_name === "ft_balance_of") {
            return ok({ result: [...Buffer.from(JSON.stringify("5000000000000000000000000"))] });
          }
          if (p.method_name === "storage_balance_of") {
            return ok({ result: [...Buffer.from(JSON.stringify({ total: "1250000000000000000000" }))] });
          }
          if (p.method_name === "ft_balance_of") {
            return ok({ result: [...Buffer.from(JSON.stringify(wTokenBal))] });
          }
        }
      }
      if (body.method === "send_tx") {
        const raw = Buffer.from(String(body.params.signed_tx_base64), "base64").toString("utf8");
        if (raw.includes(wNew.address) && !raw.includes("ft_transfer_call")) {
          initTxCountNew += 1;
          wNewExists = true;
          return ok({ final_execution_status: "EXECUTED_OPTIMISTIC", status: { SuccessValue: "" }, receipts_outcome: [] });
        }
        if (raw.includes(wExisting.address) && !raw.includes("ft_transfer_call")) {
          initTxCountExisting += 1;
          return ok({ final_execution_status: "EXECUTED_OPTIMISTIC", status: { SuccessValue: "" }, receipts_outcome: [] });
        }
        if (raw.includes(wSellLazy.address) && !raw.includes("ft_transfer_call")) {
          initTxCountSellLazy += 1;
          wSellLazyExists = true;
          return ok({ final_execution_status: "EXECUTED_OPTIMISTIC", status: { SuccessValue: "" }, receipts_outcome: [] });
        }
        const targetRec = raw.includes(wNew.address) ? wNew.address : wExisting.address;
        return ok({
          final_execution_status: "EXECUTED_OPTIMISTIC",
          status: { SuccessValue: "" },
          receipts_outcome: [
            {
              outcome: {
                executor_id: "token.rhealab.near",
                logs: [
                  `EVENT_JSON:${JSON.stringify({
                    standard: "nep141",
                    version: "1.0.0",
                    event: "ft_transfer",
                    data: [{ old_owner_id: "v2.ref-finance.near", new_owner_id: targetRec, amount: "40000000000000000000" }],
                  })}`,
                ],
                status: { SuccessValue: "" },
              },
            },
          ],
        });
      }
      throw new Error(`Unexpected implicit init test call: ${u} ${JSON.stringify(init?.body ?? "")}`);
    }) as typeof fetch;

    const near = new NearExecutor({
      accountId: floatId,
      privateKey: floatKp.toString(),
      rpcs: ["https://near-init-a.invalid", "https://near-init-b.invalid"],
    });

    try {
      const buyQuote = {
        chain: "near" as const,
        tokenOut: "token.rhealab.near",
        amountInNative: "355000000000000000000000",
        amountInUsd: 1,
        expectedOut: "40000000000000000000",
        minAmountOut: "38000000000000000000",
        expectedOutUsd: 0.99,
        slippageBps: 150,
        refundableOverhead: { nativeAmount: "15000000000000000000000", nativeSymbol: "NEAR", usdEstimate: 0.04, description: "" },
        solverChainAddress: floatId,
        rawContext: { actions: [{ pool_id: 1 }], tokenStorageMin: "1250000000000000000000", amountInYocto: "355000000000000000000000", nearUsdPrice: 2.8 },
      };
      const prepped = { txHashes: [] as string[], recipientRegistered: true, floatRegistered: true };

      // 1) Two back-to-back executeBuy calls on same uninitialized W -> deduplicates pendingInits and awaits cleanly in prepareSell!
      await near.executeBuy(buyQuote, wNew.address, prepped);
      await near.executeBuy(buyQuote, wNew.address, prepped);
      // prepareSell immediately after buy awaits pendingInits.get(wNew) so view_access_key sees initialized account without duplicate init
      const prepAfterBuy = await near.prepareSell({
        quoteId: "sq_after_buy",
        tokenAddress: "token.rhealab.near",
        amountIn: "500000",
        walletAddressW: wNew.address,
        walletPublicKeyW: wNew.publicKey,
        slippageBps: 300,
      });
      expect(initTxCountNew).toBe(1);
      expect(wNewExists).toBe(true);
      expect(prepAfterBuy.signingPayload.kind === "near-delegate" && prepAfterBuy.signingPayload.nonce).toBe("2");

      // 2) Already-existing W -> background ensureImplicitInit sends 0 IMPLICIT_INIT tx
      await near.executeBuy(buyQuote, wExisting.address, prepped);
      await near.flushPendingInits();
      expect(initTxCountExisting).toBe(0);

      // 3) Unfunded or unroutable prepareSell sends ZERO IMPLICIT_INIT tx
      wTokenBal = "100";
      await expect(
        near.prepareSell({ quoteId: "sq_unfunded", tokenAddress: "token.rhealab.near", amountIn: "500000", walletAddressW: wSellLazy.address, walletPublicKeyW: wSellLazy.publicKey, slippageBps: 300 }),
      ).rejects.toThrow(/Insufficient/);
      expect(initTxCountSellLazy).toBe(0);

      wTokenBal = "1000000";
      routeFailMode = true;
      await expect(
        near.prepareSell({ quoteId: "sq_noroute", tokenAddress: "token.rhealab.near", amountIn: "500000", walletAddressW: wSellLazy.address, walletPublicKeyW: wSellLazy.publicKey, slippageBps: 300 }),
      ).rejects.toThrow(/No Rhea route/);
      expect(initTxCountSellLazy).toBe(0);

      // 4) Funded + routable prepareSell with UNKNOWN_ACCESS_KEY lazily sends IMPLICIT_INIT and reads nonce
      routeFailMode = false;
      sellLazyKeyErrorMode = "UNKNOWN_ACCESS_KEY";
      const lazyPrep = await near.prepareSell({
        quoteId: "sq_lazy_ok",
        tokenAddress: "token.rhealab.near",
        amountIn: "500000",
        walletAddressW: wSellLazy.address,
        walletPublicKeyW: wSellLazy.publicKey,
        slippageBps: 300,
      });
      expect(initTxCountSellLazy).toBe(1);
      expect(wSellLazyExists).toBe(true);
      expect(lazyPrep.signingPayload.kind === "near-delegate" && lazyPrep.signingPayload.nonce).toBe("11");
    } finally {
      await near.flushPendingInits();
      globalThis.fetch = origFetch;
    }
  });

  it("extractReceiptBalanceDelta parses EVENT_JSON & wrap.near Transfer logs strictly, skips post-tx ft_balance_of polling, and reuses ak.block_hash", async () => {
    const tok = "token.rhealab.near";
    const acct = "a".repeat(64);
    const other = "b".repeat(64);

    // 1) Unit tests for extractReceiptBalanceDelta
    // ft_transfer (+incoming, -outgoing, self-transfer net 0n)
    expect(
      extractReceiptBalanceDelta(
        [
          {
            outcome: {
              executor_id: tok,
              logs: [
                `EVENT_JSON:${JSON.stringify({
                  standard: "nep141",
                  version: "1.0.0",
                  event: "ft_transfer",
                  data: [
                    { old_owner_id: other, new_owner_id: acct, amount: "1000" },
                    { old_owner_id: acct, new_owner_id: other, amount: "250" },
                    { old_owner_id: acct, new_owner_id: acct, amount: "500" },
                  ],
                })}`,
              ],
              status: { SuccessValue: "" },
            },
          },
        ],
        tok,
        acct,
      ),
    ).toBe(750n);

    // ft_mint and ft_burn
    expect(
      extractReceiptBalanceDelta(
        [
          {
            outcome: {
              executor_id: tok,
              logs: [
                `EVENT_JSON:${JSON.stringify({ standard: "nep141", version: "1.0.0", event: "ft_mint", data: [{ owner_id: acct, amount: "900" }] })}`,
                `EVENT_JSON:${JSON.stringify({ standard: "nep141", version: "1.0.0", event: "ft_burn", data: [{ owner_id: acct, amount: "100" }] })}`,
              ],
              status: { SuccessValue: "" },
            },
          },
        ],
        tok,
        acct,
      ),
    ).toBe(800n);

    // Rejects spoofed EVENT_JSON from unrelated executor_id and ignores failed receipts
    expect(
      extractReceiptBalanceDelta(
        [
          {
            outcome: {
              executor_id: "spoofed-evil.near",
              logs: [`EVENT_JSON:${JSON.stringify({ standard: "nep141", event: "ft_transfer", data: [{ old_owner_id: other, new_owner_id: acct, amount: "999999" }] })}`],
              status: { SuccessValue: "" },
            },
          },
          {
            outcome: {
              executor_id: tok,
              logs: [`EVENT_JSON:${JSON.stringify({ standard: "nep141", event: "ft_transfer", data: [{ old_owner_id: other, new_owner_id: acct, amount: "888888" }] })}`],
              status: { Failure: { ActionError: "panic" } },
            },
          },
        ],
        tok,
        acct,
      ),
    ).toBeNull();

    // wrap.near plain-text Transfer log (strictly on executor_id === "wrap.near")
    expect(
      extractReceiptBalanceDelta(
        [
          { outcome: { executor_id: "other.near", logs: [`Transfer 9999 from ${other} to ${acct}`], status: { SuccessValue: "" } } },
          { outcome: { executor_id: "wrap.near", logs: [`Transfer 500000000000000000000000 from v2.ref-finance.near to ${acct}`], status: { SuccessValue: "" } } },
        ],
        "wrap.near",
        acct,
      ),
    ).toBe(500000000000000000000000n);

    // 2) End-to-end V1 buy + V1 sell with EVENT_JSON + wrap.near Transfer + ak.block_hash -> ZERO block RPC calls and ZERO post-tx ft_balance_of calls!
    const floatKp = KeyPair.fromRandom("ed25519");
    const wWallet = deriveFreshWallet(new Uint8Array(32).fill(0x56), "near", 0);
    const floatId = "f".repeat(64);
    const origFetch = globalThis.fetch;

    let buyBlockCalls = 0;
    let sellSubmitBlockCalls = 0;
    let postTxBalCalls = 0;
    let phase: "buy_pre" | "buy_post" | "sell_pre" | "sell_submit" | "sell_post" = "buy_pre";

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u === "https://api.unrealized.trade/healthz") return new Response(JSON.stringify({ status: { nearUsd: 2.0 } }), { status: 200 });
      if (u.startsWith("https://smartrouter.rhea.finance/findPath")) return new Response(JSON.stringify({ result_code: 0, result_data: { routes: [] } }), { status: 200 });
      if (u.startsWith("https://router.intear.tech/route")) {
        const innerArgs = Buffer.from(JSON.stringify({ receiver_id: "v2.ref-finance.near", msg: JSON.stringify({ actions: [{ pool_id: 1 }] }) })).toString("base64");
        return new Response(
          JSON.stringify([
            {
              dex_id: "Rhea",
              estimated_amount: { amount_out: "500000000000000000000000" },
              worst_case_amount: { amount_out: "485000000000000000000000" },
              execution_instructions: [{ NearTransaction: { receiver_id: tok, actions: [{ FunctionCall: { method_name: "ft_transfer_call", args: innerArgs } }] } }],
            },
          ]),
          { status: 200 },
        );
      }

      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: Record<string, unknown> };
      const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
      if (body.method === "block") {
        if (phase === "buy_pre" || phase === "buy_post") buyBlockCalls += 1;
        if (phase === "sell_submit") sellSubmitBlockCalls += 1;
        return ok({ header: { hash: "11111111111111111111111111111111", height: 228_300_000 } });
      }
      if (body.method === "query") {
        const p = body.params;
        if (p.request_type === "view_account") return ok({ amount: "5000000000000000000000000" });
        if (p.request_type === "view_access_key") {
          return ok({ nonce: "80", block_hash: "11111111111111111111111111111111" });
        }
        if (p.request_type === "call_function" && p.method_name === "ft_balance_of") {
          if (phase === "buy_post" || phase === "sell_post") postTxBalCalls += 1;
          const bal = p.account_id === "wrap.near" ? "5000000000000000000000000" : "100000000000000000000";
          return ok({ result: [...Buffer.from(JSON.stringify(bal))] });
        }
      }
      if (body.method === "send_tx") {
        if (phase === "buy_pre") {
          phase = "buy_post";
          return ok({
            final_execution_status: "EXECUTED_OPTIMISTIC",
            status: { SuccessValue: "" },
            receipts_outcome: [
              {
                outcome: {
                  executor_id: tok,
                  logs: [`EVENT_JSON:${JSON.stringify({ standard: "nep141", version: "1.0.0", event: "ft_transfer", data: [{ old_owner_id: "v2.ref-finance.near", new_owner_id: wWallet.address, amount: "41234567890" }] })}`],
                  status: { SuccessValue: "" },
                },
              },
            ],
          });
        }
        phase = "sell_post";
        return ok({
          final_execution_status: "EXECUTED_OPTIMISTIC",
          status: { SuccessValue: "" },
          receipts_outcome: [
            {
              outcome: {
                executor_id: "wrap.near",
                logs: [`Transfer 498000000000000000000000 from v2.ref-finance.near to ${floatId}`],
                status: { SuccessValue: "" },
              },
            },
          ],
        });
      }
      throw new Error(`Unexpected receipt delta test RPC: ${body.method}`);
    }) as typeof fetch;

    const near = new NearExecutor({
      accountId: floatId,
      privateKey: floatKp.toString(),
      rpcs: ["https://near-log-a.invalid", "https://near-log-b.invalid"],
    });
    try {
      const bought = await near.executeBuy(
        {
          chain: "near",
          tokenOut: tok,
          amountInNative: "355000000000000000000000",
          amountInUsd: 1,
          expectedOut: "41234567890",
          minAmountOut: "38000000000",
          expectedOutUsd: 0.99,
          slippageBps: 150,
          refundableOverhead: { nativeAmount: "15000000000000000000000", nativeSymbol: "NEAR", usdEstimate: 0.04, description: "" },
          solverChainAddress: floatId,
          rawContext: { actions: [{ pool_id: 1 }], tokenStorageMin: "1250000000000000000000", amountInYocto: "355000000000000000000000", nearUsdPrice: 2.0 },
        },
        wWallet.address,
        { txHashes: [], recipientRegistered: true, floatRegistered: true },
      );
      expect(bought.deliveredAmount).toBe("41234567890");
      expect(buyBlockCalls).toBe(1);

      phase = "sell_pre";
      const prep = await near.prepareSell({
        quoteId: "sq_log_1",
        tokenAddress: tok,
        amountIn: "41234567890",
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
          actions: prep.signingPayload.actions.map((a) => ({ methodName: a.methodName, argsJson: a.argsJson, gas: BigInt(a.gas), deposit: BigInt(a.deposit) })),
        },
        wWallet.privateKey,
      );
      phase = "sell_submit";
      const sold = await near.submitSell({
        quoteId: "sq_log_1",
        chain: "near",
        walletAddressW: wWallet.address,
        userFarId: "a".repeat(64),
        signedPayload: { kind: "near-delegate", delegateActionBase64: sig.delegateActionBase64, signature: sig.signature },
      });
      expect(sold.proceedsNative).toBe("498000000000000000000000");
      expect(sellSubmitBlockCalls).toBe(0);
      expect(postTxBalCalls).toBe(0);
    } finally {
      await near.flushPendingInits();
      globalThis.fetch = origFetch;
    }
  });

  it("NearExecutor quoteRheaRoute applies 900ms soft cutoff when 1 source succeeds, waits up to 8000ms for DCL-only tokens, and runs storage_balance_bounds in parallel", async () => {
    vi.useFakeTimers();
    const kp = KeyPair.fromRandom("ed25519");
    const floatId = "c".repeat(64);
    const qtc = "qtc.omft.near";
    const usdc = "17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";
    const dclPools = [`${usdc}|wrap.near|100`, `${usdc}|${qtc}|2000`];
    const origFetch = globalThis.fetch;

    type CutoffMode = "sr_fast_intear_slow" | "intear_fast_sr_slow" | "dcl_only_sr_null_intear_1800ms";
    let mode: CutoffMode = "sr_fast_intear_slow";
    let lastSrSignal: AbortSignal | undefined;
    let lastIntearSignal: AbortSignal | undefined;
    let inFlightQuoteAndBounds = 0;
    let maxConcurrentQuoteAndBounds = 0;

    const delayedAbortable = (ms: number, signal: AbortSignal | undefined, build: () => Response) =>
      new Promise<Response>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        const t = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve(build());
        }, ms);
        const onAbort = () => {
          clearTimeout(t);
          reject(new DOMException("Aborted", "AbortError"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      });

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u === "https://api.unrealized.trade/healthz") {
        return new Response(JSON.stringify({ status: { nearUsd: 2.0 } }), { status: 200 });
      }
      if (u.startsWith("https://smartrouter.rhea.finance/findPath")) {
        lastSrSignal = init?.signal ?? undefined;
        inFlightQuoteAndBounds += 1;
        maxConcurrentQuoteAndBounds = Math.max(maxConcurrentQuoteAndBounds, inFlightQuoteAndBounds);
        const amtIn = new URL(u).searchParams.get("amountIn") ?? "500000000000000000000000";
        const delayMs = mode === "intear_fast_sr_slow" ? 4_000 : 10;
        try {
          return await delayedAbortable(delayMs, lastSrSignal, () => {
            if (mode === "dcl_only_sr_null_intear_1800ms") {
              return new Response(JSON.stringify({ result_code: 0, result_data: { routes: [], amount_out: "0" } }), { status: 200 });
            }
            return new Response(
              JSON.stringify({
                result_code: 0,
                result_data: {
                  routes: [{ pools: [{ pool_id: "6458", token_in: "wrap.near", token_out: qtc, amount_in: amtIn, min_amount_out: "97000" }], amount_in: amtIn, min_amount_out: "97000" }],
                  contract_in: "wrap.near",
                  contract_out: qtc,
                  amount_in: amtIn,
                  amount_out: "100000",
                },
              }),
              { status: 200 },
            );
          });
        } finally {
          inFlightQuoteAndBounds -= 1;
        }
      }
      if (u.startsWith("https://router.intear.tech/route")) {
        lastIntearSignal = init?.signal ?? undefined;
        const delayMs = mode === "sr_fast_intear_slow" ? 4_000 : mode === "dcl_only_sr_null_intear_1800ms" ? 1_800 : 10;
        return delayedAbortable(delayMs, lastIntearSignal, () => {
          const dclArgs = Buffer.from(
            JSON.stringify({ receiver_id: "dclv2.ref-labs.near", amount: "500000000000000000000000", msg: JSON.stringify({ Swap: { pool_ids: dclPools, output_token: qtc, min_output_amount: "41500000000", skip_unwrap_near: true } }) }),
          ).toString("base64");
          return new Response(
            JSON.stringify([
              {
                dex_id: "RheaDcl",
                estimated_amount: { amount_out: "42800000000" },
                worst_case_amount: { amount_out: "41500000000" },
                execution_instructions: [{ NearTransaction: { receiver_id: "wrap.near", actions: [{ FunctionCall: { method_name: "ft_transfer_call", args: dclArgs } }] } }],
              },
            ]),
            { status: 200 },
          );
        });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: Record<string, unknown> };
      if (body.method === "query" && body.params.method_name === "storage_balance_bounds") {
        inFlightQuoteAndBounds += 1;
        maxConcurrentQuoteAndBounds = Math.max(maxConcurrentQuoteAndBounds, inFlightQuoteAndBounds);
        await new Promise((r) => setTimeout(r, 15));
        inFlightQuoteAndBounds -= 1;
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { result: [...Buffer.from(JSON.stringify({ min: "1250000000000000000000" }))] } }), { status: 200 });
      }
      throw new Error(`Unexpected cutoff test fetch: ${u}`);
    }) as typeof fetch;

    const near = new NearExecutor({
      accountId: floatId,
      privateKey: kp.toString(),
      rpcs: ["https://near-cut-a.invalid", "https://near-cut-b.invalid"],
    });

    try {
      // 1) SmartRouter fast (10ms), Intear slow (4000ms) -> soft cutoff at 900ms aborts Intear & returns V1 + runs storage_balance_bounds in parallel!
      mode = "sr_fast_intear_slow";
      const p1 = near.quoteBuy(qtc, 1, 300, 0);
      await vi.advanceTimersByTimeAsync(950);
      const q1 = await p1;
      expect(q1.expectedOut).toBe("100000");
      expect(q1.rawContext).toMatchObject({ routeKind: "rhea-v1" });
      expect(lastIntearSignal?.aborted).toBe(true);
      expect(maxConcurrentQuoteAndBounds).toBe(2);

      // 2) Intear fast (10ms), SmartRouter slow (4000ms) -> soft cutoff at 900ms aborts SmartRouter & returns DCL!
      mode = "intear_fast_sr_slow";
      const p2 = near.quoteBuy(qtc, 1, 300, 0);
      await vi.advanceTimersByTimeAsync(950);
      const q2 = await p2;
      expect(q2.expectedOut).toBe("42800000000");
      expect(q2.rawContext).toMatchObject({ routeKind: "rhea-dcl" });
      expect(lastSrSignal?.aborted).toBe(true);

      // 3) DCL-only token: SmartRouter returns null at 10ms, Intear resolves at 1800ms -> does NOT cut off at 900ms, waits until 1800ms & returns RheaDcl!
      mode = "dcl_only_sr_null_intear_1800ms";
      let resolvedEarly = false;
      const p3 = near.quoteBuy(qtc, 1, 300, 0).then((res) => {
        resolvedEarly = true;
        return res;
      });
      await vi.advanceTimersByTimeAsync(950);
      expect(resolvedEarly).toBe(false);
      expect(lastIntearSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(900);
      const q3 = await p3;
      expect(q3.expectedOut).toBe("42800000000");
      expect(q3.rawContext).toMatchObject({ routeKind: "rhea-dcl", poolIds: dclPools });
    } finally {
      vi.useRealTimers();
      globalThis.fetch = origFetch;
    }
  });

  it("redactRpcUrl strips ?apiKey and credentials from errors & rpcChecks, config trims empty NEAR_RPC envs, and /v1/rpc-proxy never leaks target query params", async () => {
    // 1) Unit checks for redactRpcUrl & config trimming
    expect(redactRpcUrl("https://rpc.mainnet.fastnear.com/?apiKey=SECRET_KEY_123")).toBe("https://rpc.mainnet.fastnear.com");
    expect(redactRpcUrl("https://rpc.mainnet.fastnear.com?apiKey=SECRET_KEY_123")).toBe("https://rpc.mainnet.fastnear.com");
    expect(redactRpcUrl("https://user:pass@near.drpc.org:8443/v1/SECRET_PATH_KEY?dkey=XYZ&access_token=TOK_123#frag")).toBe("https://near.drpc.org:8443");
    expect(redactRpcUrl("https://near.drpc.org/v1/SECRET_PATH_KEY?dkey=XYZ")).toBe("https://near.drpc.org");
    expect(redactRpcUrl("https://near-primary.invalid")).toBe("https://near-primary.invalid");

    const { config: trimmedCfg } = loadConfigFromEnv({ NEAR_RPC_1: "   ", NEAR_RPC_2: "" });
    expect(trimmedCfg.nearRpcs).toEqual(["https://free.rpc.fastnear.com", "https://near.drpc.org"]);

    const { config: secretCfg } = loadConfigFromEnv({
      BLINDFILL_INVITE_CODES: "sec-test",
      NEAR_RPC_1: "  https://rpc.mainnet.fastnear.com/?apiKey=FN_SECRET_KEY_999&dkey=FN_DKEY_555&access_token=FN_AT_444  ",
      NEAR_RPC_2: "https://user:pass@near.drpc.org/v1/DRPC_PATH_SECRET?dkey=DRPC_SECRET_888&access_token=DRPC_AT_777",
    });
    expect(secretCfg.nearRpcs).toEqual([
      "https://rpc.mainnet.fastnear.com/?apiKey=FN_SECRET_KEY_999&dkey=FN_DKEY_555&access_token=FN_AT_444",
      "https://user:pass@near.drpc.org/v1/DRPC_PATH_SECRET?dkey=DRPC_SECRET_888&access_token=DRPC_AT_777",
    ]);

    // 2) NearExecutor redacts rpcChecks and thrown Errors / BroadcastError
    const kp = KeyPair.fromRandom("ed25519");
    const floatId = "a".repeat(64);
    const recipientW = "b".repeat(64);
    const origFetch = globalThis.fetch;
    let sendMode: "ok" | "reject" | "network_throw" | "backup_failover" = "ok";

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u.startsWith("http://127.0.0.1:")) return origFetch(input as string, init);
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: Record<string, unknown> };
      const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
      if (body.method === "block") return ok({ header: { hash: "11111111111111111111111111111111", height: 228_300_000 } });
      if (body.method === "query") {
        const p = body.params;
        if (p.request_type === "view_account") return ok({ amount: "5000000000000000000000000" });
        if (p.request_type === "view_access_key") return ok({ nonce: "10", block_hash: "11111111111111111111111111111111" });
        if (p.request_type === "call_function" && p.method_name === "ft_balance_of") return ok({ result: [...Buffer.from(JSON.stringify("5000000000000000000000000"))] });
      }
      if (body.method === "send_tx") {
        if (sendMode === "reject") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: 1, error: { name: "HANDLER_ERROR", cause: { name: "INVALID_TRANSACTION" }, data: { TxExecutionError: { InvalidTxError: "InvalidNonce" } } } }),
            { status: 200 },
          );
        }
        if (sendMode === "network_throw") {
          throw new Error(`connect ECONNREFUSED ${u}`);
        }
        if (sendMode === "backup_failover" && u.includes("fastnear.com")) {
          return new Response("Bad Gateway", { status: 502 });
        }
        return ok({
          final_execution_status: "EXECUTED_OPTIMISTIC",
          status: { SuccessValue: "" },
          receipts_outcome: [
            {
              outcome: {
                executor_id: "token.rhealab.near",
                logs: [`EVENT_JSON:${JSON.stringify({ standard: "nep141", version: "1.0.0", event: "ft_transfer", data: [{ old_owner_id: "v2.ref-finance.near", new_owner_id: recipientW, amount: "40000000000" }] })}`],
                status: { SuccessValue: "" },
              },
            },
          ],
        });
      }
      if (body.method === "EXPERIMENTAL_tx_status") {
        return ok({ status: { Failure: { ActionError: "rejected" } }, receipts_outcome: [] });
      }
      throw new Error(`Unexpected secret test fetch: ${u}`);
    }) as typeof fetch;

    const near = new NearExecutor({
      accountId: floatId,
      privateKey: kp.toString(),
      rpcs: secretCfg.nearRpcs,
    });
    const quote = {
      chain: "near" as const,
      tokenOut: "token.rhealab.near",
      amountInNative: "355000000000000000000000",
      amountInUsd: 1,
      expectedOut: "40000000000",
      minAmountOut: "38000000000",
      expectedOutUsd: 0.99,
      slippageBps: 150,
      refundableOverhead: { nativeAmount: "15000000000000000000000", nativeSymbol: "NEAR", usdEstimate: 0.04, description: "" },
      solverChainAddress: floatId,
      rawContext: { actions: [{ pool_id: 1 }], tokenStorageMin: "1250000000000000000000", amountInYocto: "355000000000000000000000", nearUsdPrice: 2.0 },
    };
    const prepped = { txHashes: [] as string[], recipientRegistered: true, floatRegistered: true };

    try {
      const res = await near.executeBuy(quote, recipientW, prepped);
      expect(res.rpcChecks).toEqual([{ rpc: "https://rpc.mainnet.fastnear.com", ok: true }]);
      expect(JSON.stringify(res)).not.toContain("FN_SECRET_KEY_999");
      expect(JSON.stringify(res)).not.toContain("FN_DKEY_555");
      expect(JSON.stringify(res)).not.toContain("FN_AT_444");

      sendMode = "backup_failover";
      const resBackup = await near.executeBuy(quote, recipientW, prepped);
      expect(resBackup.rpcChecks).toEqual([{ rpc: "https://near.drpc.org", ok: true }]);
      expect(JSON.stringify(resBackup)).not.toContain("DRPC_PATH_SECRET");
      expect(JSON.stringify(resBackup)).not.toContain("DRPC_SECRET_888");
      expect(JSON.stringify(resBackup)).not.toContain("DRPC_AT_777");
      expect(JSON.stringify(resBackup)).not.toContain("user:pass");

      sendMode = "reject";
      await expect(near.executeBuy(quote, recipientW, prepped)).rejects.toSatisfy((err: Error) => {
        expect(err.message).toContain("https://rpc.mainnet.fastnear.com");
        expect(err.message).not.toContain("FN_SECRET_KEY_999");
        expect(err.message).not.toContain("FN_DKEY_555");
        expect(err.message).not.toContain("FN_AT_444");
        return true;
      });

      sendMode = "network_throw";
      await expect(near.executeBuy(quote, recipientW, prepped)).rejects.toSatisfy((err: Error) => {
        expect(err.message).not.toContain("FN_SECRET_KEY_999");
        expect(err.message).not.toContain("FN_DKEY_555");
        expect(err.message).not.toContain("FN_AT_444");
        expect(err.message).not.toContain("DRPC_PATH_SECRET");
        expect(err.message).not.toContain("DRPC_SECRET_888");
        expect(err.message).not.toContain("DRPC_AT_777");
        expect(err.message).not.toContain("user:pass");
        return true;
      });
    } finally {
      await near.flushPendingInits();
      globalThis.fetch = origFetch;
    }

    // 3) Server /v1/rpc-proxy/near never leaks target URL query params on upstream HTTP error or fetch throw
    let proxyUpstreamMode: "http_500" | "fetch_throw" = "http_500";
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u.startsWith("http://127.0.0.1:")) return origFetch(input as string, init);
      if (proxyUpstreamMode === "http_500") {
        return new Response(`Internal error calling ${u}`, { status: 500 });
      }
      throw new Error(`ECONNREFUSED ${u}`);
    }) as typeof fetch;

    const { server } = createSolverServer({
      config: secretCfg,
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
      demoGuard: new DemoGuard({ masterSecret: "s", inviteCodes: secretCfg.inviteCodes }),
      executors: {},
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      for (const modeChoice of ["http_500", "fetch_throw"] as const) {
        proxyUpstreamMode = modeChoice;
        const r = await origFetch(`${base}/v1/rpc-proxy/near`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "query", params: {} }),
        });
        expect(r.status).toBe(502);
        const txt = await r.text();
        expect(txt).not.toContain("FN_SECRET_KEY_999");
        expect(txt).not.toContain("FN_DKEY_555");
        expect(txt).not.toContain("FN_AT_444");
        expect(txt).not.toContain("apiKey");
        expect(txt).not.toContain("dkey");
        expect(txt).not.toContain("access_token");
      }
    } finally {
      server.close();
      globalThis.fetch = origFetch;
    }
  });

  it("executeBuy re-wraps drained wNEAR buffer cleanly after prepareBuyStorage with monotonic nonces and uses finality=optimistic for view_access_key", async () => {
    const kp = KeyPair.fromRandom("ed25519");
    const floatId = "a".repeat(64);
    const recipientW = "b".repeat(64);
    const qtc = "qtc.omft.near";
    const usdc = "17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";
    const dclPools = [`${usdc}|wrap.near|100`, `${usdc}|${qtc}|2000`];
    const origFetch = globalThis.fetch;

    let wrapBal = 0n;
    let wRegistered = false;
    let floatRegistered = false;
    const accessKeyFinalities: unknown[] = [];
    const sentTxPayloads: string[] = [];
    const sentTxNonces: bigint[] = [];

    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: Record<string, unknown> };
      const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
      if (body.method === "block") {
        return ok({ header: { hash: "11111111111111111111111111111111", height: 228_300_000 } });
      }
      if (body.method === "query") {
        const p = body.params;
        if (p.request_type === "view_account" && p.account_id === floatId) {
          return ok({ amount: "10000000000000000000000000" });
        }
        if (p.request_type === "view_account" && p.account_id === recipientW) {
          return ok({ amount: "2000000000000000000000" });
        }
        if (p.request_type === "view_access_key") {
          accessKeyFinalities.push(p.finality);
          return ok({ nonce: "200", block_hash: "11111111111111111111111111111111" });
        }
        if (p.request_type === "call_function") {
          const decoded = JSON.parse(Buffer.from(String(p.args_base64), "base64").toString()) as { account_id?: string };
          if (p.account_id === "wrap.near" && p.method_name === "ft_balance_of") {
            return ok({ result: [...Buffer.from(JSON.stringify(wrapBal.toString()))] });
          }
          if (p.account_id === "wrap.near" && p.method_name === "storage_balance_of") {
            return ok({ result: [...Buffer.from(JSON.stringify({ total: "1250000000000000000000" }))] });
          }
          if (p.account_id === qtc && p.method_name === "storage_balance_of") {
            const reg = decoded.account_id === recipientW ? wRegistered : floatRegistered;
            return ok({ result: [...Buffer.from(JSON.stringify(reg ? { total: "1250000000000000000000" } : null))] });
          }
          if (p.account_id === qtc && p.method_name === "ft_balance_of") {
            return ok({ result: [...Buffer.from(JSON.stringify("0"))] });
          }
        }
      }
      if (body.method === "send_tx") {
        const raw = Buffer.from(String(body.params.signed_tx_base64), "base64");
        sentTxNonces.push(raw.readBigUInt64LE(4 + 64 + 1 + 32));
        const str = raw.toString("utf8");
        sentTxPayloads.push(str);
        if (str.includes("near_deposit")) {
          wrapBal = 2_000_000_000_000_000_000_000_000n;
          return ok({
            final_execution_status: "EXECUTED_OPTIMISTIC",
            status: { SuccessValue: "" },
            receipts_outcome: [{ outcome: { executor_id: "wrap.near", logs: [], status: { SuccessValue: "" } } }],
          });
        }
        if (str.includes("storage_deposit")) {
          wRegistered = true;
          floatRegistered = true;
          return ok({
            final_execution_status: "EXECUTED_OPTIMISTIC",
            status: { SuccessValue: "" },
            receipts_outcome: [{ outcome: { executor_id: qtc, logs: [], status: { SuccessValue: "" } } }],
          });
        }
        if (str.includes("ft_transfer_call")) {
          return ok({
            final_execution_status: "EXECUTED_OPTIMISTIC",
            status: { SuccessValue: "" },
            receipts_outcome: [
              {
                outcome: {
                  executor_id: qtc,
                  logs: [
                    `EVENT_JSON:${JSON.stringify({
                      standard: "nep141",
                      version: "1.0.0",
                      event: "ft_transfer",
                      data: [{ old_owner_id: "dclv2.ref-labs.near", new_owner_id: floatId, amount: "42500000000" }],
                    })}`,
                  ],
                  status: { SuccessValue: "" },
                },
              },
            ],
          });
        }
        if (str.includes("ft_transfer")) {
          return ok({
            final_execution_status: "EXECUTED_OPTIMISTIC",
            status: { SuccessValue: "" },
            receipts_outcome: [
              {
                outcome: {
                  executor_id: qtc,
                  logs: [
                    `EVENT_JSON:${JSON.stringify({
                      standard: "nep141",
                      version: "1.0.0",
                      event: "ft_transfer",
                      data: [{ old_owner_id: floatId, new_owner_id: recipientW, amount: "42500000000" }],
                    })}`,
                  ],
                  status: { SuccessValue: "" },
                },
              },
            ],
          });
        }
      }
      throw new Error(`Unexpected drained-wNEAR test RPC: ${body.method}`);
    }) as typeof fetch;

    const nearExec = new NearExecutor({
      accountId: floatId,
      privateKey: kp.toString(),
      rpcs: ["https://near-wrap-race.invalid", "https://near-wrap-race-b.invalid"],
    });

    try {
      const dclQuote = {
        chain: "near" as const,
        tokenOut: qtc,
        amountInNative: "500000000000000000000000",
        amountInUsd: 1,
        expectedOut: "42804024372",
        minAmountOut: "41519903641",
        expectedOutUsd: 0.99,
        slippageBps: 300,
        refundableOverhead: { nativeAmount: "15000000000000000000000", nativeSymbol: "NEAR", usdEstimate: 0.04, description: "" },
        solverChainAddress: floatId,
        rawContext: {
          routeKind: "rhea-dcl" as const,
          poolIds: dclPools,
          tokenStorageMin: "1250000000000000000000",
          amountInYocto: "500000000000000000000000",
          nearUsdPrice: 2.0,
        },
      };

      const prep = await nearExec.prepareBuyStorage(dclQuote, recipientW);
      expect(prep).toEqual({
        txHashes: [expect.any(String)],
        recipientRegistered: false,
        floatRegistered: false,
        storageSubmitted: true,
        wrapBufferReady: true,
      });

      // Simulate concurrent buy draining shared wrap.near buffer before Buy A enters executeBuy
      wrapBal = 0n;

      const bought = await nearExec.executeBuy(dclQuote, recipientW, prep);
      expect(bought.deliveredAmount).toBe("42500000000");
      // Txs: [prep near_deposit, prep storage_deposit, execute near_deposit re-wrap, execute ft_transfer_call, execute ft_transfer]
      expect(sentTxPayloads).toHaveLength(5);
      expect(sentTxPayloads[2]).toContain("near_deposit");
      expect(sentTxPayloads[3]).toContain("ft_transfer_call");
      expect(sentTxPayloads[4]).toContain("ft_transfer");
      expect(bought.additionalTxHashes).toHaveLength(2);
      expect(bought.additionalTxHashes![0]).toBe(prep.txHashes[0]);
      expect(bought.additionalTxHashes![1]).not.toBe(bought.txHash);

      // Strict monotonic contiguous nonces across all 5 txs (201n..205n; 0 extra view_access_key RPCs between re-wrap/swap/delivery) and finality="optimistic" on view_access_key
      expect(sentTxNonces).toEqual([201n, 202n, 203n, 204n, 205n]);
      expect(sentTxNonces.every((n, i) => i === 0 || n > sentTxNonces[i - 1]!)).toBe(true);
      expect(accessKeyFinalities.length).toBeGreaterThan(0);
      expect(accessKeyFinalities.every((f) => f === "optimistic")).toBe(true);
    } finally {
      await nearExec.flushPendingInits();
      globalThis.fetch = origFetch;
    }
  });

  it("prepareBuyStorage enforces MAX_PREFINALITY_TOKEN_STORAGE griefing cap while registering exact-boundary tokens pre-finality", async () => {
    const kp = KeyPair.fromRandom("ed25519");
    const floatId = "a".repeat(64);
    const recipientW = "b".repeat(64);
    const highStorageTok = "highstorage.near";
    const boundaryTok = "boundary.near";
    const origFetch = globalThis.fetch;

    let tokStorageReads = 0;
    const sentTxPayloads: string[] = [];
    const registeredOnTok = new Set<string>();

    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: Record<string, unknown> };
      const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
      if (body.method === "block") {
        return ok({ header: { hash: "11111111111111111111111111111111", height: 228_300_000 } });
      }
      if (body.method === "query") {
        const p = body.params;
        if (p.request_type === "view_account" && p.account_id === floatId) {
          return ok({ amount: "10000000000000000000000000" });
        }
        if (p.request_type === "view_account" && p.account_id === recipientW) {
          return ok({ amount: "2000000000000000000000" });
        }
        if (p.request_type === "view_access_key") {
          return ok({ nonce: "10", block_hash: "11111111111111111111111111111111" });
        }
        if (p.request_type === "call_function") {
          const decoded = JSON.parse(Buffer.from(String(p.args_base64), "base64").toString()) as { account_id?: string };
          if (p.account_id === "wrap.near" && p.method_name === "ft_balance_of") {
            return ok({ result: [...Buffer.from(JSON.stringify("5000000000000000000000000"))] });
          }
          if (p.method_name === "storage_balance_of") {
            tokStorageReads += 1;
            const key = `${String(p.account_id)}:${decoded.account_id ?? ""}`;
            return ok({ result: [...Buffer.from(JSON.stringify(registeredOnTok.has(key) ? { total: "1" } : null))] });
          }
          if (p.method_name === "ft_balance_of") {
            return ok({ result: [...Buffer.from(JSON.stringify("0"))] });
          }
        }
      }
      if (body.method === "send_tx") {
        const str = Buffer.from(String(body.params.signed_tx_base64), "base64").toString("utf8");
        sentTxPayloads.push(str);
        if (str.includes("storage_deposit")) {
          if (str.includes(highStorageTok)) {
            registeredOnTok.add(`${highStorageTok}:${recipientW}`);
            registeredOnTok.add(`${highStorageTok}:${floatId}`);
          } else {
            registeredOnTok.add(`${boundaryTok}:${recipientW}`);
            registeredOnTok.add(`${boundaryTok}:${floatId}`);
          }
          return ok({
            final_execution_status: "EXECUTED_OPTIMISTIC",
            status: { SuccessValue: "" },
            receipts_outcome: [{ outcome: { executor_id: highStorageTok, logs: [], status: { SuccessValue: "" } } }],
          });
        }
        if (str.includes("ft_transfer_call")) {
          const tok = str.includes(highStorageTok) ? highStorageTok : boundaryTok;
          return ok({
            final_execution_status: "EXECUTED_OPTIMISTIC",
            status: { SuccessValue: "" },
            receipts_outcome: [
              {
                outcome: {
                  executor_id: tok,
                  logs: [
                    `EVENT_JSON:${JSON.stringify({
                      standard: "nep141",
                      version: "1.0.0",
                      event: "ft_transfer",
                      data: [{ old_owner_id: "dclv2.ref-labs.near", new_owner_id: floatId, amount: "42500000000" }],
                    })}`,
                  ],
                  status: { SuccessValue: "" },
                },
              },
            ],
          });
        }
        if (str.includes("ft_transfer")) {
          return ok({
            final_execution_status: "EXECUTED_OPTIMISTIC",
            status: { SuccessValue: "" },
            receipts_outcome: [
              {
                outcome: {
                  executor_id: highStorageTok,
                  logs: [
                    `EVENT_JSON:${JSON.stringify({
                      standard: "nep141",
                      version: "1.0.0",
                      event: "ft_transfer",
                      data: [{ old_owner_id: floatId, new_owner_id: recipientW, amount: "42500000000" }],
                    })}`,
                  ],
                  status: { SuccessValue: "" },
                },
              },
            ],
          });
        }
      }
      throw new Error(`Unexpected cap test RPC: ${body.method}`);
    }) as typeof fetch;

    const nearExec = new NearExecutor({
      accountId: floatId,
      privateKey: kp.toString(),
      rpcs: ["https://near-cap-a.invalid", "https://near-cap-b.invalid"],
    });

    try {
      const highStorageDclQuote = {
        chain: "near" as const,
        tokenOut: highStorageTok,
        amountInNative: "500000000000000000000000",
        amountInUsd: 1,
        expectedOut: "42804024372",
        minAmountOut: "41519903641",
        expectedOutUsd: 0.99,
        slippageBps: 300,
        refundableOverhead: { nativeAmount: "15000000000000000000000", nativeSymbol: "NEAR", usdEstimate: 0.04, description: "" },
        solverChainAddress: floatId,
        rawContext: {
          routeKind: "rhea-dcl" as const,
          poolIds: [`wrap.near|${highStorageTok}|2000`],
          tokenStorageMin: "10000000000000000000000", // 0.01 NEAR > 0.0025 NEAR cap
          amountInYocto: "500000000000000000000000",
          nearUsdPrice: 2.0,
        },
      };

      // Above cap: skips pre-finality tokenOut storage reads & storage_deposit txs
      const skippedPrep = await nearExec.prepareBuyStorage(highStorageDclQuote, recipientW);
      expect(skippedPrep).toEqual({
        txHashes: [],
        recipientRegistered: false,
        floatRegistered: false,
        storageSubmitted: false,
        wrapBufferReady: true,
      });
      expect(tokStorageReads).toBe(0);
      expect(sentTxPayloads).toHaveLength(0);

      // Post-finality executeBuy registers both accounts cleanly in one batched storage_deposit tx before swapping
      const bought = await nearExec.executeBuy(highStorageDclQuote, recipientW, skippedPrep);
      expect(bought.deliveredAmount).toBe("42500000000");
      expect(sentTxPayloads[0]).toContain("storage_deposit");
      expect(sentTxPayloads[0]).toContain(`"account_id":"${recipientW}"`);
      expect(sentTxPayloads[0]).toContain(`"account_id":"${floatId}"`);

      // Exact boundary (2500000000000000000000 = 0.0025 NEAR): still prepares storage pre-finality
      // AND verify executeBuy fallback populated knownFloatStorageTokens for highStorageTok (0 extra floatId storage checks!)
      const readsBeforeFallbackCheck = tokStorageReads;
      const recheckPrep = await nearExec.prepareBuyStorage(
        {
          ...highStorageDclQuote,
          rawContext: {
            ...highStorageDclQuote.rawContext,
            tokenStorageMin: "1250000000000000000000",
          },
        },
        "c".repeat(64),
      );
      expect(tokStorageReads - readsBeforeFallbackCheck).toBe(1);
      expect(recheckPrep.floatRegistered).toBe(true);

      const sentBeforeBoundary = sentTxPayloads.length;
      const boundaryQuote = {
        ...highStorageDclQuote,
        tokenOut: boundaryTok,
        rawContext: {
          ...highStorageDclQuote.rawContext,
          poolIds: [`wrap.near|${boundaryTok}|2000`],
          tokenStorageMin: "2500000000000000000000",
        },
      };
      const boundaryPrep = await nearExec.prepareBuyStorage(boundaryQuote, recipientW);
      expect(boundaryPrep.recipientRegistered).toBe(false);
      expect(boundaryPrep.floatRegistered).toBe(false);
      expect(boundaryPrep.storageSubmitted).toBe(true);
      expect(boundaryPrep.wrapBufferReady).toBe(true);
      expect(boundaryPrep.txHashes).toHaveLength(1);
      expect(sentTxPayloads.length).toBe(sentBeforeBoundary + 1);
      expect(sentTxPayloads[sentBeforeBoundary]).toContain(boundaryTok);
    } finally {
      await nearExec.flushPendingInits();
      globalThis.fetch = origFetch;
    }
  });

  it("quoteRheaRoute aborts stalled HTTP 200 response bodies at 1200ms soft-cap and enforces 8000ms hard timeout when both stall", async () => {
    vi.useFakeTimers();
    const kp = KeyPair.fromRandom("ed25519");
    const floatId = "a".repeat(64);
    const qtc = "qtc.omft.near";
    const dclPools = [`wrap.near|${qtc}|2000`];
    const origFetch = globalThis.fetch;

    let bodyMode: "sr_body_stalled_intear_fast" | "both_bodies_stalled" = "sr_body_stalled_intear_fast";
    let lastSrSignal: AbortSignal | undefined;
    let srBodyAborted = false;

    const stalledBodyResponse = (signal: AbortSignal | undefined, onAbort?: () => void) =>
      new Response(
        new ReadableStream({
          start(ctrl) {
            if (!signal) return;
            const handleAbort = () => {
              onAbort?.();
              ctrl.error(new DOMException("Aborted", "AbortError"));
            };
            if (signal.aborted) handleAbort();
            else signal.addEventListener("abort", handleAbort, { once: true });
          },
        }),
        { status: 200 },
      );

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u === "https://api.unrealized.trade/healthz") {
        return new Response(JSON.stringify({ status: { nearUsd: 2.0 } }), { status: 200 });
      }
      if (u.startsWith("https://smartrouter.rhea.finance/findPath")) {
        lastSrSignal = init?.signal ?? undefined;
        if (bodyMode === "sr_body_stalled_intear_fast") {
          return stalledBodyResponse(lastSrSignal, () => {
            srBodyAborted = true;
          });
        }
        // Un-abortable hung json() body to verify QUOTE_HARD_TIMEOUT_MS=8000 catches even broken streams
        return { ok: true, status: 200, json: () => new Promise(() => {}) } as unknown as Response;
      }
      if (u.startsWith("https://router.intear.tech/route")) {
        if (bodyMode === "sr_body_stalled_intear_fast") {
          await new Promise((r) => setTimeout(r, 10));
          const dclArgs = Buffer.from(
            JSON.stringify({
              receiver_id: "dclv2.ref-labs.near",
              amount: "500000000000000000000000",
              msg: JSON.stringify({ Swap: { pool_ids: dclPools, output_token: qtc, min_output_amount: "41500000000", skip_unwrap_near: true } }),
            }),
          ).toString("base64");
          return new Response(
            JSON.stringify([
              {
                dex_id: "RheaDcl",
                estimated_amount: { amount_out: "42800000000" },
                worst_case_amount: { amount_out: "41500000000" },
                execution_instructions: [{ NearTransaction: { receiver_id: "wrap.near", actions: [{ FunctionCall: { method_name: "ft_transfer_call", args: dclArgs } }] } }],
              },
            ]),
            { status: 200 },
          );
        }
        return { ok: true, status: 200, json: () => new Promise(() => {}) } as unknown as Response;
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: Record<string, unknown> };
      if (body.method === "query" && body.params.method_name === "storage_balance_bounds") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { result: [...Buffer.from(JSON.stringify({ min: "1250000000000000000000" }))] } }), { status: 200 });
      }
      throw new Error(`Unexpected body-stall test fetch: ${u}`);
    }) as typeof fetch;

    const near = new NearExecutor({
      accountId: floatId,
      privateKey: kp.toString(),
      rpcs: ["https://near-stall-a.invalid", "https://near-stall-b.invalid"],
    });

    try {
      // 1) SmartRouter returns HTTP 200 headers immediately while body stream stalls -> 1200ms soft-cap aborts SmartRouter body and returns Intear DCL route
      bodyMode = "sr_body_stalled_intear_fast";
      const p1 = near.quoteBuy(qtc, 1, 300, 0);
      await vi.advanceTimersByTimeAsync(1250);
      const q1 = await p1;
      expect(q1.expectedOut).toBe("42800000000");
      expect(lastSrSignal?.aborted).toBe(true);
      expect(srBodyAborted).toBe(true);

      // 2) Both SmartRouter and Intear hang forever on r.json() after HTTP 200 headers -> QUOTE_HARD_TIMEOUT_MS (8000ms) terminates cleanly
      bodyMode = "both_bodies_stalled";
      let settledBefore8s = false;
      const p2 = near.quoteBuy(qtc, 1, 300, 0);
      const p2Outcome = p2.then(
        () => {
          settledBefore8s = true;
          return "resolved";
        },
        (err: Error) => {
          settledBefore8s = true;
          return `rejected:${err.message}`;
        },
      );
      await vi.advanceTimersByTimeAsync(7500);
      expect(settledBefore8s).toBe(false);
      await vi.advanceTimersByTimeAsync(600);
      expect(await p2Outcome).toMatch(/^rejected:No Rhea route found/);
    } finally {
      vi.useRealTimers();
      globalThis.fetch = origFetch;
    }
  });

  it("config trims HOOD/BASE/SOL RPC envs and EvmExecutor hardens URL redaction, 502 HTML failover, 2x L2 fee buffer, and sendRawTxSafe recovery", async () => {
    const { config: emptyRpcCfg } = loadConfigFromEnv({
      HOOD_RPC_1: "   ",
      HOOD_RPC_2: "",
      BASE_RPC_1: "\t ",
      BASE_RPC_2: "",
      SOL_RPC_1: "  ",
      SOL_RPC_2: "",
    });
    expect(emptyRpcCfg.hoodRpcs).toEqual(["https://rpc.mainnet.chain.robinhood.com", "https://robinhood-rpc.publicnode.com"]);
    expect(emptyRpcCfg.baseRpcs).toEqual(["https://base-rpc.publicnode.com", "https://mainnet.base.org"]);
    expect(emptyRpcCfg.solRpcs).toEqual(["https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"]);

    const { config: trimmedCfg } = loadConfigFromEnv({
      HOOD_RPC_1: "  https://hood.alchemy.invalid/v2/HOOD_KEY_1?apiKey=Q1  ",
      HOOD_RPC_2: "  https://user:pass@hood-bak.invalid/v2/HOOD_KEY_2?dkey=Q2  ",
      BASE_RPC_1: "  https://base-custom.invalid/v2/BASE_KEY ",
      SOL_RPC_1: "   ",
      HELIUS_API_KEY: " helius-trimmed-key ",
    });
    expect(trimmedCfg.hoodRpcs).toEqual([
      "https://hood.alchemy.invalid/v2/HOOD_KEY_1?apiKey=Q1",
      "https://user:pass@hood-bak.invalid/v2/HOOD_KEY_2?dkey=Q2",
    ]);
    expect(trimmedCfg.baseRpcs[0]).toBe("https://base-custom.invalid/v2/BASE_KEY");
    expect(trimmedCfg.solRpcs[0]).toBe("https://mainnet.helius-rpc.com/?api-key=helius-trimmed-key");

    const floatPriv = "0x" + "11".repeat(32);
    const wAccount = privateKeyToAccount(("0x" + "22".repeat(32)) as `0x${string}`);
    const floatAddr = privateKeyToAccount(floatPriv as `0x${string}`).address;
    const tokenAddr = "0x940181a94a35a4569e4529a3cdfb74e38fd98631";
    const routerAddr = "0x3333333333333333333333333333333333333333";
    const origFetch = globalThis.fetch;

    type EvmCase =
      | "failover_502_html"
      | "ambiguous_already_known_reverted"
      | "ambiguous_seen_on_poll_2"
      | "ambiguous_absent_onchain"
      | "http_429_failover_ok"
      | "http_429_both_fail"
      | "deterministic_reject"
      | "sell_already_known_recover";
    let mode: EvmCase = "failover_502_html";
    let swapped = false;
    let backupSendHits = 0;
    let txByHashCalls = 0;
    let lastBroadcastedRaw = "";
    const floatBalBeforeBlk = 1_000_000_000_000_000_000n;
    const sellOutWei = 500_000_000_000_000n;

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u === "https://api.unrealized.trade/healthz") {
        return new Response(JSON.stringify({ status: { nearUsd: 2.0, tickers: [{ symbol: "ETH", usd: 2000 }] } }), { status: 200 });
      }
      if (u === "https://api.relay.link/quote/v3") {
        const reqBody = JSON.parse(String(init?.body ?? "{}")) as { originCurrency?: string };
        const isSellQuote = reqBody.originCurrency !== "0x0000000000000000000000000000000000000000";
        return new Response(
          JSON.stringify({
            steps: [{ id: "swap", items: [{ data: { to: routerAddr, value: isSellQuote ? "0" : "500000000000000", data: "0x1234", gas: "200000" } }] }],
            details: {
              currencyOut: isSellQuote
                ? { amount: sellOutWei.toString(), minimumAmount: "480000000000000", amountUsd: "1.0" }
                : { amount: "5000000000000000000", minimumAmount: "4900000000000000000", amountUsd: "1.0" },
            },
          }),
          { status: 200 },
        );
      }
      const isPrimary = u.includes("hood.alchemy.invalid");
      if (!isPrimary && JSON.parse(String(init?.body ?? "{}")).method === "eth_sendRawTransaction") {
        backupSendHits += 1;
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: unknown[] };
      const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });

      if (body.method === "eth_call") {
        if (mode === "sell_already_known_recover") {
          return ok(`0x${(1_000_000n).toString(16).padStart(64, "0")}`);
        }
        return ok(swapped ? `0x${(5_000_000_000_000_000_000n).toString(16).padStart(64, "0")}` : `0x${"0".repeat(64)}`);
      }
      if (body.method === "eth_getTransactionCount") return ok("0x7");
      if (body.method === "eth_getBlockByNumber") {
        if (mode === "failover_502_html" && isPrimary) {
          return new Response("<html><body>502 Bad Gateway</body></html>", { status: 502 });
        }
        return ok({ baseFeePerGas: "0x5f5e100" }); // 0.1 gwei (100_000_000 wei)
      }
      if (body.method === "eth_maxPriorityFeePerGas") return ok("0x2faf080"); // 0.05 gwei (50_000_000 wei)
      if (body.method === "eth_estimateGas") return ok("0x30d40"); // 200_000
      if (body.method === "eth_getBalance") {
        const who = String(body.params[0] ?? "").toLowerCase();
        const tag = String(body.params[1] ?? "latest");
        if (who === wAccount.address.toLowerCase()) return ok(`0x${(100_000_000_000_000n).toString(16)}`);
        if (who === floatAddr.toLowerCase()) {
          if (tag === "0x10") return ok(`0x${(floatBalBeforeBlk + sellOutWei).toString(16)}`);
          return ok(`0x${floatBalBeforeBlk.toString(16)}`);
        }
        return ok("0x0");
      }
      if (body.method === "eth_sendRawTransaction") {
        lastBroadcastedRaw = String(body.params[0]);
        if (mode === "failover_502_html") {
          if (isPrimary) return new Response("<html>502 Bad Gateway</html>", { status: 502 });
          swapped = true;
          return ok(keccak256(lastBroadcastedRaw as `0x${string}`));
        }
        if (mode === "ambiguous_already_known_reverted") {
          if (isPrimary) return new Response("<html>502 Bad Gateway</html>", { status: 502 });
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "already known" } }), { status: 200 });
        }
        if (mode === "ambiguous_seen_on_poll_2") {
          if (isPrimary) return new Response("<html>502 Bad Gateway</html>", { status: 502 });
          return new Response("<html>503 Unavailable</html>", { status: 503 });
        }
        if (mode === "ambiguous_absent_onchain") {
          if (isPrimary) throw new Error(`connect ECONNREFUSED ${u}`);
          return new Response("<html>503 Unavailable</html>", { status: 503 });
        }
        if (mode === "http_429_failover_ok") {
          if (isPrimary) return new Response("Too Many Requests", { status: 429 });
          swapped = true;
          return ok(keccak256(lastBroadcastedRaw as `0x${string}`));
        }
        if (mode === "http_429_both_fail") {
          return new Response("Too Many Requests", { status: 429 });
        }
        if (mode === "deterministic_reject") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "insufficient funds for transfer" } }), { status: 200 });
        }
        if (mode === "sell_already_known_recover") {
          if (isPrimary) return new Response("<html>502 Bad Gateway</html>", { status: 502 });
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "known transaction" } }), { status: 200 });
        }
      }
      if (body.method === "eth_getTransactionByHash") {
        txByHashCalls += 1;
        if (mode === "ambiguous_seen_on_poll_2" && txByHashCalls >= 3) {
          swapped = true;
          return ok({ hash: body.params[0] });
        }
        return ok(null);
      }
      if (body.method === "eth_getTransactionReceipt") {
        if (mode === "failover_502_html" || mode === "http_429_failover_ok") {
          if (isPrimary) return new Response("<html>502</html>", { status: 502 });
          return ok({ status: "0x1", blockNumber: "0x100" });
        }
        if (mode === "ambiguous_seen_on_poll_2") {
          if (txByHashCalls >= 3) return ok({ status: "0x1", blockNumber: "0x102" });
          return ok(null);
        }
        if (mode === "ambiguous_already_known_reverted") {
          // Receipt mined and reverted on-chain -> verifyFinality triggers BroadcastError (never pre-broadcast double refund)
          return ok({ status: "0x0", blockNumber: "0x101" });
        }
        if (mode === "sell_already_known_recover") {
          return ok({ status: "0x1", blockNumber: "0x10" });
        }
        return ok(null);
      }
      throw new Error(`Unexpected EVM hardening RPC: ${body.method} (${u})`);
    }) as typeof fetch;

    try {
      const hood = new EvmExecutor({
        chain: "robinhood",
        chainId: 4663,
        privateKeyHex: floatPriv,
        rpcs: trimmedCfg.hoodRpcs,
        dustWei: 36_000_000_000_000n,
      });
      const buyQuote = {
        chain: "robinhood" as const,
        tokenOut: tokenAddr,
        amountInNative: "500000000000000",
        amountInUsd: 1,
        expectedOut: "5000000000000000000",
        minAmountOut: "4900000000000000000",
        expectedOutUsd: 0.99,
        slippageBps: 300,
        refundableOverhead: { nativeAmount: "36000000000000", nativeSymbol: "ETH", usdEstimate: 0.05, description: "" },
        solverChainAddress: floatAddr,
        rawContext: { routerTo: routerAddr, routerValue: "500000000000000", routerData: "0x1234", gasDustWei: "36000000000000", ethUsdPrice: 2000 },
      };

      // 1) 502 HTML failover succeeds, verifies 2x baseFee + prio + 1_000_000n fee & 130% gas margin, and redacts rpcChecks
      mode = "failover_502_html";
      const okBuy = await hood.executeBuy(buyQuote, wAccount.address);
      expect(okBuy.rpcChecks).toEqual([{ rpc: "https://hood-bak.invalid", ok: true, blockNumber: 256 }]);
      expect(JSON.stringify(okBuy)).not.toContain("HOOD_KEY_1");
      expect(JSON.stringify(okBuy)).not.toContain("HOOD_KEY_2");
      expect(JSON.stringify(okBuy)).not.toContain("dkey");
      expect(JSON.stringify(okBuy)).not.toContain("user:pass");
      const parsedTx = parseTransaction(lastBroadcastedRaw as `0x02${string}`);
      expect(parsedTx.maxFeePerGas).toBe(100_000_000n * 2n + 50_000_000n + 1_000_000n);
      expect(parsedTx.gas).toBe((200_000n * 130n) / 100n);

      // 2) "already known" ALWAYS returns computedHash directly (0 eth_getTransactionByHash pre-checks) -> enters verifyFinality -> throws BroadcastError on reverted receipt
      mode = "ambiguous_already_known_reverted";
      const txByHashBeforeKnown = txByHashCalls;
      await expect(hood.executeBuy(buyQuote, wAccount.address)).rejects.toSatisfy((err: Error) => {
        expect(err).toBeInstanceOf(BroadcastError);
        expect((err as BroadcastError).broadcastTxHash).toBe(keccak256(lastBroadcastedRaw as `0x${string}`));
        expect(JSON.stringify(err.message)).not.toContain("HOOD_KEY_1");
        expect(JSON.stringify(err.message)).not.toContain("HOOD_KEY_2");
        return true;
      });
      expect(txByHashCalls).toBe(txByHashBeforeKnown);

      // 2b) Ambiguous 502 + 503 where poll #2 (after 350ms) sees tx on-chain -> recovers & succeeds!
      swapped = false;
      mode = "ambiguous_seen_on_poll_2";
      txByHashCalls = 0;
      const pollRecovered = await hood.executeBuy(buyQuote, wAccount.address);
      expect(pollRecovered.txHash).toBe(keccak256(lastBroadcastedRaw as `0x${string}`));
      expect(pollRecovered.deliveredAmount).toBe("5000000000000000000");

      // 3) Ambiguous network/503 with null receipt & txByHash across all 3 polls [0, 350, 700] -> throws BroadcastError (reconcile, never blind-refund!)
      swapped = false;
      mode = "ambiguous_absent_onchain";
      txByHashCalls = 0;
      await expect(hood.executeBuy(buyQuote, wAccount.address)).rejects.toSatisfy((err: Error) => {
        expect(err).toBeInstanceOf(BroadcastError);
        expect((err as BroadcastError).broadcastTxHash).toBe(keccak256(lastBroadcastedRaw as `0x${string}`));
        expect(err.message).toContain("https://hood-bak.invalid");
        expect(err.message).not.toContain("HOOD_KEY_1");
        expect(err.message).not.toContain("HOOD_KEY_2");
        expect(err.message).not.toContain("Q1");
        expect(err.message).not.toContain("Q2");
        expect(err.message).not.toContain("user:pass");
        return true;
      });
      expect(txByHashCalls).toBe(6);

      // 3b) HTTP 429 on primary fails over cleanly to backup without ambiguity; HTTP 429 on both fails WITHOUT false BroadcastError!
      swapped = false;
      mode = "http_429_failover_ok";
      const okAfter429 = await hood.executeBuy(buyQuote, wAccount.address);
      expect(okAfter429.rpcChecks).toEqual([{ rpc: "https://hood-bak.invalid", ok: true, blockNumber: 256 }]);

      mode = "http_429_both_fail";
      const txByHashBefore429 = txByHashCalls;
      await expect(hood.executeBuy(buyQuote, wAccount.address)).rejects.toSatisfy((err: Error) => {
        expect(err).not.toBeInstanceOf(BroadcastError);
        expect(err.message).toContain("HTTP 429");
        expect(err.message).not.toContain("HOOD_KEY_2");
        return true;
      });
      expect(txByHashCalls).toBe(txByHashBefore429);

      // 4) Clean deterministic rejection on primary does NOT retry backup RPC
      mode = "deterministic_reject";
      const backupBeforeReject = backupSendHits;
      await expect(hood.executeBuy(buyQuote, wAccount.address)).rejects.toSatisfy((err: Error) => {
        expect(err).not.toBeInstanceOf(BroadcastError);
        expect(err.message).toContain("insufficient funds for transfer");
        expect(err.message).not.toContain("HOOD_KEY_1");
        return true;
      });
      expect(backupSendHits).toBe(backupBeforeReject);

      // 5) submitSell also uses sendRawTxSafe (502 primary + "known transaction" backup recovers via on-chain tx + receipt)
      mode = "sell_already_known_recover";
      const prepSell = await hood.prepareSell({
        quoteId: "hood_sell_1",
        tokenAddress: tokenAddr,
        amountIn: "500000",
        walletAddressW: wAccount.address,
        slippageBps: 300,
      });
      if (prepSell.signingPayload.kind !== "evm-steps") throw new Error("unexpected");
      const signedTxs: string[] = [];
      for (const s of prepSell.signingPayload.steps) {
        expect(BigInt(s.maxFeePerGas)).toBe(100_000_000n * 2n + 50_000_000n + 1_000_000n);
        expect(BigInt(s.gasLimit)).toBe((200_000n * 130n) / 100n);
        signedTxs.push(
          await wAccount.signTransaction({
            type: "eip1559",
            chainId: 4663,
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
      const sold = await hood.submitSell({
        quoteId: "hood_sell_1",
        chain: "robinhood",
        walletAddressW: wAccount.address,
        userFarId: "a".repeat(64),
        signedPayload: { kind: "evm-steps", signedTxsHex: signedTxs },
      });
      expect(sold.txHash).toBe(keccak256(signedTxs[0] as `0x${string}`));
      expect(sold.rpcChecks).toEqual([{ rpc: "https://hood.alchemy.invalid", ok: true, blockNumber: 16 }]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("NearExecutor INCLUDED prep polls storage_balance_of without duplicate tx, reads wrap.near once, reuses DCL sequential nonce & 30s block_hash, and invalidates on InvalidNonce", async () => {
    const kp = KeyPair.fromRandom("ed25519");
    const floatId = "a".repeat(64);
    const recipientW = "b".repeat(64);
    const qtc = "qtc.omft.near";
    const usdc = "17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";
    const dclPools = [`${usdc}|wrap.near|100`, `${usdc}|${qtc}|2000`];
    const origFetch = globalThis.fetch;

    let finalBlockCalls = 0;
    let accessKeyCalls = 0;
    let txStatusCalls = 0;
    let executeWrapReads = 0;
    let executeStorageDepositTxs = 0;
    let storagePollReadsDuringExec = 0;
    let trackingExecute = false;
    let swapErrMode: "none" | "invalid_nonce" | "invalid_nonce_with_ak" | "expired" = "none";
    let failIncludedStorage = false;
    const txOrder: Array<{ waitUntil?: string; nonce: bigint; kind: string }> = [];

    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: Record<string, unknown> };
      const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });

      if (body.method === "block") {
        expect(body.params.finality).toBe("final");
        finalBlockCalls += 1;
        return ok({ header: { hash: "11111111111111111111111111111111", height: 228_300_000 } });
      }
      if (body.method === "query") {
        const p = body.params;
        if (p.request_type === "view_account") {
          return ok({ amount: "10000000000000000000000000" });
        }
        if (p.request_type === "view_access_key") {
          expect(p.finality).toBe("optimistic");
          accessKeyCalls += 1;
          return ok({ nonce: "300" });
        }
        if (p.request_type === "call_function") {
          if (p.account_id === "wrap.near" && p.method_name === "ft_balance_of") {
            if (trackingExecute) executeWrapReads += 1;
            return ok({ result: [...Buffer.from(JSON.stringify("5000000000000000000000000"))] });
          }
          if (p.account_id === qtc && p.method_name === "storage_balance_of") {
            if (!trackingExecute) {
              return ok({ result: [...Buffer.from(JSON.stringify(null))] });
            }
            storagePollReadsDuringExec += 1;
            // First 2 reads (initial Promise.all) return null; subsequent 200ms poll returns registered -> 0 duplicate txs!
            const reg = storagePollReadsDuringExec > 2;
            return ok({ result: [...Buffer.from(JSON.stringify(reg ? { total: "1250000000000000000000" } : null))] });
          }
          if (p.account_id === qtc && p.method_name === "ft_balance_of") {
            return ok({ result: [...Buffer.from(JSON.stringify("0"))] });
          }
        }
      }
      if (body.method === "EXPERIMENTAL_tx_status") {
        txStatusCalls += 1;
        return ok({ status: { SuccessValue: "" }, receipts_outcome: [] });
      }
      if (body.method === "send_tx") {
        const raw = Buffer.from(String(body.params.signed_tx_base64), "base64");
        const nonce = raw.readBigUInt64LE(4 + 64 + 1 + 32);
        const str = raw.toString("utf8");
        const waitUntil = String(body.params.wait_until ?? "");
        if (str.includes("storage_deposit")) {
          if (trackingExecute) executeStorageDepositTxs += 1;
          txOrder.push({ waitUntil, nonce, kind: "storage_deposit" });
          if (failIncludedStorage) {
            failIncludedStorage = false;
            return ok({
              final_execution_status: "INCLUDED",
              transaction_outcome: { outcome: { status: { Failure: { ActionError: "DepositFailed" } } } },
              receipts_outcome: [{ outcome: { executor_id: qtc, logs: [], status: { SuccessValue: "" } } }],
            });
          }
          return ok({
            final_execution_status: "INCLUDED",
            receipts_outcome: [{ outcome: { executor_id: qtc, logs: [], status: { SuccessValue: "" } } }],
          });
        }
        if (str.includes("ft_transfer_call")) {
          if (swapErrMode === "invalid_nonce") {
            swapErrMode = "none";
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                error: { name: "HANDLER_ERROR", cause: { name: "INVALID_TRANSACTION" }, data: { TxExecutionError: { InvalidTxError: "InvalidNonce" } } },
              }),
              { status: 200 },
            );
          }
          if (swapErrMode === "invalid_nonce_with_ak") {
            swapErrMode = "none";
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                error: {
                  name: "HANDLER_ERROR",
                  cause: { name: "INVALID_TRANSACTION" },
                  data: { TxExecutionError: { InvalidTxError: { InvalidNonce: { tx_nonce: 305, ak_nonce: 350 } } } },
                },
              }),
              { status: 200 },
            );
          }
          if (swapErrMode === "expired") {
            swapErrMode = "none";
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                error: { name: "HANDLER_ERROR", cause: { name: "INVALID_TRANSACTION" }, data: { TxExecutionError: "Expired" } },
              }),
              { status: 200 },
            );
          }
          txOrder.push({ waitUntil, nonce, kind: "dcl_swap" });
          return ok({
            final_execution_status: "EXECUTED_OPTIMISTIC",
            status: { SuccessValue: "" },
            receipts_outcome: [
              {
                outcome: {
                  executor_id: qtc,
                  logs: [
                    `EVENT_JSON:${JSON.stringify({
                      standard: "nep141",
                      version: "1.0.0",
                      event: "ft_transfer",
                      data: [{ old_owner_id: "dclv2.ref-labs.near", new_owner_id: floatId, amount: "42500000000" }],
                    })}`,
                  ],
                  status: { SuccessValue: "" },
                },
              },
            ],
          });
        }
        if (str.includes("ft_transfer")) {
          txOrder.push({ waitUntil, nonce, kind: "dcl_delivery" });
          return ok({
            final_execution_status: "EXECUTED_OPTIMISTIC",
            status: { SuccessValue: "" },
            receipts_outcome: [
              {
                outcome: {
                  executor_id: qtc,
                  logs: [
                    `EVENT_JSON:${JSON.stringify({
                      standard: "nep141",
                      version: "1.0.0",
                      event: "ft_transfer",
                      data: [{ old_owner_id: floatId, new_owner_id: recipientW, amount: "42500000000" }],
                    })}`,
                  ],
                  status: { SuccessValue: "" },
                },
              },
            ],
          });
        }
      }
      throw new Error(`Unexpected NearExecutor speed test RPC: ${body.method}`);
    }) as typeof fetch;

    const near = new NearExecutor({
      accountId: floatId,
      privateKey: kp.toString(),
      rpcs: ["https://near-speed-a.invalid", "https://near-speed-b.invalid"],
    });

    try {
      const dclQuote = {
        chain: "near" as const,
        tokenOut: qtc,
        amountInNative: "500000000000000000000000",
        amountInUsd: 1,
        expectedOut: "42804024372",
        minAmountOut: "41519903641",
        expectedOutUsd: 0.99,
        slippageBps: 300,
        refundableOverhead: { nativeAmount: "15000000000000000000000", nativeSymbol: "NEAR", usdEstimate: 0.04, description: "" },
        solverChainAddress: floatId,
        rawContext: {
          routeKind: "rhea-dcl" as const,
          poolIds: dclPools,
          tokenStorageMin: "1250000000000000000000",
          amountInYocto: "500000000000000000000000",
          nearUsdPrice: 2.0,
        },
      };

      // 1) prepareBuyStorage submits via INCLUDED (~0.6-0.9s) and skips EXPERIMENTAL_tx_status completely
      const prep = await near.prepareBuyStorage(dclQuote, recipientW);
      expect(prep).toEqual({
        txHashes: [expect.any(String)],
        recipientRegistered: false,
        floatRegistered: false,
        storageSubmitted: true,
        wrapBufferReady: true,
      });
      expect(txOrder[0]?.waitUntil).toBe("INCLUDED");
      expect(txStatusCalls).toBe(0);
      expect(finalBlockCalls).toBe(1);

      // 2) executeBuy polls 200ms until in-flight INCLUDED storage lands (0 duplicate storage_deposit!), reads WRAP once,
      //    reuses cachedFinalBlockHash (still 1 call total), and uses nextSequentialTxParams (only 1 view_access_key for 2 DCL txs!)
      trackingExecute = true;
      const accessKeyBeforeExec = accessKeyCalls;
      const bought = await near.executeBuy(dclQuote, recipientW, prep);
      expect(bought.deliveredAmount).toBe("42500000000");
      expect(executeStorageDepositTxs).toBe(0);
      expect(storagePollReadsDuringExec).toBe(4);
      expect(executeWrapReads).toBe(1);
      expect(finalBlockCalls).toBe(1);
      expect(accessKeyCalls - accessKeyBeforeExec).toBe(1);
      expect(txOrder[1]).toEqual({ waitUntil: "INCLUDED", nonce: 302n, kind: "dcl_swap" });
      expect(txOrder[2]).toEqual({ waitUntil: "INCLUDED", nonce: 303n, kind: "dcl_delivery" });

      // 3) Clean InvalidNonce WITHOUT ak_nonce keeps monotonic lastFloatNonce (305n > 304n, NEVER resets to 0n!) while clearing cachedFinalBlockHash;
      //    InvalidNonce WITH ak_nonce:350 advances lastFloatNonce to 350 -> next nonce is 351n even when RPC view_access_key lags at 300;
      //    Expired clears cachedFinalBlockHash without rewinding lastFloatNonce (353n failed -> next is 354n)!
      swapErrMode = "invalid_nonce";
      await expect(near.executeBuy(dclQuote, recipientW, prep)).rejects.toThrow(/InvalidNonce/);
      expect(finalBlockCalls).toBe(1);
      await near.executeBuy(dclQuote, recipientW, prep);
      expect(finalBlockCalls).toBe(2);
      expect(txOrder[3]?.nonce).toBe(305n);
      expect(txOrder[4]?.nonce).toBe(306n);

      swapErrMode = "invalid_nonce_with_ak";
      await expect(near.executeBuy(dclQuote, recipientW, prep)).rejects.toThrow(/InvalidNonce/);
      await near.executeBuy(dclQuote, recipientW, prep);
      expect(finalBlockCalls).toBe(3);
      expect(txOrder[5]?.nonce).toBe(351n);

      swapErrMode = "expired";
      await expect(near.executeBuy(dclQuote, recipientW, prep)).rejects.toThrow(/Expired/);
      await near.executeBuy(dclQuote, recipientW, prep);
      expect(finalBlockCalls).toBe(4);
      expect(txOrder[7]?.nonce).toBe(354n);

      // 4) INCLUDED response with transaction_outcome Failure fails fast instead of returning ok:true
      trackingExecute = false;
      failIncludedStorage = true;
      await expect(near.prepareBuyStorage(dclQuote, recipientW)).rejects.toThrow(/failed on-chain finality check/);
    } finally {
      await near.flushPendingInits();
      globalThis.fetch = origFetch;
    }
  });

  it("NearExecutor uses wait_until=NONE in verifyFinality fallback, runs prepareSell checks in parallel with optimistic block, and caches knownFloatStorageTokens", async () => {
    const floatKp = KeyPair.fromRandom("ed25519");
    const wWallet = deriveFreshWallet(new Uint8Array(32).fill(0x44), "near", 0);
    const floatId = "f".repeat(64);
    const qtc = "qtc.omft.near";
    const usdc = "17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";
    const dclSellPools = [`${usdc}|${qtc}|2000`, `${usdc}|wrap.near|100`];
    const origFetch = globalThis.fetch;

    let inFlightSellPrep = 0;
    let maxConcurrentSellPrep = 0;
    let sellPrepBlockFinality: unknown;
    let verifyWaitUntilSaw: unknown;
    let floatStorageReads = 0;
    let floatStorageTxs = 0;
    let wrapBalReadsBetweenRelayAndSwap = 0;
    let afterDclRelayBeforeSwap = false;
    const sellSubmitNonces: bigint[] = [];

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u === "https://api.unrealized.trade/healthz") {
        return new Response(JSON.stringify({ status: { nearUsd: 2.0 } }), { status: 200 });
      }
      if (u.startsWith("https://smartrouter.rhea.finance/findPath")) {
        return new Response(JSON.stringify({ result_code: 0, result_data: { routes: [], amount_out: "0" } }), { status: 200 });
      }
      if (u.startsWith("https://router.intear.tech/route")) {
        inFlightSellPrep += 1;
        maxConcurrentSellPrep = Math.max(maxConcurrentSellPrep, inFlightSellPrep);
        await new Promise((r) => setTimeout(r, 15));
        inFlightSellPrep -= 1;
        const dclArgs = Buffer.from(
          JSON.stringify({
            receiver_id: "dclv2.ref-labs.near",
            amount: "42500000000",
            msg: JSON.stringify({
              Swap: { pool_ids: dclSellPools, output_token: "wrap.near", min_output_amount: "480000000000000000000000", skip_unwrap_near: true },
            }),
          }),
        ).toString("base64");
        return new Response(
          JSON.stringify([
            {
              dex_id: "RheaDcl",
              estimated_amount: { amount_out: "495000000000000000000000" },
              worst_case_amount: { amount_out: "480000000000000000000000" },
              execution_instructions: [
                { NearTransaction: { receiver_id: qtc, actions: [{ FunctionCall: { method_name: "ft_transfer_call", args: dclArgs } }] } },
              ],
            },
          ]),
          { status: 200 },
        );
      }

      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: Record<string, unknown> };
      const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });

      if (body.method === "block") {
        if (body.params.finality === "optimistic") {
          sellPrepBlockFinality = body.params.finality;
          inFlightSellPrep += 1;
          maxConcurrentSellPrep = Math.max(maxConcurrentSellPrep, inFlightSellPrep);
          await new Promise((r) => setTimeout(r, 15));
          inFlightSellPrep -= 1;
        }
        return ok({ header: { hash: "11111111111111111111111111111111", height: 228_300_000 } });
      }
      if (body.method === "query") {
        const p = body.params;
        if (p.request_type === "view_account") return ok({ amount: "10000000000000000000000000" });
        if (p.request_type === "view_access_key") {
          return ok({ nonce: p.account_id === wWallet.address ? "60" : "500" });
        }
        if (p.request_type === "call_function") {
          const decoded = JSON.parse(Buffer.from(String(p.args_base64), "base64").toString()) as { account_id?: string };
          if (p.account_id === "wrap.near" && p.method_name === "ft_balance_of") {
            if (afterDclRelayBeforeSwap) wrapBalReadsBetweenRelayAndSwap += 1;
            return ok({ result: [...Buffer.from(JSON.stringify("5000000000000000000000000"))] });
          }
          if (p.account_id === qtc && p.method_name === "ft_balance_of" && decoded.account_id === wWallet.address) {
            inFlightSellPrep += 1;
            maxConcurrentSellPrep = Math.max(maxConcurrentSellPrep, inFlightSellPrep);
            await new Promise((r) => setTimeout(r, 15));
            inFlightSellPrep -= 1;
            return ok({ result: [...Buffer.from(JSON.stringify("42500000000"))] });
          }
          if (p.method_name === "ft_balance_of") {
            return ok({ result: [...Buffer.from(JSON.stringify("0"))] });
          }
          if (p.method_name === "storage_balance_bounds") {
            return ok({ result: [...Buffer.from(JSON.stringify({ min: "1250000000000000000000" }))] });
          }
          if (p.account_id === qtc && p.method_name === "storage_balance_of" && decoded.account_id === floatId) {
            floatStorageReads += 1;
            return ok({ result: [...Buffer.from(JSON.stringify(floatStorageTxs > 0 ? { total: "1" } : null))] });
          }
        }
      }
      if (body.method === "send_tx") {
        const raw = Buffer.from(String(body.params.signed_tx_base64), "base64");
        const nonce = raw.readBigUInt64LE(4 + 64 + 1 + 32);
        const str = raw.toString("utf8");
        if (str.includes("storage_deposit")) {
          floatStorageTxs += 1;
          return ok({
            final_execution_status: "EXECUTED_OPTIMISTIC",
            status: { SuccessValue: "" },
            receipts_outcome: [{ outcome: { executor_id: qtc, logs: [], status: { SuccessValue: "" } } }],
          });
        }
        if (str.includes("actions")) {
          // executeBuy V1 tx returning NONE -> triggers verifyFinality fallback
          return ok({ final_execution_status: "NONE" });
        }
        if (str.includes(wWallet.address)) {
          // DCL relay tx in submitSell
          sellSubmitNonces.push(nonce);
          afterDclRelayBeforeSwap = true;
          return ok({
            final_execution_status: "EXECUTED_OPTIMISTIC",
            status: { SuccessValue: "" },
            receipts_outcome: [
              {
                outcome: {
                  executor_id: qtc,
                  logs: [
                    `EVENT_JSON:${JSON.stringify({
                      standard: "nep141",
                      version: "1.0.0",
                      event: "ft_transfer",
                      data: [{ old_owner_id: wWallet.address, new_owner_id: floatId, amount: "42500000000" }],
                    })}`,
                  ],
                  status: { SuccessValue: "" },
                },
              },
            ],
          });
        }
        // DCL sell swap tx in submitSell
        afterDclRelayBeforeSwap = false;
        sellSubmitNonces.push(nonce);
        return ok({
          final_execution_status: "EXECUTED_OPTIMISTIC",
          status: { SuccessValue: "" },
          receipts_outcome: [
            {
              outcome: {
                executor_id: "wrap.near",
                logs: [`Transfer 492000000000000000000000 from dclv2.ref-labs.near to ${floatId}`],
                status: { SuccessValue: "" },
              },
            },
          ],
        });
      }
      if (body.method === "EXPERIMENTAL_tx_status") {
        verifyWaitUntilSaw = body.params.wait_until;
        return ok({
          final_execution_status: "EXECUTED_OPTIMISTIC",
          status: { SuccessValue: "" },
          receipts_outcome: [
            {
              outcome: {
                executor_id: "token.rhealab.near",
                logs: [
                  `EVENT_JSON:${JSON.stringify({
                    standard: "nep141",
                    version: "1.0.0",
                    event: "ft_transfer",
                    data: [{ old_owner_id: "v2.ref-finance.near", new_owner_id: wWallet.address, amount: "40000000000" }],
                  })}`,
                ],
                status: { SuccessValue: "" },
              },
            },
          ],
        });
      }
      throw new Error(`Unexpected verifyFinality/prepareSell test RPC: ${body.method}`);
    }) as typeof fetch;

    const near = new NearExecutor({
      accountId: floatId,
      privateKey: floatKp.toString(),
      rpcs: ["https://near-opt-a.invalid", "https://near-opt-b.invalid"],
    });

    try {
      // 1) sendTxOptimistic returning NONE falls back to verifyFinality(EXECUTED_OPTIMISTIC) polling EXPERIMENTAL_tx_status with wait_until="NONE"
      const boughtV1 = await near.executeBuy(
        {
          chain: "near",
          tokenOut: "token.rhealab.near",
          amountInNative: "355000000000000000000000",
          amountInUsd: 1,
          expectedOut: "40000000000",
          minAmountOut: "38000000000",
          expectedOutUsd: 0.99,
          slippageBps: 150,
          refundableOverhead: { nativeAmount: "15000000000000000000000", nativeSymbol: "NEAR", usdEstimate: 0.04, description: "" },
          solverChainAddress: floatId,
          rawContext: { actions: [{ pool_id: 1 }], tokenStorageMin: "1250000000000000000000", amountInYocto: "355000000000000000000000", nearUsdPrice: 2.0 },
        },
        wWallet.address,
        { txHashes: [], recipientRegistered: true, floatRegistered: true },
      );
      expect(boughtV1.deliveredAmount).toBe("40000000000");
      expect(verifyWaitUntilSaw).toBe("NONE");

      // 2) prepareSell runs ft_balance_of + route + block(optimistic) in parallel & populates knownFloatStorageTokens
      const prep1 = await near.prepareSell({
        quoteId: "sq_opt_1",
        tokenAddress: qtc,
        amountIn: "42500000000",
        walletAddressW: wWallet.address,
        walletPublicKeyW: wWallet.publicKey,
        slippageBps: 300,
      });
      expect(maxConcurrentSellPrep).toBe(3);
      expect(sellPrepBlockFinality).toBe("optimistic");
      // 1 initial check + 1 mutex double-check before storage_deposit tx
      expect(floatStorageReads).toBe(2);
      expect(floatStorageTxs).toBe(1);

      if (prep1.signingPayload.kind !== "near-delegate") throw new Error("unexpected");
      const sig1 = signNearDelegateAction(
        {
          senderId: wWallet.address,
          publicKey: wWallet.publicKey,
          nonce: BigInt(prep1.signingPayload.nonce),
          maxBlockHeight: BigInt(prep1.signingPayload.maxBlockHeight),
          receiverId: prep1.signingPayload.receiverId,
          actions: prep1.signingPayload.actions.map((a) => ({ methodName: a.methodName, argsJson: a.argsJson, gas: BigInt(a.gas), deposit: BigInt(a.deposit) })),
        },
        wWallet.privateKey,
      );
      const sold1 = await near.submitSell({
        quoteId: "sq_opt_1",
        chain: "near",
        walletAddressW: wWallet.address,
        userFarId: "a".repeat(64),
        signedPayload: { kind: "near-delegate", delegateActionBase64: sig1.delegateActionBase64, signature: sig1.signature },
      });
      expect(sold1.proceedsNative).toBe("492000000000000000000000");
      expect(wrapBalReadsBetweenRelayAndSwap).toBe(0);
      expect(sellSubmitNonces).toHaveLength(2);
      expect(sellSubmitNonces[1]).toBe(sellSubmitNonces[0]! + 1n);

      // 3) Second prepareSell for same DCL token hits knownFloatStorageTokens cache (0 additional storage_balance_of calls!)
      await near.prepareSell({
        quoteId: "sq_opt_2",
        tokenAddress: qtc,
        amountIn: "42500000000",
        walletAddressW: wWallet.address,
        walletPublicKeyW: wWallet.publicKey,
        slippageBps: 300,
      });
      expect(floatStorageReads).toBe(2);
      expect(floatStorageTxs).toBe(1);
    } finally {
      await near.flushPendingInits();
      globalThis.fetch = origFetch;
    }
  });

  it("NearExecutor sendTxOptimistic broadcasts INCLUDED + polls wait_until=NONE skipping INCLUDED until EXECUTED_OPTIMISTIC, and quoteRheaRoute prefers 1-TX V1 within 50 bps of DCL", async () => {
    const kp = KeyPair.fromRandom("ed25519");
    const floatId = "a".repeat(64);
    const recipientW = "b".repeat(64);
    const rheaTok = "token.rhealab.near";
    const usdc = "17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";
    const dclPools = [`${usdc}|wrap.near|100`, `${usdc}|${rheaTok}|2000`];
    const origFetch = globalThis.fetch;

    let quoteGapMode: "dcl_20bps_higher" | "dcl_50bps_exact" | "dcl_100bps_higher" = "dcl_20bps_higher";
    let statusFailMode = false;
    let sendWaitUntilSaw: unknown;
    const statusWaitUntils: unknown[] = [];
    let statusPollCount = 0;

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u === "https://api.unrealized.trade/healthz") {
        return new Response(JSON.stringify({ status: { nearUsd: 2.0 } }), { status: 200 });
      }
      if (u.startsWith("https://smartrouter.rhea.finance/findPath")) {
        const amtIn = new URL(u).searchParams.get("amountIn") ?? "500000000000000000000000";
        const expectedV1 = quoteGapMode === "dcl_50bps_exact" ? "9950000" : "10000000";
        const minV1 = quoteGapMode === "dcl_50bps_exact" ? "9651500" : "9700000";
        return new Response(
          JSON.stringify({
            result_code: 0,
            result_data: {
              routes: [{ pools: [{ pool_id: "6458", token_in: "wrap.near", token_out: rheaTok, amount_in: amtIn, min_amount_out: minV1 }], amount_in: amtIn, min_amount_out: minV1 }],
              contract_in: "wrap.near",
              contract_out: rheaTok,
              amount_in: amtIn,
              amount_out: expectedV1,
            },
          }),
          { status: 200 },
        );
      }
      if (u.startsWith("https://router.intear.tech/route")) {
        const expectedDcl =
          quoteGapMode === "dcl_20bps_higher" ? "10020000" : quoteGapMode === "dcl_50bps_exact" ? "10000000" : "10100000";
        const dclArgs = Buffer.from(
          JSON.stringify({
            receiver_id: "dclv2.ref-labs.near",
            amount: "500000000000000000000000",
            msg: JSON.stringify({ Swap: { pool_ids: dclPools, output_token: rheaTok, min_output_amount: "9700000", skip_unwrap_near: true } }),
          }),
        ).toString("base64");
        return new Response(
          JSON.stringify([
            {
              dex_id: "RheaDcl",
              estimated_amount: { amount_out: expectedDcl },
              worst_case_amount: { amount_out: "9700000" },
              execution_instructions: [{ NearTransaction: { receiver_id: "wrap.near", actions: [{ FunctionCall: { method_name: "ft_transfer_call", args: dclArgs } }] } }],
            },
          ]),
          { status: 200 },
        );
      }

      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: Record<string, unknown> };
      const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });

      if (body.method === "block") {
        return ok({ header: { hash: "11111111111111111111111111111111", height: 228_300_000 } });
      }
      if (body.method === "query") {
        const p = body.params;
        if (p.method_name === "storage_balance_bounds") {
          return ok({ result: [...Buffer.from(JSON.stringify({ min: "1250000000000000000000" }))] });
        }
        if (p.request_type === "view_account") return ok({ amount: "10000000000000000000000000" });
        if (p.request_type === "view_access_key") return ok({ nonce: "400" });
        if (p.request_type === "call_function") {
          if (p.account_id === "wrap.near" && p.method_name === "ft_balance_of") {
            return ok({ result: [...Buffer.from(JSON.stringify("5000000000000000000000000"))] });
          }
          if (p.method_name === "ft_balance_of") {
            return ok({ result: [...Buffer.from(JSON.stringify("0"))] });
          }
        }
      }
      if (body.method === "send_tx") {
        sendWaitUntilSaw = body.params.wait_until;
        return ok({ final_execution_status: "INCLUDED" });
      }
      if (body.method === "EXPERIMENTAL_tx_status") {
        statusPollCount += 1;
        statusWaitUntils.push(body.params.wait_until);
        if (statusFailMode) {
          return ok({
            final_execution_status: "INCLUDED",
            transaction_outcome: { outcome: { status: { Failure: { ActionError: "InvalidArgs" } } } },
            receipts_outcome: [],
          });
        }
        if (statusPollCount === 1) {
          return ok({ final_execution_status: "NONE" });
        }
        if (statusPollCount === 2) {
          return ok({ final_execution_status: "INCLUDED" });
        }
        return ok({
          final_execution_status: "EXECUTED_OPTIMISTIC",
          status: { SuccessValue: "" },
          receipts_outcome: [
            {
              outcome: {
                executor_id: rheaTok,
                logs: [
                  `EVENT_JSON:${JSON.stringify({
                    standard: "nep141",
                    version: "1.0.0",
                    event: "ft_transfer",
                    data: [{ old_owner_id: "v2.ref-finance.near", new_owner_id: recipientW, amount: "10000000" }],
                  })}`,
                ],
                status: { SuccessValue: "" },
              },
            },
          ],
        });
      }
      throw new Error(`Unexpected no-hang test RPC: ${body.method}`);
    }) as typeof fetch;

    const near = new NearExecutor({
      accountId: floatId,
      privateKey: kp.toString(),
      rpcs: ["https://near-included-a.invalid", "https://near-included-b.invalid"],
    });

    try {
      // 1) DCL 20 bps better -> picks 1-TX Rhea V1
      quoteGapMode = "dcl_20bps_higher";
      const q20 = await near.quoteBuy(rheaTok, 1, 300, 0);
      expect(q20.expectedOut).toBe("10000000");
      expect(q20.rawContext).toMatchObject({ routeKind: "rhea-v1" });

      // 2) Exact 50 bps boundary -> still picks 1-TX Rhea V1
      quoteGapMode = "dcl_50bps_exact";
      const q50 = await near.quoteBuy(rheaTok, 1, 300, 0);
      expect(q50.expectedOut).toBe("9950000");
      expect(q50.rawContext).toMatchObject({ routeKind: "rhea-v1" });

      // 3) DCL 100 bps (>50 bps) better -> picks 2-TX Rhea DCL
      quoteGapMode = "dcl_100bps_higher";
      const q100 = await near.quoteBuy(rheaTok, 1, 300, 0);
      expect(q100.expectedOut).toBe("10100000");
      expect(q100.rawContext).toMatchObject({ routeKind: "rhea-dcl", poolIds: dclPools });

      // 4) sendTxOptimistic sends wait_until="INCLUDED" and polls EXPERIMENTAL_tx_status with wait_until="NONE",
      //    skipping NONE & INCLUDED until EXECUTED_OPTIMISTIC lands
      const bought = await near.executeBuy(q20, recipientW, { txHashes: [], recipientRegistered: true, floatRegistered: true });
      expect(sendWaitUntilSaw).toBe("INCLUDED");
      expect(statusPollCount).toBe(3);
      expect(statusWaitUntils).toEqual(["NONE", "NONE", "NONE"]);
      expect(bought.deliveredAmount).toBe("10000000");

      // 5) Fast-fail if wait_until=NONE poll sees Failure while still final_execution_status="INCLUDED"
      statusFailMode = true;
      statusPollCount = 0;
      await expect(
        near.executeBuy(q20, recipientW, { txHashes: [], recipientRegistered: true, floatRegistered: true }),
      ).rejects.toThrow(/failed on-chain finality verification/);
      expect(statusPollCount).toBe(1);
    } finally {
      await near.flushPendingInits();
      globalThis.fetch = origFetch;
    }
  });

  it("SettlementHealthMonitor applies 2-strike debounce, ignores HTTP 429, recovers in 1 hit, and supports live traffic fast-path", async () => {
    let now = 1_770_000_000_000;
    const probeBodies: Array<Record<string, unknown>> = [];
    const responses: Array<{ status: number; bodyText?: string; throwErr?: Error }> = [
      { status: 521, bodyText: "<!DOCTYPE html><html><title>521 Web server is down</title></html>" },
      { status: 429, bodyText: '{"message":"Too Many Requests"}' },
      { status: 400, bodyText: '{"message":"Quoting for this pair is not available","correlationId":"corr-xyz"}' },
      { status: 200, bodyText: '{"quote":{"amountIn":"1000000"}}' },
    ];
    let idx = 0;

    const farUsdc = "nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";
    const solverFarId = "a".repeat(64);
    const monitor = new SettlementHealthMonitor({
      apiKey: "secret_oneclick_jwt_do_not_leak",
      farUsdcAssetId: farUsdc,
      solverFarId,
      okIntervalMs: 60_000,
      unavailableIntervalMs: 30_000,
      nowFn: () => now,
      fetchFn: (async (_url, init) => {
        probeBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        const next = responses[idx++] ?? { status: 200, bodyText: "{}" };
        if (next.throwErr) throw next.throwErr;
        return new Response(next.bodyText ?? "", { status: next.status });
      }) as typeof fetch,
    });

    // Initial state is fail-open "ok"
    expect(monitor.getSnapshot()).toEqual({
      status: "ok",
      reason: null,
      sinceMs: null,
      lastCheckedMs: null,
    });

    // 1st strike (521 HTML): stays "ok" (2-strike debounce)
    now += 1_000;
    const afterStrike1 = await monitor.checkNow();
    expect(afterStrike1.status).toBe("ok");
    expect(afterStrike1.reason).toBeNull();
    expect(afterStrike1.lastCheckedMs).toBe(now);
    // Verify exact $0 dry CONFIDENTIAL_INTENTS quote payload with distinct refundTo !== recipient
    expect(probeBodies[0]).toMatchObject({
      dry: true,
      swapType: "EXACT_INPUT",
      originAsset: farUsdc,
      destinationAsset: farUsdc,
      depositType: "CONFIDENTIAL_INTENTS",
      recipientType: "CONFIDENTIAL_INTENTS",
      refundType: "CONFIDENTIAL_INTENTS",
      amount: "1000000",
      refundTo: "11".repeat(32),
      recipient: solverFarId,
    });
    expect(probeBodies[0]?.refundTo).not.toBe(probeBodies[0]?.recipient);

    // HTTP 429 rate-limit MUST NOT count as strike 2
    now += 1_000;
    const after429 = await monitor.checkNow();
    expect(after429.status).toBe("ok");
    expect(after429.reason).toBeNull();

    // 2nd consecutive real unavailability (400 Quoting not available): flips to "unavailable"
    now += 1_000;
    const afterStrike2 = await monitor.checkNow();
    expect(afterStrike2).toEqual({
      status: "unavailable",
      reason: "NEAR Intents private settlement is temporarily unavailable.",
      sinceMs: now,
      lastCheckedMs: now,
    });
    expect(JSON.stringify(afterStrike2)).not.toContain("corr-xyz");
    expect(JSON.stringify(afterStrike2)).not.toContain("secret_oneclick_jwt");
    expect(JSON.stringify(afterStrike2)).not.toContain("1click.chaindefuser.com");
    expect(JSON.stringify(afterStrike2).toLowerCase()).not.toContain("1click is down");

    // 1-hit recovery via HTTP 200 dry quote
    now += 1_000;
    const afterRecover = await monitor.checkNow();
    expect(afterRecover).toEqual({
      status: "ok",
      reason: null,
      sinceMs: null,
      lastCheckedMs: now,
    });

    // Live traffic fast-path: recordFailure ignores 429, trips on 2 real upstream failures, recordSuccess recovers in 1 hit
    now += 1_000;
    monitor.recordFailure(new Error("HTTP 429 Too Many Requests"), 429);
    expect(monitor.getSnapshot().status).toBe("ok");
    monitor.recordFailure(new Error('Private payment quote failed (400): {"message":"Quoting for this pair is not available","correlationId":"c1"}'));
    expect(monitor.getSnapshot().status).toBe("ok");
    now += 1_000;
    monitor.recordFailure(new Error("Private payment quote failed (521): <!DOCTYPE html><html>Cloudflare</html>"));
    expect(monitor.getSnapshot().status).toBe("unavailable");
    expect(monitor.getSnapshot().sinceMs).toBe(now);

    now += 1_000;
    const recoveredByTraffic = monitor.recordSuccess();
    expect(recoveredByTraffic).toEqual({
      status: "ok",
      reason: null,
      sinceMs: null,
      lastCheckedMs: now,
    });

    // Injectable probeFn + timer lifecycle cleans up cleanly on stop()
    let probeCalls = 0;
    const timedMonitor = new SettlementHealthMonitor({
      farUsdcAssetId: farUsdc,
      solverFarId,
      okIntervalMs: 25,
      unavailableIntervalMs: 15,
      probeFn: async () => {
        probeCalls += 1;
        return { status: 200 };
      },
    });
    timedMonitor.start();
    await new Promise((r) => setTimeout(r, 70));
    timedMonitor.stop();
    const stoppedCalls = probeCalls;
    expect(stoppedCalls).toBeGreaterThanOrEqual(2);
    await new Promise((r) => setTimeout(r, 60));
    expect(probeCalls).toBe(stoppedCalls);
  });

  it("exposes sanitized settlementHealth in /healthz and /v1/stream SSE, stays strictly fail-open on /v1/quote, and classifies upstream errors cleanly", async () => {
    const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: "health-test-code" });
    const ledger = new FloatLedger();
    ledger.setChainFloat("solana", 5_000_000_000n, 10_000_000n);
    const demoGuard = new DemoGuard({
      masterSecret: "health-test-secret",
      inviteCodes: ["health-test-code"],
      maxBudgetUsd: 10,
      maxSwapUsd: 2,
    });
    const session = demoGuard.authenticateInvite("health-test-code");

    const monitor = new SettlementHealthMonitor({
      farUsdcAssetId: config.farUsdcAssetId,
      solverFarId: "b".repeat(64),
      probeFn: async () => ({ status: 521, bodyText: "<!DOCTYPE html><html>521</html>" }),
    });
    // Trip monitor to unavailable (2 strikes)
    await monitor.checkNow();
    await monitor.checkNow();
    expect(monitor.getSnapshot().status).toBe("unavailable");

    let failQuoteMode: "none" | "quoting-unavailable" | "amount-too-low" = "none";
    const { server } = createSolverServer({
      config,
      oneClickApiKey: "secret_key_never_exposed",
      demoModeOnly: true,
      ledger,
      demoGuard,
      settlementHealthMonitor: monitor,
      settlement: {
        mode: "oneclick-far-http",
        getSolverFarId: () => "b".repeat(64),
        preparePaymentForQuote: async () => {
          if (failQuoteMode === "quoting-unavailable") {
            throw new Error(
              'Private payment quote failed (400): {"message":"Quoting for this pair is not available","correlationId":"corr_live_987"}',
            );
          }
          if (failQuoteMode === "amount-too-low") {
            throw new Error('Private payment quote failed (400): {"message":"Amount is too low","correlationId":"corr_low_123"}');
          }
          return {
            quoteId: "q_far_1",
            depositAddress: "d".repeat(64),
            unsignedPayload: "{}",
            amountIn: "1020000",
          };
        },
        submitUserPayment: async () => ({ intentId: "i_1", ackMs: 10 }),
        waitForFinality: async () => ({ intentId: "i_1", status: "SUCCESS", settlementMs: 10, amountIn: "1020000", amountOut: "1020000" }),
        creditUserPrivateBalance: async () => ({ intentId: "c_1", status: "SUCCESS", settlementMs: 10, amountIn: "1000000", amountOut: "1000000" }),
      },
      executors: {
        solana: {
          chain: "solana",
          getSolverAddress: () => "GLWAiWU726MQPCFGwZjFFGT2qADL39Wj2LJh6sSyBt6u",
          getFloatBalance: async () => 5_000_000_000n,
          quoteBuy: async () => ({
            chain: "solana",
            tokenOut: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
            amountInNative: "10000000",
            amountInUsd: 1,
            expectedOut: "2000000",
            minAmountOut: "1940000",
            expectedOutUsd: 1,
            slippageBps: 300,
            solverChainAddress: "GLWAiWU726MQPCFGwZjFFGT2qADL39Wj2LJh6sSyBt6u",
            refundableOverhead: { nativeAmount: "0", nativeSymbol: "SOL", usdEstimate: 0, description: "none" },
            rawContext: {},
          }),
          executeBuy: async () => {
            throw new Error("not used");
          },
          prepareSell: async () => {
            throw new Error("not used");
          },
          submitSell: async () => {
            throw new Error("not used");
          },
        },
      },
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1) /healthz exposes strictly sanitized settlementHealth
      const hRes = await fetch(`${baseUrl}/healthz`);
      expect(hRes.status).toBe(200);
      const hJson = (await hRes.json()) as { settlementHealth?: Record<string, unknown> };
      expect(Object.keys(hJson.settlementHealth ?? {}).sort()).toEqual(["lastCheckedMs", "reason", "sinceMs", "status"]);
      expect(hJson.settlementHealth?.status).toBe("unavailable");
      expect(hJson.settlementHealth?.reason).toBe("NEAR Intents private settlement is temporarily unavailable.");

      // 2) /v1/stream SSE snapshot includes settlementHealth
      const sseFrame = await new Promise<string>((resolve, reject) => {
        const req = httpRequest(
          `${baseUrl}/v1/stream?chain=solana&address=JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN&tf=15m`,
          (res) => {
            let buf = "";
            res.on("data", (ch) => {
              buf += ch.toString("utf8");
              if (buf.includes("\n\n")) {
                req.destroy();
                resolve(buf);
              }
            });
          },
        );
        req.on("error", (e) => {
          if ((e as NodeJS.ErrnoException).code !== "ECONNRESET") reject(e);
        });
        req.end();
      });
      const dataLine = sseFrame.split("\n").find((l) => l.startsWith("data: "));
      expect(dataLine).toBeTruthy();
      const snap = JSON.parse(dataLine!.slice("data: ".length)) as { settlementHealth?: Record<string, unknown> };
      expect(snap.settlementHealth?.status).toBe("unavailable");
      expect(snap.settlementHealth?.reason).toBe("NEAR Intents private settlement is temporarily unavailable.");

      // 3) Strictly advisory & fail-open: /v1/quote STILL succeeds while monitor is "unavailable" AND recovers monitor in 1 hit!
      const qOkRes = await fetch(`${baseUrl}/v1/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-demo-token": session.sessionToken },
        body: JSON.stringify({
          chain: "solana",
          side: "buy",
          tokenIn: config.farUsdcAssetId,
          tokenOut: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
          amountIn: "1000000",
          slippageBps: 300,
          userFarId: session.farAccountId,
        }),
      });
      expect(qOkRes.status).toBe(200);
      expect(monitor.getSnapshot().status).toBe("ok");

      // 4) Two live quote failures with upstream "Quoting for this pair is not available" return sanitized error+code+stage AND flip monitor fast-path
      failQuoteMode = "quoting-unavailable";
      for (let i = 0; i < 2; i++) {
        const qFailRes = await fetch(`${baseUrl}/v1/quote`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-demo-token": session.sessionToken },
          body: JSON.stringify({
            chain: "solana",
            side: "buy",
            tokenIn: config.farUsdcAssetId,
            tokenOut: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
            amountIn: "1000000",
            slippageBps: 300,
            userFarId: session.farAccountId,
          }),
        });
        expect(qFailRes.status).toBe(400);
        const errBody = (await qFailRes.json()) as { error: string; code: string; stage: string };
        expect(errBody.error).toBe(
          "NEAR Intents private settlement is temporarily unavailable. No funds were moved — please try again shortly.",
        );
        expect(errBody.code).toBe("SETTLEMENT_UNAVAILABLE");
        expect(errBody.stage).toBe("vault");
        expect(errBody.error).not.toContain("corr_live_987");
        expect(errBody.error).not.toContain("{");
      }
      expect(monitor.getSnapshot().status).toBe("unavailable");

      // 5) P1 #1: Two "Amount is too low" 400 failures leave settlementHealth === "ok" and return clean amount message
      monitor.recordSuccess();
      expect(monitor.getSnapshot().status).toBe("ok");
      failQuoteMode = "amount-too-low";
      for (let i = 0; i < 2; i++) {
        const lowRes = await fetch(`${baseUrl}/v1/quote`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-demo-token": session.sessionToken },
          body: JSON.stringify({
            chain: "solana",
            side: "buy",
            tokenIn: config.farUsdcAssetId,
            tokenOut: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
            amountIn: "1000000",
            slippageBps: 300,
            userFarId: session.farAccountId,
          }),
        });
        expect(lowRes.status).toBe(400);
        const lowBody = (await lowRes.json()) as { error: string; code: string; stage: string };
        expect(lowBody.code).toBe("SOLVER_ERROR");
        expect(lowBody.code).not.toBe("SETTLEMENT_UNAVAILABLE");
        expect(lowBody.stage).toBe("vault");
        expect(lowBody.error.toLowerCase()).toContain("amount");
        expect(lowBody.error).not.toContain("corr_low_123");
      }
      expect(monitor.getSnapshot().status).toBe("ok");

      // 6) P1 #2: /v1/rail/v0/quote returning 400 "Quoting for this pair is not available" MUST NOT trip settlementHealth, whereas 521 HTML DOES
      const origFetch = globalThis.fetch;
      let railStubMode: "400-quoting" | "521-html" = "400-quoting";
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const target = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (target.startsWith("https://1click.chaindefuser.com/")) {
          if (railStubMode === "400-quoting") {
            return new Response(
              JSON.stringify({ message: "Quoting for this pair is not available", correlationId: "rail_400" }),
              { status: 400, headers: { "content-type": "application/json" } },
            );
          }
          return new Response("<!DOCTYPE html><html><title>521 Web server is down</title></html>", {
            status: 521,
            headers: { "content-type": "text/html" },
          });
        }
        return origFetch(input, init);
      }) as typeof fetch;
      try {
        const railPayload = JSON.stringify({
          depositType: "CONFIDENTIAL_INTENTS",
          recipientType: "CONFIDENTIAL_INTENTS",
          recipient: "b".repeat(64),
          originAsset: config.farUsdcAssetId,
          destinationAsset: config.farUsdcAssetId,
          amount: "1000000",
        });
        for (let i = 0; i < 2; i++) {
          const r400 = await origFetch(`${baseUrl}/v1/rail/v0/quote`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-demo-token": session.sessionToken },
            body: railPayload,
          });
          expect(r400.status).toBe(400);
        }
        expect(monitor.getSnapshot().status).toBe("ok");

        railStubMode = "521-html";
        for (let i = 0; i < 2; i++) {
          const r521 = await origFetch(`${baseUrl}/v1/rail/v0/quote`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-demo-token": session.sessionToken },
            body: railPayload,
          });
          expect(r521.status).toBe(521);
        }
        expect(monitor.getSnapshot().status).toBe("unavailable");
      } finally {
        globalThis.fetch = origFetch;
      }
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("classifySolverError maps all failure categories cleanly, redacts secrets, and never leaks raw JSON/HTML or says '1Click is down'", () => {
    const html521 = classifySolverError(
      new Error("Private payment quote failed (521): <!DOCTYPE html><html><head><title>521 Web server is down</title></head></html>"),
    );
    expect(html521).toEqual({
      message: "NEAR Intents private settlement is temporarily unavailable. No funds were moved — please try again shortly.",
      code: "SETTLEMENT_UNAVAILABLE",
      stage: "vault",
    });

    const quoting400 = classifySolverError(
      new Error('Private payment quote failed (400): {"message":"Quoting for this pair is not available","correlationId":"cid_456"}'),
    );
    expect(quoting400).toEqual({
      message: "NEAR Intents private settlement is temporarily unavailable. No funds were moved — please try again shortly.",
      code: "SETTLEMENT_UNAVAILABLE",
      stage: "vault",
    });

    const insuffBal = classifySolverError(new Error("submit-intent failed (400): insufficient private USDC balance"));
    expect(insuffBal).toEqual({
      message: "Insufficient private USDC balance for this trade. Try a smaller amount or sell an existing position.",
      code: "INSUFFICIENT_BALANCE",
      stage: "vault",
    });

    const dexRoute = classifySolverError(new Error("Jupiter quote HTTP 400: NO_ROUTES_FOUND due to high price impact"));
    expect(dexRoute).toEqual({
      message: "No liquid DEX route available at this size or slippage. Try a smaller amount or higher slippage.",
      code: "DEX_ROUTE_UNAVAILABLE",
      stage: "dex",
    });

    const floatRebal = classifySolverError(new Error("INSUFFICIENT_SOLVER_FLOAT on base: requested=100, free=10"));
    expect(floatRebal).toEqual({
      message: "Solver float on this chain is temporarily rebalancing. Try another chain or retry in 1 minute.",
      code: "FLOAT_REBALANCING",
      stage: "solver",
    });

    const rpcTimeout = classifySolverError(new Error("Solana tx 5abc confirm timeout"));
    expect(rpcTimeout).toEqual({
      message: "Network confirmation timed out. Check your positions before retrying.",
      code: "CHAIN_TIMEOUT",
      stage: "dex",
    });

    const demoCap = classifySolverError(new Error("Demo swap cap $2.00 exceeded ($5.00)"));
    expect(demoCap.code).toBe("DEMO_SWAP_CAP");
    expect(demoCap.stage).toBe("auth");

    const invalidInvite = classifySolverError(new Error("Invalid invite password"));
    expect(invalidInvite.code).toBe("INVALID_INVITE");
    expect(invalidInvite.stage).toBe("auth");

    const redacted = classifySolverError(
      new Error("RPC failed at https://user:pw@rpc.example/?api-key=SUPERSECRET999 Bearer jwt_secret_token\n    at doWork (/app/server.ts:42:10)"),
    );
    expect(redacted.message).not.toContain("SUPERSECRET999");
    expect(redacted.message).not.toContain("jwt_secret_token");
    expect(redacted.message).not.toContain("user:pw");
    expect(redacted.message).not.toContain("/app/server.ts");

    const noDownPhrase = classifySolverError(new Error("Upstream notice: 1Click is down right now"));
    expect(noDownPhrase.message.toLowerCase()).not.toContain("1click is down");
    expect(noDownPhrase.message.toLowerCase()).toContain("temporarily unavailable");

    // P1 #1: Arbitrary 400 "Amount is too low" is NOT SETTLEMENT_UNAVAILABLE
    const amtLow = classifySolverError(
      new Error('Private payment quote failed (400): {"message":"Amount is too low","correlationId":"cid_amt"}'),
    );
    expect(amtLow.code).toBe("SOLVER_ERROR");
    expect(amtLow.stage).toBe("vault");
    expect(amtLow.message.toLowerCase()).toContain("amount");
    expect(amtLow.message).not.toContain("cid_amt");

    // P1 #3: DEX / RPC 5xx or HTML returns stage="dex" and NEVER claims "No funds were moved"
    const jup503 = classifySolverError("Jupiter quote failed (503): <html>Bad Gateway</html>");
    expect(jup503.stage).toBe("dex");
    expect(jup503.code).toBe("DEX_ROUTE_UNAVAILABLE");
    expect(jup503.message.toLowerCase()).not.toContain("no funds were moved");
    expect(jup503.message).not.toContain("<html");
  });

  it("post-move settlement errors (/v1/sell-submit credit & /v1/fill waitForFinality) return CREDIT_PENDING / SETTLEMENT_PENDING and NEVER say 'No funds were moved'", async () => {
    const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: "post-move-code" });
    const ledger = new FloatLedger();
    ledger.setChainFloat("solana", 5_000_000_000n, 10_000_000n);
    const demoGuard = new DemoGuard({
      masterSecret: "post-move-secret",
      inviteCodes: ["post-move-code"],
      maxBudgetUsd: 10,
      maxSwapUsd: 2,
    });
    const session = demoGuard.authenticateInvite("post-move-code");
    const far = deriveFarAccount(Buffer.from(session.disposableRootHex, "hex"));
    const walletW = deriveFreshWallet(Buffer.from(session.disposableRootHex, "hex"), "solana", 0).address;
    const jupMint = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
    ledger.recordDelivery("solana", walletW, jupMint, 1_000_000n);

    const monitor = new SettlementHealthMonitor({
      farUsdcAssetId: config.farUsdcAssetId,
      solverFarId: "e".repeat(64),
      probeFn: async () => ({ status: 200 }),
    });

    const depositAddr = "d".repeat(64);
    const { server } = createSolverServer({
      config,
      oneClickApiKey: "test-key",
      demoModeOnly: true,
      ledger,
      demoGuard,
      settlementHealthMonitor: monitor,
      settlement: {
        mode: "oneclick-far-http",
        getSolverFarId: () => "e".repeat(64),
        preparePaymentForQuote: async (req) => ({
          quoteId: "q_post_1",
          depositAddress: depositAddr,
          unsignedPayload: JSON.stringify({
            signer_id: req.userFarId,
            verifying_contract: "intents.far",
            deadline: new Date(Date.now() + 600_000).toISOString(),
            nonce: "nonce1",
            intents: [{ intent: "transfer", receiver_id: depositAddr, tokens: { [req.assetId]: req.amount } }],
          }),
          amountIn: req.amount,
        }),
        submitUserPayment: async () => ({ intentId: "intent_1", ackMs: 15 }),
        waitForFinality: async () => {
          throw new Error("1Click status failed (503): <html>Service Unavailable</html>");
        },
        creditUserPrivateBalance: async () => {
          throw new Error("Private payment quote failed (521): <!DOCTYPE html><html>521 Web server is down</html>");
        },
      },
      executors: {
        solana: {
          chain: "solana",
          getSolverAddress: () => "GLWAiWU726MQPCFGwZjFFGT2qADL39Wj2LJh6sSyBt6u",
          getFloatBalance: async () => 5_000_000_000n,
          quoteBuy: async () => ({
            chain: "solana",
            tokenOut: jupMint,
            amountInNative: "10000000",
            amountInUsd: 1,
            expectedOut: "2000000",
            minAmountOut: "1940000",
            expectedOutUsd: 1,
            slippageBps: 300,
            solverChainAddress: "GLWAiWU726MQPCFGwZjFFGT2qADL39Wj2LJh6sSyBt6u",
            refundableOverhead: { nativeAmount: "0", nativeSymbol: "SOL", usdEstimate: 0, description: "none" },
            rawContext: {},
          }),
          executeBuy: async () => {
            throw new Error("should not reach executeBuy");
          },
          prepareSell: async (req) => ({
            quoteId: req.quoteId,
            chain: "solana",
            expectedOut: "1000000",
            minAmountOut: "950000",
            expectedOutUsd: 1.0,
            solverChainAddress: "GLWAiWU726MQPCFGwZjFFGT2qADL39Wj2LJh6sSyBt6u",
            expiresAtMs: Date.now() + 30_000,
            signingPayload: { kind: "solana-vtx", txBase64: "AA==" },
          }),
          submitSell: async () => ({
            txHash: "solSellTx123",
            explorerUrl: "https://solscan.io/tx/solSellTx123",
            walletAddressW: walletW,
            tokenAddress: jupMint,
            soldAmount: "1000000",
            proceedsNative: "10000000",
            proceedsUsd: 1.0,
            chainMs: 120,
            rpcChecks: [],
          }),
        },
      },
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const hdrs = { "content-type": "application/json", "x-demo-token": session.sessionToken };

    try {
      // 1) /v1/sell-submit: on-chain sell succeeds, 521 on creditUserPrivateBalance -> CREDIT_PENDING (never "No funds were moved")
      const prepRes = await fetch(`${baseUrl}/v1/sell-prepare`, {
        method: "POST",
        headers: hdrs,
        body: JSON.stringify({
          chain: "solana",
          tokenAddress: jupMint,
          amountIn: "1000000",
          walletAddressW: walletW,
          walletPublicKeyW: walletW,
          slippageBps: 500,
          userFarId: session.farAccountId,
        }),
      });
      expect(prepRes.status).toBe(200);
      const prep = (await prepRes.json()) as { quoteId: string };

      const sellRes = await fetch(`${baseUrl}/v1/sell-submit`, {
        method: "POST",
        headers: hdrs,
        body: JSON.stringify({
          quoteId: prep.quoteId,
          chain: "solana",
          walletAddressW: walletW,
          userFarId: session.farAccountId,
          signedPayload: { kind: "solana-vtx", signedTxBase64: "AA==" },
        }),
      });
      expect(sellRes.status).toBe(400);
      const sellErr = (await sellRes.json()) as { error: string; code: string; stage: string };
      expect(sellErr.code).toBe("CREDIT_PENDING");
      expect(sellErr.stage).toBe("vault");
      expect(sellErr.error).toContain("journaled for automatic recovery");
      expect(sellErr.error.toLowerCase()).not.toContain("no funds were moved");

      // 2) /v1/fill: submitUserPayment succeeded, 503 on waitForFinality -> SETTLEMENT_PENDING (never "No funds were moved")
      const quoteRes = await fetch(`${baseUrl}/v1/quote`, {
        method: "POST",
        headers: hdrs,
        body: JSON.stringify({
          chain: "solana",
          side: "buy",
          tokenIn: config.farUsdcAssetId,
          tokenOut: jupMint,
          amountIn: "1000000",
          slippageBps: 300,
          userFarId: session.farAccountId,
        }),
      });
      expect(quoteRes.status).toBe(200);
      const quote = (await quoteRes.json()) as { quoteId: string; depositAddress: string; unsignedPaymentPayload: string };
      const signedPaymentIntent = far.signRawPayload(quote.unsignedPaymentPayload);

      const fillRes = await fetch(`${baseUrl}/v1/fill`, {
        method: "POST",
        headers: hdrs,
        body: JSON.stringify({
          quoteId: quote.quoteId,
          recipientW: walletW,
          depositAddress: quote.depositAddress,
          signedPaymentIntent,
          userFarId: session.farAccountId,
        }),
      });
      expect(fillRes.status).toBe(400);
      const fillErr = (await fillRes.json()) as { error: string; code: string; stage: string };
      expect(fillErr.code).toBe("SETTLEMENT_PENDING");
      expect(fillErr.stage).toBe("vault");
      expect(fillErr.error).toContain("tracked for automatic recovery");
      expect(fillErr.error.toLowerCase()).not.toContain("no funds were moved");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("encodes/decodes Four.meme Helper3 & TokenManager2 ABIs, batches Multicall3 curve info, rejects ERC-20 quotes, and routes PancakeSwap V3/V2 fallbacks", async () => {
    resetFourMemeInfoCache();
    const zeroAddr = "0x0000000000000000000000000000000000000000" as const;
    const memeToken = "0x1111111111111111111111111111111111114444" as const;
    const usdtPaired = "0x2222222222222222222222222222222222224444" as const;
    const recipientW = "0x02151d84EF543e4EcEF117a1a17A7Eaa9b424f52" as const;
    const solverAddr = "0x9D5c87e2Ea18F5F2C7Cf509FDced53DE5536AD77" as const;
    const seenSelectors: string[] = [];

    const mockRpc = async <T>(method: string, params: unknown[]): Promise<T> => {
      if (method !== "eth_call") throw new Error(`Unexpected method ${method}`);
      const call = params[0] as { to: string; data: string };
      const to = call.to.toLowerCase();
      const selector = call.data.slice(0, 10).toLowerCase();
      seenSelectors.push(selector);

      if (to === FOURMEME_HELPER_3.toLowerCase()) {
        // getTokenInfo (0x14f18e12 or decoded by input tail)
        if (call.data.toLowerCase().includes(memeToken.slice(2).toLowerCase()) && call.data.length === 74) {
          return encodeFunctionResult({
            abi: FOURMEME_HELPER_ABI,
            functionName: "getTokenInfo",
            result: [2n, FOURMEME_MANAGER_V2, zeroAddr, 100n, 100n, 0n, 1n, 500n, 1000n, parseEther("12"), parseEther("24"), false],
          }) as T;
        }
        // tryBuy (3 args)
        if (call.data.length > 74 + 64) {
          const isUsdt = call.data.toLowerCase().includes(usdtPaired.slice(2).toLowerCase());
          return encodeFunctionResult({
            abi: FOURMEME_HELPER_ABI,
            functionName: "tryBuy",
            result: [
              FOURMEME_MANAGER_V2,
              isUsdt ? usdtPaired : zeroAddr,
              parseEther("2500"),
              parseEther("0.0495"),
              parseEther("0.0005"),
              parseEther("0.05"),
              0n,
              parseEther("0.05"),
            ],
          }) as T;
        }
        // trySell (2 args)
        return encodeFunctionResult({
          abi: FOURMEME_HELPER_ABI,
          functionName: "trySell",
          result: [FOURMEME_MANAGER_V2, zeroAddr, parseEther("0.048"), parseEther("0.0005")],
        }) as T;
      }

      if (to === FOURMEME_MANAGER_V2.toLowerCase()) {
        return encodeFunctionResult({
          abi: FOURMEME_TM2_ABI,
          functionName: "_tokenInfos",
          result: [memeToken, zeroAddr, 0n, 1000n, 1000n, parseEther("24"), 1n, 500n, parseEther("12"), 100n, 1n, 1n, 0n],
        }) as T;
      }

      if (to === PCS_V3_QUOTER_V2.toLowerCase()) {
        // V3 succeeds for buy & sell with strong output
        return encodeFunctionResult({
          abi: PCS_V3_QUOTER_ABI,
          functionName: "quoteExactInputSingle",
          result: [parseEther("120"), 0n, 1, 110_000n],
        }) as T;
      }

      if (to === PCS_V2_ROUTER.toLowerCase()) {
        return encodeFunctionResult({
          abi: PCS_V2_ROUTER_ABI,
          functionName: "getAmountsOut",
          result: [parseEther("0.05"), parseEther("100")],
        }) as T;
      }

      throw new Error(`Unexpected eth_call target ${to}`);
    };

    const info = await getFourMemeTokenInfo(memeToken, mockRpc);
    expect(info.isFourMeme).toBe(true);
    expect(info.isActiveCurve).toBe(true);
    expect(info.isBnbPaired).toBe(true);
    expect(info.bondingProgressPct).toBe(50);

    const fmBuy = await quoteFourMemeBuy(memeToken, parseEther("0.05"), recipientW, 300, mockRpc);
    expect(fmBuy.to).toBe(FOURMEME_MANAGER_V2);
    expect(fmBuy.expectedOut).toBe(parseEther("2500"));
    expect(fmBuy.minAmountOut).toBe((parseEther("2500") * 9700n) / 10000n);
    expect(fmBuy.data.slice(0, 10).toLowerCase()).toBe("0x7f79f6df"); // buyTokenAMAP

    await expect(quoteFourMemeBuy(usdtPaired, parseEther("0.05"), recipientW, 300, mockRpc)).rejects.toThrow(
      /ERC-20 quote/i,
    );

    const fmSell = await quoteFourMemeSell(memeToken, parseEther("1000"), 300, mockRpc);
    expect(fmSell.to).toBe(FOURMEME_MANAGER_V2);
    expect(fmSell.spender).toBe(FOURMEME_MANAGER_V2);
    expect(fmSell.expectedOutWei).toBe(parseEther("0.048"));
    expect(fmSell.minFundsOutWei).toBe((parseEther("0.048") * 9700n) / 10000n);
    expect(fmSell.data.slice(0, 10).toLowerCase()).toBe("0x3e11741f"); // sellToken

    // PancakeSwap V3 preferred when quote >= V2, and fallback to V2 when V3 reverts
    const pcsV3Buy = await quotePancakeSwapBuy(memeToken, parseEther("0.05"), recipientW, 300, mockRpc);
    expect(pcsV3Buy.venue).toBe("PancakeSwap v3");
    expect(pcsV3Buy.to).toBe(PCS_V3_SMART_ROUTER);

    const pcsV3Sell = await quotePancakeSwapSell(memeToken, parseEther("1000"), solverAddr, 300, mockRpc);
    expect(pcsV3Sell.venue).toBe("PancakeSwap v3");
    expect(pcsV3Sell.to).toBe(PCS_V3_SMART_ROUTER);

    const v2OnlyRpc = async <T>(method: string, params: unknown[]): Promise<T> => {
      const call = params[0] as { to: string };
      if (call.to.toLowerCase() === PCS_V3_QUOTER_V2.toLowerCase()) {
        throw new Error("no V3 pool");
      }
      return mockRpc(method, params);
    };
    const pcsV2Buy = await quotePancakeSwapBuy(memeToken, parseEther("0.05"), recipientW, 300, v2OnlyRpc);
    expect(pcsV2Buy.venue).toBe("PancakeSwap v2");
    expect(pcsV2Buy.to).toBe(PCS_V2_ROUTER);
    const pcsV2Sell = await quotePancakeSwapSell(memeToken, parseEther("1000"), solverAddr, 300, v2OnlyRpc);
    expect(pcsV2Sell.venue).toBe("PancakeSwap v2");
    expect(pcsV2Sell.to).toBe(PCS_V2_ROUTER);

    // batchGetFourMemeInfo uses Multicall3 aggregate3 against Helper3
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      expect(String(input)).toBe("https://bsc-mc.invalid");
      const rpcBody = JSON.parse(String(init?.body ?? "{}")) as { params: Array<{ to: string }> };
      expect(rpcBody.params[0]?.to.toLowerCase()).toBe(BSC_MULTICALL3.toLowerCase());
      const itemData = encodeFunctionResult({
        abi: FOURMEME_HELPER_ABI,
        functionName: "getTokenInfo",
        result: [2n, FOURMEME_MANAGER_V2, zeroAddr, 100n, 100n, 0n, 1n, 800n, 1000n, parseEther("18"), parseEther("24"), false],
      });
      const encodedAgg = encodeFunctionResult({
        abi: [
          {
            type: "function",
            name: "aggregate3",
            stateMutability: "view",
            inputs: [],
            outputs: [
              {
                name: "returnData",
                type: "tuple[]",
                components: [
                  { name: "success", type: "bool" },
                  { name: "returnData", type: "bytes" },
                ],
              },
            ],
          },
        ] as const,
        functionName: "aggregate3",
        result: [{ success: true, returnData: itemData }],
      });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: encodedAgg }), { status: 200 });
    }) as typeof fetch;
    try {
      const batch = await batchGetFourMemeInfo([memeToken], globalThis.fetch, "https://bsc-mc.invalid");
      expect(batch.get(memeToken.toLowerCase())?.bondingProgressPct).toBe(75);
    } finally {
      globalThis.fetch = origFetch;
      expect(seenSelectors.length).toBeGreaterThan(0);
    }
  });

  it("executes active Four.meme bonding-curve buys (direct TM2 + post-buy dust resilience) and 4-step sells (sweep + full-exit dust refund + skip bonus + topUpBlk guard)", async () => {
    resetFourMemeInfoCache();
    resetNativePriceCacheForTests();
    const origFetch = globalThis.fetch;
    const solverPriv = "0x3333333333333333333333333333333333333333333333333333333333333333";
    const wPriv = "0x4444444444444444444444444444444444444444444444444444444444444444";
    const solverAcct = privateKeyToAccount(solverPriv);
    const wAcct = privateKeyToAccount(wPriv);
    const memeToken = "0x5555555555555555555555555555555555554444";
    const zeroAddr = "0x0000000000000000000000000000000000000000";

    let wTokBal = 0n;
    let wBnbBal = 0n;
    let solverBnbBal = parseEther("2");
    let solverNonce = 1;
    let dustShouldFail = false;
    const sentBuyTos: string[] = [];

    const signStep = async (step: {
      to: string;
      value: string;
      data: string;
      nonce: number;
      gasLimit: string;
      maxFeePerGas: string;
      maxPriorityFeePerGas: string;
    }) =>
      wAcct.signTransaction({
        type: "eip1559",
        chainId: 56,
        nonce: step.nonce,
        to: step.to as `0x${string}`,
        value: BigInt(step.value),
        data: step.data as `0x${string}`,
        gas: BigInt(step.gasLimit),
        maxFeePerGas: BigInt(step.maxFeePerGas),
        maxPriorityFeePerGas: BigInt(step.maxPriorityFeePerGas),
      });

    globalThis.fetch = (async (input, init) => {
      const u = String(input);
      if (u.startsWith("https://api.binance.com/api/v3/ticker/price?symbol=BNBUSDT")) {
        return new Response(JSON.stringify({ symbol: "BNBUSDT", price: "500.00" }), { status: 200 });
      }
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: unknown[] };
      const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });

      if (rpc.method === "eth_call") {
        const call = rpc.params[0] as { to: string; data: string };
        const to = call.to.toLowerCase();
        if (to === memeToken.toLowerCase()) {
          // allowance() returns 0x0, balanceOf() returns wTokBal
          if (call.data.toLowerCase().startsWith("0xdd62ed3e")) {
            return ok(`0x${0n.toString(16).padStart(64, "0")}`);
          }
          return ok(`0x${wTokBal.toString(16).padStart(64, "0")}`);
        }
        if (to === FOURMEME_HELPER_3.toLowerCase()) {
          if (call.data.length === 74) {
            return ok(
              encodeFunctionResult({
                abi: FOURMEME_HELPER_ABI,
                functionName: "getTokenInfo",
                result: [2n, FOURMEME_MANAGER_V2, zeroAddr, 100n, 100n, 0n, 1n, 500n, 1000n, parseEther("10"), parseEther("24"), false],
              }),
            );
          }
          if (call.data.length > 138) {
            return ok(
              encodeFunctionResult({
                abi: FOURMEME_HELPER_ABI,
                functionName: "tryBuy",
                result: [FOURMEME_MANAGER_V2, zeroAddr, parseEther("500"), parseEther("0.049"), parseEther("0.001"), parseEther("0.05"), 0n, parseEther("0.05")],
              }),
            );
          }
          return ok(
            encodeFunctionResult({
              abi: FOURMEME_HELPER_ABI,
              functionName: "trySell",
              result: [FOURMEME_MANAGER_V2, zeroAddr, parseEther("0.048"), parseEther("0.0005")],
            }),
          );
        }
        if (to === FOURMEME_MANAGER_V2.toLowerCase()) {
          return ok(
            encodeFunctionResult({
              abi: FOURMEME_TM2_ABI,
              functionName: "_tokenInfos",
              result: [memeToken, zeroAddr, 0n, 1000n, 1000n, parseEther("24"), 1n, 500n, parseEther("10"), 100n, 1n, 1n, 0n],
            }),
          );
        }
      }

      if (rpc.method === "eth_getBlockByNumber") {
        // Live BSC behavior: baseFeePerGas == 0x0!
        return ok({ baseFeePerGas: "0x0" });
      }
      if (rpc.method === "eth_gasPrice") return ok("0x1");
      if (rpc.method === "eth_maxPriorityFeePerGas") return ok("0x1");
      if (rpc.method === "eth_estimateGas") return ok("0x30d40");
      if (rpc.method === "eth_getTransactionCount") {
        const who = String(rpc.params[0]).toLowerCase();
        return ok(`0x${(who === solverAcct.address.toLowerCase() ? solverNonce : 0).toString(16)}`);
      }
      if (rpc.method === "eth_getBalance") {
        const who = String(rpc.params[0]).toLowerCase();
        return ok(`0x${(who === wAcct.address.toLowerCase() ? wBnbBal : solverBnbBal).toString(16)}`);
      }
      if (rpc.method === "eth_sendRawTransaction") {
        const raw = String(rpc.params[0]) as `0x${string}`;
        const parsed = parseTransaction(raw);
        const toLower = (parsed.to ?? "").toLowerCase();
        if (toLower === FOURMEME_MANAGER_V2.toLowerCase() && (parsed.value ?? 0n) > 0n) {
          // Buy tx! Direct to TM2 (NOT Multicall3!)
          sentBuyTos.push(toLower);
          solverNonce += 1;
          wTokBal += parseEther("500");
          return ok(keccak256(raw));
        }
        if (toLower === wAcct.address.toLowerCase()) {
          if (dustShouldFail) {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "execution reverted: dust blocked" } }), {
              status: 200,
            });
          }
          solverNonce += 1;
          wBnbBal += parsed.value ?? 0n;
          solverBnbBal -= parsed.value ?? 0n;
          return ok(keccak256(raw));
        }
        if (toLower === FOURMEME_MANAGER_V2.toLowerCase()) {
          // sellToken: test unrelated concurrent 10 BNB float delivery on full exit + exact/half/min curve outcomes
          const outWei =
            sellCurveOutcome === "min"
              ? parseEther("0.04656")
              : sellCurveOutcome === "half"
                ? parseEther("0.04656") + parseEther("0.0009")
                : parseEther("0.048");
          wBnbBal += outWei;
          if (simulateUnrelatedFloatInflow) solverBnbBal += parseEther("10");
          return ok(keccak256(raw));
        }
        if (toLower === solverAcct.address.toLowerCase()) {
          const val = parsed.value ?? 0n;
          wBnbBal -= val;
          solverBnbBal += val;
          return ok(keccak256(raw));
        }
        // approve tx
        return ok(keccak256(raw));
      }
      if (rpc.method === "eth_getTransactionReceipt") {
        return ok({ status: "0x1", blockNumber: "0x50" }); // same block tests topUpBlk === minBlk fallback too!
      }
      throw new Error(`Unexpected BNB RPC: ${rpc.method}`);
    }) as typeof fetch;

    let sellCurveOutcome: "full" | "half" | "min" = "full";
    let simulateUnrelatedFloatInflow = false;
    try {
      const bnbExec = new EvmExecutor({
        chain: "bnb",
        chainId: 56,
        privateKeyHex: solverPriv,
        rpcs: ["https://bsc-a.invalid", "https://bsc-b.invalid"],
        dustWei: 350_000_000_000_000n,
      });

      // 1) Active Four.meme buy -> direct TM2 (NOT Multicall3) + gas dust transfer
      const buyQ = await bnbExec.quoteBuy(memeToken, 25, 300, 0);
      expect((buyQ.rawContext as { routeKind: string }).routeKind).toBe("fourmeme");
      const buyRes = await bnbExec.executeBuy(buyQ, wAcct.address);
      expect(sentBuyTos).toEqual([FOURMEME_MANAGER_V2.toLowerCase()]);
      expect(sentBuyTos[0]).not.toBe(BSC_MULTICALL3.toLowerCase());
      expect(buyRes.deliveredAmount).toBe(parseEther("500").toString());
      expect(buyRes.gasDustWei).toBe("350000000000000");
      expect(buyRes.additionalTxHashes).toHaveLength(1);
      expect(buyRes.explorerUrl).toContain("https://bscscan.com/tx/");

      // 1b) Post-buy dust transfer failure MUST NOT fail a confirmed token buy!
      dustShouldFail = true;
      const buyResNoDust = await bnbExec.executeBuy(buyQ, wAcct.address);
      expect(buyResNoDust.deliveredAmount).toBe(parseEther("500").toString());
      expect(buyResNoDust.gasDustWei).toBe("0");
      expect(buyResNoDust.additionalTxHashes).toBeUndefined();
      dustShouldFail = false;

      // 2) Full-exit with 50 BNB external deposit + unrelated 10 BNB float inflow:
      //    reclaim MUST be capped at dustWei (0.00035 BNB) & proceeds MUST ignore unrelated 10 BNB inflow!
      wBnbBal = parseEther("50");
      wTokBal = parseEther("500");
      simulateUnrelatedFloatInflow = true;
      const prepFull = await bnbExec.prepareSell({
        quoteId: "fm_sell_full",
        tokenAddress: memeToken,
        amountIn: parseEther("500").toString(),
        walletAddressW: wAcct.address,
        slippageBps: 300,
      });
      if (prepFull.signingPayload.kind !== "evm-steps") throw new Error("expected evm-steps");
      expect(prepFull.signingPayload.chainId).toBe(56);
      // Verify 0.05 gwei floor even when RPC returns 1 wei (0x1) & baseFee == 0x0
      expect(BigInt(prepFull.signingPayload.steps[0]!.maxFeePerGas)).toBeGreaterThanOrEqual(50_000_000n);
      // 5 steps: approve -> sell -> sweep (minOut + capped dust) -> sweep-bonus (half 1) -> sweep-bonus (half 2)
      expect(prepFull.signingPayload.steps.map((s) => s.stepId)).toEqual([
        "approve",
        "sell",
        "sweep",
        "sweep-bonus",
        "sweep-bonus",
      ]);
      // Sweep MUST cap dust reclaim at dustWei (350e12), NOT 50 BNB!
      expect(BigInt(prepFull.signingPayload.steps[2]!.value)).toBe(
        BigInt(prepFull.minAmountOut) + 350_000_000_000_000n,
      );

      const signedFull = await Promise.all(prepFull.signingPayload.steps.map(signStep));
      const fullRes = await bnbExec.submitSell({
        quoteId: "fm_sell_full",
        chain: "bnb",
        walletAddressW: wAcct.address,
        userFarId: "a".repeat(64),
        signedPayload: { kind: "evm-steps", signedTxsHex: signedFull },
      });
      expect(fullRes.additionalTxHashes).toHaveLength(4);
      // Proceeds strictly equal curve out + capped 0.00035 BNB dust (NEVER 50 BNB or unrelated 10 BNB inflow!)
      expect(BigInt(fullRes.proceedsNative)).toBe(parseEther("0.048") + 350_000_000_000_000n);
      simulateUnrelatedFloatInflow = false;

      // 2b) Modest slippage leaves ~55% of bonus: executes sweep-bonus #1 (half) and cleanly skips #2!
      sellCurveOutcome = "half";
      wBnbBal = parseEther("0.00035");
      const prepHalf = await bnbExec.prepareSell({
        quoteId: "fm_sell_half",
        tokenAddress: memeToken,
        amountIn: parseEther("100").toString(), // partial exit
        walletAddressW: wAcct.address,
        slippageBps: 300,
      });
      if (prepHalf.signingPayload.kind !== "evm-steps") throw new Error("expected evm-steps");
      const signedHalf = await Promise.all(prepHalf.signingPayload.steps.map(signStep));
      const halfRes = await bnbExec.submitSell({
        quoteId: "fm_sell_half",
        chain: "bnb",
        walletAddressW: wAcct.address,
        userFarId: "a".repeat(64),
        signedPayload: { kind: "evm-steps", signedTxsHex: signedHalf },
      });
      // approve (already approved -> wait: allowance mock returns 0 -> approve + sell + sweep + 1 bonus = 4 txs -> additionalTxHashes 3!)
      expect(halfRes.additionalTxHashes).toHaveLength(3);
      expect(BigInt(halfRes.proceedsNative)).toBe(parseEther("0.04656") + parseEther("0.00072"));

      // 3) Slippage drops curve proceeds down to minOutWei + solver tops up W on-chain in SAME block as sweep -> skips both sweep-bonus & avoids double-deduction!
      sellCurveOutcome = "min";
      wBnbBal = 1_000n; // nearly empty so Solver tops up W (testing <= 0.0015 BNB cap AND topUpBlk === minBlk fallback!)
      const prepSlipped = await bnbExec.prepareSell({
        quoteId: "fm_sell_slip",
        tokenAddress: memeToken,
        amountIn: parseEther("250").toString(), // partial exit
        walletAddressW: wAcct.address,
        slippageBps: 300,
      });
      if (prepSlipped.signingPayload.kind !== "evm-steps") throw new Error("expected evm-steps");
      const signedSlipped = await Promise.all(prepSlipped.signingPayload.steps.map(signStep));
      const slippedRes = await bnbExec.submitSell({
        quoteId: "fm_sell_slip",
        chain: "bnb",
        walletAddressW: wAcct.address,
        userFarId: "a".repeat(64),
        signedPayload: { kind: "evm-steps", signedTxsHex: signedSlipped },
      });
      // Both sweep-bonus steps skipped -> only [approve, sell, sweep] broadcast (additionalTxHashes length = 2)!
      expect(slippedRes.additionalTxHashes).toHaveLength(2);
      expect(BigInt(slippedRes.proceedsNative)).toBeGreaterThan(0n);
      expect(BigInt(slippedRes.proceedsNative)).toBeLessThanOrEqual(parseEther("0.04656"));
    } finally {
      globalThis.fetch = origFetch;
      resetNativePriceCacheForTests();
    }
  });

  it("handles graduated BEP-20 PancakeSwap fallback when Relay 400s, separates BNB vs L2 MAX_GAS_TOPUP_WEI caps, and tests BNB oracle + Codex 56 + Four.meme catalog/insights", async () => {
    resetFourMemeInfoCache();
    resetNativePriceCacheForTests();
    resetTokenCatalogCaches();
    resetMarketDataCaches();
    resetInsightsCaches();
    resetCodexCaches();
    const origFetch = globalThis.fetch;
    const solverPriv = "0x3333333333333333333333333333333333333333333333333333333333333333";
    const wPriv = "0x4444444444444444444444444444444444444444444444444444444444444444";
    const solverAcct = privateKeyToAccount(solverPriv);
    const wAcct = privateKeyToAccount(wPriv);
    const cakeAddr = "0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82";
    const curveAddr = "0x7777777777777777777777777777777777774444";
    const seenCodexBodies: string[] = [];
    const zeroAddr = "0x0000000000000000000000000000000000000000";

    globalThis.fetch = (async (input, init) => {
      const u = String(input);
      if (u.startsWith("https://api.binance.com/api/v3/ticker/price?symbol=BNBUSDT") || u.startsWith("https://api.coingecko.com/api/v3/simple/price")) {
        return new Response("down", { status: 503 });
      }
      if (u === "https://1click.chaindefuser.com/v0/tokens") {
        return new Response(
          JSON.stringify([
            { assetId: "nep141:bnb.omdep.near", price: 500 },
            { assetId: "nep141:base.omft.near", price: 2500 },
          ]),
          { status: 200 },
        );
      }
      if (u === "https://api.relay.link/quote/v3") {
        return new Response(JSON.stringify({ message: "No routes found" }), { status: 400 });
      }
      if (u === "https://graph.codex.io/graphql") {
        const body = String(init?.body ?? "");
        seenCodexBodies.push(body);
        if (body.includes("getTokenEvents")) {
          return new Response(
            JSON.stringify({
              data: {
                getTokenEvents: {
                  items: [
                    {
                      transactionHash: `0x${"12".repeat(32)}`,
                      timestamp: Math.floor(Date.now() / 1000) - 5,
                      eventDisplayType: "Buy",
                      quoteToken: "token0",
                      token0Address: cakeAddr,
                      token0SwapValueUsd: "25.5",
                      maker: wAcct.address,
                      data: { amountNonLiquidityToken: "100", priceUsdTotal: "25.5" },
                    },
                  ],
                },
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            data: { getBars: { t: [1700000000], o: [1.5], h: [1.6], l: [1.4], c: [1.55], v: [5000] } },
          }),
          { status: 200 },
        );
      }
      if (u.includes("/networks/bsc/dexes/four-meme/pools")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                attributes: {
                  address: "0xfourmemepool1",
                  base_token_price_usd: "0.0025",
                  fdv_usd: "2500000",
                  market_cap_usd: "2500000",
                  reserve_in_usd: "45000",
                  price_change_percentage: { m5: "3.2", h24: "42.0" },
                  volume_usd: { h24: "180000" },
                },
                relationships: {
                  base_token: { data: { id: `bsc_${curveAddr.toLowerCase()}` } },
                  quote_token: { data: { id: "bsc_0x0000000000000000000000000000000000000000" } },
                  dex: { data: { id: "four-meme" } },
                },
              },
              {
                attributes: {
                  address: "0xfourmeme_usdt_pair",
                  base_token_price_usd: "0.005",
                  volume_usd: { h24: "50000" },
                },
                relationships: {
                  base_token: { data: { id: "bsc_0x9999999999999999999999999999999999999999" } },
                  quote_token: { data: { id: "bsc_0x55d398326f99059ff775485246999027b3197955" } },
                  dex: { data: { id: "four-meme" } },
                },
              },
            ],
            included: [
              {
                id: `bsc_${curveAddr.toLowerCase()}`,
                attributes: { address: curveAddr, symbol: "FOURTEST", name: "Four Test", decimals: 18 },
              },
              {
                id: "bsc_0x9999999999999999999999999999999999999999",
                attributes: { address: "0x9999999999999999999999999999999999999999", symbol: "USDTONLY", name: "USDT Only", decimals: 18 },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes("/networks/bsc/tokens/")) {
        return new Response(
          JSON.stringify({
            data: { attributes: { symbol: "FOURTEST", name: "Four Test", price_usd: "0.0025", fdv_usd: "2500000", market_cap_usd: "2500000" } },
            included: [],
          }),
          { status: 200 },
        );
      }
      if (u.includes("/networks/bsc/") || u.includes("api.dexscreener.com")) {
        return new Response(JSON.stringify({ data: [], pairs: [] }), { status: 200 });
      }
      if (u.includes("api.geckoterminal.com/") || u.includes("jup.ag") || u.includes("api.unrealized.trade")) {
        return new Response(JSON.stringify({ data: [], tokens: [] }), { status: 200 });
      }

      const rpc = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: unknown[] };
      const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
      if (rpc.method === "eth_call") {
        const call = rpc.params[0] as { to: string; data: string };
        const to = call.to.toLowerCase();
        if (to === BSC_MULTICALL3.toLowerCase()) {
          const itemData = encodeFunctionResult({
            abi: FOURMEME_HELPER_ABI,
            functionName: "getTokenInfo",
            result: [2n, FOURMEME_MANAGER_V2, zeroAddr, 100n, 100n, 0n, 1n, 800n, 1000n, parseEther("15"), parseEther("24"), false],
          });
          const agg = encodeFunctionResult({
            abi: [
              {
                type: "function",
                name: "aggregate3",
                stateMutability: "view",
                inputs: [],
                outputs: [
                  {
                    name: "returnData",
                    type: "tuple[]",
                    components: [
                      { name: "success", type: "bool" },
                      { name: "returnData", type: "bytes" },
                    ],
                  },
                ],
              },
            ] as const,
            functionName: "aggregate3",
            result: [{ success: true, returnData: itemData }],
          });
          return ok(agg);
        }
        if (to === FOURMEME_HELPER_3.toLowerCase()) {
          // CAKE has version === 0 (non-Four.meme); curveAddr is active Four.meme
          const isCurve = call.data.toLowerCase().includes(curveAddr.slice(2).toLowerCase());
          return ok(
            encodeFunctionResult({
              abi: FOURMEME_HELPER_ABI,
              functionName: "getTokenInfo",
              result: isCurve
                ? [2n, FOURMEME_MANAGER_V2, zeroAddr, 100n, 100n, 0n, 1n, 800n, 1000n, parseEther("15"), parseEther("24"), false]
                : [0n, zeroAddr, zeroAddr, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, false],
            }),
          );
        }
        if (to === FOURMEME_MANAGER_V2.toLowerCase()) {
          return ok(
            encodeFunctionResult({
              abi: FOURMEME_TM2_ABI,
              functionName: "_tokenInfos",
              result: [curveAddr, zeroAddr, 0n, 1000n, 1000n, parseEther("24"), 1n, 500n, parseEther("15"), 100n, 1n, 1n, 0n],
            }),
          );
        }
        if (to === PCS_V3_QUOTER_V2.toLowerCase()) {
          return ok(encodeFunctionResult({ abi: PCS_V3_QUOTER_ABI, functionName: "quoteExactInputSingle", result: [parseEther("10"), 0n, 1, 90_000n] }));
        }
        if (to === PCS_V2_ROUTER.toLowerCase()) {
          return ok(encodeFunctionResult({ abi: PCS_V2_ROUTER_ABI, functionName: "getAmountsOut", result: [parseEther("0.05"), parseEther("9")] }));
        }
        if (to === cakeAddr.toLowerCase()) {
          return ok(`0x${(call.data.toLowerCase().startsWith("0xdd62ed3e") ? 0n : parseEther("10")).toString(16).padStart(64, "0")}`);
        }
      }
      if (rpc.method === "eth_getBlockByNumber") return ok({ baseFeePerGas: "0x0" });
      if (rpc.method === "eth_gasPrice") return ok(`0x${(1_000_000_000n).toString(16)}`); // 1 gwei for top-up cap test
      if (rpc.method === "eth_maxPriorityFeePerGas") return ok(`0x${(1_000_000_000n).toString(16)}`);
      if (rpc.method === "eth_estimateGas") return ok("0x3d090"); // 250_000 gas -> ~0.001 BNB 2-step top-up (<=0.0015 BNB cap) vs ~0.00049 ETH 1-step Base (>0.00025 ETH cap!)
      if (rpc.method === "eth_getTransactionCount") return ok("0x0");
      if (rpc.method === "eth_getBalance") return ok("0x0");
      if (rpc.method === "eth_sendRawTransaction") {
        const raw = String(rpc.params[0]) as `0x${string}`;
        return ok(keccak256(raw));
      }
      if (rpc.method === "eth_getTransactionReceipt") return ok({ status: "0x1", blockNumber: "0x60" });
      throw new Error(`Unexpected RPC: ${rpc.method}`);
    }) as typeof fetch;

    try {
      // 1) 1Click fallback works when Binance BNBUSDT fails
      const bnbUsd = await getLiveNativeUsdPrice("BNB");
      expect(bnbUsd).toBe(500);

      // 2) Graduated BEP-20 automatically falls back from Relay 400 to PancakeSwap V3
      const bnbExec = new EvmExecutor({
        chain: "bnb",
        chainId: 56,
        privateKeyHex: solverPriv,
        rpcs: ["https://bsc-a.invalid", "https://bsc-b.invalid"],
        dustWei: 350_000_000_000_000n,
      });
      const cakeQuote = await bnbExec.quoteBuy(cakeAddr, 25, 300, 0);
      expect((cakeQuote.rawContext as { routeKind: string }).routeKind).toBe("pancakeswap");
      expect(cakeQuote.expectedOut).toBe(parseEther("10").toString());

      // 3) BNB allows >0.00025 BNB top-up (up to 0.0015 BNB), while Base/Robinhood reject >0.00025 ETH!
      const bnbPrep = await bnbExec.prepareSell({
        quoteId: "bnb_high_gas_ok",
        tokenAddress: cakeAddr,
        amountIn: parseEther("5").toString(),
        walletAddressW: wAcct.address,
        slippageBps: 300,
      });
      if (bnbPrep.signingPayload.kind !== "evm-steps") throw new Error("expected evm-steps");
      const signedBnbHighGas = await Promise.all(
        bnbPrep.signingPayload.steps.map((s) =>
          wAcct.signTransaction({
            type: "eip1559",
            chainId: 56,
            nonce: s.nonce,
            to: s.to as `0x${string}`,
            value: BigInt(s.value),
            data: s.data as `0x${string}`,
            gas: BigInt(s.gasLimit),
            maxFeePerGas: BigInt(s.maxFeePerGas),
            maxPriorityFeePerGas: BigInt(s.maxPriorityFeePerGas),
          }),
        ),
      );
      // Fails at post-sell delta check against mock Solver balance 0, NOT at top-up safety cap!
      await expect(
        bnbExec.submitSell({
          quoteId: "bnb_high_gas_ok",
          chain: "bnb",
          walletAddressW: wAcct.address,
          userFarId: "a".repeat(64),
          signedPayload: { kind: "evm-steps", signedTxsHex: signedBnbHighGas },
        }),
      ).rejects.toThrow(/below minOut/i);

      const baseExec = new EvmExecutor({
        chain: "base",
        chainId: 8453,
        privateKeyHex: solverPriv,
        rpcs: ["https://base-a.invalid", "https://base-b.invalid"],
        dustWei: 22_000_000_000_000n,
      });
      // Give Base relay a valid mock by calling prepareSell against a Base mock fetch
      const prevFetch = globalThis.fetch;
      globalThis.fetch = (async (input, init) => {
        if (String(input) === "https://api.relay.link/quote/v3") {
          return new Response(
            JSON.stringify({
              steps: [{ id: "swap", data: { to: PCS_V3_SMART_ROUTER, value: "0", data: "0xdeadbeef", gas: "500000" } }],
              details: { currencyOut: { amount: parseEther("0.1").toString(), minimumAmount: parseEther("0.09").toString() } },
            }),
            { status: 200 },
          );
        }
        return prevFetch(input, init);
      }) as typeof fetch;
      const basePrep = await baseExec.prepareSell({
        quoteId: "base_cap_check",
        tokenAddress: cakeAddr,
        amountIn: parseEther("5").toString(),
        walletAddressW: wAcct.address,
        slippageBps: 300,
      });
      if (basePrep.signingPayload.kind !== "evm-steps") throw new Error("expected evm-steps");
      const signedBaseCap = await Promise.all(
        basePrep.signingPayload.steps.map((s) =>
          wAcct.signTransaction({
            type: "eip1559",
            chainId: 8453,
            nonce: s.nonce,
            to: s.to as `0x${string}`,
            value: BigInt(s.value),
            data: s.data as `0x${string}`,
            gas: BigInt(s.gasLimit),
            maxFeePerGas: BigInt(s.maxFeePerGas),
            maxPriorityFeePerGas: BigInt(s.maxPriorityFeePerGas),
          }),
        ),
      );
      await expect(
        baseExec.submitSell({
          quoteId: "base_cap_check",
          chain: "base",
          walletAddressW: wAcct.address,
          userFarId: "a".repeat(64),
          signedPayload: { kind: "evm-steps", signedTxsHex: signedBaseCap },
        }),
      ).rejects.toThrow(/exceeds safety cap \(250000000000000 wei\)/i);
      globalThis.fetch = prevFetch;

      // 4) Codex networkId 56 for bnb candles + trades
      const codexBars = await fetchCodexCandles("bnb", cakeAddr, "5m", { codexApiKey: "test-key" });
      const codexTrades = await fetchCodexTokenTrades("bnb", cakeAddr, 2.5, { codexApiKey: "test-key" });
      expect(codexBars).toHaveLength(1);
      expect(codexTrades).toHaveLength(1);
      expect(codexTrades?.[0]?.txUrl).toContain("https://bscscan.com/tx/");
      expect(seenCodexBodies.every((b) => b.includes(":56") || b.includes("\"networkId\":56"))).toBe(true);

      // 5) Curated CAKE + Four.meme catalog & active bonding-curve insights
      const catalog = await getLiveTokenCatalog(undefined, globalThis.fetch);
      const bnbCuratedCake = catalog.find((t) => t.chain === "bnb" && t.symbol === "CAKE");
      const fourTrending = catalog.find((t) => t.chain === "bnb" && t.address.toLowerCase() === curveAddr.toLowerCase());
      expect(bnbCuratedCake?.decimals).toBe(18);
      expect(fourTrending?.venue).toBe("Four.meme");
      expect(fourTrending?.bondingProgressPct).toBe(62.5);
      expect(catalog.find((t) => t.symbol === "USDTONLY")).toBeUndefined();

      const insights = await fetchTokenInsights(fourTrending!, { fetchFn: globalThis.fetch });
      expect(insights.chain).toBe("bnb");
      expect(insights.socials.explorerUrl).toBe(`https://bscscan.com/token/${curveAddr.toLowerCase()}`);
      expect(insights.security.checks.some((s) => s.label === "Four.meme Bonding Curve" && s.detail.includes("62.5% bonded"))).toBe(true);

      // 6) Verify Solver address + FloatLedger + validation helpers handle "bnb"
      expect(solverAcct.address.startsWith("0x")).toBe(true);
      expect(validateChainTokenAddress("bnb", WBNB_ADDRESS)).toBe(WBNB_ADDRESS);
    } finally {
      globalThis.fetch = origFetch;
      resetFourMemeInfoCache();
      resetNativePriceCacheForTests();
      resetTokenCatalogCaches();
      resetMarketDataCaches();
      resetInsightsCaches();
      resetCodexCaches();
    }
  });

  it("Wave 2 end-to-end: dual-mode beta/demo auth, owner-scoped rail deposits, locked 150/50 + KOL/discount fees, untaxed rent/dust refund, /healthz limits, and founder /v1/admin/telemetry", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "bf-wave2-e2e-"));
    const solverFarId = "9".repeat(64);
    const betaRoot = new Uint8Array(32).fill(0x5a);
    const betaAccount = deriveFarAccount(betaRoot);
    const otherAccount = deriveFarAccount(new Uint8Array(32).fill(0x7c));
    const cakeAddr = "0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82";
    const walletW = "0x4444444444444444444444444444444444444444";

    const { config } = loadConfigFromEnv({
      BLINDFILL_INVITE_CODES: "demo-wave2-code",
      BETA_INVITE_CODES: "beta-kol-code:founding:kol=alice,beta-std-code",
      BETA_MAX_SWAP_USD: "500",
    });
    const ledger = new FloatLedger();
    ledger.setChainFloat("bnb", parseEther("2"), parseEther("0.025"));
    const feeLedger = new FeeLedger({ hmacSecret: "test-fee-hmac-secret", journalDir: tmpDir });
    const demoGuard = new DemoGuard({
      masterSecret: "test-demo-secret",
      inviteCodes: ["demo-wave2-code"],
      maxBudgetUsd: 10,
      maxSwapUsd: 2,
      maxSwapsPerHour: 30,
    });
    const betaAuth = new BetaAuthGuard({
      masterSecret: "test-beta-secret",
      inviteSpecs: ["beta-kol-code:founding:kol=alice", "beta-std-code"],
      maxSwapUsd: 500,
      maxSwapsPerHour: 120,
      journalDir: tmpDir,
    });

    const notifyCalls: Array<{ chain: string; side: string; usd: number }> = [];
    const creditedUnits: bigint[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u.startsWith("https://1click.chaindefuser.com/v0/quote")) {
        return new Response(
          JSON.stringify({
            quote: { depositAddress: "beta-withdraw-dep-addr-1", amountIn: "10000000", amountOut: "9950000" },
          }),
          { status: 200 },
        );
      }
      if (u.startsWith("https://1click.chaindefuser.com/v0/generate-intent")) {
        return new Response(JSON.stringify({ intent: { standard: "raw_ed25519", payload: "{}" } }), { status: 200 });
      }
      if (u.includes("api.dexscreener.com") || u.includes("api.geckoterminal.com") || u.includes("four.meme")) {
        return new Response(JSON.stringify({ pairs: [], data: [] }), { status: 200 });
      }
      return origFetch(input as string, init);
    }) as typeof fetch;

    const executorsBnbRef = {
      chain: "bnb" as const,
      getSolverAddress: () => "0x2222222222222222222222222222222222222222",
      getFloatBalance: async () => parseEther("2"),
      quoteBuy: async (_tok: string, usdAmount: number) => ({
        chain: "bnb" as const,
        tokenOut: cakeAddr,
        amountInUsd: usdAmount,
        amountInNative: parseEther("0.2").toString(),
        expectedOut: "10000000000000000000",
        minAmountOut: "9700000000000000000",
        expectedOutUsd: usdAmount,
        slippageBps: 300,
        solverChainAddress: "0x2222222222222222222222222222222222222222",
        refundableOverhead: {
          nativeAmount: "350000000000000",
          nativeSymbol: "BNB",
          usdEstimate: 0.15,
          description: "BNB sell gas dust (refunded on 100% exit)",
        },
        rawContext: {},
      }),
      executeBuy: async () => ({
        txHash: "0x" + "ab".repeat(32),
        deliveredAmount: "10000000000000000000",
        gasDustWei: "350000000000000",
        explorerUrl: "https://bscscan.com/tx/0x" + "ab".repeat(32),
        chainMs: 50,
        rpcChecks: [{ rpc: "mock", ok: true }],
      }),
      prepareSell: async (req: { quoteId: string }) => ({
        quoteId: req.quoteId,
        chain: "bnb" as const,
        expectedOut: "100000000000000000",
        minAmountOut: "95000000000000000",
        expectedOutUsd: 100,
        solverChainAddress: "0x2222222222222222222222222222222222222222",
        expiresAtMs: Date.now() + 20_000,
        signingPayload: { kind: "evm-steps" as const, chainId: 56, steps: [] },
      }),
      // Gross $100.15 includes $0.15 reclaimed unused gas dust (150_000 / 100_150_000 of proceedsNative) ->
      // taxable sell proceeds = $100.00, 40 bps KOL sell fee = $0.40 -> user credited $99.75 (full $0.15 dust untaxed!)
      submitSell: async () => ({
        txHash: "0x" + "cd".repeat(32),
        walletAddressW: walletW,
        tokenAddress: cakeAddr,
        soldAmount: "10000000000000000000",
        proceedsNative: "100150000",
        proceedsUsd: 100.15,
        rentReclaimedNative: "150000",
        explorerUrl: "https://bscscan.com/tx/0x" + "cd".repeat(32),
        chainMs: 40,
        rpcChecks: [{ rpc: "mock", ok: true }],
      }),
    };

    const { server } = createSolverServer({
      config,
      oneClickApiKey: "test-oc-key",
      founderAdminToken: "founder-secret-token",
      demoModeOnly: true,
      settlement: {
        mode: "oneclick-far-http",
        getSolverFarId: () => solverFarId,
        preparePaymentForQuote: async ({ userFarId, assetId, amount }) => ({
          quoteId: `ocq_${amount}`,
          depositAddress: `dep_${amount}_${userFarId.slice(0, 6)}`,
          unsignedPayload: JSON.stringify({
            verifying_contract: "intents.far",
            signer_id: userFarId,
            deadline: new Date(Date.now() + 600_000).toISOString(),
            intents: [{ intent: "transfer", receiver_id: `dep_${amount}_${userFarId.slice(0, 6)}`, tokens: { [assetId]: amount } }],
          }),
          amountIn: amount,
          quoteMs: 5,
          generateMs: 5,
        }),
        submitUserPayment: async () => ({ intentId: "intent_w2_buy", ackMs: 12 }),
        waitForFinality: async () => ({ status: "SUCCESS", intentId: "intent_w2_buy", settlementMs: 25, amountIn: "101350000", amountOut: "101350000" }),
        creditUserPrivateBalance: async (_to, _asset, amount) => {
          creditedUnits.push(amount);
          return { status: "SUCCESS", intentId: "intent_w2_credit", settlementMs: 15, amountIn: amount.toString(), amountOut: amount.toString() };
        },
      },
      ledger,
      feeLedger,
      demoGuard,
      betaAuth,
      executors: {
        bnb: executorsBnbRef,
      },
      autoRebalancer: {
        triggerCheck: async () => {},
        notifyFill: (chain, side, usd) => {
          notifyCalls.push({ chain, side, usd });
        },
        computeInstantLimits: async () => ({
          maxInstantBuyUsd: { near: 50, solana: 120, base: 80, robinhood: 40, bnb: 350 },
          maxInstantSellUsd: 350,
        }),
        getCachedInstantLimits: () => ({
          maxInstantBuyUsd: { near: 50, solana: 120, base: 80, robinhood: 40, bnb: 350 },
          maxInstantSellUsd: 350,
        }),
        getStatus: () => ({
          enabled: true,
          inFlightChain: null,
          dailyDay: "2026-12-18",
          dailyUsedUsd: 0,
          dailyCapUsd: 150,
          lastEvents: [],
        }),
      },
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
      // 1) /healthz exposes sanitized instant limits
      const hz = (await (await origFetch(`${baseUrl}/healthz`)).json()) as {
        ok: boolean;
        limits?: { maxInstantBuyUsd: Record<string, number>; maxInstantSellUsd: number };
      };
      expect(hz.ok).toBe(true);
      expect(hz.limits?.maxInstantBuyUsd.bnb).toBe(350);
      expect(hz.limits?.maxInstantSellUsd).toBe(350);

      // 2) Founder /v1/admin/telemetry rejects missing/wrong token (403)
      const unauthTel = await origFetch(`${baseUrl}/v1/admin/telemetry`);
      expect(unauthTel.status).toBe(403);

      // 3) Invalid x-beta-token fails closed (401)
      const badBeta = await origFetch(`${baseUrl}/v1/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-beta-token": "bogus-token" },
        body: JSON.stringify({}),
      });
      expect(badBeta.status).toBe(401);

      // 4) Beta Ed25519 challenge-response login (zero disposableRootHex)
      const chRes = await origFetch(`${baseUrl}/v1/beta/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          inviteCode: "beta-kol-code",
          farAccountId: betaAccount.account.accountId,
          publicKey: betaAccount.account.publicKey,
        }),
      });
      expect(chRes.status).toBe(200);
      const ch = (await chRes.json()) as { challengeId: string; challenge: string };
      const sigBytes = ed25519.sign(new TextEncoder().encode(ch.challenge), betaAccount.privateKey);
      const verRes = await origFetch(`${baseUrl}/v1/beta/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          challengeId: ch.challengeId,
          signature: `ed25519:${b58Encode(sigBytes)}`,
        }),
      });
      expect(verRes.status).toBe(200);
      const betaSess = (await verRes.json()) as {
        sessionToken: string;
        tier: string;
        isFoundingBeta: boolean;
        kolId?: string;
        disposableRootHex?: unknown;
      };
      expect(betaSess.tier).toBe("beta_invite");
      expect(betaSess.isFoundingBeta).toBe(true);
      expect(betaSess.kolId).toBe("alice");
      expect(betaSess.disposableRootHex).toBeUndefined();

      // 5) Demo login + Rail scoping isolation (beta self-funded withdraw allowed; demo withdraw & cross-session deposit hijacking blocked!)
      const demoLogin = (await (
        await origFetch(`${baseUrl}/v1/demo/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ inviteCode: "demo-wave2-code" }),
        })
      ).json()) as { sessionToken: string };

      const betaWithdrawQuote = await origFetch(`${baseUrl}/v1/rail/v0/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-beta-token": betaSess.sessionToken },
        body: JSON.stringify({
          depositType: "CONFIDENTIAL_INTENTS",
          recipientType: "DESTINATION_CHAIN",
          recipient: "0x1111111111111111111111111111111111111111",
          refundTo: betaAccount.account.accountId,
          refundType: "CONFIDENTIAL_INTENTS",
        }),
      });
      expect(betaWithdrawQuote.status).toBe(200);

      // Cross-account beta deposit rejected (403)
      const crossBetaDep = await origFetch(`${baseUrl}/v1/rail/v0/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-beta-token": betaSess.sessionToken },
        body: JSON.stringify({
          depositType: "ORIGIN_CHAIN",
          recipientType: "CONFIDENTIAL_INTENTS",
          recipient: otherAccount.account.accountId,
        }),
      });
      expect(crossBetaDep.status).toBe(403);

      // Demo user CANNOT generate-intent against beta user's withdrawal depositAddress (403)
      const demoHijack = await origFetch(`${baseUrl}/v1/rail/v0/generate-intent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-demo-token": demoLogin.sessionToken },
        body: JSON.stringify({ depositAddress: "beta-withdraw-dep-addr-1" }),
      });
      expect(demoHijack.status).toBe(403);

      // Demo user STILL blocked from external withdraw
      const demoWithdraw = await origFetch(`${baseUrl}/v1/rail/v0/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-demo-token": demoLogin.sessionToken },
        body: JSON.stringify({
          depositType: "CONFIDENTIAL_INTENTS",
          recipientType: "DESTINATION_CHAIN",
          recipient: "0x1111111111111111111111111111111111111111",
        }),
      });
      expect(demoWithdraw.status).toBe(400);

      // 6) Beta KOL Buy ($100 -> 120 bps = $1.20 fee: $0.25 protocol, $0.36 KOL, $0.59 terminal; + $0.15 gas dust = $101.35 payAmount)
      const qRes = await origFetch(`${baseUrl}/v1/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-beta-token": betaSess.sessionToken },
        body: JSON.stringify({
          chain: "bnb",
          side: "buy",
          tokenIn: config.farUsdcAssetId,
          tokenOut: cakeAddr,
          amountIn: "100000000",
          slippageBps: 300,
        }),
      });
      expect(qRes.status).toBe(200);
      const q = (await qRes.json()) as {
        quoteId: string;
        payAmount: string;
        unsignedPaymentPayload: string;
        depositAddress: string;
        feeBreakdown: { totalFeeBps: number; protocolFeeBps: number; kolShareBps: number; terminalFeeBps: number; totalFeeUsd: number };
      };
      expect(q.feeBreakdown.totalFeeBps).toBe(120);
      expect(q.feeBreakdown.protocolFeeBps).toBe(25);
      expect(q.feeBreakdown.kolShareBps).toBe(36);
      expect(q.feeBreakdown.terminalFeeBps).toBe(59);
      expect(q.feeBreakdown.totalFeeUsd).toBe(1.2);
      expect(q.payAmount).toBe("101350000"); // $100 + $0.15 dust + $1.20 fee

      const paySig = ed25519.sign(encodePayloadBytes(q.unsignedPaymentPayload), betaAccount.privateKey);
      const signedPay = {
        standard: "raw_ed25519" as const,
        payload: q.unsignedPaymentPayload,
        public_key: betaAccount.account.publicKey,
        signature: `ed25519:${b58Encode(paySig)}`,
      };
      const fillRes = await origFetch(`${baseUrl}/v1/fill`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-beta-token": betaSess.sessionToken },
        body: JSON.stringify({
          quoteId: q.quoteId,
          recipientW: walletW,
          depositAddress: q.depositAddress,
          signedPaymentIntent: signedPay,
        }),
      });
      expect(fillRes.status).toBe(200);

      // 7) Beta KOL Full Sell ($100 swap proceeds + $0.15 untaxed gas dust -> 40 bps sell fee = $0.40 on $100 ONLY -> credited $99.75!)
      const spRes = await origFetch(`${baseUrl}/v1/sell-prepare`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-beta-token": betaSess.sessionToken },
        body: JSON.stringify({
          chain: "bnb",
          tokenAddress: cakeAddr,
          amountIn: "10000000000000000000",
          walletAddressW: walletW,
          slippageBps: 300,
          userFarId: betaAccount.account.accountId,
        }),
      });
      expect(spRes.status).toBe(200);
      const sp = (await spRes.json()) as {
        quoteId: string;
        expectedOutUsd: number;
        feeBreakdown: { totalFeeBps: number; protocolFeeBps: number; kolShareBps: number; terminalFeeBps: number };
      };
      expect(sp.feeBreakdown.totalFeeBps).toBe(40);
      expect(sp.feeBreakdown.protocolFeeBps).toBe(25);
      expect(sp.feeBreakdown.kolShareBps).toBe(12);
      expect(sp.feeBreakdown.terminalFeeBps).toBe(3);
      expect(sp.expectedOutUsd).toBe(99.6);

      const ssRes = await origFetch(`${baseUrl}/v1/sell-submit`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-beta-token": betaSess.sessionToken },
        body: JSON.stringify({
          quoteId: sp.quoteId,
          chain: "bnb",
          walletAddressW: walletW,
          userFarId: betaAccount.account.accountId,
          signedPayload: { kind: "evm-steps", signedTxsHex: [] },
        }),
      });
      expect(ssRes.status).toBe(200);
      const ss = (await ssRes.json()) as { creditedUsd: number; traceSteps: Array<{ label: string }> };
      expect(creditedUnits[0]).toBe(99_750_000n); // $100.15 - $0.40 fee = $99.75 (0% fee on $0.15 refunded dust!)
      expect(ss.creditedUsd).toBe(99.75);
      expect(ss.traceSteps[0]?.label).toContain("+ gas dust refunded");

      // 8) Rebalancer notified on both buy and sell
      expect(notifyCalls).toEqual([
        { chain: "bnb", side: "buy", usd: 100 },
        { chain: "bnb", side: "sell", usd: 100.15 },
      ]);

      // 9) Founder GET /v1/admin/telemetry returns exact revenue splits, KOL accrual, and beta funnel
      const telRes = await origFetch(`${baseUrl}/v1/admin/telemetry`, {
        headers: { "x-admin-token": "founder-secret-token" },
      });
      expect(telRes.status).toBe(200);
      const tel = (await telRes.json()) as {
        fees: {
          cumulative: { fillCount: number; volumeUsd: number; totalFeeUsd: number; protocolFeeUsd: number; terminalFeeUsd: number; kolShareUsd: number };
          byKol: Record<string, { accruedShareUsd: number; fillCount: number }>;
        };
        beta: { boundCount: number; tradedCount: number };
      };
      expect(tel.fees.cumulative.fillCount).toBe(2);
      expect(tel.fees.cumulative.volumeUsd).toBe(200);
      expect(tel.fees.cumulative.totalFeeUsd).toBe(1.6); // $1.20 buy + $0.40 sell
      expect(tel.fees.cumulative.protocolFeeUsd).toBe(0.5); // $0.25 + $0.25
      expect(tel.fees.cumulative.kolShareUsd).toBe(0.48); // $0.36 + $0.12
      expect(tel.fees.cumulative.terminalFeeUsd).toBe(0.62); // $0.59 + $0.03
      expect(tel.fees.byKol.alice?.accruedShareUsd).toBe(0.48);
      expect(tel.beta.boundCount).toBe(1);
      expect(tel.beta.tradedCount).toBe(1);

      // 10) Oversized sell > cached maxInstantSellUsd ($350) rejected in /v1/sell-prepare before any on-chain tx
      ledger.recordDelivery("bnb", walletW, cakeAddr, 50_000_000_000_000_000_000n);
      const hugePrepOrig = executorsBnbRef.prepareSell;
      executorsBnbRef.prepareSell = async (req) => ({
        ...(await hugePrepOrig(req)),
        expectedOutUsd: 400,
      });
      const overSolvent = await origFetch(`${baseUrl}/v1/sell-prepare`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-beta-token": betaSess.sessionToken },
        body: JSON.stringify({
          chain: "bnb",
          tokenAddress: cakeAddr,
          amountIn: "50000000000000000000",
          walletAddressW: walletW,
          slippageBps: 300,
          userFarId: betaAccount.account.accountId,
        }),
      });
      expect(overSolvent.status).toBe(400);
      expect(await overSolvent.text()).toContain("instant USDC liquidity");
    } finally {
      globalThis.fetch = origFetch;
      server.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("mints sealed dynamic demo invites via /v1/admin/demo-invites, persists across restarts, and surfaces live USDC hub/faucet balances", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "blindfill-demo-dyn-"));
    try {
      const masterSecret = "demo-dyn-test-secret-32-bytes-ok";
      const dg1 = new DemoGuard({
        masterSecret,
        inviteCodes: ["UNRL-SEED-0001"],
        maxBudgetUsd: 10,
        maxSwapUsd: 5,
        stateDir: tmpDir,
      });

      const minted = dg1.addInvite("UNRLZD-BNB01-A9K4M2");
      expect(minted.alreadyExists).toBe(false);
      expect(minted.code).toBe("UNRLZD-BNB01-A9K4M2");
      const dup = dg1.addInvite("UNRLZD-BNB01-A9K4M2");
      expect(dup.alreadyExists).toBe(true);
      expect(dup.inviteId).toBe(minted.inviteId);

      // Plaintext code must never appear on disk (AES-256-GCM sealed)
      const rawDisk = readFileSync(join(tmpDir, "demo-invites-dynamic.json"), "utf8");
      expect(rawDisk).not.toContain("UNRLZD-BNB01-A9K4M2");

      // Reloading from disk restores dynamic code cleanly
      const dg2 = new DemoGuard({
        masterSecret,
        inviteCodes: ["UNRL-SEED-0001"],
        maxBudgetUsd: 10,
        maxSwapUsd: 5,
        stateDir: tmpDir,
      });
      const sess = dg2.authenticateInvite("UNRLZD-BNB01-A9K4M2");
      expect(sess.inviteId).toBe(minted.inviteId);
      expect(dg2.getInviteTelemetry().some((r) => r.code === "UNRLZD-BNB01-A9K4M2")).toBe(true);

      // HTTP endpoint + telemetry live accounts check
      const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: "UNRL-SEED-0001" });
      const { server } = createSolverServer({
        config,
        oneClickApiKey: "fake",
        founderAdminToken: "admin-tok-xyz",
        demoModeOnly: true,
        demoInitialFundUsd: 10,
        settlement: {
          mode: "oneclick-far-http",
          getSolverFarId: () => "a".repeat(64),
          getSolverPrivateUsdcBalance: async () => 34_500_000n,
          submitUserPayment: async () => ({ intentId: "i1", ackMs: 5 }),
          waitForFinality: async () => ({ intentId: "i1", status: "SUCCESS", settlementMs: 5, amountIn: "1", amountOut: "1" }),
          creditUserPrivateBalance: async () => ({ intentId: "c1", status: "SUCCESS", settlementMs: 5, amountIn: "1", amountOut: "1" }),
        },
        demoFaucetTransport: {
          getSolverFarId: () => "b".repeat(64),
          getSolverPrivateUsdcBalance: async () => 72_250_000n,
        } as unknown as OneClickFarTransport,
        ledger: new FloatLedger(),
        demoGuard: dg2,
        executors: {},
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const port = (server.address() as { port: number }).port;
      const baseUrl = `http://127.0.0.1:${port}`;
      try {
        const unauth = await fetch(`${baseUrl}/v1/admin/demo-invites`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: "UNRLZD-BNB02-B8M3N4" }),
        });
        expect(unauth.status).toBe(403);

        // Atomic validation: invalid second code rejects whole batch without minting first
        const badBatch = await fetch(`${baseUrl}/v1/admin/demo-invites`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-admin-token": "admin-tok-xyz" },
          body: JSON.stringify({ codes: ["UNRLZD-BNB02-B8M3N4", "bad space!"] }),
        });
        expect(badBatch.status).toBe(400);
        expect(dg2.getInviteTelemetry().some((r) => r.code === "UNRLZD-BNB02-B8M3N4")).toBe(false);

        const okMint = await fetch(`${baseUrl}/v1/admin/demo-invites`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-admin-token": "admin-tok-xyz" },
          body: JSON.stringify({ codes: ["UNRLZD-BNB02-B8M3N4", "UNRLZD-BNB03-C7P2Q5"] }),
        });
        expect(okMint.status).toBe(200);
        const okJson = (await okMint.json()) as { minted: Array<{ code: string; alreadyExists: boolean }> };
        expect(okJson.minted).toHaveLength(2);
        expect(okJson.minted[0]?.code).toBe("UNRLZD-BNB02-B8M3N4");

        const telRes = await fetch(`${baseUrl}/v1/admin/telemetry`, {
          headers: { "x-admin-token": "admin-tok-xyz" },
        });
        expect(telRes.status).toBe(200);
        const tel = (await telRes.json()) as {
          accounts: {
            solverFarId: string;
            solverUsdcUsd: number;
            demoFaucetFarId: string;
            demoFaucetUsdcUsd: number;
            faucetSameAsSolver: boolean;
          };
        };
        expect(tel.accounts.solverUsdcUsd).toBe(34.5);
        expect(tel.accounts.demoFaucetUsdcUsd).toBe(72.25);
        expect(tel.accounts.faucetSameAsSolver).toBe(false);
      } finally {
        server.close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("OneClickFarTransport.createAdminDepositQuote + /v1/admin/topup-quote & /v1/admin/topup-status enforce echoed recipient and 18-decimal BSC precision", async () => {
    const seedHex = "22".repeat(32);
    const seenQuoteBodies: Array<Record<string, unknown>> = [];
    let forceBadRecipient = false;
    let forceLowMinOut = false;
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/v0/quote")) {
        const reqBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        seenQuoteBodies.push(reqBody);
        return new Response(
          JSON.stringify({
            quoteRequest: {
              ...reqBody,
              recipient: forceBadRecipient ? "f".repeat(64) : reqBody.recipient,
            },
            quote: {
              depositAddress:
                String(reqBody.originAsset).includes("bnb-") ||
                String(reqBody.originAsset).includes("base-") ||
                String(reqBody.originAsset).includes("arb-") ||
                String(reqBody.originAsset).includes("eth-")
                  ? "0x1111111111111111111111111111111111111111"
                  : "deposit1click.near",
              amountIn: String(reqBody.amount),
              amountInFormatted: "50",
              amountInUsd: "50.00",
              amountOut: "49950000",
              amountOutFormatted: "49.95",
              minAmountOut: forceLowMinOut ? "1000000" : "49500000",
              amountOutUsd: "49.95",
              timeEstimate: 25,
              deadline: "2027-01-01T00:00:00.000Z",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/v0/status?depositAddress=")) {
        return new Response(
          JSON.stringify({
            status: "SUCCESS",
            updatedAt: "2026-12-20T19:00:00.000Z",
            swapDetails: {
              amountInFormatted: "50",
              amountOutFormatted: "49.95",
              originChainTxHashes: [{ hash: "0xorigin123" }],
              destinationChainTxHashes: [],
              intentHashes: ["intent-abc"],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const faucetTransport = new OneClickFarTransport({
      apiKey: "test-1click-key",
      solverSeedHex: seedHex,
      fetchFn: fakeFetch,
    });

    // Reject spoofed recipient in echoed quoteRequest
    forceBadRecipient = true;
    await expect(
      faucetTransport.createAdminDepositQuote({
        originAsset: "nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1",
        destinationAsset: "nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1",
        amountRaw: "50000000",
        amountUsd: 50,
        refundTo: "refund.near",
        originAddrKind: "near",
      }),
    ).rejects.toThrow(/recipient/i);
    forceBadRecipient = false;

    // Reject degraded minAmountOut (< 95% of USD input)
    forceLowMinOut = true;
    await expect(
      faucetTransport.createAdminDepositQuote({
        originAsset: "nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1",
        destinationAsset: "nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1",
        amountRaw: "50000000",
        amountUsd: 50,
        refundTo: "refund.near",
        originAddrKind: "near",
      }),
    ).rejects.toThrow(/too low/i);
    forceLowMinOut = false;

    const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: "UNRL-SEED-0001" });
    const dg = new DemoGuard({
      masterSecret: "topup-test-secret",
      inviteCodes: ["UNRL-SEED-0001"],
      maxBudgetUsd: 10,
      maxSwapUsd: 5,
    });
    const { server } = createSolverServer({
      config,
      oneClickApiKey: "test-1click-key",
      founderAdminToken: "admin-topup-secret",
      demoModeOnly: true,
      settlement: faucetTransport,
      demoFaucetTransport: faucetTransport,
      ledger: new FloatLedger(),
      demoGuard: dg,
      executors: {
        bnb: { getSolverAddress: () => "0x02151d84EF543e4EcEF117a1a17A7Eaa9b424f52" } as never,
        near: { getSolverAddress: () => "87ea8fb0343f98d7ef9bd08bcd4e241c8b15821b46a91788b24c5f3ea12a6b6c" } as never,
      },
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      // Unauthenticated -> 403
      const r403 = await fetch(`${baseUrl}/v1/admin/topup-quote`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ target: "faucet", assetKey: "bsc-usdc", amountUsd: 50 }),
      });
      expect(r403.status).toBe(403);

      // Prototype key, coerced string amount, zero EVM refund, and Arbitrum without explicit refund -> all 400
      for (const badBody of [
        { target: "faucet", assetKey: "constructor", amountUsd: 50 },
        { target: "faucet", assetKey: "bsc-usdc", amountUsd: "50" },
        { target: "faucet", assetKey: "bsc-usdc", amountUsd: 50, refundTo: "0x0000000000000000000000000000000000000000" },
        { target: "faucet", assetKey: "arb-usdc", amountUsd: 50 },
        { target: "faucet", assetKey: "near-usdc", amountUsd: 50, refundTo: "A".repeat(64) },
      ]) {
        const rBad = await fetch(`${baseUrl}/v1/admin/topup-quote`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-admin-token": "admin-topup-secret" },
          body: JSON.stringify(badBody),
        });
        expect(rBad.status).toBe(400);
      }

      // Valid BSC USDC $50 -> exact 18-decimal BigInt 50 * 10^18, default refund to BNB float
      const rOk = await fetch(`${baseUrl}/v1/admin/topup-quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "admin-topup-secret" },
        body: JSON.stringify({ target: "faucet", assetKey: "bsc-usdc", amountUsd: 50 }),
      });
      expect(rOk.status).toBe(200);
      const qJson = (await rOk.json()) as {
        depositAddress: string;
        amountIn: string;
        refundTo: string;
        targetFarId: string;
      };
      expect(qJson.depositAddress).toBe("0x1111111111111111111111111111111111111111");
      expect(qJson.amountIn).toBe("50000000000000000000");
      expect(qJson.refundTo).toBe("0x02151d84EF543e4EcEF117a1a17A7Eaa9b424f52");
      expect(qJson.targetFarId).toBe(faucetTransport.getSolverFarId());
      expect(seenQuoteBodies.at(-1)?.recipientType).toBe("CONFIDENTIAL_INTENTS");

      // Status polling works
      const rStatus = await fetch(
        `${baseUrl}/v1/admin/topup-status?depositAddress=${encodeURIComponent(qJson.depositAddress)}`,
        { headers: { "x-admin-token": "admin-topup-secret" } },
      );
      expect(rStatus.status).toBe(200);
      const stJson = (await rStatus.json()) as { status: string; amountOutFormatted?: string };
      expect(stJson.status).toBe("SUCCESS");
      expect(stJson.amountOutFormatted).toBe("49.95");
    } finally {
      server.close();
    }
  });
});
