import { ed25519 } from "@noble/curves/ed25519.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { describe, expect, it } from "vitest";
import {
  BlindFillClient,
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
});
