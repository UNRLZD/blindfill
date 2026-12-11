import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AttestationReport } from "@unrlzd/blindfill";
import {
  PINNED_TDX_COMPOSE_HASH,
  PINNED_TDX_MRTD,
  evaluateLiveAttestation,
  executeStealthSplitBuy,
  getOrCreateBrowserDemoSeed,
  hexToBytes,
  normalizeCandles,
  normalizeTickers,
  resolveDemoLoginSession,
  SOLVER_URL,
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
import { ZeroCustodyInspector } from "./components/ZeroCustodyInspector.js";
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
  } as const;
  const canonical = `near:${chainAddresses.near}|solana:${chainAddresses.solana}|base:${chainAddresses.base}|robinhood:${chainAddresses.robinhood}`;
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
    expect(html).toContain("Live Sealed Enclave");
    expect(html).toContain("Intel TDX · MRTD &amp; report_data bound");
    expect(html).toContain(validReport.measurementSha384!);
    expect(html).toContain(validReport.composeHash!);
    expect(html).toContain(validReport.appId!);
    expect(html).toContain("Bound · pinned MRTD, compose hash, enclave app_cert, solverFarId + 4 chain floats");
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
    expect(phase1Html).toContain("Solver did not return a pinned Intel TDX attestation report.");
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
    expect(html).toContain("Attested Intel TDX Enclave (Phala dstack) + 1Click HTTP (~3.5-4.8 s)");
    expect(html).toContain("Direct Solver Bus WS (targets 0.76-2.25 s) + Multi-Solver Depth");
    expect(html).toContain(
      "Targets 0.76-2.25 s across Base, Robinhood, and Solana (~0.2-0.4 s direct WS finality + measured chain fills)",
    );
    expect(html).toContain("Live: Sealed Enclave");
    expect(html).toContain("Sealed Enclave (Verified)");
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

    const agentVerify = buildAgentCliSnippet({
      target: "agent",
      scope: "verify",
      inviteCode: code,
      disposableRootHex: root,
    });
    expect(agentVerify).toContain("Clone https://github.com/UNRLZD/blindfill, run pnpm install && pnpm build, then run:");
    expect(agentVerify).toContain(`pnpm --silent try -- --code=${code} --dry --json`);
    expect(agentVerify).toContain(
      "Confirm the sealed enclave quote and live HTTPS certificate match on solver.unrealized.trade, verify a real $1 mainnet quote with $0 spent, and report the output.",
    );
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
    expect(agentTrade).toContain(`BLINDFILL_DEMO_ROOT=${root} pnpm --silent try -- --code=${code} --json`);
    expect(agentTrade).toContain(
      "Verify the sealed enclave quote and live HTTPS certificate match on solver.unrealized.trade, run a $1 private mainnet buy and reverse sell back to private USDC on this disposable $10 demo session, and share the explorer links.",
    );
    expect(agentTrade).not.toContain("Intel TDX");
    expect(agentTrade).not.toContain("--dry");
    expect(agentTrade).not.toContain("—");

    const cliVerify = buildAgentCliSnippet({
      target: "cli",
      scope: "verify",
      inviteCode: code,
      disposableRootHex: root,
    });
    expect(cliVerify).toBe(
      [
        "git clone https://github.com/UNRLZD/blindfill.git && cd blindfill",
        "pnpm install && pnpm build",
        `pnpm --silent try -- --code=${code} --dry --json`,
      ].join("\n"),
    );
    expect(cliVerify).not.toContain("BLINDFILL_DEMO_ROOT");
    expect(cliVerify).not.toContain(root);

    const cliTrade = buildAgentCliSnippet({
      target: "cli",
      scope: "trade",
      inviteCode: code,
      disposableRootHex: root,
    });
    expect(cliTrade).toBe(
      [
        "git clone https://github.com/UNRLZD/blindfill.git && cd blindfill",
        "pnpm install && pnpm build",
        `BLINDFILL_DEMO_ROOT=${root} pnpm --silent try -- --code=${code} --json`,
      ].join("\n"),
    );

    // Masked visual rendering hides live secrets while preserving copyable unmasked snippets
    const maskedTrade = buildAgentCliSnippet({
      target: "cli",
      scope: "trade",
      inviteCode: code,
      disposableRootHex: root,
      maskSecrets: true,
    });
    expect(maskedTrade).toContain(`BLINDFILL_DEMO_ROOT=${MASKED_SECRET_VALUE}`);
    expect(maskedTrade).toContain(`--code=${MASKED_SECRET_VALUE}`);
    expect(maskedTrade).not.toContain(root);
    expect(maskedTrade).not.toContain(code);

    const maskedVerify = buildAgentCliSnippet({
      target: "agent",
      scope: "verify",
      inviteCode: code,
      disposableRootHex: root,
      maskSecrets: true,
    });
    expect(maskedVerify).toContain(`--code=${MASKED_SECRET_VALUE} --dry --json`);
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
    expect(mvpSrc).toContain('solverLabel: "Sealed Enclave"');
    expect(mvpSrc).toContain('valueText: "Sealed Enclave (Verified)"');
    expect(mvpSrc).toContain("Pinned sealed enclave quote & HTTPS cert verified locally.");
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
});
