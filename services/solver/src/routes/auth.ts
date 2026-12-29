import type { IncomingMessage, ServerResponse } from "node:http";
import { logEvent, readBody, sendJson } from "../http/json.js";
import type { SolverContext } from "./context.js";

export async function handleAuthRoutes(
  ctx: SolverContext,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  cors?: string,
): Promise<boolean> {
  const { deps, config, demoGuard, rateLimiters } = ctx;

  if (req.method === "POST" && path === "/v1/demo/login") {
    const body = await readBody<{ inviteCode: string; clientFarAccountId?: string }>(req);
    const session = demoGuard.authenticateInvite(body.inviteCode ?? "", body.clientFarAccountId);
    let fundedMsg =
      session.boundFarAccountId && session.farAccountId.toLowerCase() !== session.boundFarAccountId.toLowerCase()
        ? "invite-already-bound"
        : "existing-session";
    if (deps.demoFaucetTransport && demoGuard.tryBeginFunding(session.inviteId, session.farAccountId)) {
      let ok = false;
      const targetUsd = Math.min(session.budgetCapUsd, deps.demoInitialFundUsd ?? 5);
      const units = BigInt(Math.round(targetUsd * 1_000_000));
      try {
        const avail = await deps.demoFaucetTransport.getSolverPrivateUsdcBalance(config.farUsdcAssetId);
        if (avail >= units) {
          await deps.demoFaucetTransport.creditUserPrivateBalance(session.farAccountId, config.farUsdcAssetId, units);
          ok = true;
          fundedMsg = `funded-$${targetUsd.toFixed(2)}`;
        }
      } catch (e) {
        logEvent(40, "demo faucet topup skipped", { err: (e as Error).message });
      } finally {
        demoGuard.finishFunding(session.inviteId, targetUsd, ok);
      }
    }
    const cur = demoGuard.getSession(session.sessionToken) ?? session;
    sendJson(
      res,
      200,
      {
        sessionToken: cur.sessionToken,
        inviteId: cur.inviteId,
        disposableRootHex: cur.disposableRootHex,
        farAccountId: cur.farAccountId,
        ...(cur.boundFarAccountId ? { boundFarAccountId: cur.boundFarAccountId } : {}),
        budgetCapUsd: cur.budgetCapUsd,
        maxSwapUsd: cur.maxSwapUsd,
        remainingUsd: cur.remainingUsd,
        fundedInitialUsd: cur.fundedInitialUsd,
        fundedNote: fundedMsg,
      },
      cors,
    );
    return true;
  }

  if (req.method === "POST" && path === "/v1/beta/challenge") {
    if (!deps.betaAuth) {
      sendJson(res, 503, { error: "Private beta auth is not configured on this solver" }, cors);
      return true;
    }
    if (!rateLimiters.checkBetaChallenge(req)) {
      sendJson(res, 429, { error: "Too many beta auth attempts — try again in a few minutes" }, cors);
      return true;
    }
    const body = await readBody<{ inviteCode?: string; farAccountId?: string; publicKey?: string }>(req);
    const challenge = deps.betaAuth.issueChallenge(
      body.inviteCode ?? "",
      body.farAccountId ?? "",
      body.publicKey ?? "",
    );
    sendJson(res, 200, challenge, cors);
    return true;
  }

  if (req.method === "POST" && path === "/v1/beta/verify") {
    if (!deps.betaAuth) {
      sendJson(res, 503, { error: "Private beta auth is not configured on this solver" }, cors);
      return true;
    }
    if (!rateLimiters.checkBetaVerify(req)) {
      sendJson(res, 429, { error: "Too many beta verify attempts — try again shortly" }, cors);
      return true;
    }
    const body = await readBody<{ challengeId?: string; signature?: string }>(req);
    const session = deps.betaAuth.verifyChallenge(body.challengeId ?? "", body.signature ?? "");
    sendJson(res, 200, session, cors);
    return true;
  }

  if (req.method === "POST" && path === "/v1/beta/check-code") {
    if (!deps.betaAuth) {
      sendJson(res, 503, { error: "Private beta auth is not configured on this solver" }, cors);
      return true;
    }
    const retryAfterSec = rateLimiters.getCheckCodeRetrySec(req);
    if (retryAfterSec > 0) {
      sendJson(res, 429, { error: "Too many invalid invite attempts", retryAfterSec }, cors);
      return true;
    }
    const body = await readBody<{ code?: string }>(req);
    const status = deps.betaAuth.checkInviteCodeStatus(body.code ?? "");
    if (status === "wrong") {
      rateLimiters.recordCheckCodeMiss(req);
    }
    sendJson(res, 200, { status }, cors);
    return true;
  }

  if (req.method === "GET" && path === "/v1/beta/me/invites") {
    if (!deps.betaAuth) {
      sendJson(res, 503, { error: "Private beta auth is not configured on this solver" }, cors);
      return true;
    }
    const { betaSession, invalidBetaToken } = ctx.resolveSession(req);
    if (invalidBetaToken || !betaSession) {
      sendJson(res, 401, { error: "Invalid or expired beta session" }, cors);
      return true;
    }
    const profile = deps.betaAuth.getUserInviteProfile(betaSession.farAccountId);
    const earnings = deps.feeLedger?.getKolInviteEarnings(betaSession.farAccountId) ?? {
      weeks: [],
      paidCents: 0,
      nextPayoutCents: 0,
    };
    sendJson(
      res,
      200,
      {
        autoCode: profile.autoCode,
        link: profile.link,
        linkAtMs: profile.linkAtMs,
        oldLinks: profile.oldLinks,
        friendsCount: profile.friendsCount,
        canRenameAtMs: profile.canRenameAtMs,
        weeks: earnings.weeks,
        paidCents: earnings.paidCents,
        nextPayoutCents: earnings.nextPayoutCents,
      },
      cors,
    );
    return true;
  }

  if (req.method === "POST" && path === "/v1/beta/me/invite-code") {
    if (!deps.betaAuth) {
      sendJson(res, 503, { error: "Private beta auth is not configured on this solver" }, cors);
      return true;
    }
    const { betaSession, invalidBetaToken } = ctx.resolveSession(req);
    if (invalidBetaToken || !betaSession) {
      sendJson(res, 401, { error: "Invalid or expired beta session" }, cors);
      return true;
    }
    const body = await readBody<{ code?: string }>(req);
    const updated = deps.betaAuth.setUserCustomInviteCode(betaSession.farAccountId, body.code ?? "");
    sendJson(res, 200, updated, cors);
    return true;
  }

  return false;
}
