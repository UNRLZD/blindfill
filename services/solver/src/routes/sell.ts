import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  SellPrepareRequest,
  SellPrepareResponse,
  SellSubmitRequest,
  SolverFillResponse,
  TraceStep,
} from "@unrlzd/blindfill";
import { SolverClassifiedError, classifySolverError, redactErrorText } from "../errors.js";
import { BroadcastError } from "../executors/interface.js";
import { logEvent, readBody, sendJson } from "../http/json.js";
import { computeTradeFee, type TradeFeeMode } from "../ledger/fee-ledger.js";
import type { FinalizedPayment } from "../settlement/interface.js";
import {
  MIN_SELL_USD,
  computeTaxableSellUsd,
  toFeeBreakdownSummary,
  validateChainTokenAddress,
} from "../trade/validate.js";
import type { SolverContext } from "./context.js";

export async function handleSellPrepare(
  ctx: SolverContext,
  req: IncomingMessage,
  res: ServerResponse,
  cors?: string,
): Promise<void> {
  const { deps, config, ledger, executors, sellQuotes, fillTracker } = ctx;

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

  const body = await readBody<SellPrepareRequest>(req);
  const ex = executors[body.chain];
  if (!ex) throw new Error(`Executor for ${body.chain} not configured`);
  if (!/^[1-9]\d*$/.test(String(body.amountIn ?? ""))) {
    throw new Error("Invalid positive integer amountIn");
  }

  const sellOwnerFarId = (
    betaSession?.farAccountId ??
    sess?.farAccountId ??
    externalPass?.farAccountId ??
    body.userFarId ??
    ""
  )
    .trim()
    .toLowerCase();
  if (!/^[0-9a-f]{64}$/i.test(sellOwnerFarId)) {
    throw new Error("Sell prepare missing valid userFarId");
  }

  const tokenAddress = validateChainTokenAddress(body.chain, body.tokenAddress);
  if (!ledger.verifyClosedLoopSell(body.chain, body.walletAddressW, tokenAddress, BigInt(body.amountIn))) {
    throw new Error("Closed-loop compliance guard: W position was not delivered by a BlindFill Solver fill");
  }

  if (betaSession) {
    deps.betaAuth!.assertRateLimitAllowed(betaSession);
  }
  const sellQuoteId = `sq_${randomUUID()}`;
  const prep = await ex.prepareSell({ ...body, tokenAddress, quoteId: sellQuoteId });
  if (prep.expectedOutUsd < MIN_SELL_USD) {
    throw new Error(
      `Sell value ($${prep.expectedOutUsd.toFixed(4)}) is below minimum sell size ($${MIN_SELL_USD.toFixed(2)}). Choose a larger sell percentage.`,
    );
  }
  const cachedLimits = deps.autoRebalancer?.getCachedInstantLimits?.(config.betaMaxSwapUsd) ?? null;
  if (cachedLimits && prep.expectedOutUsd > cachedLimits.maxInstantSellUsd) {
    throw new Error(
      `Sell size ($${prep.expectedOutUsd.toFixed(2)}) exceeds current instant USDC liquidity ($${cachedLimits.maxInstantSellUsd.toFixed(0)}). Sell in smaller tranches (25%/50%) while liquidity refills.`,
    );
  }

  const isBetaLike = Boolean(betaSession || externalPass?.mode === "beta");
  const isDemoLike = Boolean(sess || externalPass?.mode === "demo");
  const sellFeeMode: TradeFeeMode = isBetaLike ? "terminal" : isDemoLike ? "demo" : "partner_sdk";
  const sellIsDiscounted = betaSession
    ? Boolean(betaSession.isDiscounted ?? (betaSession.isFoundingBeta || Boolean(betaSession.kolId)))
    : externalPass?.mode === "beta"
      ? Boolean(externalPass.isDiscounted || externalPass.isFoundingBeta || externalPass.kolId)
      : false;
  const kolId = betaSession?.kolId ?? externalPass?.kolId;
  const estSellFee =
    sellFeeMode === "terminal"
      ? computeTradeFee(
          {
            mode: "terminal",
            side: "sell",
            usdAmount: prep.expectedOutUsd,
            isDiscounted: sellIsDiscounted,
            kolId,
          },
          config.fees,
        )
      : sellFeeMode === "partner_sdk"
        ? computeTradeFee(
            {
              mode: "partner_sdk",
              side: "sell",
              usdAmount: prep.expectedOutUsd,
            },
            config.fees,
          )
        : computeTradeFee(
            {
              mode: "demo",
              side: "sell",
              usdAmount: prep.expectedOutUsd,
              demoSpreadBps: config.fees.sellFeeBps,
            },
            config.fees,
          );

  const nowMs = Date.now();
  if (sellQuotes.size > 200) {
    for (const [k, v] of sellQuotes.entries()) {
      if (nowMs > v.expiresAtMs + 5_000) sellQuotes.delete(k);
    }
  }
  sellQuotes.set(sellQuoteId, {
    chain: body.chain,
    tokenAddress,
    amountIn: body.amountIn,
    walletAddressW: body.walletAddressW,
    userFarId: sellOwnerFarId,
    feeMode: sellFeeMode,
    isDiscounted: sellIsDiscounted,
    ...(kolId ? { kolId } : {}),
    expiresAtMs: prep.expiresAtMs,
  });
  fillTracker.register(sellQuoteId, sellOwnerFarId);

  const prepResp: SellPrepareResponse = {
    ...prep,
    expectedOutUsd: Number(Math.max(0, prep.expectedOutUsd - estSellFee.totalFeeUsd).toFixed(4)),
    feeBreakdown: toFeeBreakdownSummary(estSellFee),
  };
  sendJson(res, 200, prepResp, cors);
}

export async function handleSellSubmit(
  ctx: SolverContext,
  req: IncomingMessage,
  res: ServerResponse,
  cors?: string,
): Promise<void> {
  const { deps, config, ledger, settlement, executors, chainMutex, sellQuotes, fillTracker } = ctx;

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

  const body = await readBody<SellSubmitRequest>(req);
  const sq = sellQuotes.get(body.quoteId);
  if (!sq) throw new Error(`Unknown or expired sell quoteId ${body.quoteId}`);
  if (Date.now() > sq.expiresAtMs) {
    sellQuotes.delete(body.quoteId);
    throw new Error(`Sell quote ${body.quoteId} expired`);
  }
  const expectedSessionFarId = betaSession?.farAccountId ?? sess?.farAccountId ?? externalPass?.farAccountId;
  if (
    body.chain !== sq.chain ||
    body.walletAddressW.toLowerCase() !== sq.walletAddressW.toLowerCase() ||
    (expectedSessionFarId
      ? sq.userFarId.toLowerCase() !== expectedSessionFarId.toLowerCase()
      : body.userFarId !== sq.userFarId)
  ) {
    throw new Error("Sell submit parameters do not match prepared sell quote");
  }
  if (betaSession) {
    deps.betaAuth!.assertRateLimitAllowed(betaSession);
  }
  sellQuotes.delete(body.quoteId);

  const ex = executors[sq.chain];
  if (!ex) {
    fillTracker.emitTerminalIfMissing(body.quoteId, { state: "FAILED", code: "UNKNOWN_CHAIN", at: Date.now() }, sq.userFarId);
    throw new Error(`Executor for ${sq.chain} not configured`);
  }

  const obId = `sell_${body.quoteId}`;
  const tStart = performance.now();
  const traceSteps: TraceStep[] = [];
  let soldTxHash: string | null = null;
  try {
    fillTracker.emit(body.quoteId, { state: "BUY_STARTED", at: Date.now() }, sq.userFarId);
    let broadcastNotified = false;
    const { sold, remainingPos, taxableProceedsUsd, sellFee, creditUnits } = await chainMutex.runExclusive(
      sq.chain,
      async () => {
        if (!ledger.verifyClosedLoopSell(sq.chain, sq.walletAddressW, sq.tokenAddress, BigInt(sq.amountIn))) {
          throw new Error("Closed-loop compliance guard: W position no longer held");
        }
        const soldRes = await ex.submitSell(body, (txHash) => {
          broadcastNotified = true;
          settlement.recordObligation?.({
            id: obId,
            depositAddress: txHash,
            assetId: config.farUsdcAssetId,
            refundToFarId: sq.userFarId,
            amount: "0",
            state: "SELL_BROADCAST",
            broadcastTxHash: txHash,
          });
          fillTracker.emit(body.quoteId, { state: "BUY_BROADCAST", txHash, at: Date.now() }, sq.userFarId);
        });
        soldTxHash = soldRes.txHash;
        if (!broadcastNotified) {
          fillTracker.emit(body.quoteId, { state: "BUY_BROADCAST", txHash: soldRes.txHash, at: Date.now() }, sq.userFarId);
        }
        const hashes = [soldRes.txHash, ...(soldRes.additionalTxHashes ?? [])];
        ledger.claimSellReceipt(sq.chain, body.quoteId, hashes);

        // Compute & durably journal SELL_CREDIT_PENDING immediately after receipt claim (before consumeSellPosition).
        const taxableUsd = computeTaxableSellUsd(soldRes.proceedsUsd, soldRes.proceedsNative, soldRes.rentReclaimedNative);
        const fee =
          sq.feeMode === "terminal"
            ? computeTradeFee(
                {
                  mode: "terminal",
                  side: "sell",
                  usdAmount: taxableUsd,
                  isDiscounted: sq.isDiscounted,
                  kolId: sq.kolId,
                },
                config.fees,
              )
            : sq.feeMode === "partner_sdk"
              ? computeTradeFee(
                  {
                    mode: "partner_sdk",
                    side: "sell",
                    usdAmount: taxableUsd,
                  },
                  config.fees,
                )
              : computeTradeFee(
                  {
                    mode: "demo",
                    side: "sell",
                    usdAmount: taxableUsd,
                    demoSpreadBps: config.fees.sellFeeBps,
                  },
                  config.fees,
                );
        const grossUnits = BigInt(Math.max(1, Math.round(soldRes.proceedsUsd * 1_000_000)));
        const netCreditUnits = grossUnits > fee.totalFeeMicroUsdc ? grossUnits - fee.totalFeeMicroUsdc : grossUnits;
        settlement.recordObligation?.({
          id: obId,
          depositAddress: soldRes.txHash,
          assetId: config.farUsdcAssetId,
          refundToFarId: sq.userFarId,
          amount: netCreditUnits.toString(),
          state: "SELL_CREDIT_PENDING",
        });

        const rem = ledger.consumeSellPosition(sq.chain, soldRes.walletAddressW, soldRes.tokenAddress, BigInt(soldRes.soldAmount));
        return {
          sold: soldRes,
          remainingPos: rem,
          taxableProceedsUsd: taxableUsd,
          sellFee: fee,
          creditUnits: netCreditUnits,
        };
      },
    );

    const isFullClose = remainingPos === 0n;
    const hasRentReclaimed = Boolean(sold.rentReclaimedNative && BigInt(sold.rentReclaimedNative) > 0n);
    traceSteps.push({
      step: "dex-sell",
      label: isFullClose
        ? `Sold 100% from W -> Solver float${hasRentReclaimed ? (sq.chain === "solana" ? " + ATA rent closed" : " + gas dust refunded") : ""}`
        : "Sold partial position from W -> Solver float",
      ms: sold.chainMs,
      txHash: sold.txHash,
      explorerUrl: sold.explorerUrl,
      detail: `Proceeds $${sold.proceedsUsd.toFixed(3)} · Confirmed on-chain`,
    });

    const creditedUsd = Number((Number(creditUnits) / 1e6).toFixed(4));

    const sellFillId = `sell_${randomUUID().slice(0, 12)}`;
    const recordPostSellTelemetry = () => {
      if (betaSession && taxableProceedsUsd > 0) {
        try {
          deps.betaAuth?.recordSwap(betaSession, taxableProceedsUsd);
        } catch (e) {
          logEvent(40, "beta sell telemetry record failed", { err: redactErrorText(e) });
        }
      }
      try {
        deps.feeLedger?.recordFill({
          fillId: sellFillId,
          chain: sq.chain,
          side: "sell",
          mode: sq.feeMode,
          volumeUsd: taxableProceedsUsd,
          fee: sellFee,
          kolId: sq.kolId,
        });
      } catch (e) {
        logEvent(40, "fee ledger sell record failed", { err: redactErrorText(e) });
      }
      if (deps.autoRebalancer) {
        if (deps.autoRebalancer.notifyFill) {
          deps.autoRebalancer.notifyFill(sq.chain, "sell", sold.proceedsUsd);
        } else {
          void deps.autoRebalancer.triggerCheck(sq.chain).catch(() => {});
        }
      }
    };

    // Fast Sell Settlement ACK: on-chain sell is already finalized + credit is durably journaled + submitted to intents.far.
    if (typeof settlement.submitUserPrivateCredit === "function") {
      let creditSub;
      try {
        creditSub = await settlement.submitUserPrivateCredit(
          sq.userFarId,
          config.farUsdcAssetId,
          creditUnits,
          (refundDep) =>
            settlement.transitionObligation?.(obId, { state: "REFUND_SUBMITTED", refundDepositAddress: refundDep }),
        );
      } catch (credErr) {
        deps.settlementHealthMonitor?.recordFailure(credErr);
        fillTracker.emit(body.quoteId, { state: "UNCERTAIN", txHash: sold.txHash, at: Date.now() }, sq.userFarId);
        throw new SolverClassifiedError(
          "On-chain sell succeeded, but private USDC credit is delayed while NEAR Intents recovers. Your credit is journaled for automatic recovery — do not retry.",
          "CREDIT_PENDING",
          "vault",
        );
      }
      deps.settlementHealthMonitor?.recordSuccess();
      recordPostSellTelemetry();

      traceSteps.push({
        step: "far-credit",
        label: "Private intents.far credit submitted (settling ~1–2 s)",
        ms: creditSub.ackMs,
        detail: `+$${(Number(creditUnits) / 1e6).toFixed(3)} USDC · 0 public NEAR txs`,
      });

      const resp: SolverFillResponse = {
        fillId: sellFillId,
        status: "FILLED",
        creditStatus: "settling",
        chain: sq.chain,
        txHash: sold.txHash,
        additionalTxHashes: sold.additionalTxHashes,
        explorerUrl: sold.explorerUrl,
        deliveredAmount: sold.proceedsNative,
        settlementMs: Math.round(performance.now() - tStart),
        solverChainAddress: ex.getSolverAddress(),
        recipientW: sold.walletAddressW,
        creditedIntentHash: creditSub.intentId,
        creditedUsd,
        traceSteps,
      };
      fillTracker.emit(body.quoteId, { state: "FILLED", fill: resp, at: Date.now() }, sq.userFarId);
      sendJson(res, 200, resp, cors);

      // Finalize in background: clear journal obligation + push CREDIT_SETTLED event over SSE.
      void creditSub
        .waitForFinality()
        .then((fin) => {
          if (fin.status === "SUCCESS") {
            deps.settlementHealthMonitor?.recordSuccess();
            settlement.clearObligation?.(obId);
            fillTracker.emit(
              body.quoteId,
              {
                state: "CREDIT_SETTLED",
                creditedIntentHash: creditSub.intentId,
                creditedUsd,
                at: Date.now(),
              },
              sq.userFarId,
            );
          } else {
            logEvent(40, "sell credit background finality non-success (kept in journal)", {
              obId,
              status: fin.status,
            });
          }
        })
        .catch((bgErr) => {
          deps.settlementHealthMonitor?.recordFailure(bgErr);
          logEvent(40, "sell credit background finality error (kept in journal for reconciliation)", {
            obId,
            err: redactErrorText(bgErr),
          });
        });
      return;
    }

    // Synchronous fallback path (for mock transports without submitUserPrivateCredit).
    let cred: FinalizedPayment;
    try {
      cred = await settlement.creditUserPrivateBalance(
        sq.userFarId,
        config.farUsdcAssetId,
        creditUnits,
        (refundDep) =>
          settlement.transitionObligation?.(obId, { state: "REFUND_SUBMITTED", refundDepositAddress: refundDep }),
      );
    } catch (credErr) {
      deps.settlementHealthMonitor?.recordFailure(credErr);
      fillTracker.emit(body.quoteId, { state: "UNCERTAIN", txHash: sold.txHash, at: Date.now() }, sq.userFarId);
      throw new SolverClassifiedError(
        "On-chain sell succeeded, but private USDC credit is delayed while NEAR Intents recovers. Your credit is journaled for automatic recovery — do not retry.",
        "CREDIT_PENDING",
        "vault",
      );
    }
    if (cred.status !== "SUCCESS") {
      fillTracker.emit(body.quoteId, { state: "UNCERTAIN", txHash: sold.txHash, at: Date.now() }, sq.userFarId);
      throw new Error(`Private credit ended ${cred.status}`);
    }
    deps.settlementHealthMonitor?.recordSuccess();
    settlement.clearObligation?.(obId);
    recordPostSellTelemetry();

    traceSteps.push({
      step: "far-credit",
      label: "Private intents.far balance credited",
      ms: cred.settlementMs,
      detail: `+$${(Number(creditUnits) / 1e6).toFixed(3)} USDC · 0 public NEAR txs`,
    });

    const resp: SolverFillResponse = {
      fillId: sellFillId,
      status: "FILLED",
      creditStatus: "settled",
      chain: sq.chain,
      txHash: sold.txHash,
      additionalTxHashes: sold.additionalTxHashes,
      explorerUrl: sold.explorerUrl,
      deliveredAmount: sold.proceedsNative,
      settlementMs: Math.round(performance.now() - tStart),
      solverChainAddress: ex.getSolverAddress(),
      recipientW: sold.walletAddressW,
      creditedIntentHash: cred.intentId,
      creditedUsd,
      traceSteps,
    };
    fillTracker.emit(body.quoteId, { state: "FILLED", fill: resp, at: Date.now() }, sq.userFarId);
    sendJson(res, 200, resp, cors);
  } catch (sellErr) {
    if (sellErr instanceof BroadcastError) {
      settlement.markBroadcastUncertain?.(obId, sellErr.broadcastTxHash);
      fillTracker.emit(
        body.quoteId,
        { state: "UNCERTAIN", txHash: sellErr.broadcastTxHash || null, at: Date.now() },
        sq.userFarId,
      );
    } else if (soldTxHash) {
      // On-chain sell ALREADY succeeded — NEVER emit FAILED (always UNCERTAIN so user never retries).
      fillTracker.emitTerminalIfMissing(
        body.quoteId,
        { state: "UNCERTAIN", txHash: soldTxHash, at: Date.now() },
        sq.userFarId,
      );
    } else {
      const classifiedSellErr = classifySolverError(sellErr);
      fillTracker.emitTerminalIfMissing(
        body.quoteId,
        { state: "FAILED", code: classifiedSellErr.code, at: Date.now() },
        sq.userFarId,
      );
    }
    throw sellErr;
  }
}
