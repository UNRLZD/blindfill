import { useMemo, useState } from "react";
import type { ChainId } from "@unrlzd/blindfill";
import { ChevronsLeft, ChevronsRight, Search, Star } from "lucide-react";
import type { CatalogToken } from "../api.js";
import { contractSuffixes } from "../lib/launchpad.js";
import { resolveExactDexName, TokenAvatar as MvpTokenAvatar, TokenSymbol } from "../components/TokenFeedRail.js";
import { Pane } from "../look/Glass.js";
import { CHAIN_META, formatCompactUsd, formatTokenPrice, formatTriPct } from "./format.js";

type SortTab = "trending" | "gainers" | "volume" | "watchlist";

const SORT_TABS: readonly { id: SortTab; label: string }[] = [
  { id: "trending", label: "Trending" },
  { id: "gainers", label: "Gainers" },
  { id: "volume", label: "Volume" },
  { id: "watchlist", label: "Watchlist" },
];

const CHAIN_FILTERS: readonly { id: "all" | ChainId; label: string }[] = [
  { id: "all", label: "All" },
  { id: "solana", label: "SOL" },
  { id: "base", label: "BASE" },
  { id: "robinhood", label: "HOOD" },
  { id: "bnb", label: "BNB" },
  { id: "near", label: "NEAR" },
];

export { MvpTokenAvatar };

export function TokenFeedBody(props: {
  readonly catalog: readonly CatalogToken[];
  readonly selectedKey: string;
  readonly tickFlash: Readonly<Record<string, "up" | "down">>;
  readonly query: string;
  readonly onQueryChange: (q: string) => void;
  readonly watchlist: ReadonlySet<string>;
  readonly onToggleWatch: (key: string) => void;
  readonly onSelectToken: (t: CatalogToken) => void;
  /** In the picker sheet: chain logos, bigger rows, the price on the right. */
  readonly sheet?: boolean;
}) {
  const [sortTab, setSortTab] = useState<SortTab>("trending");
  const [chainFilter, setChainFilter] = useState<"all" | ChainId>("all");

  const suffixes = useMemo(() => contractSuffixes(props.catalog), [props.catalog]);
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

      {/* Sort Tabs */}
      <div className="mvp-rail-sorts" role="tablist" aria-label="Sort tokens">
        {SORT_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={sortTab === tab.id}
            aria-label={tab.label}
            title={tab.id === "watchlist" ? tab.label : undefined}
            className={`mvp-rail-sort-btn ${sortTab === tab.id ? "active" : ""}`}
            onClick={() => setSortTab(tab.id)}
          >
            {tab.id === "watchlist" ? <Star size={14} aria-hidden="true" /> : tab.label}
          </button>
        ))}
      </div>

      {/* Chain Filter Pills */}
      <div className="mvp-rail-chains" role="tablist" aria-label="Filter by chain">
        {CHAIN_FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            role="tab"
            aria-selected={chainFilter === f.id}
            className={`mvp-rail-chain-btn ${chainFilter === f.id ? "active" : ""}`}
            title={f.id === "all" ? "All chains" : CHAIN_META[f.id].label}
            onClick={() => setChainFilter(f.id)}
          >
            {props.sheet && f.id !== "all" && <img src={CHAIN_META[f.id].icon} alt="" />}
            <span>{f.label}</span>
          </button>
        ))}
      </div>

      {/* Token Rows */}
      <div className="mvp-rail-list">
        {filtered.length === 0 ? (
          <div className="mvp-rail-empty">
            {sortTab === "watchlist"
              ? "Star tokens to build your watchlist."
              : props.catalog.length === 0
                ? "Loading tokens"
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
            const size = `${primaryMetric.val} ${primaryMetric.unit === "MC" ? "mcap" : "vol"}`;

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
                    <MvpTokenAvatar token={t} size={props.sheet ? 44 : 32} />
                    <div className="mvp-tok-meta">
                      <div className="mvp-tok-sym">
                        <TokenSymbol token={t} suffix={suffixes.get(`${t.chain}:${t.address}`)} />
                      </div>
                      <div className="mvp-tok-price num">{props.sheet ? size : formatTokenPrice(t.priceUsd)}</div>
                    </div>
                  </div>
                  <div className="mvp-tok-right num">
                    <div className="mvp-tok-mc">
                      <span>{props.sheet ? formatTokenPrice(t.priceUsd) : primaryMetric.val}</span>
                      {!props.sheet && <span className="mvp-tok-mc-unit">{primaryMetric.unit}</span>}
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
                  <Star size={props.sheet ? 17 : 12} fill={starred ? "currentColor" : "none"} />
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
      className={`mvp-rail glass ${props.collapsed ? "is-collapsed" : "is-expanded"}`}
      aria-label="Tokens feed"
      data-testid="mvp-rail"
    >
      <Pane />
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
              const tip = `${t.symbol} · ${t.address} (${CHAIN_META[t.chain].label}) · ${formatTokenPrice(t.priceUsd)} · ${tri.text}`;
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
            <span className="mvp-rail-title">Markets</span>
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
