import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";

const CLI_PATH = join(import.meta.dirname, "try-invite.mjs");
const SDK_DIST_PATH = join(import.meta.dirname, "..", "packages", "sdk", "dist", "index.mjs");
const FAR_USDC = "nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";
const PINNED_TDX_MRTD =
  "2a674327c50218dba880066b349b8d559d749ed68dce33fd651c184a877d084b07a9e583767a7ad5da13ed91deec2b70";
const SOLVER_FAR_ID = "2d39fe24bd5939b81ca7d4e290bc5ec842f175698c5aa1be965180e884281a70";
const MOCK_CHAIN_ADDRS = {
  near: "87ea8fb0343f98d7ef9bd08bcd4e241c8b15821b46a91788b24c5f3ea12a6b6c",
  solana: "GLWAiWU726MQPCFGwZjFFGT2qADL39Wj2LJh6sSyBt6u",
  base: "0x02151d84EF543e4EcEF117a1a17A7Eaa9b424f52",
  robinhood: "0x9D5c87e2Ea18F5F2C7Cf509FDced53DE5536AD77",
};

const INVITE_CODE = "test-invite-secret-9942";
const SESSION_TOKEN = "sess_secret_token_a1b2c3d4e5f60718293a";
const LEGACY_ROOT_HEX = "9f".repeat(32);
const JUP_MINT = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
const AERO_ADDR = "0x940181a94a35a4569e4529a3cdfb74e38fd98631";
const RELAY_ROUTER = "0x5567954cd026cebfe486062cb75848e0f1c12e58";
const ROGUE_ADDR = "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
const RHEA_ADDR = "token.rhealab.near";

function runCli(args, envOverrides = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, ...envOverrides };
    if (!("BLINDFILL_INVITE_CODE" in envOverrides)) {
      delete env.BLINDFILL_INVITE_CODE;
    }
    if (!("BLINDFILL_DEMO_ROOT" in envOverrides)) {
      delete env.BLINDFILL_DEMO_ROOT;
    }
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

async function readBodyJson(req) {
  const chunks = [];
  for await (const ch of req) chunks.push(ch);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

function encodeApproveCalldata(spenderHex, amountBigInt) {
  const spenderPadded = spenderHex.replace(/^0x/i, "").toLowerCase().padStart(64, "0");
  const amtPadded = amountBigInt.toString(16).padStart(64, "0");
  return `0x095ea7b3${spenderPadded}${amtPadded}`;
}

function buildMockSolanaV0TxBase64(b58Decode, payerAddr, walletAddr, opts = {}) {
  const payerPub = b58Decode(payerAddr);
  const wPub = b58Decode(walletAddr);
  const systemProg = new Uint8Array(32); // 11111111111111111111111111111111
  const recentBlockhash = new Uint8Array(32).fill(7);

  let ixBytes = Buffer.from([0]); // 0 instructions
  if (opts.drainWalletSol) {
    // SystemProgram::Transfer (disc = 2) from wallet W (index 1) -> payer (index 0) for 5_000_000 lamports
    const data = Buffer.alloc(12);
    data.writeUInt32LE(2, 0);
    data.writeBigUInt64LE(5_000_000n, 4);
    ixBytes = Buffer.concat([
      Buffer.from([1]), // 1 instruction
      Buffer.from([2]), // programIdIndex = 2 (SystemProgram)
      Buffer.from([2, 1, 0]), // 2 accounts: from=1 (W), to=0
      Buffer.from([data.length]),
      data,
    ]);
  }

  // Minimal v0 message: 0x80 | header(2 req sigs, 0 ro signed, 1 ro unsigned) | 3 keys | blockhash | ixs | 0 ALTs
  const msg = Buffer.concat([
    Buffer.from([0x80, 2, 0, 1, 3]),
    Buffer.from(payerPub),
    Buffer.from(wPub),
    Buffer.from(systemProg),
    Buffer.from(recentBlockhash),
    ixBytes,
    Buffer.from([0]), // 0 address table lookups
  ]);
  const payerSig = Buffer.alloc(64, 0xaa);
  const blankWalletSig = Buffer.alloc(64, 0x00);
  const wire = Buffer.concat([Buffer.from([2]), payerSig, blankWalletSig, msg]);
  return wire.toString("base64");
}

function buildTdxAttestation({ tlsPubkeySha256, mrtd = PINNED_TDX_MRTD, chainAddresses = MOCK_CHAIN_ADDRS, solverFarId = SOLVER_FAR_ID }) {
  const canonicalAddrs = `near:${chainAddresses.near ?? ""}|solana:${chainAddresses.solana ?? ""}|base:${chainAddresses.base ?? ""}|robinhood:${chainAddresses.robinhood ?? ""}`;
  const digest = createHash("sha256")
    .update(tlsPubkeySha256, "utf8")
    .update(solverFarId, "utf8")
    .update(canonicalAddrs, "utf8")
    .digest("hex");
  return {
    mode: "phase2-intel-tdx",
    teeVerified: true,
    measurementSha384: mrtd,
    reportDataHex: `${digest}${"00".repeat(32)}`,
    tlsPubkeySha256,
    rawQuoteHex: "ab".repeat(5010),
    appId: "61efc8efa1af05aded750b9ad0f7ca27e4601a3d",
    composeHash: "7f65bf4a01c481c4d9b6ead187558426aa8a2c76f1eae176752d8f0285b73ba2",
    verificationUrl: "https://trust.phala.com/app/61efc8efa1af05aded750b9ad0f7ca27e4601a3d",
    solverFarId,
    chainAddresses,
    disclosure: "mock tdx",
  };
}

function createEphemeralTlsCert(dir) {
  const keyPath = join(dir, "server.key");
  const certPath = join(dir, "server.crt");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1,DNS:localhost",
    ],
    { stdio: "ignore" },
  );
  const keyPem = readFileSync(keyPath, "utf8");
  const certPem = readFileSync(certPath, "utf8");
  const cert = new X509Certificate(certPem);
  const spkiDer = cert.publicKey.export({ type: "spki", format: "der" });
  const spkiSha256 = createHash("sha256").update(spkiDer).digest("hex");
  return { keyPath, certPath, keyPem, certPem, spkiSha256 };
}

function createMockHandler(sdk, state, certSpkiSha256) {
  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    state.calls.push(`${req.method} ${path}`);

    const send = (status, body) => {
      const payload = JSON.stringify(body);
      res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
      });
      res.end(payload);
    };

    try {
      if (req.method === "GET" && path === "/v1/attestation") {
        if (state.attestationMode === "valid-tdx") {
          send(200, buildTdxAttestation({ tlsPubkeySha256: certSpkiSha256 }));
          return;
        }
        if (state.attestationMode === "tdx-tls-mismatch") {
          send(200, buildTdxAttestation({ tlsPubkeySha256: "ff".repeat(32) }));
          return;
        }
        if (state.attestationMode === "tdx-missing-chain-addr") {
          send(
            200,
            buildTdxAttestation({
              tlsPubkeySha256: certSpkiSha256,
              chainAddresses: { ...MOCK_CHAIN_ADDRS, solana: "" },
            }),
          );
          return;
        }
        if (state.attestationMode === "bad-mrtd") {
          send(200, buildTdxAttestation({ tlsPubkeySha256: certSpkiSha256, mrtd: "00".repeat(48) }));
          return;
        }
        send(200, {
          mode: "phase1-non-tee",
          teeVerified: false,
          measurementSha384: null,
          reportDataHex: null,
          tlsPubkeySha256: null,
          solverFarId: SOLVER_FAR_ID,
          chainAddresses: MOCK_CHAIN_ADDRS,
          disclosure: "mock non-tee",
        });
        return;
      }

      if (req.method === "POST" && path === "/v1/demo/login") {
        const body = await readBodyJson(req);
        if (body.inviteCode !== INVITE_CODE) {
          send(400, { error: state.objectError ? { code: "BAD_CODE", detail: "Invalid invite" } : "Invalid invite password" });
          return;
        }
        if (state.legacyRootHex) {
          const legacyFar = sdk.deriveFarAccount(new Uint8Array(Buffer.from(state.legacyRootHex, "hex")));
          state.sessions.set(SESSION_TOKEN, { farAccountId: legacyFar.account.accountId });
          send(200, {
            sessionToken: SESSION_TOKEN,
            inviteId: "invite-legacy-mock",
            disposableRootHex: state.legacyRootHex,
            farAccountId: legacyFar.account.accountId,
            budgetCapUsd: 10,
            maxSwapUsd: 5,
            remainingUsd: 6,
            fundedNote: "existing-session",
          });
          return;
        }
        const clientId = String(body.clientFarAccountId ?? "").toLowerCase();
        if (!state.boundFarAccountId) {
          state.boundFarAccountId = clientId;
        }
        const isBoundMatch = clientId === state.boundFarAccountId.toLowerCase();
        const sessionToken = isBoundMatch ? SESSION_TOKEN : `${SESSION_TOKEN}_unbound_${clientId.slice(0, 8)}`;
        state.sessions.set(sessionToken, { farAccountId: clientId });
        send(200, {
          sessionToken,
          inviteId: "invite-1-mock",
          disposableRootHex: "",
          farAccountId: clientId,
          boundFarAccountId: state.boundFarAccountId,
          budgetCapUsd: 10,
          maxSwapUsd: 5,
          remainingUsd: isBoundMatch ? 6 : 0,
          fundedNote: isBoundMatch ? "funded-$4.00" : "invite-already-bound",
        });
        return;
      }

      if (req.method === "POST" && path === "/v1/rpc-proxy/near") {
        const saltBytes = Array.from(Buffer.from(JSON.stringify("252812b3"), "utf8"));
        send(200, { jsonrpc: "2.0", id: 1, result: { result: saltBytes } });
        return;
      }

      if (req.method === "POST" && path === "/v1/rail/v0/auth/authenticate") {
        send(200, { accessToken: "mock_far_jwt_token" });
        return;
      }

      if (req.method === "GET" && path === "/v1/rail/v0/account/balances") {
        send(200, {
          balances: [{ tokenId: FAR_USDC, available: state.balanceUnits.toString(), source: "private" }],
        });
        return;
      }

      if (req.method === "GET" && path === "/v1/tokens") {
        send(200, {
          tokens: [
            {
              chain: "solana",
              address: JUP_MINT,
              symbol: "JUP",
              name: "Jupiter",
              decimals: 6,
              priceUsd: 0.5,
              liquidityUsd: 10_000_000,
              venue: "Jupiter",
              verifiedPool: true,
            },
            {
              chain: "base",
              address: AERO_ADDR,
              symbol: "AERO",
              name: "Aerodrome",
              decimals: 18,
              priceUsd: 1.0,
              liquidityUsd: 5_000_000,
              venue: "Aerodrome",
              verifiedPool: true,
            },
            {
              chain: "near",
              address: RHEA_ADDR,
              symbol: "RHEA",
              name: "Rhea Finance",
              decimals: 18,
              priceUsd: 0.25,
              liquidityUsd: 2_000_000,
              venue: "Rhea",
              verifiedPool: true,
            },
          ],
        });
        return;
      }

      if (req.method === "POST" && path === "/v1/quote") {
        const sess = state.sessions.get(req.headers["x-demo-token"]);
        if (!sess) {
          send(401, { error: "Valid demo session required" });
          return;
        }
        const body = await readBodyJson(req);
        const amountIn = BigInt(body.amountIn);
        // If inflatedPayAmount is enabled, server lies in payAmountUsd ($1.02) while asking for 3_500_000 raw units!
        const payAmount = state.inflatedPayAmount ? amountIn * 3n + 500_000n : amountIn + 25_000n;
        const depositAddress = "d".repeat(64);
        // Mirror live solver server.ts: expectedUserFarId = sess?.farAccountId ?? body.userFarId
        const expectedSignerId = sess.farAccountId || body.userFarId;
        const unsignedPaymentPayload = JSON.stringify({
          signer_id: expectedSignerId,
          verifying_contract: "intents.far",
          deadline: new Date(Date.now() + 600_000).toISOString(),
          nonce: sdk.buildVersionedNonce("252812b3", Date.now() + 600_000),
          intents: [
            {
              intent: "transfer",
              receiver_id: depositAddress,
              tokens: { [FAR_USDC]: payAmount.toString() },
            },
          ],
        });
        const quote = {
          quoteId: `q_mock_${body.chain}_01`,
          chain: body.chain,
          side: "buy",
          tokenIn: body.tokenIn,
          tokenOut: body.tokenOut,
          solverFarId: SOLVER_FAR_ID,
          solverChainAddress: MOCK_CHAIN_ADDRS[body.chain],
          payAsset: FAR_USDC,
          payAmount: payAmount.toString(),
          payAmountUsd: state.inflatedPayAmount ? 1.02 : Number(payAmount) / 1_000_000,
          depositAddress,
          unsignedPaymentPayload,
          expectedOut: "2000000",
          minAmountOut: "1940000",
          expectedOutUsd: Number(amountIn) / 1_000_000,
          solverSpreadBps: 25,
          builderFeeBps: 0,
          refundableOverhead: {
            nativeAmount: "2039280",
            nativeSymbol: "SOL",
            usdEstimate: 0.02,
            description: "overhead",
          },
          gasIncluded: true,
          expiresAtMs: Date.now() + 15_000,
          demoCapped: true,
        };
        state.lastBuyQuote = quote;
        send(200, quote);
        return;
      }

      if (req.method === "POST" && path === "/v1/fill") {
        if (!state.sessions.has(req.headers["x-demo-token"])) {
          send(401, { error: "Valid demo session required" });
          return;
        }
        const body = await readBodyJson(req);
        if (!state.lastBuyQuote || body.quoteId !== state.lastBuyQuote.quoteId) {
          send(400, { error: "Unknown quoteId" });
          return;
        }
        if (
          body.signedPaymentIntent?.standard !== "raw_ed25519" ||
          body.signedPaymentIntent?.payload !== state.lastBuyQuote.unsignedPaymentPayload
        ) {
          send(400, { error: "Invalid signedPaymentIntent" });
          return;
        }
        state.balanceUnits -= BigInt(state.lastBuyQuote.payAmount);
        send(200, {
          fillId: `fill_mock_${state.lastBuyQuote.chain}_01`,
          status: "FILLED",
          chain: state.lastBuyQuote.chain,
          txHash: `mockBuyTx_${state.lastBuyQuote.chain}_1111111111111111`,
          explorerUrl: `https://explorer.example/tx/mockBuyTx_${state.lastBuyQuote.chain}`,
          deliveredAmount: "2000000",
          settlementMs: 420,
          solverChainAddress: MOCK_CHAIN_ADDRS[state.lastBuyQuote.chain],
          recipientW: body.recipientW,
          traceSteps: [
            { step: "far-finality", label: "intents.far finality", ms: 210 },
            { step: "dex-fill", label: "DEX swap -> W", ms: 210 },
          ],
        });
        return;
      }

      if (req.method === "POST" && path === "/v1/sell-prepare") {
        if (!state.sessions.has(req.headers["x-demo-token"])) {
          send(401, { error: "Valid demo session required" });
          return;
        }
        const body = await readBodyJson(req);
        let signingPayload;
        if (body.chain === "solana") {
          const payer =
            state.maliciousSellMode === "sol-rogue-payer"
              ? "So11111111111111111111111111111111111111112"
              : MOCK_CHAIN_ADDRS.solana;
          signingPayload = {
            kind: "solana-vtx",
            txBase64: buildMockSolanaV0TxBase64(sdk.b58Decode, payer, body.walletAddressW, {
              drainWalletSol: state.maliciousSellMode === "sol-drain-w",
            }),
          };
        } else if (body.chain === "near") {
          const badAmount = state.maliciousSellMode === "near-bad-amount";
          const badRouter = state.maliciousSellMode === "near-bad-router";
          signingPayload = {
            kind: "near-delegate",
            receiverId: body.tokenAddress,
            nonce: "100",
            maxBlockHeight: "230000000",
            actions: [
              {
                methodName: "ft_transfer_call",
                argsJson: JSON.stringify({
                  receiver_id: badRouter ? "evil.near" : "v2.ref-finance.near",
                  amount: badAmount ? "999999999" : body.amountIn,
                  msg: JSON.stringify({ actions: [], swap_out_recipient: MOCK_CHAIN_ADDRS.near }),
                }),
                gas: "100000000000000",
                deposit: "1",
              },
            ],
          };
        } else {
          const swapTo = state.maliciousSellMode === "evm-rogue-to" ? ROGUE_ADDR : RELAY_ROUTER;
          const swapVal = state.maliciousSellMode === "evm-nonzero-value" ? "1000000000000000" : "0";
          const approveAmt =
            state.maliciousSellMode === "evm-excess-approve"
              ? BigInt(body.amountIn) + 1n
              : BigInt(body.amountIn);
          signingPayload = {
            kind: "evm-steps",
            chainId: body.chain === "base" ? 8453 : 4663,
            steps: [
              {
                stepId: "approve",
                to: AERO_ADDR,
                value: "0",
                data: encodeApproveCalldata(RELAY_ROUTER, approveAmt),
                nonce: 0,
                gasLimit: "65000",
                maxFeePerGas: "20000000",
                maxPriorityFeePerGas: "1000000",
              },
              {
                stepId: "swap",
                to: swapTo,
                value: swapVal,
                data: "0xf9e4bab400000000",
                nonce: 1,
                gasLimit: "250000",
                maxFeePerGas: "20000000",
                maxPriorityFeePerGas: "1000000",
              },
            ],
          };
        }
        const prep = {
          quoteId: `sq_mock_${body.chain}_01`,
          chain: body.chain,
          expectedOut: "990000",
          minAmountOut: "940000",
          expectedOutUsd: 0.99,
          solverChainAddress: MOCK_CHAIN_ADDRS[body.chain],
          expiresAtMs: Date.now() + 20_000,
          signingPayload,
        };
        state.lastSellQuote = { ...prep, walletAddressW: body.walletAddressW };
        send(200, prep);
        return;
      }

      if (req.method === "POST" && path === "/v1/sell-submit") {
        if (!state.sessions.has(req.headers["x-demo-token"])) {
          send(401, { error: "Valid demo session required" });
          return;
        }
        const body = await readBodyJson(req);
        if (!state.lastSellQuote || body.quoteId !== state.lastSellQuote.quoteId) {
          send(400, { error: "Unknown sell quoteId" });
          return;
        }
        if (body.chain === "solana") {
          if (body.signedPayload?.kind !== "solana-vtx") {
            send(400, { error: "Expected solana-vtx signedPayload" });
            return;
          }
          const signedWire = Buffer.from(body.signedPayload.signedTxBase64, "base64");
          const payerSig = signedWire.subarray(1, 65);
          const walletSig = signedWire.subarray(65, 129);
          if (!payerSig.every((b) => b === 0xaa) || walletSig.every((b) => b === 0x00)) {
            send(400, { error: "Invalid co-signed Solana transaction slots" });
            return;
          }
        } else if (body.chain === "near") {
          if (
            body.signedPayload?.kind !== "near-delegate" ||
            !body.signedPayload.signature?.startsWith("ed25519:") ||
            !body.signedPayload.delegateActionBase64
          ) {
            send(400, { error: "Invalid near-delegate signedPayload" });
            return;
          }
        } else {
          if (
            body.signedPayload?.kind !== "evm-steps" ||
            !Array.isArray(body.signedPayload.signedTxsHex) ||
            body.signedPayload.signedTxsHex.length !== 2 ||
            !body.signedPayload.signedTxsHex.every((h) => h.startsWith("0x02"))
          ) {
            send(400, { error: "Invalid evm-steps signedPayload" });
            return;
          }
        }
        state.balanceUnits += 990_000n;
        send(200, {
          fillId: `sell_mock_${body.chain}_01`,
          status: "FILLED",
          chain: body.chain,
          txHash: `mockSellTx_${body.chain}_2222222222222222`,
          explorerUrl: `https://explorer.example/tx/mockSellTx_${body.chain}`,
          deliveredAmount: "990000",
          settlementMs: 390,
          solverChainAddress: MOCK_CHAIN_ADDRS[body.chain],
          recipientW: body.walletAddressW,
          creditedIntentHash: "intent_credit_mock_01",
          creditedUsd: 0.99,
          traceSteps: [
            { step: "dex-sell", label: "Sold 100% from W -> Solver float", ms: 200 },
            { step: "far-credit", label: "Private intents.far balance credited", ms: 190 },
          ],
        });
        return;
      }

      send(404, { error: `Unhandled route ${req.method} ${path}` });
    } catch (err) {
      send(500, { error: err instanceof Error ? err.message : String(err) });
    }
  };
}

async function startMockServers(sdk, certDir) {
  const cert = createEphemeralTlsCert(certDir);
  const state = {
    attestationMode: "non-tee",
    legacyRootHex: "",
    boundFarAccountId: null,
    inflatedPayAmount: false,
    maliciousSellMode: null,
    objectError: false,
    balanceUnits: 4_000_000n,
    sessions: new Map(),
    calls: [],
    lastBuyQuote: null,
    lastSellQuote: null,
  };
  const handler = createMockHandler(sdk, state, cert.spkiSha256);

  const httpServer = createHttpServer(handler);
  const httpsServer = createHttpsServer({ key: cert.keyPem, cert: cert.certPem }, handler);

  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  await new Promise((resolve) => httpsServer.listen(0, "127.0.0.1", resolve));

  return {
    httpServer,
    httpsServer,
    httpUrl: `http://127.0.0.1:${httpServer.address().port}`,
    httpsUrl: `https://127.0.0.1:${httpsServer.address().port}`,
    certPath: cert.certPath,
    certSpkiSha256: cert.spkiSha256,
    state,
    reset() {
      state.attestationMode = "non-tee";
      state.legacyRootHex = "";
      state.boundFarAccountId = null;
      state.inflatedPayAmount = false;
      state.maliciousSellMode = null;
      state.objectError = false;
      state.balanceUnits = 4_000_000n;
      state.sessions.clear();
      state.calls.length = 0;
      state.lastBuyQuote = null;
      state.lastSellQuote = null;
    },
    async close() {
      await Promise.all([
        new Promise((resolve) => httpServer.close(resolve)),
        new Promise((resolve) => httpsServer.close(resolve)),
      ]);
    },
  };
}

describe("scripts/try-invite.mjs CLI", () => {
  let sdk;
  let mock;
  let tmpRoot;

  before(async () => {
    sdk = await import(pathToFileURL(SDK_DIST_PATH).href);
    tmpRoot = mkdtempSync(join(tmpdir(), "blindfill-cli-test-"));
    mock = await startMockServers(sdk, tmpRoot);
  });

  after(async () => {
    await mock.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("(a) --dry --json --allow-non-tee succeeds, persists 0600 device key, and leaks zero secrets", async () => {
    mock.reset();
    const keyDir = join(tmpRoot, "dry-keys");
    const res = await runCli([
      "--code",
      INVITE_CODE,
      "--solver",
      mock.httpUrl,
      "--key-dir",
      keyDir,
      "--dry",
      "--json",
      "--allow-non-tee",
    ]);

    assert.equal(res.code, 0, `expected exit 0, stderr=${res.stderr}`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.chain, "solana");
    assert.equal(parsed.token.symbol, "JUP");
    assert.equal(parsed.quote.payloadVerified, true);
    assert.equal(parsed.balanceUsd, 4);
    assert.equal(parsed.walletIndex, 0);
    assert.equal(parsed.attestation.mode, "phase1-non-tee");
    assert.equal(parsed.attestation.tlsCertMatchesReportData, false);

    const hash12 = createHash("sha256").update(INVITE_CODE).digest("hex").slice(0, 12);
    const expectedKeyFile = join(keyDir, `invite-${hash12}.json`);
    assert.equal(parsed.keyFile, expectedKeyFile);

    const dirMode = statSync(keyDir).mode & 0o777;
    const fileMode = statSync(expectedKeyFile).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(fileMode, 0o600);

    const saved = JSON.parse(readFileSync(expectedKeyFile, "utf8"));
    assert.match(saved.deviceRootHex, /^[0-9a-f]{64}$/);
    assert.equal(saved.walletIndex, 0);

    const combinedOutput = `${res.stdout}\n${res.stderr}`;
    assert.equal(combinedOutput.includes(saved.deviceRootHex), false, "must never leak deviceRootHex");
    assert.equal(combinedOutput.includes(SESSION_TOKEN), false, "must never leak sessionToken");
    assert.equal(combinedOutput.includes(INVITE_CODE), false, "must never leak inviteCode");

    assert.equal(mock.state.calls.includes("POST /v1/fill"), false, "--dry must not call /v1/fill");
  });

  it("(b) re-running with the same invite reuses the exact persisted farAccountId", async () => {
    mock.reset();
    const keyDir = join(tmpRoot, "reuse-keys");
    const first = await runCli([
      "--code",
      INVITE_CODE,
      "--solver",
      mock.httpUrl,
      "--key-dir",
      keyDir,
      "--dry",
      "--json",
      "--allow-non-tee",
    ]);
    assert.equal(first.code, 0, first.stderr);
    const out1 = JSON.parse(first.stdout);
    const saved1 = JSON.parse(readFileSync(out1.keyFile, "utf8"));

    const second = await runCli([
      "--code",
      INVITE_CODE,
      "--solver",
      mock.httpUrl,
      "--key-dir",
      keyDir,
      "--dry",
      "--json",
      "--allow-non-tee",
    ]);
    assert.equal(second.code, 0, second.stderr);
    const out2 = JSON.parse(second.stdout);
    const saved2 = JSON.parse(readFileSync(out2.keyFile, "utf8"));

    assert.equal(out2.farAccountId, out1.farAccountId);
    assert.equal(saved2.deviceRootHex, saved1.deviceRootHex);
    assert.equal(out2.keyFile, out1.keyFile);
  });

  it("(c) full buy + sell round-trip passes strict exit verification on Solana, Base EVM, and NEAR", async () => {
    mock.reset();
    const keyDir = join(tmpRoot, "roundtrip-keys");
    const chains = [
      { chain: "solana", symbol: "JUP", expectedIdx: 1 },
      { chain: "base", symbol: "AERO", expectedIdx: 2 },
      { chain: "near", symbol: "RHEA", expectedIdx: 3 },
    ];

    for (const tc of chains) {
      const res = await runCli([
        "--code",
        INVITE_CODE,
        "--chain",
        tc.chain,
        "--solver",
        mock.httpUrl,
        "--key-dir",
        keyDir,
        "--usd",
        "1",
        "--json",
        "--allow-non-tee",
      ]);

      assert.equal(res.code, 0, `${tc.chain}: stdout=${res.stdout} stderr=${res.stderr}`);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.dryRun, false);
      assert.equal(parsed.buyOnly, false);
      assert.equal(parsed.token.symbol, tc.symbol);
      assert.equal(parsed.buy.status, "FILLED");
      assert.equal(parsed.sell.status, "FILLED");
      assert.equal(parsed.sell.creditedUsd, 0.99);
      assert.equal(parsed.sell.walletW, parsed.buy.walletW);
      assert.equal(parsed.walletIndex, tc.expectedIdx);

      const saved = JSON.parse(readFileSync(parsed.keyFile, "utf8"));
      assert.equal(saved.walletIndex, tc.expectedIdx);

      const combinedOutput = `${res.stdout}\n${res.stderr}`;
      assert.equal(combinedOutput.includes(saved.deviceRootHex), false);
      assert.equal(combinedOutput.includes(SESSION_TOKEN), false);
      assert.equal(combinedOutput.includes(INVITE_CODE), false);
    }
  });

  it("(d) enforces HTTPS + TDX + pinned MRTD + matching live TLS SPKI fail-closed", async () => {
    const tlsEnv = { NODE_EXTRA_CA_CERTS: mock.certPath };

    // 1. Rejects http:// without --allow-non-tee
    mock.reset();
    const httpRes = await runCli([
      "--code",
      INVITE_CODE,
      "--solver",
      mock.httpUrl,
      "--key-dir",
      join(tmpRoot, "http-fail"),
      "--dry",
      "--json",
    ]);
    assert.notEqual(httpRes.code, 0);
    assert.match(JSON.parse(httpRes.stdout).error, /non-HTTPS/i);
    assert.deepEqual(mock.state.calls, []);

    // 2. Rejects phase1-non-tee over HTTPS without --allow-non-tee
    mock.reset();
    const nonTeeRes = await runCli(
      ["--code", INVITE_CODE, "--solver", mock.httpsUrl, "--key-dir", join(tmpRoot, "nontee-https"), "--dry", "--json"],
      tlsEnv,
    );
    assert.notEqual(nonTeeRes.code, 0);
    assert.match(JSON.parse(nonTeeRes.stdout).error, /non-TEE/i);
    assert.deepEqual(mock.state.calls, ["GET /v1/attestation"]);

    // 3. Passes strict HTTPS + Intel TDX + pinned MRTD + matching TLS SPKI without any escape flags
    mock.reset();
    mock.state.attestationMode = "valid-tdx";
    const okRes = await runCli(
      ["--code", INVITE_CODE, "--solver", mock.httpsUrl, "--key-dir", join(tmpRoot, "tdx-ok"), "--dry", "--json"],
      tlsEnv,
    );
    assert.equal(okRes.code, 0, `stdout=${okRes.stdout} stderr=${okRes.stderr}`);
    const okOut = JSON.parse(okRes.stdout);
    assert.equal(okOut.ok, true);
    assert.equal(okOut.attestation.tlsCertMatchesReportData, true);
    assert.equal(okOut.attestation.liveTlsSpkiSha256, mock.certSpkiSha256);

    // 4. Fails closed when live TLS cert SPKI mismatches attested report_data tlsPubkeySha256
    mock.reset();
    mock.state.attestationMode = "tdx-tls-mismatch";
    const mismatchRes = await runCli(
      ["--code", INVITE_CODE, "--solver", mock.httpsUrl, "--key-dir", join(tmpRoot, "tls-mismatch"), "--dry", "--json"],
      tlsEnv,
    );
    assert.notEqual(mismatchRes.code, 0);
    assert.match(JSON.parse(mismatchRes.stdout).error, /live TLS SPKI.*does not match/i);
    assert.deepEqual(mock.state.calls, ["GET /v1/attestation"]);

    // 5. Explicit --allow-gateway-tls opt-in permits gateway TLS mismatch
    const gatewayRes = await runCli(
      [
        "--code",
        INVITE_CODE,
        "--solver",
        mock.httpsUrl,
        "--key-dir",
        join(tmpRoot, "tls-gateway"),
        "--dry",
        "--json",
        "--allow-gateway-tls",
      ],
      tlsEnv,
    );
    assert.equal(gatewayRes.code, 0, gatewayRes.stderr);
    assert.equal(JSON.parse(gatewayRes.stdout).attestation.tlsCertMatchesReportData, false);

    // 6. Fails closed on unpinned MRTD and missing attested chain address
    mock.reset();
    mock.state.attestationMode = "bad-mrtd";
    const badMrtdRes = await runCli(
      ["--code", INVITE_CODE, "--solver", mock.httpsUrl, "--key-dir", join(tmpRoot, "bad-mrtd"), "--dry", "--json"],
      tlsEnv,
    );
    assert.notEqual(badMrtdRes.code, 0);
    assert.match(JSON.parse(badMrtdRes.stdout).error, /unpinned Intel TDX MRTD/i);

    mock.reset();
    mock.state.attestationMode = "tdx-missing-chain-addr";
    const missingAddrRes = await runCli(
      ["--code", INVITE_CODE, "--solver", mock.httpsUrl, "--key-dir", join(tmpRoot, "missing-addr"), "--dry", "--json"],
      tlsEnv,
    );
    assert.notEqual(missingAddrRes.code, 0);
    assert.match(JSON.parse(missingAddrRes.stdout).error, /missing chainAddresses\.solana/i);
  });

  it("(e) fails closed on inflated raw BigInt payAmount even if payAmountUsd lies", async () => {
    mock.reset();
    mock.state.inflatedPayAmount = true;
    const res = await runCli([
      "--code",
      INVITE_CODE,
      "--solver",
      mock.httpUrl,
      "--key-dir",
      join(tmpRoot, "inflated-pay"),
      "--usd",
      "1",
      "--dry",
      "--json",
      "--allow-non-tee",
    ]);
    assert.notEqual(res.code, 0);
    assert.match(JSON.parse(res.stdout).error, /inflated quote payAmount/i);
    assert.equal(mock.state.calls.includes("POST /v1/fill"), false);
  });

  it("(f) fails closed on malicious unsigned sell exit payloads across Solana, EVM, and NEAR", async () => {
    const cases = [
      { chain: "solana", mode: "sol-rogue-payer", match: /fee payer.*does not match/i },
      { chain: "solana", mode: "sol-drain-w", match: /SystemProgram instruction/i },
      { chain: "base", mode: "evm-rogue-to", match: /unallowlisted contract/i },
      { chain: "base", mode: "evm-nonzero-value", match: /non-zero native ETH value/i },
      { chain: "base", mode: "evm-excess-approve", match: /ERC-20 approve amount.*exceeding/i },
      { chain: "near", mode: "near-bad-amount", match: /ft_transfer_call with amount/i },
      { chain: "near", mode: "near-bad-router", match: /unexpected router/i },
    ];

    for (const tc of cases) {
      mock.reset();
      mock.state.maliciousSellMode = tc.mode;
      const res = await runCli([
        "--code",
        INVITE_CODE,
        "--chain",
        tc.chain,
        "--solver",
        mock.httpUrl,
        "--key-dir",
        join(tmpRoot, `mal-${tc.mode}`),
        "--usd",
        "1",
        "--json",
        "--allow-non-tee",
      ]);
      assert.notEqual(res.code, 0, `${tc.mode} must fail closed`);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, false);
      assert.match(parsed.error, tc.match, `${tc.mode}: got ${parsed.error}`);
      assert.equal(
        mock.state.calls.includes("POST /v1/sell-submit"),
        false,
        `${tc.mode}: must never submit malicious sell tx`,
      );
    }
  });

  it("(g) handles legacy root, bound mismatch, non-string server errors, and missing --code cleanly", async () => {
    // Legacy disposableRootHex
    mock.reset();
    mock.state.legacyRootHex = LEGACY_ROOT_HEX;
    const legacy = await runCli([
      "--code",
      INVITE_CODE,
      "--solver",
      mock.httpUrl,
      "--key-dir",
      join(tmpRoot, "legacy-root"),
      "--dry",
      "--json",
      "--allow-non-tee",
    ]);
    assert.equal(legacy.code, 0, legacy.stderr);
    assert.equal(JSON.parse(legacy.stdout).keySource, "legacy-invite-root");
    assert.equal(`${legacy.stdout}\n${legacy.stderr}`.includes(LEGACY_ROOT_HEX), false);

    // Non-string JSON error payload formatted cleanly (not [object Object])
    mock.reset();
    mock.state.objectError = true;
    const objErr = await runCli([
      "--code",
      "wrong-code-1234",
      "--solver",
      mock.httpUrl,
      "--key-dir",
      join(tmpRoot, "obj-err"),
      "--dry",
      "--json",
      "--allow-non-tee",
    ]);
    assert.notEqual(objErr.code, 0);
    const objParsed = JSON.parse(objErr.stdout);
    assert.match(objParsed.error, /BAD_CODE/);
    assert.equal(objParsed.error.includes("[object Object]"), false);

    // Live (non---dry) bound mismatch without BLINDFILL_DEMO_ROOT fails closed with BLINDFILL_DEMO_ROOT guidance
    mock.reset();
    mock.state.boundFarAccountId = "f".repeat(64);
    const mismatch = await runCli([
      "--code",
      INVITE_CODE,
      "--solver",
      mock.httpUrl,
      "--key-dir",
      join(tmpRoot, "bound-mismatch"),
      "--json",
      "--allow-non-tee",
    ]);
    assert.notEqual(mismatch.code, 0);
    const mismatchErr = JSON.parse(mismatch.stdout).error;
    assert.match(mismatchErr, /already bound/i);
    assert.match(mismatchErr, /BLINDFILL_DEMO_ROOT/);
    assert.equal(mock.state.calls.includes("POST /v1/fill"), false);

    // Missing --code
    const missing = await runCli(["--dry"]);
    assert.notEqual(missing.code, 0);
    assert.match(missing.stderr, /Missing required --code/i);
    assert.match(missing.stderr, /Usage:/);
  });

  it("(h) --dry --json succeeds read-only on an invite already bound to a different browser farAccountId with zero secrets leaked", async () => {
    mock.reset();
    const browserRootHex = "ab".repeat(32);
    const browserFar = sdk.deriveFarAccount(new Uint8Array(Buffer.from(browserRootHex, "hex")));
    mock.state.boundFarAccountId = browserFar.account.accountId;

    const keyDir = join(tmpRoot, "browser-bound-dry");
    const res = await runCli([
      "--code",
      INVITE_CODE,
      "--solver",
      mock.httpUrl,
      "--key-dir",
      keyDir,
      "--dry",
      "--json",
      "--allow-non-tee",
    ]);

    assert.equal(res.code, 0, `expected exit 0, stdout=${res.stdout} stderr=${res.stderr}`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.keyBinding, "browser-bound-readonly");
    assert.equal(parsed.farAccountId, browserFar.account.accountId);
    assert.equal(parsed.balanceUsd, null);
    assert.equal(parsed.balanceSkippedReason, "invite bound to browser key (read-only dry verification)");
    assert.equal(parsed.quote.payloadVerified, true);

    // Must skip private balance auth and never touch /v1/fill
    assert.equal(mock.state.calls.includes("POST /v1/rail/v0/auth/authenticate"), false);
    assert.equal(mock.state.calls.includes("GET /v1/rail/v0/account/balances"), false);
    assert.equal(mock.state.calls.includes("POST /v1/fill"), false);

    // Zero secrets leaked (local key, session tokens, invite code)
    const saved = JSON.parse(readFileSync(parsed.keyFile, "utf8"));
    const combinedOutput = `${res.stdout}\n${res.stderr}`;
    assert.equal(combinedOutput.includes(saved.deviceRootHex), false, "must never leak deviceRootHex");
    assert.equal(combinedOutput.includes(SESSION_TOKEN), false, "must never leak sessionToken");
    assert.equal(combinedOutput.includes(INVITE_CODE), false, "must never leak inviteCode");
  });

  it("(i) BLINDFILL_DEMO_ROOT matches an already-bound browser invite, runs live buy+sell, persists 0600, and leaks zero secrets", async () => {
    for (const tc of [
      { label: "64-hex", rootHex: "5c".repeat(32) },
      { label: "128-hex", rootHex: "3e".repeat(64) },
    ]) {
      mock.reset();
      const browserFar = sdk.deriveFarAccount(new Uint8Array(Buffer.from(tc.rootHex, "hex")));
      mock.state.boundFarAccountId = browserFar.account.accountId;

      const keyDir = join(tmpRoot, `demo-root-${tc.label}`);
      // First run --dry without BLINDFILL_DEMO_ROOT to simulate browser-bound dry verification creating a placeholder key
      const preDry = await runCli([
        "--code",
        INVITE_CODE,
        "--solver",
        mock.httpUrl,
        "--key-dir",
        keyDir,
        "--dry",
        "--json",
        "--allow-non-tee",
      ]);
      assert.equal(preDry.code, 0, `${tc.label} pre-dry: ${preDry.stderr}`);
      assert.equal(JSON.parse(preDry.stdout).keyBinding, "browser-bound-readonly");

      // Now run live trade with BLINDFILL_DEMO_ROOT (uppercase + whitespace trimming)
      const envVal = `  ${tc.rootHex.toUpperCase()}  `;
      const res = await runCli(
        [
          "--code",
          INVITE_CODE,
          "--chain",
          "solana",
          "--solver",
          mock.httpUrl,
          "--key-dir",
          keyDir,
          "--usd",
          "1",
          "--json",
          "--allow-non-tee",
        ],
        { BLINDFILL_DEMO_ROOT: envVal },
      );

      assert.equal(res.code, 0, `${tc.label}: stdout=${res.stdout} stderr=${res.stderr}`);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.dryRun, false);
      assert.equal(parsed.keySource, "env-demo-root");
      assert.equal(parsed.keyBinding, "device-bound");
      assert.equal(parsed.farAccountId, browserFar.account.accountId);
      assert.equal(parsed.buy.status, "FILLED");
      assert.equal(parsed.sell.status, "FILLED");
      assert.equal(parsed.walletIndex, 1);

      const fileMode = statSync(parsed.keyFile).mode & 0o777;
      assert.equal(fileMode, 0o600);
      const saved = JSON.parse(readFileSync(parsed.keyFile, "utf8"));
      assert.equal(saved.deviceRootHex, tc.rootHex);
      assert.equal(saved.walletIndex, 1);

      const combinedOutput = `${res.stdout}\n${res.stderr}`;
      assert.equal(combinedOutput.includes(tc.rootHex), false, `${tc.label}: must never leak lowercase root`);
      assert.equal(combinedOutput.includes(tc.rootHex.toUpperCase()), false, `${tc.label}: must never leak uppercase root`);
      assert.equal(combinedOutput.includes(SESSION_TOKEN), false, `${tc.label}: must never leak sessionToken`);
      assert.equal(combinedOutput.includes(INVITE_CODE), false, `${tc.label}: must never leak inviteCode`);

      // Re-running with the SAME BLINDFILL_DEMO_ROOT preserves walletIndex (1 -> 2)
      const secondLive = await runCli(
        [
          "--code",
          INVITE_CODE,
          "--chain",
          "solana",
          "--solver",
          mock.httpUrl,
          "--key-dir",
          keyDir,
          "--usd",
          "1",
          "--json",
          "--allow-non-tee",
        ],
        { BLINDFILL_DEMO_ROOT: tc.rootHex },
      );
      assert.equal(secondLive.code, 0, `${tc.label} second live: stdout=${secondLive.stdout} stderr=${secondLive.stderr}`);
      assert.equal(JSON.parse(secondLive.stdout).walletIndex, 2);

      // Wrong BLINDFILL_DEMO_ROOT fails closed WITHOUT clobbering persisted key/walletIndex or leaking secret
      const wrongRootHex = "77".repeat(32);
      const wrongRes = await runCli(
        [
          "--code",
          INVITE_CODE,
          "--solver",
          mock.httpUrl,
          "--key-dir",
          keyDir,
          "--dry",
          "--json",
          "--allow-non-tee",
        ],
        { BLINDFILL_DEMO_ROOT: wrongRootHex },
      );
      assert.notEqual(wrongRes.code, 0, `${tc.label}: wrong BLINDFILL_DEMO_ROOT must fail closed`);
      assert.match(JSON.parse(wrongRes.stdout).error, /BLINDFILL_DEMO_ROOT/);
      assert.equal(`${wrongRes.stdout}\n${wrongRes.stderr}`.includes(wrongRootHex), false);
      const afterWrongSaved = JSON.parse(readFileSync(parsed.keyFile, "utf8"));
      assert.equal(afterWrongSaved.deviceRootHex, tc.rootHex, "wrong BLINDFILL_DEMO_ROOT must not clobber persisted key");
      assert.equal(afterWrongSaved.walletIndex, 2, "wrong BLINDFILL_DEMO_ROOT must not clobber walletIndex");

      // Subsequent run WITHOUT BLINDFILL_DEMO_ROOT reuses the persisted 0600 key cleanly (including 128-hex!)
      const reuse = await runCli([
        "--code",
        INVITE_CODE,
        "--solver",
        mock.httpUrl,
        "--key-dir",
        keyDir,
        "--dry",
        "--json",
        "--allow-non-tee",
      ]);
      assert.equal(reuse.code, 0, `${tc.label} reuse: stdout=${reuse.stdout} stderr=${reuse.stderr}`);
      const reuseParsed = JSON.parse(reuse.stdout);
      assert.equal(reuseParsed.ok, true);
      assert.equal(reuseParsed.farAccountId, browserFar.account.accountId);
      assert.equal(reuseParsed.walletIndex, 2);
      assert.equal(reuseParsed.keyBinding, "device-bound");
    }
  });

  it("(j) malformed BLINDFILL_DEMO_ROOT and CLI-flag attempts fail closed before any network call", async () => {
    const badValues = [
      "not-a-hex-root",
      "ab".repeat(31), // 62 chars
      "ab".repeat(33), // 66 chars
      `0x${"ab".repeat(32)}`, // 0x prefix rejected (strict 64 or 128 hex)
      "zz".repeat(32), // non-hex chars
    ];

    for (const bad of badValues) {
      mock.reset();
      const res = await runCli(
        [
          "--code",
          INVITE_CODE,
          "--solver",
          mock.httpUrl,
          "--key-dir",
          join(tmpRoot, "bad-root"),
          "--dry",
          "--json",
          "--allow-non-tee",
        ],
        { BLINDFILL_DEMO_ROOT: bad },
      );
      assert.notEqual(res.code, 0, `expected failure for bad root "${bad}"`);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, false);
      assert.match(parsed.error, /BLINDFILL_DEMO_ROOT/i);
      assert.equal(`${res.stdout}\n${res.stderr}`.includes(bad), false, "must never echo malformed root value");
      assert.deepEqual(mock.state.calls, [], "must fail closed before any network call");
    }

    // Must never accept root as a CLI flag
    mock.reset();
    const flagRes = await runCli([
      "--code",
      INVITE_CODE,
      "--demo-root",
      "ab".repeat(32),
      "--dry",
      "--json",
    ]);
    assert.notEqual(flagRes.code, 0);
    assert.match(JSON.parse(flagRes.stdout).error, /Unknown option/i);
    assert.deepEqual(mock.state.calls, []);
  });
});
