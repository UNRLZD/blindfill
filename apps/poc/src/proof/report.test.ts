import { createHash } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AttestationReport } from "@unrlzd/blindfill";
import {
  PINNED_TDX_COMPOSE_HASH,
  PINNED_TDX_MRTD,
  PINNED_TDX_RTMR3,
} from "../api.js";
import { SdkPreviewTab } from "../components/SdkPreviewTab.js";
import { ZeroCustodyInspector } from "../components/ZeroCustodyInspector.js";
import { inspect } from "./report.js";

function makeFakeQuoteAttestation(overrides: Partial<AttestationReport> = {}): AttestationReport {
  const tlsPubkeySha256 = "5461109b95796cd9f15adb2963a0e0bcdc424f128da9d50120b36336054f424c";
  const solverFarId = "2d39fe24bd5939b81ca7d4e290bc5ec842f175698c5aa1be965180e884281a70";
  const chainAddresses = {
    near: "87ea8fb0343f98d7ef9bd08bcd4e241c8b15821b46a91788b24c5f3ea12a6b6c",
    solana: "GLWAiWU726MQPCFGwZjFFGT2qADL39Wj2LJh6sSyBt6u",
    base: "0x02151d84EF543e4EcEF117a1a17A7Eaa9b424f52",
    robinhood: "0x9D5c87e2Ea18F5F2C7Cf509FDced53DE5536AD77",
    bnb: "0x02151d84EF543e4EcEF117a1a17A7Eaa9b424f52",
  } as const;
  const canonical = `near:${chainAddresses.near}|solana:${chainAddresses.solana}|base:${chainAddresses.base}|robinhood:${chainAddresses.robinhood}|bnb:${chainAddresses.bnb}`;
  const digest = createHash("sha256")
    .update(tlsPubkeySha256, "utf8")
    .update(solverFarId, "utf8")
    .update(canonical, "utf8")
    .digest("hex");
  return {
    mode: "phase2-intel-tdx",
    teeVerified: true,
    measurementSha384: PINNED_TDX_MRTD,
    reportDataHex: `${digest}${"00".repeat(32)}`,
    tlsPubkeySha256,
    rawQuoteHex: "ab".repeat(5010),
    appId: "61efc8efa1af05aded750b9ad0f7ca27e4601a3d",
    composeHash: PINNED_TDX_COMPOSE_HASH,
    rtmrs: { rtmr3: PINNED_TDX_RTMR3 },
    verificationUrl: "https://trust.phala.com/app/61efc8efa1af05aded750b9ad0f7ca27e4601a3d",
    solverFarId,
    chainAddresses,
    disclosure: "Test report",
    ...overrides,
  };
}

describe("attestation fail-closed enforcement across all POC badge surfaces", () => {
  const session = {
    sessionToken: "tok",
    inviteId: "inv1",
    disposableRootHex: "11".repeat(32),
    farAccountId: "a".repeat(64),
    budgetCapUsd: 10,
    maxSwapUsd: 2,
    remainingUsd: 10,
  };

  it("rejects fake/garbage rawQuoteHex in inspect() and fails closed on composeHash/reportDataHex mismatch", async () => {
    const forged = makeFakeQuoteAttestation();
    const res = await inspect(forged);
    expect(res.ok.chip).toBe(false);
    expect(res.ok.closed).toBe(false);
    expect(res.ok.code).toBe(false);
    expect(res.ok.keys).toBe(false);

    // Malformed non-hex quote must also fail closed cleanly
    const badHex = await inspect(makeFakeQuoteAttestation({ rawQuoteHex: "zzzz" }));
    expect(badHex.bytes.length).toBe(0);
    expect(Object.values(badHex.ok)).toEqual([false, false, false, false]);

    // Truncated quote (< 632 bytes) must fail closed even if byte 168 happens to be 0
    const shortQuote = await inspect(makeFakeQuoteAttestation({ rawQuoteHex: "00".repeat(200) }));
    expect(shortQuote.ok.closed).toBe(false);
    expect(shortQuote.ok.chip).toBe(false);
    expect(shortQuote.ok.code).toBe(false);
    expect(shortQuote.ok.keys).toBe(false);
  });

  it("NEVER renders 'Live Sealed Enclave' or 'Sealed Enclave (Verified)' without cryptographic inspect() pass", () => {
    const forged = makeFakeQuoteAttestation();

    const zcHtml = renderToStaticMarkup(
      createElement(ZeroCustodyInspector, {
        session,
        lastSignedPayload: null,
        walletIndex: 1,
        attestation: forged,
      }),
    );
    expect(zcHtml).not.toContain("Live Sealed Enclave");
    expect(zcHtml).not.toContain("MRTD &amp; report_data bound");

    const sdkHtml = renderToStaticMarkup(
      createElement(SdkPreviewTab, {
        attestation: forged,
        rebalanceRoutes: [],
      }),
    );
    expect(sdkHtml).not.toContain("Live: Sealed Enclave");
    expect(sdkHtml).not.toContain("Sealed Enclave (Verified)");
  });

  it("handles sliced Uint8Array views (non-zero byteOffset) and rejects altered metadata even if quote bytes match", async () => {
    const buf = new Uint8Array(640 + 32);
    buf.fill(0, 0, 32);
    const quoteBytes = buf.subarray(32); // non-zero byteOffset!
    quoteBytes[0] = 4;
    quoteBytes[4] = 0x81;
    // Write pinned MRTD at 184 and pinned RTMR3 at 520
    const writeHex = (off: number, hex: string) => {
      for (let i = 0; i < hex.length; i += 2) {
        quoteBytes[off + i / 2] = parseInt(hex.slice(i, i + 2), 16);
      }
    };
    writeHex(184, PINNED_TDX_MRTD);
    writeHex(520, PINNED_TDX_RTMR3);
    const hex = Array.from(quoteBytes, (b) => b.toString(16).padStart(2, "0")).join("");
    const mismatchedCompose = await inspect(
      makeFakeQuoteAttestation({ rawQuoteHex: hex, composeHash: "ff".repeat(32) }),
    );
    expect(mismatchedCompose.ok.code).toBe(false);
    expect(mismatchedCompose.ok.chip).toBe(false);
  });
});
