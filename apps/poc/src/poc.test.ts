import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { deriveFarAccount, SolverApiError, type AttestationReport } from "@unrlzd/blindfill";
import sdkPkg from "../../../packages/sdk/package.json";
import {
  PINNED_TDX_COMPOSE_HASH,
  PINNED_TDX_MRTD,
  PINNED_TDX_RTMR3,
  evaluateLiveAttestation,
  executeStealthSplitBuy,
  fetchOffCatalogSpotPrices,
  getOrCreateBrowserDemoSeed,
  hexToBytes,
  normalizeCandles,
  normalizeTickers,
  parseTokenStreamPayload,
  resolveDemoLoginSession,
  SOLVER_URL,
  type PositionRecord,
} from "./api.js";
import {
  AgentCliDock,
  DOCK_COMPACT_TITLE,
  DOCK_FOOTER_CAPTION,
  DOCK_TITLE,
  MASKED_SECRET_VALUE,
  buildAgentCliSnippet,
} from "./components/AgentCliDock.js";
import { MODE_DESCRIPTIONS, ModeSwitcher } from "./components/ModeSwitcher.js";
import { NEAR_DOTS_GEOMETRY, parseNearDotsSvg } from "./components/nearDotsGeometry.js";
import { SdkPreviewTab } from "./components/SdkPreviewTab.js";
import { SETTLEMENT_NOTICE_TEXT, SettlementNotice } from "./components/SettlementNotice.js";
import {
  SlippageControl,
  commitSlippageCustomInput,
  parseLivePreviewSlippageBps,
  sanitizeSlippageInput,
  syncSlippageCustomInput,
} from "./components/SlippageControl.js";
import { TrackerComparison } from "./components/TrackerComparison.js";
import { ZeroCustodyInspector } from "./components/ZeroCustodyInspector.js";
import { formatUserError } from "./lib/formatError.js";
import { tokenGroupKey } from "./lib/positionGroups.js";
import { PositionSummarySection, TradeTicketPanel, VisualFillStepper } from "./mvp/TradeTicketPanel.js";
import {
  buildNearDevelopDots,
  evaluateNearDevelopDot,
  generateEnclaveRingGeometry,
  generateLinkBreakerLayout,
  generateLinkBreakerWalletCenters,
  sampleHalftoneDot,
} from "./components/UnrlzdDotArt.js";
import { normalizeLinkedCandles } from "./mvp/format.js";
import { isPlausibleLiveTick, sanitizeLiveCandle } from "./mvp/klineMath.js";

const LIVE_PHALA_SOLVER_URL = "https://solver.unrealized.trade";
const LIVE_PHALA_TRUST_URL = "https://trust.phala.com/app/61efc8efa1af05aded750b9ad0f7ca27e4601a3d";

function buildTestTdxReport(overrides: Partial<AttestationReport> = {}): AttestationReport {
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
    verificationUrl: LIVE_PHALA_TRUST_URL,
    solverFarId,
    chainAddresses,
    disclosure:
      "Attested Intel TDX enclave (Phala dstack); live TLS SPKI cert-bound in hardware report_data; zero mapping logs between userFarId and W.",
    ...overrides,
  };
}

describe("BlindFill POC app", () => {
  it("converts disposable root hex cleanly and targets the live Phala Intel TDX solver endpoint", () => {
    expect(hexToBytes("0102ff")).toEqual(new Uint8Array([1, 2, 255]));
    expect(SOLVER_URL).toBe(LIVE_PHALA_SOLVER_URL);
  });

  it("pins exact Phala enclave origin in CSP connect-src (no wildcard) and removes em-dash from index.html title", () => {
    const headersPath = join(import.meta.dirname, "..", "public", "_headers");
    const headers = readFileSync(headersPath, "utf8");
    const connectSrcMatch = headers.match(/connect-src\s+([^;]+);/);
    expect(connectSrcMatch).not.toBeNull();
    const connectSrc = connectSrcMatch![1]!;
    expect(connectSrc).toContain(LIVE_PHALA_SOLVER_URL);
    expect(connectSrc).toContain("https://api.dexscreener.com");
    expect(connectSrc).not.toContain("*.phala.network");

    const indexHtml = readFileSync(join(import.meta.dirname, "..", "index.html"), "utf8");
    expect(indexHtml).toContain(`href="${LIVE_PHALA_SOLVER_URL}"`);
    expect(indexHtml).not.toContain("—");
  });

  it("enforces pinned MRTD, pinned composeHash, trust.phala.com link host, and honest bound UI in ZeroCustodyInspector", () => {
    const validReport = buildTestTdxReport();
    const evalOk = evaluateLiveAttestation(validReport);
    expect(evalOk.isLiveTdx).toBe(true);
    expect(evalOk.verified).toBe(true);
    expect(evalOk.check?.ok).toBe(true);
    expect(evalOk.rawQuoteBytes).toBe(5010);
    expect(evalOk.verificationUrl).toBe(LIVE_PHALA_TRUST_URL);

    const session = {
      sessionToken: "tok",
      inviteId: "inv1",
      disposableRootHex: "11".repeat(32),
      farAccountId: "a".repeat(64),
      budgetCapUsd: 10,
      maxSwapUsd: 2,
      remainingUsd: 10,
    };

    const html = renderToStaticMarkup(
      createElement(ZeroCustodyInspector, {
        session,
        lastSignedPayload: null,
        walletIndex: 1,
        attestation: validReport,
      }),
    );
    // Without async WebCrypto quote verification passing, SSR fails closed (never claims Live Sealed Enclave)
    expect(html).toContain("Solver Enclave Attestation");
    expect(html).toContain("Checking...");
    expect(html).not.toContain("Live Sealed Enclave");
    expect(html).not.toContain("Intel TDX · MRTD &amp; report_data bound");
    expect(html).toContain(validReport.measurementSha384!);
    expect(html).toContain(validReport.composeHash!);
    expect(html).toContain(validReport.appId!);
    expect(html).toContain("Checking hardware quote signatures against Intel root key...");
    expect(html).toContain("5,010 bytes");
    expect(html).toContain("Copy Quote Hex");
    expect(html).toContain("Verify full DCAP quote on Phala Trust Center ↗");
    expect(html).toContain(`href="${LIVE_PHALA_TRUST_URL}"`);
    expect(html).not.toContain("—");

    // Non-pinned MRTD MUST fail even when report_data matches
    const wrongMrtd = buildTestTdxReport({ measurementSha384: "00".repeat(48) });
    const wrongMrtdEval = evaluateLiveAttestation(wrongMrtd);
    expect(wrongMrtdEval.verified).toBe(false);
    expect(wrongMrtdEval.check?.ok).toBe(false);
    const wrongMrtdHtml = renderToStaticMarkup(
      createElement(ZeroCustodyInspector, {
        session,
        lastSignedPayload: null,
        walletIndex: 1,
        attestation: wrongMrtd,
      }),
    );
    expect(wrongMrtdHtml).toContain("Attestation Check Failed");
    expect(wrongMrtdHtml).not.toContain("MRTD &amp; report_data bound");

    // Non-pinned composeHash MUST fail even when MRTD & report_data match
    const wrongCompose = buildTestTdxReport({ composeHash: "ff".repeat(32) });
    const wrongComposeEval = evaluateLiveAttestation(wrongCompose);
    expect(wrongComposeEval.verified).toBe(false);
    expect(wrongComposeEval.check?.ok).toBe(false);
    expect(wrongComposeEval.check?.reason).toMatch(/compose_hash/i);

    // Non-trust.phala.com verificationUrl MUST be rejected and omitted from rendered HTML
    const badUrls = [
      "https://evil.example.com/app/61efc8efa1af05aded750b9ad0f7ca27e4601a3d",
      "https://trust.phala.com.evil.com/app/61efc8efa1af05aded750b9ad0f7ca27e4601a3d",
      "http://trust.phala.com/app/61efc8efa1af05aded750b9ad0f7ca27e4601a3d",
      "javascript:alert(1)",
    ];
    for (const badUrl of badUrls) {
      const badLinkReport = buildTestTdxReport({ verificationUrl: badUrl });
      expect(evaluateLiveAttestation(badLinkReport).verificationUrl).toBeNull();
      const badLinkHtml = renderToStaticMarkup(
        createElement(ZeroCustodyInspector, {
          session,
          lastSignedPayload: null,
          walletIndex: 1,
          attestation: badLinkReport,
        }),
      );
      expect(badLinkHtml).not.toContain("tdx-trust-center-link");
    }

    // Tampered report_data MUST fail client-side verifyTdxAttestation rather than showing a hardcoded bound state
    const tampered = buildTestTdxReport({ reportDataHex: "ff".repeat(64) });
    const tamperedEval = evaluateLiveAttestation(tampered);
    expect(tamperedEval.check?.ok).toBe(false);
    const tamperedHtml = renderToStaticMarkup(
      createElement(ZeroCustodyInspector, {
        session,
        lastSignedPayload: null,
        walletIndex: 1,
        attestation: tampered,
      }),
    );
    expect(tamperedHtml).toContain("Attestation Check Failed");
    expect(tamperedHtml).not.toContain("MRTD &amp; report_data bound");
    expect(tamperedHtml).toContain("TDX report_data key binding mismatch");

    // Honest Phase 1 non-TEE fallback (including empty disclosure fallback)
    const phase1: AttestationReport = {
      mode: "phase1-non-tee",
      teeVerified: false,
      measurementSha384: null,
      reportDataHex: null,
      tlsPubkeySha256: null,
      solverFarId: validReport.solverFarId,
      chainAddresses: validReport.chainAddresses,
      disclosure: "",
    };
    const phase1Html = renderToStaticMarkup(
      createElement(ZeroCustodyInspector, {
        session,
        lastSignedPayload: null,
        walletIndex: 1,
        attestation: phase1,
      }),
    );
    expect(phase1Html).toContain("Phase 1 Non-TEE Mode");
    expect(phase1Html).toContain("Solver did not return a verified Intel TDX attestation report.");
    expect(phase1Html).not.toContain("MRTD &amp; report_data bound");
  });

  it("renders accurate live Intel TDX vs projected Confidential Solver Slot comparison in SdkPreviewTab", () => {
    const validReport = buildTestTdxReport();
    const html = renderToStaticMarkup(
      createElement(SdkPreviewTab, {
        attestation: validReport,
        rebalanceRoutes: [],
      }),
    );
    expect(html).toContain("Attested Intel TDX Enclave (Phala dstack) + 1Click HTTP (≈ 3.5-4.8 s)");
    expect(html).toContain("Direct Solver Bus WS (targets 0.76-2.25 s) + Multi-Solver Depth");
    expect(html).toContain(
      "Targets 0.76-2.25 s across Base, Robinhood, and Solana (≈ 0.2-0.4 s direct WS finality + measured chain fills)",
    );
    // Without async WebCrypto quote verification passing, SSR fails closed (never claims Verified)
    expect(html).not.toContain("Live: Sealed Enclave");
    expect(html).not.toContain("Sealed Enclave (Verified)");
    expect(html).toContain("Checking...");
    expect(html).not.toContain("Runs on non-TEE VPS today");
    expect(html).not.toContain("—");
  });

  it("refuses Stealth Split under $0.80 instead of clamping slices past budget", async () => {
    await expect(
      executeStealthSplitBuy({
        session: {
          sessionToken: "t",
          inviteId: "i1",
          disposableRootHex: "11".repeat(32),
          farAccountId: "a".repeat(64),
          budgetCapUsd: 10,
          maxSwapUsd: 2,
          remainingUsd: 10,
        },
        token: {
          chain: "base",
          address: "0x1",
          symbol: "NOICE",
          name: "noice",
          decimals: 18,
          priceUsd: 1,
          liquidityUsd: 10000,
          venue: "Relay",
        },
        totalUsd: 0.75,
        startWalletIndex: 0,
        cb: { onTraceUpdate: () => {} },
      }),
    ).rejects.toThrow(/at least \$0\.80/);
  });

  it("normalizes candle bars from seconds or ms and drops malformed rows", () => {
    const out = normalizeCandles({
      candles: [
        { t: 1700000600000, o: 1.2, h: 1.5, l: 1.1, c: 1.4, v: 500 },
        { t: 1700000300, o: 1.0, h: 1.3, l: 0.9, c: 1.2, v: 200 },
        { t: 1700000900, o: 0, h: 1, l: 0, c: 1, v: 10 },
      ],
    });
    expect(out).toEqual([
      { t: 1700000300, o: 1.0, h: 1.3, l: 0.9, c: 1.2, v: 200 },
      { t: 1700000600, o: 1.2, h: 1.5, l: 1.1, c: 1.4, v: 500 },
    ]);
  });

  it("normalizes ticker quotes from array or keyed object shapes", () => {
    expect(
      normalizeTickers({
        tickers: [
          { symbol: "near", priceUsd: 3.12, change24hPct: 1.84 },
          { symbol: "SOL", priceUsd: 142.5, change24hPct: -0.9 },
        ],
      }),
    ).toEqual([
      { symbol: "NEAR", priceUsd: 3.12, change24hPct: 1.84 },
      { symbol: "SOL", priceUsd: 142.5, change24hPct: -0.9 },
    ]);

    expect(
      normalizeTickers({
        ETH: { price: 2664, change24h: -1.64 },
        BTC: { priceUsd: 83040, change24hPct: 2.27 },
      }),
    ).toEqual([
      { symbol: "ETH", priceUsd: 2664, change24hPct: -1.64 },
      { symbol: "BTC", priceUsd: 83040, change24hPct: 2.27 },
    ]);
  });

  it("generates bespoke DotLinkBreaker layouts with strict vault/veil/wallet separation and re-seeding", () => {
    const hero = generateLinkBreakerLayout(540, 174, "hero", 1);
    const card = generateLinkBreakerLayout(300, 124, "card", 1);

    expect(hero.walletCenters).toHaveLength(4);
    expect(card.walletCenters).toHaveLength(3);

    const vaultDots = hero.dots.filter((d) => d.role === "vault");
    const veilDots = hero.dots.filter((d) => d.role === "veil");
    const walletDots = hero.dots.filter((d) => d.role === "wallet");
    expect(vaultDots.length).toBeGreaterThan(40);
    expect(veilDots.length).toBeGreaterThan(30);
    expect(walletDots.length).toBeGreaterThan(30);

    // Vault strictly left of privacy veil; fresh wallets strictly right of privacy veil
    for (const d of vaultDots) {
      expect(d.x).toBeLessThan(hero.veilBounds.xMin);
      expect(d.r).toBeGreaterThan(0);
      expect(d.baseAlpha).toBeGreaterThan(0);
      expect(d.baseAlpha).toBeLessThanOrEqual(1);
    }
    for (const wc of hero.walletCenters) {
      expect(wc.x - wc.radius).toBeGreaterThan(hero.veilBounds.xMax);
    }

    // Clicking/re-seeding produces fresh right-side wallet coordinates
    const nextWallets = generateLinkBreakerWalletCenters(540, 174, "hero", 2);
    const totalShift = hero.walletCenters.reduce(
      (sum, wc, idx) => sum + Math.hypot(wc.x - nextWallets[idx]!.x, wc.y - nextWallets[idx]!.y),
      0,
    );
    expect(totalShift).toBeGreaterThan(20);
  });

  it("embeds exact canonical near-dots.svg geometry and settles cleanly via UNRLZD halftone develop curve", () => {
    const svgPath = join(import.meta.dirname, "..", "public", "brand", "near-dots.svg");
    const parsed = parseNearDotsSvg(readFileSync(svgPath, "utf8"));
    expect(parsed.length).toBe(NEAR_DOTS_GEOMETRY.length);
    expect(NEAR_DOTS_GEOMETRY.length).toBe(498);
    expect(NEAR_DOTS_GEOMETRY[0]).toEqual(parsed[0]);
    expect(NEAR_DOTS_GEOMETRY[NEAR_DOTS_GEOMETRY.length - 1]).toEqual(parsed[parsed.length - 1]);

    const devDots = buildNearDevelopDots(NEAR_DOTS_GEOMETRY, 148, 22);
    expect(devDots).toHaveLength(498);
    const early = evaluateNearDevelopDot(devDots[0]!, 0.01);
    const settled = evaluateNearDevelopDot(devDots[0]!, 1.2);
    expect(early.settled).toBe(false);
    expect(settled.settled).toBe(true);
    expect(settled.x).toBeCloseTo(devDots[0]!.x, 5);
    expect(settled.y).toBeCloseTo(devDots[0]!.y, 5);
    expect(settled.r).toBeCloseTo(devDots[0]!.r, 5);

    // Compact mobile 88px NEAR sculpture stays inside its 112x112 frame with zero clipping
    const mobileDots = buildNearDevelopDots(NEAR_DOTS_GEOMETRY, 88, 12);
    expect(mobileDots).toHaveLength(498);
    for (const d of mobileDots) {
      expect(d.x).toBeGreaterThanOrEqual(11);
      expect(d.x).toBeLessThanOrEqual(101);
      expect(d.y).toBeGreaterThanOrEqual(11);
      expect(d.y).toBeLessThanOrEqual(101);
    }

    // Mobile Zero-Custody DotLinkBreaker preserves vault/veil/wallet separation at 350x132
    const mobileBreaker = generateLinkBreakerLayout(350, 132, "hero", 1);
    expect(mobileBreaker.walletCenters).toHaveLength(4);
    for (const wc of mobileBreaker.walletCenters) {
      expect(wc.x - wc.radius).toBeGreaterThan(mobileBreaker.veilBounds.xMax);
    }
  });

  it("generates DotEnclaveRing concentric 16/8/1 aperture and bounded monochrome HalftoneDotField plates", () => {
    const ring = generateEnclaveRingGeometry(44);
    expect(ring.outer).toHaveLength(16);
    expect(ring.inner).toHaveLength(8);
    expect(ring.core.cx).toBe(0);
    expect(ring.core.cy).toBe(0);
    expect(ring.core.r).toBeGreaterThan(0);
    for (const d of [...ring.outer, ...ring.inner]) {
      expect(d.r).toBeGreaterThan(0);
      expect(d.o).toBeGreaterThan(0);
      expect(d.o).toBeLessThanOrEqual(1);
    }

    const gateCenter = sampleHalftoneDot({
      x: 720,
      y: 396,
      w: 1440,
      h: 900,
      pitch: 10,
      variant: "gate",
      focalX: 0.5,
      focalY: 0.44,
      opacity: 1,
      time: 1.2,
    });
    const gateEdge = sampleHalftoneDot({
      x: 20,
      y: 20,
      w: 1440,
      h: 900,
      pitch: 10,
      variant: "gate",
      focalX: 0.5,
      focalY: 0.44,
      opacity: 1,
      time: 1.2,
    });
    expect(gateCenter.r).toBeGreaterThan(gateEdge.r);
    expect(gateCenter.alpha).toBeGreaterThan(gateEdge.alpha);

    const gatePulse = sampleHalftoneDot({
      x: 820,
      y: 440,
      w: 1440,
      h: 900,
      pitch: 10,
      variant: "gate",
      focalX: 0.5,
      focalY: 0.44,
      opacity: 1,
      time: 1.2,
      pulseProgress: 0.14,
    });
    const gateQuiet = sampleHalftoneDot({
      x: 820,
      y: 440,
      w: 1440,
      h: 900,
      pitch: 10,
      variant: "gate",
      focalX: 0.5,
      focalY: 0.44,
      opacity: 1,
      time: 1.2,
    });
    expect(gatePulse.alpha).toBeGreaterThan(gateQuiet.alpha);

    // Plate luminance sweep stays strictly <= 0.14 alpha everywhere
    for (let x = 0; x <= 1120; x += 80) {
      const sample = sampleHalftoneDot({
        x,
        y: 145,
        w: 1120,
        h: 290,
        pitch: 10,
        variant: "plate",
        focalX: 0.37,
        focalY: 0.5,
        opacity: 1,
        time: 4.5,
      });
      expect(sample.alpha).toBeLessThanOrEqual(0.14);
    }

    const cornerMax = sampleHalftoneDot({
      x: 460,
      y: 360,
      w: 500,
      h: 400,
      pitch: 10,
      variant: "corner",
      focalX: 0.92,
      focalY: 0.9,
      opacity: 0.25,
    });
    expect(cornerMax.alpha).toBeLessThanOrEqual(0.14);
  });

  it("enforces true 3 even columns on desktop POC Trade view, clean column scrolling, tablet/mobile breakpoints, and legible exited rows", () => {
    const stylesCss = readFileSync(join(import.meta.dirname, "styles.css"), "utf8");
    const pocCss = readFileSync(join(import.meta.dirname, "styles", "poc.css"), "utf8");

    // Desktop (>= 1200px) uses exact 33.3% / 33.3% / 33.3% even columns
    expect(stylesCss).toMatch(
      /\.poc-three-col\s*\{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\);/,
    );
    expect(stylesCss).not.toContain("clamp(256px, 20vw, 290px)");
    expect(stylesCss).not.toContain("clamp(360px, 28vw, 440px)");

    // Every direct column child has min-width: 0 and clean internal scrolling inside viewport height
    expect(stylesCss).toMatch(/\.poc-three-col\s*>\s*\*\s*\{[^}]*min-width:\s*0;[^}]*overflow-y:\s*auto;/);

    // Intermediate tablet (960px-1199px) and mobile (<= 959px) responsive layouts stay intact
    expect(stylesCss).toContain("@media (max-width: 1199px)");
    expect(stylesCss).toMatch(
      /@media \(max-width: 1199px\)\s*\{\s*\.poc-three-col\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/,
    );
    expect(stylesCss).toContain("@media (max-width: 959px)");
    expect(stylesCss).toContain("@media (min-width: 640px) and (max-width: 959px)");

    // Exited position rows use crisp monochrome graphite legibility instead of dim opacity: 0.6
    expect(pocCss).not.toMatch(/\.ep-pos-row\.is-sold\s*\{[^}]*opacity:\s*0\.6;/);
    expect(pocCss).toMatch(/\.ep-pos-row\.is-sold\s+\.td-sym\s*\{[^}]*color:\s*#d4d4d4;/);
    expect(pocCss).toMatch(/\.ep-pos-row\.is-sold\s+\.ep-pos-meta[\s\S]*?color:\s*#a3a3a3;/);
  });

  it("rejects extreme live spikes, allows 4x memecoin swings, and clamps bogus candle wicks via sanitizeLiveCandle", () => {
    const jupRef = 0.195;
    // (a) Live scam-pool JUP/MM spike ($1,805.36 on a $0.195 token) must be rejected
    expect(isPlausibleLiveTick(1805.36, jupRef)).toBe(false);
    // Extreme downward glitch (< ref / 5) must also be rejected
    expect(isPlausibleLiveTick(0.03, jupRef)).toBe(false);
    expect(isPlausibleLiveTick(0.0001, jupRef)).toBe(false);

    // Normal spot moves pass cleanly
    expect(isPlausibleLiveTick(0.24, jupRef)).toBe(true);
    expect(isPlausibleLiveTick(0.14, jupRef)).toBe(true);
    expect(isPlausibleLiveTick(jupRef, jupRef)).toBe(true);

    // (b) Real 4x memecoin pump (and -75% dump) passes cleanly without freezing the chart
    const memeRef = 0.01;
    expect(isPlausibleLiveTick(0.04, memeRef)).toBe(true);
    expect(isPlausibleLiveTick(0.0025, memeRef)).toBe(true);
    const pumpedCandle = sanitizeLiveCandle(
      { t: 1000, o: 0.01, h: 0.044, l: 0.0095, c: 0.04, v: 9000 },
      memeRef,
    );
    expect(pumpedCandle).toEqual({ t: 1000, o: 0.01, h: 0.044, l: 0.0095, c: 0.04, v: 9000 });

    // Exact 5x / (1/5)x boundaries
    expect(isPlausibleLiveTick(jupRef * 5, jupRef)).toBe(true);
    expect(isPlausibleLiveTick(jupRef * 5 + 0.001, jupRef)).toBe(false);
    expect(isPlausibleLiveTick(jupRef / 5, jupRef)).toBe(true);
    expect(isPlausibleLiveTick(jupRef / 5 - 0.001, jupRef)).toBe(false);

    // Non-finite or non-positive candidate prices are always rejected
    expect(isPlausibleLiveTick(0, jupRef)).toBe(false);
    expect(isPlausibleLiveTick(-0.195, jupRef)).toBe(false);
    expect(isPlausibleLiveTick(Number.NaN, jupRef)).toBe(false);
    expect(isPlausibleLiveTick(Number.POSITIVE_INFINITY, jupRef)).toBe(false);
    expect(isPlausibleLiveTick(Number.NEGATIVE_INFINITY, jupRef)).toBe(false);

    // Without a positive finite reference price, valid positive prices pass while invalid ones still fail
    expect(isPlausibleLiveTick(0.195, 0)).toBe(true);
    expect(isPlausibleLiveTick(0.195, Number.NaN)).toBe(true);
    expect(isPlausibleLiveTick(0, 0)).toBe(false);

    // (c) Candle with bogus close ($1,805.36) is rejected, while normal close ($0.20) + bogus wick ($1,805.36) is kept & clamped
    expect(
      sanitizeLiveCandle({ t: 1900, o: 0.195, h: 1805.36, l: 0.192, c: 1805.36, v: 500 }, jupRef),
    ).toBeNull();
    const clampedHigh = sanitizeLiveCandle(
      { t: 1900, o: 0.195, h: 1805.36, l: 0.192, c: 0.2, v: 500 },
      jupRef,
    );
    expect(clampedHigh).toEqual({ t: 1900, o: 0.195, h: 0.2, l: 0.192, c: 0.2, v: 500 });
    const clampedLow = sanitizeLiveCandle(
      { t: 1900, o: 0.195, h: 0.21, l: 0.0001, c: 0.2, v: 500 },
      jupRef,
    );
    expect(clampedLow).toEqual({ t: 1900, o: 0.195, h: 0.21, l: 0.195, c: 0.2, v: 500 });
  });

  it("clamps single bogus outlier wicks and ignores implausible live price overrides in normalizeLinkedCandles", () => {
    const linked = normalizeLinkedCandles(
      [
        { t: 1000, o: 0.194, h: 0.2, l: 0.19, c: 0.195, v: 500 },
        // Scam pool JUP/MM high spike ($1,805.36) on a $0.195 candle
        { t: 1900, o: 0.195, h: 1805.36, l: 0.192, c: 0.197, v: 900 },
        // Bogus low wick ($0.0001) on a $0.197 candle
        { t: 2800, o: 0.197, h: 0.21, l: 0.0001, c: 0.199, v: 700 },
      ],
      1,
      1805.36,
    );
    expect(linked).toHaveLength(3);
    expect(linked[1]!.high).toBeCloseTo(0.197, 6);
    expect(linked[1]!.low).toBeCloseTo(0.192, 6);
    expect(linked[2]!.low).toBeCloseTo(0.197, 6);
    expect(linked[2]!.high).toBeCloseTo(0.21, 6);
    // Implausible livePriceUsd ($1,805.36) is rejected so tail close stays at $0.199
    expect(linked[2]!.close).toBeCloseTo(0.199, 6);

    // Plausible livePriceUsd ($0.24) still applies cleanly, including in MCap mode (scaleFactor > 1)
    const supply = 2_700_000_000;
    const mcLinked = normalizeLinkedCandles(
      [
        { t: 1000, o: 0.194, h: 0.2, l: 0.19, c: 0.195, v: 500 },
        { t: 1900, o: 0.195, h: 0.22, l: 0.18, c: 0.21, v: 800 },
      ],
      supply,
      0.24,
    );
    expect(mcLinked[1]!.close).toBeCloseTo(0.24 * supply, 2);
    expect(mcLinked[1]!.high).toBeCloseTo(0.24 * supply, 2);
    expect(mcLinked[1]!.low).toBeCloseTo(0.18 * supply, 2);
  });

  it("attaches trimmed inviteCode in memory on DemoAuthSession via resolveDemoLoginSession", async () => {
    const seed = await getOrCreateBrowserDemoSeed("  UNRLZD-ALPHA-99  ", null);
    const boundSession = resolveDemoLoginSession(
      {
        sessionToken: "tok-1",
        inviteId: "inv-1",
        disposableRootHex: "",
        farAccountId: seed.farAccountId,
        budgetCapUsd: 10,
        maxSwapUsd: 2,
        remainingUsd: 10,
      },
      seed,
      "  UNRLZD-ALPHA-99  ",
    );
    expect(boundSession.inviteCode).toBe("UNRLZD-ALPHA-99");
    expect(boundSession.disposableRootHex).toBe(seed.rootHex);

    const legacyRoot = "cc".repeat(32);
    const legacySession = resolveDemoLoginSession(
      {
        sessionToken: "tok-2",
        inviteId: "inv-2",
        disposableRootHex: legacyRoot,
        farAccountId: "0xlegacy",
        budgetCapUsd: 10,
        maxSwapUsd: 2,
        remainingUsd: 8,
      },
      seed,
      " UNRLZD-LEGACY-01 ",
    );
    expect(legacySession.inviteCode).toBe("UNRLZD-LEGACY-01");
    expect(legacySession.disposableRootHex).toBe(legacyRoot);
  });

  it("builds all 4 Agent/CLI snippets cleanly with inviteCode interpolation, strict verify/trade separation, and visual masking", () => {
    const code = "UNRLZD-BETA-42";
    const root = "ab".repeat(32);
    const pinnedPkg = "@unrlzd/blindfill@latest";

    const agentVerify = buildAgentCliSnippet({
      target: "agent",
      scope: "verify",
      inviteCode: code,
      disposableRootHex: root,
    });
    expect(agentVerify).toBe(
      [
        "Run:",
        `npx -y ${pinnedPkg} --code=${code} --dry --json`,
        "Confirm the sealed enclave quote and live HTTPS certificate match on solver.unrealized.trade, verify a real $1 mainnet quote with $0 spent, and report the output.",
      ].join("\n"),
    );
    expect(agentVerify).not.toContain("git clone");
    expect(agentVerify).not.toContain("pnpm install");
    expect(agentVerify).not.toContain("pnpm build");
    expect(agentVerify).not.toContain("Intel TDX");
    expect(agentVerify).not.toContain("BLINDFILL_DEMO_ROOT");
    expect(agentVerify).not.toContain(root);
    expect(agentVerify).not.toContain("—");

    const agentTrade = buildAgentCliSnippet({
      target: "agent",
      scope: "trade",
      inviteCode: code,
      disposableRootHex: root,
    });
    expect(agentTrade).toBe(
      [
        "Run:",
        `BLINDFILL_DEMO_ROOT=${root} npx -y ${pinnedPkg} --code=${code} --json`,
        "Verify the sealed enclave quote and live HTTPS certificate match on solver.unrealized.trade, run a $1 private mainnet buy and reverse sell back to private USDC on this disposable $10 demo session, and share the explorer links.",
      ].join("\n"),
    );
    expect(agentTrade).not.toContain("git clone");
    expect(agentTrade).not.toContain("pnpm install");
    expect(agentTrade).not.toContain("pnpm build");
    expect(agentTrade).not.toContain("Intel TDX");
    expect(agentTrade).not.toContain("--dry");
    expect(agentTrade).not.toContain("—");

    const cliVerify = buildAgentCliSnippet({
      target: "cli",
      scope: "verify",
      inviteCode: code,
      disposableRootHex: root,
    });
    expect(cliVerify).toBe(`npx -y ${pinnedPkg} --code=${code} --dry --json`);
    expect(cliVerify).not.toContain("git clone");
    expect(cliVerify).not.toContain("pnpm install");
    expect(cliVerify).not.toContain("BLINDFILL_DEMO_ROOT");
    expect(cliVerify).not.toContain(root);

    const cliTrade = buildAgentCliSnippet({
      target: "cli",
      scope: "trade",
      inviteCode: code,
      disposableRootHex: root,
    });
    expect(cliTrade).toBe(`BLINDFILL_DEMO_ROOT=${root} npx -y ${pinnedPkg} --code=${code} --json`);
    expect(cliTrade).not.toContain("git clone");
    expect(cliTrade).not.toContain("pnpm install");
    expect(cliTrade).not.toContain("--dry");

    // Masked visual rendering hides live secrets while preserving copyable unmasked snippets
    const maskedTrade = buildAgentCliSnippet({
      target: "cli",
      scope: "trade",
      inviteCode: code,
      disposableRootHex: root,
      maskSecrets: true,
    });
    expect(maskedTrade).toBe(
      `BLINDFILL_DEMO_ROOT=${MASKED_SECRET_VALUE} npx -y ${pinnedPkg} --code=${MASKED_SECRET_VALUE} --json`,
    );
    expect(maskedTrade).not.toContain(root);
    expect(maskedTrade).not.toContain(code);

    const maskedVerify = buildAgentCliSnippet({
      target: "agent",
      scope: "verify",
      inviteCode: code,
      disposableRootHex: root,
      maskSecrets: true,
    });
    expect(maskedVerify).toContain(`npx -y ${pinnedPkg} --code=${MASKED_SECRET_VALUE} --dry --json`);
    expect(maskedVerify).not.toContain(code);
    expect(maskedVerify).not.toContain("BLINDFILL_DEMO_ROOT");

    // Placeholders remain readable and shell-safe (no < > redirection) when credentials are omitted
    const placeholderTrade = buildAgentCliSnippet({
      target: "cli",
      scope: "trade",
      maskSecrets: true,
    });
    expect(placeholderTrade).toContain("BLINDFILL_DEMO_ROOT=YOUR_DEMO_ROOT_HEX");
    expect(placeholderTrade).toContain("--code=YOUR_INVITE_CODE");
    expect(placeholderTrade).not.toContain("<");
    expect(placeholderTrade).not.toContain(">");

    // Leading-dash values are single-quoted and never parsed as standalone flags
    const dashCode = buildAgentCliSnippet({
      target: "cli",
      scope: "verify",
      inviteCode: "-weird-code",
    });
    expect(dashCode).toContain("--code='-weird-code'");

    // Dock SSR output and constants carry exact brand title and zero em-dashes
    expect(DOCK_TITLE).toBe("Verify and trade with AI agents or from CLI");
    expect(DOCK_FOOTER_CAPTION).toBe("Verifies the sealed enclave & HTTPS cert on solver.unrealized.trade.");
    expect(DOCK_FOOTER_CAPTION).not.toContain("—");
    const dockHtml = renderToStaticMarkup(
      createElement(AgentCliDock, { inviteCode: code, disposableRootHex: root }),
    );
    expect(dockHtml).toContain(DOCK_TITLE);
    expect(dockHtml).toContain(DOCK_COMPACT_TITLE);
    expect(dockHtml).not.toContain("—");

    const dockSrc = readFileSync(join(import.meta.dirname, "components", "AgentCliDock.tsx"), "utf8");
    expect(dockSrc).toContain("Zero-risk sealed enclave & quote check");
    expect(dockSrc).toContain("Zero-spend sealed enclave and quote check");
    expect(dockSrc).not.toContain("Intel TDX");

    const mvpSrc = readFileSync(join(import.meta.dirname, "mvp", "MvpTerminal.tsx"), "utf8");
    // "Verified" is only ever said after the pinned check and the check of the signed report itself both passed
    expect(mvpSrc).toContain("const evalRes = evaluateLiveAttestation(att);");
    expect(mvpSrc).toContain('if (evalRes.verified && reportOk) return { verified: true, valueText: "Verified" };');
    expect(mvpSrc.match(/verified: true/g)).toHaveLength(1);
  });

  it("provides crisp zero-slop ModeSwitcher descriptors and accessible MVP/POC tabs", () => {
    expect(MODE_DESCRIPTIONS.mvp.title).toBe("Minimum Viable Product");
    expect(MODE_DESCRIPTIONS.mvp.badge).toBe("TERMINAL");
    expect(MODE_DESCRIPTIONS.mvp.body).toBe(
      "The consumer trading app. Live charts, trade tape, PnL cards, and private multi-chain execution on one screen.",
    );

    expect(MODE_DESCRIPTIONS.poc.title).toBe("Proof of Concept");
    expect(MODE_DESCRIPTIONS.poc.badge).toBe("INSPECTOR");
    expect(MODE_DESCRIPTIONS.poc.body).toBe(
      "Under-the-hood technical view. Live money flow, what trackers see vs you, zero-custody exits, and live sealed enclave proof.",
    );

    for (const desc of Object.values(MODE_DESCRIPTIONS)) {
      expect(desc.title).not.toContain("—");
      expect(desc.badge).not.toContain("—");
      expect(desc.body).not.toContain("—");
    }

    const html = renderToStaticMarkup(createElement(ModeSwitcher, { mode: "mvp", onChange: () => {} }));
    expect(html).toContain('role="tablist"');
    expect(html).toContain('data-testid="mode-tab-mvp"');
    expect(html).toContain('data-testid="mode-tab-poc"');
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain("MVP");
    expect(html).toContain("POC");
    expect(html).not.toContain("—");
  });

  it("fetches off-catalog spot prices with strict chainId/baseToken matching, liquidity ranking, batching, and error resilience", async () => {
    const solMint = "QcatSolMint11111111111111111111111111111111";
    const baseAddr = "0xAbCdEf0000000000000000000000000000001234";
    const dustMint = "DustSolMint33333333333333333333333333333333";
    const microMint = "MicroSolMint4444444444444444444444444444444";

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      expect(url).toContain("https://api.dexscreener.com/latest/dex/tokens/");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response(
        JSON.stringify({
          pairs: [
            // Wrong chainId (must be rejected even though address matches)
            {
              chainId: "ethereum",
              baseToken: { address: baseAddr },
              quoteToken: { address: "0xusdc" },
              priceUsd: "999.99",
              liquidity: { usd: 99_000_000 },
              volume: { h24: 50_000_000 },
            },
            // Solana case-mismatch spoof (must be rejected because Solana addresses are case-sensitive)
            {
              chainId: "solana",
              baseToken: { address: solMint.toLowerCase() },
              quoteToken: { address: "So11111111111111111111111111111111111111112" },
              priceUsd: "888.88",
              liquidity: { usd: 50_000_000 },
              volume: { h24: 10_000_000 },
            },
            // Quote-token-only pair (requested token is quoteToken, NOT baseToken -> must be rejected)
            {
              chainId: "solana",
              baseToken: { address: "OtherMint2222222222222222222222222222222222" },
              quoteToken: { address: solMint },
              priceUsd: "777.77",
              liquidity: { usd: 90_000_000 },
              volume: { h24: 10_000_000 },
            },
            // Zero-liquidity & $50 dust spoof pools (< $500 liquidity floor -> must be rejected)
            {
              chainId: "solana",
              baseToken: { address: dustMint },
              quoteToken: { address: "So11111111111111111111111111111111111111112" },
              priceUsd: "420.00",
              liquidity: { usd: 0 },
              volume: { h24: 100 },
            },
            {
              chainId: "solana",
              baseToken: { address: dustMint },
              quoteToken: { address: "So11111111111111111111111111111111111111112" },
              priceUsd: "69.00",
              liquidity: { usd: 50 },
              volume: { h24: 5_000 },
            },
            // Microcap pool right at $500 liquidity floor -> accepted
            {
              chainId: "solana",
              baseToken: { address: microMint },
              quoteToken: { address: "So11111111111111111111111111111111111111112" },
              priceUsd: "0.00085",
              liquidity: { usd: 500 },
              volume: { h24: 1_200 },
            },
            // Valid Solana low-liquidity pool
            {
              chainId: "solana",
              baseToken: { address: solMint },
              quoteToken: { address: "So11111111111111111111111111111111111111112" },
              priceUsd: "0.0040",
              liquidity: { usd: 5_000 },
              volume: { h24: 500_000 },
            },
            // Valid Solana high-liquidity pool (tie liquidity, lower volume)
            {
              chainId: "solana",
              baseToken: { address: solMint },
              quoteToken: { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
              priceUsd: "0.0045",
              liquidity: { usd: 120_000 },
              volume: { h24: 20_000 },
            },
            // Valid Solana high-liquidity pool (tie liquidity, HIGHER 24h volume -> wins tie-break!)
            {
              chainId: "solana",
              baseToken: { address: solMint },
              quoteToken: { address: "So11111111111111111111111111111111111111112" },
              priceUsd: "0.0052",
              liquidity: { usd: 120_000 },
              volume: { h24: 85_000 },
            },
            // Valid Base pool (case-insensitive EVM address match)
            {
              chainId: "base",
              baseToken: { address: baseAddr.toLowerCase() },
              quoteToken: { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
              priceUsd: "1.37",
              liquidity: { usd: 250_000 },
              volume: { h24: 60_000 },
            },
            // Non-positive price (must be ignored)
            {
              chainId: "base",
              baseToken: { address: baseAddr },
              quoteToken: { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
              priceUsd: "0",
              liquidity: { usd: 999_999_999 },
              volume: { h24: 999_999_999 },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    vi.stubGlobal("fetch", mockFetch);
    try {
      const prices = await fetchOffCatalogSpotPrices([
        { chain: "solana", address: solMint },
        { chain: "solana", address: dustMint },
        { chain: "solana", address: microMint },
        { chain: "base", address: baseAddr },
        { chain: "base", address: baseAddr.toLowerCase() }, // duplicate -> deduped
      ]);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(prices).toEqual({
        [tokenGroupKey("solana", solMint)]: 0.0052,
        [tokenGroupKey("solana", microMint)]: 0.00085,
        [tokenGroupKey("base", baseAddr)]: 1.37,
      });
      expect(prices[tokenGroupKey("solana", dustMint)]).toBeUndefined();

      // Chunks > 30 unique addresses into batches of 30
      mockFetch.mockClear();
      const many = Array.from({ length: 35 }, (_, i) => ({
        chain: "base" as const,
        address: `0x${(i + 1).toString(16).padStart(40, "0")}`,
      }));
      await fetchOffCatalogSpotPrices(many);
      expect(mockFetch).toHaveBeenCalledTimes(2);

      // Degrades gracefully on HTTP 429 and network errors without throwing
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("rate limited", { status: 429 })),
      );
      await expect(fetchOffCatalogSpotPrices([{ chain: "solana", address: solMint }])).resolves.toEqual({});

      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          throw new Error("network offline");
        }),
      );
      await expect(fetchOffCatalogSpotPrices([{ chain: "solana", address: solMint }])).resolves.toEqual({});
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders live mark-to-market Open Value and PnL in TrackerComparison and honest no-quote fallbacks in POC and MVP", () => {
    const qcatAddr = "QcatSolMint11111111111111111111111111111111";
    const qcatPos: PositionRecord = {
      id: "pos-qcat-1",
      chain: "solana",
      tokenAddress: qcatAddr,
      tokenSymbol: "Qcat",
      decimals: 6,
      walletIndex: 0,
      walletAddressW: "9FfM1111111111111111111111111111111177sp",
      walletPublicKeyW: "pub-qcat",
      amountRaw: "100000000", // 100 Qcat bought for $1.00 ($0.01 entry)
      initialAmountRaw: "100000000",
      usdSpent: 1.0,
      initialUsdSpent: 1.0,
      buyTxHash: "buy-qcat",
      buyExplorerUrl: "https://solscan.io/tx/buy-qcat",
      solverChainAddress: "solver-sol",
      buyMs: 1800,
      openedAtMs: 1_750_000_000_000,
      sold: false,
      realizedUsd: 0,
    };

    const extraPrices = {
      [tokenGroupKey("solana", qcatAddr)]: 0.0124, // $1.24 (+24.00%)
    };

    // 1. Off-catalog holding with live price in extraPrices -> shows $1.24 and +$0.24 (+24.00%), NOT frozen $1.00
    const liveHtml = renderToStaticMarkup(
      createElement(TrackerComparison, {
        farAccountId: "a".repeat(64),
        positions: [qcatPos],
        catalog: [],
        extraPrices,
        busy: false,
        busyPositionId: null,
        onSellGroup: () => {},
      }),
    );
    expect(liveHtml).toContain("Open Value");
    expect(liveHtml).not.toContain("Active Entry");
    expect(liveHtml).toContain("$1.24");
    expect(liveHtml).toContain("+$0.24 (+24.00%)");
    expect(liveHtml).toContain("+24.00%");
    expect(liveHtml).toContain("100.00 Qcat");
    expect(liveHtml).not.toContain("$1.00");
    expect(liveHtml).not.toContain("—");

    // 2. Unpriced holding (missing from both catalog and extraPrices) -> honest entry fallback, no fake +$0.00
    const unpricedPocHtml = renderToStaticMarkup(
      createElement(TrackerComparison, {
        farAccountId: "a".repeat(64),
        positions: [qcatPos],
        catalog: [],
        extraPrices: {},
        busy: false,
        busyPositionId: null,
        onSellGroup: () => {},
      }),
    );
    expect(unpricedPocHtml).toContain("Open Value");
    expect(unpricedPocHtml).toContain("$1.00");
    expect(unpricedPocHtml).toContain("entry");
    expect(unpricedPocHtml).not.toContain('data-testid="poc-open-pnl"');
    expect(unpricedPocHtml).not.toContain("—");

    // 2b. Mixed priced ($1.00 -> $1.24, +24%) + unpriced ($1.00 cost) -> Open Value $2.24, PnL % computed over priced cost (+24.00%, not diluted +12.00%)
    const unpricedOther: PositionRecord = {
      ...qcatPos,
      id: "pos-other-2",
      walletIndex: 1,
      tokenAddress: "NoQuoteMint99999999999999999999999999999999",
      tokenSymbol: "GHOST",
    };
    const mixedPocHtml = renderToStaticMarkup(
      createElement(TrackerComparison, {
        farAccountId: "a".repeat(64),
        positions: [qcatPos, unpricedOther],
        catalog: [],
        extraPrices,
        busy: false,
        busyPositionId: null,
        onSellGroup: () => {},
      }),
    );
    expect(mixedPocHtml).toContain("$2.24");
    expect(mixedPocHtml).toContain("+$0.24 (+24.00%)");
    expect(mixedPocHtml).not.toContain("+12.00%");

    // 3. MVP PositionSummarySection: off-catalog with extraPrices vs unpriced
    const qcatToken = {
      chain: "solana" as const,
      address: qcatAddr,
      symbol: "Qcat",
      name: "Qcat",
      decimals: 6,
      priceUsd: 0.0124,
      liquidityUsd: 50_000,
      venue: "Raydium",
    };

    const mvpLiveHtml = renderToStaticMarkup(
      createElement(PositionSummarySection, {
        token: qcatToken,
        catalog: [],
        extraPrices,
        positions: [qcatPos],
        busy: false,
        onSellGroup: () => {},
        onOpenShareGroup: () => {},
      }),
    );
    expect(mvpLiveHtml).toContain("+$0.24");
    expect(mvpLiveHtml).toContain("+24.00%");
    expect(mvpLiveHtml).toContain("$1.24</span>");
    expect(mvpLiveHtml).toContain("<dt>Cost</dt><dd>$1.00</dd>");

    const mvpUnpricedHtml = renderToStaticMarkup(
      createElement(PositionSummarySection, {
        token: { ...qcatToken, priceUsd: 0 },
        catalog: [],
        extraPrices: {},
        positions: [qcatPos],
        busy: false,
        onSellGroup: () => {},
        onOpenShareGroup: () => {},
      }),
    );
    expect(mvpUnpricedHtml).toContain("--");
    expect(mvpUnpricedHtml).toContain("No live quote");
    expect(mvpUnpricedHtml).toContain("<dt>Cost</dt><dd>$1.00</dd>");
    expect(mvpUnpricedHtml).not.toContain("0.00%");
    expect(mvpUnpricedHtml).not.toContain("—");
  });

  it("adapts Stealth Split wallet count to available balance, fails fast when <2 legs fit, passes custom slippageBps, and reports partial slice failures", async () => {
    const rootHex = "22".repeat(32);
    const far = deriveFarAccount(hexToBytes(rootHex));
    const session = {
      sessionToken: "demo-tok",
      inviteId: "inv-split",
      disposableRootHex: rootHex,
      farAccountId: far.account.accountId,
      budgetCapUsd: 10,
      maxSwapUsd: 5,
      remainingUsd: 4.86,
    };
    const jupToken = {
      chain: "solana" as const,
      address: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
      symbol: "JUP",
      name: "Jupiter",
      decimals: 6,
      priceUsd: 0.2,
      liquidityUsd: 10_000_000,
      venue: "Jupiter",
    };

    // 1. Fails fast before slice 0 (zero network calls) when $4.50 balance cannot fit 2 Solana legs (+$0.28 overhead)
    const fastFailFetch = vi.fn();
    vi.stubGlobal("fetch", fastFailFetch);
    try {
      await expect(
        executeStealthSplitBuy({
          session,
          token: jupToken,
          totalUsd: 4.5,
          startWalletIndex: 0,
          availableUsdc: 4.5,
          slippageBps: 500,
          cb: { onTraceUpdate: () => {} },
        }),
      ).rejects.toThrow(/Not enough private USDC for 2-wallet Stealth Split/);
      expect(fastFailFetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }

    // 2. Adapts maxSplits from 3 -> 2 when $4.86 fits 2 legs (+$0.28) but not 3 legs (+$0.42), and forwards custom slippageBps=750
    const quoteSlippages: number[] = [];
    let quoteSeq = 0;
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (url.endsWith("/v1/quote")) {
        quoteSeq += 1;
        quoteSlippages.push(Number(body.slippageBps));
        const amtIn = BigInt(String(body.amountIn));
        const payAmount = (amtIn + 120_000n).toString();
        const payAmountUsd = Number(payAmount) / 1_000_000;
        const expectedOut = String(Math.round((Number(amtIn) / 1_000_000 / jupToken.priceUsd) * 1_000_000));
        const depositAddress = `dep-${quoteSeq}.intents.far`;
        const unsignedPaymentPayload = JSON.stringify({
          signer_id: far.account.accountId,
          verifying_contract: "intents.far",
          deadline: new Date(Date.now() + 60_000).toISOString(),
          nonce: `nonce-${quoteSeq}`,
          intents: [
            {
              intent: "transfer",
              receiver_id: depositAddress,
              tokens: { [String(body.tokenIn)]: payAmount },
            },
          ],
        });
        return new Response(
          JSON.stringify({
            quoteId: `q-${quoteSeq}`,
            chain: "solana",
            side: "buy",
            tokenIn: body.tokenIn,
            tokenOut: body.tokenOut,
            payAsset: body.tokenIn,
            payAmount,
            payAmountUsd,
            expectedOut,
            minAmountOut: expectedOut,
            refundableOverhead: { nativeSymbol: "SOL", nativeAmount: "0.0008", usdEstimate: 0.12 },
            solverFarId: "solver.far",
            solverChainAddress: "GLWAiWU726MQPCFGwZjFFGT2qADL39Wj2LJh6sSyBt6u",
            depositAddress,
            unsignedPaymentPayload,
            expiresAtMs: Date.now() + 15_000,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/fill")) {
        return new Response(
          JSON.stringify({
            fillId: `fill-${quoteSeq}`,
            chain: "solana",
            recipientW: body.recipientW,
            txHash: `tx-${quoteSeq}`,
            explorerUrl: `https://solscan.io/tx/tx-${quoteSeq}`,
            deliveredAmount: "10000000",
            solverChainAddress: "GLWAiWU726MQPCFGwZjFFGT2qADL39Wj2LJh6sSyBt6u",
            settlementMs: 1200,
            traceSteps: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const timeoutSpy = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((fn: (...args: unknown[]) => void) => {
        if (typeof fn === "function") fn();
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout);
    vi.stubGlobal("fetch", mockFetch);
    try {
      const res = await executeStealthSplitBuy({
        session,
        token: jupToken,
        totalUsd: 4.5,
        startWalletIndex: 0,
        availableUsdc: 4.86,
        slippageBps: 750,
        cb: { onTraceUpdate: () => {} },
      });
      // Must adapt from 3 slices down to 2 slices (since 3 legs need ~$4.94 > $4.86)
      expect(res.positions).toHaveLength(2);
      expect(res.nextIndex).toBe(2);
      expect(quoteSlippages).toEqual([750, 750]);

      // 3. Partial slice failure names completed slices honestly
      let fillCount = 0;
      const partialFailFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/v1/fill")) {
          fillCount += 1;
          if (fillCount === 2) {
            return new Response(JSON.stringify({ error: "intents.far settlement ended FAILED" }), {
              status: 500,
              headers: { "content-type": "application/json" },
            });
          }
        }
        return mockFetch(input, init);
      });
      vi.stubGlobal("fetch", partialFailFetch);
      await expect(
        executeStealthSplitBuy({
          session,
          token: jupToken,
          totalUsd: 4.5,
          startWalletIndex: 2,
          availableUsdc: 4.86,
          slippageBps: 300,
          cb: { onTraceUpdate: () => {} },
        }),
      ).rejects.toThrow(/1 of 2 slices filled; slice 2 failed: intents\.far settlement ended FAILED/);
    } finally {
      timeoutSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("renders effective Max $4.68, disables over-balance presets, shows USD output with ≈ (no ~), and renders interactive slippage control in TradeTicketPanel", () => {
    const jupToken = {
      chain: "solana" as const,
      address: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
      symbol: "JUP",
      name: "Jupiter",
      decimals: 6,
      priceUsd: 0.2021,
      liquidityUsd: 10_000_000,
      venue: "Jupiter",
    };

    const htmlOver = renderToStaticMarkup(
      createElement(TradeTicketPanel, {
        token: jupToken,
        catalog: [jupToken],
        insights: null,
        farUsdc: 4.86,
        maxSwapUsd: 5,
        usdInput: "5.00",
        onUsdInputChange: () => {},
        execMode: "direct",
        onExecModeChange: () => {},
        slippageBps: 500,
        onSlippageBpsChange: () => {},
        running: false,
        busySellId: null,
        error: null,
        lastExec: null,
        positions: [],
        onBuy: () => {},
        onSellGroup: () => {},
        onOpenShareGroup: () => {},
        onInspectInPoc: () => {},
      }),
    );

    // Effective max $4.68 (NOT Max $5) as clickable Max button ($0.16 Solana leg overhead)
    expect(htmlOver).toContain('data-testid="buy-max-btn"');
    expect(htmlOver).toContain("Max $4.68");
    expect(htmlOver).not.toContain("Max $5<");

    // Max stands in for the $5 choice the balance cannot cover, while $1/$2/$3 remain enabled
    expect(htmlOver).not.toContain(">$5</button>");
    expect(htmlOver).toContain(">$3</button>");
    expect(htmlOver).not.toMatch(/<button[^>]*disabled=""[^>]*>\$3<\/button>/);

    // Inline warning shown and Buy CTA disabled when typed input exceeds $4.68
    expect(htmlOver).toContain('data-testid="buy-inline-warn"');
    expect(htmlOver).toContain("Not enough private USDC: $4.86 available (max $4.68 incl. refundable network overhead)");
    expect(htmlOver).toMatch(/<button[^>]*data-testid="ticket-buy-cta"[^>]*disabled=""/);

    // The warning takes the estimate's line; no ambiguous ~ anywhere
    expect(htmlOver).not.toContain('data-testid="buy-est-receive"');
    expect(htmlOver).not.toMatch(/~[0-9$]/);

    // Interactive slippage control renders configured slippage %
    expect(htmlOver).toContain('data-testid="mvp-slippage-trigger"');
    expect(htmlOver).toContain("Slippage 5%");
    expect(htmlOver).not.toContain("Slippage Auto 3%");

    // Stealth Split mode with $4.86 available shows Max $4.52 (2 * $0.16 Solana leg overhead)
    const htmlSplit = renderToStaticMarkup(
      createElement(TradeTicketPanel, {
        token: jupToken,
        catalog: [jupToken],
        insights: null,
        farUsdc: 4.86,
        maxSwapUsd: 5,
        usdInput: "4.50",
        onUsdInputChange: () => {},
        execMode: "split",
        onExecModeChange: () => {},
        slippageBps: 300,
        onSlippageBpsChange: () => {},
        running: false,
        busySellId: null,
        error: null,
        lastExec: null,
        positions: [],
        onBuy: () => {},
        onSellGroup: () => {},
        onOpenShareGroup: () => {},
        onInspectInPoc: () => {},
      }),
    );
    expect(htmlSplit).toContain("Max $4.52");
    // The estimate uses ≈ (never ambiguous ~)
    expect(htmlSplit).toContain('data-testid="buy-est-receive"');
    expect(htmlSplit).toContain("≈ 22.27 JUP");
    expect(htmlSplit).toMatch(/aria-checked="true"[^>]*data-testid="ticket-split"/);
    expect(htmlSplit).not.toContain('data-testid="buy-inline-warn"');
    expect(htmlSplit).not.toMatch(/<button[^>]*data-testid="ticket-buy-cta"[^>]*disabled=""/);

    // App.tsx always refreshes balance in finally and between Stealth Split slices, guards buy requests, and protects sells at >= 5% slippage
    const appSrc = readFileSync(join(import.meta.dirname, "App.tsx"), "utf8");
    expect(appSrc).toContain("validateBuyRequest(");
    expect(appSrc).toContain("availableUsdc: farUsdc");
    expect(appSrc).toContain("slippageBps: Math.max(slippageBps, DEFAULT_SELL_SLIPPAGE_BPS)");
    expect(appSrc).toMatch(/finally\s*\{\s*setRunning\(false\);\s*void readFarUsdcBalance\(session\)/);
    expect(appSrc).toMatch(/finally\s*\{\s*setBusySellId\(null\);\s*void readFarUsdcBalance\(session\)/);
  });

  it("preserves custom slippage input mid-typing (1.5 and 5.5 never erase on 1 or 5) and commits cleanly on Enter/blur with Escape close", () => {
    // Simulate typing "1" -> "1." -> "1.5" while focused (isEditing=true)
    for (const seq of [
      { steps: ["1", "1.", "1.5"], expectedBps: 150, expectedFinalInput: "1.5" },
      { steps: ["5", "5.", "5.5"], expectedBps: 550, expectedFinalInput: "5.5" },
    ]) {
      let input = "";
      let safeBps = 300;
      const isEditing = true;
      for (const raw of seq.steps) {
        const cleaned = sanitizeSlippageInput(raw);
        expect(cleaned).toBe(raw);
        input = cleaned!;
        const live = parseLivePreviewSlippageBps(input);
        if (live !== null) safeBps = live;
        // Even when safeBps hits preset 100 (1%) or 500 (5%), focused customInput MUST NOT be erased!
        input = syncSlippageCustomInput(safeBps, input, isEditing);
        expect(input).toBe(raw);
      }
      // On Enter or blur, commits cleanly
      const committed = commitSlippageCustomInput(input);
      expect(committed).toEqual({
        kind: "commit",
        bps: seq.expectedBps,
        nextInput: seq.expectedFinalInput,
      });
    }

    // Committing an exact preset (e.g. "3") on blur/Enter clears the custom box so the preset pill highlights
    expect(commitSlippageCustomInput("3")).toEqual({ kind: "commit", bps: 300, nextInput: "" });
    // Out-of-range inputs clamp cleanly on commit
    expect(commitSlippageCustomInput("0.2")).toEqual({ kind: "commit", bps: 50, nextInput: "0.5" });
    expect(commitSlippageCustomInput("40")).toEqual({ kind: "commit", bps: 2500, nextInput: "25" });

    // SlippageControl wires focus tracking, Enter commit, and Escape panel close
    const slipSrc = readFileSync(join(import.meta.dirname, "components", "SlippageControl.tsx"), "utf8");
    expect(slipSrc).toContain("isEditingRef.current = true");
    expect(slipSrc).toContain('e.key === "Enter"');
    expect(slipSrc).toContain('e.key === "Escape"');
  });

  it("renders exact DEX names in TradeTicketPanel stepper, route, and about section and omits Zero wallet link · Non-custodial under CTA", () => {
    const cases = [
      { chain: "solana" as const, rawVenue: "SOL DEX", expectedRoute: "Jupiter", expectedHop: "Jupiter", logo: "/logos/jupiter.jpg" },
      { chain: "robinhood" as const, rawVenue: "Robinhood DEX", expectedRoute: "Uniswap", expectedHop: "Uniswap", logo: "/logos/uni.svg" },
      { chain: "robinhood" as const, rawVenue: "Uniswap v3", expectedRoute: "Uniswap v3", expectedHop: "Uniswap v3", logo: "/logos/uni.svg" },
      { chain: "base" as const, rawVenue: "Base DEX", expectedRoute: "Aerodrome", expectedHop: "Aerodrome", logo: "/logos/aerodrome.png" },
      { chain: "bnb" as const, rawVenue: "PancakeSwap", expectedRoute: "PancakeSwap", expectedHop: "PancakeSwap", logo: "/logos/pancakeswap.png" },
      { chain: "near" as const, rawVenue: "NEAR DEX", expectedRoute: "Rhea", expectedHop: "Rhea", logo: "/logos/rhea-mark.svg" },
      { chain: "near" as const, rawVenue: "Rhea 24-Venue", expectedRoute: "Rhea 24-Venue", expectedHop: "Rhea", logo: "/logos/rhea-mark.svg" },
    ];

    for (const c of cases) {
      const tok = {
        chain: c.chain,
        address: "0x0000000000000000000000000000000000000001",
        symbol: "TOK",
        name: "Test Token",
        decimals: 18,
        priceUsd: 0.5,
        liquidityUsd: 50_000,
        vol24hUsd: 25_000,
        venue: c.rawVenue,
      };
      const html = renderToStaticMarkup(
        createElement(TradeTicketPanel, {
          token: tok,
          catalog: [tok],
          insights: null,
          farUsdc: 5,
          maxSwapUsd: 5,
          usdInput: "1.00",
          onUsdInputChange: () => {},
          execMode: "direct",
          onExecModeChange: () => {},
          slippageBps: 300,
          onSlippageBpsChange: () => {},
          running: true,
          busySellId: null,
          error: null,
          lastExec: null,
          execChain: c.chain,
          traceSteps: [],
          positions: [],
          onBuy: () => {},
          onSellGroup: () => {},
          onOpenShareGroup: () => {},
          onInspectInPoc: () => {},
        }),
      );

      expect(html).toContain('data-testid="visual-fill-stepper"');
      expect(html).toContain(`<span class="mvp-hop-lbl">${c.expectedHop}</span>`);
      // the exchange stop carries the exchange's own logo, never the chain's
      expect(html).toMatch(new RegExp(`data-hop="dex"[^>]*><span[^>]*><img src="${c.logo}"`));
      expect(html).toMatch(new RegExp(`class="mvp-route"[^>]*><img src="${c.logo}"[^>]*/>${c.expectedRoute}<`));
      expect(html).toContain(`<span>${c.expectedRoute}</span>`);
      expect(html).not.toMatch(/\b(?:SOL|BASE|HOOD|NEAR|Robinhood|Base|Solana)\s+DEX\b/);
      expect(html).not.toContain("Zero wallet link · Non-custodial");
    }

    const pocSlipHtml = renderToStaticMarkup(
      createElement(SlippageControl, {
        slippageBps: 300,
        onChange: () => {},
        className: "poc-slip-foot",
        testIdPrefix: "poc-slippage",
      }),
    );
    expect(pocSlipHtml).toContain('data-testid="poc-slippage-trigger"');
    expect(pocSlipHtml).toContain("Slippage 3%");
    expect(pocSlipHtml).not.toContain("Zero wallet link");
    expect(pocSlipHtml).not.toContain("bf-slip-meta");
  });

  it("formatUserError sanitizes all failure categories, handles SolverApiError, strips raw JSON/HTML/correlationId, and never says '1Click is down'", () => {
    const apiErr = new SolverApiError(
      "NEAR Intents private settlement is temporarily unavailable. No funds were moved. Please try again shortly.",
      { status: 400, code: "SETTLEMENT_UNAVAILABLE", stage: "vault" },
    );
    expect(formatUserError(apiErr)).toEqual({
      message: "NEAR Intents private settlement is temporarily unavailable. No funds were moved. Please try again shortly.",
      code: "SETTLEMENT_UNAVAILABLE",
      stage: "vault",
    });

    const quoting400 = formatUserError(
      new Error('Private payment quote failed (400): {"message":"Quoting for this pair is not available","correlationId":"cid_web_1"}'),
    );
    expect(quoting400.code).toBe("SETTLEMENT_UNAVAILABLE");
    expect(quoting400.stage).toBe("vault");
    expect(quoting400.message).not.toContain("{");
    expect(quoting400.message).not.toContain("correlationId");

    const html521 = formatUserError("Private payment quote failed (521): <!DOCTYPE html><html><title>521 Web server is down</title></html>");
    expect(html521.code).toBe("SETTLEMENT_UNAVAILABLE");
    expect(html521.stage).toBe("vault");
    expect(html521.message).not.toContain("<!DOCTYPE");
    expect(html521.message).not.toContain("<html");

    // P1 #1: 400 "Amount is too low" returns clean amount message (NOT SETTLEMENT_UNAVAILABLE)
    const amtLow = formatUserError(
      new Error('Private payment quote failed (400): {"message":"Amount is too low","correlationId":"cid_amt"}'),
    );
    expect(amtLow.code).toBe("SOLVER_ERROR");
    expect(amtLow.stage).toBe("vault");
    expect(amtLow.message.toLowerCase()).toContain("amount");
    expect(amtLow.message).not.toContain("cid_amt");

    // P1 #3: Relay/DEX 502 HTML returns stage="dex" and NEVER claims "No funds were moved"
    const relay502 = formatUserError("Relay quote failed (502): <html>Bad Gateway</html>");
    expect(relay502.stage).toBe("dex");
    expect(relay502.code).toBe("DEX_ROUTE_UNAVAILABLE");
    expect(relay502.message.toLowerCase()).not.toContain("no funds were moved");
    expect(relay502.message).not.toContain("<html");

    // Post-move recovery messages always preserve stage="vault" even when re-inspected as plain strings
    const creditPendingPlain = formatUserError(
      "On-chain sell succeeded, but private USDC credit is delayed while NEAR Intents recovers. Your credit is journaled for automatic recovery. Do not retry.",
    );
    expect(creditPendingPlain.code).toBe("CREDIT_PENDING");
    expect(creditPendingPlain.stage).toBe("vault");
    expect(creditPendingPlain.message.toLowerCase()).not.toContain("no funds were moved");

    const settlementPendingPlain = formatUserError(
      "Settlement confirmation is delayed while NEAR Intents recovers. Your transaction is tracked for automatic recovery. Do not retry.",
    );
    expect(settlementPendingPlain.code).toBe("SETTLEMENT_PENDING");
    expect(settlementPendingPlain.stage).toBe("vault");
    expect(settlementPendingPlain.message.toLowerCase()).not.toContain("no funds were moved");

    const settlementUnavailablePlain = formatUserError(
      "NEAR Intents private settlement is temporarily unavailable. No funds were moved. Please try again shortly.",
    );
    expect(settlementUnavailablePlain.stage).toBe("vault");

    const insuff = formatUserError(new Error("Insufficient private USDC balance"));
    expect(insuff.code).toBe("INSUFFICIENT_BALANCE");
    expect(insuff.stage).toBe("vault");

    const dex = formatUserError(new Error("NO_ROUTES_FOUND: price impact exceeded slippage"));
    expect(dex.code).toBe("DEX_ROUTE_UNAVAILABLE");
    expect(dex.stage).toBe("dex");

    const floatErr = formatUserError(new Error("INSUFFICIENT_SOLVER_FLOAT on solana"));
    expect(floatErr.code).toBe("FLOAT_REBALANCING");
    expect(floatErr.stage).toBe("solver");

    const timeout = formatUserError(new Error("Solana tx 5xyz confirm timeout"));
    expect(timeout.code).toBe("CHAIN_TIMEOUT");
    expect(timeout.stage).toBe("dex");

    const netErr = formatUserError(new TypeError("Failed to fetch"));
    expect(netErr.code).toBe("NETWORK_ERROR");
    expect(netErr.message).toContain("No funds were moved.");

    const noDown = formatUserError("Alert: 1Click is down");
    expect(noDown.message.toLowerCase()).not.toContain("1click is down");
    expect(noDown.message.toLowerCase()).toContain("temporarily unavailable");

    const rawFallback = formatUserError('Unexpected upstream {"error":"Boom","correlationId":"secret_cid"}\n    at fn (app.js:1:1)');
    expect(rawFallback.message).not.toContain("{");
    expect(rawFallback.message).not.toContain("correlationId");
    expect(rawFallback.message).not.toContain("app.js");
  });

  it("VisualFillStepper stays on the form between trades: every stop by name, in the order the money goes, and the option under it", () => {
    const at = (selling: boolean) =>
      renderToStaticMarkup(
        createElement(
          VisualFillStepper,
          {
            idle: true,
            selling,
            running: false,
            error: "Balance did not load",
            steps: [],
            lastExec: null,
            chainMeta: { label: "Solana", short: "SOL", icon: "/chains/sol.png" },
            dexLabel: "Jupiter",
            dexLogo: "/logos/jupiter.jpg",
            onInspectInPoc: () => {},
          },
          "OPTION",
        ),
      );
    const names = (html: string) => [...html.matchAll(/mvp-hop-lbl">([^<]+)</g)].map((m) => m[1]);
    expect(names(at(false))).toEqual(["Private cash", "Solver", "Jupiter", "New wallet"]);
    expect(names(at(true))).toEqual(["Wallet", "Jupiter", "Solver", "Private cash"]);
    expect(at(false)).toContain("OPTION");
    expect(at(false)).not.toMatch(/failed|role="(?:alert|status)"/);
  });

  it("VisualFillStepper attributes errorStage='vault' to Private Vault (NOT Solver), and accurately highlights solver/dex/wallet hops", () => {
    const baseProps = {
      running: false,
      error: "NEAR Intents private settlement is temporarily unavailable. No funds were moved. Please try again shortly.",
      // 1 step (derive-w) previously caused activeHop=1 and falsely highlighted Solver in red!
      steps: [{ step: "derive-w", label: "Derived fresh wallet", ms: 2, detail: "addr" }],
      lastExec: null,
      chainMeta: { label: "Solana", short: "SOL", icon: "/chains/sol.png" },
      dexLabel: "Jupiter",
      dexLogo: "/logos/jupiter.jpg",
      onInspectInPoc: () => {},
    };

    const vaultHtml = renderToStaticMarkup(
      createElement(VisualFillStepper, { ...baseProps, errorStage: "vault" }),
    );
    expect(vaultHtml).toMatch(/data-hop="vault"[^>]*class="mvp-hop\s+failed"/);
    expect(vaultHtml).not.toMatch(/data-hop="solver"[^>]*failed/);

    const solverHtml = renderToStaticMarkup(
      createElement(VisualFillStepper, { ...baseProps, errorStage: "solver" }),
    );
    expect(solverHtml).toMatch(/data-hop="solver"[^>]*failed/);
    expect(solverHtml).not.toMatch(/data-hop="vault"[^>]*failed/);

    const dexHtml = renderToStaticMarkup(
      createElement(VisualFillStepper, { ...baseProps, errorStage: "dex" }),
    );
    expect(dexHtml).toMatch(/data-hop="dex"[^>]*failed/);

    const walletHtml = renderToStaticMarkup(
      createElement(VisualFillStepper, { ...baseProps, errorStage: "wallet" }),
    );
    expect(walletHtml).toMatch(/data-hop="wallet"[^>]*failed/);
  });

  it("SettlementNotice renders null on ok/undefined and calm monochrome notice on unavailable, and SSE parser extracts settlementHealth", () => {
    expect(renderToStaticMarkup(createElement(SettlementNotice, { health: undefined }))).toBe("");
    expect(renderToStaticMarkup(createElement(SettlementNotice, { health: null }))).toBe("");
    expect(
      renderToStaticMarkup(
        createElement(SettlementNotice, {
          health: { status: "ok", reason: null, sinceMs: null, lastCheckedMs: 1_770_000_000_000 },
        }),
      ),
    ).toBe("");

    const unavailHtml = renderToStaticMarkup(
      createElement(SettlementNotice, {
        health: {
          status: "unavailable",
          reason: "NEAR Intents private settlement is temporarily unavailable.",
          sinceMs: 1_770_000_000_000,
          lastCheckedMs: 1_770_000_030_000,
        },
        variant: "terminal",
      }),
    );
    expect(unavailHtml).toContain('data-testid="settlement-notice"');
    expect(unavailHtml).toContain(SETTLEMENT_NOTICE_TEXT);
    expect(unavailHtml.toLowerCase()).not.toContain("1click is down");

    const parsed = parseTokenStreamPayload({
      priceUsd: 0.5,
      settlementHealth: {
        status: "unavailable",
        reason: "NEAR Intents private settlement is temporarily unavailable.",
        sinceMs: 1_770_000_000_000,
        lastCheckedMs: 1_770_000_030_000,
      },
    });
    expect(parsed?.settlementHealth?.status).toBe("unavailable");
  });

  it("TradeTicketPanel renders partial-fill / multi-wallet error progress intact without double-formatting", () => {
    const partialMsg =
      "Sold 1/3 wallets (+$4.20 credited); next wallet failed: No liquid DEX route available at this size or slippage. Try a smaller amount or higher slippage.";
    const tok = {
      chain: "solana" as const,
      address: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
      symbol: "JUP",
      name: "Jupiter",
      decimals: 6,
      priceUsd: 0.5,
      liquidityUsd: 1_000_000,
      vol24hUsd: 250_000,
      venue: "Jupiter",
    };
    const html = renderToStaticMarkup(
      createElement(TradeTicketPanel, {
        token: tok,
        catalog: [tok],
        insights: null,
        farUsdc: 5,
        maxSwapUsd: 5,
        usdInput: "1.00",
        onUsdInputChange: () => {},
        execMode: "direct",
        onExecModeChange: () => {},
        slippageBps: 300,
        onSlippageBpsChange: () => {},
        running: false,
        busySellId: null,
        error: partialMsg,
        errorStage: "dex",
        lastExec: null,
        execChain: "solana",
        traceSteps: [{ step: "sell-prepare", label: "Sell prepared", ms: 20 }],
        positions: [],
        onBuy: () => {},
        onSellGroup: () => {},
        onOpenShareGroup: () => {},
        onInspectInPoc: () => {},
      }),
    );
    expect(html).toContain("Sold 1/3 wallets (+$4.20 credited); next wallet failed: No liquid DEX route available at this size or slippage.");
  });
});
