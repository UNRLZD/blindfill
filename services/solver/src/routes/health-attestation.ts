import type { IncomingMessage, ServerResponse } from "node:http";
import { logEvent, sendJson } from "../http/json.js";
import type { SolverContext } from "./context.js";

export async function handleHealthAndAttestation(
  ctx: SolverContext,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  cors?: string,
): Promise<boolean> {
  if (req.method === "GET" && path === "/healthz") {
    const chainAddrs = ctx.buildChainAddresses();
    // Strictly synchronous cache read — NEVER await 1Click or price oracles inside /healthz.
    const limits = ctx.deps.autoRebalancer?.getCachedInstantLimits?.(ctx.config.betaMaxSwapUsd) ?? undefined;
    sendJson(
      res,
      200,
      {
        ok: !ctx.isGloballyPaused(),
        paused: ctx.isGloballyPaused(),
        mode: ctx.settlement.mode,
        solverFarId: ctx.settlement.getSolverFarId(),
        chainAddresses: chainAddrs,
        floats: ctx.ledger.snapshot(),
        settlementHealth: ctx.getSanitizedSettlementHealth(),
        ...(limits ? { limits } : {}),
        ...(ctx.deps.autoRebalancer ? { rebalancer: ctx.deps.autoRebalancer.getStatus() } : {}),
      },
      cors,
    );
    return true;
  }

  if (req.method === "GET" && path === "/v1/attestation") {
    const chainAddrs = ctx.buildChainAddresses();
    try {
      const report = await ctx.attestationProvider.getAttestation({
        solverFarId: ctx.settlement.getSolverFarId(),
        chainAddresses: chainAddrs,
      });
      sendJson(res, 200, report, cors);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code ?? "ATTESTATION_ERROR";
      logEvent(50, "attestation failed", { code });
      sendJson(res, 503, { error: "Attestation temporarily unavailable" }, cors);
    }
    return true;
  }

  return false;
}
