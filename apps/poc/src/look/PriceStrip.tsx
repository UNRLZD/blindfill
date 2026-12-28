import { useMemo, type CSSProperties } from "react";
import type { CatalogToken, TickerQuote } from "../api.js";
import { TokenAvatar } from "../components/TokenFeedRail.js";
import { formatTokenPrice, formatTriPct } from "../mvp/format.js";

const HOT_COUNT = 12;
const MAJOR_LOGOS: Readonly<Record<string, string>> = {
  BTC: "/logos/btc.png",
  ETH: "/logos/eth.svg",
  SOL: "/logos/sol.svg",
  BNB: "/chains/bnb.svg",
  NEAR: "/chains/near.svg",
};

/** The footer prices: the majors, then the tokens leading the Trending tab, moving slowly. */
export function PriceStrip(props: {
  readonly majors: readonly string[];
  readonly tickers: readonly TickerQuote[];
  readonly trending: readonly CatalogToken[];
}) {
  const items = useMemo(() => {
    const quotes = props.majors.flatMap((sym) => props.tickers.find((q) => q.symbol.toUpperCase() === sym) ?? []);
    // A change of exactly zero means the market feed has no figure for that token.
    const hot = props.trending.filter((t) => {
      const sym = t.symbol.toUpperCase();
      return t.priceUsd > 0 && t.change24hPct && !props.majors.some((m) => sym === m || sym === `W${m}`);
    });
    return [
      ...quotes.map((q) => ({
        key: q.symbol,
        ...q,
        logo: <img className="price-strip-coin" src={MAJOR_LOGOS[q.symbol.toUpperCase()]} alt="" />,
      })),
      ...hot.slice(0, HOT_COUNT).map((t) => ({
        key: `${t.chain}:${t.address}`,
        ...t,
        logo: <TokenAvatar token={t} size={20} />,
      })),
    ];
  }, [props.majors, props.tickers, props.trending]);

  // Two copies run end to end, so the loop has no visible start.
  return (
    <div className="mvp-ticker-left num">
      <div className="price-strip" style={{ "--strip-time": `${items.length * 7}s` } as CSSProperties}>
        {[false, true].map((copy) => (
          <div key={String(copy)} className="price-strip-run" aria-hidden={copy || undefined}>
            {items.map((t) => {
              const tri = formatTriPct(t.change24hPct);
              return (
                <span key={t.key} className="mvp-ticker-item">
                  {t.logo}
                  <span className="mvp-ticker-sym">{t.symbol}</span>
                  <span className="mvp-ticker-price">{formatTokenPrice(t.priceUsd)}</span>
                  <span className={tri.cls}>{tri.text}</span>
                </span>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
