import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { SolverFillRequest, SolverFillResponse, TraceStep } from "@unrlzd/blindfill";
import {
  SolverClassifiedError,
  classifySolverError,
  isUpstreamSettlementUnavailable,
  redactErrorText,
} from "../errors.js";
import { BroadcastError, type PreparedBuyStorage } from "../executors/interface.js";
import { logEvent, readBody, sendJson } from "../http/json.js";
import type { FinalizedPayment } from "../settlement/interface.js";
import { verifySignedFarPaymentIntent } from "../trade/validate.js";
import type { SolverContext } from "./context.js";

export async function handleFillBuy(
  ctx: SolverContext,
  req: IncomingMessage,
  res: ServerResponse,
  cors?: string,
): Promise<void> {
  const { deps, ledger, demoGuard, settlement, executors, chainMutex, buyQuotes, fillTracker } = ctx;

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

  const body = await readBody<SolverFillRequest>(req);
  const stored = buyQuotes.get(body.quoteId);
  if (!stored) throw new Error(`Unknown or expired quoteId ${body.quoteId}`);
  if (Date.now() > stored.response.expiresAtMs + 20_000) {
    ledger.release(body.quoteId);
    buyQuotes.delete(body.quoteId);
    throw new Error("Quote expired");
  }

  // Validate session ownership, deposit binding, and Ed25519 signature BEFORE burning quoteId or pinning float.
  const callerInviteId = betaSession?.inviteId ?? (externalPass?.mode === "beta" ? externalPass.inviteId : undefined);
  if (stored.betaInviteId && callerInviteId !== stored.betaInviteId) {
    throw new Error("Quote belongs to a different beta session");
  }
  const callerFarId = betaSession?.farAccountId ?? sess?.farAccountId ?? externalPass?.farAccountId;
  if (stored.expectedUserFarId && callerFarId && callerFarId.toLowerCase() !== stored.expectedUserFarId.toLowerCase()) {
    throw new Error("Quote belongs to a different session");
  }

  if (!body.signedPaymentIntent) throw new Error("Missing signedPaymentIntent");
  const depositAddress = stored.expectedDepositAddress ?? body.depositAddress;
  if (!depositAddress) throw new Error("Missing depositAddress");
  if (stored.expectedDepositAddress && body.depositAddress && body.depositAddress !== stored.expectedDepositAddress) {
    throw new Error("Deposit address does not match quote-bound payment intent");
  }
  if (stored.expectedPayload && body.signedPaymentIntent.payload !== stored.expectedPayload) {
    throw new Error("Signed payment payload modified from solver-bound quote");
  }

  const payloadParsed = JSON.parse(body.signedPaymentIntent.payload) as { signer_id?: string };
  const verifiedSignerId = stored.expectedUserFarId ?? payloadParsed.signer_id;
  if (!verifiedSignerId || !/^[0-9a-f]{64}$/i.test(verifiedSignerId)) {
    throw new Error("Payment intent missing valid signer_id");
  }
  if (callerFarId && verifiedSignerId.toLowerCase() !== callerFarId.toLowerCase()) {
    throw new Error("Payment intent signer does not match authenticated session");
  }
  verifySignedFarPaymentIntent(
    body.signedPaymentIntent,
    verifiedSignerId,
    depositAddress,
    stored.response.payAsset,
    stored.response.payAmount,
  );

  if (betaSession) {
    deps.betaAuth!.assertSwapAllowed(betaSession, stored.buyQuote.amountInUsd);
  } else if (externalPass) {
    if (stored.buyQuote.amountInUsd > externalPass.maxSwapUsd + 0.05) {
      throw new Error(`Swap cap $${externalPass.maxSwapUsd.toFixed(2)} exceeded`);
    }
  } else if (sess) {
    demoGuard.assertSwapAllowed(sess.sessionToken, stored.buyQuote.amountInUsd);
  }

  // All ownership and signature checks passed — now atomically consume quote & pin float reservation.
  buyQuotes.delete(body.quoteId);
  ledger.pin(body.quoteId);

  try {
    ledger.claimBuyDeposit(depositAddress);

    const tStart = performance.now();
    const traceSteps: TraceStep[] = [];
    settlement.recordObligation?.({
      id: depositAddress,
      depositAddress,
      assetId: stored.response.payAsset,
      refundToFarId: verifiedSignerId,
      amount: stored.response.payAmount,
      state: "INTENT_SUBMITTED",
    });
    fillTracker.emit(body.quoteId, { state: "INTENT_SUBMITTED", at: Date.now() }, verifiedSignerId);

    let sub: { readonly intentId: string; readonly ackMs: number };
    try {
      sub = await settlement.submitUserPayment(body.signedPaymentIntent, depositAddress);
    } catch (subErr) {
      deps.settlementHealthMonitor?.recordFailure(subErr);
      const subMsg = redactErrorText(subErr);
      if (isUpstreamSettlementUnavailable(subErr) || /timed?\s*out|timeout/i.test(subMsg)) {
        fillTracker.emit(body.quoteId, { state: "UNCERTAIN", txHash: null, at: Date.now() }, verifiedSignerId);
        throw new SolverClassifiedError(
          "Settlement confirmation is delayed while NEAR Intents recovers. Your transaction is tracked for automatic recovery — do not retry.",
          "SETTLEMENT_PENDING",
          "vault",
        );
      }
      throw subErr;
    }
    traceSteps.push({
      step: "far-submit",
      label: "Private intent submitted to intents.far",
      ms: sub.ackMs,
      detail: `0 public NEAR txs · $0.000 fee · intent ${sub.intentId.slice(0, 12)}…`,
    });

    const ex = executors[stored.response.chain]!;
    // NEAR prepareBuyStorage submits an on-chain storage_deposit tx so it acquires chainMutex.
    // EVM & Solana prepareBuyStorage are 100% read-only pre-staging and run lock-free during intents.far finality!
    const storagePrepPromise: Promise<PreparedBuyStorage | undefined> = ex?.prepareBuyStorage
      ? (stored.response.chain === "near"
          ? chainMutex.runExclusive(stored.response.chain, () => ex.prepareBuyStorage!(stored.buyQuote, body.recipientW))
          : ex.prepareBuyStorage(stored.buyQuote, body.recipientW)
        ).catch((err) => {
          logEvent(40, "prepareBuyStorage skipped", {
            chain: stored.response.chain,
            err: redactErrorText(err),
          });
          return undefined;
        })
      : Promise.resolve(undefined);

    let fin: FinalizedPayment;
    try {
      fin = await settlement.waitForFinality(sub.intentId, depositAddress, {
        timeoutMs: 45_000,
        allowOptimisticDemoAck: false,
      });
    } catch (finErr) {
      deps.settlementHealthMonitor?.recordFailure(finErr);
      await storagePrepPromise;
      const finMsg = redactErrorText(finErr);
      if (isUpstreamSettlementUnavailable(finErr) || /timed?\s*out|timeout/i.test(finMsg)) {
        fillTracker.emit(body.quoteId, { state: "UNCERTAIN", txHash: null, at: Date.now() }, verifiedSignerId);
        throw new SolverClassifiedError(
          "Settlement confirmation is delayed while NEAR Intents recovers. Your transaction is tracked for automatic recovery — do not retry.",
          "SETTLEMENT_PENDING",
          "vault",
        );
      }
      throw finErr;
    }
    if (fin.status === "REFUNDED" || fin.status === "FAILED") {
      await storagePrepPromise;
      settlement.clearObligation?.(depositAddress);
      throw new Error(`intents.far settlement ended ${fin.status}`);
    }
    if (fin.status !== "SUCCESS") {
      await storagePrepPromise;
      throw new Error(`intents.far settlement ended ${fin.status}`);
    }
    deps.settlementHealthMonitor?.recordSuccess();
    if (
      fin.amountIn &&
      /^\d+$/.test(fin.amountIn) &&
      BigInt(fin.amountIn) > 0n &&
      BigInt(fin.amountIn) < BigInt(stored.response.payAmount)
    ) {
      await storagePrepPromise;
      throw new Error(`Settled payment ${fin.amountIn} < quoted ${stored.response.payAmount}`);
    }
    settlement.transitionObligation?.(depositAddress, { state: "PAID" });
    fillTracker.emit(body.quoteId, { state: "PAID", at: Date.now() }, verifiedSignerId);
    traceSteps.push({
      step: "far-finality",
      label: "intents.far Private Shard finality confirmed",
      ms: fin.settlementMs,
      detail: `Mode: ${settlement.mode} (strict finality)`,
    });

    let bought;
    try {
      const preparedStorage = await storagePrepPromise;
      settlement.transitionObligation?.(depositAddress, { state: "BUY_STARTED" });
      fillTracker.emit(body.quoteId, { state: "BUY_STARTED", at: Date.now() }, verifiedSignerId);
      bought = await chainMutex.runExclusive(stored.response.chain, () =>
        ex.executeBuy(stored.buyQuote, body.recipientW, preparedStorage, (txHash) => {
          fillTracker.emit(body.quoteId, { state: "BUY_BROADCAST", txHash, at: Date.now() }, verifiedSignerId);
        }),
      );
    } catch (err) {
      if (err instanceof BroadcastError) {
        settlement.markBroadcastUncertain?.(depositAddress, err.broadcastTxHash);
        fillTracker.emit(
          body.quoteId,
          { state: "UNCERTAIN", txHash: err.broadcastTxHash || null, at: Date.now() },
          verifiedSignerId,
        );
        throw new Error(`Buy broadcast ${err.broadcastTxHash} uncertain — queued for reconciliation before any refund`);
      }
      const classifiedBuyErr = classifySolverError(err);
      settlement.transitionObligation?.(depositAddress, { state: "PAID" });
      fillTracker.emit(
        body.quoteId,
        { state: "REFUND_SUBMITTED", code: classifiedBuyErr.code, at: Date.now() },
        verifiedSignerId,
      );
      try {
        const cred = await settlement.creditUserPrivateBalance(
          verifiedSignerId,
          stored.response.payAsset,
          BigInt(stored.response.payAmount),
          (refundDep) =>
            settlement.transitionObligation?.(depositAddress, {
              state: "REFUND_SUBMITTED",
              refundDepositAddress: refundDep,
            }),
        );
        if (cred.status === "SUCCESS") {
          deps.settlementHealthMonitor?.recordSuccess();
          settlement.clearObligation?.(depositAddress);
          fillTracker.emit(
            body.quoteId,
            { state: "REFUNDED", code: classifiedBuyErr.code, at: Date.now() },
            verifiedSignerId,
          );
        } else {
          fillTracker.emit(body.quoteId, { state: "UNCERTAIN", txHash: null, at: Date.now() }, verifiedSignerId);
        }
      } catch (credErr) {
        deps.settlementHealthMonitor?.recordFailure(credErr);
        fillTracker.emit(body.quoteId, { state: "UNCERTAIN", txHash: null, at: Date.now() }, verifiedSignerId);
        const credMsg = redactErrorText(credErr);
        if (isUpstreamSettlementUnavailable(credErr) || /timed?\s*out|timeout/i.test(credMsg)) {
          throw new SolverClassifiedError(
            "Settlement confirmation is delayed while NEAR Intents recovers. Your transaction is tracked for automatic recovery — do not retry.",
            "SETTLEMENT_PENDING",
            "vault",
          );
        }
        throw credErr;
      }
      throw err;
    }

    settlement.clearObligation?.(depositAddress);
    ledger.consume(body.quoteId, { chain: stored.response.chain, amountRaw: stored.reserveAmt });
    ledger.recordDelivery(stored.response.chain, body.recipientW, stored.response.tokenOut, BigInt(bought.deliveredAmount));
    const fillId = `fill_${randomUUID().slice(0, 12)}`;
    if (betaSession) {
      try {
        deps.betaAuth?.recordSwap(betaSession, stored.buyQuote.amountInUsd);
      } catch (e) {
        logEvent(40, "beta swap telemetry record failed", { err: redactErrorText(e) });
      }
    }
    try {
      deps.feeLedger?.recordFill({
        fillId,
        chain: stored.response.chain,
        side: "buy",
        mode: stored.feeMode,
        volumeUsd: stored.buyQuote.amountInUsd,
        fee: stored.feeBreakdown,
        kolId: stored.kolId,
        builderCode: stored.builderCode,
      });
    } catch (e) {
      logEvent(40, "fee ledger buy record failed", { err: redactErrorText(e) });
    }
    if (deps.autoRebalancer) {
      if (deps.autoRebalancer.notifyFill) {
        deps.autoRebalancer.notifyFill(stored.response.chain, "buy", stored.buyQuote.amountInUsd);
      } else {
        void deps.autoRebalancer.triggerCheck(stored.response.chain).catch(() => {});
      }
    }
    traceSteps.push({
      step: "dex-fill",
      label: `BlindFill Solver atomic DEX swap -> fresh W`,
      ms: bought.chainMs,
      txHash: bought.txHash,
      explorerUrl: bought.explorerUrl,
      detail: "Confirmed on-chain",
    });

    const totalMs = Math.round(performance.now() - tStart);
    const resp: SolverFillResponse = {
      fillId,
      status: "FILLED",
      chain: stored.response.chain,
      txHash: bought.txHash,
      additionalTxHashes: bought.additionalTxHashes,
      explorerUrl: bought.explorerUrl,
      deliveredAmount: bought.deliveredAmount,
      gasDustWei: bought.gasDustWei,
      settlementMs: totalMs,
      solverChainAddress: stored.response.solverChainAddress,
      recipientW: body.recipientW,
      traceSteps,
    };
    fillTracker.emit(body.quoteId, { state: "FILLED", fill: resp, at: Date.now() }, verifiedSignerId);
    sendJson(res, 200, resp, cors);
  } catch (err) {
    const classifiedFillErr = classifySolverError(err);
    fillTracker.emitTerminalIfMissing(
      body.quoteId,
      { state: "FAILED", code: classifiedFillErr.code, at: Date.now() },
      stored.expectedUserFarId,
    );
    ledger.release(body.quoteId);
    throw err;
  }
}
