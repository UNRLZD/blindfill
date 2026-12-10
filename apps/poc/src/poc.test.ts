import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { executeStealthSplitBuy, hexToBytes, normalizeCandles, normalizeTickers, SOLVER_URL } from "./api.js";
import { NEAR_DOTS_GEOMETRY, parseNearDotsSvg } from "./components/nearDotsGeometry.js";
import {
  buildNearDevelopDots,
  evaluateNearDevelopDot,
  generateEnclaveRingGeometry,
  generateLinkBreakerLayout,
  generateLinkBreakerWalletCenters,
  sampleHalftoneDot,
} from "./components/UnrlzdDotArt.js";

describe("BlindFill POC app", () => {
  it("converts disposable root hex cleanly and targets ct-api solver", () => {
    expect(hexToBytes("0102ff")).toEqual(new Uint8Array([1, 2, 255]));
    expect(SOLVER_URL).toBe("https://ct-api.unrealized.trade");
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
});
