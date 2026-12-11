#!/usr/bin/env node
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { pathToFileURL } from "node:url";

const DEFAULT_SOLVER_URL = "https://solver.unrealized.trade";
const PINNED_TDX_MRTD =
  "2a674327c50218dba880066b349b8d559d749ed68dce33fd651c184a877d084b07a9e583767a7ad5da13ed91deec2b70";
const FAR_USDC = "nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";
const SUPPORTED_CHAINS = new Set(["solana", "base", "robinhood", "near"]);
const PREFERRED_SYMBOL = {
  solana: "JUP",
  base: "AERO",
  robinhood: "CASHCAT",
  near: "RHEA",
};
const ALLOWED_EVM_ROUTERS = {
  base: new Set([
    "0x5567954cd026cebfe486062cb75848e0f1c12e58", // Relay Router (Base)
    "0xf5042e6ffac5a625d4e7848e0b01373d8eb9e222", // Relay Router v2
    "0xcf77a3ba9a5ca399b7c97c74d54e5b1beb874e43", // Aerodrome Router
    "0x2626664c2603336e57b271c5c0b26f421741e481", // Uniswap SwapRouter02
  ]),
  robinhood: new Set([
    "0x5567954cd026cebfe486062cb75848e0f1c12e58", // Relay Router (Robinhood)
    "0xf5042e6ffac5a625d4e7848e0b01373d8eb9e222", // Relay Router v2
    "0x03ce954107b1a675826b33b310218913841d5052", // Synthra Router
  ]),
};
const NEAR_DEX_ROUTER = "v2.ref-finance.near";
const SOLANA_SYSTEM_PROGRAM = "11111111111111111111111111111111";
const SOLANA_PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const MAX_PUMP_UVA_RENT_LAMPORTS = 1_346_200n;

const HEX_64_RE = /^[0-9a-f]{64}$/i;
const EVM_ADDR_RE = /^0x[0-9a-f]{40}$/i;
const SERVER_ROOT_HEX_RE = /^(?:[0-9a-f]{64}|[0-9a-f]{128})$/i;
const SDK_DIST_PATH = join(import.meta.dirname, "..", "packages", "sdk", "dist", "index.mjs");

const USAGE = `Usage:
  pnpm try -- --code <INVITE_CODE> [options]
  node scripts/try-invite.mjs --code <INVITE_CODE> [options]

Options:
  --code <INVITE_CODE>       Invite code (or set BLINDFILL_INVITE_CODE)
  --chain <chain>            solana | base | robinhood | near (default: solana)
  --usd <amount>             Buy size in USD, 0.25 to 5 (default: 1)
  --solver <url>             Solver base URL (default: ${DEFAULT_SOLVER_URL})
  --dry                      Verify attestation, login, quote, and payload only (0 spend)
  --buy-only                 Stop after buy fill without selling back to intents.far
  --json                     Emit single JSON object on stdout; logs go to stderr
  --key-dir <dir>            Device key directory (default: ~/.blindfill-cli)
  --allow-gateway-tls        Allow outer Phala TEE Gateway TLS cert mismatch (opt-in)
  --allow-non-tee            Permit non-TEE / HTTP / unpinned MRTD solver (local dev/tests only)
  -h, --help                 Show this help message

Environment:
  BLINDFILL_INVITE_CODE      Invite code (alternative to --code)
  BLINDFILL_DEMO_ROOT        Optional 64- or 128-char hex root from browser session for live trades
                             on an already-bound invite (env var only; never accepted as a CLI flag)`;

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "CliUsageError";
  }
}

function parseArgs(argv, env) {
  const opts = {
    code: typeof env.BLINDFILL_INVITE_CODE === "string" ? env.BLINDFILL_INVITE_CODE.trim() : "",
    demoRootHex: null,
    chain: "solana",
    usd: 1,
    solver: DEFAULT_SOLVER_URL,
    dry: false,
    buyOnly: false,
    json: false,
    keyDir: join(homedir(), ".blindfill-cli"),
    allowGatewayTls: false,
    allowNonTee: false,
    help: false,
  };

  const valueFlags = new Set(["--code", "--chain", "--usd", "--solver", "--key-dir"]);
  let i = 0;
  while (i < argv.length) {
    const raw = argv[i];
    if (raw === "--") {
      i += 1;
      continue;
    }
    if (raw === "-h" || raw === "--help") {
      opts.help = true;
      i += 1;
      continue;
    }
    if (raw === "--dry") {
      opts.dry = true;
      i += 1;
      continue;
    }
    if (raw === "--buy-only") {
      opts.buyOnly = true;
      i += 1;
      continue;
    }
    if (raw === "--json") {
      opts.json = true;
      i += 1;
      continue;
    }
    if (raw === "--allow-gateway-tls") {
      opts.allowGatewayTls = true;
      i += 1;
      continue;
    }
    if (raw === "--allow-non-tee") {
      opts.allowNonTee = true;
      i += 1;
      continue;
    }

    let flag = raw;
    let val;
    const eqIdx = raw.indexOf("=");
    if (eqIdx > 0 && raw.startsWith("--")) {
      flag = raw.slice(0, eqIdx);
      val = raw.slice(eqIdx + 1);
    }

    if (!valueFlags.has(flag)) {
      throw new CliUsageError(`Unknown option: ${raw}`);
    }
    if (val === undefined) {
      if (i + 1 >= argv.length) {
        throw new CliUsageError(`Missing value for ${flag}`);
      }
      val = argv[i + 1];
      i += 2;
    } else {
      i += 1;
    }

    if (flag === "--code") {
      opts.code = val.trim();
    } else if (flag === "--chain") {
      opts.chain = val.trim().toLowerCase();
    } else if (flag === "--usd") {
      opts.usd = Number(val);
    } else if (flag === "--solver") {
      opts.solver = val.trim();
    } else if (flag === "--key-dir") {
      opts.keyDir = val.trim();
    }
  }

  if (opts.help) return opts;

  const rawDemoRoot = typeof env.BLINDFILL_DEMO_ROOT === "string" ? env.BLINDFILL_DEMO_ROOT.trim() : "";
  if (rawDemoRoot) {
    if (!SERVER_ROOT_HEX_RE.test(rawDemoRoot)) {
      throw new CliUsageError(
        "Invalid BLINDFILL_DEMO_ROOT env var (expected strict 64-char or 128-char hex string)",
      );
    }
    opts.demoRootHex = rawDemoRoot.toLowerCase();
  }

  if (!opts.code) {
    throw new CliUsageError("Missing required --code <INVITE_CODE> (or BLINDFILL_INVITE_CODE env var)");
  }
  if (!SUPPORTED_CHAINS.has(opts.chain)) {
    throw new CliUsageError(`Unsupported --chain "${opts.chain}". Expected: solana | base | robinhood | near`);
  }
  if (!Number.isFinite(opts.usd) || opts.usd < 0.25 || opts.usd > 5) {
    throw new CliUsageError(`Invalid --usd "${opts.usd}". Expected a number between 0.25 and 5`);
  }
  let parsedSolver;
  try {
    parsedSolver = new URL(opts.solver);
  } catch {
    throw new CliUsageError(`Invalid --solver URL: ${opts.solver}`);
  }
  if (parsedSolver.protocol !== "https:" && parsedSolver.protocol !== "http:") {
    throw new CliUsageError(`Unsupported --solver protocol: ${parsedSolver.protocol}`);
  }
  opts.solver = parsedSolver.toString().replace(/\/+$/, "");

  if (!opts.keyDir) {
    throw new CliUsageError("--key-dir must be a non-empty directory path");
  }

  return opts;
}

function formatErrorValue(errVal, fallback) {
  if (typeof errVal === "string" && errVal.trim()) {
    return errVal.trim().slice(0, 500);
  }
  if (errVal !== undefined && errVal !== null) {
    try {
      const serialized = JSON.stringify(errVal);
      if (serialized) return serialized.slice(0, 500);
    } catch {
      return String(errVal).slice(0, 500);
    }
  }
  return fallback;
}

function redactSecrets(text, secrets) {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

function hexToBytes(hex) {
  const clean = hex.replace(/^0x/i, "").trim();
  if (clean.length === 0 || clean.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(clean)) {
    throw new Error("Invalid hex byte string");
  }
  return new Uint8Array(Buffer.from(clean, "hex"));
}

function sameChainAddress(chain, a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (chain === "solana") return a.trim() === b.trim();
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

async function loadSdk() {
  if (!existsSync(SDK_DIST_PATH)) {
    throw new Error("Run pnpm build first");
  }
  try {
    return await import(pathToFileURL(SDK_DIST_PATH).href);
  } catch (err) {
    if (err && (err.code === "ERR_MODULE_NOT_FOUND" || err.code === "ENOENT")) {
      throw new Error("Run pnpm build first");
    }
    throw err;
  }
}

async function fetchJson(url, init = {}, timeoutMs = 15_000) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${new URL(url).pathname}: ${text.slice(0, 200)}`);
    }
    throw new Error(`Invalid JSON from ${new URL(url).pathname}`);
  }
  if (!res.ok) {
    const rawErr = data?.error ?? data?.message;
    throw new Error(formatErrorValue(rawErr, `HTTP ${res.status} from ${new URL(url).pathname}`));
  }
  return data;
}

async function inspectLiveTlsSpkiSha256(solverUrl) {
  const parsed = new URL(solverUrl);
  if (parsed.protocol !== "https:") return { spkiSha256: null, error: null };
  const host = parsed.hostname;
  const port = parsed.port ? Number(parsed.port) : 443;

  return await new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const socket = tls.connect(
      {
        host,
        port,
        servername: host,
        rejectUnauthorized: true,
      },
      () => {
        try {
          const peer = socket.getPeerCertificate(false);
          socket.end();
          if (!peer || !peer.raw || peer.raw.length === 0) {
            finish({ spkiSha256: null, error: "Empty peer TLS certificate" });
            return;
          }
          const cert = new X509Certificate(peer.raw);
          const spkiDer = cert.publicKey.export({ type: "spki", format: "der" });
          const spkiSha256 = createHash("sha256").update(spkiDer).digest("hex");
          finish({ spkiSha256, error: null });
        } catch (err) {
          socket.destroy();
          finish({ spkiSha256: null, error: err instanceof Error ? err.message : String(err) });
        }
      },
    );

    socket.setTimeout(10_000, () => {
      socket.destroy();
      finish({ spkiSha256: null, error: "TLS peer certificate inspection timed out" });
    });

    socket.on("error", (err) => {
      socket.destroy();
      finish({ spkiSha256: null, error: err instanceof Error ? err.message : String(err) });
    });
  });
}

function saveKeyState(keyFile, state) {
  const tmpFile = `${keyFile}.tmp.${process.pid}.${Date.now()}`;
  const serialized = `${JSON.stringify(state, null, 2)}\n`;
  writeFileSync(tmpFile, serialized, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmpFile, 0o600);
  renameSync(tmpFile, keyFile);
  chmodSync(keyFile, 0o600);
}

function loadOrCreateDeviceKey(keyDir, inviteCode, envDemoRootHex = null) {
  mkdirSync(keyDir, { recursive: true, mode: 0o700 });
  chmodSync(keyDir, 0o700);

  const hash12 = createHash("sha256").update(inviteCode, "utf8").digest("hex").slice(0, 12);
  const keyFile = join(keyDir, `invite-${hash12}.json`);

  if (envDemoRootHex) {
    const normalizedRoot = envDemoRootHex.toLowerCase();
    const nowIso = new Date().toISOString();
    const existed = existsSync(keyFile);
    if (existed) {
      try {
        const raw = JSON.parse(readFileSync(keyFile, "utf8"));
        if (
          typeof raw?.deviceRootHex === "string" &&
          raw.deviceRootHex.toLowerCase() === normalizedRoot &&
          Number.isInteger(raw.walletIndex) &&
          raw.walletIndex >= 0
        ) {
          chmodSync(keyFile, 0o600);
          return {
            keyFile,
            created: false,
            updated: false,
            pendingPersist: false,
            state: {
              version: 1,
              deviceRootHex: normalizedRoot,
              walletIndex: raw.walletIndex,
              createdAt: typeof raw.createdAt === "string" ? raw.createdAt : nowIso,
              updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : nowIso,
            },
          };
        }
      } catch {
        // Existing file unreadable/corrupt; will overwrite atomically after binding check
      }
      // Defer overwriting an existing different key until /v1/demo/login confirms BLINDFILL_DEMO_ROOT matches
      return {
        keyFile,
        created: false,
        updated: true,
        pendingPersist: true,
        state: {
          version: 1,
          deviceRootHex: normalizedRoot,
          walletIndex: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      };
    }
    const state = {
      version: 1,
      deviceRootHex: normalizedRoot,
      walletIndex: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    saveKeyState(keyFile, state);
    return { keyFile, created: true, updated: false, pendingPersist: false, state };
  }

  if (existsSync(keyFile)) {
    const raw = JSON.parse(readFileSync(keyFile, "utf8"));
    if (typeof raw?.deviceRootHex !== "string" || !SERVER_ROOT_HEX_RE.test(raw.deviceRootHex)) {
      throw new Error(`Corrupt deviceRootHex in key file ${keyFile}`);
    }
    if (!Number.isInteger(raw.walletIndex) || raw.walletIndex < 0) {
      throw new Error(`Corrupt walletIndex in key file ${keyFile}`);
    }
    chmodSync(keyFile, 0o600);
    return {
      keyFile,
      created: false,
      updated: false,
      pendingPersist: false,
      state: {
        version: 1,
        deviceRootHex: raw.deviceRootHex.toLowerCase(),
        walletIndex: raw.walletIndex,
        createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date().toISOString(),
        updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
      },
    };
  }

  const nowIso = new Date().toISOString();
  const state = {
    version: 1,
    deviceRootHex: randomBytes(32).toString("hex"),
    walletIndex: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  saveKeyState(keyFile, state);
  return { keyFile, created: true, updated: false, pendingPersist: false, state };
}

function selectToken(tokens, chain) {
  const verified = tokens.filter((t) => t.chain === chain && t.verifiedPool !== false);
  if (verified.length === 0) {
    throw new Error(`No verified catalog tokens available for chain "${chain}"`);
  }
  const preferred = PREFERRED_SYMBOL[chain];
  const hit = preferred
    ? verified.find((t) => typeof t.symbol === "string" && t.symbol.toUpperCase() === preferred)
    : undefined;
  return hit ?? verified[0];
}

function verifyExactIntentAmount(payloadStr, expectedPayAmount) {
  const parsed = JSON.parse(payloadStr);
  let movedTotal = 0n;
  for (const act of parsed.intents ?? []) {
    for (const amt of Object.values(act.tokens ?? {})) {
      movedTotal += BigInt(amt);
    }
  }
  if (movedTotal !== BigInt(expectedPayAmount)) {
    throw new Error(`Transfer intent total ${movedTotal} != quoted payAmount ${expectedPayAmount}`);
  }
}

function readCompactU16(bytes, offset) {
  let value = 0;
  let shift = 0;
  let pos = offset;
  for (let i = 0; i < 3; i++) {
    if (pos >= bytes.length) throw new Error("Truncated Solana compact-u16");
    const byte = bytes[pos++];
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value, next: pos };
    }
    shift += 7;
  }
  throw new Error("Invalid Solana compact-u16 encoding");
}

function verifySolanaExitTx(txBase64, walletAddressW, expectedSolverSolanaAddr, sdk) {
  if (typeof txBase64 !== "string" || !txBase64.trim()) {
    throw new Error("Solana sell signingPayload missing txBase64");
  }
  const raw = sdk.fromBase64(txBase64);
  const sigCountInfo = readCompactU16(raw, 0);
  const sigCount = sigCountInfo.value;
  const msgOffset = sigCountInfo.next + sigCount * 64;
  if (sigCount < 1 || msgOffset >= raw.length) {
    throw new Error("Malformed Solana exit transaction wire bytes");
  }

  const msg = raw.subarray(msgOffset);
  let pos = 0;
  if ((msg[0] & 0x80) !== 0) {
    const version = msg[0] & 0x7f;
    if (version !== 0) {
      throw new Error(`Unsupported Solana VersionedTransaction version ${version}`);
    }
    pos = 1;
  }
  if (pos + 3 > msg.length) throw new Error("Truncated Solana message header");
  const numRequiredSignatures = msg[pos];
  pos += 3;
  if (numRequiredSignatures !== sigCount) {
    throw new Error(`Solana signature count mismatch (header=${numRequiredSignatures}, wire=${sigCount})`);
  }

  const keysInfo = readCompactU16(msg, pos);
  pos = keysInfo.next;
  if (keysInfo.value < numRequiredSignatures || pos + keysInfo.value * 32 > msg.length) {
    throw new Error("Truncated Solana static account keys");
  }
  const staticKeys = [];
  for (let i = 0; i < keysInfo.value; i++) {
    staticKeys.push(sdk.b58Encode(msg.subarray(pos, pos + 32)));
    pos += 32;
  }

  const feePayer = staticKeys[0];
  if (feePayer !== expectedSolverSolanaAddr) {
    throw new Error(
      `Refusing Solana sell: fee payer ${feePayer} does not match expected solver ${expectedSolverSolanaAddr}`,
    );
  }
  const requiredSigners = staticKeys.slice(0, numRequiredSignatures);
  const walletIndexInTx = requiredSigners.indexOf(walletAddressW);
  if (walletIndexInTx <= 0) {
    throw new Error(`Refusing Solana sell: wallet W ${walletAddressW} is not a non-payer required signer`);
  }

  // Skip 32-byte recentBlockhash
  if (pos + 32 > msg.length) throw new Error("Truncated Solana recentBlockhash");
  pos += 32;

  const ixCountInfo = readCompactU16(msg, pos);
  pos = ixCountInfo.next;
  const hasPumpProgram = staticKeys.includes(SOLANA_PUMP_PROGRAM);

  for (let i = 0; i < ixCountInfo.value; i++) {
    if (pos >= msg.length) throw new Error("Truncated Solana compiled instruction");
    const programIdIndex = msg[pos++];
    if (programIdIndex >= staticKeys.length) {
      throw new Error(`Refusing Solana sell: instruction ${i} references non-static program index ${programIdIndex}`);
    }
    const acctInfo = readCompactU16(msg, pos);
    pos = acctInfo.next;
    if (pos + acctInfo.value > msg.length) throw new Error("Truncated Solana instruction accounts");
    const acctIndices = Array.from(msg.subarray(pos, pos + acctInfo.value));
    pos += acctInfo.value;

    const dataInfo = readCompactU16(msg, pos);
    pos = dataInfo.next;
    if (pos + dataInfo.value > msg.length) throw new Error("Truncated Solana instruction data");
    const ixData = msg.subarray(pos, pos + dataInfo.value);
    pos += dataInfo.value;

    const programId = staticKeys[programIdIndex];
    if (programId === SOLANA_SYSTEM_PROGRAM && acctIndices[0] === walletIndexInTx) {
      const disc = ixData.length >= 4 ? new DataView(ixData.buffer, ixData.byteOffset, ixData.byteLength).getUint32(0, true) : -1;
      const toKey = acctIndices[1] !== undefined && acctIndices[1] < staticKeys.length ? staticKeys[acctIndices[1]] : null;
      const lamports =
        disc === 2 && ixData.length >= 12
          ? new DataView(ixData.buffer, ixData.byteOffset, ixData.byteLength).getBigUint64(4, true)
          : null;
      const isBoundedPumpUvaReclaim =
        hasPumpProgram &&
        disc === 2 &&
        toKey === expectedSolverSolanaAddr &&
        lamports !== null &&
        lamports <= MAX_PUMP_UVA_RENT_LAMPORTS;
      if (!isBoundedPumpUvaReclaim) {
        throw new Error(
          `Refusing Solana sell: SystemProgram instruction ${i} attempts to transfer/modify SOL from wallet W`,
        );
      }
    }
  }
}

function verifyAndSignSellPayload(params) {
  const { chain, tokenAddress, deliveredAmount, expectedSolverChainAddr, wallet, signingPayload, sdk } = params;
  if (!signingPayload || typeof signingPayload !== "object") {
    throw new Error("Solver prepareSell returned missing signingPayload");
  }

  if (chain === "solana") {
    if (signingPayload.kind !== "solana-vtx") {
      throw new Error(`Expected solana-vtx signingPayload for solana, got ${signingPayload.kind}`);
    }
    verifySolanaExitTx(signingPayload.txBase64, wallet.address, expectedSolverChainAddr, sdk);
    return {
      kind: "solana-vtx",
      signedTxBase64: sdk.signSolanaVersionedTx(
        signingPayload.txBase64,
        wallet.address,
        wallet.privateKey,
      ),
    };
  }

  if (chain === "near") {
    if (signingPayload.kind !== "near-delegate") {
      throw new Error(`Expected near-delegate signingPayload for near, got ${signingPayload.kind}`);
    }
    if (signingPayload.receiverId.toLowerCase() !== tokenAddress.toLowerCase()) {
      throw new Error(`Refusing NEAR sell targeting unexpected receiver ${signingPayload.receiverId}`);
    }
    if (!Array.isArray(signingPayload.actions) || signingPayload.actions.length !== 1) {
      throw new Error(`Refusing NEAR DelegateAction with unexpected action count (${signingPayload.actions?.length ?? 0})`);
    }
    const act = signingPayload.actions[0];
    if (act.methodName !== "ft_transfer_call") {
      throw new Error(`Refusing NEAR DelegateAction with non-ft_transfer_call method "${act.methodName}"`);
    }
    if (String(act.deposit) !== "1") {
      throw new Error(`Refusing NEAR ft_transfer_call with deposit "${act.deposit}" (expected "1")`);
    }
    let parsedArgs;
    try {
      parsedArgs = JSON.parse(act.argsJson);
    } catch {
      throw new Error("Refusing NEAR ft_transfer_call with non-JSON args");
    }
    if (parsedArgs?.amount !== deliveredAmount) {
      throw new Error(
        `Refusing NEAR ft_transfer_call with amount "${parsedArgs?.amount}" (expected "${deliveredAmount}")`,
      );
    }
    if (parsedArgs?.receiver_id !== NEAR_DEX_ROUTER) {
      throw new Error(
        `Refusing NEAR ft_transfer_call to unexpected router "${parsedArgs?.receiver_id}" (expected "${NEAR_DEX_ROUTER}")`,
      );
    }
    if (typeof parsedArgs?.msg === "string" && parsedArgs.msg.trim().startsWith("{")) {
      let innerMsg;
      try {
        innerMsg = JSON.parse(parsedArgs.msg);
      } catch {
        throw new Error("Refusing NEAR ft_transfer_call with malformed swap msg JSON");
      }
      if (
        innerMsg?.swap_out_recipient &&
        !sameChainAddress("near", innerMsg.swap_out_recipient, expectedSolverChainAddr)
      ) {
        throw new Error(
          `Refusing NEAR sell swap_out_recipient "${innerMsg.swap_out_recipient}" != solver "${expectedSolverChainAddr}"`,
        );
      }
    }

    const signed = sdk.signNearDelegateAction(
      {
        senderId: wallet.address,
        publicKey: wallet.publicKey,
        nonce: BigInt(signingPayload.nonce),
        maxBlockHeight: BigInt(signingPayload.maxBlockHeight),
        receiverId: signingPayload.receiverId,
        actions: signingPayload.actions.map((a) => ({
          methodName: a.methodName,
          argsJson: a.argsJson,
          gas: BigInt(a.gas),
          deposit: BigInt(a.deposit),
        })),
      },
      wallet.privateKey,
    );
    return { kind: "near-delegate", ...signed };
  }

  if (signingPayload.kind !== "evm-steps") {
    throw new Error(`Expected evm-steps signingPayload for ${chain}, got ${signingPayload.kind}`);
  }
  const expectedChainId = chain === "base" ? 8453 : 4663;
  const allowedRouters = ALLOWED_EVM_ROUTERS[chain];
  const { chainId, steps } = signingPayload;
  if (chainId !== expectedChainId || !Array.isArray(steps) || steps.length === 0 || steps.length > 3) {
    throw new Error(`Refusing EVM sell with unexpected chainId ${chainId} or step count ${steps?.length ?? 0}`);
  }
  const maxApproveAmt = BigInt(deliveredAmount);
  for (const s of steps) {
    if (typeof s.to !== "string" || !EVM_ADDR_RE.test(s.to)) {
      throw new Error(`Refusing EVM sell step with invalid target address "${s.to}"`);
    }
    if (BigInt(s.value || "0") !== 0n) {
      throw new Error(`Refusing EVM sell step with non-zero native ETH value ${s.value}`);
    }
    const targetLower = s.to.toLowerCase();
    const dataLower = typeof s.data === "string" ? s.data.toLowerCase() : "";
    if (targetLower === tokenAddress.toLowerCase()) {
      if (!dataLower.startsWith("0x095ea7b3") || !/^0x[0-9a-f]{136}$/.test(dataLower)) {
        throw new Error("Refusing EVM token call that is not a standard ERC-20 approve(address,uint256)");
      }
      const spender = `0x${dataLower.slice(34, 74)}`;
      if (!allowedRouters.has(spender)) {
        throw new Error(`Refusing ERC-20 approve to unallowlisted spender ${spender}`);
      }
      const approveAmt = BigInt(`0x${dataLower.slice(74, 138)}`);
      if (approveAmt <= 0n || approveAmt > maxApproveAmt) {
        throw new Error(`Refusing ERC-20 approve amount ${approveAmt} exceeding delivered ${maxApproveAmt}`);
      }
    } else {
      if (!allowedRouters.has(targetLower)) {
        throw new Error(`Refusing EVM sell step targeting unallowlisted contract ${s.to}`);
      }
      if (!/^0x[0-9a-f]{8,}$/.test(dataLower)) {
        throw new Error("Refusing EVM router step with empty or malformed calldata");
      }
    }
  }
  return {
    kind: "evm-steps",
    signedTxsHex: steps.map((s) =>
      sdk.signEvmTransaction(
        {
          chainId,
          nonce: s.nonce,
          maxPriorityFeePerGas: BigInt(s.maxPriorityFeePerGas),
          maxFeePerGas: BigInt(s.maxFeePerGas),
          gasLimit: BigInt(s.gasLimit),
          to: s.to,
          value: BigInt(s.value || "0"),
          data: s.data,
        },
        wallet.privateKey,
      ),
    ),
  };
}

async function readPrivateUsdcBalance(rail, far) {
  try {
    await rail.authenticate(far.account, (p) => far.signRawPayload(p));
    const balances = await rail.getPrivateBalance(far.account);
    const hit = balances.find((b) => b.tokenId === FAR_USDC || b.tokenId.endsWith(`:${FAR_USDC}`));
    return Number(hit?.available ?? 0) / 1_000_000;
  } catch {
    return null;
  }
}

async function main() {
  const startedAt = performance.now();
  const secrets = new Set();
  if (typeof process.env.BLINDFILL_DEMO_ROOT === "string") {
    const rawEnvRoot = process.env.BLINDFILL_DEMO_ROOT.trim();
    if (rawEnvRoot) {
      secrets.add(rawEnvRoot);
      secrets.add(rawEnvRoot.toLowerCase());
      secrets.add(rawEnvRoot.toUpperCase());
    }
  }
  const rawArgv = process.argv.slice(2);
  const jsonRequested = rawArgv.includes("--json");

  let opts;
  try {
    opts = parseArgs(rawArgv, process.env);
  } catch (err) {
    const msg = redactSecrets(
      formatErrorValue(err instanceof Error ? err.message : err, "Invalid CLI arguments"),
      secrets,
    );
    if (jsonRequested) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
      process.stderr.write(`${USAGE}\n`);
    } else {
      process.stderr.write(`Error: ${msg}\n\n${USAGE}\n`);
    }
    process.exitCode = 1;
    return;
  }

  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    process.exitCode = 0;
    return;
  }

  secrets.add(opts.code);
  const log = (line) => {
    const safe = redactSecrets(line, secrets);
    if (opts.json) {
      process.stderr.write(`${safe}\n`);
    } else {
      process.stdout.write(`${safe}\n`);
    }
  };

  try {
    const sdk = await loadSdk();

    // Step 1: Hardware Attestation + Live TLS Socket Check
    log(`[1/5] Verifying solver attestation (${opts.solver})`);
    if (!opts.allowNonTee && !opts.solver.startsWith("https://")) {
      throw new Error(
        `Refusing non-HTTPS solver URL "${opts.solver}" in attested mode. Use https:// or pass --allow-non-tee for local dev/tests.`,
      );
    }

    const [attestation, tlsInspect] = await Promise.all([
      fetchJson(`${opts.solver}/v1/attestation`, { method: "GET" }, 10_000),
      inspectLiveTlsSpkiSha256(opts.solver),
    ]);

    const tdxCheck = sdk.verifyTdxAttestation(attestation, [PINNED_TDX_MRTD]);
    const mrtdMatchesPinned =
      typeof attestation.measurementSha384 === "string" &&
      attestation.measurementSha384.toLowerCase() === PINNED_TDX_MRTD;
    const tlsCertMatchesReportData = Boolean(
      tlsInspect.spkiSha256 &&
        attestation.tlsPubkeySha256 &&
        tlsInspect.spkiSha256.toLowerCase() === attestation.tlsPubkeySha256.toLowerCase(),
    );

    if (!opts.allowNonTee) {
      if (attestation.mode !== "phase2-intel-tdx" || attestation.teeVerified !== true) {
        throw new Error(
          `Refusing non-TEE solver (mode=${attestation.mode ?? "unknown"}, teeVerified=${Boolean(attestation.teeVerified)}). Pass --allow-non-tee for local dev/tests.`,
        );
      }
      if (!mrtdMatchesPinned) {
        throw new Error(
          `Refusing solver with unpinned Intel TDX MRTD (got ${attestation.measurementSha384 ?? "null"}, expected ${PINNED_TDX_MRTD})`,
        );
      }
      if (!tdxCheck.ok) {
        throw new Error(`Refusing solver with failed TDX attestation check: ${tdxCheck.reason ?? "unknown"}`);
      }
      if (typeof attestation.solverFarId !== "string" || !HEX_64_RE.test(attestation.solverFarId.trim())) {
        throw new Error("Refusing solver attestation with missing or invalid solverFarId");
      }
      if (
        typeof attestation.chainAddresses?.[opts.chain] !== "string" ||
        !attestation.chainAddresses[opts.chain].trim()
      ) {
        throw new Error(`Refusing solver attestation with missing chainAddresses.${opts.chain}`);
      }
      if (tlsInspect.error) {
        throw new Error(`Refusing solver: live TLS peer certificate inspection failed (${tlsInspect.error})`);
      }
      if (!opts.allowGatewayTls && !tlsCertMatchesReportData) {
        throw new Error(
          `Refusing solver: live TLS SPKI (${tlsInspect.spkiSha256 ?? "null"}) does not match attested report_data tlsPubkeySha256 (${attestation.tlsPubkeySha256 ?? "null"}). Pass --allow-gateway-tls only if testing a raw Phala TEE Gateway URL.`,
        );
      }
    }

    const rawHex = typeof attestation.rawQuoteHex === "string" ? attestation.rawQuoteHex.replace(/^0x/i, "").trim() : "";
    const attestationSummary = {
      mode: attestation.mode ?? "unknown",
      teeVerified: Boolean(attestation.teeVerified),
      measurementSha384: attestation.measurementSha384 ?? null,
      mrtdMatchesPinned,
      reportDataVerified: tdxCheck.ok,
      appId: attestation.appId ?? null,
      composeHash: attestation.composeHash ?? null,
      verificationUrl: attestation.verificationUrl ?? null,
      rawQuoteBytes: rawHex.length > 0 ? Math.floor(rawHex.length / 2) : 0,
      solverFarId: attestation.solverFarId ?? null,
      tlsPubkeySha256: attestation.tlsPubkeySha256 ?? null,
      liveTlsSpkiSha256: tlsInspect.spkiSha256,
      tlsCertMatchesReportData,
      ...(tlsInspect.error ? { tlsInspectError: tlsInspect.error } : {}),
    };
    log(
      `      mode=${attestationSummary.mode} teeVerified=${attestationSummary.teeVerified} mrtdPinned=${mrtdMatchesPinned} tlsMatchesReportData=${tlsCertMatchesReportData}`,
    );

    // Step 2: Persistent Device-Local Key Storage (saved BEFORE calling /v1/demo/login)
    log(`[2/5] Loading device-local key (${opts.keyDir})`);
    const keyRecord = loadOrCreateDeviceKey(opts.keyDir, opts.code, opts.demoRootHex);
    secrets.add(keyRecord.state.deviceRootHex);
    secrets.add(keyRecord.state.deviceRootHex.toUpperCase());
    const localRootBytes = hexToBytes(keyRecord.state.deviceRootHex);
    const localFar = sdk.deriveFarAccount(localRootBytes);
    const keyStatus = keyRecord.created
      ? opts.demoRootHex
        ? "created 0600 from BLINDFILL_DEMO_ROOT"
        : "created 0600"
      : keyRecord.updated
        ? "updated 0600 from BLINDFILL_DEMO_ROOT"
        : "reused";
    log(`      keyFile=${keyRecord.keyFile} (${keyStatus}) walletIndex=${keyRecord.state.walletIndex}`);

    // Step 3: Authenticate & Auto-Fund Invite
    log("[3/5] Authenticating invite & reading private intents.far balance");
    const login = await fetchJson(
      `${opts.solver}/v1/demo/login`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          inviteCode: opts.code,
          clientFarAccountId: localFar.account.accountId,
        }),
      },
      25_000,
    );
    if (typeof login.sessionToken === "string" && login.sessionToken) {
      secrets.add(login.sessionToken);
    }
    const serverRoot = typeof login.disposableRootHex === "string" ? login.disposableRootHex.trim() : "";
    if (serverRoot) {
      secrets.add(serverRoot);
      secrets.add(serverRoot.toLowerCase());
      secrets.add(serverRoot.toUpperCase());
    }

    let activeRootBytes = null;
    let activeFar = null;
    let quoteFarId;
    let quoteSessionToken = login.sessionToken;
    let quoteMaxSwapUsd = login.maxSwapUsd;
    let keySource;
    let keyBinding;
    let balanceSkippedReason = null;

    if (SERVER_ROOT_HEX_RE.test(serverRoot)) {
      activeRootBytes = hexToBytes(serverRoot);
      activeFar = sdk.deriveFarAccount(activeRootBytes);
      quoteFarId = activeFar.account.accountId;
      keySource = "legacy-invite-root";
      keyBinding = "legacy-server-root";
      if (
        typeof login.farAccountId === "string" &&
        login.farAccountId.trim() &&
        login.farAccountId.trim().toLowerCase() !== activeFar.account.accountId.toLowerCase()
      ) {
        throw new Error("Server returned mismatched farAccountId for legacy invite root");
      }
    } else {
      const boundId = typeof login.boundFarAccountId === "string" ? login.boundFarAccountId.trim() : "";
      const respFarId = typeof login.farAccountId === "string" ? login.farAccountId.trim() : "";
      const boundMismatch = Boolean(
        (boundId && boundId.toLowerCase() !== localFar.account.accountId.toLowerCase()) ||
          (respFarId && respFarId.toLowerCase() !== localFar.account.accountId.toLowerCase()),
      );

      if (!boundMismatch) {
        if (keyRecord.pendingPersist) {
          saveKeyState(keyRecord.keyFile, keyRecord.state);
          keyRecord.pendingPersist = false;
        }
        activeRootBytes = localRootBytes;
        activeFar = localFar;
        quoteFarId = activeFar.account.accountId;
        keySource = opts.demoRootHex ? "env-demo-root" : "device-local";
        keyBinding = "device-bound";
      } else if (opts.dry && !opts.demoRootHex) {
        const expectedBound = (boundId || respFarId).toLowerCase();
        if (!HEX_64_RE.test(expectedBound)) {
          throw new Error(`Server returned malformed boundFarAccountId "${expectedBound}"`);
        }
        // Obtain a read-only demo session bound to expectedBound so POST /v1/quote mints unsignedPaymentPayload for expectedBound
        if (respFarId.toLowerCase() !== expectedBound) {
          const boundLogin = await fetchJson(
            `${opts.solver}/v1/demo/login`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                inviteCode: opts.code,
                clientFarAccountId: expectedBound,
              }),
            },
            25_000,
          );
          if (typeof boundLogin.sessionToken === "string" && boundLogin.sessionToken) {
            secrets.add(boundLogin.sessionToken);
            quoteSessionToken = boundLogin.sessionToken;
          }
          if (typeof boundLogin.disposableRootHex === "string" && boundLogin.disposableRootHex.trim()) {
            const bRoot = boundLogin.disposableRootHex.trim();
            secrets.add(bRoot);
            secrets.add(bRoot.toLowerCase());
            secrets.add(bRoot.toUpperCase());
          }
          if (typeof boundLogin.maxSwapUsd === "number" && Number.isFinite(boundLogin.maxSwapUsd)) {
            quoteMaxSwapUsd = boundLogin.maxSwapUsd;
          }
        }
        quoteFarId = expectedBound;
        keySource = "device-local";
        keyBinding = "browser-bound-readonly";
        balanceSkippedReason = "invite bound to browser key (read-only dry verification)";
      } else {
        const expectedBound = boundId || respFarId;
        if (opts.demoRootHex) {
          throw new Error(
            `Invite code is already bound to intents.far account ${expectedBound}, which does not match the key derived from BLINDFILL_DEMO_ROOT (${localFar.account.accountId}). Check that BLINDFILL_DEMO_ROOT matches the browser session that originally redeemed this invite.`,
          );
        }
        throw new Error(
          `Invite code is already bound to intents.far account ${expectedBound}, which does not match local key ${keyRecord.keyFile}. Run with --dry for zero-risk read-only verification, set BLINDFILL_DEMO_ROOT=<hex> (env var only) from your browser session to execute a live trade, or pass --key-dir pointing to the directory where this invite was first redeemed.`,
        );
      }
    }

    const client = new sdk.BlindFillClient({
      solverUrl: opts.solver,
      demoToken: quoteSessionToken,
    });
    const rail = new sdk.ConfidentialIntentsRail({
      baseUrl: `${opts.solver}/v1/rail`,
      nearRpcUrl: `${opts.solver}/v1/rpc-proxy/near`,
      headers: { "x-demo-token": quoteSessionToken },
    });

    const balanceUsd = activeFar ? await readPrivateUsdcBalance(rail, activeFar) : null;
    log(
      balanceSkippedReason
        ? `      farAccountId=${quoteFarId} keyBinding=${keyBinding} fundedNote=${login.fundedNote ?? "n/a"} balanceUsd=skipped (${balanceSkippedReason})`
        : `      farAccountId=${quoteFarId} keyBinding=${keyBinding} fundedNote=${login.fundedNote ?? "n/a"} balanceUsd=${balanceUsd === null ? "unavailable" : `$${balanceUsd.toFixed(4)}`}`,
    );

    // Step 4: Token Selection, Live Quote & Local Payload Verification
    log(`[4/5] Fetching live ${opts.chain} token & verifying buy quote ($${opts.usd.toFixed(2)})`);
    const catalog = await fetchJson(`${opts.solver}/v1/tokens`, { method: "GET" }, 15_000);
    const token = selectToken(Array.isArray(catalog.tokens) ? catalog.tokens : [], opts.chain);

    const requestedRaw = BigInt(Math.round(opts.usd * 1_000_000));
    const quote = await client.quote({
      chain: opts.chain,
      side: "buy",
      tokenIn: "USDC",
      tokenOut: token.address,
      amountIn: requestedRaw.toString(),
      slippageBps: 300,
      userFarId: quoteFarId,
    });

    const attestedChainAddr = attestation.chainAddresses?.[opts.chain]?.trim() || null;
    const expectedSolverChainAddr = attestedChainAddr ?? quote.solverChainAddress;

    if (attestation.solverFarId && quote.solverFarId.toLowerCase() !== attestation.solverFarId.toLowerCase()) {
      throw new Error("Solver quote solverFarId does not match attested report");
    }
    if (attestedChainAddr && !sameChainAddress(opts.chain, quote.solverChainAddress, attestedChainAddr)) {
      throw new Error("Solver quote solverChainAddress does not match attested report");
    }
    if (quote.payAsset !== FAR_USDC) {
      throw new Error(`Refusing unexpected quote payAsset "${quote.payAsset}" (expected ${FAR_USDC})`);
    }
    if (!quote.unsignedPaymentPayload || !quote.depositAddress) {
      throw new Error("Solver quote missing unsignedPaymentPayload or depositAddress");
    }
    if (!HEX_64_RE.test(quote.depositAddress)) {
      throw new Error(`Refusing malformed quote depositAddress "${quote.depositAddress}"`);
    }

    // Bound raw BigInt(quote.payAmount) directly instead of trusting server-reported payAmountUsd
    const payAmountRaw = BigInt(quote.payAmount);
    const overheadUsdClamped = Math.min(Math.max(0, Number(quote.refundableOverhead?.usdEstimate ?? 0) || 0), 0.5);
    const overheadRaw = BigInt(Math.ceil(overheadUsdClamped * 1_000_000));
    const allowedRaw = requestedRaw + overheadRaw + requestedRaw / 10n + 150_000n;
    const hardCapRaw = requestedRaw * 2n;
    const maxPayRaw = allowedRaw < hardCapRaw ? allowedRaw : hardCapRaw;
    if (payAmountRaw <= 0n || payAmountRaw > maxPayRaw) {
      throw new Error(
        `Refusing inflated quote payAmount (${payAmountRaw} exceeds ceiling ${maxPayRaw} for requested ${requestedRaw})`,
      );
    }
    if (typeof quoteMaxSwapUsd === "number" && Number.isFinite(quoteMaxSwapUsd)) {
      const inviteCapRaw = BigInt(Math.ceil((quoteMaxSwapUsd + 0.5) * 1_000_000));
      if (payAmountRaw > inviteCapRaw) {
        throw new Error(
          `Refusing quote payAmount (${payAmountRaw} exceeds invite maxSwapUsd cap ${inviteCapRaw})`,
        );
      }
    }

    sdk.verifyTransferIntentPayload(
      quote.unsignedPaymentPayload,
      quoteFarId,
      quote.depositAddress,
      quote.payAsset,
      quote.payAmount,
    );
    verifyExactIntentAmount(quote.unsignedPaymentPayload, quote.payAmount);

    const tokenSummary = {
      chain: token.chain,
      symbol: token.symbol,
      name: token.name,
      address: token.address,
      decimals: token.decimals,
      priceUsd: token.priceUsd,
      venue: token.venue,
    };
    const quoteSummary = {
      quoteId: quote.quoteId,
      payAsset: quote.payAsset,
      payAmount: quote.payAmount,
      payAmountUsd: quote.payAmountUsd,
      expectedOut: quote.expectedOut,
      minAmountOut: quote.minAmountOut,
      expectedOutUsd: quote.expectedOutUsd,
      solverSpreadBps: quote.solverSpreadBps,
      refundableOverhead: quote.refundableOverhead,
      payloadVerified: true,
    };

    log(
      `      token=${token.symbol} (${token.address}) pay=${quote.payAmount} raw ($${quote.payAmountUsd.toFixed(4)}) expectedOut=${quote.expectedOut} payloadVerified=true`,
    );

    if (opts.dry) {
      const elapsedMs = Math.round(performance.now() - startedAt);
      const dryResult = {
        ok: true,
        dryRun: true,
        elapsedMs,
        solverUrl: opts.solver,
        chain: opts.chain,
        usd: opts.usd,
        keyFile: keyRecord.keyFile,
        keySource,
        keyBinding,
        farAccountId: quoteFarId,
        walletIndex: keyRecord.state.walletIndex,
        fundedNote: login.fundedNote ?? null,
        balanceUsd,
        ...(balanceSkippedReason ? { balanceSkippedReason } : {}),
        attestation: attestationSummary,
        token: tokenSummary,
        quote: quoteSummary,
      };
      if (opts.json) {
        process.stdout.write(`${redactSecrets(JSON.stringify(dryResult, null, 2), secrets)}\n`);
      } else {
        log(`[5/5] Dry run complete in ${elapsedMs}ms (zero funds spent).`);
      }
      process.exitCode = 0;
      return;
    }

    if (!activeFar || !activeRootBytes) {
      throw new Error("Cannot execute live trade without a matching signing key");
    }

    // Step 5: Execute Buy + Sell Round-Trip
    const usedWalletIndex = keyRecord.state.walletIndex;
    const freshWallet = sdk.deriveFreshWallet(activeRootBytes, opts.chain, usedWalletIndex);
    keyRecord.state.walletIndex = usedWalletIndex + 1;
    keyRecord.state.updatedAt = new Date().toISOString();
    saveKeyState(keyRecord.keyFile, keyRecord.state);

    log(`[5/5] Executing private buy -> fresh zero-history wallet W_${usedWalletIndex} (${freshWallet.address})`);
    const signedPaymentIntent = activeFar.signRawPayload(quote.unsignedPaymentPayload);
    const buyFill = await client.fill({
      quoteId: quote.quoteId,
      recipientW: freshWallet.address,
      depositAddress: quote.depositAddress,
      signedPaymentIntent,
      userFarId: activeFar.account.accountId,
    });
    if (buyFill.status !== "FILLED") {
      throw new Error(`Buy fill ended with status ${buyFill.status}`);
    }
    if (attestedChainAddr && !sameChainAddress(opts.chain, buyFill.solverChainAddress, attestedChainAddr)) {
      throw new Error("Buy fill solverChainAddress does not match attested report");
    }
    if (!/^[1-9]\d*$/.test(String(buyFill.deliveredAmount ?? ""))) {
      throw new Error(`Buy fill returned invalid deliveredAmount: ${buyFill.deliveredAmount}`);
    }

    const buyProof = {
      fillId: buyFill.fillId,
      status: buyFill.status,
      txHash: buyFill.txHash,
      additionalTxHashes: buyFill.additionalTxHashes ?? [],
      explorerUrl: buyFill.explorerUrl,
      deliveredAmount: buyFill.deliveredAmount,
      walletW: freshWallet.address,
      walletIndex: usedWalletIndex,
      walletPath: freshWallet.path,
      solverChainAddress: buyFill.solverChainAddress,
      settlementMs: buyFill.settlementMs,
      timings: buyFill.traceSteps,
    };
    log(
      `      BUY FILLED tx=${buyFill.txHash} delivered=${buyFill.deliveredAmount} (${buyFill.settlementMs}ms) ${buyFill.explorerUrl}`,
    );

    let sellProof = null;
    let balanceAfterUsd = null;

    if (!opts.buyOnly) {
      log(`      Executing reverse sell from W_${usedWalletIndex} -> private intents.far balance`);
      try {
        const prep = await client.prepareSell({
          chain: opts.chain,
          tokenAddress: token.address,
          amountIn: buyFill.deliveredAmount,
          walletAddressW: freshWallet.address,
          walletPublicKeyW: freshWallet.publicKey,
          slippageBps: 500,
          userFarId: activeFar.account.accountId,
        });
        if (attestedChainAddr && !sameChainAddress(opts.chain, prep.solverChainAddress, attestedChainAddr)) {
          throw new Error("Sell prepare solverChainAddress does not match attested report");
        }

        const signedPayload = verifyAndSignSellPayload({
          chain: opts.chain,
          tokenAddress: token.address,
          deliveredAmount: buyFill.deliveredAmount,
          expectedSolverChainAddr,
          wallet: freshWallet,
          signingPayload: prep.signingPayload,
          sdk,
        });
        const sellFill = await client.submitSell({
          quoteId: prep.quoteId,
          chain: opts.chain,
          userFarId: activeFar.account.accountId,
          walletAddressW: freshWallet.address,
          signedPayload,
        });
        if (sellFill.status !== "FILLED") {
          throw new Error(`Sell fill ended with status ${sellFill.status}`);
        }
        if (attestedChainAddr && !sameChainAddress(opts.chain, sellFill.solverChainAddress, attestedChainAddr)) {
          throw new Error("Sell fill solverChainAddress does not match attested report");
        }

        balanceAfterUsd = await readPrivateUsdcBalance(rail, activeFar);
        sellProof = {
          fillId: sellFill.fillId,
          status: sellFill.status,
          txHash: sellFill.txHash,
          additionalTxHashes: sellFill.additionalTxHashes ?? [],
          explorerUrl: sellFill.explorerUrl,
          deliveredAmount: sellFill.deliveredAmount,
          creditedUsd: sellFill.creditedUsd ?? null,
          creditedIntentHash: sellFill.creditedIntentHash ?? null,
          walletW: freshWallet.address,
          solverChainAddress: sellFill.solverChainAddress,
          settlementMs: sellFill.settlementMs,
          timings: sellFill.traceSteps,
        };
        log(
          `      SELL FILLED tx=${sellFill.txHash} credited=$${(sellFill.creditedUsd ?? 0).toFixed(4)} (${sellFill.settlementMs}ms) ${sellFill.explorerUrl}`,
        );
      } catch (sellErr) {
        const sellMsg = formatErrorValue(sellErr instanceof Error ? sellErr.message : sellErr, "Unknown sell error");
        throw new Error(
          `Sell failed after buy filled (walletW=${freshWallet.address}, walletIndex=${usedWalletIndex}, buyTx=${buyFill.txHash}, keyFile=${keyRecord.keyFile}): ${sellMsg}`,
        );
      }
    } else {
      balanceAfterUsd = await readPrivateUsdcBalance(rail, activeFar);
    }

    const elapsedMs = Math.round(performance.now() - startedAt);
    const finalResult = {
      ok: true,
      dryRun: false,
      buyOnly: opts.buyOnly,
      elapsedMs,
      solverUrl: opts.solver,
      chain: opts.chain,
      usd: opts.usd,
      keyFile: keyRecord.keyFile,
      keySource,
      keyBinding,
      farAccountId: activeFar.account.accountId,
      walletIndex: keyRecord.state.walletIndex,
      fundedNote: login.fundedNote ?? null,
      balanceBeforeUsd: balanceUsd,
      balanceAfterUsd,
      attestation: attestationSummary,
      token: tokenSummary,
      quote: quoteSummary,
      buy: buyProof,
      ...(sellProof ? { sell: sellProof } : {}),
    };

    if (opts.json) {
      process.stdout.write(`${redactSecrets(JSON.stringify(finalResult, null, 2), secrets)}\n`);
    } else {
      log(
        `Done in ${elapsedMs}ms | chain=${opts.chain} | token=${token.symbol} | walletIndex=${keyRecord.state.walletIndex} | balanceAfter=${balanceAfterUsd === null ? "unavailable" : `$${balanceAfterUsd.toFixed(4)}`}`,
      );
    }
    process.exitCode = 0;
  } catch (err) {
    const rawMsg = formatErrorValue(err instanceof Error ? err.message : err, "Unexpected CLI error");
    const safeMsg = redactSecrets(rawMsg, secrets);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: safeMsg }, null, 2)}\n`);
    } else {
      process.stderr.write(`Error: ${safeMsg}\n`);
    }
    process.exitCode = 1;
  }
}

await main();
