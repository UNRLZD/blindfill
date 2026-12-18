import { useMemo, useState } from "react";
import type { ChainId } from "@unrlzd/blindfill";
import { ChevronsLeft, ChevronsRight, Search, Star } from "lucide-react";
import type { CatalogToken } from "../api.js";
import { resolveExactDexName } from "../components/TokenFeedRail.js";
import { CHAIN_META, formatCompactUsd, formatTokenPrice, formatTriPct } from "./format.js";

type SortTab = "trending" | "gainers" | "volume" | "watchlist";

const SORT_TABS: readonly { id: SortTab; label: string }[] = [
  { id: "trending", label: "Trending" },
  { id: "gainers", label: "Gainers" },
  { id: "volume", label: "Volume" },
  { id: "watchlist", label: "Watchlist" },
];

const CHAIN_FILTERS: readonly { id: "all" | ChainId; label: string; icon?: string }[] = [
  { id: "all", label: "All" },
  { id: "solana", label: "SOL", icon: "/chains/sol.png" },
  { id: "base", label: "BASE", icon: "/chains/base.svg" },
  { id: "robinhood", label: "HOOD", icon: "/chains/hood.svg" },
  { id: "bnb", label: "BNB", icon: "/chains/bnb.svg" },
  { id: "near", label: "NEAR", icon: "/chains/near.svg" },
];

export function MvpTokenAvatar(props: {
  readonly token: CatalogToken;
  readonly size?: number;
  readonly showChain?: boolean;
}) {
  const [broken, setBroken] = useState(false);
  const size = props.size ?? 34;
  const ch = CHAIN_META[props.token.chain];
  const dotSize = size >= 36 ? 14 : 13;

  return (
    <span className="mvp-avatar" style={{ width: size, height: size }}>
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
        <span className="mvp-avatar-mono">{props.token.symbol.slice(0, 2).toUpperCase()}</span>
      )}
      {props.showChain !== false && (
        <img src={ch.icon} alt={ch.short} className="mvp-avatar-chain" width={dotSize} height={dotSize} />
      )}
    </span>
  );
}

export function TokenFeedBody(props: {
  readonly catalog: readonly CatalogToken[];
  readonly selectedKey: string;
  readonly tickFlash: Readonly<Record<string, "up" | "down">>;
  readonly query: string;
  readonly onQueryChange: (q: string) => void;
  readonly watchlist: ReadonlySet<string>;
  readonly onToggleWatch: (key: string) => void;
  readonly onSelectToken: (t: CatalogToken) => void;
}) {
  const [sortTab, setSortTab] = useState<SortTab>("trending");
  const [chainFilter, setChainFilter] = useState<"all" | ChainId>("all");

  const filtered = useMemo(() => {
    const q = props.query.trim().toLowerCase();
    const list = props.catalog.filter((t) => {
      const key = `${t.chain}:${t.address.toLowerCase()}`;
      if (sortTab === "watchlist" && !props.watchlist.has(key)) return false;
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

    if (sortTab === "gainers") {
      return [...list].sort((a, b) => (b.change24hPct ?? -9999) - (a.change24hPct ?? -9999));
    }
    if (sortTab === "volume") {
      return [...list].sort((a, b) => (b.vol24hUsd ?? 0) - (a.vol24hUsd ?? 0));
    }
    return list;
  }, [props.catalog, props.query, sortTab, chainFilter, props.watchlist]);

  return (
    <>
      {/* Sort Tabs */}
      <div className="mvp-rail-sorts" role="tablist" aria-label="Sort tokens">
        {SORT_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={sortTab === tab.id}
            className={`mvp-rail-sort-btn ${sortTab === tab.id ? "active" : ""}`}
            onClick={() => setSortTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Chain Filter Pills with Real Chain Logos */}
      <div className="mvp-rail-chains" role="tablist" aria-label="Filter by chain">
        {CHAIN_FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            role="tab"
            aria-selected={chainFilter === f.id}
            className={`mvp-rail-chain-btn ${chainFilter === f.id ? "active" : ""}`}
            onClick={() => setChainFilter(f.id)}
          >
            {f.icon && <img src={f.icon} alt="" width={12} height={12} className="mvp-rail-chain-ico" />}
            <span>{f.label}</span>
          </button>
        ))}
      </div>

      {/* Search Input */}
      <div className="mvp-rail-search">
        <Search size={13} strokeWidth={2} />
        <input
          type="text"
          placeholder="Search symbol or address"
          value={props.query}
          onChange={(e) => props.onQueryChange(e.target.value)}
          aria-label="Filter tokens"
        />
        {props.query && (
          <button
            type="button"
            className="mvp-rail-search-clear"
            onClick={() => props.onQueryChange("")}
            aria-label="Clear filter"
          >
            ×
          </button>
        )}
      </div>

      {/* Token Rows */}
      <div className="mvp-rail-list">
        {filtered.length === 0 ? (
          <div className="mvp-rail-empty">
            {sortTab === "watchlist"
              ? "Star tokens to build your watchlist."
              : props.catalog.length === 0
                ? "Loading catalog..."
                : "No matching tokens"}
          </div>
        ) : (
          filtered.map((t) => {
            const key = `${t.chain}:${t.address.toLowerCase()}`;
            const active = key === props.selectedKey;
            const flash = props.tickFlash[key];
            const starred = props.watchlist.has(key);
            const tri = formatTriPct(t.change24hPct);
            const primaryMetric =
              t.mcapUsd && t.mcapUsd > 0
                ? { val: formatCompactUsd(t.mcapUsd), unit: "MC" }
                : { val: formatCompactUsd(t.vol24hUsd), unit: "VOL" };

            return (
              <div
                key={key}
                className={`mvp-tok-row ${active ? "selected" : ""} ${flash ? `flash-${flash}` : ""}`}
              >
                <button
                  type="button"
                  className="mvp-tok-row-main"
                  onClick={() => props.onSelectToken(t)}
                >
                  <div className="mvp-tok-left">
                    <MvpTokenAvatar token={t} size={32} />
                    <div className="mvp-tok-meta">
                      <div className="mvp-tok-sym">{t.symbol}</div>
                      <div className="mvp-tok-price num">{formatTokenPrice(t.priceUsd)}</div>
                    </div>
                  </div>
                  <div className="mvp-tok-right num">
                    <div className="mvp-tok-mc">
                      <span>{primaryMetric.val}</span>
                      <span className="mvp-tok-mc-unit">{primaryMetric.unit}</span>
                    </div>
                    <div className={`mvp-tok-chg ${tri.cls}`}>{tri.text}</div>
                  </div>
                </button>
                <button
                  type="button"
                  className={`mvp-tok-star ${starred ? "on" : ""}`}
                  aria-label={starred ? `Unstar ${t.symbol}` : `Star ${t.symbol}`}
                  aria-pressed={starred}
                  onClick={(e) => {
                    e.stopPropagation();
                    props.onToggleWatch(key);
                  }}
                >
                  <Star size={12} fill={starred ? "currentColor" : "none"} />
                </button>
              </div>
            );
          })
        )}
      </div>
    </>
  );
}

export function RetractableRail(props: {
  readonly catalog: readonly CatalogToken[];
  readonly selectedKey: string;
  readonly tickFlash: Readonly<Record<string, "up" | "down">>;
  readonly query: string;
  readonly onQueryChange: (q: string) => void;
  readonly collapsed: boolean;
  readonly onToggleCollapsed: () => void;
  readonly watchlist: ReadonlySet<string>;
  readonly onToggleWatch: (key: string) => void;
  readonly onSelectToken: (t: CatalogToken) => void;
}) {
  return (
    <aside
      className={`mvp-rail ${props.collapsed ? "is-collapsed" : "is-expanded"}`}
      aria-label="Tokens feed"
      data-testid="mvp-rail"
    >
      {props.collapsed ? (
        <>
          <button
            type="button"
            className="mvp-rail-expand-btn"
            onClick={props.onToggleCollapsed}
            title="Expand token rail"
            aria-label="Expand token rail"
            data-testid="rail-expand-btn"
          >
            <ChevronsRight size={16} />
          </button>

          <div className="mvp-rail-slim-list">
            {props.catalog.map((t) => {
              const key = `${t.chain}:${t.address.toLowerCase()}`;
              const active = key === props.selectedKey;
              const flash = props.tickFlash[key];
              const tri = formatTriPct(t.change24hPct);
              const tip = `${t.symbol} (${CHAIN_META[t.chain].label}) · ${formatTokenPrice(t.priceUsd)} · ${tri.text}`;
              return (
                <button
                  key={key}
                  type="button"
                  className={`mvp-slim-row ${active ? "selected" : ""} ${flash ? `flash-${flash}` : ""}`}
                  title={tip}
                  aria-label={tip}
                  onClick={() => props.onSelectToken(t)}
                >
                  <MvpTokenAvatar token={t} size={32} />
                </button>
              );
            })}
          </div>
        </>
      ) : (
        <>
          <div className="mvp-rail-head">
            <span className="mvp-rail-title">Tokens</span>
            <button
              type="button"
              className="mvp-rail-collapse-btn"
              onClick={props.onToggleCollapsed}
              title="Collapse token rail"
              aria-label="Collapse token rail"
              data-testid="rail-collapse-btn"
            >
              <ChevronsLeft size={16} />
            </button>
          </div>

          <TokenFeedBody
            catalog={props.catalog}
            selectedKey={props.selectedKey}
            tickFlash={props.tickFlash}
            query={props.query}
            onQueryChange={props.onQueryChange}
            watchlist={props.watchlist}
            onToggleWatch={props.onToggleWatch}
            onSelectToken={props.onSelectToken}
          />
        </>
      )}
    </aside>
  );
}
