import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchCatalog, logoProxyUrl, normalizeTokenInsights, type CatalogToken } from "../api.js";
import { resolveSafeTokenIconSrc, TokenAvatar, TokenSymbol, TokenVenue } from "../components/TokenFeedRail.js";
import { MvpTokenAvatar } from "../mvp/RetractableRail.js";
import { TokenInfoSections } from "../mvp/TradeTicketPanel.js";
import { contractSuffixes, resolveLaunchpad } from "./launchpad.js";

const token: CatalogToken = {
  chain: "bnb", address: "0x76ff", symbol: "WAJ", name: "WAJ", venue: "Four.meme",
  decimals: 18, priceUsd: 0.001, liquidityUsd: 2_500, vol24hUsd: 5_000,
};

describe("launchpad identity", () => {
  it.each([
    ["bnb", "PancakeSwap", "0x4444", "fourmeme", "PancakeSwap"],
    ["bnb", "PancakeSwap", "0xFFFF", "fourmeme", "PancakeSwap"],
    ["bnb", "FOUR.MEME", "0x1234", "fourmeme", "PancakeSwap"],
    ["bnb", "Flap", "0x1234", "flap", "PancakeSwap"],
    ["bnb", "PancakeSwap", "0x7777", "flap", "PancakeSwap"],
    ["bnb", "PancakeSwap", "0x8888", "flap", "PancakeSwap"],
    ["solana", "Jupiter", "abcPump", "pumpfun", "Jupiter"],
    ["solana", "Pump.fun · Jupiter", "abc", "pumpfun", "Jupiter"],
    ["solana", "Jupiter", "abcbonk", "letsbonk", "Jupiter"],
    ["solana", "LetsBonk", "abc", "letsbonk", "Jupiter"],
    ["solana", "Meteora", "abc", null, "Jupiter"],
    ["solana", "met-dbc · Jupiter", "abc", "meteora", "Jupiter"],
    ["near", "Rhea", "nearly-993927.nearlytrade.near", "nearlytrade", "Rhea"],
    ["near", "Rhea", "nene.meme-cooking.near", "memecooking", "Rhea"],
    ["near", "Rhea", "three-de86d6.launchpad.justhoot.near", "hoot", "Rhea"],
    ["near", "Rhea", "blackdragon.tkn.near", "tkn", "Rhea"],
    ["near", "UNRLZD · Rhea", "a.near", null, "Rhea"],
    ["near", "nearlytrade", "b.near", null, "Rhea"],
    ["solana", "Jupiter", "abc", null, "Jupiter"],
    ["base", "Aerodrome", "0x4444", null, "Aerodrome"],
    ["base", "Uniswap v3", "0xFFFF", null, "Uniswap v3"],
    ["robinhood", "Robinhood", "0x8888", null, "Robinhood"],
    ["robinhood", "Robinhood DEX", "0x7777", null, "Uniswap"],
    ["bnb", "PancakeSwap", "0x1234", null, "PancakeSwap"],
  ] as const)("resolves %s %s %s", (chain, venue, address, originLaunchpad, executionVenueLabel) => {
    const info = resolveLaunchpad({ chain, address, venue });
    expect(info).toMatchObject({
      originLaunchpad, executionVenueLabel, isBonding: false, isGraduated: Boolean(originLaunchpad),
    });
    expect(Boolean(info.launchpadLogo)).toBe(Boolean(originLaunchpad));
  });

  it("uses curve metadata after graduation and respects stronger Flap hints", () => {
    const graduated = { ...token, venue: "PancakeSwap", bondingProgressPct: 100 };
    expect(resolveLaunchpad(graduated)).toMatchObject({
      originLaunchpad: "fourmeme", isGraduated: true, executionVenueLogo: "/logos/pancakeswap.png",
    });
    expect(resolveLaunchpad({ ...graduated, address: "0x7777", bondingProgressPct: 21.8 })).toMatchObject({
      originLaunchpad: "flap", isBonding: true, isGraduated: false, strokeColor: "#a855f7",
    });
    for (const bondingProgressPct of [100, 101, Infinity, NaN, undefined]) {
      expect(resolveLaunchpad({ ...token, bondingProgressPct }).isBonding).toBe(false);
    }
  });

  it("renders the shared ring only during bonding, keeping both badges after graduation", () => {
    expect(MvpTokenAvatar).toBe(TokenAvatar);
    const avatar = (bondingProgressPct: number) =>
      renderToStaticMarkup(createElement(TokenAvatar, { token: { ...token, bondingProgressPct } }));
    expect(avatar(0)).toContain('stroke="#252a30"');
    expect(avatar(0)).not.toContain("stroke-dasharray");
    expect(avatar(0.1)).toContain('stroke-dasharray="4 96"');
    expect(avatar(21.8)).toContain('stroke-dasharray="21.8 78.2"');
    expect(avatar(21.8)).toContain('stroke="#22c55e"');
    expect(avatar(100)).not.toContain("<rect");
    expect(avatar(100)).toContain('class="tok-badge tok-origin" src="/logos/fourmeme.png"');
    expect(avatar(100)).toContain('class="tok-badge tok-chain" src="/chains/bnb.svg"');
    // Native DEX tokens (e.g. CAKE on PancakeSwap, PUMP on Solana) must NOT show a launchpad origin badge
    const solSpot = renderToStaticMarkup(createElement(TokenAvatar, {
      token: { ...token, chain: "solana", address: "pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn", symbol: "PUMP", venue: "Jupiter", bondingProgressPct: undefined },
    }));
    expect(solSpot).not.toContain("tok-origin");
    expect(solSpot).toContain('class="tok-badge tok-chain" src="/chains/sol.png"');
    expect(solSpot).not.toContain("/chains/sol.svg");
  });

  it("separates curve and graduation labels without losing the origin", () => {
    const venue = (bondingProgressPct: number) =>
      renderToStaticMarkup(createElement(TokenVenue, { token: { ...token, bondingProgressPct } }));
    expect(venue(21.8)).toContain("Bonding Curve");
    expect(venue(21.8)).toContain("21.8%");
    expect(venue(21.8)).not.toContain("Graduated");
    expect(venue(100)).toMatch(/Four\.meme.*Graduated →.*PancakeSwap/);
  });

  it("disambiguates duplicates including identical vanity suffixes", () => {
    const other = { ...token, address: "0xacff" };
    const unique = { ...token, address: "0x1234", symbol: "CAKE" };
    const suffixes = contractSuffixes([token, other, unique]);
    expect(suffixes.get("bnb:0x76ff")).toBe("76ff");
    expect(suffixes.get("bnb:0xacff")).toBe("acff");
    expect(suffixes.has("bnb:0x1234")).toBe(false);
    const row = renderToStaticMarkup(createElement(TokenSymbol, { token, suffix: suffixes.get("bnb:0x76ff") }));
    expect(row).toContain("·76ff");
    const similar = [token, other].map((t) => ({ ...t, address: t.address + "4444" }));
    expect(new Set(contractSuffixes(similar).values()).size).toBe(2);
  });

  it("omits empty activity splits even when aggregate volume is known", () => {
    const about = (activity24h: object) => renderToStaticMarkup(createElement(TokenInfoSections, {
      token, insights: normalizeTokenInsights({ activity24h }),
    }));
    expect(about({ buyers: null, sellers: 0 })).not.toContain("mvp-flows");
    const active = about({ buys: 1, sellVolUsd: 20 });
    expect(active).toContain(">buys<");
    expect(active).toContain(">sell vol<");
    expect(active).not.toContain(">buyers<");
    expect(about({ buyers: 3 })).toContain(">buyers<");
  });
});

describe("token images", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("only bypasses the proxy for trusted HTTPS CDNs and local assets", () => {
    for (const src of ["https://static.four.meme/a.png", "https://cdn.dexscreener.com/b.png", "/logos/flap.png"]) {
      expect(resolveSafeTokenIconSrc(src)).toBe(src);
    }
    const other = "https://static.four.meme.example.org/a.png";
    expect(resolveSafeTokenIconSrc(other)).toBe(logoProxyUrl(other));
    for (const src of [null, "javascript:alert(1)", "//example.org", "https://example.org/missing.png?v=1"]) {
      expect(resolveSafeTokenIconSrc(src)).toBeUndefined();
    }
  });

  it("enriches only missing Four.meme icons, caches successful lookups and tolerates outages", async () => {
    const icon = "https://static.four.meme/asset.png";
    const tokens = [
      { ...token, icon: "https://cdn.example.org/missing.png" },
      { ...token, venue: "PancakeSwap", address: "0x4444", icon: null },
      { ...token, venue: "PancakeSwap", address: "0xFFFF", icon: null },
      { ...token, address: "0x1111", icon: "https://cdn.dexscreener.com/b.png" },
      { ...token, venue: "Flap", address: "0x7777", icon: null },
      { ...token, chain: "base", icon: "https://example.org/missing.png" },
    ];
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/api/catalog")) return Response.json({ tokens });
      if (url.endsWith("0xFFFF")) throw new Error("offline");
      return Response.json({ data: { image: icon } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const rows = await fetchCatalog();
    expect(rows.map((row) => row.icon)).toEqual([icon, icon, undefined, tokens[3]!.icon, undefined, undefined]);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://four.meme/meme-api/v1/private/token/get/v2?address=0x76ff", expect.anything(),
    );
    tokens[0]!.venue = "PancakeSwap";
    const refreshed = await fetchCatalog();
    expect(resolveLaunchpad(refreshed[0]!)).toMatchObject({
      originLaunchpad: "fourmeme", executionVenueLabel: "PancakeSwap", isGraduated: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
});
