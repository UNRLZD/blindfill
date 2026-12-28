/**
 * One notice for one trade, from the press to the end. What this page does itself (a new wallet, a price, a signature) is
 * shown as it happens; the payment and the purchase run inside the solver and answer together, so that stretch is shown
 * as running, with the real clock, and never as a made-up step.
 */
import { useEffect, useState } from "react";
import type { ChainId } from "@unrlzd/blindfill";
import { AlertTriangle, Check, ExternalLink, X } from "lucide-react";
import { toast } from "sonner";
import type { CatalogToken } from "../api.js";
import { TokenAvatar } from "../components/TokenFeedRail.js";
import { CHAIN_META, shortAddr } from "../mvp/format.js";
import { Redact } from "../proof/Redact.js";

export interface TradeNotice {
  readonly kind: "buy" | "sell";
  readonly phase: "run" | "done" | "failed";
  readonly symbol: string;
  readonly chain: ChainId;
  readonly token?: CatalogToken;
  readonly dex: string;
  readonly startedAt: number;
  /** the last step this page finished, without its wallet prefix */
  readonly step?: string;
  /** which wallet of an order over several, from 1 */
  readonly wallet?: number;
  readonly title?: string;
  readonly detail?: string;
  readonly receipt?: { readonly address: string; readonly trader: string; readonly url?: string };
  readonly txUrl?: string;
  readonly onProof?: () => void;
}

const ID = "trade";

const NOW: Readonly<Record<string, readonly [string, number]>> = {
  "": ["Making a new wallet", 0.08],
  "derive-w": ["Getting a price", 0.2],
  "solver-quote": ["Signing on this device", 0.32],
  "sell-prepare": ["Signing on this device", 0.24],
};

/** what is happening now, how far this page's own part is, and whether the solver has it */
export function nowOf(n: Pick<TradeNotice, "kind" | "step" | "dex">): readonly [string, number, boolean] {
  const known = NOW[n.step ?? ""];
  if (n.kind === "sell" && !n.step) return ["Getting a price", 0.08, false];
  if (known) return [known[0], known[1], false];
  return [n.kind === "buy" ? `Paying and buying on ${n.dex}` : `Selling on ${n.dex}`, 0.44, true];
}

function Clock({ from }: { from: number }) {
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    const id = setInterval(() => setNow(performance.now()), 100);
    return () => clearInterval(id);
  }, []);
  return <span className="tt-clock num">{(Math.max(0, now - from) / 1000).toFixed(1)}s</span>;
}

/** your account goes to dots a moment after the trade is done: what the chain has, and what it has not */
function Receipt({ n }: { n: TradeNotice }) {
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => setHidden(true), 900);
    return () => clearTimeout(id);
  }, []);
  if (!n.receipt) return null;
  return (
    <>
      <dl className="tt-receipt">
        <div>
          <dt>Receiving address</dt>
          <dd>
            {n.receipt.url ? (
              <a href={n.receipt.url} target="_blank" rel="noopener noreferrer">
                {shortAddr(n.receipt.address, 5, 4)}
                <ExternalLink size={12} />
              </a>
            ) : (
              shortAddr(n.receipt.address, 5, 4)
            )}
          </dd>
        </div>
        <div>
          <dt>Your account</dt>
          <dd>
            <Redact text={shortAddr(n.receipt.trader, 6, 4)} hidden={hidden} />
          </dd>
        </div>
      </dl>
      {n.onProof && (
        <button
          type="button"
          className="tt-proof"
          data-testid="trade-toast-proof"
          onClick={n.onProof}
        >
          Who can see this trade?
        </button>
      )}
    </>
  );
}

function TradeToast({ n }: { n: TradeNotice }) {
  const [text, done, open] = nowOf(n);
  const title =
    n.title ?? `${n.kind === "buy" ? "Buying" : "Selling"} ${n.symbol}`;
  const line =
    n.phase === "run" ? (n.wallet && n.wallet > 1 ? `${text}, wallet ${n.wallet}` : text) : n.detail;
  return (
    <div
      className="tt glass-float"
      data-phase={n.phase}
      data-testid="trade-toast"
      role={n.phase === "failed" ? "alert" : "status"}
    >
      <div className="tt-top">
        <span className="tt-face">
          {n.token ? (
            <TokenAvatar token={n.token} size={40} />
          ) : (
            <img src={CHAIN_META[n.chain].icon} alt="" width={40} height={40} />
          )}
          {n.phase === "run" && <i className="tt-ring" aria-hidden="true" />}
          {n.phase === "done" && (
            <i className="tt-mark">
              <Check size={12} strokeWidth={3} />
            </i>
          )}
          {n.phase === "failed" && (
            <i className="tt-mark bad">
              <AlertTriangle size={11} strokeWidth={2.4} />
            </i>
          )}
        </span>
        <span className="tt-words">
          <b>{title}</b>
          <span key={line}>{line}</span>
        </span>
        {n.phase === "run" ? (
          <Clock from={n.startedAt} />
        ) : (
          <span className="tt-end">
            {n.txUrl && !n.receipt && (
              <a href={n.txUrl} target="_blank" rel="noopener noreferrer" aria-label="View on explorer">
                <ExternalLink size={14} />
              </a>
            )}
            <button type="button" aria-label="Close" onClick={() => toast.dismiss(ID)}>
              <X size={14} />
            </button>
          </span>
        )}
      </div>
      <div className="tt-fold" data-open={n.phase === "run" || undefined}>
        <div>
          <div className="tt-line" data-open={open || undefined} style={{ "--done": done } as React.CSSProperties} />
        </div>
      </div>
      <div className="tt-fold" data-open={(n.phase === "done" && Boolean(n.receipt)) || undefined}>
        <div>{n.phase === "done" && <Receipt n={n} />}</div>
      </div>
    </div>
  );
}

/** a finished notice makes room for a window; a trade still running keeps its own */
export function closeTrade(): void {
  toast.dismiss(ID);
}

export function showTrade(n: TradeNotice): void {
  toast.custom(() => <TradeToast n={n} />, {
    id: ID,
    duration: n.phase === "run" ? Number.POSITIVE_INFINITY : 10_000,
  });
}
