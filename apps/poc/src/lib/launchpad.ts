import type { CatalogToken } from "../api.js";

const LAUNCHPADS = {
  fourmeme: { label: "Four.meme", logo: "/logos/fourmeme.png", color: "#22c55e" },
  flap: { label: "Flap", logo: "/logos/flap.png", color: "#a855f7" },
  pumpfun: { label: "Pump.fun", logo: "/logos/pumpfun.png", color: "#22c55e" },
  letsbonk: { label: "LetsBonk", logo: "/logos/letsbonk.png", color: "#f59e0b" },
  meteora: { label: "Meteora", logo: "/logos/meteora.svg", color: "#f97316" },
  unrlzd: { label: "UNRLZD", logo: "/brand/mark-dots-header-1.25x.svg", color: "#50e397" },
} as const;

export type Launchpad = keyof typeof LAUNCHPADS;
type TokenIdentity = Pick<CatalogToken, "chain" | "address" | "venue" | "bondingProgressPct" | "originLaunchpad">;

function originFor(token: TokenIdentity, venue: string): Launchpad | null {
  const address = token.address.toLowerCase();
  if (token.chain === "bnb") {
    // Explicit launchpad hints take precedence over the generic curve field.
    if (venue.includes("flap")) return "flap";
    if (venue.includes("four")) return "fourmeme";
    if (/(7777|8888)$/.test(address)) return "flap";
    if (token.bondingProgressPct !== undefined || /(4444|ffff)$/.test(address)) return "fourmeme";
  }
  if (token.chain === "solana") {
    if (address.endsWith("pump") || venue.includes("pump")) return "pumpfun";
    if (address.endsWith("bonk") || venue.includes("bonk")) return "letsbonk";
    if (venue.includes("met-dbc")) return "meteora";
  }
  if (token.chain === "near" && /unrlzd|nearlytrade/.test(venue)) return "unrlzd";
  return null;
}

function executionVenue(chain: CatalogToken["chain"], venue: string) {
  const uniswap = { label: "Uniswap", logo: "/logos/uni.svg" };
  const pancake = { label: "PancakeSwap", logo: "/logos/pancakeswap.png" };
  const aerodrome = { label: "Aerodrome", logo: "/logos/aerodrome.png" };
  if (/uniswap/i.test(venue)) {
    const version = venue.match(/uniswap (v\d+)/i)?.[1];
    return version ? { ...uniswap, label: `Uniswap ${version}` } : uniswap;
  }
  if (/pancake/i.test(venue)) return pancake;
  if (/aerodrome/i.test(venue)) return aerodrome;
  switch (chain) {
    case "robinhood":
      return /^robinhood( chain)?$/i.test(venue) ? { label: "Robinhood", logo: "/chains/hood.svg" } : uniswap;
    case "base": return aerodrome;
    case "bnb": return pancake;
    case "near": return { label: /^rhea\b/i.test(venue) ? venue : "Rhea", logo: "/logos/rhea-mark.svg" };
    case "solana": return { label: "Jupiter", logo: "/logos/jupiter.jpg" };
  }
}

export function resolveLaunchpad(token: TokenIdentity) {
  const venue = token.venue?.trim() ?? "";
  const originLaunchpad = token.originLaunchpad ?? originFor(token, venue.toLowerCase());
  const origin = originLaunchpad && LAUNCHPADS[originLaunchpad];
  const pct = token.bondingProgressPct;
  const isBonding = typeof pct === "number" && Number.isFinite(pct) && pct < 100;
  const execution = isBonding && origin ? origin : executionVenue(token.chain, venue);
  return {
    originLaunchpad,
    isBonding,
    isGraduated: originLaunchpad !== null && !isBonding,
    progress: isBonding ? Math.max(0, pct) : null,
    launchpadLabel: origin?.label ?? null,
    launchpadLogo: origin?.logo ?? null,
    strokeColor: origin?.color ?? "#50e397",
    executionVenueLabel: execution.label,
    executionVenueLogo: execution.logo,
  };
}

// Extend the suffix when multiple contracts share a vanity ending.
export function contractSuffixes(tokens: readonly CatalogToken[]) {
  const groups = new Map<string, CatalogToken[]>();
  const suffixes = new Map<string, string>();
  for (const token of tokens) {
    const symbol = token.symbol.toUpperCase();
    const group = groups.get(symbol) ?? [];
    group.push(token);
    groups.set(symbol, group);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    for (const token of group) {
      const address = token.address;
      let length = 4;
      while (length < address.length && group.some((other) =>
        other.address !== address && other.address.endsWith(address.slice(-length)))) length++;
      suffixes.set(`${token.chain}:${address}`, address.slice(-length));
    }
  }
  return suffixes;
}
