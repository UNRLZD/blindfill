import { useMemo, useState } from "react";
import { Search, X } from "lucide-react";
import type { ChainId } from "@unrlzd/blindfill";
import { Pane } from "../look/Glass.js";
import { cleanTokenIcon, logoProxyUrl, type CatalogToken } from "../api.js";
import { contractSuffixes, resolveLaunchpad } from "../lib/launchpad.js";
import "../styles/poc.css";

export const CHAIN_META: Record<ChainId, { label: string; short: string; icon: string; dexName: string }> = {
  solana: { label: "Solana", short: "SOL", icon: "/chains/sol.png", dexName: "Jupiter" },
  base: { label: "Base", short: "BASE", icon: "/chains/base.svg", dexName: "Aerodrome" },
  robinhood: { label: "Robinhood", short: "HOOD", icon: "/chains/hood.svg", dexName: "Uniswap" },
  near: { label: "NEAR", short: "NEAR", icon: "/chains/near.svg", dexName: "Rhea" },
  bnb: { label: "BNB Chain", short: "BNB", icon: "/chains/bnb.svg", dexName: "PancakeSwap" },
};

const GENERIC_DEX_PLACEHOLDER_RE = /\b(?:SOL|BASE|HOOD|BNB|NEAR|Robinhood|Base|Solana)\s+DEX\b/i;

export function resolveExactDexName(chain: ChainId, venue?: string): string {
  const trimmed = venue?.trim() ?? "";
  if (trimmed && !GENERIC_DEX_PLACEHOLDER_RE.test(trimmed) && trimmed.toUpperCase() !== "DEX") {
    return trimmed;
  }
  return CHAIN_META[chain].dexName;
}

export function resolveStepperDexLabel(chain: ChainId, venue?: string): string {
  const exact = resolveExactDexName(chain, venue);
  if (/^rhea\b/i.test(exact) || (chain === "near" && exact.includes("·"))) {
    return CHAIN_META.near.dexName;
  }
  if (exact.includes("·")) {
    const tail = exact.split("·").pop()?.trim();
    if (tail) return tail;
  }
  return exact;
}

const FILTER_OPTIONS: readonly { id: "all" | ChainId; label: string; icon?: string }[] = [
  { id: "all", label: "All" },
  { id: "solana", label: "SOL", icon: "/chains/sol.png" },
  { id: "base", label: "BASE", icon: "/chains/base.svg" },
  { id: "robinhood", label: "HOOD", icon: "/chains/hood.svg" },
  { id: "bnb", label: "BNB", icon: "/chains/bnb.svg" },
  { id: "near", label: "NEAR", icon: "/chains/near.svg" },
];

export function formatCompactUsd(n: number | undefined): string {
  if (!n || !Number.isFinite(n) || n <= 0) return "-";
  if (n >= 1_000_000_000) return `$${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}K`;
  return `$${n.toFixed(0)}`;
}

const SUB_DIGITS = ["₀", "₁", "₂", "₃", "₄", "₅", "₆", "₇", "₈", "₉"];
const toSubscript = (n: number) => String(n).split("").map((c) => SUB_DIGITS[Number(c)] ?? c).join("");

export function formatTokenPrice(p: number | undefined): string {
  if (!p || !Number.isFinite(p) || p <= 0) return "-";
  if (p >= 1000) return `$${p.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
  if (p >= 100) return `$${p.toFixed(2)}`;
  if (p >= 1) return `$${p.toFixed(4)}`;
  if (p >= 0.01) return `$${p.toFixed(4)}`;
  if (p >= 0.0001) return `$${p.toFixed(6)}`;
  const exp = p.toExponential(3);
  const [mantissa, expPart] = exp.split("e-");
  const zeros = Number(expPart) - 1;
  const sig = (mantissa ?? "").replace(".", "").slice(0, 4);
  if (zeros >= 3 && zeros <= 12) return `$0.0${toSubscript(zeros)}${sig}`;
  return `$${p.toFixed(8)}`;
}

export function formatPct(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v) || Math.abs(v) < 0.005) return "0.0%";
  const sign = v > 0 ? "+" : "";
  return `${sign}${v.toFixed(1)}%`;
}

export function formatTriPct(v: number | undefined): { text: string; cls: "pos" | "neg" | "flat" } {
  if (v === undefined || !Number.isFinite(v)) {
    return { text: "--", cls: "flat" };
  }
  if (Math.abs(v) < 0.05) {
    return { text: "0.0%", cls: "flat" };
  }
  const abs = Math.abs(v).toFixed(v >= 100 || v <= -100 ? 1 : 2);
  return v > 0 ? { text: `▲ ${abs}%`, cls: "pos" } : { text: `▼ ${abs}%`, cls: "neg" };
}

const DIRECT_ICON_ORIGINS = new Set([
  "https://static.four.meme",
  "https://images.four.meme",
  "https://cdn.dexscreener.com",
  "https://dd.dexscreener.com",
  "https://coin-images.coingecko.com",
  "https://assets.coingecko.com",
  "https://assets.geckoterminal.com",
  "https://api.unrealized.trade",
  "https://static.datapi.jup.ag",
  "https://r2.flap.sh",
  "https://flap.sh",
  "https://tokens.pancakeswap.finance",
  "https://assets-cdn.trustwallet.com",
  "https://raw.githubusercontent.com",
  "https://s2.coinmarketcap.com",
  "https://ipfs.io",
  "https://arweave.net",
]);

export function resolveSafeTokenIconSrc(value?: string | null) {
  const icon = cleanTokenIcon(value);
  if (!icon) return undefined;
  if (/^\/(?![\/\\])/.test(icon)) return icon;
  try {
    const url = new URL(icon);
    if (url.protocol !== "https:" || url.username || url.password) return undefined;
    if (DIRECT_ICON_ORIGINS.has(url.origin)) {
      return url.href;
    }
    return logoProxyUrl(url.href);
  } catch {
    return undefined;
  }
}

// The rounded rect starts at (10, 1). Advance 10 units along its top edge to twelve o'clock.
const CURVE_OFFSET = -100 * 10 / (4 * 20 + 2 * Math.PI * 9);
const CURVE_RECT = { x: 1, y: 1, width: 38, height: 38, rx: 9, ry: 9, pathLength: 100 };

export function TokenAvatar({ token, size = 32 }: { readonly token: CatalogToken; readonly size?: number }) {
  const [failedSrc, setFailedSrc] = useState<string>();
  const src = resolveSafeTokenIconSrc(token.icon);
  const chain = CHAIN_META[token.chain];
  const { launchpadLogo, launchpadLabel, progress, strokeColor } = resolveLaunchpad(token);
  const arc = progress && Math.max(4, progress);
  const badgeSize = size >= 40 ? 16 : size >= 32 ? 14 : 12;
  const radius = Math.round(size * 0.24);
  const inset = progress === null ? 1 : 3;
  return (
    <span className="tok-avatar" style={{ width: size, height: size, borderRadius: radius }}>
      <span className="tok-face" style={{ inset, borderRadius: radius - inset }}>
        {src && failedSrc !== src ? (
          <img src={src} alt="" loading="lazy" onError={() => setFailedSrc(src)} />
        ) : (
          <span aria-hidden="true">{token.symbol.slice(0, 2).toUpperCase()}</span>
        )}
      </span>
      {progress !== null && (
        <svg className="tok-curve" viewBox="0 0 40 40" fill="none" strokeWidth={2} aria-hidden="true">
          <rect {...CURVE_RECT} stroke="#252a30" />
          {arc !== null && arc > 0 && (
            <rect {...CURVE_RECT} stroke={strokeColor} strokeDashoffset={CURVE_OFFSET}
              strokeDasharray={`${arc} ${100 - arc}`} />
          )}
        </svg>
      )}
      {launchpadLogo && launchpadLabel && (
        <img
          className="tok-badge tok-origin"
          src={launchpadLogo}
          alt={launchpadLabel}
          title={launchpadLabel}
          width={badgeSize}
          height={badgeSize}
        />
      )}
      <img
        className="tok-badge tok-chain"
        src={chain.icon}
        alt={chain.label}
        title={chain.label}
        width={badgeSize}
        height={badgeSize}
      />
    </span>
  );
}

function CurvePercent({ progress, color }: { progress: number; color: string }) {
  const text = progress > 0 && progress < 0.1 ? "<0.1" : Math.min(progress, 99.9).toFixed(1);
  return <span className="tok-percent num" style={{ color }} title="Bonding curve">{text}%</span>;
}

export function TokenSymbol({ token, suffix, showProgress = true }: {
  token: CatalogToken;
  suffix?: string;
  showProgress?: boolean;
}) {
  const { progress, strokeColor } = resolveLaunchpad(token);
  return (
    <span className="tok-symbol" title={token.address}>
      <span className="tok-contract">
        <span className="tok-ticker">{token.symbol}</span>
        {suffix && <span className="tok-suffix num">·{suffix}</span>}
      </span>
      {showProgress && progress !== null && <CurvePercent progress={progress} color={strokeColor} />}
    </span>
  );
}

export function TokenVenue({ token }: { token: CatalogToken }) {
  const info = resolveLaunchpad(token);
  return (
    <span className="tok-venue">
      {info.launchpadLogo && (
        <span><img src={info.launchpadLogo} alt="" />{info.launchpadLabel}</span>
      )}
      {info.isGraduated && <span className="tok-status">· Graduated →</span>}
      {info.progress !== null && (
        <span className="tok-status">
          {info.launchpadLogo && "· "}Bonding Curve
          <CurvePercent progress={info.progress} color={info.strokeColor} />
        </span>
      )}
      {(!info.isBonding || !info.launchpadLogo) && (
        <span><img src={info.executionVenueLogo} alt="" /><span>{info.executionVenueLabel}</span></span>
      )}
    </span>
  );
}

export function TokenFeedRail(props: {
  readonly catalog: readonly CatalogToken[];
  readonly selectedKey: string;
  readonly tickFlash: Readonly<Record<string, "up" | "down">>;
  readonly lastUpdatedSec: number;
  readonly query?: string;
  readonly onQueryChange?: (q: string) => void;
  readonly onSelectToken: (t: CatalogToken) => void;
}) {
  const [chainFilter, setChainFilter] = useState<"all" | ChainId>("all");
  const [localQuery, setLocalQuery] = useState("");

  const query = props.query !== undefined ? props.query : localQuery;
  const setQuery = props.onQueryChange ?? setLocalQuery;

  const suffixes = useMemo(() => contractSuffixes(props.catalog), [props.catalog]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return props.catalog.filter((t) => {
      if (chainFilter !== "all" && t.chain !== chainFilter) return false;
      if (!q) return true;
      return (
        t.symbol.toLowerCase().includes(q) ||
        t.name.toLowerCase().includes(q) ||
        t.address.toLowerCase().includes(q) ||
        t.chain.toLowerCase().includes(q) ||
        resolveExactDexName(t.chain, t.venue).toLowerCase().includes(q)
      );
    });
  }, [props.catalog, chainFilter, query]);

  return (
    <aside className="rail-pane glass" aria-label="Tokens list">
      <Pane />
      <div className="rail-head">
        <span className="rail-title">Markets</span>
      </div>

      <div className="rail-filters" role="tablist" aria-label="Chain filter">
        {FILTER_OPTIONS.map((f) => (
          <button
            key={f.id}
            type="button"
            role="tab"
            aria-selected={chainFilter === f.id}
            className={`rail-filter-btn ${chainFilter === f.id ? "active" : ""}`}
            onClick={() => setChainFilter(f.id)}
          >
            {f.icon && (
              <img
                src={f.icon}
                alt=""
                className={f.id === "solana" ? "rail-filter-ico ep-sol-ring" : "rail-filter-ico"}
                width={12}
                height={12}
              />
            )}
            <span>{f.label}</span>
          </button>
        ))}
      </div>

      <div className="rail-search-wrap">
        <Search className="rail-search-ico" size={13} strokeWidth={2} aria-hidden="true" />
        <input
          className="rail-search-input"
          type="text"
          placeholder="Filter tokens..."
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Filter tokens"
        />
        {query && (
          <button className="rail-search-clear" type="button" onClick={() => setQuery("")} aria-label="Clear filter">
            <X size={13} strokeWidth={2} />
          </button>
        )}
      </div>

      <div className="rail-list">
        {filtered.length === 0 ? (
          <div className="rail-empty">
            {props.catalog.length === 0 ? "Loading..." : "No matching tokens"}
          </div>
        ) : (
          filtered.map((t) => {
            const key = `${t.chain}:${t.address.toLowerCase()}`;
            const active = key === props.selectedKey;
            const flash = props.tickFlash[key];
            const tri = formatTriPct(t.change24hPct);
            const primaryMetric = t.mcapUsd && t.mcapUsd > 0
              ? { val: formatCompactUsd(t.mcapUsd), unit: "MC" }
              : { val: formatCompactUsd(t.vol24hUsd), unit: "VOL" };

            return (
              <button
                key={key}
                type="button"
                className={`tok-row ${active ? "selected" : ""} ${flash ? `flash-${flash}` : ""}`}
                onClick={() => props.onSelectToken(t)}
              >
                <div className="tok-left">
                  <TokenAvatar token={t} size={32} />
                  <div className="tok-meta">
                    <div className="tok-sym">
                      <TokenSymbol token={t} suffix={suffixes.get(`${t.chain}:${t.address}`)} />
                    </div>
                    <div className="tok-price-sub num">{formatTokenPrice(t.priceUsd)}</div>
                  </div>
                </div>
                <div className="tok-right num">
                  <div className="tok-mc">
                    <span>{primaryMetric.val}</span>
                    <span className="tok-mc-unit">{primaryMetric.unit}</span>
                  </div>
                  <div className={`tok-chg ${tri.cls}`}>{tri.text}</div>
                </div>
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
}
