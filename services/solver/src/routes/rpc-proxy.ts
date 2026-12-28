import type { IncomingMessage, ServerResponse } from "node:http";
import type { ChainId } from "@unrlzd/blindfill";
import { redactErrorText } from "../errors.js";
import { redactRpcUrl } from "../executors/near.js";
import { logEvent, readBody, sendJson } from "../http/json.js";
import type { SolverContext } from "./context.js";

const RPC_READ_METHODS_BY_CHAIN: Readonly<Record<ChainId, ReadonlySet<string>>> = {
  solana: new Set([
    "getBalance",
    "getAccountInfo",
    "getTokenAccountsByOwner",
    "getTokenAccountBalance",
    "getLatestBlockhash",
  ]),
  near: new Set(["query", "tx"]),
  base: new Set([
    "eth_getBalance",
    "eth_call",
    "eth_gasPrice",
    "eth_estimateGas",
    "eth_getTransactionCount",
    "eth_feeHistory",
    "eth_getTransactionReceipt",
  ]),
  bnb: new Set([
    "eth_getBalance",
    "eth_call",
    "eth_gasPrice",
    "eth_estimateGas",
    "eth_getTransactionCount",
    "eth_feeHistory",
    "eth_getTransactionReceipt",
  ]),
  robinhood: new Set([
    "eth_getBalance",
    "eth_call",
    "eth_gasPrice",
    "eth_estimateGas",
    "eth_getTransactionCount",
    "eth_feeHistory",
    "eth_getTransactionReceipt",
  ]),
};

const RPC_BROADCAST_METHODS_BY_CHAIN: Readonly<Record<ChainId, ReadonlySet<string>>> = {
  solana: new Set(["sendTransaction"]),
  near: new Set(["broadcast_tx_commit", "broadcast_tx_async"]),
  base: new Set(["eth_sendRawTransaction"]),
  bnb: new Set(["eth_sendRawTransaction"]),
  robinhood: new Set(["eth_sendRawTransaction"]),
};

export async function handleRpcProxy(
  ctx: SolverContext,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  cors?: string,
): Promise<boolean> {
  if (req.method !== "POST" || !path.startsWith("/v1/rpc-proxy/")) return false;

  const { config, rateLimiters } = ctx;
  const rawChain = path.slice("/v1/rpc-proxy/".length);
  const rpcMap: Record<ChainId, string> = {
    near: config.nearRpcs[0],
    solana: config.solRpcs[0],
    base: config.baseRpcs[0],
    robinhood: config.hoodRpcs[0],
    bnb: config.bnbRpcs[0],
  };
  if (!Object.hasOwn(rpcMap, rawChain)) {
    sendJson(res, 404, { error: `Unknown chain ${rawChain}` }, cors);
    return true;
  }
  const chain = rawChain as ChainId;
  const target = rpcMap[chain];

  const body = await readBody<Record<string, unknown>>(req);
  const method = String(body.method ?? "");
  const isAllowedRead = RPC_READ_METHODS_BY_CHAIN[chain].has(method);
  const isAllowedBroadcast = RPC_BROADCAST_METHODS_BY_CHAIN[chain].has(method);
  if (!isAllowedRead && !isAllowedBroadcast) {
    sendJson(res, 403, { error: `RPC proxy blocked method (${method}) on ${chain}` }, cors);
    return true;
  }

  if (isAllowedBroadcast) {
    const { betaSession, demoSession: sess, externalPass, invalidBetaToken } = ctx.resolveSession(req);
    const sessionKey = betaSession?.farAccountId ?? sess?.farAccountId ?? externalPass?.farAccountId;
    if (invalidBetaToken || !sessionKey) {
      sendJson(res, 401, { error: "Valid session required for RPC broadcast" }, cors);
      return true;
    }
    if (!rateLimiters.checkRpcBroadcast(sessionKey)) {
      sendJson(res, 429, { error: "RPC broadcast rate limit exceeded — try again shortly" }, cors);
      return true;
    }
  } else if (!rateLimiters.checkRpcRead(req)) {
    sendJson(res, 429, { error: "RPC read rate limit exceeded — try again shortly" }, cors);
    return true;
  }

  let r: Response;
  try {
    r = await fetch(target, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    logEvent(40, "rpc-proxy upstream error", {
      chain,
      target: redactRpcUrl(target),
      err: redactErrorText(err, target),
    });
    sendJson(res, 502, { error: `Upstream ${chain} RPC error` }, cors);
    return true;
  }
  if (!r.ok) {
    logEvent(40, "rpc-proxy upstream status", {
      chain,
      target: redactRpcUrl(target),
      status: r.status,
    });
    sendJson(res, 502, { error: `Upstream ${chain} RPC error (HTTP ${r.status})` }, cors);
    return true;
  }
  const txt = await r.text();
  res.writeHead(r.status, {
    "content-type": "application/json",
    ...(cors ? { "access-control-allow-origin": cors, ...(cors !== "*" ? { vary: "Origin" } : {}) } : {}),
  });
  res.end(txt);
  return true;
}
