#!/usr/bin/env node
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import tls from "node:tls";
import { fileURLToPath, pathToFileURL } from "node:url";
import { verifyRawTdxQuoteV4 } from "./tdx-quote-verify.mjs";

const DEFAULT_SOLVER_URL = "https://solver.unrealized.trade";
const PINNED_TDX_MRTD =
  "2a674327c50218dba880066b349b8d559d749ed68dce33fd651c184a877d084b07a9e583767a7ad5da13ed91deec2b70";
const PINNED_TDX_RTMR3 =
  "3410e93f0c6b01781f6791da06c21d17c9393b2ed3f62f9b3dd43a5c8a4c600a9f79ada252ef45c3df8ac0689b0420e8";
const PINNED_TDX_COMPOSE_HASH =
  "1b4e3dac9c72cd9f64e9a95dcd9c6fff819a01e2ae9a427584a3d672a85f819d";
const DEMO_ROOT_MIN_WALLET_INDEX = 1000;
const MAX_FRESH_WALLET_PROBES = 20;
const SOLANA_SPL_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const SOLANA_SPL_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const DEFAULT_PUBLIC_RPCS = {
  solana: ["https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"],
  base: ["https://base-rpc.publicnode.com", "https://mainnet.base.org"],
  robinhood: ["https://rpc.mainnet.chain.robinhood.com", "https://robinhood-rpc.publicnode.com"],
  bnb: ["https://bsc-rpc.publicnode.com", "https://bsc-dataseed.binance.org"],
  near: ["https://free.rpc.fastnear.com", "https://near.drpc.org"],
};
const FAR_USDC = "nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1";
const SUPPORTED_CHAINS = new Set(["solana", "base", "robinhood", "bnb", "near"]);
const PREFERRED_SYMBOL = {
  solana: "JUP",
  base: "AERO",
  robinhood: "CASHCAT",
  bnb: "CAKE",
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
  bnb: new Set([
    "0x5567954cd026cebfe486062cb75848e0f1c12e58", // Relay Router (BSC)
    "0xf5042e6ffac5a625d4e7848e0b01373d8eb9e222", // Relay Router v2
    "0x5c952063c7fc8610ffdb798152d69f0b9550762b", // Four.meme TokenManager2
    "0x10ed43c718714eb63d5aa57b78b54704e256024e", // PancakeSwap V2 Router02
    "0x13f4ea83d0bd40e75c8222255bc855a974568dd4", // PancakeSwap V3 SmartRouter
  ]),
};
const NEAR_DEX_ROUTER = "v2.ref-finance.near";
const SOLANA_SYSTEM_PROGRAM = "11111111111111111111111111111111";
const SOLANA_PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const MAX_PUMP_UVA_RENT_LAMPORTS = 1_346_200n;

const HEX_64_RE = /^[0-9a-f]{64}$/i;
const HEX_96_RE = /^[0-9a-f]{96}$/i;
const EVM_ADDR_RE = /^0x[0-9a-f]{40}$/i;
const SERVER_ROOT_HEX_RE = /^(?:[0-9a-f]{64}|[0-9a-f]{128})$/i;
const SDK_DIST_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.mjs");

const USAGE = `Usage:
  npx -y @unrlzd/blindfill@latest --code <INVITE_CODE> [options]
  pnpm try -- --code <INVITE_CODE> [options]
  node scripts/try-invite.mjs --code <INVITE_CODE> [options]

Options:
  --code <INVITE_CODE>       Invite code (or set BLINDFILL_INVITE_CODE)
  --chain <chain>            solana | base | robinhood | bnb | near (default: solana)
  --usd <amount>             Buy size in USD, 0.25 to 5 (default: 1)
  --solver <url>             Solver base URL (default: ${DEFAULT_SOLVER_URL})
  --mrtd <hex>               Override pinned 96-char Intel TDX MRTD hex
  --rtmr3 <hex>              Override pinned 96-char Intel TDX hardware RTMR3 hex
  --compose-hash <hex>       Override pinned 64-char Phala dstack composeHash hex
  --via-proxy <url>          HTTP/HTTPS proxy URL for TLS peer cert CONNECT tunnel
  --nym                      Route HTTP/RPC calls fail-closed through Nym 3-hop Mixnet
  --nym-ipr <addr>           Optional Nym exit IPR address when using --nym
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
                             on an already-bound invite (env var only; never accepted as a CLI flag)
  HTTPS_PROXY / https_proxy  Optional proxy URL for TLS peer cert CONNECT tunnel (honors NO_PROXY)`;

function assertSupportedNodeVersion(versionStr = process.versions.node) {
  const clean = String(versionStr ?? "").replace(/^v/i, "").trim();
  const match = /^(\d+)\.(\d+)/.exec(clean);
  const major = match ? Number(match[1]) : 0;
  const minor = match ? Number(match[2]) : 0;
  if (!match || !(major > 22 || (major === 22 && minor >= 12))) {
    throw new Error(`@unrlzd/blindfill CLI requires Node.js >= 22.12.0 (found v${clean || "unknown"})`);
  }
}

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "CliUsageError";
  }
}

class MixGuardBypassBlockedError extends Error {
  constructor(message) {
    super(message);
    this.name = "MixGuardBypassBlockedError";
    this.code = "MIXGUARD_BYPASS_BLOCKED";
  }
}

const NYM_IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const NYM_NUMERIC_HOST_RE = /^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]+|\d+))*$/i;
const NYM_VALID_IP_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f:]{3,45})$/i;

function buildNymAllowedHosts(solverUrl, env = process.env) {
  const hosts = new Set(["solver.unrealized.trade", "confidential.unrealized.trade", "api.ipify.org"]);
  try {
    const parsedSolver = new URL(solverUrl);
    if (parsedSolver.hostname) hosts.add(parsedSolver.hostname.toLowerCase());
  } catch {
    // parseArgs rejects invalid URLs before MixGuard runs
  }
  for (const chain of Object.keys(DEFAULT_PUBLIC_RPCS)) {
    for (const rpcUrl of resolveRpcUrls(chain, env)) {
      try {
        const parsed = new URL(rpcUrl);
        if (parsed.hostname) hosts.add(parsed.hostname.toLowerCase());
      } catch {
        // ignore invalid override entries
      }
    }
  }
  return hosts;
}

function validateNymCliUrl(rawUrl, allowedHosts) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    throw new MixGuardBypassBlockedError(`MixGuard blocked malformed URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new MixGuardBypassBlockedError(
      `MixGuard blocked non-HTTPS protocol "${parsed.protocol}" (only https: allowed with --nym).`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new MixGuardBypassBlockedError("MixGuard blocked URL containing embedded userinfo credentials.");
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || host.includes(":") || host.startsWith("[") || host.endsWith("]")) {
    throw new MixGuardBypassBlockedError(`MixGuard blocked literal IPv6/empty host "${host}".`);
  }
  if (NYM_IPV4_LITERAL_RE.test(host) || NYM_NUMERIC_HOST_RE.test(host)) {
    throw new MixGuardBypassBlockedError(`MixGuard blocked literal IPv4/numeric host "${host}".`);
  }
  if (!allowedHosts.has(host)) {
    throw new MixGuardBypassBlockedError(`MixGuard blocked unallowlisted host "${host}" under --nym.`);
  }
  return parsed;
}

function createCliNymFetch({ mixFetchFn, isReady, allowedHosts }) {
  let routedRequests = 0;
  let blockedAttempts = 0;
  const guardedFetch = async (input, init = {}) => {
    if (!isReady() || typeof mixFetchFn !== "function") {
      blockedAttempts += 1;
      throw new MixGuardBypassBlockedError(
        "Nym Mixnet tunnel is not ready — clearnet fallback is blocked.",
      );
    }
    const isReq = typeof Request !== "undefined" && input instanceof Request;
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input?.url;
    let validated;
    try {
      validated = validateNymCliUrl(rawUrl, allowedHosts);
    } catch (err) {
      if (err instanceof MixGuardBypassBlockedError) blockedAttempts += 1;
      throw err;
    }
    const method = (init?.method ?? (isReq ? input.method : "GET")).toUpperCase();
    const guardedInit = isReq
      ? {
          method,
          headers: init?.headers !== undefined ? new Headers(init.headers) : new Headers(input.headers),
          body:
            method === "GET" || method === "HEAD"
              ? undefined
              : init?.body !== undefined
                ? init.body
                : input.body != null
                  ? await input.clone().arrayBuffer()
                  : undefined,
          signal: init?.signal !== undefined ? init.signal : input.signal,
          redirect: "error",
        }
      : { ...init, redirect: "error" };
    routedRequests += 1;
    return mixFetchFn(validated.toString(), guardedInit);
  };
  guardedFetch.getStats = () => ({ routedRequests, blockedAttempts });
  return guardedFetch;
}

function parseArgs(argv, env) {
  const opts = {
    code: typeof env.BLINDFILL_INVITE_CODE === "string" ? env.BLINDFILL_INVITE_CODE.trim() : "",
    demoRootHex: null,
    chain: "solana",
    usd: 1,
    solver: DEFAULT_SOLVER_URL,
    mrtd: PINNED_TDX_MRTD,
    rtmr3: PINNED_TDX_RTMR3,
    composeHash: PINNED_TDX_COMPOSE_HASH,
    viaProxy: null,
    nym: false,
    nymIpr: null,
    dry: false,
    buyOnly: false,
    json: false,
    keyDir: join(homedir(), ".blindfill-cli"),
    allowGatewayTls: false,
    allowNonTee: false,
    help: false,
  };

  const valueFlags = new Set([
    "--code",
    "--chain",
    "--usd",
    "--solver",
    "--mrtd",
    "--rtmr3",
    "--compose-hash",
    "--via-proxy",
    "--nym-ipr",
    "--key-dir",
  ]);
  let i = 0;
  while (i < argv.length) {
    const raw = argv[i];
    if (i === 0 && raw === "try") {
      i += 1;
      continue;
    }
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
    if (raw === "--nym") {
      opts.nym = true;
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
    } else if (flag === "--mrtd") {
      opts.mrtd = val.replace(/^0x/i, "").trim().toLowerCase();
    } else if (flag === "--rtmr3") {
      opts.rtmr3 = val.replace(/^0x/i, "").trim().toLowerCase();
    } else if (flag === "--compose-hash") {
      opts.composeHash = val.replace(/^0x/i, "").trim().toLowerCase();
    } else if (flag === "--via-proxy") {
      opts.viaProxy = normalizeProxyUrlString(val);
    } else if (flag === "--nym-ipr") {
      opts.nymIpr = val.trim();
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
    throw new CliUsageError(`Unsupported --chain "${opts.chain}". Expected: solana | base | robinhood | bnb | near`);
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

  if (!HEX_96_RE.test(opts.mrtd)) {
    throw new CliUsageError("Invalid --mrtd value (expected 96-char hex string)");
  }
  if (!HEX_96_RE.test(opts.rtmr3)) {
    throw new CliUsageError("Invalid --rtmr3 value (expected 96-char hex string)");
  }
  if (!HEX_64_RE.test(opts.composeHash)) {
    throw new CliUsageError("Invalid --compose-hash value (expected 64-char hex string)");
  }
  if (opts.viaProxy !== null) {
    let parsedProxy;
    try {
      parsedProxy = new URL(opts.viaProxy);
    } catch {
      throw new CliUsageError("Invalid --via-proxy URL (expected http:// or https:// proxy host[:port])");
    }
    if (parsedProxy.protocol !== "http:" && parsedProxy.protocol !== "https:") {
      throw new CliUsageError(`Unsupported --via-proxy protocol: ${parsedProxy.protocol}`);
    }
  }

  if (!opts.keyDir) {
    throw new CliUsageError("--key-dir must be a non-empty directory path");
  }
  if (opts.nymIpr !== null && !opts.nym) {
    throw new CliUsageError("--nym-ipr requires --nym");
  }
  if (opts.nym && opts.viaProxy !== null) {
    throw new CliUsageError("--via-proxy cannot be combined with --nym");
  }
  if (opts.nym && opts.nymIpr !== null && !opts.nymIpr) {
    throw new CliUsageError("--nym-ipr must be a non-empty IPR address");
  }
  if (opts.nym && parsedSolver.protocol !== "https:") {
    throw new CliUsageError("--nym requires an https:// --solver URL (fail-closed MixGuard blocks http://)");
  }

  return opts;
}

const CLI_SETTLEMENT_UNAVAILABLE_MSG =
  "NEAR Intents private settlement is temporarily unavailable. No funds were moved — please try again shortly.";
const CLI_DEX_PROVIDER_UNAVAILABLE_MSG =
  "DEX routing or network provider is temporarily unavailable. Check your positions before retrying.";

function sanitizeCliErrorMessage(raw) {
  const msg = String(raw ?? "").trim();
  if (!msg) return "";
  // Preserve explicit proxy CONNECT tunnel errors untouched
  if (/\bProxy CONNECT\b/i.test(msg)) return msg.slice(0, 500);

  if (
    /insufficient\s+(?:private\s+)?(?:usdc\s+)?balance|not enough\s+(?:private\s+)?(?:usdc|funds|balance)/i.test(msg) &&
    !/on-chain\s+token\s+balance|INSUFFICIENT_SOLVER_FLOAT/i.test(msg)
  ) {
    return "Insufficient private USDC balance for this trade. Try a smaller amount or sell an existing position.";
  }
  if (/(?:amount is too low|below minimum|minimum amount)/i.test(msg) && !/below minimum sell size/i.test(msg)) {
    return "Trade amount is too low or invalid. Enter a larger amount and try again.";
  }

  // Detect upstream NEAR Intents / 1Click / Cloudflare HTML unavailability (never say "1Click is down")
  const hasHtml = /<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>]|<\/title>/i.test(msg);
  const hasQuotingUnavailable = /quoting for this pair is not available/i.test(msg);
  const hasCloudflareDown = /\b(?:web server is down|origin is unreachable|cloudflare|bad gateway|service unavailable)\b/i.test(msg);
  const hasUpstream5xx = /\b(?:HTTP\s+|\()(?:502|503|504|520|521|522|524)\b/i.test(msg);
  const isDexOrRpcContext = /\b(?:jupiter|relay|solana|base|robinhood|bnb|bsc|near|rhea|aerodrome|uniswap|pancakeswap|four\.?meme|rpc|dex)\b/i.test(msg);
  const isOneClickOrPrePayQuoteContext =
    /1click|intents\.far|private payment|private credit|generate-intent|submit-intent|\/v1\/quote|\/v1\/rail/i.test(msg);

  if (hasQuotingUnavailable || ((hasHtml || hasCloudflareDown || hasUpstream5xx) && isOneClickOrPrePayQuoteContext && !isDexOrRpcContext)) {
    return CLI_SETTLEMENT_UNAVAILABLE_MSG;
  }
  if (hasHtml || hasCloudflareDown || hasUpstream5xx) {
    return CLI_DEX_PROVIDER_UNAVAILABLE_MSG;
  }
  if (/INSUFFICIENT_SOLVER_FLOAT|auto-paused below float floor/i.test(msg)) {
    return "Solver float on this chain is temporarily rebalancing. Try another chain or retry in 1 minute.";
  }
  if (/NO_ROUTES_FOUND|could not find any route|insufficient liquidity/i.test(msg)) {
    return "No liquid DEX route available at this size or slippage. Try a smaller amount or higher slippage.";
  }

  // Strip stack trace lines, HTML tags, and embedded JSON blobs with correlationId
  let cleaned = msg
    .replace(/\r?\n\s+at\s+[\s\S]*$/g, "")
    .replace(/<[^>]+>/g, " ");
  // If raw JSON blob is embedded (e.g. `... {"message":"...","correlationId":"..."}`), extract message cleanly
  const jsonStart = cleaned.indexOf("{");
  if (jsonStart !== -1 && /"correlationId"|"statusCode"|"message"/.test(cleaned.slice(jsonStart))) {
    try {
      const parsed = JSON.parse(cleaned.slice(jsonStart));
      if (parsed && typeof parsed === "object") {
        const inner =
          typeof parsed.message === "string"
            ? parsed.message.trim()
            : typeof parsed.error === "string"
              ? parsed.error.trim()
              : "";
        if (inner) {
          if (/quoting for this pair is not available/i.test(inner)) {
            return CLI_SETTLEMENT_UNAVAILABLE_MSG;
          }
          cleaned = inner;
        } else {
          cleaned = cleaned.slice(0, jsonStart).trim();
        }
      }
    } catch {
      cleaned = cleaned.replace(/\{[^}]*"correlationId"[^}]*\}/g, "").trim();
    }
  }
  cleaned = cleaned
    .replace(/\bcorrelationId\s*[:=]\s*["']?[a-zA-Z0-9_-]+["']?/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, 500);
}

function formatErrorValue(errVal, fallback) {
  if (typeof errVal === "string" && errVal.trim()) {
    return sanitizeCliErrorMessage(errVal) || fallback;
  }
  if (errVal !== undefined && errVal !== null) {
    if (typeof errVal === "object") {
      const rec = errVal;
      const code = typeof rec.code === "string" ? rec.code.trim() : "";
      const detail =
        typeof rec.detail === "string"
          ? rec.detail.trim()
          : typeof rec.message === "string"
            ? rec.message.trim()
            : typeof rec.error === "string"
              ? rec.error.trim()
              : "";
      if (code && detail) return sanitizeCliErrorMessage(`${code}: ${detail}`) || fallback;
      if (detail) return sanitizeCliErrorMessage(detail) || fallback;
      if (code) return code.slice(0, 500);
    }
    try {
      const serialized = JSON.stringify(errVal);
      if (serialized) return sanitizeCliErrorMessage(serialized) || fallback;
    } catch {
      return sanitizeCliErrorMessage(String(errVal)) || fallback;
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

async function fetchJson(url, init = {}, timeoutMs = 15_000, fetchFn = fetch) {
  const res = await fetchFn(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    if (!res.ok) {
      const raw = `HTTP ${res.status} from ${new URL(url).pathname}: ${text.slice(0, 200)}`;
      throw new Error(sanitizeCliErrorMessage(raw) || `HTTP ${res.status} from ${new URL(url).pathname}`);
    }
    throw new Error(`Invalid JSON from ${new URL(url).pathname}`);
  }
  if (!res.ok) {
    const rawErr = data?.error ?? data?.message;
    throw new Error(formatErrorValue(rawErr, `HTTP ${res.status} from ${new URL(url).pathname}`));
  }
  return data;
}

function isLoopbackHost(hostname) {
  const h = String(hostname ?? "").replace(/^\[|\]$/g, "").toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

function shouldBypassProxy(hostname, noProxyValue) {
  if (typeof noProxyValue !== "string" || !noProxyValue.trim()) return false;
  const target = String(hostname ?? "").replace(/^\[|\]$/g, "").toLowerCase();
  const entries = noProxyValue
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const rawEntry of entries) {
    if (rawEntry === "*") return true;
    const entry = rawEntry.startsWith("[")
      ? rawEntry.replace(/^\[([^\]]+)\](?::\d+)?$/, "$1")
      : rawEntry.replace(/:\d+$/, "");
    if (!entry) continue;
    if (entry.startsWith(".")) {
      const suffix = entry.slice(1);
      if (target === suffix || target.endsWith(entry)) return true;
    } else if (target === entry || target.endsWith(`.${entry}`)) {
      return true;
    }
  }
  return false;
}

function normalizeProxyUrlString(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return `http://${trimmed}`;
  }
  return trimmed;
}

function resolveProxyUrl(targetUrl, explicitProxyUrl = null, env = process.env) {
  if (explicitProxyUrl) return normalizeProxyUrlString(explicitProxyUrl);
  const parsedTarget = new URL(targetUrl);
  const envProxy =
    (typeof env.HTTPS_PROXY === "string" && env.HTTPS_PROXY.trim()) ||
    (typeof env.https_proxy === "string" && env.https_proxy.trim()) ||
    "";
  if (!envProxy) return null;
  const noProxy =
    (typeof env.NO_PROXY === "string" && env.NO_PROXY) ||
    (typeof env.no_proxy === "string" && env.no_proxy) ||
    "";
  if (shouldBypassProxy(parsedTarget.hostname, noProxy)) {
    return null;
  }
  return normalizeProxyUrlString(envProxy);
}

async function openHttpConnectTunnel(proxyUrlStr, targetHost, targetPort, timeoutMs = 10_000) {
  const normalizedProxy = normalizeProxyUrlString(proxyUrlStr);
  let parsedProxy;
  try {
    parsedProxy = new URL(normalizedProxy);
  } catch {
    throw new Error("Invalid proxy URL (expected http:// or https:// proxy host[:port])");
  }
  if (parsedProxy.protocol !== "http:" && parsedProxy.protocol !== "https:") {
    throw new Error(`Unsupported proxy protocol: ${parsedProxy.protocol}`);
  }

  const proxyHost = parsedProxy.hostname;
  const proxyPort = parsedProxy.port
    ? Number(parsedProxy.port)
    : parsedProxy.protocol === "https:"
      ? 443
      : 80;
  const connectHost = targetHost.includes(":") && !targetHost.startsWith("[") ? `[${targetHost}]` : targetHost;
  const authority = `${connectHost}:${targetPort}`;

  const headerLines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
  if (parsedProxy.username || parsedProxy.password) {
    const creds = `${decodeURIComponent(parsedProxy.username)}:${decodeURIComponent(parsedProxy.password)}`;
    headerLines.push(`Proxy-Authorization: Basic ${Buffer.from(creds, "utf8").toString("base64")}`);
  }
  const connectReq = `${headerLines.join("\r\n")}\r\n\r\n`;

  return await new Promise((resolve, reject) => {
    let settled = false;
    const chunks = [];
    let totalBytes = 0;
    const MAX_HEADER_BYTES = 16_384;

    const sock =
      parsedProxy.protocol === "https:"
        ? tls.connect({
            host: proxyHost,
            port: proxyPort,
            ...(net.isIP(proxyHost) === 0 ? { servername: proxyHost } : {}),
            checkServerIdentity: (_h, cert) => tls.checkServerIdentity(proxyHost, cert),
            rejectUnauthorized: true,
          })
        : net.connect({ host: proxyHost, port: proxyPort });

    const cleanupListeners = () => {
      sock.off("connect", onConnect);
      sock.off("secureConnect", onConnect);
      sock.off("data", onData);
      sock.off("error", onError);
      sock.off("end", onCloseBeforeDone);
      sock.off("close", onCloseBeforeDone);
      sock.off("timeout", onTimeout);
      sock.setTimeout(0);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      sock.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const onConnect = () => {
      sock.write(connectReq);
    };

    const onData = (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_HEADER_BYTES) {
        fail(new Error("Proxy CONNECT response headers exceeded 16 KiB limit"));
        return;
      }
      chunks.push(chunk);
      const buf = Buffer.concat(chunks);
      const sepIdx = buf.indexOf("\r\n\r\n");
      if (sepIdx === -1) return;

      const headerStr = buf.subarray(0, sepIdx).toString("latin1");
      const remainder = buf.subarray(sepIdx + 4);
      const statusLine = headerStr.split("\r\n")[0] ?? "";
      const match = /^HTTP\/1\.[01]\s+(\d{3})(?:\s+(.*))?$/i.exec(statusLine);
      if (!match) {
        fail(new Error(`Malformed proxy CONNECT response: "${statusLine.slice(0, 120)}"`));
        return;
      }
      const statusCode = Number(match[1]);
      if (statusCode !== 200) {
        fail(new Error(`Proxy CONNECT to ${authority} failed with HTTP ${statusCode} ${(match[2] ?? "").trim()}`.trim()));
        return;
      }

      settled = true;
      cleanupListeners();
      if (remainder.length > 0) {
        sock.unshift(remainder);
      }
      resolve(sock);
    };

    const onError = (err) => fail(new Error(`Proxy CONNECT error: ${err.message}`));
    const onCloseBeforeDone = () => fail(new Error("Proxy closed connection before completing HTTP CONNECT"));
    const onTimeout = () => fail(new Error("Proxy CONNECT tunnel timed out"));

    sock.setTimeout(timeoutMs);
    sock.on(parsedProxy.protocol === "https:" ? "secureConnect" : "connect", onConnect);
    sock.on("data", onData);
    sock.on("error", onError);
    sock.on("end", onCloseBeforeDone);
    sock.on("close", onCloseBeforeDone);
    sock.on("timeout", onTimeout);
  });
}

async function inspectLiveTlsSpkiSha256(solverUrl, options = {}) {
  const parsed = new URL(solverUrl);
  if (parsed.protocol !== "https:") return { spkiSha256: null, error: null, viaProxy: false };
  const host = parsed.hostname;
  const port = parsed.port ? Number(parsed.port) : 443;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const proxyUrl = resolveProxyUrl(solverUrl, options.proxyUrl ?? null, options.env ?? process.env);

  let tunnelSocket = null;
  if (proxyUrl) {
    try {
      tunnelSocket = await openHttpConnectTunnel(proxyUrl, host, port, timeoutMs);
    } catch (err) {
      return {
        spkiSha256: null,
        error: err instanceof Error ? err.message : String(err),
        viaProxy: true,
      };
    }
  }

  return await new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const tlsOpts = tunnelSocket
      ? {
          socket: tunnelSocket,
          ...(net.isIP(host) === 0 ? { servername: host } : {}),
          checkServerIdentity: (_h, cert) => tls.checkServerIdentity(host, cert),
          rejectUnauthorized: true,
        }
      : {
          host,
          port,
          ...(net.isIP(host) === 0 ? { servername: host } : {}),
          checkServerIdentity: (_h, cert) => tls.checkServerIdentity(host, cert),
          rejectUnauthorized: true,
        };

    const socket = tls.connect(tlsOpts, () => {
      try {
        const peer = socket.getPeerCertificate(false);
        socket.end();
        if (!peer || !peer.raw || peer.raw.length === 0) {
          finish({ spkiSha256: null, error: "Empty peer TLS certificate", viaProxy: Boolean(proxyUrl) });
          return;
        }
        const cert = new X509Certificate(peer.raw);
        const spkiDer = cert.publicKey.export({ type: "spki", format: "der" });
        const spkiSha256 = createHash("sha256").update(spkiDer).digest("hex");
        finish({ spkiSha256, error: null, viaProxy: Boolean(proxyUrl) });
      } catch (err) {
        socket.destroy();
        finish({
          spkiSha256: null,
          error: err instanceof Error ? err.message : String(err),
          viaProxy: Boolean(proxyUrl),
        });
      }
    });

    socket.setTimeout(timeoutMs, () => {
      socket.destroy();
      finish({
        spkiSha256: null,
        error: "TLS peer certificate inspection timed out",
        viaProxy: Boolean(proxyUrl),
      });
    });

    socket.on("error", (err) => {
      socket.destroy();
      finish({
        spkiSha256: null,
        error: err instanceof Error ? err.message : String(err),
        viaProxy: Boolean(proxyUrl),
      });
    });
  });
}

function computeExpectedReportDataHex(tlsSpkiSha256, solverFarId, chainAddresses) {
  if (
    typeof tlsSpkiSha256 !== "string" ||
    !HEX_64_RE.test(tlsSpkiSha256.trim()) ||
    typeof solverFarId !== "string" ||
    !HEX_64_RE.test(solverFarId.trim()) ||
    !chainAddresses ||
    typeof chainAddresses !== "object"
  ) {
    return null;
  }
  const canonicalAddrs = ["near", "solana", "base", "robinhood", "bnb"]
    .map((c) => `${c}:${chainAddresses[c] ?? ""}`)
    .join("|");
  const digest = createHash("sha256")
    .update(tlsSpkiSha256.trim().toLowerCase(), "utf8")
    .update(solverFarId.trim(), "utf8")
    .update(canonicalAddrs, "utf8")
    .digest("hex");
  return `${digest}${"00".repeat(32)}`;
}

function resolveRpcUrls(chain, env = process.env) {
  const envKey = `BLINDFILL_RPC_${chain.toUpperCase()}`;
  const override = typeof env[envKey] === "string" ? env[envKey].trim() : "";
  if (override) {
    return override
      .split(",")
      .map((u) => u.trim())
      .filter(Boolean);
  }
  return DEFAULT_PUBLIC_RPCS[chain] ?? [];
}

async function jsonRpcPost(url, method, params, fetchFn, timeoutMs) {
  const res = await fetchFn(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${url}`);
  }
  const data = await res.json();
  if (!data || typeof data !== "object") {
    throw new Error(`Malformed JSON-RPC response from ${url}`);
  }
  return data;
}

async function probeWalletIsFresh(chain, address, options = {}) {
  const rpcUrls = options.rpcUrls ?? resolveRpcUrls(chain, options.env ?? process.env);
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 8_000;

  if (!Array.isArray(rpcUrls) || rpcUrls.length === 0) {
    throw new Error(`No public RPC endpoints configured for chain "${chain}"`);
  }

  let lastErr = null;
  for (const url of rpcUrls) {
    try {
      if (chain === "solana") {
        const [sigRes, balRes, splRes, spl22Res] = await Promise.all([
          jsonRpcPost(url, "getSignaturesForAddress", [address, { limit: 1, commitment: "confirmed" }], fetchFn, timeoutMs),
          jsonRpcPost(url, "getBalance", [address, { commitment: "confirmed" }], fetchFn, timeoutMs),
          jsonRpcPost(
            url,
            "getTokenAccountsByOwner",
            [address, { programId: SOLANA_SPL_PROGRAM }, { encoding: "base64", commitment: "confirmed" }],
            fetchFn,
            timeoutMs,
          ),
          jsonRpcPost(
            url,
            "getTokenAccountsByOwner",
            [address, { programId: SOLANA_SPL_2022_PROGRAM }, { encoding: "base64", commitment: "confirmed" }],
            fetchFn,
            timeoutMs,
          ),
        ]);
        if (sigRes.error) throw new Error(`Solana getSignaturesForAddress error: ${JSON.stringify(sigRes.error)}`);
        if (balRes.error) throw new Error(`Solana getBalance error: ${JSON.stringify(balRes.error)}`);
        if (splRes.error) throw new Error(`Solana SPL getTokenAccountsByOwner error: ${JSON.stringify(splRes.error)}`);
        if (spl22Res.error) throw new Error(`Solana Token-2022 getTokenAccountsByOwner error: ${JSON.stringify(spl22Res.error)}`);
        if (
          !Array.isArray(sigRes.result) ||
          typeof balRes.result?.value !== "number" ||
          !Array.isArray(splRes.result?.value) ||
          !Array.isArray(spl22Res.result?.value)
        ) {
          throw new Error("Malformed Solana RPC response");
        }
        const splAccountCount = splRes.result.value.length + spl22Res.result.value.length;
        const fresh = sigRes.result.length === 0 && balRes.result.value === 0 && splAccountCount === 0;
        return {
          fresh,
          reason: fresh
            ? "zero-history"
            : `sigs=${sigRes.result.length},lamports=${balRes.result.value},splAccounts=${splAccountCount}`,
          rpcUrl: url,
        };
      }

      if (chain === "base" || chain === "robinhood" || chain === "bnb") {
        const assetAddr = typeof options.assetAddr === "string" ? options.assetAddr.trim() : "";
        const checkErc20 = EVM_ADDR_RE.test(assetAddr);
        const evmCalls = [
          jsonRpcPost(url, "eth_getTransactionCount", [address, "latest"], fetchFn, timeoutMs),
          jsonRpcPost(url, "eth_getBalance", [address, "latest"], fetchFn, timeoutMs),
        ];
        if (checkErc20) {
          const balCallData = `0x70a08231${address.replace(/^0x/i, "").toLowerCase().padStart(64, "0")}`;
          evmCalls.push(jsonRpcPost(url, "eth_call", [{ to: assetAddr, data: balCallData }, "latest"], fetchFn, timeoutMs));
        }
        const [nonceRes, balRes, erc20Res] = await Promise.all(evmCalls);
        if (nonceRes.error) throw new Error(`EVM eth_getTransactionCount error: ${JSON.stringify(nonceRes.error)}`);
        if (balRes.error) throw new Error(`EVM eth_getBalance error: ${JSON.stringify(balRes.error)}`);
        if (
          typeof nonceRes.result !== "string" ||
          !/^0x[0-9a-f]+$/i.test(nonceRes.result) ||
          typeof balRes.result !== "string" ||
          !/^0x[0-9a-f]+$/i.test(balRes.result)
        ) {
          throw new Error("Malformed EVM RPC response");
        }
        let erc20Bal = 0n;
        if (checkErc20) {
          if (erc20Res.error) throw new Error(`EVM ERC-20 balanceOf eth_call error: ${JSON.stringify(erc20Res.error)}`);
          if (typeof erc20Res.result !== "string" || !/^0x[0-9a-f]*$/i.test(erc20Res.result)) {
            throw new Error("Malformed EVM ERC-20 balanceOf response");
          }
          erc20Bal = erc20Res.result === "0x" ? 0n : BigInt(erc20Res.result);
        }
        const nonce = BigInt(nonceRes.result);
        const balance = BigInt(balRes.result);
        const fresh = nonce === 0n && balance === 0n && erc20Bal === 0n;
        return {
          fresh,
          reason: fresh ? "zero-history" : `nonce=${nonce},wei=${balance},erc20=${erc20Bal}`,
          rpcUrl: url,
        };
      }

      if (chain === "near") {
        const viewRes = await jsonRpcPost(
          url,
          "query",
          { request_type: "view_account", finality: "final", account_id: address },
          fetchFn,
          timeoutMs,
        );
        if (viewRes.error) {
          if (viewRes.error?.cause?.name === "UNKNOWN_ACCOUNT") {
            return { fresh: true, reason: "UNKNOWN_ACCOUNT", rpcUrl: url };
          }
          throw new Error(`NEAR view_account error: ${JSON.stringify(viewRes.error)}`);
        }
        if (viewRes.result && typeof viewRes.result === "object") {
          return {
            fresh: false,
            reason: `account-exists(amount=${viewRes.result.amount ?? "unknown"})`,
            rpcUrl: url,
          };
        }
        throw new Error("Malformed NEAR RPC response");
      }

      throw new Error(`Unsupported chain for fresh wallet probe: ${chain}`);
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
    }
  }

  throw new Error(
    `Fresh wallet RPC probe failed for ${chain} address ${address}: ${lastErr?.message ?? "unknown error"}`,
  );
}

async function selectFreshWallet({
  sdk,
  rootBytes,
  chain,
  startIndex,
  maxProbes = MAX_FRESH_WALLET_PROBES,
  probeFn = probeWalletIsFresh,
  probeOptions = {},
}) {
  let idx = startIndex;
  const skippedIndices = [];
  for (let attempt = 0; attempt < maxProbes; attempt++) {
    const candidate = sdk.deriveFreshWallet(rootBytes, chain, idx);
    const probe = await probeFn(chain, candidate.address, probeOptions);
    if (probe.fresh) {
      return {
        wallet: candidate,
        walletIndex: idx,
        skippedCount: skippedIndices.length,
        skippedIndices,
        probe,
      };
    }
    skippedIndices.push(idx);
    idx += 1;
  }
  throw new Error(
    `Refusing live trade: all ${maxProbes} candidate ${chain} wallets starting at walletIndex=${startIndex} already have on-chain history or balance (probed ${startIndex}..${startIndex + maxProbes - 1})`,
  );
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
          const bumpedIndex = Math.max(raw.walletIndex, DEMO_ROOT_MIN_WALLET_INDEX);
          const needsBump = bumpedIndex !== raw.walletIndex;
          return {
            keyFile,
            created: false,
            updated: needsBump,
            pendingPersist: needsBump,
            state: {
              version: 1,
              deviceRootHex: normalizedRoot,
              walletIndex: bumpedIndex,
              createdAt: typeof raw.createdAt === "string" ? raw.createdAt : nowIso,
              updatedAt: needsBump ? nowIso : typeof raw.updatedAt === "string" ? raw.updatedAt : nowIso,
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
          walletIndex: DEMO_ROOT_MIN_WALLET_INDEX,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      };
    }
    const state = {
      version: 1,
      deviceRootHex: normalizedRoot,
      walletIndex: DEMO_ROOT_MIN_WALLET_INDEX,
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
    if (act.methodName !== "ft_transfer_call" && act.methodName !== "ft_transfer") {
      throw new Error(`Refusing NEAR DelegateAction with unexpected method "${act.methodName}"`);
    }
    if (String(act.deposit) !== "1") {
      throw new Error(`Refusing NEAR ${act.methodName} with deposit "${act.deposit}" (expected "1")`);
    }
    let parsedArgs;
    try {
      parsedArgs = JSON.parse(act.argsJson);
    } catch {
      throw new Error(`Refusing NEAR ${act.methodName} with non-JSON args`);
    }
    if (parsedArgs?.amount !== deliveredAmount) {
      throw new Error(
        `Refusing NEAR ${act.methodName} with amount "${parsedArgs?.amount}" (expected "${deliveredAmount}")`,
      );
    }
    if (act.methodName === "ft_transfer_call") {
      if (parsedArgs?.receiver_id !== NEAR_DEX_ROUTER) {
        throw new Error(
          `Refusing NEAR ft_transfer_call to unexpected router "${parsedArgs?.receiver_id}" (expected "${NEAR_DEX_ROUTER}")`,
        );
      }
      if (typeof parsedArgs?.msg !== "string" || !parsedArgs.msg.trim().startsWith("{")) {
        throw new Error("Refusing NEAR ft_transfer_call with missing or non-JSON swap msg");
      }
      let innerMsg;
      try {
        innerMsg = JSON.parse(parsedArgs.msg);
      } catch {
        throw new Error("Refusing NEAR ft_transfer_call with malformed swap msg JSON");
      }
      if (
        !innerMsg?.swap_out_recipient ||
        !sameChainAddress("near", innerMsg.swap_out_recipient, expectedSolverChainAddr)
      ) {
        throw new Error(
          `Refusing NEAR sell swap_out_recipient "${innerMsg?.swap_out_recipient}" != solver "${expectedSolverChainAddr}"`,
        );
      }
    } else {
      if (
        !expectedSolverChainAddr ||
        typeof parsedArgs?.receiver_id !== "string" ||
        !sameChainAddress("near", parsedArgs.receiver_id, expectedSolverChainAddr)
      ) {
        throw new Error(
          `Refusing NEAR ft_transfer to unexpected receiver "${parsedArgs?.receiver_id}" (expected "${expectedSolverChainAddr}")`,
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
  const EVM_CHAIN_IDS = { base: 8453, robinhood: 4663, bnb: 56 };
  const expectedChainId = EVM_CHAIN_IDS[chain];
  const allowedRouters = ALLOWED_EVM_ROUTERS[chain];
  const { chainId, steps } = signingPayload;
  const maxSteps = chain === "bnb" ? 5 : 3;
  if (!expectedChainId || !allowedRouters || chainId !== expectedChainId || !Array.isArray(steps) || steps.length === 0 || steps.length > maxSteps) {
    throw new Error(`Refusing EVM sell with unexpected chainId ${chainId} or step count ${steps?.length ?? 0}`);
  }
  const maxApproveAmt = BigInt(deliveredAmount);
  for (const s of steps) {
    if (typeof s.to !== "string" || !EVM_ADDR_RE.test(s.to)) {
      throw new Error(`Refusing EVM sell step with invalid target address "${s.to}"`);
    }
    const targetLower = s.to.toLowerCase();
    const dataLower = typeof s.data === "string" ? s.data.toLowerCase() : "";
    const stepVal = BigInt(s.value || "0");
    const isSolverSweep =
      chain === "bnb" &&
      (s.stepId === "sweep" || s.stepId === "sweep-bonus") &&
      Boolean(expectedSolverChainAddr) &&
      targetLower === expectedSolverChainAddr.toLowerCase() &&
      (dataLower === "0x" || dataLower === "") &&
      stepVal > 0n;
    if (isSolverSweep) {
      continue;
    }
    if (stepVal !== 0n) {
      throw new Error(`Refusing EVM sell step with non-zero native value ${s.value}`);
    }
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
  let nymDisconnect = null;
  let nymStarted = false;
  let nymSummary = null;
  let activeFetch = fetch;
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

  try {
    assertSupportedNodeVersion();
  } catch (err) {
    const msg = formatErrorValue(err instanceof Error ? err.message : err, "Unsupported Node.js version");
    if (jsonRequested) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
    } else {
      process.stderr.write(`Error: ${msg}\n`);
    }
    process.exitCode = 1;
    return;
  }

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
  const activeProxyUrl = resolveProxyUrl(opts.solver, opts.viaProxy, process.env);
  if (activeProxyUrl) {
    try {
      const parsedProxy = new URL(activeProxyUrl);
      if (parsedProxy.password) {
        secrets.add(parsedProxy.password);
        secrets.add(decodeURIComponent(parsedProxy.password));
      }
    } catch {
      // ignore invalid env proxy here; inspectLiveTlsSpkiSha256 handles it
    }
  }
  const log = (line) => {
    const safe = redactSecrets(line, secrets);
    if (opts.json) {
      process.stderr.write(`${safe}\n`);
    } else {
      process.stdout.write(`${safe}\n`);
    }
  };

  let origConsoleLog = null;
  let origConsoleInfo = null;
  let origConsoleDebug = null;
  if (opts.json && opts.nym) {
    // Keep stdout pure JSON when @nymproject/mix-tunnel logs [smolmix] diagnostics
    origConsoleLog = console.log;
    origConsoleInfo = console.info;
    origConsoleDebug = console.debug;
    const toStderr = (...args) => {
      const text = args.map((a) => (typeof a === "string" ? a : String(a))).join(" ");
      process.stderr.write(`${redactSecrets(text, secrets)}\n`);
    };
    console.log = toStderr;
    console.info = toStderr;
    console.debug = toStderr;
  }

  try {
    const sdk = await loadSdk();

    let nymGuarded = null;
    if (opts.nym) {
      log("[0/5] Connecting Nym 3-hop Mixnet tunnel (fail-closed MixGuard active)");
      let nymMod;
      try {
        nymMod = await import("@nymproject/mix-fetch");
      } catch (err) {
        if (err && (err.code === "ERR_MODULE_NOT_FOUND" || err.code === "MODULE_NOT_FOUND")) {
          throw new Error(
            "--nym requires optional package @nymproject/mix-fetch@3.1.2. Run via: npx -y -p @nymproject/mix-fetch@3.1.2 -p @unrlzd/blindfill@latest blindfill ...",
          );
        }
        throw err;
      }
      const allowedHosts = buildNymAllowedHosts(opts.solver, process.env);
      let tunnelReady = false;
      nymDisconnect = nymMod.disconnectMixTunnel;
      nymGuarded = createCliNymFetch({
        mixFetchFn: nymMod.mixFetch,
        isReady: () => tunnelReady,
        allowedHosts,
      });
      // Immediately switch activeFetch to fail-closed guard BEFORE handshake completes
      activeFetch = nymGuarded;

      const tNym = performance.now();
      nymStarted = true;
      let setupTimer;
      await Promise.race([
        nymMod.setupMixTunnel({
          clientId: "blindfill-cli",
          connectTimeoutMs: 60_000,
          ...(opts.nymIpr ? { preferredIpr: opts.nymIpr } : {}),
        }),
        new Promise((_, reject) => {
          setupTimer = setTimeout(() => reject(new Error("Nym Mixnet handshake timed out after 75s")), 75_000);
        }),
      ]).finally(() => clearTimeout(setupTimer));
      const handshakeMs = Math.round(performance.now() - tNym);
      if (typeof nymMod.getTunnelState === "function") {
        const ts = await nymMod.getTunnelState();
        if (ts?.state !== "ready") {
          throw new Error(`Nym tunnel entered unexpected state "${ts?.state ?? "unknown"}"`);
        }
      }
      tunnelReady = true;

      let nymExitIp = null;
      let exitIpMs = null;
      const tIp = performance.now();
      try {
        const ipRes = await nymGuarded("https://api.ipify.org?format=json", {
          method: "GET",
          signal: AbortSignal.timeout(25_000),
        });
        if (ipRes.ok) {
          const ipData = await ipRes.json();
          if (typeof ipData?.ip === "string" && NYM_VALID_IP_RE.test(ipData.ip.trim())) {
            nymExitIp = ipData.ip.trim();
            exitIpMs = Math.round(performance.now() - tIp);
          }
        }
      } catch {
        // Record exitIp=null honestly if api.ipify.org timed out over mixnet
      }

      nymSummary = {
        enabled: true,
        handshakeMs,
        exitIp: nymExitIp,
        exitIpMs,
        clearnetFallbackBlocked: true,
      };
      log(
        `      nym ready in ${handshakeMs}ms | exitIp=${nymExitIp ?? "unavailable"}${exitIpMs !== null ? ` (${exitIpMs}ms)` : ""} | clearnetFallbackBlocked=true`,
      );
    }

    // Step 1: Hardware Attestation + Live TLS Socket Check (skipped on clearnet when --nym is active)
    log(`[1/5] Verifying solver attestation (${opts.solver})`);
    if (!opts.allowNonTee && !opts.solver.startsWith("https://")) {
      throw new Error(
        `Refusing non-HTTPS solver URL "${opts.solver}" in attested mode. Use https:// or pass --allow-non-tee for local dev/tests.`,
      );
    }

    const attTimeoutMs = opts.nym ? 25_000 : 10_000;
    const [attestation, tlsInspect] = await Promise.all([
      fetchJson(`${opts.solver}/v1/attestation`, { method: "GET" }, attTimeoutMs, activeFetch),
      opts.nym
        ? Promise.resolve({ spkiSha256: null, error: null, viaProxy: false, skippedForNym: true })
        : inspectLiveTlsSpkiSha256(opts.solver, { proxyUrl: opts.viaProxy, env: process.env }),
    ]);

    const parsedSolverUrl = new URL(opts.solver);
    const testRootFp =
      isLoopbackHost(parsedSolverUrl.hostname) &&
      typeof process.env.BLINDFILL_TEST_DCAP_ROOT_FINGERPRINT === "string" &&
      process.env.BLINDFILL_TEST_DCAP_ROOT_FINGERPRINT.trim()
        ? process.env.BLINDFILL_TEST_DCAP_ROOT_FINGERPRINT.trim()
        : null;

    const serverReportedTeeVerified = attestation.teeVerified === true;
    const composeHashPinned =
      typeof attestation.composeHash === "string" &&
      attestation.composeHash.trim().toLowerCase() === opts.composeHash;

    let binaryQuote = null;
    let binaryQuoteError = null;
    if (typeof attestation.rawQuoteHex === "string" && attestation.rawQuoteHex.trim().length > 0) {
      try {
        binaryQuote = verifyRawTdxQuoteV4(attestation.rawQuoteHex, {
          expectedMrtd: opts.mrtd,
          expectedReportData: attestation.reportDataHex ?? undefined,
          expectedRtmrs: attestation.rtmrs ?? undefined,
          ...(testRootFp ? { trustedRootFingerprints: [testRootFp] } : {}),
        });
      } catch (err) {
        binaryQuoteError = err instanceof Error ? err.message : String(err);
      }
    }

    const clientVerifiedQuote = Boolean(binaryQuote?.verified === true);
    const intelRootCaVerified = Boolean(binaryQuote?.intelRootCaVerified === true);
    const rtmr3Pinned = Boolean(binaryQuote && binaryQuote.rtmrs.rtmr3 === opts.rtmr3);

    const tdxCheck = sdk.verifyTdxAttestation(attestation, [opts.mrtd]);
    const mrtdMatchesPinned = Boolean(
      binaryQuote
        ? binaryQuote.mrtd === opts.mrtd
        : typeof attestation.measurementSha384 === "string" &&
            attestation.measurementSha384.trim().toLowerCase() === opts.mrtd,
    );

    const liveBoundReportData = opts.nym
      ? computeExpectedReportDataHex(
          attestation.tlsPubkeySha256,
          attestation.solverFarId,
          attestation.chainAddresses,
        )
      : computeExpectedReportDataHex(
          tlsInspect.spkiSha256,
          attestation.solverFarId,
          attestation.chainAddresses,
        );
    const reportDataVerified = Boolean(
      binaryQuote && liveBoundReportData && binaryQuote.reportData === liveBoundReportData,
    );
    const tlsCertMatchesReportData = Boolean(
      !opts.nym &&
        reportDataVerified &&
        typeof attestation.tlsPubkeySha256 === "string" &&
        tlsInspect.spkiSha256 &&
        tlsInspect.spkiSha256.toLowerCase() === attestation.tlsPubkeySha256.trim().toLowerCase(),
    );

    if (!opts.allowNonTee) {
      if (attestation.mode !== "phase2-intel-tdx" || !serverReportedTeeVerified) {
        throw new Error(
          `Refusing non-TEE solver (mode=${attestation.mode ?? "unknown"}, serverReportedTeeVerified=${serverReportedTeeVerified}). Pass --allow-non-tee for local dev/tests.`,
        );
      }
      if (
        typeof attestation.measurementSha384 !== "string" ||
        attestation.measurementSha384.trim().toLowerCase() !== opts.mrtd
      ) {
        throw new Error(
          `Refusing solver with unpinned Intel TDX MRTD (got ${attestation.measurementSha384 ?? "null"}, expected ${opts.mrtd})`,
        );
      }
      if (!composeHashPinned) {
        throw new Error(
          `Refusing solver with unpinned composeHash (got ${attestation.composeHash ?? "null"}, expected ${opts.composeHash})`,
        );
      }
      if (!clientVerifiedQuote) {
        throw new Error(
          `Refusing solver: client-side Intel TDX DCAP Quote v4 verification failed (${binaryQuoteError ?? "missing rawQuoteHex"})`,
        );
      }
      if (!testRootFp && !intelRootCaVerified) {
        throw new Error("Refusing solver: PCK certificate chain did not terminate at pinned Intel SGX Root CA");
      }
      if (!rtmr3Pinned) {
        throw new Error(
          `Refusing solver with unpinned Intel TDX RTMR3 (got ${binaryQuote?.rtmrs?.rtmr3 ?? "null"}, expected ${opts.rtmr3})`,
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
      if (opts.nym) {
        if (!reportDataVerified) {
          throw new Error(
            "Refusing solver under --nym: attested binary report_data does not match solver TLS SPKI + account + chainAddresses",
          );
        }
      } else {
        if (tlsInspect.error) {
          throw new Error(`Refusing solver: live TLS peer certificate inspection failed (${tlsInspect.error})`);
        }
        if (!opts.allowGatewayTls && !tlsCertMatchesReportData) {
          throw new Error(
            `Refusing solver: live TLS SPKI (${tlsInspect.spkiSha256 ?? "null"}) does not match attested binary report_data tlsPubkeySha256 (${attestation.tlsPubkeySha256 ?? "null"}). Pass --allow-gateway-tls only if testing a raw Phala TEE Gateway URL.`,
          );
        }
      }
    }

    const rawHex = typeof attestation.rawQuoteHex === "string" ? attestation.rawQuoteHex.replace(/^0x/i, "").trim() : "";
    const attestationSummary = {
      mode: attestation.mode ?? "unknown",
      serverReportedTeeVerified,
      clientVerifiedQuote,
      intelRootCaVerified,
      rtmr3Pinned,
      composeHashPinned,
      measurementSha384: binaryQuote?.mrtd ?? attestation.measurementSha384 ?? null,
      rtmr3: binaryQuote?.rtmrs?.rtmr3 ?? null,
      mrtdMatchesPinned,
      reportDataVerified,
      appId: attestation.appId ?? null,
      composeHash: attestation.composeHash ?? null,
      verificationUrl: attestation.verificationUrl ?? null,
      rawQuoteBytes: rawHex.length > 0 ? Math.floor(rawHex.length / 2) : 0,
      rootCaFingerprint256: binaryQuote?.rootCaFingerprint256 ?? null,
      pckLeafSubject: binaryQuote?.pckLeafSubject ?? null,
      pckLeafValidTo: binaryQuote?.pckLeafValidTo ?? null,
      solverFarId: attestation.solverFarId ?? null,
      tlsPubkeySha256: attestation.tlsPubkeySha256 ?? null,
      liveTlsSpkiSha256: tlsInspect.spkiSha256,
      tlsCertMatchesReportData,
      ...(opts.nym
        ? {
            tlsTransport: "nym-rustls-exit-tunnel",
            tlsBinding: "webpki-over-nym-tunnel",
            tlsPeerSocketSkippedForNymPrivacy: true,
          }
        : {}),
      ...(tlsInspect.viaProxy ? { tlsViaProxy: true } : {}),
      ...(binaryQuoteError && opts.allowNonTee ? { clientQuoteVerifyError: binaryQuoteError } : {}),
      ...(tlsInspect.error ? { tlsInspectError: tlsInspect.error } : {}),
    };
    log(
      `      mode=${attestationSummary.mode} clientVerifiedQuote=${clientVerifiedQuote} intelRootCa=${intelRootCaVerified} rtmr3Pinned=${rtmr3Pinned} composeHashPinned=${composeHashPinned} mrtdPinned=${mrtdMatchesPinned} tlsMatchesReportData=${tlsCertMatchesReportData}`,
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
      opts.nym ? 35_000 : 25_000,
      activeFetch,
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
            opts.nym ? 35_000 : 25_000,
            activeFetch,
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
      fetchFn: activeFetch,
    });
    const rail = new sdk.ConfidentialIntentsRail({
      baseUrl: `${opts.solver}/v1/rail`,
      nearRpcUrl: opts.nym ? "https://free.rpc.fastnear.com" : `${opts.solver}/v1/rpc-proxy/near`,
      headers: { "x-demo-token": quoteSessionToken },
      fetchFn: activeFetch,
    });

    const balanceUsd = activeFar ? await readPrivateUsdcBalance(rail, activeFar) : null;
    log(
      balanceSkippedReason
        ? `      farAccountId=${quoteFarId} keyBinding=${keyBinding} fundedNote=${login.fundedNote ?? "n/a"} balanceUsd=skipped (${balanceSkippedReason})`
        : `      farAccountId=${quoteFarId} keyBinding=${keyBinding} fundedNote=${login.fundedNote ?? "n/a"} balanceUsd=${balanceUsd === null ? "unavailable" : `$${balanceUsd.toFixed(4)}`}`,
    );

    // Step 4: Token Selection, Live Quote & Local Payload Verification
    log(`[4/5] Fetching live ${opts.chain} token & verifying buy quote ($${opts.usd.toFixed(2)})`);
    const isLocalSolver = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(opts.solver);
    const catalogUrl = isLocalSolver
      ? `${opts.solver}/v1/tokens`
      : "https://confidential.unrealized.trade/api/catalog";
    const catalog = await fetchJson(catalogUrl, { method: "GET" }, opts.nym ? 25_000 : 15_000, activeFetch);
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
        ...(nymSummary
          ? {
              nym: {
                ...nymSummary,
                routedRequests: nymGuarded?.getStats().routedRequests ?? 0,
                blockedAttempts: nymGuarded?.getStats().blockedAttempts ?? 0,
              },
            }
          : {}),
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
      return { nymStarted };
    }

    if (!activeFar || !activeRootBytes) {
      throw new Error("Cannot execute live trade without a matching signing key");
    }

    // Step 5: Execute Buy + Sell Round-Trip
    let usedWalletIndex = keyRecord.state.walletIndex;
    let freshWallet;
    if (!opts.allowNonTee) {
      const selected = await selectFreshWallet({
        sdk,
        rootBytes: activeRootBytes,
        chain: opts.chain,
        startIndex: usedWalletIndex,
        maxProbes: MAX_FRESH_WALLET_PROBES,
        probeOptions: { assetAddr: token.address, fetchFn: activeFetch, ...(opts.nym ? { timeoutMs: 25_000 } : {}) },
      });
      freshWallet = selected.wallet;
      usedWalletIndex = selected.walletIndex;
      if (selected.skippedCount > 0) {
        log(
          `      skipped ${selected.skippedCount} previously used ${opts.chain} wallet(s); selected fresh W_${usedWalletIndex}`,
        );
      }
    } else {
      freshWallet = sdk.deriveFreshWallet(activeRootBytes, opts.chain, usedWalletIndex);
    }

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
      ...(nymSummary
        ? {
            nym: {
              ...nymSummary,
              routedRequests: nymGuarded?.getStats().routedRequests ?? 0,
              blockedAttempts: nymGuarded?.getStats().blockedAttempts ?? 0,
            },
          }
        : {}),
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
  } finally {
    if (nymStarted && typeof nymDisconnect === "function") {
      let discTimer;
      await Promise.race([
        nymDisconnect().catch(() => {}),
        new Promise((resolve) => {
          discTimer = setTimeout(resolve, 5_000);
        }),
      ]).finally(() => clearTimeout(discTimer));
    }
    if (origConsoleLog) console.log = origConsoleLog;
    if (origConsoleInfo) console.info = origConsoleInfo;
    if (origConsoleDebug) console.debug = origConsoleDebug;
  }
  return { nymStarted };
}

export {
  assertSupportedNodeVersion,
  buildNymAllowedHosts,
  computeExpectedReportDataHex,
  createCliNymFetch,
  DEMO_ROOT_MIN_WALLET_INDEX,
  inspectLiveTlsSpkiSha256,
  loadOrCreateDeviceKey,
  main,
  MAX_FRESH_WALLET_PROBES,
  MixGuardBypassBlockedError,
  normalizeProxyUrlString,
  openHttpConnectTunnel,
  parseArgs,
  PINNED_TDX_COMPOSE_HASH,
  PINNED_TDX_MRTD,
  PINNED_TDX_RTMR3,
  probeWalletIsFresh,
  resolveProxyUrl,
  selectFreshWallet,
  shouldBypassProxy,
  validateNymCliUrl,
};

function isDirectRun() {
  if (typeof process.argv[1] !== "string" || !process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(process.argv[1]).href === import.meta.url;
  }
}

if (isDirectRun()) {
  const result = await main();
  if (result?.nymStarted) {
    // @nymproject/mix-tunnel keeps up to ~3h wasmtimer handles alive in Node 22.
    // Flush stdout/stderr before forcing clean exit so piped JSON is never truncated.
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 500);
      t.unref?.();
      process.stdout.write("", () => {
        clearTimeout(t);
        resolve();
      });
    });
    process.exit(process.exitCode ?? 0);
  }
}
