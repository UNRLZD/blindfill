import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { SolverQuoteRequest, SolverQuoteResponse } from "@unrlzd/blindfill";
import type { BuyQuoteResult } from "../executors/interface.js";
import { readBody, sendJson } from "../http/json.js";
import { computeTradeFee, type TradeFeeBreakdown, type TradeFeeMode } from "../ledger/fee-ledger.js";
import type { PreparedPaymentIntent } from "../settlement/interface.js";
import { estimateCachedOverheadUsd, toFeeBreakdownSummary, validateChainTokenAddress } from "../trade/validate.js";
import type { SolverContext } from "./context.js";

const QUOTE_TTL_MS = 15_000;
const OVERHEAD_DRIFT_TOLERANCE_MICRO = 2_000n; // $0.002

function computePayTotalSplit(
  payTotalMicro: bigint,
  overheadMicro: bigint,
  overheadUsd: number,
  computeBuyFeeFor: (swapUsd: number) => TradeFeeBreakdown,
): { readonly swapMicro: bigint; readonly feeBreakdown: TradeFeeBreakdown; readonly payUnits: bigint } {
  if (payTotalMicro <= overheadMicro) {
    throw new Error(
      `Amount ($${(Number(payTotalMicro) / 1e6).toFixed(2)}) is too small to cover refundable gas deposit ($${overheadUsd.toFixed(2)})`,
    );
  }
  const probeRateBps = computeBuyFeeFor(100).totalFeeBps;
  let swapMicro = ((payTotalMicro - overheadMicro) * 10_000n) / BigInt(10_000 + probeRateBps);
  if (swapMicro <= 0n) {
    throw new Error("Swap amount after fee and gas deposit must be positive");
  }
  let feeBreakdown = computeBuyFeeFor(Number(swapMicro) / 1_000_000);
  for (let attempt = 0; attempt < 4; attempt++) {
    const candidatePay = swapMicro + overheadMicro + feeBreakdown.totalFeeMicroUsdc;
    if (candidatePay <= payTotalMicro) break;
    const excess = candidatePay - payTotalMicro;
    if (swapMicro <= excess) {
      throw new Error("Swap amount after fee and gas deposit must be positive");
    }
    swapMicro -= excess;
    feeBreakdown = computeBuyFeeFor(Number(swapMicro) / 1_000_000);
  }
  const rawPay = swapMicro + overheadMicro + feeBreakdown.totalFeeMicroUsdc;
  return { swapMicro, feeBreakdown, payUnits: rawPay > payTotalMicro ? payTotalMicro : rawPay };
}

export async function handleQuoteBuy(
  ctx: SolverContext,
  req: IncomingMessage,
  res: ServerResponse,
  cors?: string,
): Promise<void> {
  const { deps, config, ledger, settlement, executors, buyQuotes } = ctx;

  if (ctx.isGloballyPaused()) throw new Error("Solver paused");
  const { betaSession, demoSession: sess, externalPass, invalidBetaToken } = ctx.resolveSession(req);
  if (invalidBetaToken) {
    sendJson(res, 401, { error: "Invalid or expired beta session" }, cors);
    return;
  }
  if (deps.demoModeOnly && !sess && !betaSession && !externalPass) {
    sendJson(res, 401, { error: "Valid demo or beta session required" }, cors);
    return;
  }

  const body = await readBody<SolverQuoteRequest>(req);
  const ex = executors[body.chain];
  if (!ex) throw new Error(`Executor for ${body.chain} not configured`);

  const hasPayTotal = body.payTotal !== undefined && String(body.payTotal).trim() !== "";
  const hasAmountIn = body.amountIn !== undefined && String(body.amountIn).trim() !== "";
  if (!hasPayTotal && !hasAmountIn) {
    throw new Error("Invalid positive integer amountIn or payTotal");
  }
  if (hasPayTotal && !/^[1-9]\d*$/.test(String(body.payTotal))) {
    throw new Error("Invalid positive integer payTotal");
  }
  if (!hasPayTotal && !/^[1-9]\d*$/.test(String(body.amountIn))) {
    throw new Error("Invalid positive integer amountIn");
  }

  const isBetaLike = Boolean(betaSession || externalPass?.mode === "beta");
  const isDemoLike = Boolean(sess || externalPass?.mode === "demo");
  const feeMode: TradeFeeMode = isBetaLike ? "terminal" : isDemoLike ? "demo" : "partner_sdk";
  const isDiscounted = betaSession
    ? Boolean(betaSession.isDiscounted ?? (betaSession.isFoundingBeta || Boolean(betaSession.kolId)))
    : externalPass?.mode === "beta"
      ? Boolean(externalPass.isDiscounted || externalPass.isFoundingBeta || externalPass.kolId)
      : false;
  const kolId = betaSession?.kolId ?? externalPass?.kolId;
  const demoBuySpreadBps = config.fees.buyFeeBps;
  const computeBuyFeeFor = (swapUsd: number) =>
    computeTradeFee(
      {
        mode: feeMode,
        side: "buy",
        usdAmount: swapUsd,
        isDiscounted,
        kolId,
        builderCode: body.builderCode,
        builderFeeBps: body.builderFeeBps,
        demoSpreadBps: demoBuySpreadBps,
      },
      config.fees,
    );

  const capCheckUsd = hasPayTotal ? Number(body.payTotal) / 1_000_000 : Number(body.amountIn) / 1_000_000;
  if (!Number.isFinite(capCheckUsd) || capCheckUsd <= 0) throw new Error("Swap amount must be positive");
  if (betaSession) {
    deps.betaAuth!.assertSwapAllowed(betaSession, capCheckUsd);
  } else if (externalPass) {
    if (capCheckUsd > externalPass.maxSwapUsd + 0.05) {
      throw new Error(`Swap cap $${externalPass.maxSwapUsd.toFixed(2)} exceeded ($${capCheckUsd.toFixed(2)})`);
    }
  } else if (sess && capCheckUsd > sess.maxSwapUsd + 0.05) {
    throw new Error(`Demo swap cap $${sess.maxSwapUsd.toFixed(2)} exceeded ($${capCheckUsd.toFixed(2)})`);
  }

  const tokenOut = validateChainTokenAddress(body.chain, body.tokenOut);
  const slippageBps = body.slippageBps || 300;
  const expectedUserFarId = betaSession?.farAccountId ?? sess?.farAccountId ?? externalPass?.farAccountId ?? body.userFarId;
  if (settlement.preparePaymentForQuote && !expectedUserFarId) {
    throw new Error("userFarId is required to mint a payment-bound quote");
  }

  const cachedOverheadUsd = estimateCachedOverheadUsd(body.chain);
  const canParallelPrep =
    cachedOverheadUsd !== null && typeof settlement.preparePaymentForQuote === "function" && Boolean(expectedUserFarId);

  let bq: BuyQuoteResult;
  let feeBreakdown: TradeFeeBreakdown;
  let payUnits: bigint;
  let preparedPay: PreparedPaymentIntent | undefined;

  if (canParallelPrep) {
    const cachedOverheadMicro = BigInt(Math.max(0, Math.round(cachedOverheadUsd * 1_000_000)));
    let estSwapMicro: bigint;
    let estPayUnits: bigint;
    let estFee: TradeFeeBreakdown;

    if (hasPayTotal) {
      const split = computePayTotalSplit(BigInt(body.payTotal!), cachedOverheadMicro, cachedOverheadUsd, computeBuyFeeFor);
      estSwapMicro = split.swapMicro;
      estFee = split.feeBreakdown;
      estPayUnits = split.payUnits;
    } else {
      estSwapMicro = BigInt(body.amountIn!);
      const usdAmount = Number(estSwapMicro) / 1_000_000;
      estFee = computeBuyFeeFor(usdAmount);
      estPayUnits = BigInt(Math.round((usdAmount + cachedOverheadUsd) * 1_000_000)) + estFee.totalFeeMicroUsdc;
    }

    // Parallelize DEX routing + 1Click payment prep (cuts ~600–1,400 ms per buy quote).
    const [bqRes, prepRes] = await Promise.allSettled([
      ex.quoteBuy(tokenOut, Number(estSwapMicro) / 1_000_000, slippageBps, 0),
      settlement.preparePaymentForQuote!({
        userFarId: expectedUserFarId!,
        assetId: config.farUsdcAssetId,
        amount: estPayUnits.toString(),
      }),
    ]);

    if (prepRes.status === "rejected") {
      deps.settlementHealthMonitor?.recordFailure(prepRes.reason);
      if (bqRes.status === "rejected") throw bqRes.reason;
      throw prepRes.reason;
    }
    deps.settlementHealthMonitor?.recordSuccess();
    if (bqRes.status === "rejected") throw bqRes.reason;

    bq = bqRes.value;
    feeBreakdown = estFee;
    payUnits = estPayUnits;
    preparedPay = prepRes.value;

    const actualOverheadMicro = BigInt(Math.max(0, Math.round(bq.refundableOverhead.usdEstimate * 1_000_000)));
    const overheadDrift =
      actualOverheadMicro > cachedOverheadMicro
        ? actualOverheadMicro - cachedOverheadMicro
        : cachedOverheadMicro - actualOverheadMicro;

    if (hasPayTotal) {
      const payTotalMicro = BigInt(body.payTotal!);
      const exactPay = estSwapMicro + actualOverheadMicro + feeBreakdown.totalFeeMicroUsdc;
      if (overheadDrift > OVERHEAD_DRIFT_TOLERANCE_MICRO || exactPay > payTotalMicro) {
        // Native price shifted meaningfully (or synthetic mock overhead); re-split & re-mint cleanly.
        const resplit = computePayTotalSplit(
          payTotalMicro,
          actualOverheadMicro,
          bq.refundableOverhead.usdEstimate,
          computeBuyFeeFor,
        );
        feeBreakdown = resplit.feeBreakdown;
        if (resplit.swapMicro !== estSwapMicro) {
          bq = await ex.quoteBuy(tokenOut, Number(resplit.swapMicro) / 1_000_000, slippageBps, 0);
        }
        const reOverheadMicro = BigInt(Math.max(0, Math.round(bq.refundableOverhead.usdEstimate * 1_000_000)));
        const nextPay = resplit.swapMicro + reOverheadMicro + feeBreakdown.totalFeeMicroUsdc;
        payUnits = nextPay > payTotalMicro ? payTotalMicro : nextPay;
        if (payUnits !== estPayUnits) {
          try {
            preparedPay = await settlement.preparePaymentForQuote!({
              userFarId: expectedUserFarId!,
              assetId: config.farUsdcAssetId,
              amount: payUnits.toString(),
            });
            deps.settlementHealthMonitor?.recordSuccess();
          } catch (e) {
            deps.settlementHealthMonitor?.recordFailure(e);
            throw e;
          }
        }
      }
    } else if (overheadDrift > OVERHEAD_DRIFT_TOLERANCE_MICRO) {
      const usdAmount = Number(body.amountIn) / 1_000_000;
      payUnits = BigInt(Math.round((usdAmount + bq.refundableOverhead.usdEstimate) * 1_000_000)) + feeBreakdown.totalFeeMicroUsdc;
      if (payUnits !== estPayUnits) {
        try {
          preparedPay = await settlement.preparePaymentForQuote!({
            userFarId: expectedUserFarId!,
            assetId: config.farUsdcAssetId,
            amount: payUnits.toString(),
          });
          deps.settlementHealthMonitor?.recordSuccess();
        } catch (e) {
          deps.settlementHealthMonitor?.recordFailure(e);
          throw e;
        }
      }
    }
  } else if (hasPayTotal) {
    const payTotalMicro = BigInt(body.payTotal!);
    const probeRateBps = computeBuyFeeFor(100).totalFeeBps;
    const probeSwapUsd = Math.max(0.05, Number(payTotalMicro) / 1_000_000 / (1 + probeRateBps / 10_000));
    const probeQuote = await ex.quoteBuy(tokenOut, probeSwapUsd, slippageBps, 0);
    const overheadMicro = BigInt(Math.max(0, Math.round(probeQuote.refundableOverhead.usdEstimate * 1_000_000)));
    const split = computePayTotalSplit(
      payTotalMicro,
      overheadMicro,
      probeQuote.refundableOverhead.usdEstimate,
      computeBuyFeeFor,
    );
    let swapMicro = split.swapMicro;
    feeBreakdown = split.feeBreakdown;
    const netSwapUsd = Number(swapMicro) / 1_000_000;
    bq =
      Math.abs(netSwapUsd - probeSwapUsd) < 0.000001
        ? probeQuote
        : await ex.quoteBuy(tokenOut, netSwapUsd, slippageBps, 0);
    const finalOverheadMicro = BigInt(Math.max(0, Math.round(bq.refundableOverhead.usdEstimate * 1_000_000)));
    payUnits = swapMicro + finalOverheadMicro + feeBreakdown.totalFeeMicroUsdc;
    if (payUnits > payTotalMicro) {
      const overflow = payUnits - payTotalMicro;
      if (swapMicro <= overflow) {
        throw new Error("Swap amount after fee and gas deposit must be positive");
      }
      swapMicro -= overflow;
      feeBreakdown = computeBuyFeeFor(Number(swapMicro) / 1_000_000);
      bq = await ex.quoteBuy(tokenOut, Number(swapMicro) / 1_000_000, slippageBps, 0);
      const clampedOverheadMicro = BigInt(Math.max(0, Math.round(bq.refundableOverhead.usdEstimate * 1_000_000)));
      payUnits = swapMicro + clampedOverheadMicro + feeBreakdown.totalFeeMicroUsdc;
      if (payUnits > payTotalMicro) payUnits = payTotalMicro;
    }
  } else {
    const usdAmount = Number(body.amountIn) / 1_000_000;
    bq = await ex.quoteBuy(tokenOut, usdAmount, slippageBps, 0);
    feeBreakdown = computeBuyFeeFor(usdAmount);
    const basePayUnits = BigInt(Math.round((usdAmount + bq.refundableOverhead.usdEstimate) * 1_000_000));
    payUnits = basePayUnits + feeBreakdown.totalFeeMicroUsdc;
  }

  const quoteId = `q_${randomUUID()}`;
  const reserveAmt = BigInt(bq.amountInNative) + BigInt(bq.refundableOverhead.nativeAmount);
  ledger.reserve(quoteId, body.chain, reserveAmt, QUOTE_TTL_MS);

  let expectedDepositAddress = preparedPay?.depositAddress;
  let expectedPayload = preparedPay?.unsignedPayload;
  if (settlement.preparePaymentForQuote && !preparedPay) {
    try {
      const prepPay = await settlement.preparePaymentForQuote({
        userFarId: expectedUserFarId!,
        assetId: config.farUsdcAssetId,
        amount: payUnits.toString(),
      });
      deps.settlementHealthMonitor?.recordSuccess();
      expectedDepositAddress = prepPay.depositAddress;
      expectedPayload = prepPay.unsignedPayload;
    } catch (e) {
      deps.settlementHealthMonitor?.recordFailure(e);
      ledger.release(quoteId);
      throw e;
    }
  }
  if (expectedDepositAddress) {
    ctx.registerRailDeposit(expectedDepositAddress, { kind: "solver" });
  }

  const nowMs = Date.now();
  if (buyQuotes.size > 200) {
    for (const [k, v] of buyQuotes.entries()) {
      if (nowMs > v.response.expiresAtMs + 25_000) buyQuotes.delete(k);
    }
  }

  const payUsd = Number(payUnits) / 1_000_000;
  const response: SolverQuoteResponse = {
    quoteId,
    chain: body.chain,
    side: "buy",
    tokenIn: body.tokenIn,
    tokenOut,
    solverFarId: settlement.getSolverFarId(),
    solverChainAddress: bq.solverChainAddress,
    payAsset: config.farUsdcAssetId,
    payAmount: payUnits.toString(),
    payAmountUsd: Number(payUsd.toFixed(4)),
    depositAddress: expectedDepositAddress,
    unsignedPaymentPayload: expectedPayload,
    expectedOut: bq.expectedOut,
    minAmountOut: bq.minAmountOut,
    expectedOutUsd: bq.expectedOutUsd,
    solverSpreadBps: feeMode === "terminal" ? feeBreakdown.totalFeeBps : feeBreakdown.protocolFeeBps,
    builderFeeBps: feeBreakdown.builderFeeBps,
    refundableOverhead: bq.refundableOverhead,
    gasIncluded: true,
    expiresAtMs: nowMs + QUOTE_TTL_MS,
    demoCapped: Boolean(sess || externalPass?.mode === "demo"),
    feeBreakdown: toFeeBreakdownSummary(feeBreakdown),
  };

  buyQuotes.set(quoteId, {
    response,
    buyQuote: bq,
    reserveAmt,
    expectedDepositAddress,
    expectedPayload,
    expectedUserFarId,
    feeMode,
    feeBreakdown,
    ...(betaSession ? { betaInviteId: betaSession.inviteId } : externalPass?.mode === "beta" ? { betaInviteId: externalPass.inviteId } : {}),
    ...(kolId ? { kolId } : {}),
    ...(body.builderCode?.trim() ? { builderCode: body.builderCode.trim() } : {}),
    createdAtMs: nowMs,
  });
  ctx.fillTracker.register(quoteId, expectedUserFarId);
  sendJson(res, 200, response, cors);
}
