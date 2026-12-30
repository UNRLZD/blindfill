import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Keypair } from "@solana/web3.js";
import { describe, expect, it, vi } from "vitest";
import { keccak256, parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  deriveFarAccount,
  deriveFreshWallet,
  type FillEvent,
  type SolverFillResponse,
} from "@unrlzd/blindfill";
import { ExternalPassVerifier } from "./auth/pass-verifier.js";
import { BetaAuthGuard } from "./beta-auth.js";
import { DEFAULT_FAR_USDC, loadConfigFromEnv } from "./config.js";
import { DemoGuard } from "./demo-guard.js";
import { EvmExecutor } from "./executors/evm.js";
import { BroadcastError } from "./executors/interface.js";
import { resetNativePriceCacheForTests, warmNativeUsdPrices } from "./executors/price-cache.js";
import { AsyncKeyedMutex } from "./fs-atomic.js";
import { FloatLedger } from "./ledger/float-ledger.js";
import { createSolverServer } from "./server.js";
import { OneClickFarTransport, type JournalObligation } from "./settlement/oneclick-far.js";

function rootOf(byteVal: number): Uint8Array {
  return new Uint8Array(32).fill(byteVal);
}

describe("Phase 2 Solver v3 Overhaul — Speed, Security & Modular Architecture", () => {
  it("parallelizes /v1/quote (DEX quote + 1Click payment prep) with zero double-quote in payTotal mode and re-mints on overhead drift", async () => {
    resetNativePriceCacheForTests();
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (u.includes("api.binance.com/api/v3/ticker/price?symbol=BNBUSDT")) {
        return new Response(JSON.stringify({ price: "600" }), { status: 200 });
      }
      if (u === "https://1click.chaindefuser.com/v0/tokens") {
        return new Response(
          JSON.stringify([
            { assetId: "nep141:bnb.omdep.near", price: 600 },
            { assetId: "nep141:base.omft.near", price: 2500 },
            { assetId: "nep141:sol.omft.near", price: 150 },
            { assetId: "nep141:wrap.near", price: 3 },
          ]),
          { status: 200 },
        );
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      await warmNativeUsdPrices();
    } finally {
      globalThis.fetch = origFetch;
    }

    const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: "parallel-q" });
    const ledger = new FloatLedger();
    ledger.setChainFloat("bnb", parseEther("5"), parseEther("0.025"));
    const demoGuard = new DemoGuard({ masterSecret: "s", inviteCodes: config.inviteCodes });
    const userFar = deriveFarAccount(rootOf(0x31));
    const sess = demoGuard.authenticateInvite("parallel-q", userFar.account.accountId);

    // 0.00035 BNB * $600 = $0.2100 exact cached overhead
    let inFlight = 0;
    let maxOverlap = 0;
    let quoteBuyCalls = 0;
    let prepPayCalls = 0;
    let overheadUsdToReturn = 0.21;

    const { server } = createSolverServer({
      config,
      oneClickApiKey: "fake",
      demoModeOnly: true,
      ledger,
      demoGuard,
      settlement: {
        mode: "oneclick-far-http",
        getSolverFarId: () => "f".repeat(64),
        preparePaymentForQuote: async (req) => {
          prepPayCalls += 1;
          inFlight += 1;
          maxOverlap = Math.max(maxOverlap, inFlight);
          await new Promise((r) => setTimeout(r, 25));
          inFlight -= 1;
          const dep = `dep_${prepPayCalls}`;
          return {
            quoteId: dep,
            depositAddress: dep,
            unsignedPayload: JSON.stringify({
              signer_id: req.userFarId,
              verifying_contract: "intents.far",
              deadline: new Date(Date.now() + 600_000).toISOString(),
              nonce: `n_${prepPayCalls}`,
              intents: [{ intent: "transfer", receiver_id: dep, tokens: { [req.assetId]: req.amount } }],
            }),
            amountIn: req.amount,
          };
        },
        submitUserPayment: async () => ({ intentId: "i1", ackMs: 5 }),
        waitForFinality: async () => ({ intentId: "i1", status: "SUCCESS", settlementMs: 5, amountIn: "1", amountOut: "1" }),
        creditUserPrivateBalance: async () => ({ intentId: "c1", status: "SUCCESS", settlementMs: 5, amountIn: "1", amountOut: "1" }),
      },
      executors: {
        bnb: {
          chain: "bnb",
          getSolverAddress: () => "0x1111111111111111111111111111111111111111",
          getFloatBalance: async () => parseEther("5"),
          quoteBuy: async (tokenOut, usdAmount, slippageBps) => {
            quoteBuyCalls += 1;
            inFlight += 1;
            maxOverlap = Math.max(maxOverlap, inFlight);
            await new Promise((r) => setTimeout(r, 25));
            inFlight -= 1;
            return {
              chain: "bnb",
              tokenOut,
              amountInNative: parseEther("0.005").toString(),
              amountInUsd: usdAmount,
              expectedOut: "1000000000000000000",
              minAmountOut: "970000000000000000",
              expectedOutUsd: usdAmount * 0.99,
              slippageBps,
              refundableOverhead: {
                nativeAmount: "350000000000000",
                nativeSymbol: "BNB",
                usdEstimate: overheadUsdToReturn,
                description: "gas dust",
              },
              solverChainAddress: "0x1111111111111111111111111111111111111111",
              rawContext: {},
            };
          },
          executeBuy: async () => {
            throw new Error("unused");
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

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const cakeAddr = "0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82";
    try {
      // 1) payTotal mode: overlaps quoteBuy + preparePaymentForQuote in 1 single round-trip!
      const r1 = await fetch(`${base}/v1/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-demo-token": sess.sessionToken },
        body: JSON.stringify({
          chain: "bnb",
          side: "buy",
          tokenIn: DEFAULT_FAR_USDC,
          tokenOut: cakeAddr,
          payTotal: "2000000",
          slippageBps: 300,
          userFarId: userFar.account.accountId,
        }),
      });
      expect(r1.status).toBe(200);
      const q1 = (await r1.json()) as { quoteId: string; payAmount: string; depositAddress: string };
      expect(q1.quoteId.length).toBeGreaterThan(20); // full UUID entropy
      expect(BigInt(q1.payAmount)).toBeLessThanOrEqual(2_000_000n);
      expect(maxOverlap).toBe(2);
      expect(quoteBuyCalls).toBe(1);
      expect(prepPayCalls).toBe(1);

      // 2) If live overhead drifts > $0.002 from cached price, re-mints payment with exact payAmount
      overheadUsdToReturn = 0.25;
      const r2 = await fetch(`${base}/v1/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-demo-token": sess.sessionToken },
        body: JSON.stringify({
          chain: "bnb",
          side: "buy",
          tokenIn: DEFAULT_FAR_USDC,
          tokenOut: cakeAddr,
          amountIn: "1000000",
          slippageBps: 300,
          userFarId: userFar.account.accountId,
        }),
      });
      expect(r2.status).toBe(200);
      const q2 = (await r2.json()) as { payAmount: string; unsignedPaymentPayload: string };
      expect(prepPayCalls).toBe(3); // 1 parallel + 1 exact re-mint
      expect(q2.unsignedPaymentPayload).toContain(q2.payAmount);
    } finally {
      server.close();
      resetNativePriceCacheForTests();
    }
  });

  it("prevents cross-session quote-burn DoS in /v1/fill before burning quoteId or pinning float", async () => {
    const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: "victim-code,attacker-code" });
    const ledger = new FloatLedger();
    ledger.setChainFloat("base", parseEther("2"), parseEther("0.0005"));
    const demoGuard = new DemoGuard({ masterSecret: "s", inviteCodes: config.inviteCodes });
    const victimFar = deriveFarAccount(rootOf(0x41));
    const attackerFar = deriveFarAccount(rootOf(0x42));
    const victimSess = demoGuard.authenticateInvite("victim-code", victimFar.account.accountId);
    const attackerSess = demoGuard.authenticateInvite("attacker-code", attackerFar.account.accountId);
    expect(victimSess.sessionToken.length).toBe(64); // 256-bit hex

    const aeroAddr = "0x940181a94A35A4569E4529A3CDfB74e38FD98631";
    const { server } = createSolverServer({
      config,
      oneClickApiKey: "fake",
      demoModeOnly: true,
      ledger,
      demoGuard,
      settlement: {
        mode: "oneclick-far-http",
        getSolverFarId: () => "f".repeat(64),
        preparePaymentForQuote: async (req) => ({
          quoteId: "dep_victim",
          depositAddress: "dep_victim",
          unsignedPayload: JSON.stringify({
            signer_id: req.userFarId,
            verifying_contract: "intents.far",
            deadline: new Date(Date.now() + 600_000).toISOString(),
            nonce: "n1",
            intents: [{ intent: "transfer", receiver_id: "dep_victim", tokens: { [req.assetId]: req.amount } }],
          }),
          amountIn: req.amount,
        }),
        submitUserPayment: async () => ({ intentId: "i_victim", ackMs: 5 }),
        waitForFinality: async () => ({
          intentId: "i_victim",
          status: "SUCCESS",
          settlementMs: 5,
          amountIn: "1500000",
          amountOut: "1500000",
        }),
        creditUserPrivateBalance: async () => ({ intentId: "c1", status: "SUCCESS", settlementMs: 5, amountIn: "1", amountOut: "1" }),
      },
      executors: {
        base: {
          chain: "base",
          getSolverAddress: () => "0x2222222222222222222222222222222222222222",
          getFloatBalance: async () => parseEther("2"),
          quoteBuy: async (tokenOut, usdAmount, slippageBps) => ({
            chain: "base",
            tokenOut,
            amountInNative: parseEther("0.0005").toString(),
            amountInUsd: usdAmount,
            expectedOut: "1000000",
            minAmountOut: "970000",
            expectedOutUsd: usdAmount,
            slippageBps,
            refundableOverhead: { nativeAmount: "22000000000000", nativeSymbol: "ETH", usdEstimate: 0.05, description: "" },
            solverChainAddress: "0x2222222222222222222222222222222222222222",
            rawContext: {},
          }),
          executeBuy: async () => ({
            txHash: `0x${"ab".repeat(32)}`,
            explorerUrl: "https://basescan.org/tx/0xab",
            deliveredAmount: "1000000",
            chainMs: 120,
            rpcChecks: [],
          }),
          prepareSell: async () => {
            throw new Error("unused");
          },
          submitSell: async () => {
            throw new Error("unused");
          },
        },
      },
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const qRes = await fetch(`${base}/v1/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-demo-token": victimSess.sessionToken },
        body: JSON.stringify({
          chain: "base",
          side: "buy",
          tokenIn: DEFAULT_FAR_USDC,
          tokenOut: aeroAddr,
          amountIn: "1000000",
          slippageBps: 300,
        }),
      });
      expect(qRes.status).toBe(200);
      const q = (await qRes.json()) as { quoteId: string; depositAddress: string; unsignedPaymentPayload: string };

      // Attacker attempts to burn victim's quoteId -> rejected 400 WITHOUT deleting quote!
      const burnRes = await fetch(`${base}/v1/fill`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-demo-token": attackerSess.sessionToken },
        body: JSON.stringify({
          quoteId: q.quoteId,
          recipientW: deriveFreshWallet(rootOf(0x42), "base", 0).address,
          signedPaymentIntent: attackerFar.signRawPayload(q.unsignedPaymentPayload),
          depositAddress: q.depositAddress,
        }),
      });
      expect(burnRes.status).toBe(400);

      // Victim can STILL fill their own quote cleanly!
      const fillRes = await fetch(`${base}/v1/fill`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-demo-token": victimSess.sessionToken },
        body: JSON.stringify({
          quoteId: q.quoteId,
          recipientW: deriveFreshWallet(rootOf(0x41), "base", 0).address,
          signedPaymentIntent: victimFar.signRawPayload(q.unsignedPaymentPayload),
          depositAddress: q.depositAddress,
        }),
      });
      expect(fillRes.status).toBe(200);
      const filled = (await fillRes.json()) as SolverFillResponse;
      expect(filled.status).toBe("FILLED");
    } finally {
      server.close();
    }
  });

  it("supports Fast Sell Settlement ACK (creditStatus: settling -> SSE CREDIT_SETTLED), journals SELL_BROADCAST, and rejects BroadcastError as UNCERTAIN", async () => {
    const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: "fast-sell" });
    const ledger = new FloatLedger();
    const demoGuard = new DemoGuard({ masterSecret: "s", inviteCodes: config.inviteCodes });
    const userFar = deriveFarAccount(rootOf(0x55));
    const sess = demoGuard.authenticateInvite("fast-sell", userFar.account.accountId);
    const wSol = Keypair.generate().publicKey.toBase58();
    const jupMint = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
    ledger.recordDelivery("solana", wSol, jupMint, 2_000_000n);

    const obligations = new Map<string, JournalObligation>();
    let resolveCreditFinality!: (val: { intentId: string; status: "SUCCESS"; settlementMs: number; amountIn: string; amountOut: string }) => void;
    let sellBehavior: "ok" | "broadcast_error" = "ok";

    const { server } = createSolverServer({
      config,
      oneClickApiKey: "fake",
      demoModeOnly: true,
      ledger,
      demoGuard,
      settlement: {
        mode: "oneclick-far-http",
        getSolverFarId: () => "f".repeat(64),
        submitUserPayment: async () => ({ intentId: "i1", ackMs: 5 }),
        waitForFinality: async () => ({ intentId: "i1", status: "SUCCESS", settlementMs: 5, amountIn: "1", amountOut: "1" }),
        creditUserPrivateBalance: async () => ({ intentId: "c_sync", status: "SUCCESS", settlementMs: 5, amountIn: "1", amountOut: "1" }),
        submitUserPrivateCredit: async (_u, _a, amount, onBeforeSubmit) => {
          onBeforeSubmit?.("credit_dep_1");
          return {
            intentId: "fast_credit_intent_1",
            depositAddress: "credit_dep_1",
            ackMs: 90,
            waitForFinality: () =>
              new Promise((resolve) => {
                resolveCreditFinality = resolve;
              }),
          };
        },
        recordObligation: (o) => {
          obligations.set(o.id, o);
        },
        transitionObligation: (id, patch) => {
          const cur = obligations.get(id);
          if (cur) obligations.set(id, { ...cur, ...patch });
        },
        markBroadcastUncertain: (id, txHash) => {
          const cur = obligations.get(id);
          if (cur) obligations.set(id, { ...cur, state: "SELL_BROADCAST", broadcastTxHash: txHash });
        },
        clearObligation: (id) => {
          obligations.delete(id);
        },
      },
      executors: {
        solana: {
          chain: "solana",
          getSolverAddress: () => "SolverSol1111111111111111111111111111111111",
          getFloatBalance: async () => 5_000_000_000n,
          quoteBuy: async () => {
            throw new Error("unused");
          },
          executeBuy: async () => {
            throw new Error("unused");
          },
          prepareSell: async (req) => ({
            quoteId: req.quoteId,
            chain: "solana",
            expectedOut: "10000000",
            minAmountOut: "9500000",
            expectedOutUsd: 1.5,
            solverChainAddress: "SolverSol1111111111111111111111111111111111",
            expiresAtMs: Date.now() + 30_000,
            signingPayload: { kind: "solana-vtx", txBase64: "AA==" },
          }),
          submitSell: async (req, onBroadcast) => {
            if (sellBehavior === "broadcast_error") {
              onBroadcast?.("sol_uncertain_sig_1");
              throw new BroadcastError("RPC confirmation timeout", "sol_uncertain_sig_1");
            }
            onBroadcast?.("sol_fast_sig_1");
            return {
              txHash: "sol_fast_sig_1",
              explorerUrl: "https://solscan.io/tx/sol_fast_sig_1",
              proceedsNative: "10000000",
              proceedsUsd: 1.5,
              soldAmount: "1000000",
              tokenAddress: jupMint,
              walletAddressW: req.walletAddressW,
              chainMs: 420,
              rpcChecks: [],
            };
          },
        },
      },
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      // 1) Prepare & submit fast-ACK sell
      const p1 = await fetch(`${base}/v1/sell-prepare`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-demo-token": sess.sessionToken },
        body: JSON.stringify({
          chain: "solana",
          tokenAddress: jupMint,
          amountIn: "1000000",
          walletAddressW: wSol,
          userFarId: userFar.account.accountId,
          slippageBps: 300,
        }),
      });
      expect(p1.status).toBe(200);
      const prep1 = (await p1.json()) as { quoteId: string };

      const s1 = await fetch(`${base}/v1/sell-submit`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-demo-token": sess.sessionToken },
        body: JSON.stringify({
          quoteId: prep1.quoteId,
          chain: "solana",
          walletAddressW: wSol,
          userFarId: userFar.account.accountId,
          signedPayload: { kind: "solana-vtx", signedTxBase64: "AA==" },
        }),
      });
      expect(s1.status).toBe(200);
      const sellResp = (await s1.json()) as SolverFillResponse;
      expect(sellResp.status).toBe("FILLED");
      expect(sellResp.creditStatus).toBe("settling");
      expect(sellResp.creditedIntentHash).toBe("fast_credit_intent_1");
      // Obligation is still durably journaled in REFUND_SUBMITTED until background finality resolves!
      expect(obligations.get(`sell_${prep1.quoteId}`)?.state).toBe("REFUND_SUBMITTED");

      // Subscribe to SSE stream: MUST stay open after FILLED(settling) and emit CREDIT_SETTLED!
      const ssePromise = (async () => {
        const res = await fetch(`${base}/v1/fills/${encodeURIComponent(prep1.quoteId)}/events`, {
          headers: { "x-demo-token": sess.sessionToken },
        });
        const text = await res.text();
        return text
          .split("\n")
          .filter((l) => l.startsWith("data: "))
          .map((l) => JSON.parse(l.slice(6)) as FillEvent);
      })();

      // Resolve background credit finality
      await new Promise((r) => setTimeout(r, 20));
      resolveCreditFinality({
        intentId: "fast_credit_intent_1",
        status: "SUCCESS",
        settlementMs: 1400,
        amountIn: "1492500",
        amountOut: "1492500",
      });

      const events = await ssePromise;
      expect(events.some((e) => e.state === "FILLED")).toBe(true);
      expect(events.some((e) => e.state === "CREDIT_SETTLED")).toBe(true);
      expect(obligations.has(`sell_${prep1.quoteId}`)).toBe(false);

      // Snapshot reflects settled state after CREDIT_SETTLED
      const snapRes = await fetch(`${base}/v1/fills/${encodeURIComponent(prep1.quoteId)}`, {
        headers: { "x-demo-token": sess.sessionToken },
      });
      const snap = (await snapRes.json()) as { state: string; fill?: SolverFillResponse };
      expect(snap.state).toBe("CREDIT_SETTLED");
      expect(snap.fill?.creditStatus).toBe("settled");

      // 2) BroadcastError during sell-submit marks journal BROADCAST_UNCERTAIN + emits UNCERTAIN (never FAILED!)
      sellBehavior = "broadcast_error";
      const p2 = await fetch(`${base}/v1/sell-prepare`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-demo-token": sess.sessionToken },
        body: JSON.stringify({
          chain: "solana",
          tokenAddress: jupMint,
          amountIn: "500000",
          walletAddressW: wSol,
          userFarId: userFar.account.accountId,
          slippageBps: 300,
        }),
      });
      const prep2 = (await p2.json()) as { quoteId: string };
      const s2 = await fetch(`${base}/v1/sell-submit`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-demo-token": sess.sessionToken },
        body: JSON.stringify({
          quoteId: prep2.quoteId,
          chain: "solana",
          walletAddressW: wSol,
          userFarId: userFar.account.accountId,
          signedPayload: { kind: "solana-vtx", signedTxBase64: "AA==" },
        }),
      });
      expect(s2.status).toBe(400);
      expect(obligations.get(`sell_${prep2.quoteId}`)?.state).toBe("SELL_BROADCAST");
      expect(obligations.get(`sell_${prep2.quoteId}`)?.broadcastTxHash).toBe("sol_uncertain_sig_1");
      const snap2 = (await (
        await fetch(`${base}/v1/fills/${encodeURIComponent(prep2.quoteId)}`, {
          headers: { "x-demo-token": sess.sessionToken },
        })
      ).json()) as { state: string };
      expect(snap2.state).toBe("UNCERTAIN");
    } finally {
      server.close();
    }
  });

  it("EvmExecutor uses EIP-7966 eth_sendRawTransactionSync (1-RTT), falls back on -32601, pre-stages prepareBuyStorage, and rejects tampered gas params", async () => {
    resetNativePriceCacheForTests();
    const origFetch = globalThis.fetch;
    const solverPriv = "0x1111111111111111111111111111111111111111111111111111111111111111";
    const wPriv = "0x2222222222222222222222222222222222222222222222222222222222222222";
    const wAcct = privateKeyToAccount(wPriv);
    const tokenAddr = "0x940181a94A35A4569E4529A3CDfB74e38FD98631";
    const routerAddr = "0x4444444444444444444444444444444444444444";

    let syncReceiptCalls = 0;
    let standardSendCalls = 0;
    let receiptPollCalls = 0;
    let relayQuoteCalls = 0;
    let syncMode: "ok" | "unsupported" = "ok";
    let tokenBal = 0n;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (u === "https://1click.chaindefuser.com/v0/tokens") {
        return new Response(JSON.stringify([{ assetId: "nep141:base.omft.near", price: 2500 }]), { status: 200 });
      }
      if (u === "https://api.relay.link/quote/v3") {
        relayQuoteCalls += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as { amount?: string; destinationCurrency?: string };
        return new Response(
          JSON.stringify({
            steps: [
              {
                id: "swap",
                data: {
                  to: routerAddr,
                  value: body.destinationCurrency === "0x0000000000000000000000000000000000000000" ? "0" : body.amount ?? "0",
                  data: "0xdeadbeef",
                  gas: "180000",
                },
              },
            ],
            details: {
              currencyOut: { amount: "5000000", minimumAmount: "4800000" },
            },
          }),
          { status: 200 },
        );
      }
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string; params: unknown[] };
      const ok = (result: unknown) =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }), { status: 200 });

      if (rpc.method === "eth_call") {
        return ok(`0x${tokenBal.toString(16).padStart(64, "0")}`);
      }
      if (rpc.method === "eth_getBlockByNumber") return ok({ baseFeePerGas: "0x3b9aca00" });
      if (rpc.method === "eth_maxPriorityFeePerGas") return ok("0x5f5e100");
      if (rpc.method === "eth_estimateGas") return ok("0x2bf20");
      if (rpc.method === "eth_getTransactionCount") return ok("0x5");
      if (rpc.method === "eth_getBalance") {
        const addr = String(rpc.params[0] ?? "").toLowerCase();
        return ok(addr === wAcct.address.toLowerCase() ? "0x0" : `0x${parseEther("1").toString(16)}`);
      }
      if (rpc.method === "eth_sendRawTransactionSync") {
        syncReceiptCalls += 1;
        if (syncMode === "unsupported") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Method not found" } }),
            { status: 200 },
          );
        }
        const raw = String(rpc.params[0]) as `0x${string}`;
        const h = keccak256(raw);
        tokenBal += 5_000_000n;
        return ok({ status: "0x1", blockNumber: "0x100", transactionHash: h });
      }
      if (rpc.method === "eth_sendRawTransaction") {
        standardSendCalls += 1;
        const raw = String(rpc.params[0]) as `0x${string}`;
        tokenBal += 5_000_000n;
        return ok(keccak256(raw));
      }
      if (rpc.method === "eth_getTransactionReceipt") {
        receiptPollCalls += 1;
        return ok({ status: "0x1", blockNumber: "0x101" });
      }
      throw new Error(`Unexpected RPC: ${rpc.method}`);
    }) as typeof fetch;

    try {
      const evm = new EvmExecutor({
        chain: "base",
        chainId: 8453,
        privateKeyHex: solverPriv,
        rpcs: ["https://base-sync-a.invalid", "https://base-sync-b.invalid"],
        dustWei: 22_000_000_000_000n,
        enableSyncReceipt: true,
      });

      // 1) Pre-staged prepareBuyStorage + EIP-7966 1-RTT buy (0 extra Relay calls, 0 receipt polls!)
      const q = await evm.quoteBuy(tokenAddr, 2, 300, 0);
      expect(relayQuoteCalls).toBe(1);
      const prestaged = await evm.prepareBuyStorage(q, wAcct.address);
      expect(relayQuoteCalls).toBe(2);
      const bought = await evm.executeBuy(q, wAcct.address, prestaged);
      expect(relayQuoteCalls).toBe(2); // Reused pre-staged calldata without re-quoting Relay!
      expect(syncReceiptCalls).toBe(1); // Atomic Multicall3 (swap + dust) in 1 single EIP-7966 RTT!
      expect(receiptPollCalls).toBe(0);
      expect(bought.deliveredAmount).toBe("5000000");

      // 2) Graceful fallback when RPC returns -32601 on eth_sendRawTransactionSync
      syncMode = "unsupported";
      const boughtFallback = await evm.executeBuy(q, wAcct.address);
      expect(standardSendCalls).toBe(1);
      expect(receiptPollCalls).toBe(1);
      expect(boughtFallback.deliveredAmount).toBe("5000000");

      // 3) Tampered gas limit in signed sell tx is rejected BEFORE broadcast
      const prepSell = await evm.prepareSell({
        quoteId: "tamper_gas_1",
        tokenAddress: tokenAddr,
        amountIn: "1000000",
        walletAddressW: wAcct.address,
        slippageBps: 300,
      });
      if (prepSell.signingPayload.kind !== "evm-steps") throw new Error("expected evm-steps");
      const step = prepSell.signingPayload.steps[0]!;
      const tamperedSigned = await wAcct.signTransaction({
        type: "eip1559",
        chainId: 8453,
        nonce: step.nonce,
        to: step.to as `0x${string}`,
        value: BigInt(step.value),
        data: step.data as `0x${string}`,
        gas: BigInt(step.gasLimit) + 50_000n, // TAMPERED!
        maxFeePerGas: BigInt(step.maxFeePerGas),
        maxPriorityFeePerGas: BigInt(step.maxPriorityFeePerGas),
      });
      await expect(
        evm.submitSell({
          quoteId: "tamper_gas_1",
          chain: "base",
          walletAddressW: wAcct.address,
          userFarId: "a".repeat(64),
          signedPayload: { kind: "evm-steps", signedTxsHex: [tamperedSigned] },
        }),
      ).rejects.toThrow(/gas params do not match prepared/i);
    } finally {
      globalThis.fetch = origFetch;
      resetNativePriceCacheForTests();
    }
  });

  it("enforces strict OneClick finality (rejects optimistic demo ack), stateless ExternalPassVerifier, /v1/rpc-proxy prototype guard, and HMAC referral codes", async () => {
    // 1) OneClickFarTransport refuses allowOptimisticDemoAck: true
    const far = new OneClickFarTransport({
      apiKey: "k",
      solverSeedHex: "11".repeat(32),
      nearRpcUrl: "https://near.invalid",
    });
    await expect(
      far.waitForFinality("intent_1", "dep_1", {
        timeoutMs: 1_000,
        allowOptimisticDemoAck: true as unknown as false,
      }),
    ).rejects.toThrow(/strict.*finality/i);

    // 2) Stateless Ed25519 ExternalPassVerifier
    const opsPriv = rootOf(0x77);
    const opsPubHex = Buffer.from(ed25519.getPublicKey(opsPriv)).toString("hex");
    const verifier = new ExternalPassVerifier(opsPubHex);
    const userFarId = "a".repeat(64);
    const makePass = (payload: Record<string, unknown>, priv = opsPriv) => {
      const pB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
      const sigB64 = Buffer.from(ed25519.sign(new Uint8Array(Buffer.from(pB64, "utf8")), priv)).toString("base64url");
      return `${pB64}.${sigB64}`;
    };
    const validPass = makePass({
      farAccountId: userFarId,
      inviteId: "ext_inv_1",
      mode: "beta",
      maxSwapUsd: 250,
      isDiscounted: true,
      isFoundingBeta: false,
      jti: "jti_1",
      expMs: Date.now() + 60_000,
    });
    expect(verifier.verify(validPass)?.farAccountId).toBe(userFarId);
    const expiredPass = makePass({
      farAccountId: userFarId,
      inviteId: "ext_inv_1",
      mode: "beta",
      maxSwapUsd: 250,
      jti: "jti_2",
      expMs: Date.now() - 1_000,
    });
    expect(verifier.verify(expiredPass)).toBeNull();
    const forgedPass = makePass(
      { farAccountId: userFarId, inviteId: "ext_inv_1", mode: "beta", maxSwapUsd: 250, jti: "jti_3", expMs: Date.now() + 60_000 },
      rootOf(0x88),
    );
    expect(verifier.verify(forgedPass)).toBeNull();

    // 3) HMAC-keyed BetaAuthGuard auto referral codes differ across masterSecrets (not guessable from farId alone)
    const b1 = new BetaAuthGuard({ masterSecret: "secret-A", inviteSpecs: ["INV-A"] });
    const b2 = new BetaAuthGuard({ masterSecret: "secret-B", inviteSpecs: ["INV-B"] });
    expect(b1.getUserInviteProfile(userFarId).autoCode).not.toBe(b2.getUserInviteProfile(userFarId).autoCode);

    // 4) /v1/rpc-proxy rejects prototype keys (constructor / toString) cleanly with 404
    const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: "rpc-guard" });
    const { server } = createSolverServer({
      config,
      oneClickApiKey: "fake",
      demoModeOnly: true,
      settlement: {
        mode: "oneclick-far-http",
        getSolverFarId: () => "f".repeat(64),
        submitUserPayment: async () => ({ intentId: "i1", ackMs: 5 }),
        waitForFinality: async () => ({ intentId: "i1", status: "SUCCESS", settlementMs: 5, amountIn: "1", amountOut: "1" }),
        creditUserPrivateBalance: async () => ({ intentId: "c1", status: "SUCCESS", settlementMs: 5, amountIn: "1", amountOut: "1" }),
      },
      ledger: new FloatLedger(),
      demoGuard: new DemoGuard({ masterSecret: "s", inviteCodes: config.inviteCodes }),
      passVerifier: verifier,
      executors: {},
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      for (const badChain of ["constructor", "toString", "__proto__"]) {
        const res = await fetch(`${base}/v1/rpc-proxy/${badChain}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [] }),
        });
        expect(res.status).toBe(404);
      }
      // Invalid x-blindfill-pass returns 401
      const badPassRes = await fetch(`${base}/v1/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-blindfill-pass": forgedPass },
        body: JSON.stringify({ chain: "base", tokenIn: DEFAULT_FAR_USDC, tokenOut: "0x940181a94A35A4569E4529A3CDfB74e38FD98631", amountIn: "1000000" }),
      });
      expect(badPassRes.status).toBe(401);
    } finally {
      server.close();
    }
  });

  it("OneClickFarTransport reconciler prevents PAID->BUY_STARTED double-refund race and restores failed sell credit to SELL_CREDIT_PENDING", async () => {
    let statusCalls = 0;
    let creditCalls = 0;
    let releaseWaitStatus!: () => void;
    let mode: "buy-race" | "sell-restore" = "buy-race";

    const mockFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.includes("/v0/status")) {
        statusCalls += 1;
        if (mode === "buy-race") {
          await new Promise<void>((r) => {
            releaseWaitStatus = r;
          });
          return new Response(JSON.stringify({ status: "SUCCESS" }), { status: 200 });
        }
        return new Response(JSON.stringify({ status: "FAILED" }), { status: 200 });
      }
      if (u.includes("/v0/quote") || u.includes("/v0/submit-intent")) {
        creditCalls += 1;
        return new Response(JSON.stringify({ quote: { depositAddress: "ref_dep_x" }, intentHash: "ih_1" }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };

    const far = new OneClickFarTransport({
      apiKey: "k",
      solverSeedHex: "22".repeat(32),
      nearRpcUrl: "https://near.invalid",
      fetchFn: mockFetch,
    });

    // 1) Reconciler sees old PAID row -> while waitForStatus is in-flight, live buy moves row to BUY_STARTED -> MUST NOT refund!
    far.recordObligation({
      id: "dep_race_1",
      depositAddress: "dep_race_1",
      assetId: DEFAULT_FAR_USDC,
      refundToFarId: "a".repeat(64),
      amount: "1000000",
      state: "PAID",
      createdAtMs: Date.now() - 120_000,
    });
    const recPromise = far.reconcilePending(false);
    // Second concurrent reconcile call must be skipped by single-flight guard
    const concurrentSkipped = await far.reconcilePending(false);
    expect(concurrentSkipped).toBe(0);
    // Live buy takes ownership while waitForStatus is pending
    far.transitionObligation("dep_race_1", { state: "BUY_STARTED" });
    releaseWaitStatus();
    const recCount = await recPromise;
    expect(recCount).toBe(0);
    expect(statusCalls).toBe(1);
    expect(creditCalls).toBe(0);

    // 2) Failed sell REFUND_SUBMITTED restores to SELL_CREDIT_PENDING (not PAID!)
    far.clearObligation("dep_race_1");
    mode = "sell-restore";
    far.recordObligation({
      id: "sell_q1",
      depositAddress: "0xselltx1",
      assetId: DEFAULT_FAR_USDC,
      refundToFarId: "a".repeat(64),
      amount: "2000000",
      state: "SELL_CREDIT_PENDING",
      createdAtMs: Date.now() - 120_000,
    });
    far.transitionObligation("sell_q1", { state: "REFUND_SUBMITTED", refundDepositAddress: "ref_sell_dep_1" });
    const rec2 = await far.reconcilePending(true);
    expect(rec2).toBe(0);
    // Confirm internal state is restored to SELL_CREDIT_PENDING (not PAID)
    const internal = (far as unknown as { inFlight: Map<string, JournalObligation> }).inFlight.get("sell_q1");
    expect(internal?.state).toBe("SELL_CREDIT_PENDING");
    expect(internal?.refundDepositAddress).toBeUndefined();
  });

  it("portable $5 demo invites work across incognito browsers without losing keys, and POST /v1/admin/demo-invites/reclaim sweeps & resets cleanly", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "bf-portable-demo-"));
    const demoGuard = new DemoGuard({
      masterSecret: "test-portable-secret-123",
      inviteCodes: ["PORTABLE-DEMO-01", "LEGACY-BOUND-01"],
      maxBudgetUsd: 5,
      maxSwapUsd: 5,
      portableDemoKeys: true,
      stateDir: tmpDir,
    });

    // Seed LEGACY-BOUND-01 as an existing browser-bound invite before upgrade
    const legacyBoundGuard = new DemoGuard({
      masterSecret: "test-portable-secret-123",
      inviteCodes: ["PORTABLE-DEMO-01", "LEGACY-BOUND-01"],
      maxBudgetUsd: 10,
      portableDemoKeys: false,
      stateDir: tmpDir,
    });
    const oldBrowserFar = "b".repeat(64);
    const oldSess = legacyBoundGuard.authenticateInvite("LEGACY-BOUND-01", oldBrowserFar);
    expect(oldSess.disposableRootHex).toBe("");
    expect(oldSess.boundFarAccountId).toBe(oldBrowserFar);
    legacyBoundGuard.markFunded(oldSess.sessionToken, 10);

    // Reload with portableDemoKeys=true + $5 cap
    const reloadedGuard = new DemoGuard({
      masterSecret: "test-portable-secret-123",
      inviteCodes: ["PORTABLE-DEMO-01", "LEGACY-BOUND-01"],
      maxBudgetUsd: 5,
      maxSwapUsd: 5,
      portableDemoKeys: true,
      stateDir: tmpDir,
    });

    // 1) Existing browser-bound invite stays preserved until explicitly reset
    const preservedBound = reloadedGuard.authenticateInvite("LEGACY-BOUND-01", oldBrowserFar);
    expect(preservedBound.disposableRootHex).toBe("");
    expect(preservedBound.boundFarAccountId).toBe(oldBrowserFar);

    // 2) Brand-new portable invite returns consistent 64-hex root across DIFFERENT incognito browsers (never locks!)
    const incogA = reloadedGuard.authenticateInvite("PORTABLE-DEMO-01", "1".repeat(64));
    expect(incogA.disposableRootHex).toMatch(/^[0-9a-f]{64}$/);
    expect(incogA.boundFarAccountId).toBeUndefined();
    expect(incogA.budgetCapUsd).toBe(5);
    expect(reloadedGuard.tryBeginFunding(incogA.inviteId, incogA.farAccountId)).toBe(true);
    reloadedGuard.finishFunding(incogA.inviteId, 5, true);

    const incogB = reloadedGuard.authenticateInvite("PORTABLE-DEMO-01", "2".repeat(64));
    expect(incogB.disposableRootHex).toBe(incogA.disposableRootHex);
    expect(incogB.farAccountId).toBe(incogA.farAccountId);
    expect(reloadedGuard.tryBeginFunding(incogB.inviteId, incogB.farAccountId)).toBe(false);

    // 3) Admin reclaim endpoint: 403 without admin token; reclaims & resets portable + resets old browser-bound to portable!
    const faucetFarId = "f".repeat(64);
    const origFetch = globalThis.fetch;
    let submittedTransfer = false;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (u.includes("fastnear.com") || u.includes("rpc.mainnet.near.org")) {
        return new Response(
          JSON.stringify({ result: { result: Array.from(new TextEncoder().encode('"252812b3"')) } }),
          { status: 200 },
        );
      }
      if (u.startsWith("https://1click.chaindefuser.com/")) {
        if (u.endsWith("/v0/auth/authenticate")) {
          return new Response(JSON.stringify({ accessToken: "jwt-1" }), { status: 200 });
        }
        if (u.includes("/v0/account/balances")) {
          return new Response(
            JSON.stringify({
              balances: [{ tokenId: DEFAULT_FAR_USDC, available: "4750000" }],
            }),
            { status: 200 },
          );
        }
        if (u.endsWith("/v0/quote")) {
          const reqBody = JSON.parse(String(init?.body ?? "{}")) as { recipient?: string; amount?: string };
          expect(reqBody.recipient).toBe(faucetFarId);
          expect(reqBody.amount).toBe("4750000");
          return new Response(
            JSON.stringify({
              quote: {
                depositAddress: "reclaim_dep_1",
                amountIn: "4750000",
                amountOut: "4750000",
                minAmountOut: "4750000",
              },
            }),
            { status: 200 },
          );
        }
        if (u.endsWith("/v0/generate-intent")) {
          const reqBody = JSON.parse(String(init?.body ?? "{}")) as { signerId?: string };
          return new Response(
            JSON.stringify({
              intent: {
                standard: "raw_ed25519",
                payload: JSON.stringify({
                  verifying_contract: "intents.far",
                  signer_id: reqBody.signerId,
                  deadline: new Date(Date.now() + 60_000).toISOString(),
                  nonce: "n1",
                  intents: [{ intent: "transfer", receiver_id: "reclaim_dep_1", tokens: { [DEFAULT_FAR_USDC]: "4750000" } }],
                }),
              },
            }),
            { status: 200 },
          );
        }
        if (u.endsWith("/v0/submit-intent")) {
          submittedTransfer = true;
          return new Response(JSON.stringify({ intentHash: "ih_reclaim_1" }), { status: 200 });
        }
        if (u.includes("/v0/status")) {
          return new Response(JSON.stringify({ status: "SUCCESS", swapDetails: { intentHashes: ["ih_reclaim_1"] } }), {
            status: 200,
          });
        }
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const { config: testCfg } = loadConfigFromEnv({
      BLINDFILL_INVITE_CODES: "PORTABLE-DEMO-01,LEGACY-BOUND-01",
    });
    const { server } = createSolverServer({
      config: testCfg,
      oneClickApiKey: "test-key",
      founderAdminToken: "admin-secret-999",
      demoModeOnly: true,
      demoInitialFundUsd: 5,
      settlement: {
        mode: "far",
        getSolverFarId: () => "e".repeat(64),
        preparePaymentForQuote: vi.fn(),
        submitUserPayment: vi.fn(),
        waitFinality: vi.fn(),
        creditUserPrivateBalance: vi.fn(),
        refundUserPayment: vi.fn(),
      } as never,
      demoFaucetTransport: {
        getSolverFarId: () => faucetFarId,
        getSolverPrivateUsdcBalance: async () => 50_000_000n,
        creditUserPrivateBalance: vi.fn(),
      },
      ledger: new FloatLedger(),
      demoGuard: reloadedGuard,
      executors: {},
      chainMutex: new AsyncKeyedMutex(),
      attestationProvider: { getAttestation: async () => ({ teeVerified: true, mode: "tdx" }) as never },
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${addr.port}`;
    try {
      const denied = await fetch(`${base}/v1/admin/demo-invites/reclaim`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ codes: ["PORTABLE-DEMO-01"] }),
      });
      expect(denied.status).toBe(403);

      const okRes = await fetch(`${base}/v1/admin/demo-invites/reclaim`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "admin-secret-999" },
        body: JSON.stringify({ codes: ["PORTABLE-DEMO-01", "LEGACY-BOUND-01"], reset: true }),
      });
      expect(okRes.status).toBe(200);
      const body = (await okRes.json()) as {
        totalReclaimedUsd: number;
        results: Array<{ code: string; reclaimedUsd: number; reclaimStatus: string; reset: boolean; resetEpoch: number }>;
      };
      expect(submittedTransfer).toBe(true);
      expect(body.totalReclaimedUsd).toBe(4.75);
      expect(body.results[0]).toMatchObject({
        code: "PORTABLE-DEMO-01",
        reclaimedUsd: 4.75,
        reclaimStatus: "reclaimed",
        reset: true,
        resetEpoch: 1,
      });
      expect(body.results[1]).toMatchObject({
        code: "LEGACY-BOUND-01",
        reclaimedUsd: 0,
        reclaimStatus: "browser_bound",
        reset: true,
        resetEpoch: 1,
      });

      // Stale retry with old expectedResetEpoch=0 is rejected cleanly (never double-resets a newly reused invite!)
      const staleRes = await fetch(`${base}/v1/admin/demo-invites/reclaim`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "admin-secret-999" },
        body: JSON.stringify({ codes: ["PORTABLE-DEMO-01"], reset: true, expectedResetEpoch: 0 }),
      });
      expect(staleRes.status).toBe(200);
      const staleBody = (await staleRes.json()) as {
        results: Array<{ reset: boolean; reclaimStatus: string; resetEpoch: number }>;
      };
      expect(staleBody.results[0]).toMatchObject({ reset: false, reclaimStatus: "failed", resetEpoch: 1 });

      // Earlier-epoch recovery (`epoch: 0`) sweeps late funds from epoch 0 without advancing resetEpoch!
      const priorRes = await fetch(`${base}/v1/admin/demo-invites/reclaim`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-token": "admin-secret-999" },
        body: JSON.stringify({ codes: ["PORTABLE-DEMO-01"], epoch: 0 }),
      });
      expect(priorRes.status).toBe(200);
      const priorBody = (await priorRes.json()) as {
        totalReclaimedUsd: number;
        results: Array<{ reset: boolean; reclaimStatus: string; reclaimedUsd: number }>;
      };
      expect(priorBody.results[0]).toMatchObject({ reset: false, reclaimStatus: "reclaimed", reclaimedUsd: 4.75 });

      // After reset: BOTH codes produce brand-new portable 64-hex keys and are eligible for fresh $5 funding!
      const fresh1 = reloadedGuard.authenticateInvite("PORTABLE-DEMO-01", "3".repeat(64));
      expect(fresh1.disposableRootHex).toMatch(/^[0-9a-f]{64}$/);
      expect(fresh1.disposableRootHex).not.toBe(incogA.disposableRootHex);
      expect(reloadedGuard.tryBeginFunding(fresh1.inviteId, fresh1.farAccountId)).toBe(true);

      const fresh2 = reloadedGuard.authenticateInvite("LEGACY-BOUND-01", "4".repeat(64));
      expect(fresh2.disposableRootHex).toMatch(/^[0-9a-f]{64}$/);
      expect(fresh2.boundFarAccountId).toBeUndefined();
      expect(reloadedGuard.tryBeginFunding(fresh2.inviteId, fresh2.farAccountId)).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
      server.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("retries chained multi-step EVM sell sweeps across RPCs when a lagging node returns stale insufficient funds, and reads bonus balance at minBlock", async () => {
    const { FOURMEME_HELPER_3, FOURMEME_HELPER_ABI, FOURMEME_MANAGER_V2 } = await import("./executors/fourmeme.js");
    const { encodeFunctionResult } = await import("viem");

    const solverPriv = "0x" + "77".repeat(32);
    const wPriv = "0x" + "88".repeat(32);
    const wAcct = privateKeyToAccount(wPriv as `0x${string}`);
    const memeAddr = "0x" + "ab".repeat(18) + "ffff";
    const zeroAddr = "0x0000000000000000000000000000000000000000";

    // Track per-RPC simulated state to reproduce the exact publicnode 1-block stale-node race
    const origFetch = globalThis.fetch;
    let sellTokenConfirmedBlock = 0;
    let sweepAttempts = 0;
    let sweepBonusExecuted = false;
    let standaloneInsufficientAttempts = 0;
    let staleMode = "chained";
    const minedReceipts = new Map<string, { status: string; blockNumber: string }>();

    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("coingecko") || url.includes("binance.com/api/v3/ticker") || url.includes("coinbase")) {
        return new Response(JSON.stringify({ price: "600.00", binancecoin: { usd: 600 } }), { status: 200 });
      }
      const rpc = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string; params: unknown[] };
      const ok = (result: unknown) =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }), { status: 200 });
      const err = (code: number, message: string) =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code, message } }), { status: 200 });

      const isPrimary = url.includes("bsc-stale-a.invalid");

      if (rpc.method === "eth_call") {
        const call = rpc.params[0] as { to: string; data: string };
        const toLower = call.to.toLowerCase();
        const sel = call.data.slice(0, 10).toLowerCase();
        if (toLower === FOURMEME_HELPER_3.toLowerCase() && sel === "0x1f69565f") {
          return ok(
            encodeFunctionResult({
              abi: FOURMEME_HELPER_ABI,
              functionName: "getTokenInfo",
              result: [2n, FOURMEME_MANAGER_V2, zeroAddr, 100n, 100n, 0n, 1n, 800n, 1000n, parseEther("5"), parseEther("18"), false],
            }),
          );
        }
        if (toLower === FOURMEME_HELPER_3.toLowerCase() && sel !== "0x1f69565f") {
          // trySell -> expected 0.00205 BNB (~$1.23)
          return ok(
            encodeFunctionResult({
              abi: FOURMEME_HELPER_ABI,
              functionName: "trySell",
              result: [FOURMEME_MANAGER_V2, zeroAddr, 2_050_000_000_000_000n, 20_000_000_000_000n],
            }),
          );
        }
        if (sel === "0x70a08231") {
          // token balanceOf(W) = 1000 tokens
          return ok(`0x${parseEther("1000").toString(16).padStart(64, "0")}`);
        }
        if (sel === "0xdd62ed3e") {
          // allowance(W, TokenManager2) = 0 -> requires approve step (nonce 0)
          return ok("0x0");
        }
      }
      if (rpc.method === "eth_getBlockByNumber") return ok({ baseFeePerGas: "0x5f5e100" }); // 0.1 gwei
      if (rpc.method === "eth_maxPriorityFeePerGas") return ok("0x2faf080"); // 0.05 gwei
      if (rpc.method === "eth_estimateGas") return ok("0x30d40"); // 200k
      if (rpc.method === "eth_getTransactionCount") return ok("0x0");
      if (rpc.method === "eth_blockNumber") {
        // Primary lags 1 block behind sellTokenConfirmedBlock on first checks; backup is synced!
        const blk = sellTokenConfirmedBlock > 0 ? (isPrimary ? sellTokenConfirmedBlock - 1 : sellTokenConfirmedBlock + 1) : 142337040;
        return ok(`0x${blk.toString(16)}`);
      }
      if (rpc.method === "eth_getBalance") {
        const addr = String(rpc.params[0] ?? "").toLowerCase();
        const blockTag = String(rpc.params[1] ?? "latest");
        if (addr === wAcct.address.toLowerCase()) {
          if (sellTokenConfirmedBlock === 0) {
            return ok(`0x${(350_000_000_000_000n).toString(16)}`); // 0.00035 BNB initial dust
          }
          // Explicit blockTag > lagging primary's head -> primary rejects with header not found; backup returns synced post-sell balance!
          if (isPrimary && blockTag.startsWith("0x") && Number(blockTag) >= sellTokenConfirmedBlock) {
            return err(-32000, "header not found");
          }
          const bal = isPrimary ? 347_545_050_000_000n : 2_385_000_000_000_000n;
          return ok(`0x${bal.toString(16)}`);
        }
        return ok(`0x${parseEther("1").toString(16)}`);
      }
      if (rpc.method === "eth_sendRawTransactionSync" || rpc.method === "eth_sendRawTransaction") {
        const raw = String(rpc.params[0]) as `0x${string}`;
        const h = keccak256(raw);
        if (staleMode === "standalone") {
          standaloneInsufficientAttempts += 1;
          return err(-32000, "insufficient funds for gas * price + value: have 0 want 200000000000000");
        }
        // Identify step by nonce encoded inside raw tx via viem parseTransaction
        const { parseTransaction } = await import("viem");
        const parsed = parseTransaction(raw);
        const nonce = parsed.nonce ?? 0;
        if (nonce === 0) {
          // Step 0: approve
          const rec = { status: "0x1", blockNumber: "0x87b7000" };
          minedReceipts.set(h, rec);
          return rpc.method === "eth_sendRawTransactionSync" ? ok({ ...rec, transactionHash: h }) : ok(h);
        }
        if (nonce === 1) {
          // Step 1: Four.meme sellToken -> confirms at block 0x87b7001
          sellTokenConfirmedBlock = 0x87b7001;
          const rec = { status: "0x1", blockNumber: "0x87b7001" };
          minedReceipts.set(h, rec);
          return rpc.method === "eth_sendRawTransactionSync" ? ok({ ...rec, transactionHash: h }) : ok(h);
        }
        if (nonce === 2) {
          // Step 2: Mandatory BNB sweep! Primary returns exact production stale-node error; backup succeeds!
          sweepAttempts += 1;
          if (isPrimary) {
            return err(-32000, "insufficient funds for gas * price + value: have 347545050000000 want 2279032913349503");
          }
          if (rpc.method === "eth_sendRawTransactionSync") {
            return err(-32601, "Method not found");
          }
          const rec = { status: "0x1", blockNumber: "0x87b7002" };
          minedReceipts.set(h, rec);
          return ok(h);
        }
        // Step 3+: Optional bonus sweep
        sweepBonusExecuted = true;
        const rec = { status: "0x1", blockNumber: "0x87b7003" };
        minedReceipts.set(h, rec);
        return rpc.method === "eth_sendRawTransactionSync" ? ok({ ...rec, transactionHash: h }) : ok(h);
      }
      if (rpc.method === "eth_getTransactionReceipt") {
        const h = String(rpc.params[0]);
        return ok(minedReceipts.get(h) ?? null);
      }
      if (rpc.method === "eth_getTransactionByHash") {
        const h = String(rpc.params[0]);
        return ok(minedReceipts.has(h) ? { hash: h } : null);
      }
      throw new Error(`Unexpected RPC ${rpc.method}`);
    }) as typeof fetch;

    try {
      const evm = new EvmExecutor({
        chain: "bnb",
        chainId: 56,
        privateKeyHex: solverPriv,
        rpcs: ["https://bsc-stale-a.invalid", "https://bsc-synced-b.invalid"],
        dustWei: 350_000_000_000_000n,
        enableSyncReceipt: true,
      });

      const prep = await evm.prepareSell({
        quoteId: "fm_stale_sweep_1",
        tokenAddress: memeAddr,
        amountIn: parseEther("1000").toString(),
        walletAddressW: wAcct.address,
        slippageBps: 300,
      });
      if (prep.signingPayload.kind !== "evm-steps") throw new Error("expected evm-steps");
      expect(prep.signingPayload.steps.length).toBeGreaterThanOrEqual(4); // approve + sellToken + sweep + sweep-bonus

      const signedTxsHex: string[] = [];
      for (const s of prep.signingPayload.steps) {
        signedTxsHex.push(
          await wAcct.signTransaction({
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
        );
      }

      const settled = await evm.submitSell({
        quoteId: "fm_stale_sweep_1",
        chain: "bnb",
        walletAddressW: wAcct.address,
        userFarId: "a".repeat(64),
        signedPayload: { kind: "evm-steps", signedTxsHex },
      });

      expect(sweepAttempts).toBeGreaterThanOrEqual(2); // Failed on stale primary, retried & succeeded on synced backup!
      expect(sweepBonusExecuted).toBe(true); // Bonus sweep read synced minBlock balance instead of stale primary!
      expect(settled.proceedsUsd).toBeGreaterThan(1.0);

      // Negative control: standalone Step 0 with NO prior mined block must still fail fast on attempt 1!
      staleMode = "standalone";
      sellTokenConfirmedBlock = 0;
      const prepStandalone = await evm.prepareSell({
        quoteId: "fm_standalone_fail_1",
        tokenAddress: memeAddr,
        amountIn: parseEther("1000").toString(),
        walletAddressW: wAcct.address,
        slippageBps: 300,
      });
      if (prepStandalone.signingPayload.kind !== "evm-steps") throw new Error("expected evm-steps");
      const signedStandalone = await Promise.all(
        prepStandalone.signingPayload.steps.map((s) =>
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
      await expect(
        evm.submitSell({
          quoteId: "fm_standalone_fail_1",
          chain: "bnb",
          walletAddressW: wAcct.address,
          userFarId: "a".repeat(64),
          signedPayload: { kind: "evm-steps", signedTxsHex: signedStandalone },
        }),
      ).rejects.toThrow(/insufficient funds/i);
      expect(standaloneInsufficientAttempts).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
