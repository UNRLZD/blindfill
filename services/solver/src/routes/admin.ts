import type { IncomingMessage, ServerResponse } from "node:http";
import {
  b58Decode,
  ConfidentialIntentsRail,
  deriveFarAccount,
  verifyTransferIntentPayload,
  type ChainId,
} from "@unrlzd/blindfill";
import { redactErrorText } from "../errors.js";
import { atomicWriteJson } from "../fs-atomic.js";
import { isValidAdminToken, logEvent, readBody, sendJson } from "../http/json.js";
import type { SolverContext } from "./context.js";

const TOPUP_ASSETS: Readonly<
  Record<
    string,
    {
      readonly chain: string;
      readonly label: string;
      readonly symbol: string;
      readonly decimals: number;
      readonly assetId: string;
      readonly refundChain?: ChainId;
      readonly addrKind: "near" | "evm" | "solana";
    }
  >
> = {
  "near-usdc": {
    chain: "near",
    label: "NEAR (USDC)",
    symbol: "USDC",
    decimals: 6,
    assetId: "nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1",
    refundChain: "near",
    addrKind: "near",
  },
  "near-usdt": {
    chain: "near",
    label: "NEAR (USDT)",
    symbol: "USDT",
    decimals: 6,
    assetId: "nep141:usdt.tether-token.near",
    refundChain: "near",
    addrKind: "near",
  },
  "base-usdc": {
    chain: "base",
    label: "Base (USDC)",
    symbol: "USDC",
    decimals: 6,
    assetId: "nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near",
    refundChain: "base",
    addrKind: "evm",
  },
  "bsc-usdc": {
    chain: "bsc",
    label: "BNB Chain (USDC)",
    symbol: "USDC",
    decimals: 18,
    assetId: "nep141:bnb-0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d.omdep.near",
    refundChain: "bnb",
    addrKind: "evm",
  },
  "bsc-usdt": {
    chain: "bsc",
    label: "BNB Chain (USDT)",
    symbol: "USDT",
    decimals: 18,
    assetId: "nep141:bnb-0x55d398326f99059ff775485246999027b3197955.omdep.near",
    refundChain: "bnb",
    addrKind: "evm",
  },
  "sol-usdc": {
    chain: "solana",
    label: "Solana (USDC)",
    symbol: "USDC",
    decimals: 6,
    assetId: "nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near",
    refundChain: "solana",
    addrKind: "solana",
  },
  "arb-usdc": {
    chain: "arbitrum",
    label: "Arbitrum (USDC)",
    symbol: "USDC",
    decimals: 6,
    assetId: "nep141:arb-0xaf88d065e77c8cc2239327c5edb3a432268e5831.omft.near",
    addrKind: "evm",
  },
  "eth-usdc": {
    chain: "ethereum",
    label: "Ethereum (USDC)",
    symbol: "USDC",
    decimals: 6,
    assetId: "nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near",
    addrKind: "evm",
  },
};

export async function handleAdminRoutes(
  ctx: SolverContext,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  url: URL,
  cors?: string,
): Promise<boolean> {
  const { deps, config, demoGuard, ledger, executors, inviteTags, inviteTagsPath } = ctx;

  if (req.method === "POST" && path === "/v1/demo/pause") {
    if (!isValidAdminToken(req, deps.founderAdminToken)) {
      sendJson(res, 403, { error: "Forbidden" }, cors);
      return true;
    }
    const body = await readBody<{ paused: boolean }>(req);
    const nextPaused = Boolean(body.paused);
    demoGuard.setPaused(nextPaused);
    deps.betaAuth?.setPaused(nextPaused);
    logEvent(30, "founder pause toggled", { paused: ctx.isGloballyPaused() });
    sendJson(res, 200, { paused: ctx.isGloballyPaused() }, cors);
    return true;
  }

  if (req.method === "POST" && path === "/v1/admin/demo-invites") {
    if (!isValidAdminToken(req, deps.founderAdminToken)) {
      sendJson(res, 403, { error: "Forbidden" }, cors);
      return true;
    }
    const body = await readBody<{ code?: string; codes?: readonly string[] }>(req);
    const rawCodes = Array.isArray(body.codes) ? body.codes : typeof body.code === "string" ? [body.code] : [];
    if (rawCodes.length === 0 || rawCodes.length > 50) {
      sendJson(res, 400, { error: "Provide between 1 and 50 demo invite codes" }, cors);
      return true;
    }
    const trimmedCodes = rawCodes.map((c) => (typeof c === "string" ? c.trim() : ""));
    if (trimmedCodes.some((c) => !/^[A-Za-z0-9._-]{6,64}$/.test(c))) {
      sendJson(res, 400, { error: "Each demo code must be 6-64 characters using A-Z, a-z, 0-9, '.', '_', or '-'" }, cors);
      return true;
    }
    const minted = trimmedCodes.map((c) => demoGuard.addInvite(c));
    logEvent(30, "founder demo invites minted", { count: minted.length });
    sendJson(res, 200, { minted }, cors);
    return true;
  }

  if (req.method === "POST" && path === "/v1/admin/demo-invites/reclaim") {
    if (!isValidAdminToken(req, deps.founderAdminToken)) {
      sendJson(res, 403, { error: "Forbidden" }, cors);
      return true;
    }
    const body = await readBody<{
      code?: string;
      codes?: readonly string[];
      inviteId?: string;
      inviteIds?: readonly string[];
      reset?: boolean;
      expectedResetEpoch?: number;
      epoch?: number;
    }>(req);
    const targetsRaw = [
      ...(Array.isArray(body.codes) ? body.codes : typeof body.code === "string" ? [body.code] : []),
      ...(Array.isArray(body.inviteIds) ? body.inviteIds : typeof body.inviteId === "string" ? [body.inviteId] : []),
    ]
      .map((s) => (typeof s === "string" ? s.trim() : ""))
      .filter(Boolean);
    const targets = [...new Set(targetsRaw)];
    if (targets.length === 0 || targets.length > 50) {
      sendJson(res, 400, { error: "Provide between 1 and 50 demo invite codes or inviteIds" }, cors);
      return true;
    }
    const epochOverride =
      typeof body.epoch === "number" && Number.isInteger(body.epoch) && body.epoch >= 0 ? body.epoch : undefined;
    const expectedResetEpoch =
      typeof body.expectedResetEpoch === "number" &&
      Number.isInteger(body.expectedResetEpoch) &&
      body.expectedResetEpoch >= 0
        ? body.expectedResetEpoch
        : undefined;
    const shouldReset = epochOverride !== undefined ? false : body.reset !== false;
    const faucetFarId = deps.demoFaucetTransport?.getSolverFarId() ?? deps.settlement.getSolverFarId();
    const rail = new ConfidentialIntentsRail({
      apiKey: deps.oneClickApiKey || undefined,
      nearRpcUrl: config.nearRpcs[0],
    });

    const results: Array<{
      readonly target: string;
      readonly inviteId: string | null;
      readonly code: string | null;
      readonly reclaimedUsd: number;
      readonly reclaimStatus: "reclaimed" | "empty" | "browser_bound" | "failed" | "not_found";
      readonly reset: boolean;
      readonly resetEpoch?: number;
      readonly note: string;
    }> = [];

    for (const target of targets) {
      let lockedInvite: { readonly inviteId: string; readonly code: string } | null = null;
      try {
        lockedInvite = demoGuard.tryBeginReclaim(target);
      } catch (err) {
        results.push({
          target,
          inviteId: null,
          code: null,
          reclaimedUsd: 0,
          reclaimStatus: "failed",
          reset: false,
          note: redactErrorText(err).slice(0, 120),
        });
        continue;
      }

      if (!lockedInvite) {
        results.push({
          target,
          inviteId: null,
          code: null,
          reclaimedUsd: 0,
          reclaimStatus: "not_found",
          reset: false,
          note: `Unknown demo invite: ${target}`,
        });
        continue;
      }

      try {
        const curEpoch = demoGuard.getResetEpoch(lockedInvite.inviteId);
        if (expectedResetEpoch !== undefined && curEpoch !== expectedResetEpoch) {
          results.push({
            target,
            inviteId: lockedInvite.inviteId,
            code: lockedInvite.code,
            reclaimedUsd: 0,
            reclaimStatus: "failed",
            reset: false,
            resetEpoch: curEpoch,
            note: `Invite epoch already changed (expected ${expectedResetEpoch}, current ${curEpoch}) — refresh before retrying`,
          });
          continue;
        }

        const reclaimable = demoGuard.getReclaimableDemoRoot(lockedInvite.inviteId, epochOverride);
        const isBound = demoGuard.isBrowserBound(lockedInvite.inviteId);
        let reclaimedUsd = 0;
        let reclaimStatus: "reclaimed" | "empty" | "browser_bound" | "failed" | "not_found" = isBound
          ? "browser_bound"
          : "empty";
        let note = "";

        if (reclaimable && ctx.fillTracker.hasActiveFillForAccount(reclaimable.farAccountId)) {
          reclaimable.rootBytes.fill(0);
          results.push({
            target,
            inviteId: lockedInvite.inviteId,
            code: lockedInvite.code,
            reclaimedUsd: 0,
            reclaimStatus: "failed",
            reset: false,
            resetEpoch: curEpoch,
            note: "Invite has an active in-flight trade or settling credit — retry in a few seconds",
          });
          continue;
        }

        if (reclaimable) {
          try {
            const far = deriveFarAccount(reclaimable.rootBytes);
            await rail.authenticate(far.account, (p) => far.signRawPayload(p));
            const bals = await rail.getPrivateBalance(far.account);
            const hit = bals.find(
              (b) => b.tokenId === config.farUsdcAssetId || b.tokenId.endsWith(`:${config.farUsdcAssetId}`),
            );
            const availUnits = BigInt(hit?.available ?? 0);
            if (availUnits >= 10_000n) {
              const unsigned = await rail.createPaymentIntent({
                from: far.account,
                toFarAccountId: faucetFarId,
                assetId: config.farUsdcAssetId,
                amount: availUnits.toString(),
              });
              verifyTransferIntentPayload(
                unsigned.payload,
                far.account.accountId,
                unsigned.depositAddress,
                config.farUsdcAssetId,
                availUnits.toString(),
              );
              const signed = far.signRawPayload(unsigned.payload);
              await rail.submitPaymentIntent(signed);
              const receipt = await rail.waitForStatus(unsigned.depositAddress, 25_000);
              if (receipt.status !== "SUCCESS") {
                reclaimStatus = "failed";
                note = `Reclaim transfer ended ${receipt.status} — invite NOT reset so funds remain recoverable`;
              } else {
                reclaimedUsd = Number((Number(availUnits) / 1e6).toFixed(4));
                reclaimStatus = "reclaimed";
                note = `Swept $${reclaimedUsd.toFixed(2)} back to demo faucet`;
              }
            } else {
              reclaimStatus = "empty";
              note = "No remaining private USDC to reclaim";
            }
          } catch (err) {
            reclaimStatus = "failed";
            note = `Reclaim failed (${redactErrorText(err).slice(0, 120)}) — invite NOT reset`;
          } finally {
            reclaimable.rootBytes.fill(0);
          }
        } else {
          note = isBound
            ? "Browser-bound key (no server key held)"
            : "Unfunded or already reset (no server balance to reclaim)";
        }

        if (shouldReset && reclaimStatus !== "failed") {
          try {
            const resetRes = demoGuard.resetInvite(lockedInvite.inviteId);
            results.push({
              target,
              inviteId: resetRes.inviteId,
              code: resetRes.code,
              reclaimedUsd,
              reclaimStatus,
              reset: true,
              resetEpoch: resetRes.resetEpoch,
              note: note ? `${note}; invite reset` : "Invite reset",
            });
          } catch (err) {
            results.push({
              target,
              inviteId: lockedInvite.inviteId,
              code: lockedInvite.code,
              reclaimedUsd,
              reclaimStatus,
              reset: false,
              note: redactErrorText(err).slice(0, 120),
            });
          }
        } else {
          results.push({
            target,
            inviteId: lockedInvite.inviteId,
            code: lockedInvite.code,
            reclaimedUsd,
            reclaimStatus,
            reset: false,
            note,
          });
        }
      } finally {
        demoGuard.endReclaim(lockedInvite.inviteId);
      }
    }

    const totalReclaimedUsd = Number(results.reduce((sum, r) => sum + r.reclaimedUsd, 0).toFixed(4));
    logEvent(30, "founder demo invites reclaim/reset", {
      count: results.length,
      totalReclaimedUsd,
      resetCount: results.filter((r) => r.reset).length,
    });
    sendJson(res, 200, { totalReclaimedUsd, results }, cors);
    return true;
  }

  if (req.method === "POST" && path === "/v1/admin/beta-invites") {
    if (!isValidAdminToken(req, deps.founderAdminToken)) {
      sendJson(res, 403, { error: "Forbidden" }, cors);
      return true;
    }
    if (!deps.betaAuth) {
      sendJson(res, 503, { error: "Private beta auth is not configured on this solver" }, cors);
      return true;
    }
    const body = await readBody<{ inviteSpec?: string; inviteSpecs?: readonly string[] }>(req);
    const specs = Array.isArray(body.inviteSpecs)
      ? body.inviteSpecs
      : typeof body.inviteSpec === "string"
        ? [body.inviteSpec]
        : [];
    if (specs.length === 0 || specs.length > 50) {
      sendJson(res, 400, { error: "Provide between 1 and 50 invite specs" }, cors);
      return true;
    }
    const minted = specs.map((s) => deps.betaAuth!.addInvite(s));
    logEvent(30, "founder beta invites minted", { count: minted.length });
    sendJson(res, 200, { minted }, cors);
    return true;
  }

  if (req.method === "POST" && path === "/v1/admin/beta-invites/revoke") {
    if (!isValidAdminToken(req, deps.founderAdminToken)) {
      sendJson(res, 403, { error: "Forbidden" }, cors);
      return true;
    }
    if (!deps.betaAuth) {
      sendJson(res, 503, { error: "Private beta auth is not configured on this solver" }, cors);
      return true;
    }
    const body = await readBody<{ inviteId?: string }>(req);
    const result = deps.betaAuth.revokeInvite(body.inviteId ?? "");
    logEvent(30, "founder beta invite revoked", { inviteId: result.inviteId, revoked: result.revoked });
    sendJson(res, 200, result, cors);
    return true;
  }

  if (req.method === "POST" && path === "/v1/admin/invite-tag") {
    if (!isValidAdminToken(req, deps.founderAdminToken)) {
      sendJson(res, 403, { error: "Forbidden" }, cors);
      return true;
    }
    const body = await readBody<{ inviteId?: string; tag?: string | null }>(req);
    if (!body || typeof body !== "object") {
      sendJson(res, 400, { error: "Valid JSON object is required" }, cors);
      return true;
    }
    const inviteId = typeof body.inviteId === "string" ? body.inviteId.trim() : "";
    if (!inviteId || inviteId.length > 80) {
      sendJson(res, 400, { error: "Valid inviteId is required" }, cors);
      return true;
    }
    const rawTag = typeof body.tag === "string" ? body.tag.trim().slice(0, 60) : "";
    const nextTags = new Map(inviteTags);
    if (!rawTag) {
      nextTags.delete(inviteId);
    } else {
      if (!nextTags.has(inviteId) && nextTags.size >= 500) {
        sendJson(res, 400, { error: "Invite tag limit reached" }, cors);
        return true;
      }
      nextTags.set(inviteId, rawTag);
    }
    if (inviteTagsPath) {
      atomicWriteJson(inviteTagsPath, Object.fromEntries(nextTags.entries()));
    }
    inviteTags.clear();
    for (const [k, v] of nextTags) inviteTags.set(k, v);
    sendJson(res, 200, { inviteId, tag: rawTag || null }, cors);
    return true;
  }

  if (req.method === "GET" && path === "/v1/admin/telemetry") {
    if (!isValidAdminToken(req, deps.founderAdminToken)) {
      sendJson(res, 403, { error: "Forbidden" }, cors);
      return true;
    }
    const demoInvites = demoGuard.getInviteTelemetry();
    const demoOpened = demoInvites.filter((row) => row.status !== "NOT_OPENED").length;
    const demoTraded = demoInvites.filter((row) => row.status === "TRADED").length;
    const [limits, solverUsdcRaw, faucetUsdcRaw] = await Promise.all([
      deps.autoRebalancer?.computeInstantLimits
        ? deps.autoRebalancer.computeInstantLimits(config.betaMaxSwapUsd).catch(() => null)
        : Promise.resolve(null),
      deps.settlement.getSolverPrivateUsdcBalance
        ? deps.settlement.getSolverPrivateUsdcBalance(config.farUsdcAssetId).catch(() => null)
        : Promise.resolve(null),
      deps.demoFaucetTransport
        ? deps.demoFaucetTransport.getSolverPrivateUsdcBalance(config.farUsdcAssetId).catch(() => null)
        : Promise.resolve(null),
    ]);
    const solverFarId = deps.settlement.getSolverFarId();
    const demoFaucetFarId = deps.demoFaucetTransport?.getSolverFarId() ?? null;
    const rawBeta = deps.betaAuth?.getFunnelTelemetry() ?? null;
    const beta = rawBeta
      ? {
          ...rawBeta,
          invites: rawBeta.invites.map((row) => ({
            ...row,
            tag: inviteTags.get(row.inviteId) ?? null,
          })),
        }
      : null;
    sendJson(
      res,
      200,
      {
        asOf: new Date().toISOString(),
        paused: ctx.isGloballyPaused(),
        feeConfig: config.fees,
        fees: deps.feeLedger?.getTelemetrySnapshot() ?? null,
        beta,
        demo: {
          totalInvites: demoInvites.length,
          openedCount: demoOpened,
          tradedCount: demoTraded,
        },
        accounts: {
          solverFarId,
          solverUsdcUsd: solverUsdcRaw !== null ? Number(solverUsdcRaw) / 1e6 : null,
          demoFaucetFarId,
          demoFaucetUsdcUsd: faucetUsdcRaw !== null ? Number(faucetUsdcRaw) / 1e6 : null,
          faucetSameAsSolver: Boolean(demoFaucetFarId && demoFaucetFarId === solverFarId),
        },
        floats: ledger.snapshot(),
        limits,
        rebalancer: deps.autoRebalancer?.getStatus() ?? null,
      },
      cors,
    );
    return true;
  }

  if (req.method === "POST" && path === "/v1/admin/topup-quote") {
    if (!isValidAdminToken(req, deps.founderAdminToken)) {
      sendJson(res, 403, { error: "Forbidden" }, cors);
      return true;
    }
    const rawBody = await readBody<unknown>(req);
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      sendJson(res, 400, { error: "Invalid JSON body" }, cors);
      return true;
    }
    const body = rawBody as {
      target?: unknown;
      assetKey?: unknown;
      amountUsd?: unknown;
      refundTo?: unknown;
    };
    const target =
      body.target === "solver" ? "solver" : body.target === "faucet" || body.target === undefined ? "faucet" : null;
    if (!target) {
      sendJson(res, 400, { error: "target must be 'faucet' or 'solver'" }, cors);
      return true;
    }
    const assetKey = typeof body.assetKey === "string" ? body.assetKey.trim().toLowerCase() : "";
    if (!Object.hasOwn(TOPUP_ASSETS, assetKey)) {
      sendJson(res, 400, { error: "Unsupported top-up asset" }, cors);
      return true;
    }
    const asset = TOPUP_ASSETS[assetKey]!;
    if (
      typeof body.amountUsd !== "number" ||
      !Number.isFinite(body.amountUsd) ||
      body.amountUsd < 5 ||
      body.amountUsd > 10_000
    ) {
      sendJson(res, 400, { error: "amountUsd must be a number between $5 and $10,000" }, cors);
      return true;
    }
    const amountUsd = body.amountUsd;
    const transport = target === "faucet" ? deps.demoFaucetTransport : deps.settlement;
    if (!transport?.createAdminDepositQuote) {
      sendJson(
        res,
        400,
        { error: target === "faucet" ? "Demo faucet is not configured" : "Deposit quote is unavailable on this transport" },
        cors,
      );
      return true;
    }
    const customRefund = typeof body.refundTo === "string" ? body.refundTo.trim() : "";
    const defaultRefund = asset.refundChain ? executors[asset.refundChain]?.getSolverAddress() ?? "" : "";
    const refundTo = customRefund || defaultRefund;
    if (!refundTo) {
      sendJson(res, 400, { error: `Enter your own refund address on ${asset.chain}` }, cors);
      return true;
    }
    let validRefund = false;
    if (asset.addrKind === "evm") {
      validRefund = /^0x[0-9a-fA-F]{40}$/.test(refundTo) && !/^0x0{40}$/.test(refundTo);
    } else if (asset.addrKind === "solana") {
      try {
        validRefund = b58Decode(refundTo).length === 32;
      } catch {
        validRefund = false;
      }
    } else {
      validRefund =
        /^[0-9a-f]{64}$/.test(refundTo) ||
        /^(?=.{2,64}$)(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/.test(refundTo);
    }
    if (!validRefund) {
      sendJson(res, 400, { error: `Invalid ${asset.chain} refund address format` }, cors);
      return true;
    }
    const cents = BigInt(Math.round(amountUsd * 100));
    const normalizedUsd = Number(cents) / 100;
    const amountRaw = (cents * 10n ** BigInt(asset.decimals - 2)).toString();
    const quote = await transport.createAdminDepositQuote({
      originAsset: asset.assetId,
      destinationAsset: config.farUsdcAssetId,
      amountRaw,
      amountUsd: normalizedUsd,
      refundTo,
      originAddrKind: asset.addrKind,
      slippageBps: 100,
    });
    logEvent(30, "founder topup quote created", { target, assetKey, amountUsd: normalizedUsd });
    sendJson(
      res,
      200,
      {
        target,
        assetKey,
        originChain: asset.chain,
        originLabel: asset.label,
        originSymbol: asset.symbol,
        amountUsd: normalizedUsd,
        ...quote,
      },
      cors,
    );
    return true;
  }

  if (req.method === "GET" && path === "/v1/admin/topup-status") {
    if (!isValidAdminToken(req, deps.founderAdminToken)) {
      sendJson(res, 403, { error: "Forbidden" }, cors);
      return true;
    }
    const depositAddress = (url.searchParams.get("depositAddress") ?? "").trim();
    if (!depositAddress || depositAddress.length < 8 || depositAddress.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(depositAddress)) {
      sendJson(res, 400, { error: "Valid depositAddress is required" }, cors);
      return true;
    }
    const faucetGetStatus = deps.demoFaucetTransport?.getDepositStatus;
    const getStatus = deps.settlement.getDepositStatus
      ? (addr: string) => deps.settlement.getDepositStatus!(addr)
      : faucetGetStatus
        ? (addr: string) => faucetGetStatus.call(deps.demoFaucetTransport, addr)
        : null;
    if (!getStatus) {
      sendJson(res, 400, { error: "Deposit status is unavailable on this transport" }, cors);
      return true;
    }
    const status = await getStatus(depositAddress);
    sendJson(res, 200, status, cors);
    return true;
  }

  if (req.method === "GET" && path === "/v1/admin/invites") {
    if (!isValidAdminToken(req, deps.founderAdminToken)) {
      sendJson(res, 403, { error: "Forbidden" }, cors);
      return true;
    }
    const invites = demoGuard.getInviteTelemetry().map((row) => ({
      ...row,
      tag: inviteTags.get(row.inviteId) ?? null,
    }));
    const openedCount = invites.filter((row) => row.status !== "NOT_OPENED").length;
    const tradedCount = invites.filter((row) => row.status === "TRADED").length;
    sendJson(
      res,
      200,
      {
        paused: demoGuard.isPaused(),
        maxBudgetUsd: demoGuard.maxBudgetUsd,
        maxSwapUsd: demoGuard.maxSwapUsd,
        totalInvites: invites.length,
        openedCount,
        tradedCount,
        invites,
      },
      cors,
    );
    return true;
  }

  return false;
}
