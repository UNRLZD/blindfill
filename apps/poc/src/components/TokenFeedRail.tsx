import { useMemo, useState } from "react";
import { Search, X } from "lucide-react";
import type { ChainId } from "@unrlzd/blindfill";
import type { CatalogToken } from "../api.js";
import "../styles/poc.css";

export const CHAIN_META: Record<ChainId, { label: string; short: string; icon: string; dexName: string }> = {
  solana: { label: "Solana", short: "SOL", icon: "/chains/sol.png", dexName: "Jupiter" },
  base: { label: "Base", short: "BASE", icon: "/chains/base.svg", dexName: "Aerodrome" },
  robinhood: { label: "Robinhood", short: "HOOD", icon: "/chains/hood.svg", dexName: "Uniswap" },
  near: { label: "NEAR", short: "NEAR", icon: "/chains/near.svg", dexName: "Rhea" },
  bnb: { label: "BNB Chain", short: "BNB", icon: "/chains/bnb.svg", dexName: "Four.meme / PCS" },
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
  if (v === undefined || !Number.isFinite(v) || Math.abs(v) < 0.05) {
    return { text: "0.0%", cls: "flat" };
  }
  const abs = Math.abs(v).toFixed(v >= 100 || v <= -100 ? 1 : 2);
  return v > 0 ? { text: `▲ ${abs}%`, cls: "pos" } : { text: `▼ ${abs}%`, cls: "neg" };
}

export function TokenAvatar(props: { readonly token: CatalogToken; readonly size?: number }) {
  const [broken, setBroken] = useState(false);
  const size = props.size ?? 32;
  const ch = CHAIN_META[props.token.chain];
  const dotSize = size >= 36 ? 14 : 12;
  return (
    <span className="tok-avatar" style={{ width: size, height: size }}>
      {props.token.icon && !broken ? (
        <img
          src={props.token.icon}
          alt={props.token.symbol}
          width={size}
          height={size}
          loading="lazy"
          onError={() => setBroken(true)}
        />
      ) : (
        <span className="tok-monogram">{props.token.symbol.slice(0, 2).toUpperCase()}</span>
      )}
      <img src={ch.icon} alt={ch.short} className="tok-chain-dot" width={dotSize} height={dotSize} />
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
    <aside className="rail-pane" aria-label="Tokens list">
      <div className="rail-head">
        <span className="rail-title">Tokens</span>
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
                    <div className="tok-sym">{t.symbol}</div>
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
