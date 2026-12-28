import type { IncomingMessage, ServerResponse } from "node:http";
import type { FillEvent } from "@unrlzd/blindfill";
import { sendJson } from "../http/json.js";
import { isFillEventTerminal } from "../trade/fill-tracker.js";
import type { SolverContext } from "./context.js";

export async function handleFillStatusRoutes(
  ctx: SolverContext,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  cors?: string,
): Promise<boolean> {
  if (req.method !== "GET" || !path.startsWith("/v1/fills/")) return false;

  const { betaSession, demoSession, externalPass, invalidBetaToken } = ctx.resolveSession(req);
  const callerFarIdRaw = betaSession?.farAccountId ?? demoSession?.farAccountId ?? externalPass?.farAccountId;
  if (invalidBetaToken || !callerFarIdRaw) {
    sendJson(res, 401, { error: "Valid demo or beta session required" }, cors);
    return true;
  }
  const callerFarId = callerFarIdRaw.trim().toLowerCase();
  const rest = path.slice("/v1/fills/".length);
  const isEventsStream = rest.endsWith("/events");
  const quoteId = decodeURIComponent(isEventsStream ? rest.slice(0, -"/events".length) : rest).trim();
  if (!quoteId || quoteId.includes("/")) {
    sendJson(res, 404, { error: "Fill not found" }, cors);
    return true;
  }
  const record = ctx.fillTracker.get(quoteId);
  if (!record) {
    sendJson(res, 404, { error: "Unknown or expired fill" }, cors);
    return true;
  }
  if (record.farAccountId !== callerFarId) {
    sendJson(res, 403, { error: "Forbidden: fill belongs to another account" }, cors);
    return true;
  }

  if (!isEventsStream) {
    sendJson(res, 200, ctx.fillTracker.toSnapshot(record), cors);
    return true;
  }

  const sseHeaders: Record<string, string> = {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    ...(cors ? { "access-control-allow-origin": cors, ...(cors !== "*" ? { vary: "Origin" } : {}) } : {}),
  };

  if (ctx.fillTracker.isTerminal(record)) {
    res.writeHead(200, sseHeaders);
    for (const ev of record.events) {
      res.write(`data: ${JSON.stringify(ev)}\n\n`);
    }
    res.end();
    return true;
  }

  const acctStreams = ctx.activeFillStreamsByAccount.get(callerFarId) ?? 0;
  if (acctStreams >= ctx.maxFillStreamsPerAccount || ctx.activeFillStreamsGlobal >= ctx.maxFillStreamsGlobal) {
    sendJson(res, 429, { error: "Too many concurrent fill event streams" }, cors);
    return true;
  }
  ctx.activeFillStreamsGlobal += 1;
  ctx.activeFillStreamsByAccount.set(callerFarId, acctStreams + 1);

  res.writeHead(200, sseHeaders);
  res.write(": connected\n\n");
  let closed = false;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let lifetimeTimer: ReturnType<typeof setTimeout> | null = null;
  let listener: ((ev: FillEvent) => void) | null = null;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (pingTimer) clearInterval(pingTimer);
    if (lifetimeTimer) clearTimeout(lifetimeTimer);
    if (listener) record.subscribers.delete(listener);
    ctx.activeStreams.delete(cleanup);
    ctx.activeFillStreamsGlobal = Math.max(0, ctx.activeFillStreamsGlobal - 1);
    const nextAcct = (ctx.activeFillStreamsByAccount.get(callerFarId) ?? 1) - 1;
    if (nextAcct <= 0) ctx.activeFillStreamsByAccount.delete(callerFarId);
    else ctx.activeFillStreamsByAccount.set(callerFarId, nextAcct);
    try {
      res.end();
    } catch {}
  };
  ctx.activeStreams.add(cleanup);
  req.on("close", cleanup);
  res.on("close", cleanup);

  let sawTerminal = false;
  for (const ev of record.events) {
    res.write(`data: ${JSON.stringify(ev)}\n\n`);
    if (isFillEventTerminal(ev)) sawTerminal = true;
  }
  if (sawTerminal) {
    cleanup();
    return true;
  }

  listener = (ev: FillEvent) => {
    if (closed) return;
    res.write(`data: ${JSON.stringify(ev)}\n\n`);
    if (isFillEventTerminal(ev)) {
      cleanup();
    }
  };
  record.subscribers.add(listener);
  pingTimer = setInterval(() => {
    if (!closed) res.write(": ping\n\n");
  }, 20_000);
  pingTimer.unref();
  lifetimeTimer = setTimeout(cleanup, ctx.maxFillStreamLifetimeMs);
  lifetimeTimer.unref();
  return true;
}
