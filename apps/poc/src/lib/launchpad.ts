import type { CatalogToken } from "../api.js";

const LAUNCHPADS = {
  // BNB Chain launchpads
  fourmeme: { label: "Four.meme", logo: "/logos/fourmeme.png", color: "#22c55e" },
  flap: { label: "Flap", logo: "/logos/flap.png", color: "#a855f7" },
  // Solana launchpads
  pumpfun: { label: "Pump.fun", logo: "/logos/pumpfun.png", color: "#22c55e" },
  letsbonk: { label: "LetsBonk", logo: "/logos/letsbonk.png", color: "#f59e0b" },
  meteora: { label: "Meteora", logo: "/logos/meteora.svg", color: "#f97316" },
  // NEAR launchpads (canonical factory registry from @nt/launchpads)
  nearlytrade: { label: "Nearly.trade", logo: "/launchpads/nearlytrade.svg", color: "#22c55e" },
  memecooking: { label: "meme.cooking", logo: "/launchpads/memecooking.png", color: "#f59e0b" },
  hoot: { label: "Hoot", logo: "/launchpads/hoot.png", color: "#a855f7" },
  rheameme: { label: "Rhea Meme", logo: "/launchpads/rheameme.png", color: "#10b981" },
  shardsmarket: { label: "Shards Market", logo: "/launchpads/shardsmarket.png", color: "#38bdf8" },
  nearpad: { label: "NearPad", logo: "/launchpads/nearpad.svg", color: "#3b82f6" },
  umbrafun: { label: "Umbra.fun", logo: "/launchpads/umbrafun.svg", color: "#8b5cf6" },
  nearrr: { label: "nearrr.fun", logo: "/launchpads/nearrr.png", color: "#22c55e" },
  nearafun: { label: "neara.fun", logo: "/launchpads/nearafun.png", color: "#ec4899" },
  intear: { label: "Intear", logo: "/launchpads/intear.svg", color: "#38bdf8" },
  shardpad: { label: "ShardPad", logo: "/launchpads/shardpad.png", color: "#6366f1" },
  nearpaid: { label: "NearPaid", logo: "/launchpads/nearpaid.png", color: "#f59e0b" },
  chipfi: { label: "ChipFi", logo: "/launchpads/chipfi.svg", color: "#22c55e" },
  npad: { label: "nPad", logo: "/launchpads/npad.png", color: "#a855f7" },
  shore: { label: "Shore", logo: "/launchpads/shore.svg", color: "#06b6d4" },
  nearbased: { label: "NearBased", logo: "/launchpads/nearbased.png", color: "#3b82f6" },
  nearfun: { label: "nearfun.io", logo: "/launchpads/nearfun.svg", color: "#22c55e" },
  revshare: { label: "RevShare", logo: "/launchpads/revshare.png", color: "#10b981" },
  nira: { label: "Nira", logo: "/launchpads/nira.svg", color: "#ec4899" },
  kelytra: { label: "Kelytra", logo: "/launchpads/kelytra.png", color: "#f97316" },
  qlyphs: { label: "Qlyphs", logo: "/launchpads/qlyphs.svg", color: "#a855f7" },
  tkn: { label: "TKN", logo: "/launchpads/tkn.png", color: "#94a3b8" },
  jumplab: { label: "JumpLab", logo: "/launchpads/jumplab.png", color: "#38bdf8" },
  runeshot: { label: "RuneShot", logo: "/launchpads/runeshot.png", color: "#f59e0b" },
} as const;

export type Launchpad = keyof typeof LAUNCHPADS;
type TokenIdentity = Pick<CatalogToken, "chain" | "address" | "venue" | "bondingProgressPct" | "originLaunchpad">;

const NEAR_FACTORY_SUFFIXES: ReadonlyArray<readonly [Launchpad, readonly string[]]> = [
  ["nearlytrade", [".nearlytrade.near"]],
  ["memecooking", [".meme-cooking.near", ".meme-cooking-test.near"]],
  ["hoot", [".launchpad.justhoot.near", ".v2-launchpad.justhoot.near", ".random-test-launcher.near"]],
  ["rheameme", [".rhea.meme-launchpad.near", ".v2.meme-launchpad.near"]],
  ["shardsmarket", [".factory.shardsmarket.near"]],
  ["nearpad", [".nearpadfamily.near", ".router-v4.richsite9012.near"]],
  ["umbrafun", [".umbrafun.near"]],
  ["nearrr", [".nearrr-fun.near"]],
  ["nearafun", [".nearafun.near"]],
  ["intear", [".launch.intear.near", ".launch-v2.intear.near"]],
  ["shardpad", [".shardpad.near"]],
  ["nearpaid", [".nearpaid.near"]],
  ["chipfi", [".chipfi.near"]],
  ["npad", [".npad.near"]],
  ["shore", [".launch.shoremarkets.near", ".launch.px4m-ops.near"]],
  ["nearbased", [".nearbased.near"]],
  ["nearfun", [".nearfunio.near"]],
  ["revshare", [".revshare-launch.near"]],
  ["nira", [".nira.lol", ".niralol.near", ".nira-fun.near"]],
  ["kelytra", [".exchange.kelytradevs.near", ".kelytra.near"]],
  ["qlyphs", [".qlyphs.near"]],
  ["tkn", [".tkn.near", ".tknx.near", ".tkn.primitives.near"]],
  ["jumplab", [".laboratory.jumpfinance.near"]],
  ["runeshot", [".tok.rune-shot.near"]],
];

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
  if (token.chain === "near") {
    // Canonical NEAR launchpads are identified strictly by factory sub-account suffix.
    for (const [slug, suffixes] of NEAR_FACTORY_SUFFIXES) {
      if (suffixes.some((s) => address.endsWith(s))) return slug;
    }
  }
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
  const originLaunchpad = token.originLaunchpad && token.originLaunchpad in LAUNCHPADS
    ? token.originLaunchpad
    : originFor(token, venue.toLowerCase());
  const origin = originLaunchpad ? LAUNCHPADS[originLaunchpad] : null;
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
