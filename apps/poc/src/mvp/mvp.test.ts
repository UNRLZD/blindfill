import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  aggregateCandles,
  applySellFillToPosition,
  computeSellSliceRaw,
  deriveImportedBrowserDemoSeed,
  getOrCreateBrowserDemoSeed,
  logoProxyUrl,
  normalizeTokenInsights,
  parseSessionRecoveryKey,
  parseTokenStreamPayload,
  persistBrowserDemoSeed,
  resolveDemoLoginSession,
  type CatalogToken,
  type PositionRecord,
} from "../api.js";
import {
  CHAIN_META as FEED_CHAIN_META,
  resolveExactDexName,
  resolveStepperDexLabel,
} from "../components/TokenFeedRail.js";
import { SELL_PCT_PRESETS } from "./TradeTicketPanel.js";
import {
  DRAW_TOOLS,
  FIB_LEVELS,
  activeToolHint,
  measureLabel,
  nextMagnet,
  toolById,
} from "./chartDraw/tools.js";
import { denormalizeSavedPoint, normalizeSavedPoint } from "./chartDraw/useDrawings.js";
import {
  candleIndexFor,
  extractUserFills,
  groupFillsByCandle,
  tfDurationMs,
} from "./chartMarkers/markers.js";
import {
  CHAIN_META,
  computePositionPnl,
  getBuyPresets,
  heatAlpha,
  normalizeLinkedCandles,
  resolveSecuritySummary,
} from "./format.js";
import {
  HALFTONE_CORNER_MAX_OPACITY,
  PAPER_RGB,
  buildHalftoneCornerField,
  buildPrivacyShieldField,
  buildVeilBridgeField,
} from "./dotArt/ConfidentialDotArt.js";
import { LOGO } from "./share/card.js";
import { CREW, MEMES, defaultMeme, mapSrc, pickLabel, thumbSrc } from "./share/cast.js";
import { decodeMap, placeFigure } from "./share/plate.js";

describe("UNRLZD Confidential Trenches MVP", () => {
  it("normalizes /v1/token-insights payloads cleanly across complete and partial shapes", () => {
    const out = normalizeTokenInsights({
      changes: { m5: 3.48, h1: -6.01, h4: -14.44, h24: 589 },
      activity24h: {
        buys: 7499,
        sells: 5427,
        buyVolUsd: 486000,
        sellVolUsd: 459000,
        buyers: 3252,
        sellers: 2613,
      },
      security: {
        passedCount: 3,
        watchCount: 2,
        checks: [
          { id: "mint", label: "Mint authority revoked", status: "pass", detail: "Immutable supply" },
          { id: "top10", label: "Top 10 concentration", status: "watch", detail: "24.8% held by top 10" },
        ],
      },
      socials: {
        website: "https://example.org",
        twitter: "https://x.com/unrlzd",
        telegram: "javascript:alert(1)",
        explorerUrl: "https://solscan.io/token/JUP",
      },
      recentTrades: [
        {
          id: "t1",
          side: "buy",
          priceUsd: 0.21,
          amountUsd: 420.5,
          tokenAmount: 2002.38,
          maker: "7f3a9c111111111111111111",
          timeMs: 1_750_000_000_000,
          txUrl: "https://solscan.io/tx/abc",
        },
        {
          id: "t2",
          side: "sell",
          priceUsd: 0.205,
          amountUsd: 150,
          tokenAmount: 731.7,
          maker: "9b1a22222222222222222222",
          timeMs: 1_750_000_060,
        },
      ],
      holders: 1284,
      createdAtMs: 1_740_000_000,
    });

    expect(out).not.toBeNull();
    expect(out!.changes).toEqual({ m5: 3.48, h1: -6.01, h4: -14.44, h24: 589 });
    expect(out!.activity24h.buys).toBe(7499);
    expect(out!.security.passedCount).toBe(3);
    expect(out!.security.watchCount).toBe(2);
    expect(out!.security.checks).toHaveLength(2);
    expect(out!.socials.telegram).toBeNull();
    expect(out!.socials.website).toBe("https://example.org");
    expect(out!.recentTrades[0]!.id).toBe("t2");
    expect(out!.recentTrades[0]!.timeMs).toBe(1_750_000_060_000);
    expect(out!.createdAtMs).toBe(1_740_000_000_000);
  });

  it("aggregates 1H candles into 4H OHLCV buckets accurately", () => {
    const bars = [
      { t: 14_400, o: 1.0, h: 1.4, l: 0.9, c: 1.2, v: 100 },
      { t: 18_000, o: 1.2, h: 1.8, l: 1.1, c: 1.6, v: 250 },
      { t: 28_800, o: 1.6, h: 1.7, l: 1.5, c: 1.55, v: 90 },
    ];
    expect(aggregateCandles(bars, 14_400)).toEqual([
      { t: 14_400, o: 1.0, h: 1.8, l: 0.9, c: 1.6, v: 350 },
      { t: 28_800, o: 1.6, h: 1.7, l: 1.5, c: 1.55, v: 90 },
    ]);
  });

  it("handles partial sells (10/20/50/75/100%) with exact BigInt remaining balance and cumulative PnL", () => {
    const catalog: CatalogToken[] = [
      {
        chain: "solana",
        address: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
        symbol: "JUP",
        name: "Jupiter",
        decimals: 6,
        priceUsd: 0.25,
        liquidityUsd: 3_000_000,
        vol24hUsd: 2_500_000,
        mcapUsd: 650_000_000,
        venue: "Jupiter",
      },
    ];
    const openPos: PositionRecord = {
      id: "p1",
      chain: "solana",
      tokenAddress: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
      tokenSymbol: "JUP",
      decimals: 6,
      walletIndex: 0,
      walletAddressW: "7f3a9c000000000000000000",
      walletPublicKeyW: "pub",
      amountRaw: "10000000", // 10 JUP bought at $0.20 ($2.00)
      initialAmountRaw: "10000000",
      usdSpent: 2.0,
      initialUsdSpent: 2.0,
      buyTxHash: "tx1",
      buyExplorerUrl: "https://solscan.io/tx/tx1",
      solverChainAddress: "solver",
      buyMs: 2400,
      sold: false,
      realizedUsd: 0,
    };

    // 50% partial sell
    const slice50 = computeSellSliceRaw(openPos.amountRaw, 50);
    expect(slice50.sellRaw).toBe(5_000_000n);
    expect(slice50.remainingRaw).toBe(5_000_000n);
    expect(slice50.isFull).toBe(false);

    const after50 = applySellFillToPosition(openPos, 50, {
      txHash: "tx-s1",
      explorerUrl: "https://solscan.io/tx/tx-s1",
      settlementMs: 1600,
      creditedUsd: 1.25,
    });
    expect(after50.isFull).toBe(false);
    expect(after50.updated.sold).toBe(false);
    expect(after50.updated.amountRaw).toBe("5000000");
    expect(after50.updated.usdSpent).toBeCloseTo(1.0, 5);
    expect(after50.updated.realizedUsd).toBeCloseTo(1.25, 5);

    const openPnl = computePositionPnl(after50.updated, catalog, {
      "solana:jupyiwryjfskupiha7hker8vutaefosybkedznsdvcn": 99.0,
    });
    expect(openPnl.hasLivePrice).toBe(true);
    expect(openPnl.markPriceUsd).toBeCloseTo(0.25, 4);
    expect(openPnl.tokenQty).toBeCloseTo(5, 4);
    expect(openPnl.valueUsd).toBeCloseTo(1.25, 4);
    expect(openPnl.pnlUsd).toBeCloseTo(0.25, 4);
    expect(openPnl.pnlPct).toBeCloseTo(25, 4);

    // Off-catalog token uses extraPrices when provided, and reports hasLivePrice: false + null markPriceUsd when unavailable
    const offCatalogPnl = computePositionPnl(after50.updated, [], {
      "solana:jupyiwryjfskupiha7hker8vutaefosybkedznsdvcn": 0.3,
    });
    expect(offCatalogPnl.hasLivePrice).toBe(true);
    expect(offCatalogPnl.markPriceUsd).toBeCloseTo(0.3, 4);
    expect(offCatalogPnl.valueUsd).toBeCloseTo(1.5, 4);
    expect(offCatalogPnl.pnlUsd).toBeCloseTo(0.5, 4);
    expect(offCatalogPnl.pnlPct).toBeCloseTo(50, 4);

    const unpricedPnl = computePositionPnl(after50.updated, []);
    expect(unpricedPnl.hasLivePrice).toBe(false);
    expect(unpricedPnl.markPriceUsd).toBeNull();
    expect(unpricedPnl.pnlUsd).toBe(0);
    expect(unpricedPnl.pnlPct).toBe(0);

    // Sell remaining 100%
    const afterClose = applySellFillToPosition(after50.updated, 100, {
      txHash: "tx-s2",
      explorerUrl: "https://solscan.io/tx/tx-s2",
      settlementMs: 1400,
      creditedUsd: 1.35,
    });
    expect(afterClose.isFull).toBe(true);
    expect(afterClose.updated.sold).toBe(true);
    expect(afterClose.updated.amountRaw).toBe("0");
    expect(afterClose.updated.creditedUsd).toBeCloseTo(2.6, 5);

    const closedPnl = computePositionPnl(afterClose.updated, catalog);
    expect(closedPnl.costUsd).toBeCloseTo(2.0, 4);
    expect(closedPnl.valueUsd).toBeCloseTo(2.6, 4);
    expect(closedPnl.pnlUsd).toBeCloseTo(0.6, 4);
    expect(closedPnl.pnlPct).toBeCloseTo(30, 4);

    const sec = resolveSecuritySummary(catalog[0]!, null);
    expect(sec.passedCount).toBeGreaterThanOrEqual(3);
    expect(heatAlpha(120)).toBe(0.55);
  });

  it("decodes UNRLZD Direction A share-card dot maps and aligns the figure on the 9px lattice", () => {
    const rgba = new Uint8Array([
      0, 128, 128, 255, // outside
      165, 140, 116, 255, // inside with offset
      240, 128, 128, 255, // full coverage
      15, 128, 128, 255, // edge zero coverage
    ]);
    const map = decodeMap(rgba, 2, 2);
    expect(map).not.toBeNull();
    expect(map!.cover[0]).toBe(-1);
    expect(map!.cover[2]).toBe(1);

    const plate = placeFigure({
      w: 640,
      h: 360,
      cx: 476,
      figure: { ...map!, bleed: "rb", pitch: 3.6 },
    });
    expect(plate.figBox).not.toBeNull();
    expect(plate.cols).toBeGreaterThan(100);
    expect(plate.rows).toBeGreaterThan(80);
  });

  it("parses SSE stream payloads, enforces 4 sell presets, crops wordmark without '$', and builds logo proxy URL", () => {
    expect(SELL_PCT_PRESETS).toEqual([25, 50, 75, 100]);
    expect(LOGO.sx).toBe(44);
    expect(logoProxyUrl("https://cdn.example.com/tok.png")).toContain("/api/logo-proxy?url=");

    const ev = parseTokenStreamPayload({
      candle: { t: 1_750_000_000, o: 1.1, h: 1.3, l: 1.0, c: 1.25, v: 500 },
      priceUsd: 1.25,
      trades: [
        { txHash: "0xabc", side: "buy", priceUsd: 1.25, amountUsd: 250, tokenAmount: 200, maker: "0x1", timeMs: 1_750_000_005_000 },
      ],
    });
    expect(ev).not.toBeNull();
    expect(ev!.candle?.c).toBe(1.25);
    expect(ev!.priceUsd).toBe(1.25);
    expect(ev!.trades).toHaveLength(1);
  });

  it("generates and persists a browser-only demo seed keyed by invite SHA-256 and slices exact 25% sells", async () => {
    const storeMap = new Map<string, string>();
    const mockStorage = {
      getItem: (k: string) => storeMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storeMap.set(k, v);
      },
    };

    const s1 = await getOrCreateBrowserDemoSeed("  FOUNDER-2026  ", mockStorage);
    expect(s1.storageKey).toMatch(/^bf_demo_root_v2:[0-9a-f]{64}$/);
    expect(s1.rootHex).toMatch(/^[0-9a-f]{64}$/);
    expect(s1.farAccountId.length).toBeGreaterThan(10);

    // Trimmed same invite code reloads exact same browser-local root & farAccountId
    const s2 = await getOrCreateBrowserDemoSeed("FOUNDER-2026", mockStorage);
    expect(s2).toEqual(s1);

    // Different invite code derives a distinct local seed
    const s3 = await getOrCreateBrowserDemoSeed("INVESTOR-99", mockStorage);
    expect(s3.storageKey).not.toBe(s1.storageKey);
    expect(s3.rootHex).not.toBe(s1.rootHex);
    expect(s3.farAccountId).not.toBe(s1.farAccountId);

    // Exact 25% sell slice check
    const slice25 = computeSellSliceRaw("100000000", 25);
    expect(slice25.sellRaw).toBe(25_000_000n);
    expect(slice25.remainingRaw).toBe(75_000_000n);
    expect(slice25.effectivePct).toBe(25);
    expect(slice25.isFull).toBe(false);
  });

  it("reuses same-tab memory seed on quota failure and rejects boundFarAccountId mismatch in browser-only mode", async () => {
    const quotaStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    const m1 = await getOrCreateBrowserDemoSeed("INCOGNITO-INVITE", quotaStorage);
    const m2 = await getOrCreateBrowserDemoSeed("  INCOGNITO-INVITE ", quotaStorage);
    expect(m2).toEqual(m1);

    const baseResp = {
      sessionToken: "tok",
      inviteId: "inv",
      disposableRootHex: "",
      farAccountId: m1.farAccountId,
      budgetCapUsd: 10,
      maxSwapUsd: 2,
      remainingUsd: 4,
    };

    // Matching browser-only session populates local rootHex
    const ok = resolveDemoLoginSession(baseResp, m1);
    expect(ok.disposableRootHex).toBe(m1.rootHex);
    expect(ok.farAccountId).toBe(m1.farAccountId);

    // Mismatched boundFarAccountId throws clear human error
    expect(() =>
      resolveDemoLoginSession({ ...baseResp, boundFarAccountId: "0xotherbrowser0000" }, m1),
    ).toThrow(/already linked to a different browser session/i);

    // Mismatched farAccountId in browser-only mode also throws
    expect(() =>
      resolveDemoLoginSession({ ...baseResp, farAccountId: "0xotherbrowser0000" }, m1),
    ).toThrow(/already linked to a different browser session/i);

    // Legacy funded invite returning non-empty 64-hex or 128-hex (64-byte expanded) server disposableRootHex is preserved seamlessly
    const legacyRoot64 = "aa".repeat(32);
    const legacy64 = resolveDemoLoginSession(
      { ...baseResp, disposableRootHex: legacyRoot64, farAccountId: "0xlegacyfunded" },
      m1,
    );
    expect(legacy64.disposableRootHex).toBe(legacyRoot64);
    expect(legacy64.farAccountId).toBe("0xlegacyfunded");

    const legacyRoot128 = "bb".repeat(64);
    const legacy128 = resolveDemoLoginSession(
      { ...baseResp, disposableRootHex: legacyRoot128, farAccountId: "0xlegacyexpanded" },
      m1,
    );
    expect(legacy128.disposableRootHex).toBe(legacyRoot128);
    expect(legacy128.farAccountId).toBe("0xlegacyexpanded");

    // Cross-browser recovery key import: accepts raw 64-hex & Recovery Kit JSON, reproduces identical farAccountId
    expect(parseSessionRecoveryKey(`0x${m1.rootHex.toUpperCase()}`)).toBe(m1.rootHex);
    expect(parseSessionRecoveryKey(JSON.stringify({ rootHex: m1.rootHex }))).toBe(m1.rootHex);
    expect(parseSessionRecoveryKey("invalid")).toBeNull();
    const imported = await deriveImportedBrowserDemoSeed("CODE-ALPHA", JSON.stringify({ rootHex: m1.rootHex }));
    expect(imported.farAccountId).toBe(m1.farAccountId);
    const mem2 = new Map<string, string>();
    const s2 = {
      getItem: (k: string) => mem2.get(k) ?? null,
      setItem: (k: string, v: string) => void mem2.set(k, v),
    };
    persistBrowserDemoSeed(imported, s2);
    const reloaded = await getOrCreateBrowserDemoSeed("CODE-ALPHA", s2);
    expect(reloaded.farAccountId).toBe(m1.farAccountId);
  });

  it("links candles continuously, drops quiet zero-volume flat historical bars, and uses /chains/sol.png", () => {
    expect(CHAIN_META.solana.icon).toBe("/chains/sol.png");

    const raw = [
      { t: 1000, o: 0.00045, h: 0.00047, l: 0.00044, c: 0.00046, v: 120 },
      // Quiet zero-volume flat bar at prev close -> dropped
      { t: 1300, o: 0.00046, h: 0.00046, l: 0.00046, c: 0.00046, v: 0 },
      // Next active bar with gapped open 0.00048 -> chained open to 0.00046, low extended to 0.00046
      { t: 1600, o: 0.00048, h: 0.00050, l: 0.00047, c: 0.00049, v: 340 },
    ];
    const linked = normalizeLinkedCandles(raw, 1);
    expect(linked).toHaveLength(2);
    expect(linked[0]!.close).toBeCloseTo(0.00046, 8);
    expect(linked[1]!.open).toBeCloseTo(0.00046, 8);
    expect(linked[1]!.low).toBeCloseTo(0.00046, 8);
    expect(linked[1]!.high).toBeCloseTo(0.00050, 8);
    expect(linked[1]!.close).toBeCloseTo(0.00049, 8);
  });

  it("builds bespoke UNRLZD ConfidentialDotArt fields with deterministic bounds and keeps Direction A cast paths intact", () => {
    expect(PAPER_RGB).toBe("244,244,242");
    expect(HALFTONE_CORNER_MAX_OPACITY).toBe(0.14);

    // DotPrivacyShield: deterministic geometry & bounds across 36/44/48/72px sizes
    const shield36 = buildPrivacyShieldField(36, 0.9);
    const shield48 = buildPrivacyShieldField(48, 1);
    const shield72 = buildPrivacyShieldField(72, 1);
    expect(shield36.length).toBeGreaterThanOrEqual(35);
    expect(shield48.length).toBeGreaterThan(shield36.length);
    expect(shield72.length).toBeGreaterThan(shield48.length);
    expect(buildPrivacyShieldField(48, 1)).toEqual(shield48);

    for (const d of shield48) {
      expect(d.x).toBeGreaterThan(0);
      expect(d.x).toBeLessThan(48);
      expect(d.y).toBeGreaterThan(0);
      expect(d.y).toBeLessThan(48);
      expect(d.r).toBeGreaterThan(0);
      expect(d.alpha).toBeGreaterThan(0);
      expect(d.alpha).toBeLessThanOrEqual(1);
    }
    expect(shield48.some((d) => d.kind === "core")).toBe(true);
    expect(shield48.some((d) => d.kind === "iris")).toBe(true);
    expect(shield48.some((d) => d.kind === "shield")).toBe(true);

    // DotVeilBridge: proves clean severance gap between left trace, central veil, and right trace
    const veil = buildVeilBridgeField(60, 44);
    const leftDots = veil.filter((d) => d.group === "left-trace");
    const veilDots = veil.filter((d) => d.group === "veil");
    const rightDots = veil.filter((d) => d.group === "right-trace");
    expect(leftDots.length).toBeGreaterThanOrEqual(3);
    expect(veilDots.length).toBeGreaterThanOrEqual(15);
    expect(rightDots.length).toBeGreaterThanOrEqual(3);

    const maxLeftX = Math.max(...leftDots.map((d) => d.x));
    const minVeilX = Math.min(...veilDots.map((d) => d.x));
    const maxVeilX = Math.max(...veilDots.map((d) => d.x));
    const minRightX = Math.min(...rightDots.map((d) => d.x));
    expect(minVeilX - maxLeftX).toBeGreaterThan(5);
    expect(minRightX - maxVeilX).toBeGreaterThan(5);

    for (const d of veil) {
      expect(d.x).toBeGreaterThan(0);
      expect(d.x).toBeLessThan(60);
      expect(d.y).toBeGreaterThan(0);
      expect(d.y).toBeLessThan(44);
      expect(d.r).toBeGreaterThan(0);
      expect(d.alpha).toBeGreaterThan(0);
      expect(d.alpha).toBeLessThanOrEqual(1);
    }

    // HalftoneCorner: strictly capped at <= 0.14 opacity
    const corner = buildHalftoneCornerField(16, 10, 8);
    expect(corner.length).toBeGreaterThan(20);
    for (const d of corner) {
      expect(d.r).toBeGreaterThan(0);
      expect(d.alpha).toBeGreaterThan(0);
      expect(d.alpha).toBeLessThanOrEqual(0.14);
    }

    // Verify ZERO loot-crate references remain anywhere in apps/poc/src/mvp
    const mvpDir = dirname(fileURLToPath(import.meta.url));
    const collectFiles = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) out.push(...collectFiles(full));
        else if (/\.(ts|tsx|css)$/.test(entry)) out.push(full);
      }
      return out;
    };
    const bannedPattern = new RegExp(["cube" + "Dots", "Dot" + "Vault"].join("|"));
    for (const f of collectFiles(mvpDir)) {
      const content = readFileSync(f, "utf8");
      expect(bannedPattern.test(content), `Found banned crate symbol in ${f}`).toBe(false);
    }

    // Direction A Share Card cast paths remain completely intact
    expect(MEMES).toHaveLength(16);
    expect(CREW).toHaveLength(12);
    expect(defaultMeme(42)).toBe("m01");
    expect(defaultMeme(-15)).toBe("m09");
    expect(defaultMeme(0.2)).toBe("m16");
    expect(mapSrc("memes", "m01")).toBe("/share-art/memes/m01.png");
    expect(thumbSrc("anime", "a01")).toBe("/share-art/anime/a01-thumb.png");
    expect(pickLabel("memes", "m01")).toBe("Gigachad");
    expect(pickLabel("anime", "a01")).toBe("Vesper · Perfect entry");
    expect(LOGO.src).toBe("/share-art/logo/wordmark-small-p4-1x.svg");
  });

  it("extracts buy and partial/full sell chart markers, clusters per candle, and computes flagship draw tool helpers", () => {
    const jup: CatalogToken = {
      chain: "solana",
      address: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
      symbol: "JUP",
      name: "Jupiter",
      decimals: 6,
      priceUsd: 0.215,
      liquidityUsd: 3_000_000,
      vol24hUsd: 2_500_000,
      mcapUsd: 650_000_000,
      venue: "Jupiter",
    };
    const baseTs = 1_750_000_000_000;
    const bars = Array.from({ length: 10 }, (_, i) => ({
      timestamp: baseTs + i * 900_000,
      open: 0.2 + i * 0.002,
      high: 0.205 + i * 0.002,
      low: 0.198 + i * 0.002,
      close: 0.202 + i * 0.002,
      volume: 1000 + i * 100,
    }));

    const posA: PositionRecord = {
      id: "pA",
      chain: "solana",
      tokenAddress: jup.address,
      tokenSymbol: "JUP",
      decimals: 6,
      walletIndex: 0,
      walletAddressW: "9FfM111111111111111177sp",
      walletPublicKeyW: "pubA",
      amountRaw: "2500000", // 2.5 remaining after 50% partial sell
      initialAmountRaw: "5000000", // 5 JUP bought at $0.20 = $1.00
      usdSpent: 0.5,
      initialUsdSpent: 1.0,
      buyTxHash: "buyA",
      buyExplorerUrl: "https://solscan.io/tx/buyA",
      solverChainAddress: "solver",
      buyMs: 1800,
      openedAtMs: baseTs + 2 * 900_000 + 30_000,
      sold: false,
      sellTxHash: "sellA",
      sellExplorerUrl: "https://solscan.io/tx/sellA",
      sellMs: 1400,
      creditedUsd: 0.55,
      realizedUsd: 0.55,
    };
    const posB: PositionRecord = {
      id: "pB",
      chain: "solana",
      tokenAddress: jup.address,
      tokenSymbol: "JUP",
      decimals: 6,
      walletIndex: 1,
      walletAddressW: "4KxZ222222222222222288ab",
      walletPublicKeyW: "pubB",
      amountRaw: "4850000",
      initialAmountRaw: "4850000",
      usdSpent: 1.0,
      initialUsdSpent: 1.0,
      buyTxHash: "buyB",
      buyExplorerUrl: "https://solscan.io/tx/buyB",
      solverChainAddress: "solver",
      buyMs: 1600,
      openedAtMs: baseTs + 2 * 900_000 + 120_000, // same candle as posA buy
      sold: false,
    };

    const sellMap = { sellA: baseTs + 6 * 900_000 + 60_000 };
    const fills = extractUserFills([posA, posB], jup, sellMap, baseTs + 9 * 900_000);
    expect(fills).toHaveLength(3);
    expect(fills.filter((f) => f.side === "buy")).toHaveLength(2);
    expect(fills.filter((f) => f.side === "sell")).toHaveLength(1);
    expect(fills.every((f) => f.approximateTime === false)).toBe(true);

    // Legacy restored position without openedAtMs or recorded sell timestamp marks approximateTime: true
    const legacyPos: PositionRecord = {
      ...posA,
      id: "pLegacy",
      openedAtMs: undefined,
      sellTxHash: "legacySellHash",
    };
    const legacyFills = extractUserFills([legacyPos], jup, {}, baseTs + 9 * 900_000);
    expect(legacyFills).toHaveLength(2);
    expect(legacyFills.every((f) => f.approximateTime === true)).toBe(true);

    // Price <-> MCap drawing normalization omits dataIndex and round-trips cleanly
    const supply = 2_700_000_000;
    const savedPt = normalizeSavedPoint({ timestamp: baseTs, dataIndex: 42, value: 0.2037 * supply }, supply);
    expect("dataIndex" in savedPt).toBe(false);
    expect(savedPt.timestamp).toBe(baseTs);
    expect(savedPt.value).toBeCloseTo(0.2037, 6);
    const restoredMc = denormalizeSavedPoint(savedPt, supply);
    expect("dataIndex" in restoredMc).toBe(false);
    expect(restoredMc.value).toBeCloseTo(0.2037 * supply, 2);

    const tfMs = tfDurationMs("15m");
    expect(tfMs).toBe(900_000);
    expect(candleIndexFor(bars.map((b) => b.timestamp), tfMs, baseTs + 6 * 900_000 + 60_000)).toBe(6);

    const clusters = groupFillsByCandle(fills, bars, tfMs);
    expect(clusters).toHaveLength(2);
    const buyCluster = clusters.find((c) => c.side === "buy")!;
    const sellCluster = clusters.find((c) => c.side === "sell")!;
    expect(buyCluster.index).toBe(2);
    expect(buyCluster.count).toBe(2);
    expect(buyCluster.totalUsd).toBeCloseTo(2.0, 4);
    expect(sellCluster.index).toBe(6);
    expect(sellCluster.count).toBe(1);
    expect(sellCluster.totalUsd).toBeCloseTo(0.55, 4);

    // Flagship drawing tools checks
    expect(DRAW_TOOLS).toHaveLength(13);
    expect(FIB_LEVELS).toEqual([0, 0.236, 0.382, 0.5, 0.618, 0.786, 1]);
    expect(nextMagnet("normal")).toBe("weak_magnet");
    expect(nextMagnet("weak_magnet")).toBe("strong_magnet");
    expect(nextMagnet("strong_magnet")).toBe("normal");
    expect(activeToolHint(toolById("trend")!)).toContain("Click 2 points to draw Trend line");
    const m = measureLabel(
      { value: 0.2, dataIndex: 10, timestamp: baseTs },
      { value: 0.24, dataIndex: 16, timestamp: baseTs + 6 * 900_000 },
      false,
    );
    expect(m).toContain("+20.00%");
    expect(m).toContain("6 bars");
    expect(m).toContain("1h 30m");
  });

  it("enforces 4-tier responsive MVP architecture (zero horizontal avatar rail, docked 2-col tablet landscape, sticky Buy/Sell up to 959px)", () => {
    const mvpDir = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(join(mvpDir, "../styles/mvp.css"), "utf8");
    const terminalSrc = readFileSync(join(mvpDir, "MvpTerminal.tsx"), "utf8");

    // Never turn collapsed left rail into a horizontal avatar strip
    expect(css).not.toMatch(/\.mvp-rail\.is-collapsed\s*\{[^}]*flex-direction:\s*row/);
    expect(css).not.toMatch(/\.mvp-rail-slim-list\s*\{[^}]*flex-direction:\s*row/);

    // 4-tier breakpoints present: 1280+ (252px/52px rail), <=1279 (2-col 336px ticket, rail hidden), <=959 (sticky bar), <=768 (phone)
    expect(css).toContain("grid-template-columns: 252px minmax(0, 1fr) 360px;");
    expect(css).toContain("grid-template-columns: 52px minmax(0, 1fr) 360px;");
    expect(css).toContain("@media (max-width: 1279px)");
    expect(css).toContain("grid-template-columns: minmax(0, 1fr) 336px;");
    expect(css).toContain("@media (max-width: 959px)");
    expect(css).toContain("@media (max-width: 768px)");

    // Interactive header token switcher wired to TokenPickerSheet
    expect(terminalSrc).toContain('data-testid="header-token-switcher-btn"');
    expect(terminalSrc).toContain("onClick={props.onOpenTokenPicker}");
  });

  it("derives dynamic buy presets from maxSwapUsd across <=2, >=3, and >=5 tiers and wires both POC and MVP tickets", () => {
    expect(getBuyPresets(2)).toEqual([
      { value: "0.50", label: "$0.50" },
      { value: "1.00", label: "$1.00" },
      { value: "1.50", label: "$1.50" },
      { value: "2.00", label: "$2.00" },
    ]);
    expect(getBuyPresets(3)).toEqual([
      { value: "0.50", label: "$0.50" },
      { value: "1.00", label: "$1.00" },
      { value: "2.00", label: "$2.00" },
      { value: "3.00", label: "$3.00" },
    ]);
    expect(getBuyPresets(5)).toEqual([
      { value: "1.00", label: "$1.00" },
      { value: "2.00", label: "$2.00" },
      { value: "3.00", label: "$3.00" },
      { value: "5.00", label: "$5.00" },
    ]);
    expect(getBuyPresets(10)).toEqual(getBuyPresets(5));
    expect(getBuyPresets(4)).toEqual(getBuyPresets(3));
    expect(getBuyPresets(1)).toEqual(getBuyPresets(2));
    expect(getBuyPresets(Number.NaN)).toEqual(getBuyPresets(2));

    const mvpDir = dirname(fileURLToPath(import.meta.url));
    const appSrc = readFileSync(join(mvpDir, "../App.tsx"), "utf8");
    const ticketSrc = readFileSync(join(mvpDir, "TradeTicketPanel.tsx"), "utf8");
    expect(appSrc).toContain("getBuyPresets(session.maxSwapUsd)");
    expect(ticketSrc).toContain("getBuyPresets(props.maxSwapUsd)");
    expect(appSrc).not.toContain("QUICK_AMOUNTS");
    expect(ticketSrc).not.toContain("BUY_PRESETS");
  });

  it("replaces bottom-right footer text with canonical UNRLZD monochrome links across MVP, POC, and DemoGate", async () => {
    const mvpDir = dirname(fileURLToPath(import.meta.url));
    const terminalSrc = readFileSync(join(mvpDir, "MvpTerminal.tsx"), "utf8");
    const appSrc = readFileSync(join(mvpDir, "../App.tsx"), "utf8");
    const gateSrc = readFileSync(join(mvpDir, "../components/DemoGate.tsx"), "utf8");
    const mvpCss = readFileSync(join(mvpDir, "../styles/mvp.css"), "utf8");
    const stylesCss = readFileSync(join(mvpDir, "../styles.css"), "utf8");
    const pocCss = readFileSync(join(mvpDir, "../styles/poc.css"), "utf8");

    const { UNRLZD_FOOTER_LINKS } = await import("../components/FooterLinks.js");
    expect(UNRLZD_FOOTER_LINKS).toEqual([
      { id: "docs", label: "Docs", href: "https://docs.unrealized.trade/blindfill/", external: true },
      { id: "twitter", label: "Twitter", href: "https://x.com/UNRLZDtrade", external: true },
      { id: "github", label: "GitHub", href: "https://github.com/UNRLZD/blindfill", external: true },
      { id: "litepaper", label: "Litepaper", href: "/blindfill-litepaper.pdf", external: true },
      { id: "contact", label: "Contact", href: "https://t.me/cudam321", external: true },
    ]);

    // MVP bottom bar: old Shield icon + Zero Custody string removed, canonical links mounted
    expect(terminalSrc).not.toContain("Zero Custody ·");
    expect(terminalSrc).not.toContain("mvp-ticker-right");
    expect(terminalSrc).not.toContain("<Shield");
    expect(terminalSrc).not.toMatch(/import\s*\{[^}]*\bShield\b[^}]*\}\s*from\s*"lucide-react"/);
    expect(terminalSrc).toContain('<FooterLinks className="mvp-footer-links"');

    // POC mode & DemoGate mount the same canonical links
    expect(appSrc).toContain('className="poc-footer-bar"');
    expect(appSrc).toContain('<FooterLinks className="poc-footer-links"');
    expect(gateSrc).toContain('<FooterLinks className="eg-footer-links"');

    // Styles: monochrome links, visible monochrome focus rings, mobile tap padding, desktop POC height
    expect(mvpCss).toContain(".mvp-footer-links");
    expect(mvpCss).not.toContain(".mvp-ticker-right");
    expect(mvpCss).toContain("outline: 1.5px solid rgba(244, 244, 242, 0.7);");
    expect(stylesCss).toContain(".poc-footer-bar");
    expect(stylesCss).toContain("height: calc(100dvh - var(--topbar-h) - var(--ticker-h));");
    expect(stylesCss).toContain("outline: 1.5px solid rgba(244, 244, 242, 0.7);");
    expect(stylesCss).toContain("min-height: 32px;");
    expect(pocCss).toContain(".eg-footer-links");
    expect(pocCss).toContain("outline: 1.5px solid rgba(244, 244, 242, 0.7);");
    expect(pocCss).toContain("min-height: 32px;");
  });

  it("resolves generic chain DEX placeholders to exact DEX names and removes Zero wallet link · Non-custodial under CTA", () => {
    expect(FEED_CHAIN_META.solana.dexName).toBe("Jupiter");
    expect(FEED_CHAIN_META.base.dexName).toBe("Aerodrome");
    expect(FEED_CHAIN_META.robinhood.dexName).toBe("Uniswap");
    expect(FEED_CHAIN_META.near.dexName).toBe("Rhea");

    expect(resolveExactDexName("robinhood", "Robinhood DEX")).toBe("Uniswap");
    expect(resolveExactDexName("base", "Base DEX")).toBe("Aerodrome");
    expect(resolveExactDexName("robinhood", "HOOD DEX")).toBe("Uniswap");
    expect(resolveExactDexName("near", "NEAR DEX")).toBe("Rhea");
    expect(resolveExactDexName("solana", "SOL DEX")).toBe("Jupiter");
    expect(resolveExactDexName("solana", "Solana DEX")).toBe("Jupiter");
    expect(resolveExactDexName("base", "BASE DEX")).toBe("Aerodrome");
    expect(resolveExactDexName("near", "DEX")).toBe("Rhea");
    expect(resolveExactDexName("robinhood", "")).toBe("Uniswap");
    expect(resolveExactDexName("robinhood", undefined)).toBe("Uniswap");

    expect(resolveExactDexName("robinhood", "Uniswap v3")).toBe("Uniswap v3");
    expect(resolveExactDexName("base", "Aerodrome")).toBe("Aerodrome");
    expect(resolveExactDexName("near", "Rhea 24-Venue")).toBe("Rhea 24-Venue");
    expect(resolveExactDexName("solana", "Jupiter")).toBe("Jupiter");

    expect(resolveStepperDexLabel("robinhood", "Robinhood DEX")).toBe("Uniswap");
    expect(resolveStepperDexLabel("robinhood", "Uniswap v3")).toBe("Uniswap v3");
    expect(resolveStepperDexLabel("base", "Base DEX")).toBe("Aerodrome");
    expect(resolveStepperDexLabel("near", "Rhea 24-Venue")).toBe("Rhea");
    expect(resolveStepperDexLabel("solana", "Pump.fun · Jupiter")).toBe("Jupiter");

    const claudeHoodSec = resolveSecuritySummary(
      {
        chain: "robinhood",
        address: "0x0000000000000000000000000000000000000001",
        symbol: "CLAWDE",
        name: "Clawde",
        decimals: 18,
        priceUsd: 0.01,
        liquidityUsd: 40_000,
        venue: "Robinhood DEX",
      },
      null,
    );
    expect(claudeHoodSec.checks[0]?.detail).toContain("pooled on Uniswap");

    const mvpDir = dirname(fileURLToPath(import.meta.url));
    const appSrc = readFileSync(join(mvpDir, "../App.tsx"), "utf8");
    const ticketSrc = readFileSync(join(mvpDir, "TradeTicketPanel.tsx"), "utf8");
    expect(appSrc).not.toContain("Zero wallet link · Non-custodial");
    expect(ticketSrc).not.toContain("Zero wallet link · Non-custodial");
    expect(appSrc.match(/<TokenVenue token=\{selectedToken\}/g)).toHaveLength(2);
    expect(ticketSrc).not.toContain("chainMeta.short} DEX");
  });
});
