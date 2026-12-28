import { createServer, type Server } from "node:http";
import { classifySolverError, redactErrorText } from "./errors.js";
import { createCorsResolver, logEvent, sendJson } from "./http/json.js";
import { handleAdminRoutes } from "./routes/admin.js";
import { handleAuthRoutes } from "./routes/auth.js";
import { createSolverContext, type SolverDependencies } from "./routes/context.js";
import { handleFillBuy } from "./routes/fill-buy.js";
import { handleFillStatusRoutes } from "./routes/fills.js";
import { handleHealthAndAttestation } from "./routes/health-attestation.js";
import { handleQuoteBuy } from "./routes/quote-buy.js";
import { handleRailProxy } from "./routes/rail-proxy.js";
import { handleRpcProxy } from "./routes/rpc-proxy.js";
import { handleSellPrepare, handleSellSubmit } from "./routes/sell.js";
export { isPlausibleSpotPrice, validateChainTokenAddress } from "./trade/validate.js";
export type { SolverDependencies } from "./routes/context.js";

export function createSolverServer(deps: SolverDependencies): { server: Server; refreshFloats: () => Promise<void> } {
  const ctx = createSolverContext(deps);
  const isProduction = process.env.NODE_ENV === "production";
  const resolveCors = createCorsResolver(deps.config.allowOrigins, isProduction);

  const server = createServer(async (req, res) => {
    const cors = resolveCors(req);
    if (req.method === "OPTIONS") {
      sendJson(res, 204, {}, cors ?? deps.config.allowOrigins[0]);
      return;
    }

    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;

    try {
      if (await handleHealthAndAttestation(ctx, req, res, path, cors)) return;
      if (await handleAuthRoutes(ctx, req, res, path, cors)) return;
      if (await handleFillStatusRoutes(ctx, req, res, path, cors)) return;
      if (await handleAdminRoutes(ctx, req, res, path, url, cors)) return;
      if (await handleRailProxy(ctx, req, res, path, url, cors)) return;
      if (await handleRpcProxy(ctx, req, res, path, cors)) return;

      if (req.method === "POST" && path === "/v1/quote") {
        await handleQuoteBuy(ctx, req, res, cors);
        return;
      }
      if (req.method === "POST" && path === "/v1/fill") {
        await handleFillBuy(ctx, req, res, cors);
        return;
      }
      if (req.method === "POST" && path === "/v1/sell-prepare") {
        await handleSellPrepare(ctx, req, res, cors);
        return;
      }
      if (req.method === "POST" && path === "/v1/sell-submit") {
        await handleSellSubmit(ctx, req, res, cors);
        return;
      }

      sendJson(res, 404, { error: "Not found" }, cors);
    } catch (err) {
      const rawMsg = redactErrorText(err);
      const classified = classifySolverError(err);
      logEvent(40, "request error", { path, code: classified.code, stage: classified.stage, err: rawMsg });
      sendJson(res, 400, { error: classified.message, code: classified.code, stage: classified.stage }, cors);
    }
  });

  // Keep persistent HTTP/1.1 connections warm across enclave proxy hops (avoid 5s Node default TLS churn).
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  server.on("close", () => {
    deps.settlementHealthMonitor?.stop();
    for (const cleanup of [...ctx.activeStreams]) cleanup();
  });

  return { server, refreshFloats: ctx.refreshFloats };
}
