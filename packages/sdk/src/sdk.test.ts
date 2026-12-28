import { ed25519 } from "@noble/curves/ed25519.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { describe, expect, it } from "vitest";
import {
  BlindFillClient,
  ConfidentialIntentsRail,
  b58Decode,
  b58Encode,
  buildVersionedNonce,
  checksumEvmAddress,
  deriveFarAccount,
  deriveFreshWallet,
  planStealthSplit,
  scanDerivedWallets,
  signEvmTransaction,
  signNearDelegateAction,
  signSolanaVersionedTx,
  toBase64,
  verifyTdxAttestation,
  verifyTransferIntentPayload,
} from "./index.js";
import { bytesToHex, concatBytes, keccak_256, sha256, utf8ToBytes } from "./encoding.js";

const TEST_ROOT = new Uint8Array(32).fill(0x42);

describe("@unrlzd/blindfill SDK", () => {
  it("derives deterministic intents.far and 4-chain fresh wallets without collision", () => {
    const far0 = deriveFarAccount(TEST_ROOT);
    const far1 = deriveFarAccount(TEST_ROOT);
    expect(far0.account.accountId).toBe(far1.account.accountId);
    expect(far0.account.accountId).toMatch(/^[0-9a-f]{64}$/);
    expect(far0.account.publicKey.startsWith("ed25519:")).toBe(true);

    const wNear0 = deriveFreshWallet(TEST_ROOT, "near", 0);
    const wNear1 = deriveFreshWallet(TEST_ROOT, "near", 1);
    const wSol0 = deriveFreshWallet(TEST_ROOT, "solana", 0);
    const wBase0 = deriveFreshWallet(TEST_ROOT, "base", 0);
    const wHood0 = deriveFreshWallet(TEST_ROOT, "robinhood", 0);
    const wBnb0 = deriveFreshWallet(TEST_ROOT, "bnb", 0);

    expect(wNear0.address).not.toBe(far0.account.accountId);
    expect(wNear0.address).not.toBe(wNear1.address);
    expect(b58Decode(wSol0.address)).toHaveLength(32);
    expect(wBase0.address).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(wBase0.address).toBe(checksumEvmAddress(wBase0.address));
    expect(wBase0.address).toBe(wHood0.address);
    expect(wBnb0.address).toBe(wBase0.address);
    expect(wBnb0.path).toBe("m/44'/60'/0'/0/0");

    // raw_ed25519 payload signature verifies against far public key
    const signed = far0.signRawPayload('{"hello":"far"}');
    const sigBytes = b58Decode(signed.signature.replace(/^ed25519:/, ""));
    expect(ed25519.verify(sigBytes, utf8ToBytes(signed.payload), far0.publicKeyBytes)).toBe(true);
  });

  it("validates intents.far transfer payloads and rejects tampered receiver/contract/amount", () => {
    const far = deriveFarAccount(TEST_ROOT);
    const asset = "nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";
    const dep = "a".repeat(64);
    const okPayload = JSON.stringify({
      signer_id: far.account.accountId,
      verifying_contract: "intents.far",
      deadline: new Date(Date.now() + 3600_000).toISOString(),
      nonce: buildVersionedNonce("252812b3", Date.now() + 3600_000),
      intents: [{ intent: "transfer", receiver_id: dep, tokens: { [`imt:abc:${asset}`]: "1000000" } }],
    });
    expect(() => verifyTransferIntentPayload(okPayload, far.account.accountId, dep, asset, "1000000")).not.toThrow();

    const wrongAssetSuffix = okPayload.replace(`"imt:abc:${asset}"`, `"evil:abc:${asset}"`);
    expect(() => verifyTransferIntentPayload(wrongAssetSuffix, far.account.accountId, dep, asset, "1000000")).toThrow(
      /unexpected asset/,
    );

    const zeroAmt = okPayload.replace('"1000000"', '"0"');
    expect(() => verifyTransferIntentPayload(zeroAmt, far.account.accountId, dep, asset, "1000000")).toThrow(
      /Invalid integer/,
    );

    const wrongContract = okPayload.replace('"intents.far"', '"evil.near"');
    expect(() => verifyTransferIntentPayload(wrongContract, far.account.accountId, dep, asset, "1000000")).toThrow(
      /verifying_contract/,
    );

    const overAmount = okPayload.replace('"1000000"', '"1000001"');
    expect(() => verifyTransferIntentPayload(overAmount, far.account.accountId, dep, asset, "1000000")).toThrow(
      /outside allowed/,
    );
  });

  it("signs a Solana VersionedTransaction in the exact signer slot without corrupting fee-payer slot", () => {
    const payer = deriveFreshWallet(TEST_ROOT, "solana", 99);
    const w = deriveFreshWallet(TEST_ROOT, "solana", 0);
    const payerPub = b58Decode(payer.address);
    const wPub = b58Decode(w.address);
    const systemProg = new Uint8Array(32);
    const recentBlockhash = new Uint8Array(32).fill(9);

    // Minimal v0 message: 0x80 | header(2 req sigs, 0 ro signed, 1 ro unsigned) | 3 keys | blockhash | 0 ixs | 0 ALTs
    const msg = concatBytes(
      new Uint8Array([0x80, 2, 0, 1, 3]),
      payerPub,
      wPub,
      systemProg,
      recentBlockhash,
      new Uint8Array([0, 0]),
    );
    const fakePayerSig = new Uint8Array(64).fill(0xaa);
    const blankWSig = new Uint8Array(64).fill(0x00);
    const wire = concatBytes(new Uint8Array([2]), fakePayerSig, blankWSig, msg);

    const signedB64 = signSolanaVersionedTx(toBase64(wire), w.address, w.privateKey);
    const outBytes = new Uint8Array(Buffer.from(signedB64, "base64"));
    expect(outBytes.subarray(1, 65)).toEqual(fakePayerSig);
    expect(ed25519.verify(outBytes.subarray(65, 129), msg, wPub)).toBe(true);
  });

  it("signs NEAR NEP-366 DelegateAction matching NEAR prefix hash", () => {
    const w = deriveFreshWallet(TEST_ROOT, "near", 0);
    const signed = signNearDelegateAction(
      {
        senderId: w.address,
        publicKey: w.publicKey,
        nonce: 100n,
        maxBlockHeight: 228_300_000n,
        receiverId: "nene-2250.meme-cooking.near",
        actions: [{ methodName: "ft_transfer_call", argsJson: '{"amount":"10"}', gas: 100_000_000_000_000n, deposit: 1n }],
      },
      w.privateKey,
    );
    const delBytes = new Uint8Array(Buffer.from(signed.delegateActionBase64, "base64"));
    const prefix = new Uint8Array(4);
    new DataView(prefix.buffer).setUint32(0, (1 << 30) + 366, true);
    const expectedHash = sha256(concatBytes(prefix, delBytes));
    const sigBytes = b58Decode(signed.signature.replace(/^ed25519:/, ""));
    expect(ed25519.verify(sigBytes, expectedHash, b58Decode(w.publicKey.replace(/^ed25519:/, "")))).toBe(true);
  });

  it("signs EIP-1559 EVM transaction cleanly with type 0x02 prefix", () => {
    const w = deriveFreshWallet(TEST_ROOT, "base", 0);
    const rawHex = signEvmTransaction(
      {
        chainId: 8453,
        nonce: 0,
        maxPriorityFeePerGas: 0n,
        maxFeePerGas: 20_000_000n,
        gasLimit: 250_000n,
        to: "0x0729e2a4716d9f7dd17858d5d504426d228697f7",
        value: 1_000_000_000_000_000n,
        data: "0x1234",
      },
      w.privateKey,
    );
    expect(rawHex.startsWith("0x02")).toBe(true);
    expect(rawHex.length).toBeGreaterThan(100);
    expect(secp256k1.getPublicKey(w.privateKey, false)).toHaveLength(65);
  });

  it("plans Stealth Split orders preserving exact sum across 2-5 odd slices", () => {
    const plan = planStealthSplit({ totalAmount: "3000001", minSplits: 3, maxSplits: 3, startWalletIndex: 5 });
    expect(plan.sliceCount).toBe(3);
    const sumAmt = plan.slices.reduce((acc, s) => acc + BigInt(s.amount), 0n);
    const sumBps = plan.slices.reduce((acc, s) => acc + s.weightBps, 0);
    expect(sumAmt).toBe(3_000_001n);
    expect(sumBps).toBe(10_000);
    expect(plan.slices.map((s) => s.walletIndex)).toEqual([5, 6, 7]);
    expect(plan.slices[0]!.delayMs).toBe(0);
    expect(plan.slices[1]!.delayMs).toBeGreaterThan(0);
    expect(plan.slices[2]!.delayMs).toBeGreaterThan(plan.slices[1]!.delayMs);
  });

  it("verifies TDX report_data binding and rejects off-market Solver quotes", async () => {
    const tlsHash = "deadbeef".repeat(8);
    const solverFarId = "a".repeat(64);
    const addrs = {
      near: "near.solver",
      solana: "11111111111111111111111111111111",
      base: "0x02151d84EF543e4EcEF117a1a17A7Eaa9b424f52",
      robinhood: "0x9D5c87e2Ea18F5F2C7Cf509FDced53DE5536AD77",
      bnb: "0x02151d84EF543e4EcEF117a1a17A7Eaa9b424f52",
    };
    const canonical = `near:${addrs.near}|solana:${addrs.solana}|base:${addrs.base}|robinhood:${addrs.robinhood}|bnb:${addrs.bnb}`;
    const reportDataHex = bytesToHex(sha256(concatBytes(utf8ToBytes(tlsHash), utf8ToBytes(solverFarId), utf8ToBytes(canonical))));
    const goodAtt = {
      mode: "phase2-intel-tdx" as const,
      teeVerified: true,
      measurementSha384: "meas1",
      reportDataHex,
      tlsPubkeySha256: tlsHash,
      solverFarId,
      chainAddresses: addrs,
      disclosure: "tdx",
    };
    expect(verifyTdxAttestation(goodAtt, ["meas1"]).ok).toBe(true);
    expect(verifyTdxAttestation({ ...goodAtt, measurementSha384: "evil" }, ["meas1"]).ok).toBe(false);

    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          quoteId: "q1",
          chain: "solana",
          side: "buy",
          tokenIn: "USDC",
          tokenOut: "MINT",
          solverFarId,
          solverChainAddress: addrs.solana,
          payAsset: "USDC",
          payAmount: "2000000",
          payAmountUsd: 2.0,
          expectedOut: "1000",
          minAmountOut: "950",
          expectedOutUsd: 1.5, // 25% below independent $2.00 oracle!
          solverSpreadBps: 25,
          builderFeeBps: 0,
          refundableOverhead: { nativeAmount: "0", nativeSymbol: "SOL", usdEstimate: 0.01, description: "ata" },
          gasIncluded: true,
          expiresAtMs: Date.now() + 15_000,
        }),
        { status: 200 },
      );
    const client = new BlindFillClient({
      solverUrl: "https://solver.local",
      maxPriceDeviationBps: 800,
      priceOracle: { getReferenceUsd: async (_c, tok) => (tok === "USDC" ? 2.0 : 1.5) },
      fetchFn: mockFetch,
    });
    await expect(
      client.quote({ chain: "solana", side: "buy", tokenIn: "USDC", tokenOut: "MINT", amountIn: "2000000", slippageBps: 300 }),
    ).rejects.toThrow(/deviated/);

    // Must fail closed if requireTeeAttestation=true without tdxQuoteVerifier callback
    const tdxNoVerifier = new BlindFillClient({ solverUrl: "https://solver.local", requireTeeAttestation: true, fetchFn: mockFetch });
    await expect(
      tdxNoVerifier.quote({ chain: "solana", side: "buy", tokenIn: "USDC", tokenOut: "MINT", amountIn: "2000000", slippageBps: 300 }),
    ).rejects.toThrow(/tdxQuoteVerifier/);
  });

  it("scans derived wallets directly via public RPC mock in Sovereign Exit", async () => {
    const target = deriveFreshWallet(TEST_ROOT, "base", 1).address;
    const mockFetch: typeof fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: unknown[] };
      if (body.method === "eth_getBalance" && String(body.params[0]).toLowerCase() === target.toLowerCase()) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x2710" }), { status: 200 });
      }
      if (body.method === "getBalance") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: 0 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x0" }), { status: 200 });
    };
    const report = await scanDerivedWallets(TEST_ROOT, { maxIndex: 2, fetchFn: mockFetch });
    expect(report.allDerivedCount).toBe(10);
    expect(report.nonZeroWallets.some((w) => w.address === target && w.nativeBalanceRaw === "10000")).toBe(true);
    expect(bytesToHex(keccak_256(new Uint8Array([1])))).toHaveLength(64);
  });

  it("passes depositMemo verbatim on FLEX_INPUT deposits and supports split withdraw helpers", async () => {
    const far = deriveFarAccount(TEST_ROOT);
    const mockFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;

      if (u.endsWith("/v0/tokens")) {
        return new Response(JSON.stringify([{ assetId: "nep141:xlm.omft.near", symbol: "XLM", decimals: 7, blockchain: "stellar" }]), { status: 200 });
      }
      if (u.endsWith("/v0/quote")) {
        const reqBody = body as { swapType?: string; depositType?: string; amount?: string };
        if (reqBody.depositType === "ORIGIN_CHAIN") {
          return new Response(
            JSON.stringify({
              quote: {
                depositAddress: "GABCDE12345STELLARADDR",
                depositMemo: "987654321",
                timeEstimate: 45,
                deadline: new Date(Date.now() + 1_800_000).toISOString(),
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            correlationId: "wcorr-1",
            quote: {
              depositAddress: "1click-withdraw-dep.near",
              amountIn: reqBody.amount,
              amountOut: "9950000",
              minAmountOut: "9900000",
              timeEstimate: 20,
              deadline: new Date(Date.now() + 900_000).toISOString(),
            },
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/v0/generate-intent")) {
        const payload = JSON.stringify({
          signer_id: far.account.accountId,
          verifying_contract: "intents.far",
          deadline: new Date(Date.now() + 600_000).toISOString(),
          nonce: "123456",
          intents: [{ intent: "transfer", receiver_id: "1click-withdraw-dep.near", tokens: { "nep141:usdc": "10000000" } }],
        });
        return new Response(JSON.stringify({ intent: { standard: "raw_ed25519", payload } }), { status: 200 });
      }
      if (u.endsWith("/v0/submit-intent")) {
        return new Response(JSON.stringify({ intentHash: "ih_withdraw_1" }), { status: 200 });
      }
      if (u.includes("/v0/status")) {
        return new Response(
          JSON.stringify({
            status: "SUCCESS",
            swapDetails: { intentHashes: ["ih_withdraw_1"], destinationChainTxHashes: [{ hash: "0xdest1" }] },
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const rail = new ConfidentialIntentsRail({ baseUrl: "https://solver.local/v1/rail", fetchFn: mockFetch });
    const tokens = await rail.getRailTokens();
    expect(tokens).toHaveLength(1);
    expect(tokens[0]!.symbol).toBe("XLM");

    const dep = await rail.getDepositInstructions({
      account: far.account,
      originAsset: "nep141:xlm.omft.near",
      destinationAsset: "nep141:usdc",
      amount: "0",
      swapType: "FLEX_INPUT",
      refundType: "CONFIDENTIAL_INTENTS",
    });
    expect(dep.depositAddress).toBe("GABCDE12345STELLARADDR");
    expect(dep.depositMemo).toBe("987654321");

    const prepared = await rail.prepareWithdraw({
      from: far.account,
      originAsset: "nep141:usdc",
      destinationAsset: "nep141:base-usdc",
      amount: "10000000",
      recipientAddress: "0x1111111111111111111111111111111111111111",
    });
    expect(prepared.depositAddress).toBe("1click-withdraw-dep.near");
    const signed = far.signRawPayload(prepared.payload);
    const sub = await rail.submitWithdraw(signed);
    expect(sub.intentHash).toBe("ih_withdraw_1");
    const st = await rail.getRailStatus(prepared.depositAddress);
    expect(st.status).toBe("SUCCESS");
    expect(st.destinationTxHashes).toEqual(["0xdest1"]);
  });

  it("rejects payTotal quotes exceeding requested payTotal and streams SSE fill events cleanly", async () => {
    const encoder = new TextEncoder();
    const mockFetch: typeof fetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/v1/quote")) {
        return new Response(
          JSON.stringify({
            quoteId: "q_over",
            chain: "solana",
            side: "buy",
            tokenIn: "USDC",
            tokenOut: "MINT",
            solverFarId: "a".repeat(64),
            solverChainAddress: "11111111111111111111111111111111",
            payAsset: "USDC",
            payAmount: "25000001",
            payAmountUsd: 25.000001,
            expectedOut: "1000",
            minAmountOut: "950",
            expectedOutUsd: 24.5,
            solverSpreadBps: 150,
            builderFeeBps: 0,
            refundableOverhead: { nativeAmount: "0", nativeSymbol: "SOL", usdEstimate: 0.01, description: "ata" },
            gasIncluded: true,
            expiresAtMs: Date.now() + 15_000,
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/v1/fills/q1/events")) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ state: "INTENT_SUBMITTED", at: 1 })}\n\n`));
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ state: "BUY_BROADCAST", txHash: "0xabc", at: 2 })}\n\n`));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (u.endsWith("/v1/fills/q1")) {
        return new Response(
          JSON.stringify({ quoteId: "q1", state: "BUY_BROADCAST", events: [{ state: "BUY_BROADCAST", txHash: "0xabc", at: 2 }], updatedAtMs: 2 }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const client = new BlindFillClient({ solverUrl: "https://solver.local", betaToken: "btok", fetchFn: mockFetch });
    await expect(
      client.quote({ chain: "solana", side: "buy", tokenIn: "USDC", tokenOut: "MINT", payTotal: "25000000", slippageBps: 300 }),
    ).rejects.toThrow(/exceeds requested payTotal/);

    const events: string[] = [];
    await client.subscribeFillEvents("q1", (ev) => events.push(ev.state));
    expect(events).toEqual(["INTENT_SUBMITTED", "BUY_BROADCAST"]);
    const snap = await client.getFillStatus("q1");
    expect(snap.state).toBe("BUY_BROADCAST");
  });

  it("scans token-only zero-gas wallets across Solana, EVM, and NEAR via rpcProxyBaseUrl using real getTokenAccountsByOwner", async () => {
    const solW = deriveFreshWallet(TEST_ROOT, "solana", 0).address;
    const baseW = deriveFreshWallet(TEST_ROOT, "base", 1).address;
    const nearW = deriveFreshWallet(TEST_ROOT, "near", 0).address;
    const seenUrls: string[] = [];

    const mockFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      seenUrls.push(u);
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: unknown };
      if (u.endsWith("/solana") && body.method === "getParsedTokenAccountsByOwner") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } }),
          { status: 200 },
        );
      }
      if (u.endsWith("/solana") && body.method === "getTokenAccountsByOwner") {
        const [owner, filter, cfg] = body.params as [string, { programId?: string }, { encoding?: string }];
        expect(cfg?.encoding).toBe("jsonParsed");
        if (owner === solW && filter?.programId === "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: { value: [{ account: { data: { parsed: { info: { mint: "BONKMINT", tokenAmount: { amount: "555000" } } } } } }] },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: [] } }), { status: 200 });
      }
      if (u.endsWith("/base") && body.method === "eth_call") {
        const [callObj] = body.params as [{ to: string; data: string }];
        if (callObj.data.toLowerCase().endsWith(baseW.slice(2).toLowerCase())) {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x00000000000000000000000000000000000000000000000000000000000f4240" }), { status: 200 });
        }
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x0" }), { status: 200 });
      }
      if (u.endsWith("/near") && body.method === "query") {
        const params = body.params as { request_type: string; method_name?: string; args_base64?: string };
        if (params.request_type === "call_function" && params.method_name === "ft_balance_of") {
          const decoded = JSON.parse(Buffer.from(params.args_base64 ?? "", "base64").toString("utf8")) as { account_id: string };
          if (decoded.account_id === nearW) {
            return new Response(
              JSON.stringify({ jsonrpc: "2.0", id: 1, result: { result: [...Buffer.from(JSON.stringify("77777"))] } }),
              { status: 200 },
            );
          }
        }
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { amount: "0" } }), { status: 200 });
      }
      if (body.method === "getBalance") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: 0 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x0" }), { status: 200 });
    };

    const report = await scanDerivedWallets(TEST_ROOT, {
      maxIndex: 2,
      chains: ["solana", "base", "near"],
      rpcProxyBaseUrl: "https://solver.local/v1/rpc-proxy",
      headers: { "x-beta-token": "btok" },
      knownTokens: {
        base: ["0x0000000000000000000000000000000000001234"],
        near: ["token.rhealab.near"],
      },
      fetchFn: mockFetch,
    });

    expect(seenUrls.every((u) => u.startsWith("https://solver.local/v1/rpc-proxy/"))).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.nonZeroWallets.find((w) => w.chain === "solana" && w.address === solW)?.tokenBalances).toEqual([
      { tokenAddress: "BONKMINT", balanceRaw: "555000" },
    ]);
    expect(report.nonZeroWallets.find((w) => w.chain === "base" && w.address === baseW)?.tokenBalances).toEqual([
      { tokenAddress: "0x0000000000000000000000000000000000001234", balanceRaw: "1000000" },
    ]);
    expect(report.nonZeroWallets.find((w) => w.chain === "near" && w.address === nearW)?.tokenBalances).toEqual([
      { tokenAddress: "token.rhealab.near", balanceRaw: "77777" },
    ]);
  });

  it("reports RPC scan errors explicitly instead of silently returning zero balances", async () => {
    const mockFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string };
      if (u.endsWith("/solana") && body.method === "getTokenAccountsByOwner") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32005, message: "RPC rate limit" } }), {
          status: 200,
        });
      }
      if (u.endsWith("/solana") && body.method === "getBalance") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: 0 } }), { status: 200 });
      }
      if (u.endsWith("/near")) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: { cause: { name: "UNKNOWN_ACCOUNT" }, message: "account does not exist" },
          }),
          { status: 200 },
        );
      }
      return new Response("upstream down", { status: 503 });
    };

    const report = await scanDerivedWallets(TEST_ROOT, {
      maxIndex: 1,
      chains: ["solana", "near"],
      rpcProxyBaseUrl: "https://solver.local/v1/rpc-proxy",
      fetchFn: mockFetch,
    });

    expect(report.nonZeroWallets).toEqual([]);
    // Solana token RPC error MUST be surfaced, while NEAR UNKNOWN_ACCOUNT is cleanly treated as empty (no error)
    expect(report.errors.some((e) => e.chain === "solana" && e.kind === "tokens" && /RPC rate limit/.test(e.error))).toBe(true);
    expect(report.errors.some((e) => e.chain === "near")).toBe(false);
  });

  it("enforces depositMode=MEMO, fail-closes missing memo, and forwards depositMemo on /v0/status", async () => {
    const far = deriveFarAccount(TEST_ROOT);
    const seenQuoteBodies: Array<Record<string, unknown>> = [];
    const seenStatusUrls: string[] = [];
    let omitMemo = false;

    const mockFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith("/v0/quote")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        seenQuoteBodies.push(body);
        return new Response(
          JSON.stringify({
            correlationId: "corr-memo",
            quote: {
              depositAddress: "GXRP_SHARED_ADDR",
              ...(omitMemo ? {} : { depositMemo: "TAG-9001" }),
              amountIn: "1000000",
              amountOut: "990000",
              minAmountOut: "980000",
              timeEstimate: 20,
              deadline: new Date(Date.now() + 600_000).toISOString(),
            },
          }),
          { status: 200 },
        );
      }
      if (u.includes("/v0/status")) {
        seenStatusUrls.push(u);
        return new Response(JSON.stringify({ status: "SUCCESS" }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const rail = new ConfidentialIntentsRail({ baseUrl: "https://solver.local/v1/rail", fetchFn: mockFetch });
    const dep = await rail.getDepositInstructions({
      account: far.account,
      originAsset: "nep141:xrp.omft.near",
      destinationAsset: "nep141:usdc",
      amount: "1000000",
      refundTo: "rRefundAddr",
    });
    expect(seenQuoteBodies[0]?.depositMode).toBe("MEMO");
    expect(dep.depositMemo).toBe("TAG-9001");

    await rail.getRailStatus("GXRP_SHARED_ADDR", "TAG-9001");
    await rail.waitForStatus("GXRP_SHARED_ADDR", 5_000, "TAG-9001");
    expect(seenStatusUrls).toHaveLength(2);
    for (const stUrl of seenStatusUrls) {
      const parsed = new URL(stUrl);
      expect(parsed.searchParams.get("depositAddress")).toBe("GXRP_SHARED_ADDR");
      expect(parsed.searchParams.get("depositMemo")).toBe("TAG-9001");
    }

    // Fail closed if upstream omits depositMemo on a memo-required chain
    omitMemo = true;
    await expect(
      rail.getDepositInstructions({
        account: far.account,
        originAsset: "nep141:ton.omft.near",
        destinationAsset: "nep141:usdc",
        amount: "1000000",
        refundTo: "EQRefundAddr",
      }),
    ).rejects.toThrow(/did not return.*depositMemo/i);
  });
});
