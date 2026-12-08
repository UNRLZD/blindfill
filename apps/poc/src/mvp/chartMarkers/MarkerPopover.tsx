import { ExternalLink, X } from "lucide-react";
import {
  formatCompactUsd,
  formatRelativeAge,
  formatTokenPrice,
  formatTokenQty,
  shortAddr,
} from "../format.js";
import type { MarkerHit } from "./layer.js";

export function MarkerPopover(props: {
  readonly hit: MarkerHit;
  readonly hostWidth: number;
  readonly hostHeight: number;
  readonly pinned: boolean;
  readonly mcMode: boolean;
  readonly scaleFactor: number;
  readonly onClose: () => void;
}) {
  const { hit, hostWidth, hostHeight, pinned, mcMode, scaleFactor } = props;
  const c = hit.cluster;
  const isBuy = c.side === "buy";

  const cardW = Math.min(260, Math.max(216, hostWidth - 16));
  const rawLeft = hit.x + 16 + cardW > hostWidth - 8 ? hit.x - 16 - cardW : hit.x + 16;
  const left = Math.max(8, Math.min(hostWidth - cardW - 8, rawLeft));
  const openUp = hit.y > hostHeight * 0.56;

  const fmtPrice = (p: number) =>
    mcMode ? formatCompactUsd(p * scaleFactor) : formatTokenPrice(p);

  const primary = c.fills[0]!;
  const ageText = primary.approximateTime ? "Session fill" : `${formatRelativeAge(primary.timeMs)} ago`;

  return (
    <div
      className="mvp-marker-card"
      data-testid="chart-marker-popover"
      data-side={c.side}
      data-pinned={pinned}
      style={{
        left,
        width: cardW,
        ...(openUp
          ? { bottom: Math.max(8, hostHeight - hit.y + 12) }
          : { top: Math.max(8, hit.y + 12) }),
        pointerEvents: pinned ? "auto" : "none",
      }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="mvp-mc-head">
        <div className="mvp-mc-head-l">
          <span className={`mvp-mc-side ${isBuy ? "buy" : "sell"}`}>
            {isBuy ? "BUY" : "SELL"}
          </span>
          <span className="mvp-mc-usd num">${c.totalUsd.toFixed(2)}</span>
          <span className="mvp-mc-qty num">
            {formatTokenQty(c.totalTokens)} {primary.symbol}
          </span>
        </div>
        {pinned && (
          <button
            type="button"
            className="mvp-mc-close"
            aria-label="Close trade card"
            onClick={props.onClose}
          >
            <X size={13} />
          </button>
        )}
      </div>

      {c.count === 1 ? (
        <div className="mvp-mc-meta num">
          <div className="mvp-mc-row">
            <span className="mvp-mc-k">{mcMode ? "Fill MCap" : "Fill price"}</span>
            <span className="mvp-mc-v">{fmtPrice(primary.priceUsd)}</span>
          </div>
          <div className="mvp-mc-row">
            <span className="mvp-mc-k">Filled</span>
            <span className="mvp-mc-v">{ageText}</span>
          </div>
          <div className="mvp-mc-row">
            <span className="mvp-mc-k">Fresh wallet</span>
            <span className="mvp-mc-v" title={primary.walletAddressW}>
              W_{primary.walletIndex} · {shortAddr(primary.walletAddressW, 4, 4)}
            </span>
          </div>
          <div className="mvp-mc-foot">
            {primary.explorerUrl ? (
              <a
                href={primary.explorerUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="mvp-mc-txlink"
              >
                <span>Tx</span>
                <ExternalLink size={11} />
              </a>
            ) : (
              <span className="mvp-mc-hint">Zero wallet link</span>
            )}
            {!pinned && <span className="mvp-mc-hint">Click to pin</span>}
          </div>
        </div>
      ) : (
        <div className="mvp-mc-multi num">
          <div className="mvp-mc-row">
            <span className="mvp-mc-k">
              {c.count} {isBuy ? "buys" : "sells"} · avg
            </span>
            <span className="mvp-mc-v">{fmtPrice(c.avgPriceUsd)}</span>
          </div>
          <div className="mvp-mc-list">
            {c.fills.slice(0, 4).map((f) => (
              <div key={f.id} className="mvp-mc-item">
                <span>
                  ${f.amountUsd.toFixed(2)} · W_{f.walletIndex}
                </span>
                <span className="mvp-mc-item-r">
                  <span>{f.approximateTime ? "Session fill" : formatRelativeAge(f.timeMs)}</span>
                  {f.explorerUrl && (
                    <a
                      href={f.explorerUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mvp-mc-txlink"
                    >
                      <span>Tx</span>
                      <ExternalLink size={10} />
                    </a>
                  )}
                </span>
              </div>
            ))}
          </div>
          {!pinned && <div className="mvp-mc-hint">Click marker to pin &amp; open Tx</div>}
        </div>
      )}
    </div>
  );
}
