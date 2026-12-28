import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttestationReport } from "@unrlzd/blindfill";
import {
  PINNED_TDX_COMPOSE_HASH,
  PINNED_TDX_MRTD,
  PINNED_TDX_RTMR3,
  fetchCandles,
  fetchCatalog,
  fetchOffCatalogSpotPrices,
  fetchTokenInsights,
  resetApiBackoffForTests,
} from "../api.js";
import { createHash } from "node:crypto";
import { formatTriPct as formatRailTriPct } from "../components/TokenFeedRail.js";
import { extractFailedScanChains } from "../components/ZeroCustodyInspector.js";
import { formatTriPct as formatMvpTriPct } from "../mvp/format.js";
import { resolveAttestationCheck } from "../proof/useVerifiedAttestation.js";
import { createBackoffTracker, parseRetryAfterMs } from "./rateLimit.js";
import {
  fetchUpstreamJson,
  resetUpstreamStateForTests,
} from "../../functions/api/_upstream.js";
import { onRequest as catalogOnRequest } from "../../functions/api/catalog.js";

describe("429 backoff circuit breaker & browser proxy routing", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetApiBackoffForTests();
    resetUpstreamStateForTests();
  });

  it("parses Retry-After seconds and HTTP dates, applies exponential backoff, and clears on 2xx", () => {
    expect(parseRetryAfterMs("45", 1000)).toBe(45_000);
    const futureDate = new Date(100_000).toUTCString();
    expect(parseRetryAfterMs(futureDate, 10_000)).toBe(90_000);
    expect(parseRetryAfterMs("invalid")).toBeNull();

    const tracker = createBackoffTracker({ baseMs: 30_000, maxMs: 300_000 });
    expect(tracker.isBlocked("k", 0)).toBe(false);
    expect(tracker.record429("k", null, 0)).toBe(30_000);
    expect(tracker.isBlocked("k", 29_999)).toBe(true);
    expect(tracker.isBlocked("k", 30_001)).toBe(false);
    expect(tracker.record429("k", "90", 30_000)).toBe(90_000);
    expect(tracker.record429("k", null, 120_000)).toBe(120_000);
    // Still inside the 120s block window: a late 2xx must NOT clear it
    tracker.recordSuccess("k", 120_001);
    expect(tracker.isBlocked("k", 120_001)).toBe(true);
    // Once the block expires, a 2xx clears the strike counter
    tracker.recordSuccess("k", 240_001);
    expect(tracker.isBlocked("k", 240_001)).toBe(false);

    // Parallel 429s in the same active window stay at strike 1, and late 200 does not clear an active block
    const par = createBackoffTracker({ baseMs: 30_000, maxMs: 300_000 });
    let wait = 0;
    for (let i = 0; i < 6; i++) wait = par.record429("gecko", "1", 1_000);
    expect(wait).toBe(30_000);
    par.recordSuccess("gecko", 2_000);
    expect(par.isBlocked("gecko", 2_000)).toBe(true);
    par.recordSuccess("gecko", 31_001);
    expect(par.isBlocked("gecko", 31_001)).toBe(false);
  });

  it("stops live browser retry storms after 429 and never calls GeckoTerminal, Four.meme, or DexScreener directly", async () => {
    vi.stubGlobal("window", {
      location: { protocol: "https:", hostname: "confidential.unrealized.trade" },
    });
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("/api/")) {
        return new Response("too many requests", { status: 429, headers: { "retry-after": "120" } });
      }
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    // First call hits /api/catalog (429) -> backs off cleanly without hitting solver or direct vendor APIs
    const first = await fetchCatalog();
    expect(first).toEqual([]);

    // Idle subsequent polls MUST NOT re-hit /api/catalog during backoff
    const catalogCallsBefore = fetchMock.mock.calls.filter(([u]) => String(u) === "/api/catalog").length;
    await fetchCatalog();
    await fetchCatalog();
    expect(fetchMock.mock.calls.filter(([u]) => String(u) === "/api/catalog").length).toBe(catalogCallsBefore);

    // Candles, insights, and off-catalog prices also back off cleanly after 429
    await fetchCandles("bnb", "0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82", "15m");
    await fetchCandles("bnb", "0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82", "15m");
    await fetchTokenInsights("bnb", "0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82");
    await fetchTokenInsights("bnb", "0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82");
    await fetchOffCatalogSpotPrices([{ chain: "bnb", address: "0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82" }]);
    await fetchOffCatalogSpotPrices([{ chain: "bnb", address: "0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82" }]);

    expect(fetchMock.mock.calls.filter(([u]) => String(u).startsWith("/api/candles")).length).toBe(1);
    expect(fetchMock.mock.calls.filter(([u]) => String(u).startsWith("/api/insights")).length).toBe(1);
    expect(fetchMock.mock.calls.filter(([u]) => String(u).startsWith("/api/prices")).length).toBe(1);

    for (const [url] of fetchMock.mock.calls) {
      const s = String(url);
      expect(s).not.toContain("api.geckoterminal.com");
      expect(s).not.toContain("four.meme");
      expect(s).not.toContain("api.dexscreener.com");
    }
  });

  it("edge _upstream stops hammering rate-limited hosts and serves stale cache", async () => {
    const mockFetch = vi.fn(async () => new Response(JSON.stringify({ ok: 1 }), { status: 200 }));
    vi.stubGlobal("fetch", mockFetch);

    const first = await fetchUpstreamJson<{ ok: number }>("https://api.geckoterminal.com/test", {
      ttlMs: 100,
      staleTtlMs: 60_000,
      nowMs: 1_000,
    });
    expect(first.data).toEqual({ ok: 1 });

    // After fresh TTL expires, upstream returns 429 -> serves stale & trips host backoff
    mockFetch.mockResolvedValueOnce(new Response("rate limited", { status: 429, headers: { "retry-after": "60" } }));
    const hit429 = await fetchUpstreamJson<{ ok: number }>("https://api.geckoterminal.com/test", {
      ttlMs: 100,
      staleTtlMs: 60_000,
      nowMs: 2_000,
    });
    expect(hit429.rateLimited).toBe(true);
    expect(hit429.data).toEqual({ ok: 1 });
    expect(hit429.fromCache).toBe(true);

    // Another path on same host MUST NOT call fetch while backoff is active
    const callsBefore = mockFetch.mock.calls.length;
    const blocked = await fetchUpstreamJson("https://api.geckoterminal.com/other", { nowMs: 10_000 });
    expect(blocked.rateLimited).toBe(true);
    expect(mockFetch.mock.calls.length).toBe(callsBefore);
  });
});

describe("catalog change24hPct enrichment (CAKE / ASTER / NENE) & '--' formatting", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetUpstreamStateForTests();
  });

  it("enriches edge catalog missing 24h changes from DexScreener and omits change24hPct when unknown so UI renders '--'", async () => {
    const cake = "0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82";
    const aster = "0x000ae314e2a2172a039b26378814c252734f556a";
    const nene = "nene-2250.meme-cooking.near";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/networks/bsc/trending_pools")) {
          return Response.json({
            data: [
              {
                attributes: { base_token_price_usd: "1.5", reserve_in_usd: "500000", volume_usd: { h24: "100000" } },
                relationships: { base_token: { data: { id: "bsc_cake" } }, dex: { data: { id: "pancakeswap" } } },
              },
              {
                attributes: { base_token_price_usd: "0.39", reserve_in_usd: "200000", volume_usd: { h24: "50000" } },
                relationships: { base_token: { data: { id: "bsc_aster" } }, dex: { data: { id: "pancakeswap" } } },
              },
            ],
            included: [
              { id: "bsc_cake", type: "token", attributes: { address: cake, symbol: "CAKE", name: "PancakeSwap", decimals: 18, image_url: "https://cdn.example.com/cake.png" } },
              { id: "bsc_aster", type: "token", attributes: { address: aster, symbol: "ASTER", name: "Aster", decimals: 18, image_url: "https://cdn.example.com/aster.png" } },
            ],
          });
        }
        if (url.includes("api.unrealized.trade/api/tokens")) {
          return Response.json({
            tokens: [
              { address: nene, symbol: "NENE", name: "Nene", decimals: 18, priceUsd: 0.000002, liquidityUsd: 50_000, icon: "https://cdn.example.com/nene.png" },
            ],
          });
        }
        if (url.includes("api.dexscreener.com/tokens/v1/bsc/")) {
          return Response.json([
            { chainId: "bsc", baseToken: { address: cake }, liquidity: { usd: 800_000 }, priceChange: { h24: -3.45, m5: 0.25 } },
            // ASTER intentionally missing priceChange -> must be omitted so UI shows "--"
          ]);
        }
        if (url.includes("api.dexscreener.com/tokens/v1/near/")) {
          return Response.json([]);
        }
        return Response.json({ data: [], upsert: [] });
      }),
    );

    const res = await catalogOnRequest({ request: new Request("https://confidential.unrealized.trade/api/catalog") });
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = (await res.json()) as { tokens: Array<{ symbol: string; change24hPct?: number }> };
    const bySym = new Map(body.tokens.map((t) => [t.symbol, t]));

    expect(bySym.get("CAKE")?.change24hPct).toBe(-3.45);
    expect(bySym.get("ASTER")?.change24hPct).toBeUndefined();
    expect(bySym.get("NENE")?.change24hPct).toBeUndefined();

    expect(formatMvpTriPct(undefined)).toEqual({ text: "--", cls: "flat" });
    expect(formatMvpTriPct(null)).toEqual({ text: "--", cls: "flat" });
    expect(formatMvpTriPct(0.01)).toEqual({ text: "0.0%", cls: "flat" });
    expect(formatRailTriPct(undefined)).toEqual({ text: "--", cls: "flat" });
    expect(formatRailTriPct(0.01)).toEqual({ text: "0.0%", cls: "flat" });
  });
});

describe("wallet scan error surfacing (report.errors) & attestation check combiner", () => {
  it("surfaces failed chains from SovereignScanReport.errors even when HTTP fetch succeeded", () => {
    const failed = extractFailedScanChains({
      errors: [
        { chain: "solana", index: 0, address: "So1", kind: "tokens", error: "RPC rate limit" },
        { chain: "base", index: 1, address: "0x1", kind: "native", error: "timeout" },
      ],
    });
    expect([...failed].sort()).toEqual(["base", "solana"]);
  });

  it("marks verified=true only when pinned metadata AND all 4 inspect() checks pass", () => {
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
    const att: AttestationReport = {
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
      disclosure: "",
    };
    const allOk = {
      bytes: new Uint8Array(0),
      ok: { chip: true, closed: true, code: true, keys: true },
      mrtd: PINNED_TDX_MRTD,
      rtmr3: PINNED_TDX_RTMR3,
      bound: digest,
      worked: digest,
    };
    expect(resolveAttestationCheck(att, undefined, true)).toMatchObject({ verified: false, checking: true });
    expect(resolveAttestationCheck(att, { ...allOk, ok: { ...allOk.ok, chip: false } }, false)).toMatchObject({
      verified: false,
      checking: false,
    });
    expect(resolveAttestationCheck(att, { ...allOk, ok: { ...allOk.ok, closed: false } }, false).verified).toBe(false);
    expect(resolveAttestationCheck(att, allOk, false)).toMatchObject({ verified: true, checking: false });
  });
});
