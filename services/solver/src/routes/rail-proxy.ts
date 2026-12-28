import type { IncomingMessage, ServerResponse } from "node:http";
import { isHtmlOrCloudflareBody } from "../errors.js";
import { readBody, sendJson } from "../http/json.js";
import type { SolverContext } from "./context.js";

const RAIL_TOKENS_CACHE_TTL_MS = 5 * 60_000;
const ALLOWED_RAIL_PATHS = new Set([
  "/v0/auth/authenticate",
  "/v0/account/balances",
  "/v0/quote",
  "/v0/generate-intent",
  "/v0/submit-intent",
  "/v0/status",
]);
const SESSION_REQUIRED_RAIL_PATHS = new Set(["/v0/quote", "/v0/generate-intent", "/v0/submit-intent", "/v0/status"]);

function assertExternalBetaRailQuoteAllowed(
  farAccountId: string,
  parsed: Record<string, unknown>,
  solverFarId: string,
  farUsdcAssetId: string,
): void {
  const userFar = farAccountId.toLowerCase();
  const depType = String(parsed.depositType ?? "");
  const recType = String(parsed.recipientType ?? "");
  const recipient = String(parsed.recipient ?? "").toLowerCase();
  const refundTo = String(parsed.refundTo ?? "").toLowerCase();
  const refundType = String(parsed.refundType ?? "");

  if (depType === "ORIGIN_CHAIN" && recType === "CONFIDENTIAL_INTENTS") {
    if (recipient !== userFar) {
      throw new Error("Deposit recipient must match authenticated account");
    }
    return;
  }
  if (depType === "CONFIDENTIAL_INTENTS" && recType === "DESTINATION_CHAIN") {
    if (refundType !== "CONFIDENTIAL_INTENTS" || refundTo !== userFar) {
      throw new Error("Withdrawal refundTo must match authenticated account");
    }
    return;
  }
  if (depType === "CONFIDENTIAL_INTENTS" && recType === "CONFIDENTIAL_INTENTS") {
    if (
      recipient === solverFarId.toLowerCase() &&
      parsed.originAsset === farUsdcAssetId &&
      parsed.destinationAsset === farUsdcAssetId
    ) {
      return;
    }
  }
  throw new Error("Rail quote is not permitted for this session");
}

export async function handleRailProxy(
  ctx: SolverContext,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  url: URL,
  cors?: string,
): Promise<boolean> {
  if (!path.startsWith("/v1/rail/")) return false;

  const { deps, config, demoGuard, settlement } = ctx;
  const rawOcPath = path.replace(/^\/v1\/rail/, "");
  const ocPath = rawOcPath === "/tokens" ? "/v0/tokens" : rawOcPath;
  const corsHeaders = cors
    ? { "access-control-allow-origin": cors, ...(cors !== "*" ? { vary: "Origin" } : {}) }
    : {};

  if (req.method === "GET" && ocPath === "/v0/tokens") {
    const nowMs = Date.now();
    if (ctx.railTokensCache && nowMs - ctx.railTokensCache.fetchedAtMs < RAIL_TOKENS_CACHE_TTL_MS) {
      res.writeHead(200, {
        "content-type": "application/json",
        "cache-control": "public, max-age=300",
        ...corsHeaders,
      });
      res.end(ctx.railTokensCache.text);
      return true;
    }
    const hdrs: Record<string, string> = { accept: "application/json" };
    if (deps.oneClickApiKey) hdrs.authorization = `Bearer ${deps.oneClickApiKey}`;
    const r = await fetch("https://1click.chaindefuser.com/v0/tokens", {
      method: "GET",
      headers: hdrs,
      signal: AbortSignal.timeout(15_000),
    });
    const text = await r.text();
    if (r.ok) {
      ctx.railTokensCache = { text, fetchedAtMs: nowMs };
    }
    res.writeHead(r.status, {
      "content-type": "application/json",
      ...corsHeaders,
    });
    res.end(text);
    return true;
  }

  if (!ALLOWED_RAIL_PATHS.has(ocPath)) {
    sendJson(res, 404, { error: "Unsupported rail proxy path" }, cors);
    return true;
  }
  if (ctx.isGloballyPaused()) {
    sendJson(res, 503, { error: "Solver paused" }, cors);
    return true;
  }

  const demoToken = typeof req.headers["x-demo-token"] === "string" ? req.headers["x-demo-token"] : undefined;
  const { betaSession, demoSession: sess, externalPass, invalidBetaToken } = ctx.resolveSession(req);
  if (invalidBetaToken) {
    sendJson(res, 401, { error: "Invalid or expired beta session" }, cors);
    return true;
  }
  const hasAnySession = Boolean(betaSession || sess || externalPass);
  if (
    !hasAnySession &&
    (SESSION_REQUIRED_RAIL_PATHS.has(ocPath) || (deps.demoModeOnly && req.method === "POST"))
  ) {
    sendJson(res, 401, { error: "Valid demo or beta session required" }, cors);
    return true;
  }

  const effectiveBetaFarId =
    betaSession?.farAccountId ?? (externalPass?.mode === "beta" ? externalPass.farAccountId : null);
  const isDemoScoped = Boolean(!effectiveBetaFarId && (deps.demoModeOnly || sess || externalPass?.mode === "demo"));

  let safeSearch = "";
  if (req.method === "GET" && ocPath === "/v0/status") {
    const dep = url.searchParams.get("depositAddress")?.trim() ?? "";
    const memo = url.searchParams.get("depositMemo")?.trim() || undefined;
    if (!dep) {
      sendJson(res, 400, { error: "depositAddress is required" }, cors);
      return true;
    }
    if (effectiveBetaFarId) {
      if (!ctx.isRailDepositPermitted(dep, effectiveBetaFarId, memo)) {
        sendJson(res, 403, { error: "Deposit status permitted only for your session quotes" }, cors);
        return true;
      }
    } else if (isDemoScoped) {
      if (!ctx.isRailDepositPermitted(dep, null, memo)) {
        sendJson(res, 403, { error: "Demo deposit status permitted only for Solver quote deposits" }, cors);
        return true;
      }
    }
    // Rebuild query string strictly from validated parameters to prevent duplicate-param smuggling.
    const cleanParams = new URLSearchParams({ depositAddress: dep });
    if (memo) cleanParams.set("depositMemo", memo);
    safeSearch = `?${cleanParams.toString()}`;
  } else if (req.method === "GET") {
    safeSearch = url.search;
  }

  let rawBody: string | undefined;
  if (req.method === "POST") {
    const parsed = await readBody<Record<string, unknown>>(req);
    if (effectiveBetaFarId) {
      if (ocPath === "/v0/quote") {
        try {
          if (betaSession) {
            deps.betaAuth!.assertRailQuoteAllowed(betaSession, parsed, {
              solverFarId: settlement.getSolverFarId(),
            });
          } else {
            assertExternalBetaRailQuoteAllowed(
              effectiveBetaFarId,
              parsed,
              settlement.getSolverFarId(),
              config.farUsdcAssetId,
            );
          }
        } catch (e) {
          sendJson(res, 403, { error: (e as Error).message }, cors);
          return true;
        }
      } else if (ocPath === "/v0/generate-intent") {
        const dep = String(parsed.depositAddress ?? "");
        const memo = typeof parsed.depositMemo === "string" ? parsed.depositMemo.trim() || undefined : undefined;
        const signerId = typeof parsed.signerId === "string" ? parsed.signerId.trim().toLowerCase() : "";
        if (!ctx.isRailDepositPermitted(dep, effectiveBetaFarId, memo)) {
          sendJson(res, 403, { error: "Beta generate-intent permitted only for your session quotes" }, cors);
          return true;
        }
        if (!signerId || signerId !== effectiveBetaFarId.toLowerCase()) {
          sendJson(res, 403, { error: "Beta generate-intent signerId must match authenticated account" }, cors);
          return true;
        }
      } else if (ocPath === "/v0/submit-intent") {
        const signed = parsed.signedData as { payload?: string } | undefined;
        const p = JSON.parse(String(signed?.payload ?? "{}")) as {
          verifying_contract?: string;
          signer_id?: string;
          intents?: Array<{ intent?: string; receiver_id?: string; memo?: string }>;
        };
        const valid =
          p.verifying_contract === "intents.far" &&
          typeof p.signer_id === "string" &&
          p.signer_id.toLowerCase() === effectiveBetaFarId.toLowerCase() &&
          (p.intents ?? []).length > 0 &&
          (p.intents ?? []).every(
            (i) =>
              i.intent === "transfer" &&
              i.receiver_id &&
              ctx.isRailDepositPermitted(i.receiver_id, effectiveBetaFarId, i.memo),
          );
        if (!valid) {
          sendJson(res, 403, { error: "Beta submit-intent permitted only for your session quotes" }, cors);
          return true;
        }
      }
    } else if (isDemoScoped) {
      if (ocPath === "/v0/quote") {
        if (parsed.recipientType === "DESTINATION_CHAIN") {
          demoGuard.assertWithdrawAllowed(demoToken, Boolean(deps.demoModeOnly));
        }
        if (
          parsed.depositType !== "CONFIDENTIAL_INTENTS" ||
          parsed.recipientType !== "CONFIDENTIAL_INTENTS" ||
          parsed.recipient !== settlement.getSolverFarId() ||
          parsed.originAsset !== config.farUsdcAssetId ||
          parsed.destinationAsset !== config.farUsdcAssetId
        ) {
          sendJson(res, 403, { error: "Demo rail quotes are locked strictly to BlindFill Solver settlements" }, cors);
          return true;
        }
      } else if (ocPath === "/v0/generate-intent") {
        const dep = String(parsed.depositAddress ?? "");
        const memo = typeof parsed.depositMemo === "string" ? parsed.depositMemo.trim() || undefined : undefined;
        if (!ctx.isRailDepositPermitted(dep, null, memo)) {
          sendJson(res, 403, { error: "Demo generate-intent permitted only for Solver quote deposits" }, cors);
          return true;
        }
      } else if (ocPath === "/v0/submit-intent") {
        const signed = parsed.signedData as { payload?: string } | undefined;
        const p = JSON.parse(String(signed?.payload ?? "{}")) as {
          verifying_contract?: string;
          intents?: Array<{ intent?: string; receiver_id?: string; memo?: string }>;
        };
        const valid =
          p.verifying_contract === "intents.far" &&
          (p.intents ?? []).length > 0 &&
          (p.intents ?? []).every(
            (i) => i.intent === "transfer" && i.receiver_id && ctx.isRailDepositPermitted(i.receiver_id, null, i.memo),
          );
        if (!valid) {
          sendJson(res, 403, { error: "Demo submit-intent permitted only for Solver quote deposits" }, cors);
          return true;
        }
      }
    }
    rawBody = JSON.stringify(parsed);
  }

  const hdrs: Record<string, string> = { "content-type": "application/json" };
  if (ocPath === "/v0/account/balances") {
    if (typeof req.headers.authorization === "string") hdrs.authorization = req.headers.authorization;
  } else if (ocPath !== "/v0/auth/authenticate" && deps.oneClickApiKey) {
    hdrs.authorization = `Bearer ${deps.oneClickApiKey}`;
  }
  const targetUrl = `https://1click.chaindefuser.com${ocPath}${safeSearch}`;
  let r: Response;
  try {
    r = await fetch(targetUrl, {
      method: req.method,
      headers: hdrs,
      body: rawBody,
      signal: AbortSignal.timeout(25_000),
    });
  } catch (railErr) {
    deps.settlementHealthMonitor?.recordFailure(railErr);
    throw railErr;
  }
  const text = await r.text();
  if (r.ok && (ocPath === "/v0/quote" || ocPath === "/v0/submit-intent")) {
    deps.settlementHealthMonitor?.recordSuccess();
  } else if (!r.ok && (r.status >= 500 || isHtmlOrCloudflareBody(text))) {
    deps.settlementHealthMonitor?.recordFailure(text, r.status);
  }
  if (ocPath === "/v0/quote" && r.ok) {
    try {
      const qj = JSON.parse(text) as { quote?: { depositAddress?: string; depositMemo?: string } };
      if (qj.quote?.depositAddress) {
        ctx.registerRailDeposit(
          qj.quote.depositAddress,
          effectiveBetaFarId ? { kind: "beta", farAccountId: effectiveBetaFarId.toLowerCase() } : { kind: "solver" },
          qj.quote.depositMemo,
        );
      }
    } catch {}
  }
  res.writeHead(r.status, {
    "content-type": "application/json",
    ...corsHeaders,
  });
  res.end(text);
  return true;
}
