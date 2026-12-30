import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { buildSyntheticTdxQuoteV4, createSyntheticDcapChain } from "./tdx-quote-verify.test.mjs";
import {
  assertSupportedNodeVersion,
  buildNymAllowedHosts,
  createCliNymFetch,
  DEMO_ROOT_MIN_WALLET_INDEX,
  inspectLiveTlsSpkiSha256,
  MAX_FRESH_WALLET_PROBES,
  MixGuardBypassBlockedError,
  normalizeProxyUrlString,
  parseArgs,
  PINNED_TDX_COMPOSE_HASH,
  PINNED_TDX_RTMR3,
  probeWalletIsFresh,
  resolveProxyUrl,
  selectFreshWallet,
  shouldBypassProxy,
  validateNymCliUrl,
} from "./try-invite.mjs";

const CLI_PATH = join(import.meta.dirname, "try-invite.mjs");
const PKG_CLI_PATH = join(import.meta.dirname, "..", "packages", "sdk", "bin", "blindfill.mjs");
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
  bnb: "0x02151d84EF543e4EcEF117a1a17A7Eaa9b424f52",
};

const INVITE_CODE = "test-invite-secret-9942";
const SESSION_TOKEN = "sess_secret_token_a1b2c3d4e5f60718293a";
const LEGACY_ROOT_HEX = "9f".repeat(32);
const JUP_MINT = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
const AERO_ADDR = "0x940181a94a35a4569e4529a3cdfb74e38fd98631";
const CAKE_ADDR = "0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82";
const FOURMEME_TM2 = "0x5c952063c7fc8610ffdb798152d69f0b9550762b";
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
    if (!("BLINDFILL_TEST_DCAP_ROOT_FINGERPRINT" in envOverrides)) {
      delete env.BLINDFILL_TEST_DCAP_ROOT_FINGERPRINT;
    }
    if (!("HTTPS_PROXY" in envOverrides)) {
      delete env.HTTPS_PROXY;
    }
    if (!("https_proxy" in envOverrides)) {
      delete env.https_proxy;
    }
    if (!("NO_PROXY" in envOverrides)) {
      delete env.NO_PROXY;
    }
    if (!("no_proxy" in envOverrides)) {
      delete env.no_proxy;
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

function buildTdxAttestation({
  dcapChain,
  tlsPubkeySha256,
  mrtd = PINNED_TDX_MRTD,
  rtmr3 = PINNED_TDX_RTMR3,
  composeHash = PINNED_TDX_COMPOSE_HASH,
  chainAddresses = MOCK_CHAIN_ADDRS,
  solverFarId = SOLVER_FAR_ID,
  tamperQuote = false,
}) {
  const canonicalAddrs = `near:${chainAddresses.near ?? ""}|solana:${chainAddresses.solana ?? ""}|base:${chainAddresses.base ?? ""}|robinhood:${chainAddresses.robinhood ?? ""}|bnb:${chainAddresses.bnb ?? ""}`;
  const digest = createHash("sha256")
    .update(tlsPubkeySha256, "utf8")
    .update(solverFarId, "utf8")
    .update(canonicalAddrs, "utf8")
    .digest("hex");
  const reportDataHex = `${digest}${"00".repeat(32)}`;
  const quote = buildSyntheticTdxQuoteV4(dcapChain, {
    mrtd,
    rtmrs: {
      rtmr0: "11".repeat(48),
      rtmr1: "22".repeat(48),
      rtmr2: "33".repeat(48),
      rtmr3,
    },
    reportData: reportDataHex,
    trailingZeroPad: 70,
  });
  let rawQuoteHex = quote.rawQuoteHex;
  if (tamperQuote) {
    const tampered = Buffer.from(quote.raw);
    tampered[568] ^= 0x01; // flip report_data byte inside signed body
    rawQuoteHex = tampered.toString("hex");
  }
  return {
    mode: "phase2-intel-tdx",
    teeVerified: true,
    measurementSha384: mrtd,
    reportDataHex,
    tlsPubkeySha256,
    rawQuoteHex,
    rtmrs: quote.rtmrs,
    appId: "61efc8efa1af05aded750b9ad0f7ca27e4601a3d",
    composeHash,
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

function createMockHandler(sdk, state, certSpkiSha256, dcapChain) {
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
          send(200, buildTdxAttestation({ dcapChain, tlsPubkeySha256: certSpkiSha256 }));
          return;
        }
        if (state.attestationMode === "tdx-tls-mismatch") {
          send(200, buildTdxAttestation({ dcapChain, tlsPubkeySha256: "ff".repeat(32) }));
          return;
        }
        if (state.attestationMode === "tdx-missing-chain-addr") {
          send(
            200,
            buildTdxAttestation({
              dcapChain,
              tlsPubkeySha256: certSpkiSha256,
              chainAddresses: { ...MOCK_CHAIN_ADDRS, solana: "" },
            }),
          );
          return;
        }
        if (state.attestationMode === "bad-mrtd") {
          send(200, buildTdxAttestation({ dcapChain, tlsPubkeySha256: certSpkiSha256, mrtd: "00".repeat(48) }));
          return;
        }
        if (state.attestationMode === "bad-rtmr3") {
          send(200, buildTdxAttestation({ dcapChain, tlsPubkeySha256: certSpkiSha256, rtmr3: "99".repeat(48) }));
          return;
        }
        if (state.attestationMode === "bad-compose-hash") {
          send(
            200,
            buildTdxAttestation({
              dcapChain,
              tlsPubkeySha256: certSpkiSha256,
              composeHash: "11".repeat(32),
            }),
          );
          return;
        }
        if (state.attestationMode === "missing-compose-hash") {
          send(
            200,
            buildTdxAttestation({
              dcapChain,
              tlsPubkeySha256: certSpkiSha256,
              composeHash: null,
            }),
          );
          return;
        }
        if (state.attestationMode === "tampered-raw-quote") {
          send(
            200,
            buildTdxAttestation({
              dcapChain,
              tlsPubkeySha256: certSpkiSha256,
              tamperQuote: true,
            }),
          );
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
            {
              chain: "bnb",
              address: CAKE_ADDR,
              symbol: "CAKE",
              name: "PancakeSwap",
              decimals: 18,
              priceUsd: 2.5,
              liquidityUsd: 15_000_000,
              venue: "PancakeSwap",
              verifiedPool: true,
            },
          ],
        });
        return;
      }

      if (req.method === "POST" && path === "/v1/quote") {
        if (state.quoteUpstreamFailure === "521-html") {
          const html = "<!DOCTYPE html><html><head><title>521: Web server is down</title></head><body>Cloudflare Error 521</body></html>";
          res.writeHead(521, { "content-type": "text/html", "content-length": Buffer.byteLength(html) });
          res.end(html);
          return;
        }
        if (state.quoteUpstreamFailure === "400-quoting-unavailable") {
          send(400, {
            error:
              'Private payment quote failed (400): {"message":"Quoting for this pair is not available","correlationId":"corr_cli_555"}',
          });
          return;
        }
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
          const isDcl =
            state.maliciousSellMode === "near-dcl-valid" ||
            state.maliciousSellMode === "near-dcl-rogue-receiver" ||
            state.maliciousSellMode === "near-dcl-bad-amount" ||
            state.maliciousSellMode === "near-dcl-bad-deposit";
          if (state.maliciousSellMode === "near-bad-method") {
            signingPayload = {
              kind: "near-delegate",
              receiverId: body.tokenAddress,
              nonce: "100",
              maxBlockHeight: "230000000",
              actions: [
                {
                  methodName: "storage_withdraw",
                  argsJson: JSON.stringify({ amount: body.amountIn }),
                  gas: "30000000000000",
                  deposit: "1",
                },
              ],
            };
          } else if (isDcl) {
            signingPayload = {
              kind: "near-delegate",
              receiverId: body.tokenAddress,
              nonce: "100",
              maxBlockHeight: "230000000",
              actions: [
                {
                  methodName: "ft_transfer",
                  argsJson: JSON.stringify({
                    receiver_id:
                      state.maliciousSellMode === "near-dcl-rogue-receiver"
                        ? "evil.near"
                        : MOCK_CHAIN_ADDRS.near,
                    amount:
                      state.maliciousSellMode === "near-dcl-bad-amount"
                        ? "999999999"
                        : body.amountIn,
                  }),
                  gas: "30000000000000",
                  deposit:
                    state.maliciousSellMode === "near-dcl-bad-deposit"
                      ? "1000000000000000000000"
                      : "1",
                },
              ],
            };
          } else {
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
          }
        } else if (body.chain === "bnb") {
          const sellRouter = state.maliciousSellMode === "evm-rogue-to" ? ROGUE_ADDR : FOURMEME_TM2;
          const approveAmt =
            state.maliciousSellMode === "evm-excess-approve"
              ? BigInt(body.amountIn) + 1n
              : BigInt(body.amountIn);
          const sweepTo = state.maliciousSellMode === "bnb-rogue-sweep-to" ? ROGUE_ADDR : MOCK_CHAIN_ADDRS.bnb;
          const sweepData = state.maliciousSellMode === "bnb-sweep-calldata" ? "0xdeadbeef" : "0x";
          signingPayload = {
            kind: "evm-steps",
            chainId: 56,
            steps: [
              {
                stepId: "approve",
                to: CAKE_ADDR,
                value: "0",
                data: encodeApproveCalldata(FOURMEME_TM2, approveAmt),
                nonce: 0,
                gasLimit: "65000",
                maxFeePerGas: "50000000",
                maxPriorityFeePerGas: "50000000",
              },
              {
                stepId: "sell",
                to: sellRouter,
                value: "0",
                data: "0x3e11741f00000000",
                nonce: 1,
                gasLimit: "320000",
                maxFeePerGas: "50000000",
                maxPriorityFeePerGas: "50000000",
              },
              {
                stepId: "sweep",
                to: sweepTo,
                value: "1800000000000000",
                data: sweepData,
                nonce: 2,
                gasLimit: "25000",
                maxFeePerGas: "50000000",
                maxPriorityFeePerGas: "50000000",
              },
              {
                stepId: "sweep-bonus",
                to: MOCK_CHAIN_ADDRS.bnb,
                value: "50000000000000",
                data: "0x",
                nonce: 3,
                gasLimit: "25000",
                maxFeePerGas: "50000000",
                maxPriorityFeePerGas: "50000000",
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
          const expectedSteps = body.chain === "bnb" ? 4 : 2;
          if (
            body.signedPayload?.kind !== "evm-steps" ||
            !Array.isArray(body.signedPayload.signedTxsHex) ||
            body.signedPayload.signedTxsHex.length !== expectedSteps ||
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
  const dcapChain = createSyntheticDcapChain(certDir, { prefix: "cli-mock" });
  const state = {
    attestationMode: "non-tee",
    legacyRootHex: "",
    boundFarAccountId: null,
    inflatedPayAmount: false,
    maliciousSellMode: null,
    objectError: false,
    quoteUpstreamFailure: null,
    balanceUnits: 4_000_000n,
    sessions: new Map(),
    calls: [],
    lastBuyQuote: null,
    lastSellQuote: null,
  };
  const handler = createMockHandler(sdk, state, cert.spkiSha256, dcapChain);

  const httpServer = createHttpServer(handler);
  const httpsServer = createHttpsServer({ key: cert.keyPem, cert: cert.certPem }, handler);

  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  await new Promise((resolve) => httpsServer.listen(0, "127.0.0.1", resolve));

  return {
    httpServer,
    httpsServer,
    httpUrl: `http://127.0.0.1:${httpServer.address().port}`,
    httpsUrl: `https://127.0.0.1:${httpsServer.address().port}`,
    httpsPort: httpsServer.address().port,
    certPath: cert.certPath,
    certSpkiSha256: cert.spkiSha256,
    dcapRootFingerprint256: dcapChain.rootFingerprint256,
    state,
    reset() {
      state.attestationMode = "non-tee";
      state.legacyRootHex = "";
      state.boundFarAccountId = null;
      state.inflatedPayAmount = false;
      state.maliciousSellMode = null;
      state.objectError = false;
      state.quoteUpstreamFailure = null;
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

  it("(d) enforces HTTPS + binary TDX Quote v4 + pinned MRTD + pinned composeHash + matching live TLS SPKI fail-closed", async () => {
    const tlsEnv = {
      NODE_EXTRA_CA_CERTS: mock.certPath,
      BLINDFILL_TEST_DCAP_ROOT_FINGERPRINT: mock.dcapRootFingerprint256,
    };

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

    // 3. Passes strict HTTPS + binary Intel TDX Quote v4 + pinned MRTD + pinned composeHash + matching TLS SPKI
    mock.reset();
    mock.state.attestationMode = "valid-tdx";
    const okRes = await runCli(
      ["--code", INVITE_CODE, "--solver", mock.httpsUrl, "--key-dir", join(tmpRoot, "tdx-ok"), "--dry", "--json"],
      tlsEnv,
    );
    assert.equal(okRes.code, 0, `stdout=${okRes.stdout} stderr=${okRes.stderr}`);
    const okOut = JSON.parse(okRes.stdout);
    assert.equal(okOut.ok, true);
    assert.equal("teeVerified" in okOut.attestation, false, "must replace ambiguous teeVerified label");
    assert.equal(okOut.attestation.serverReportedTeeVerified, true);
    assert.equal(okOut.attestation.clientVerifiedQuote, true);
    assert.equal(okOut.attestation.intelRootCaVerified, false, "synthetic loopback root is not Intel Root CA");
    assert.equal(okOut.attestation.rtmr3Pinned, true);
    assert.equal(okOut.attestation.rtmr3, PINNED_TDX_RTMR3);
    assert.equal(okOut.attestation.composeHashPinned, true);
    assert.equal(okOut.attestation.composeHash, PINNED_TDX_COMPOSE_HASH);
    assert.equal(okOut.attestation.measurementSha384, PINNED_TDX_MRTD);
    assert.equal(okOut.attestation.reportDataVerified, true);
    assert.equal(okOut.attestation.tlsCertMatchesReportData, true);
    assert.equal(okOut.attestation.liveTlsSpkiSha256, mock.certSpkiSha256);

    // 3a. Fails closed when binary RTMR3 is unpinned even with valid quote + matching MRTD + matching JSON composeHash
    mock.reset();
    mock.state.attestationMode = "bad-rtmr3";
    const badRtmr3Res = await runCli(
      ["--code", INVITE_CODE, "--solver", mock.httpsUrl, "--key-dir", join(tmpRoot, "bad-rtmr3"), "--dry", "--json"],
      tlsEnv,
    );
    assert.notEqual(badRtmr3Res.code, 0);
    assert.match(JSON.parse(badRtmr3Res.stdout).error, /unpinned Intel TDX RTMR3/i);

    const overrideRtmr3Res = await runCli(
      [
        "--code",
        INVITE_CODE,
        "--solver",
        mock.httpsUrl,
        "--rtmr3",
        "99".repeat(48),
        "--key-dir",
        join(tmpRoot, "override-rtmr3"),
        "--dry",
        "--json",
      ],
      tlsEnv,
    );
    assert.equal(overrideRtmr3Res.code, 0, overrideRtmr3Res.stderr);
    assert.equal(JSON.parse(overrideRtmr3Res.stdout).attestation.rtmr3Pinned, true);

    // 3b. Fails closed when synthetic root is NOT trusted (default Intel SGX Root CA pin rejects rogue root)
    mock.reset();
    mock.state.attestationMode = "valid-tdx";
    const rogueRootRes = await runCli(
      ["--code", INVITE_CODE, "--solver", mock.httpsUrl, "--key-dir", join(tmpRoot, "rogue-root"), "--dry", "--json"],
      { NODE_EXTRA_CA_CERTS: mock.certPath },
    );
    assert.notEqual(rogueRootRes.code, 0);
    assert.match(JSON.parse(rogueRootRes.stdout).error, /untrusted Root CA fingerprint/i);

    // 3c. Fails closed when binary rawQuoteHex is tampered even if JSON fields look valid
    mock.reset();
    mock.state.attestationMode = "tampered-raw-quote";
    const tamperedRes = await runCli(
      ["--code", INVITE_CODE, "--solver", mock.httpsUrl, "--key-dir", join(tmpRoot, "tampered-quote"), "--dry", "--json"],
      tlsEnv,
    );
    assert.notEqual(tamperedRes.code, 0);
    assert.match(JSON.parse(tamperedRes.stdout).error, /DCAP Quote v4 verification failed/i);

    // 3d. Fails closed on mismatched or missing composeHash; passes with explicit --compose-hash override
    mock.reset();
    mock.state.attestationMode = "bad-compose-hash";
    const badComposeRes = await runCli(
      ["--code", INVITE_CODE, "--solver", mock.httpsUrl, "--key-dir", join(tmpRoot, "bad-compose"), "--dry", "--json"],
      tlsEnv,
    );
    assert.notEqual(badComposeRes.code, 0);
    assert.match(JSON.parse(badComposeRes.stdout).error, /unpinned composeHash/i);

    const overrideComposeRes = await runCli(
      [
        "--code",
        INVITE_CODE,
        "--solver",
        mock.httpsUrl,
        "--compose-hash",
        "11".repeat(32),
        "--key-dir",
        join(tmpRoot, "override-compose"),
        "--dry",
        "--json",
      ],
      tlsEnv,
    );
    assert.equal(overrideComposeRes.code, 0, overrideComposeRes.stderr);
    assert.equal(JSON.parse(overrideComposeRes.stdout).attestation.composeHashPinned, true);

    mock.reset();
    mock.state.attestationMode = "missing-compose-hash";
    const missingComposeRes = await runCli(
      ["--code", INVITE_CODE, "--solver", mock.httpsUrl, "--key-dir", join(tmpRoot, "missing-compose"), "--dry", "--json"],
      tlsEnv,
    );
    assert.notEqual(missingComposeRes.code, 0);
    assert.match(JSON.parse(missingComposeRes.stdout).error, /unpinned composeHash/i);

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

    // 5. Explicit --allow-gateway-tls opt-in permits gateway TLS mismatch (binary quote still verified!)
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
    const gatewayParsed = JSON.parse(gatewayRes.stdout);
    assert.equal(gatewayParsed.attestation.clientVerifiedQuote, true);
    assert.equal(gatewayParsed.attestation.rtmr3Pinned, true);
    assert.equal(gatewayParsed.attestation.reportDataVerified, false, "reportDataVerified must be false when gateway TLS skips binding");
    assert.equal(gatewayParsed.attestation.tlsCertMatchesReportData, false);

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
      { chain: "base", mode: "evm-nonzero-value", match: /non-zero native value/i },
      { chain: "base", mode: "evm-excess-approve", match: /ERC-20 approve amount.*exceeding/i },
      { chain: "near", mode: "near-bad-amount", match: /ft_transfer_call with amount/i },
      { chain: "near", mode: "near-bad-router", match: /unexpected router/i },
      { chain: "near", mode: "near-dcl-rogue-receiver", match: /ft_transfer to unexpected receiver/i },
      { chain: "near", mode: "near-dcl-bad-amount", match: /ft_transfer with amount/i },
      { chain: "near", mode: "near-dcl-bad-deposit", match: /ft_transfer with deposit/i },
      { chain: "near", mode: "near-bad-method", match: /unexpected method/i },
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

    // Valid NEAR Rhea V2 DCL sell (ft_transfer directly to hardware-attested solver NEAR float) passes verifier & completes
    mock.reset();
    mock.state.maliciousSellMode = "near-dcl-valid";
    const dclOk = await runCli([
      "--code",
      INVITE_CODE,
      "--chain",
      "near",
      "--solver",
      mock.httpUrl,
      "--key-dir",
      join(tmpRoot, "near-dcl-valid"),
      "--usd",
      "1",
      "--json",
      "--allow-non-tee",
    ]);
    assert.equal(dclOk.code, 0, `near-dcl-valid failed: ${dclOk.stderr} ${dclOk.stdout}`);
    assert.equal(JSON.parse(dclOk.stdout).ok, true);
    assert.equal(mock.state.calls.includes("POST /v1/sell-submit"), true);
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
      assert.equal(parsed.buy.walletIndex, DEMO_ROOT_MIN_WALLET_INDEX);
      assert.equal(parsed.walletIndex, DEMO_ROOT_MIN_WALLET_INDEX + 1);

      const fileMode = statSync(parsed.keyFile).mode & 0o777;
      assert.equal(fileMode, 0o600);
      const saved = JSON.parse(readFileSync(parsed.keyFile, "utf8"));
      assert.equal(saved.deviceRootHex, tc.rootHex);
      assert.equal(saved.walletIndex, DEMO_ROOT_MIN_WALLET_INDEX + 1);

      const combinedOutput = `${res.stdout}\n${res.stderr}`;
      assert.equal(combinedOutput.includes(tc.rootHex), false, `${tc.label}: must never leak lowercase root`);
      assert.equal(combinedOutput.includes(tc.rootHex.toUpperCase()), false, `${tc.label}: must never leak uppercase root`);
      assert.equal(combinedOutput.includes(SESSION_TOKEN), false, `${tc.label}: must never leak sessionToken`);
      assert.equal(combinedOutput.includes(INVITE_CODE), false, `${tc.label}: must never leak inviteCode`);

      // Re-running with the SAME BLINDFILL_DEMO_ROOT preserves walletIndex (1001 -> 1002)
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
      assert.equal(JSON.parse(secondLive.stdout).walletIndex, DEMO_ROOT_MIN_WALLET_INDEX + 2);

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
      assert.equal(afterWrongSaved.walletIndex, DEMO_ROOT_MIN_WALLET_INDEX + 2, "wrong BLINDFILL_DEMO_ROOT must not clobber walletIndex");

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
      assert.equal(reuseParsed.walletIndex, DEMO_ROOT_MIN_WALLET_INDEX + 2);
      assert.equal(reuseParsed.keyBinding, "device-bound");

      // Legacy keyfile with walletIndex < 1000 is bumped to 1000 when BLINDFILL_DEMO_ROOT is passed
      writeFileSync(
        parsed.keyFile,
        `${JSON.stringify({ version: 1, deviceRootHex: tc.rootHex, walletIndex: 3, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }, null, 2)}\n`,
        { mode: 0o600 },
      );
      const bumpedDry = await runCli(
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
        { BLINDFILL_DEMO_ROOT: tc.rootHex },
      );
      assert.equal(bumpedDry.code, 0, `${tc.label} bumped dry: ${bumpedDry.stderr}`);
      assert.equal(JSON.parse(bumpedDry.stdout).walletIndex, DEMO_ROOT_MIN_WALLET_INDEX);
      assert.equal(JSON.parse(readFileSync(parsed.keyFile, "utf8")).walletIndex, DEMO_ROOT_MIN_WALLET_INDEX);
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

  it("(k) probes on-chain RPC for 0 prior txs across all 4 chains, auto-skips dirty wallets, and fails closed after 20 dirty probes", async () => {
    const demoRootBytes = new Uint8Array(Buffer.from("6a".repeat(32), "hex"));

    // 1. Solana probe (sigs + SOL balance + SPL Token + Token-2022 token-only holdings)
    const dirtySolSig = sdk.deriveFreshWallet(demoRootBytes, "solana", 1000).address;
    const dirtySolBal = sdk.deriveFreshWallet(demoRootBytes, "solana", 1001).address;
    const dirtySolSpl = sdk.deriveFreshWallet(demoRootBytes, "solana", 1002).address;
    const dirtySolSpl22 = sdk.deriveFreshWallet(demoRootBytes, "solana", 1003).address;
    const cleanSol = sdk.deriveFreshWallet(demoRootBytes, "solana", 1004).address;
    const solFetch = async (_url, init) => {
      const { method, params } = JSON.parse(init.body);
      const addr = params[0];
      if (method === "getSignaturesForAddress") {
        const result = addr === dirtySolSig ? [{ signature: "priorTxSig1" }] : [];
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
      }
      if (method === "getBalance") {
        const value = addr === dirtySolBal ? 5000 : 0;
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value } }), { status: 200 });
      }
      if (method === "getTokenAccountsByOwner") {
        const progId = params[1]?.programId;
        const isDirtySpl =
          (progId === "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" && addr === dirtySolSpl) ||
          (progId === "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" && addr === dirtySolSpl22);
        const value = isDirtySpl ? [{ pubkey: "MockAta111111111111111111111111111111111111", account: {} }] : [];
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value } }), { status: 200 });
      }
      throw new Error(`Unexpected method ${method}`);
    };
    const solSelected = await selectFreshWallet({
      sdk,
      rootBytes: demoRootBytes,
      chain: "solana",
      startIndex: 1000,
      probeOptions: { rpcUrls: ["http://mock-sol"], fetchFn: solFetch },
    });
    assert.equal(solSelected.walletIndex, 1004);
    assert.equal(solSelected.wallet.address, cleanSol);
    assert.deepEqual(solSelected.skippedIndices, [1000, 1001, 1002, 1003]);

    // 2. EVM probe (Base, Robinhood, BNB: eth_getTransactionCount + eth_getBalance + ERC-20 balanceOf)
    for (const evmChain of ["base", "robinhood", "bnb"]) {
      const dirtyNonceAddr = sdk.deriveFreshWallet(demoRootBytes, evmChain, 1000).address;
      const dirtyBalAddr = sdk.deriveFreshWallet(demoRootBytes, evmChain, 1001).address;
      const dirtyErc20Addr = sdk.deriveFreshWallet(demoRootBytes, evmChain, 1002).address;
      const cleanEvmAddr = sdk.deriveFreshWallet(demoRootBytes, evmChain, 1003).address;
      const evmFetch = async (_url, init) => {
        const { method, params } = JSON.parse(init.body);
        if (method === "eth_getTransactionCount") {
          const addr = params[0];
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: 1, result: addr === dirtyNonceAddr ? "0x1" : "0x0" }),
            { status: 200 },
          );
        }
        if (method === "eth_getBalance") {
          const addr = params[0];
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: 1, result: addr === dirtyBalAddr ? "0x100" : "0x0" }),
            { status: 200 },
          );
        }
        if (method === "eth_call") {
          const callObj = params[0];
          assert.equal(callObj.to.toLowerCase(), AERO_ADDR.toLowerCase());
          const queriedHex = `0x${callObj.data.slice(-40)}`.toLowerCase();
          const result =
            queriedHex === dirtyErc20Addr.toLowerCase()
              ? `0x${(5n).toString(16).padStart(64, "0")}`
              : `0x${"0".repeat(64)}`;
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
        }
        throw new Error(`Unexpected method ${method}`);
      };
      const evmSelected = await selectFreshWallet({
        sdk,
        rootBytes: demoRootBytes,
        chain: evmChain,
        startIndex: 1000,
        probeOptions: { rpcUrls: ["http://mock-evm"], fetchFn: evmFetch, assetAddr: AERO_ADDR },
      });
      assert.equal(evmSelected.walletIndex, 1003);
      assert.equal(evmSelected.wallet.address, cleanEvmAddr);
      assert.deepEqual(evmSelected.skippedIndices, [1000, 1001, 1002]);
    }

    // 3. NEAR probe (view_account -> UNKNOWN_ACCOUNT)
    const dirtyNearAddr = sdk.deriveFreshWallet(demoRootBytes, "near", 1000).address;
    const cleanNearAddr = sdk.deriveFreshWallet(demoRootBytes, "near", 1001).address;
    const nearFetch = async (_url, init) => {
      const { params } = JSON.parse(init.body);
      if (params.account_id === dirtyNearAddr) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { amount: "1000" } }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          error: { name: "HANDLER_ERROR", cause: { name: "UNKNOWN_ACCOUNT" }, code: -32000 },
        }),
        { status: 200 },
      );
    };
    const nearSelected = await selectFreshWallet({
      sdk,
      rootBytes: demoRootBytes,
      chain: "near",
      startIndex: 1000,
      probeOptions: { rpcUrls: ["http://mock-near"], fetchFn: nearFetch },
    });
    assert.equal(nearSelected.walletIndex, 1001);
    assert.equal(nearSelected.wallet.address, cleanNearAddr);

    // 4. Fails closed after 20 consecutive dirty wallets
    await assert.rejects(
      () =>
        selectFreshWallet({
          sdk,
          rootBytes: demoRootBytes,
          chain: "solana",
          startIndex: 1000,
          maxProbes: MAX_FRESH_WALLET_PROBES,
          probeFn: async () => ({ fresh: false, reason: "sigs=1,lamports=0", rpcUrl: "http://mock" }),
        }),
      /all 20 candidate solana wallets starting at walletIndex=1000 already have on-chain history/,
    );

    // 5. Fails closed when RPC probe fails (never silently assumes fresh)
    await assert.rejects(
      () =>
        probeWalletIsFresh("solana", cleanSol, {
          rpcUrls: ["http://mock-down"],
          fetchFn: async () => new Response("rate limited", { status: 429 }),
        }),
      /Fresh wallet RPC probe failed/,
    );

    // 6. End-to-end CLI live run in attested HTTPS mode auto-skips dirty W_1000..W_1003 via local mock Solana RPC
    mock.reset();
    mock.state.attestationMode = "valid-tdx";
    const demoRootHex = "6a".repeat(32);
    const demoFar = sdk.deriveFarAccount(demoRootBytes);
    mock.state.boundFarAccountId = demoFar.account.accountId;

    const dirtySigSet = new Set([dirtySolSig, dirtySolBal]);
    const dirtySplSet = new Set([dirtySolSpl, dirtySolSpl22]);
    const probedAddrs = [];
    const mockRpcServer = createHttpServer(async (req, res) => {
      const body = await readBodyJson(req);
      const addr = body.params?.[0];
      probedAddrs.push(`${body.method}:${addr}`);
      let payload;
      if (body.method === "getSignaturesForAddress") {
        payload = { jsonrpc: "2.0", id: body.id ?? 1, result: dirtySigSet.has(addr) ? [{ signature: "oldTx" }] : [] };
      } else if (body.method === "getTokenAccountsByOwner") {
        const value = dirtySplSet.has(addr)
          ? [{ pubkey: "MockAta111111111111111111111111111111111111", account: {} }]
          : [];
        payload = { jsonrpc: "2.0", id: body.id ?? 1, result: { value } };
      } else {
        payload = { jsonrpc: "2.0", id: body.id ?? 1, result: { value: 0 } };
      }
      const text = JSON.stringify(payload);
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    });
    await new Promise((resolve) => mockRpcServer.listen(0, "127.0.0.1", resolve));
    const mockRpcUrl = `http://127.0.0.1:${mockRpcServer.address().port}`;
    try {
      const keyDir = join(tmpRoot, "fresh-rpc-e2e");
      const res = await runCli(
        [
          "--code",
          INVITE_CODE,
          "--chain",
          "solana",
          "--solver",
          mock.httpsUrl,
          "--key-dir",
          keyDir,
          "--usd",
          "1",
          "--json",
        ],
        {
          NODE_EXTRA_CA_CERTS: mock.certPath,
          BLINDFILL_TEST_DCAP_ROOT_FINGERPRINT: mock.dcapRootFingerprint256,
          BLINDFILL_DEMO_ROOT: demoRootHex,
          BLINDFILL_RPC_SOLANA: mockRpcUrl,
        },
      );
      assert.equal(res.code, 0, `stdout=${res.stdout} stderr=${res.stderr}`);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.buy.walletIndex, 1004);
      assert.equal(parsed.buy.walletW, cleanSol);
      assert.equal(parsed.walletIndex, 1005);
      assert.equal(JSON.parse(readFileSync(parsed.keyFile, "utf8")).walletIndex, 1005);
      assert.equal(probedAddrs.some((p) => p.includes(dirtySolSpl)), true);
      assert.equal(probedAddrs.some((p) => p.includes(cleanSol)), true);
    } finally {
      await new Promise((resolve) => mockRpcServer.close(resolve));
    }
  });

  it("(l) supports HTTPS proxy CONNECT tunnel (--via-proxy, HTTPS_PROXY, NO_PROXY) and fails closed on non-200", async () => {
    const connectRequests = [];
    let rejectWithStatus = null;

    const proxyServer = createHttpServer((_req, res) => {
      res.writeHead(405);
      res.end("CONNECT only");
    });
    proxyServer.on("connect", (req, clientSocket, head) => {
      connectRequests.push({ url: req.url, proxyAuth: req.headers["proxy-authorization"] ?? null });
      if (rejectWithStatus) {
        clientSocket.write(`HTTP/1.1 ${rejectWithStatus} Proxy Denied\r\n\r\n`);
        clientSocket.end();
        return;
      }
      const [targetHost, targetPortStr] = String(req.url).split(":");
      const upstream = net.connect(Number(targetPortStr), targetHost, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head && head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
    });

    await new Promise((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
    const proxyPort = proxyServer.address().port;
    const proxyUrl = `http://127.0.0.1:${proxyPort}`;
    const authedProxyUrl = `http://proxyuser:secret_proxy_pass_99@127.0.0.1:${proxyPort}`;

    try {
      // 1. Unit check for schemeless proxy normalization, NO_PROXY / resolveProxyUrl, and safe malformed proxy errors
      assert.equal(normalizeProxyUrlString("proxy.corp:8080"), "http://proxy.corp:8080");
      assert.equal(normalizeProxyUrlString("https://proxy.corp:8443"), "https://proxy.corp:8443");
      assert.equal(shouldBypassProxy("solver.unrealized.trade", "unrealized.trade"), true);
      assert.equal(shouldBypassProxy("solver.unrealized.trade", ".unrealized.trade"), true);
      assert.equal(shouldBypassProxy("solver.unrealized.trade", "example.com"), false);
      assert.equal(
        resolveProxyUrl("https://solver.unrealized.trade", null, {
          HTTPS_PROXY: proxyUrl,
          NO_PROXY: "unrealized.trade",
        }),
        null,
      );
      assert.equal(
        resolveProxyUrl("https://solver.unrealized.trade", proxyUrl, {
          NO_PROXY: "unrealized.trade",
        }),
        proxyUrl,
      );
      assert.equal(
        resolveProxyUrl("https://solver.unrealized.trade", null, {
          HTTPS_PROXY: `127.0.0.1:${proxyPort}`,
        }),
        proxyUrl,
      );

      // Malformed proxy URL must never echo credentials in error output
      const badProxyInspect = await inspectLiveTlsSpkiSha256(mock.httpsUrl, {
        proxyUrl: "http://proxyuser:secret_bad_pw_777@[invalid-host",
      });
      assert.equal(badProxyInspect.spkiSha256, null);
      assert.match(badProxyInspect.error, /Invalid proxy URL/i);
      assert.equal(badProxyInspect.error.includes("secret_bad_pw_777"), false);

      const badCliProxy = await runCli([
        "--code",
        INVITE_CODE,
        "--via-proxy",
        "http://proxyuser:secret_bad_pw_777@[invalid-host",
        "--dry",
        "--json",
      ]);
      assert.notEqual(badCliProxy.code, 0);
      assert.match(JSON.parse(badCliProxy.stdout).error, /Invalid --via-proxy URL/i);
      assert.equal(`${badCliProxy.stdout}\n${badCliProxy.stderr}`.includes("secret_bad_pw_777"), false);

      // 2. Direct inspectLiveTlsSpkiSha256 via explicit proxy + Proxy-Authorization header
      rejectWithStatus = 403;
      const denied = await inspectLiveTlsSpkiSha256(mock.httpsUrl, { proxyUrl: authedProxyUrl });
      assert.equal(denied.spkiSha256, null);
      assert.equal(denied.viaProxy, true);
      assert.match(denied.error, /Proxy CONNECT.*failed with HTTP 403/);
      assert.equal(
        connectRequests[connectRequests.length - 1].proxyAuth,
        `Basic ${Buffer.from("proxyuser:secret_proxy_pass_99").toString("base64")}`,
      );

      // 3. End-to-end CLI subprocess with --via-proxy against local CONNECT proxy + HTTPS TDX server
      rejectWithStatus = null;
      connectRequests.length = 0;
      mock.reset();
      mock.state.attestationMode = "valid-tdx";

      const viaProxyRes = await runCli(
        [
          "--code",
          INVITE_CODE,
          "--solver",
          mock.httpsUrl,
          "--via-proxy",
          authedProxyUrl,
          "--key-dir",
          join(tmpRoot, "via-proxy-ok"),
          "--dry",
          "--json",
        ],
        {
          NODE_EXTRA_CA_CERTS: mock.certPath,
          BLINDFILL_TEST_DCAP_ROOT_FINGERPRINT: mock.dcapRootFingerprint256,
        },
      );
      assert.equal(viaProxyRes.code, 0, `stdout=${viaProxyRes.stdout} stderr=${viaProxyRes.stderr}`);
      const viaOut = JSON.parse(viaProxyRes.stdout);
      assert.equal(viaOut.ok, true);
      assert.equal(viaOut.attestation.clientVerifiedQuote, true);
      assert.equal(viaOut.attestation.tlsCertMatchesReportData, true);
      assert.equal(viaOut.attestation.tlsViaProxy, true);
      assert.equal(viaOut.attestation.liveTlsSpkiSha256, mock.certSpkiSha256);
      assert.equal(connectRequests.length, 1);
      assert.equal(connectRequests[0].url, `127.0.0.1:${mock.httpsPort}`);
      assert.equal(`${viaProxyRes.stdout}\n${viaProxyRes.stderr}`.includes("secret_proxy_pass_99"), false);

      // 4. End-to-end CLI subprocess via schemeless HTTPS_PROXY env var (and fail-closed on non-200)
      connectRequests.length = 0;
      const envProxyRes = await runCli(
        [
          "--code",
          INVITE_CODE,
          "--solver",
          mock.httpsUrl,
          "--key-dir",
          join(tmpRoot, "env-proxy-ok"),
          "--dry",
          "--json",
        ],
        {
          NODE_EXTRA_CA_CERTS: mock.certPath,
          BLINDFILL_TEST_DCAP_ROOT_FINGERPRINT: mock.dcapRootFingerprint256,
          HTTPS_PROXY: `127.0.0.1:${proxyPort}`,
        },
      );
      assert.equal(envProxyRes.code, 0, `stdout=${envProxyRes.stdout} stderr=${envProxyRes.stderr}`);
      assert.equal(JSON.parse(envProxyRes.stdout).attestation.tlsViaProxy, true);
      assert.equal(connectRequests.length, 1);

      rejectWithStatus = 502;
      const proxyFailRes = await runCli(
        [
          "--code",
          INVITE_CODE,
          "--solver",
          mock.httpsUrl,
          "--via-proxy",
          authedProxyUrl,
          "--key-dir",
          join(tmpRoot, "proxy-fail"),
          "--dry",
          "--json",
        ],
        {
          NODE_EXTRA_CA_CERTS: mock.certPath,
          BLINDFILL_TEST_DCAP_ROOT_FINGERPRINT: mock.dcapRootFingerprint256,
        },
      );
      assert.notEqual(proxyFailRes.code, 0);
      const proxyFailOut = JSON.parse(proxyFailRes.stdout);
      assert.match(proxyFailOut.error, /Proxy CONNECT.*502/);
      assert.equal(`${proxyFailRes.stdout}\n${proxyFailRes.stderr}`.includes("secret_proxy_pass_99"), false);

      // 5. Symlink-safe CLI direct execution
      const symlinkPath = join(tmpRoot, "blindfill-symlink-cli.mjs");
      symlinkSync(CLI_PATH, symlinkPath);
      const symlinkRes = await new Promise((resolve) => {
        const child = spawn(process.execPath, [symlinkPath, "--help"], { stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (c) => {
          stdout += c.toString("utf8");
        });
        child.stderr.on("data", (c) => {
          stderr += c.toString("utf8");
        });
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });
      assert.equal(symlinkRes.code, 0, `symlink stderr=${symlinkRes.stderr}`);
      assert.match(symlinkRes.stdout, /Usage:/);
    } finally {
      await new Promise((resolve) => proxyServer.close(resolve));
    }
  });

  it("(r) accepts optional leading 'try' subcommand in parseArgs and direct packages/sdk/bin/blindfill.mjs --help prints npx usage", async () => {
    const parsedWithTry = parseArgs(["try", "--code", "abc", "--dry"], {});
    assert.equal(parsedWithTry.code, "abc");
    assert.equal(parsedWithTry.dry, true);

    const parsedWithoutTry = parseArgs(["--code", "abc", "--dry"], {});
    assert.equal(parsedWithoutTry.code, "abc");
    assert.equal(parsedWithoutTry.dry, true);

    assert.throws(() => parseArgs(["--code", "abc", "try"], {}), /Unknown option: try/);

    const helpRes = await new Promise((resolve) => {
      const child = spawn(process.execPath, [PKG_CLI_PATH, "--help"], { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => {
        stdout += c.toString("utf8");
      });
      child.stderr.on("data", (c) => {
        stderr += c.toString("utf8");
      });
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
    assert.equal(helpRes.code, 0, `stderr=${helpRes.stderr}`);
    assert.match(helpRes.stdout, /npx -y @unrlzd\/blindfill@latest --code <INVITE_CODE> \[options\]/);
    assert.match(helpRes.stdout, /pnpm try -- --code <INVITE_CODE> \[options\]/);
  });

  it("(s) enforces Node.js >= 22.12.0 via assertSupportedNodeVersion", () => {
    assert.throws(
      () => assertSupportedNodeVersion("20.19.0"),
      /@unrlzd\/blindfill CLI requires Node\.js >= 22\.12\.0 \(found v20\.19\.0\)/,
    );
    assert.throws(
      () => assertSupportedNodeVersion("22.11.9"),
      /@unrlzd\/blindfill CLI requires Node\.js >= 22\.12\.0 \(found v22\.11\.9\)/,
    );
    assert.doesNotThrow(() => assertSupportedNodeVersion("22.12.0"));
    assert.doesNotThrow(() => assertSupportedNodeVersion("24.22.3"));
  });

  it("(t) invokes packages/sdk/bin/blindfill.mjs cleanly through a symlink (simulating node_modules/.bin/blindfill)", async () => {
    const binTmpDir = mkdtempSync(join(tmpdir(), "blindfill-bin-symlink-"));
    try {
      const binLink = join(binTmpDir, "blindfill");
      symlinkSync(PKG_CLI_PATH, binLink);
      const res = await new Promise((resolve) => {
        const child = spawn(process.execPath, [binLink, "--help"], { stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (c) => {
          stdout += c.toString("utf8");
        });
        child.stderr.on("data", (c) => {
          stderr += c.toString("utf8");
        });
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });
      assert.equal(res.code, 0, `symlink stderr=${res.stderr}`);
      assert.match(res.stdout, /Usage:/);
      assert.match(res.stdout, /npx -y @unrlzd\/blindfill@latest --code <INVITE_CODE> \[options\]/);
    } finally {
      rmSync(binTmpDir, { recursive: true, force: true });
    }
  });

  it("(u) formats upstream 521 HTML and 400 'Quoting for this pair is not available' cleanly in --json output without raw HTML/JSON blobs", async () => {
    for (const mode of ["521-html", "400-quoting-unavailable"]) {
      mock.reset();
      mock.state.quoteUpstreamFailure = mode;
      const res = await runCli([
        "--code",
        INVITE_CODE,
        "--solver",
        mock.httpUrl,
        "--key-dir",
        join(tmpRoot, `err-${mode}`),
        "--dry",
        "--json",
        "--allow-non-tee",
      ]);
      assert.notEqual(res.code, 0);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, false);
      assert.equal(
        parsed.error,
        "NEAR Intents private settlement is temporarily unavailable. No funds were moved — please try again shortly.",
      );
      assert.equal(parsed.error.includes("<!DOCTYPE"), false);
      assert.equal(parsed.error.includes("<html"), false);
      assert.equal(parsed.error.includes("correlationId"), false);
      assert.equal(parsed.error.includes("{"), false);
      assert.equal(parsed.error.toLowerCase().includes("1click is down"), false);
    }
  });

  it("(v) supports --chain bnb buy + 4-step Four.meme sweep signing (solver-bound only) and rejects rogue sweep destination or calldata", async () => {
    mock.reset();
    const okRes = await runCli([
      "--code",
      INVITE_CODE,
      "--solver",
      mock.httpUrl,
      "--key-dir",
      join(tmpRoot, "bnb-ok"),
      "--chain",
      "bnb",
      "--usd",
      "1",
      "--json",
      "--allow-non-tee",
    ]);
    assert.equal(okRes.code, 0, `bnb buy+sell stderr=${okRes.stderr}\nstdout=${okRes.stdout}`);
    const okJson = JSON.parse(okRes.stdout);
    assert.equal(okJson.ok, true);
    assert.equal(okJson.token.symbol, "CAKE");
    assert.equal(okJson.buy.status, "FILLED");
    assert.equal(okJson.sell.status, "FILLED");
    assert.equal(mock.state.calls.includes("POST /v1/sell-submit"), true);

    for (const rogueMode of ["bnb-rogue-sweep-to", "bnb-sweep-calldata"]) {
      mock.reset();
      mock.state.maliciousSellMode = rogueMode;
      const badRes = await runCli([
        "--code",
        INVITE_CODE,
        "--solver",
        mock.httpUrl,
        "--key-dir",
        join(tmpRoot, `bnb-${rogueMode}`),
        "--chain",
        "bnb",
        "--usd",
        "1",
        "--json",
        "--allow-non-tee",
      ]);
      assert.notEqual(badRes.code, 0, `expected failure for ${rogueMode}`);
      const badJson = JSON.parse(badRes.stdout);
      assert.equal(badJson.ok, false);
      assert.match(badJson.error, /non-zero native value/i);
      assert.equal(mock.state.calls.includes("POST /v1/sell-submit"), false);
    }
  });

  it("(w) parses --nym / --nym-ipr, rejects http:// under --nym, and enforces fail-closed CLI MixGuard", async () => {
    const parsed = parseArgs(["--code", INVITE_CODE, "--chain", "bnb", "--nym", "--nym-ipr", "addr123"], {});
    assert.equal(parsed.nym, true);
    assert.equal(parsed.nymIpr, "addr123");

    assert.throws(
      () => parseArgs(["--code", INVITE_CODE, "--solver", "http://127.0.0.1:8080", "--nym"], {}),
      /requires an https:\/\//i,
    );
    assert.throws(
      () => parseArgs(["--code", INVITE_CODE, "--nym-ipr", "abc"], {}),
      /--nym-ipr requires --nym/i,
    );
    assert.throws(
      () => parseArgs(["--code", INVITE_CODE, "--nym", "--via-proxy", "http://127.0.0.1:8080"], {}),
      /--via-proxy cannot be combined with --nym/i,
    );

    const allowed = buildNymAllowedHosts("https://solver.unrealized.trade", {});
    assert.equal(allowed.has("solver.unrealized.trade"), true);
    assert.equal(allowed.has("bsc-rpc.publicnode.com"), true);
    assert.equal(allowed.has("api.ipify.org"), true);

    for (const bad of [
      "http://solver.unrealized.trade/v1/attestation",
      "https://1.2.3.4/v1/quote",
      "https://2130706433/v1/quote",
      "https://[::1]/healthz",
      "https://user:pass@solver.unrealized.trade/v1/quote",
      "https://evil.example/v1/quote",
    ]) {
      assert.throws(() => validateNymCliUrl(bad, allowed), MixGuardBypassBlockedError);
    }

    // Fail-closed when tunnel is not ready: 0 clearnet calls
    let clearnetCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      clearnetCalls += 1;
      throw new Error("must not call clearnet fetch");
    };
    try {
      const guardedNotReady = createCliNymFetch({
        mixFetchFn: async () => new Response("{}", { status: 200 }),
        isReady: () => false,
        allowedHosts: allowed,
      });
      await assert.rejects(
        () => guardedNotReady("https://solver.unrealized.trade/v1/attestation"),
        MixGuardBypassBlockedError,
      );
      assert.equal(guardedNotReady.getStats().blockedAttempts, 1);
      assert.equal(clearnetCalls, 0);

      // Ready tunnel routes through mixFetch with redirect: "error"
      const seen = [];
      const guardedReady = createCliNymFetch({
        mixFetchFn: async (url, init) => {
          seen.push({ url, redirect: init?.redirect });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
        isReady: () => true,
        allowedHosts: allowed,
      });
      const okRes = await guardedReady("https://solver.unrealized.trade/v1/attestation");
      assert.equal(okRes.ok, true);
      assert.equal(seen.length, 1);
      assert.equal(seen[0].url, "https://solver.unrealized.trade/v1/attestation");
      assert.equal(seen[0].redirect, "error");
      assert.equal(guardedReady.getStats().routedRequests, 1);
      assert.equal(clearnetCalls, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("(x) fails closed with actionable error when --nym is run without @nymproject/mix-fetch installed", async () => {
    const hookPath = join(tmpRoot, "block-nym-import.mjs");
    writeFileSync(
      hookPath,
      [
        'import { registerHooks } from "node:module";',
        "registerHooks({",
        "  resolve(specifier, context, nextResolve) {",
        '    if (specifier === "@nymproject/mix-fetch") {',
        '      const err = new Error("Cannot find package \'@nymproject/mix-fetch\'");',
        '      err.code = "ERR_MODULE_NOT_FOUND";',
        "      throw err;",
        "    }",
        "    return nextResolve(specifier, context);",
        "  },",
        "});",
      ].join("\n"),
    );
    const res = await runCli(
      [
        "--code",
        INVITE_CODE,
        "--chain",
        "bnb",
        "--nym",
        "--dry",
        "--json",
        "--key-dir",
        join(tmpRoot, "nym-missing"),
      ],
      { NODE_OPTIONS: `--import=${hookPath}` },
    );
    assert.notEqual(res.code, 0);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, false);
    assert.match(parsed.error, /npx -y -p @nymproject\/mix-fetch@3\.1\.2 -p @unrlzd\/blindfill@latest/);
  });

  it("(y) --nym --dry --json returns { nymStarted: true } and exits cleanly despite dangling Nym WASM timers", async () => {
    mock.reset();
    const mockNymPath = join(tmpRoot, "mock-nym-timer.mjs");
    writeFileSync(
      mockNymPath,
      [
        `const MOCK_HTTP = ${JSON.stringify(mock.httpUrl)};`,
        "let danglingTimer = null;",
        "export async function setupMixTunnel() {",
        "  // Simulate @nymproject/mix-tunnel leaving a ref'd timer handle alive after disconnect",
        "  danglingTimer = setInterval(() => {}, 60_000);",
        "}",
        "export async function getTunnelState() { return { state: 'ready' }; }",
        "export async function disconnectMixTunnel() { /* intentionally leaves danglingTimer ref'd */ }",
        "export async function mixFetch(url, init) {",
        "  const u = new URL(String(url));",
        "  if (u.hostname === 'api.ipify.org') {",
        "    return new Response(JSON.stringify({ ip: '198.51.100.42' }), { status: 200, headers: { 'content-type': 'application/json' } });",
        "  }",
        "  if (u.pathname === '/api/catalog') {",
        "    return globalThis.fetch(`${MOCK_HTTP}/v1/tokens`, { method: 'GET' });",
        "  }",
        "  const target = `${MOCK_HTTP}${u.pathname}${u.search}`;",
        "  return globalThis.fetch(target, { method: init?.method ?? 'GET', headers: init?.headers, body: init?.body });",
        "}",
      ].join("\n"),
    );
    const hookPath = join(tmpRoot, "hook-nym-timer.mjs");
    writeFileSync(
      hookPath,
      [
        'import { registerHooks } from "node:module";',
        `const TARGET = ${JSON.stringify(pathToFileURL(mockNymPath).href)};`,
        "registerHooks({",
        "  resolve(specifier, context, nextResolve) {",
        '    if (specifier === "@nymproject/mix-fetch") return { url: TARGET, shortCircuit: true };',
        "    return nextResolve(specifier, context);",
        "  },",
        "});",
      ].join("\n"),
    );

    const t0 = Date.now();
    const res = await runCli(
      [
        "--code",
        INVITE_CODE,
        "--chain",
        "bnb",
        "--nym",
        "--dry",
        "--json",
        "--allow-non-tee",
        "--solver",
        "https://solver.unrealized.trade",
        "--key-dir",
        join(tmpRoot, "nym-dry-exit"),
      ],
      { NODE_OPTIONS: `--import=${hookPath}` },
    );
    const elapsedMs = Date.now() - t0;
    assert.equal(res.code, 0, `expected exit 0, stderr=${res.stderr}`);
    assert.ok(elapsedMs < 15_000, `expected prompt exit, took ${elapsedMs}ms`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.nym?.enabled, true);
    assert.equal(parsed.nym?.exitIp, "198.51.100.42");
  });
});
