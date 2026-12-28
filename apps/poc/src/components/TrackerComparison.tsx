import { useMemo, useState } from "react";
import { ArrowUpRight, Check, ChevronDown, Copy, EyeOff, ShieldCheck, Unlink } from "lucide-react";
import { toast } from "sonner";
import type { CatalogToken, PositionRecord } from "../api.js";
import {
  groupClosedPositionsByToken,
  groupOpenPositionsByToken,
  tokenGroupKey,
  type AggregatedTokenPosition,
} from "../lib/positionGroups.js";
import { formatSignedPct, formatSignedUsd, formatTokenQty } from "../mvp/format.js";
import { Pane } from "../look/Glass.js";
import { CHAIN_META, TokenAvatar } from "./TokenFeedRail.js";
import { DotLinkBreaker } from "./UnrlzdDotArt.js";
import "../styles/poc.css";

const SELL_PCTS = [25, 50, 75, 100] as const;

function explorerName(chain: PositionRecord["chain"]): string {
  switch (chain) {
    case "solana":
      return "Solscan";
    case "base":
      return "Basescan";
    case "near":
      return "Nearblocks";
    case "bnb":
      return "BscScan";
    case "robinhood":
      return "Robinhood Explorer";
  }
}

export function TrackerComparison(props: {
  readonly farAccountId: string;
  readonly positions: readonly PositionRecord[];
  readonly catalog: readonly CatalogToken[];
  readonly extraPrices?: Readonly<Record<string, number>>;
  readonly busy: boolean;
  readonly busyPositionId: string | null;
  readonly onSellGroup: (wallets: readonly PositionRecord[], pct?: number) => void | Promise<void>;
}) {
  const [copiedId, setCopiedId] = useState(false);
  const [activeSell, setActiveSell] = useState<{ key: string; pct: number } | null>(null);
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());

  const openGroups = useMemo(
    () => groupOpenPositionsByToken(props.positions, props.catalog, props.extraPrices),
    [props.positions, props.catalog, props.extraPrices],
  );
  const closedGroups = useMemo(
    () => groupClosedPositionsByToken(props.positions),
    [props.positions],
  );
  const openValueUsd = useMemo(
    () => openGroups.reduce((sum, g) => sum + g.totalValueUsd, 0),
    [openGroups],
  );
  const openSpentUsd = useMemo(
    () => openGroups.reduce((sum, g) => sum + g.totalSpentUsd, 0),
    [openGroups],
  );
  const pricedSpentUsd = useMemo(
    () => openGroups.filter((g) => g.hasLivePrice).reduce((sum, g) => sum + g.totalSpentUsd, 0),
    [openGroups],
  );
  const anyLivePrice = useMemo(
    () => openGroups.some((g) => g.hasLivePrice),
    [openGroups],
  );
  const openPnlUsd = openValueUsd - openSpentUsd;
  const openPnlPct = pricedSpentUsd > 0 ? (openPnlUsd / pricedSpentUsd) * 100 : 0;

  /** the token's own face where the list knows it, else its chain */
  function face(group: { readonly key: string; readonly chain: PositionRecord["chain"] }) {
    const token = props.catalog.find((t) => tokenGroupKey(t.chain, t.address) === group.key);
    if (token) return <TokenAvatar token={token} size={34} />;
    const ch = CHAIN_META[group.chain];
    return <img className="ep-pos-chain" src={ch.icon} alt={ch.label} width={34} height={34} />;
  }

  function copyAccount() {
    navigator.clipboard?.writeText(props.farAccountId).then(() => {
      setCopiedId(true);
      toast.success("Private account copied");
      setTimeout(() => setCopiedId(false), 1400);
    }).catch(() => {});
  }

  function toggleExpanded(key: string) {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  async function triggerSell(group: AggregatedTokenPosition, pct: number) {
    if (props.busy) return;
    setActiveSell({ key: group.key, pct });
    try {
      await props.onSellGroup(group.wallets, pct);
    } finally {
      setActiveSell(null);
    }
  }

  return (
    <section className="ep-proof-col" aria-label="Your private view and tracker comparison">
      <div className="glass ep-view-card">
      <Pane />
      <div className="ep-proof-head">
        <span className="poc-col-title">Your Private View</span>
      </div>

      <div className="ep-proof-scroll">
        <div className="ep-summary-strip">
          <div className="ep-summary-cell" data-testid="poc-open-value-cell">
            <div className="ep-field-label">Open Value</div>
            <div className="ep-summary-val num" data-testid="poc-open-value">
              ${openValueUsd.toFixed(2)}
            </div>
            {openGroups.length > 0 && anyLivePrice && (
              <div
                className={`ep-summary-pnl num ${openPnlUsd > 0 ? "pos" : openPnlUsd < 0 ? "neg" : "td-muted"}`}
                data-testid="poc-open-pnl"
              >
                {formatSignedUsd(openPnlUsd)} ({formatSignedPct(openPnlPct)})
              </div>
            )}
          </div>
          <div className="ep-summary-cell">
            <div className="ep-field-label">Private Account</div>
            <div className="ep-acct-row">
              <span className="ep-acct-id num">
                {props.farAccountId.slice(0, 6)}…{props.farAccountId.slice(-5)}
              </span>
              <button
                type="button"
                className={`ep-action-btn ${copiedId ? "is-copied" : ""}`}
                onClick={copyAccount}
              >
                {copiedId ? <Check size={10} /> : <Copy size={10} />}
                <span>{copiedId ? "Copied" : "Copy"}</span>
              </button>
            </div>
          </div>
        </div>

        {openGroups.length === 0 && closedGroups.length === 0 ? (
          <div className="ep-pos-empty">
            <div className="ep-pos-empty-breaker-wrap">
              <DotLinkBreaker variant="card" className="ep-pos-empty-breaker" />
            </div>
            <p className="ep-pos-empty-copy">
              Track positions across 5 chains (Solana, Base, Robinhood, BNB, NEAR). Sell part or all of a position for private USDC.
            </p>
          </div>
        ) : (
          <div className="flat-list">
            {openGroups.map((group) => {
              const ch = CHAIN_META[group.chain];
              const exp = explorerName(group.chain);
              const multi = group.wallets.length > 1;
              const isExpanded = multi && expandedKeys.has(group.key);
              const isGroupBusy =
                props.busyPositionId === group.key ||
                activeSell?.key === group.key ||
                group.wallets.some((w) => w.id === props.busyPositionId);
              const solo = group.wallets[0]!;

              return (
                <div
                  key={`open-${group.key}`}
                  className="ep-pos-row"
                  data-testid={`poc-pos-group-${group.key}`}
                >
                  <div className="ep-pos-top-line">
                    <div className="ep-pos-id">
                      {face(group)}
                      <span className="td-sym">{group.tokenSymbol}</span>
                      {multi ? (
                        <button
                          type="button"
                          className="ep-wallet-toggle num"
                          aria-expanded={isExpanded}
                          data-testid={`poc-wallets-toggle-${group.key}`}
                          onClick={() => toggleExpanded(group.key)}
                        >
                          <span>{group.wallets.length} fresh wallets</span>
                          <ChevronDown size={11} className={isExpanded ? "is-open" : undefined} />
                        </button>
                      ) : (
                        <span className="ep-wallet-tag num">
                          Wallet {solo.walletIndex + 1} · {solo.walletAddressW.slice(0, 5)}…{solo.walletAddressW.slice(-4)}
                        </span>
                      )}
                    </div>
                    <span className="ep-pos-meta num">
                      {group.hasLivePrice ? (
                        <>
                          <span className="ep-pos-val">${group.totalValueUsd.toFixed(2)}</span>{" "}
                          <span className={group.pnlUsd > 0 ? "pos" : group.pnlUsd < 0 ? "neg" : "td-muted"}>
                            {formatSignedPct(group.pnlPct)}
                          </span>
                        </>
                      ) : (
                        <>
                          ${group.totalSpentUsd.toFixed(2)} <span className="td-muted">entry</span>
                        </>
                      )}
                      <span className="ep-pos-qty">
                        {formatTokenQty(group.totalTokenQty)} {group.tokenSymbol}
                      </span>
                    </span>
                  </div>

                  {isExpanded && (
                    <div className="ep-wallet-breakdown" data-testid={`poc-wallets-list-${group.key}`}>
                      {group.wallets.map((w) => {
                        const qty = Number(BigInt(w.amountRaw || "0")) / 10 ** w.decimals;
                        const walletValUsd =
                          group.hasLivePrice && group.markPriceUsd !== null
                            ? qty * group.markPriceUsd
                            : w.usdSpent;
                        return (
                          <div key={w.id} className="ep-wallet-item num">
                            <span className="ep-wallet-item-l">
                              <span className="ep-wallet-idx">Wallet {w.walletIndex + 1}</span>
                              <span className="ep-wallet-addr">
                                {w.walletAddressW.slice(0, 6)}…{w.walletAddressW.slice(-4)}
                              </span>
                            </span>
                            <span className="ep-wallet-item-r">
                              <span>
                                ${walletValUsd.toFixed(2)} · {formatTokenQty(qty)}
                              </span>
                              <a
                                href={w.buyExplorerUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="ep-link-inline"
                              >
                                <span>{exp}</span>
                                <ArrowUpRight size={10} strokeWidth={2} />
                              </a>
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  <div className="ep-sell-strip" role="group" aria-label={`Sell ${group.tokenSymbol} percentage`}>
                    {SELL_PCTS.map((pct) => {
                      const isThisBusy = isGroupBusy && (activeSell?.pct === pct || (!activeSell && pct === 100));
                      return (
                        <button
                          key={pct}
                          type="button"
                          className={`ep-sell-pct-btn ${pct === 100 ? "is-full" : ""}`}
                          disabled={props.busy}
                          onClick={() => void triggerSell(group, pct)}
                        >
                          {isThisBusy ? "..." : `${pct}%`}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}

            {closedGroups.map((group) => {
              const ch = CHAIN_META[group.chain];
              const exp = explorerName(group.chain);
              const multi = group.wallets.length > 1;
              const closedKey = `closed:${group.key}`;
              const isExpanded = multi && expandedKeys.has(closedKey);
              const solo = group.wallets[0]!;

              return (
                <div key={closedKey} className="ep-pos-row is-sold">
                  <div className="ep-pos-top-line">
                    <div className="ep-pos-id">
                      {face(group)}
                      <span className="td-sym">{group.tokenSymbol}</span>
                      {multi ? (
                        <button
                          type="button"
                          className="ep-wallet-toggle num"
                          aria-expanded={isExpanded}
                          onClick={() => toggleExpanded(closedKey)}
                        >
                          <span>{group.wallets.length} fresh wallets</span>
                          <ChevronDown size={11} className={isExpanded ? "is-open" : undefined} />
                        </button>
                      ) : (
                        <span className="ep-wallet-tag num">
                          Wallet {solo.walletIndex + 1} · {solo.walletAddressW.slice(0, 5)}…{solo.walletAddressW.slice(-4)}
                        </span>
                      )}
                    </div>
                    <span className="ep-pos-meta num">${group.totalCostUsd.toFixed(2)}</span>
                  </div>

                  {isExpanded && (
                    <div className="ep-wallet-breakdown">
                      {group.wallets.map((w) => (
                        <div key={w.id} className="ep-wallet-item num">
                          <span className="ep-wallet-item-l">
                            <span className="ep-wallet-idx">Wallet {w.walletIndex + 1}</span>
                            <span className="ep-wallet-addr">
                              {w.walletAddressW.slice(0, 6)}…{w.walletAddressW.slice(-4)}
                            </span>
                          </span>
                          <span className="ep-wallet-item-r">
                            <span className="pos">+${(w.creditedUsd ?? 0).toFixed(2)}</span>
                            {w.sellExplorerUrl && (
                              <a
                                href={w.sellExplorerUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="ep-link-inline"
                              >
                                <span>{exp}</span>
                                <ArrowUpRight size={10} strokeWidth={2} />
                              </a>
                            )}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="ep-pos-sold num">
                    Exited in {(group.lastSellMs / 1000).toFixed(1)}s ·{" "}
                    <span className="pos">+${group.totalCreditedUsd.toFixed(2)}</span> private USDC
                  </div>
                </div>
              );
            })}
          </div>
        )}

      </div>
      </div>

        {/* the same trades, from outside */}
        <div className="ep-tracker-wrap glass">
          <Pane />
          <div className="ep-tracker-head">
            <span className="ep-section-title">What Trackers See</span>
            <span className="ep-tracker-tools">GMGN · Cielo · Bubblemaps</span>
          </div>

          <div className="ep-contrast-grid" aria-label="Tracker visibility split">
            <div className="ep-contrast-col is-tracker">
              <div className="ep-contrast-head">
                <EyeOff size={13} strokeWidth={2} aria-hidden="true" />
                <span>Public Tape</span>
              </div>
              <div className="ep-contrast-item">
                <span className="ep-contrast-k">Sender</span>
                <span className="ep-contrast-v num">Shared solver</span>
              </div>
              <div className="ep-contrast-item">
                <span className="ep-contrast-k">Recipient</span>
                <span className="ep-contrast-v num">Fresh wallet</span>
              </div>
              <div className="ep-contrast-item">
                <span className="ep-contrast-k">Token, Amount</span>
                <span className="ep-contrast-v num">Visible</span>
              </div>
              <div className="ep-contrast-item">
                <span className="ep-contrast-k">Prior Txs</span>
                <span className="ep-contrast-v is-red num">0 txs</span>
              </div>
            </div>

            <div className="ep-contrast-col is-hidden">
              <div className="ep-contrast-head">
                <ShieldCheck size={13} strokeWidth={2} aria-hidden="true" />
                <span>Shielded</span>
              </div>
              <div className="ep-contrast-item">
                <span className="ep-contrast-k">Deposit Source</span>
                <span className="ep-contrast-v is-bright num">Hidden</span>
              </div>
              <div className="ep-contrast-item">
                <span className="ep-contrast-k">Wallet Link</span>
                <span className="ep-contrast-v is-bright num">Broken</span>
              </div>
              <div className="ep-contrast-item">
                <span className="ep-contrast-k">USDC Balance</span>
                <span className="ep-contrast-v is-bright num">Private</span>
              </div>
              <div className="ep-contrast-item">
                <span className="ep-contrast-k">Your IP</span>
                <span className="ep-contrast-v is-bright num">Hidden</span>
              </div>
            </div>
          </div>

          {props.positions.length === 0 ? (
            <div className="ep-proof-hint">
              After a trade, open the receipt on Solscan, Basescan, Robinhood Explorer, BscScan, or Nearblocks.
            </div>
          ) : (
            <div className="ep-proof-list">
              {props.positions.slice(0, 6).map((p) => {
                const ch = CHAIN_META[p.chain];
                const exp = explorerName(p.chain);
                return (
                  <div key={`proof-${p.id}`} className="ep-proof-row">
                    <div className="ep-proof-row-top num">
                      <span className="ep-proof-route">
                        <img
                          src={ch.icon}
                          alt=""
                          width={13}
                          height={13}
                          className={p.chain === "solana" ? "ep-sol-ring" : undefined}
                        />
                        <span className="td-muted">Shared solver</span>
                        <Unlink size={11} className="ep-ico-muted" aria-hidden="true" />
                        <span className="paper-text">
                          {p.walletAddressW.slice(0, 8)}…{p.walletAddressW.slice(-4)}
                        </span>
                      </span>
                      <span className="ep-state-text is-bright">0 prior txs</span>
                    </div>

                    <div className="ep-proof-row-bot">
                      <span>
                        Deposit link: <strong className="paper-text">None</strong>
                      </span>
                      <span className="ep-proof-actions">
                        <a
                          href={p.buyExplorerUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="ep-link-inline num"
                        >
                          <span>{exp} Buy</span>
                          <ArrowUpRight size={11} strokeWidth={2} />
                        </a>
                        {p.sellExplorerUrl && (
                          <a
                            href={p.sellExplorerUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="ep-link-inline num"
                          >
                            <span>Sell</span>
                            <ArrowUpRight size={11} strokeWidth={2} />
                          </a>
                        )}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
    </section>
  );
}
