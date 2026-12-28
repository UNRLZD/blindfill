/** The lower card's proof: what the token's chain has of a trade and what it has not, beside the wallets that were bought into. */
import { ArrowUpRight, ExternalLink } from "lucide-react";
import type { ChainId } from "@unrlzd/blindfill";
import type { PositionRecord } from "../api.js";
import { DotPrivacyShield } from "../mvp/dotArt/ConfidentialDotArt.js";
import { CHAIN_META, formatRelativeAge, shortAddr } from "../mvp/format.js";
import type { ProofView } from "./ProofWindow.js";

const SEEN = ["Token", "Amount", "Time", "A new address"];
const NOT_SEEN = ["Your account", "Your private cash", "Funding source", "Your other wallets"];

export function ProofPanel(props: {
  readonly chain: ChainId;
  readonly symbol: string;
  readonly positions: readonly PositionRecord[];
  readonly solver: { readonly valueText: string; readonly verified: boolean };
  readonly onOpen: (view: ProofView) => void;
}) {
  const chain = CHAIN_META[props.chain].label;
  return (
    <div className="proof-panel" data-testid="privacy-shield-panel">
      <button
        type="button"
        className="proof-panel-art"
        data-testid="proof-panel-open"
        onClick={() => props.onOpen("visibility")}
      >
        <DotPrivacyShield size={112} testId="shield-vault-art" />
        <b>
          Private execution
          <ArrowUpRight size={15} strokeWidth={1.8} />
        </b>
      </button>

      <div className="proof-panel-lists">
        <div>
          <h3>On {chain}</h3>
          <ul>
            {SEEN.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        </div>
        <div>
          <h3>Not on {chain}</h3>
          <ul>
            {NOT_SEEN.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        </div>
      </div>

      <div className="proof-panel-side">
        <button
          type="button"
          className="proof-panel-solver"
          data-testid="mvp-shield-enclave-row"
          onClick={() => props.onOpen("attestation")}
        >
          <span>Solver</span>
          <b data-ok={props.solver.verified || undefined}>{props.solver.valueText}</b>
        </button>
        {props.positions.length > 0 ? (
          <ul className="proof-panel-wallets num">
            {props.positions.slice(0, 20).map((p) => (
              <li key={p.id}>
                <span>
                  <b>{shortAddr(p.walletAddressW, 5, 4)}</b>
                  <small>
                    ${(p.initialUsdSpent ?? p.usdSpent).toFixed(2)} {p.tokenSymbol}, {formatRelativeAge(p.openedAtMs)}
                  </small>
                </span>
                <span>
                  <a href={p.buyExplorerUrl} target="_blank" rel="noopener noreferrer">
                    Buy
                    <ExternalLink size={11} />
                  </a>
                  {p.sellExplorerUrl && (
                    <a href={p.sellExplorerUrl} target="_blank" rel="noopener noreferrer">
                      Sell
                      <ExternalLink size={11} />
                    </a>
                  )}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p data-testid="privacy-shield-empty">Buy {props.symbol} and its new wallet shows here.</p>
        )}
      </div>
    </div>
  );
}
