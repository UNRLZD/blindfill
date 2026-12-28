import { describe, expect, it } from "vitest";
import { SolverApiError } from "@unrlzd/blindfill";
import { formatUserError } from "./formatError.js";

describe("formatUserError — post-send uncertainty & explicit refunds", () => {
  it("keeps 'No funds were moved' for guaranteed pre-send network failures", () => {
    const res = formatUserError(new TypeError("Failed to fetch"));
    expect(res.stage).toBe("solver");
    expect(res.message).toMatch(/No funds were moved/i);
  });

  it("NEVER claims 'No funds were moved' after a dropped connection post-send", () => {
    const err = Object.assign(new TypeError("Failed to fetch"), { postSend: true });
    const res = formatUserError(err);
    expect(res.message).not.toMatch(/No funds were moved/i);
    expect(res.message).toMatch(/balance/i);
    expect(res.message).toMatch(/positions/i);
    expect(res.message).toMatch(/wallet scan/i);
  });

  it("NEVER claims 'No funds were moved' on post-send unknown errors, timeouts, or 502 HTML", () => {
    const unknownPost = Object.assign(new Error("Unexpected token < in JSON"), { postSend: true });
    const resUnknown = formatUserError(unknownPost);
    expect(resUnknown.message).not.toMatch(/No funds were moved/i);
    expect(resUnknown.message).toMatch(/balance/i);
    expect(resUnknown.message).toMatch(/positions/i);
    expect(resUnknown.message).toMatch(/wallet scan/i);

    const timeoutPost = Object.assign(new Error("Request timed out"), { postSend: true });
    const resTimeout = formatUserError(timeoutPost);
    expect(resTimeout.message).not.toMatch(/No funds were moved/i);
    expect(resTimeout.message).toMatch(/wallet scan/i);

    const gateway502 = Object.assign(
      new SolverApiError("<html>502 Bad Gateway</html> 1click deposit", {
        status: 502,
        code: "SETTLEMENT_UNAVAILABLE",
        stage: "vault",
      }),
      { postSend: true },
    );
    const res502 = formatUserError(gateway502);
    expect(res502.message).not.toMatch(/No funds were moved/i);
    expect(res502.message).toMatch(/wallet scan/i);
  });

  it("preserves explicit solver-confirmed 'refunded' even when paired with reverted/1click/missing code", () => {
    const revertedRefund = new Error("DEX swap reverted; your USDC payment was refunded to intents.far.");
    const res1 = formatUserError(revertedRefund);
    expect(res1.message.toLowerCase()).toContain("refunded");

    const postSendRefund = Object.assign(
      new Error("1Click settlement failed after send; payment refunded automatically."),
      { postSend: true },
    );
    const res2 = formatUserError(postSendRefund);
    expect(res2.message.toLowerCase()).toContain("refunded");
  });

  it("does NOT misclassify 'not refunded' or 'non-refundable' as a confirmed refund", () => {
    const notRefunded = Object.assign(
      new Error("Swap reverted and payment was not refunded yet."),
      { postSend: true },
    );
    const res = formatUserError(notRefunded);
    expect(res.code).not.toBe("REFUNDED");
    expect(res.message).not.toMatch(/No funds were moved/i);

    const fakeJson = Object.assign(
      new Error('HTTP 500: {"error":"fill failed","refunded":false}'),
      { postSend: true, status: 500 },
    );
    expect(formatUserError(fakeJson).code).not.toBe("REFUNDED");

    const status500NoFunds = Object.assign(
      new SolverApiError("Trade request could not be completed. No funds were moved. Please try again.", {
        code: "SOLVER_ERROR",
        stage: "solver",
        status: 500,
      }),
      { postSend: true },
    );
    expect(formatUserError(status500NoFunds).message).not.toMatch(/No funds were moved/i);
  });
});
