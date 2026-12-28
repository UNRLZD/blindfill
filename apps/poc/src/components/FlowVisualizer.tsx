import { useState } from "react";
import { ArrowUpRight, Check, ChevronDown, KeyRound, ShieldCheck, Wallet, X } from "lucide-react";
import { motion } from "motion/react";
import type { TraceStep } from "@unrlzd/blindfill";
import type { CatalogToken } from "../api.js";
import { resolveLaunchpad } from "../lib/launchpad.js";
import { formatUserError, type ErrorStage } from "../lib/formatError.js";
import { Pane } from "../look/Glass.js";
import "../styles/poc.css";

interface ChainVisual {
  readonly label: string;
  readonly chainIcon: string;
  readonly dexName: string;
  readonly dexIcon: string;
  readonly dexRound?: boolean;
  readonly rpcBadge?: { readonly name: string; readonly icon: string };
}

function resolveChainVisual(chainText: string): ChainVisual {
  const lower = chainText.toLowerCase();
  if (lower.includes("base")) {
    return {
      label: "Base",
      chainIcon: "/chains/base.svg",
      dexName: "Aerodrome",
      dexIcon: "/logos/aerodrome.png",
      dexRound: true,
    };
  }
  if (lower.includes("robin") || lower.includes("hood")) {
    return {
      label: "Robinhood",
      chainIcon: "/chains/hood.svg",
      dexName: "Uniswap",
      dexIcon: "/logos/uni.svg",
    };
  }
  if (lower.includes("bnb") || lower.includes("bsc")) {
    return {
      label: "BNB Chain",
      chainIcon: "/chains/bnb.svg",
      dexName: "PancakeSwap",
      dexIcon: "/logos/pancakeswap.png",
      dexRound: true,
    };
  }
  if (lower.includes("near")) {
    return {
      label: "NEAR",
      chainIcon: "/chains/near.svg",
      dexName: "Rhea",
      dexIcon: "/logos/rhea-mark.svg",
    };
  }
  return {
    label: "Solana",
    chainIcon: "/chains/sol.png",
    dexName: "Jupiter",
    dexIcon: "/logos/jupiter.jpg",
    dexRound: true,
    rpcBadge: { name: "Helius RPC", icon: "/logos/helius.png" },
  };
}

function resolveChainFromExplorerHost(urlStr: string): ChainVisual | null {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    if (host === "solscan.io" || host.endsWith(".solscan.io")) return resolveChainVisual("solana");
    if (host === "basescan.org" || host.endsWith(".basescan.org")) return resolveChainVisual("base");
    if (host === "bscscan.com" || host.endsWith(".bscscan.com")) return resolveChainVisual("bnb");
    if (
      host === "explorer.robinhood.com" ||
      host === "explorer.testnet.chain.robinhood.com" ||
      host.endsWith(".chain.robinhood.com")
    ) {
      return resolveChainVisual("robinhood");
    }
    if (host === "nearblocks.io" || host.endsWith(".nearblocks.io")) return resolveChainVisual("near");
  } catch {
    return null;
  }
  return null;
}

/** Trust props.activeChainLabel directly; only inspect exact explorerUrl hostnames when needed. */
function inferChain(steps: readonly TraceStep[], activeChainLabel: string): ChainVisual {
  for (let i = steps.length - 1; i >= 0; i--) {
    const url = steps[i]?.explorerUrl;
    if (url) {
      const hit = resolveChainFromExplorerHost(url);
      if (hit) return hit;
    }
  }
  return resolveChainVisual(activeChainLabel);
}

function explorerLabel(url: string): string {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === "solscan.io" || host.endsWith(".solscan.io")) return "Solscan";
    if (host === "basescan.org" || host.endsWith(".basescan.org")) return "Basescan";
    if (host === "bscscan.com" || host.endsWith(".bscscan.com")) return "BscScan";
    if (host === "nearblocks.io" || host.endsWith(".nearblocks.io")) return "Nearblocks";
  } catch {}
  return "Explorer";
}

function shortToken(raw: string): string {
  if (raw.length <= 14) return raw;
  return `${raw.slice(0, 6)}…${raw.slice(-4)}`;
}

function baseStepName(step: string): string {
  return step.replace(/^leg\d+-/, "");
}

function extractWalletPreview(steps: readonly TraceStep[]): string | null {
  for (const s of steps) {
    const base = baseStepName(s.step);
    if (base === "derive-w" && s.detail) {
      const addr = s.detail.split(" ")[0]?.trim();
      if (addr && addr.length >= 10) return shortToken(addr);
    }
    if (base === "sell-sign" && s.detail) {
      const m = s.detail.match(/Key\s+([^\s]+)/);
      if (m?.[1]) return m[1];
    }
  }
  return null;
}

function extractAmountLabel(steps: readonly TraceStep[]): string {
  for (const s of steps) {
    if (!s.detail) continue;
    const m = s.detail.match(/\$[0-9]+(?:\.[0-9]+)?/);
    if (m?.[0]) return `${m[0]} USDC`;
  }
  return "Private USDC";
}

function sumStepMs(steps: readonly TraceStep[], names: readonly string[]): number | null {
  const matched = steps.filter((s) => names.includes(baseStepName(s.step)));
  if (matched.length === 0) return null;
  return matched.reduce((acc, s) => acc + s.ms, 0);
}

function findExplorer(steps: readonly TraceStep[]): { url: string; label: string } | null {
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (s?.explorerUrl) return { url: s.explorerUrl, label: explorerLabel(s.explorerUrl) };
  }
  return null;
}

function sanitizeStepDetail(detail: string | undefined): string | undefined {
  if (!detail) return undefined;
  if (/<!doctype|<html|\bcorrelationId\b|\{\s*"message"\s*:|\b1click\s+is\s+down\b/i.test(detail)) {
    return formatUserError(detail).message;
  }
  return detail;
}

function humanizeStep(step: TraceStep): { title: string; subtitle?: string; tone: "mint" | "blue" } {
  const detail = sanitizeStepDetail(step.detail);
  switch (baseStepName(step.step)) {
    case "far-balance":
      return { title: "Private balance verified", subtitle: detail, tone: "mint" };
    case "derive-w":
      return { title: "Fresh wallet derived on device", subtitle: detail, tone: "mint" };
    case "far-quote":
    case "quote":
    case "solver-quote":
      return { title: "Solver quote and float reserved", subtitle: detail, tone: "blue" };
    case "far-sign":
    case "local-sign":
      return { title: "Private payment signed locally", subtitle: detail, tone: "mint" };
    case "far-submit":
      return { title: "NEAR private settlement submitted ($0 fee)", subtitle: detail, tone: "mint" };
    case "far-finality":
      return { title: "NEAR private shard finalized", subtitle: detail, tone: "mint" };
    case "dex-fill":
      return { title: "On-chain fill delivered to fresh wallet", subtitle: detail, tone: "blue" };
    case "sell-prepare":
      return { title: "Exit route prepared", subtitle: detail, tone: "blue" };
    case "sell-sign":
      return { title: "Exit transaction signed locally", subtitle: detail, tone: "mint" };
    case "sell-submit":
      return { title: "Sold and credited to private USDC", subtitle: detail, tone: "mint" };
    default:
      return { title: step.label, subtitle: detail, tone: "blue" };
  }
}

function StepMark(props: { readonly n: number; readonly state: string | undefined }) {
  return (
    <span className="ep-mf-idx" aria-hidden="true">
      {props.state === "done" ? (
        <Check size={12} strokeWidth={3} />
      ) : props.state === "failed" ? (
        <X size={12} strokeWidth={3} />
      ) : (
        props.n
      )}
    </span>
  );
}

export function FlowVisualizer(props: {
  readonly steps: readonly TraceStep[];
  readonly running: boolean;
  readonly totalMs: number | null;
  readonly activeChainLabel: string;
  readonly token?: CatalogToken | null;
  readonly error?: string | null;
  readonly errorStage?: ErrorStage | null;
}) {
  const [view, setView] = useState<"flow" | "log">("flow");
  const [collapsed, setCollapsed] = useState(false);

  const network = inferChain(props.steps, props.activeChainLabel);
  const venue = props.token && network.label === props.activeChainLabel ? resolveLaunchpad(props.token) : null;
  const chain = venue
    ? { ...network, dexName: venue.executionVenueLabel, dexIcon: venue.executionVenueLogo }
    : network;
  const isSell = props.steps.some((s) => baseStepName(s.step).startsWith("sell-"));
  const walletPreview = extractWalletPreview(props.steps);
  const amountLabel = extractAmountLabel(props.steps);
  const explorer = findExplorer(props.steps);

  const buyH1Ms = sumStepMs(props.steps, ["derive-w"]);
  const buyH2Ms = sumStepMs(props.steps, ["local-sign", "far-sign", "far-submit", "far-finality"]);
  const buyH3Ms = sumStepMs(props.steps, ["solver-quote", "quote", "dex-fill"]);
  const buyH4Done = props.steps.some((s) => baseStepName(s.step) === "dex-fill");
  // signed is not paid: the payment is done once the shard has it
  const buyH2Done = buyH4Done || props.steps.some((s) => /^far-(submit|finality)$/.test(baseStepName(s.step)));

  const sellH1Ms = sumStepMs(props.steps, ["sell-prepare", "sell-sign"]);
  const sellH2Ms = sumStepMs(props.steps, ["sell-submit"]);
  const sellDone = props.steps.some((s) => baseStepName(s.step) === "sell-submit");

  const isFailed = !props.running && props.totalMs === null && Boolean(props.error);
  const resolvedStage = isFailed ? (props.errorStage ?? formatUserError(props.error).stage) : undefined;
  const failedHopIdx = !isFailed
    ? -1
    : isSell
      ? resolvedStage === "wallet"
        ? 0
        : resolvedStage === "dex" || resolvedStage === "solver"
          ? 1
          : resolvedStage === "vault"
            ? 2
            : -1
      : resolvedStage === "vault"
        ? 1
        : resolvedStage === "dex" || resolvedStage === "solver"
          ? 2
          : resolvedStage === "wallet"
            ? 3
            : -1;

  const baseHopStates = isSell
    ? [
        sellH1Ms !== null ? "done" : props.running ? "active" : "idle",
        sellH2Ms !== null ? "done" : sellH1Ms !== null && props.running ? "active" : "idle",
        sellDone ? "done" : "idle",
      ]
    : [
        buyH1Ms !== null ? "done" : props.running ? "active" : "idle",
        buyH2Done ? "done" : buyH1Ms !== null && props.running ? "active" : "idle",
        buyH4Done ? "done" : buyH2Done && props.running ? "active" : "idle",
        buyH4Done ? "done" : "idle",
      ];

  const hopStates = baseHopStates.map((st, idx) => (idx === failedHopIdx ? "failed" : st));

  // the message stands with the step that stopped
  const errorLine = isFailed ? (
    <p className="ep-mf-error" role="alert">
      {props.error}
    </p>
  ) : null;

  const maxStepMs = props.steps.reduce((m, s) => Math.max(m, s.ms), 1);

  return (
    <div className={`ep-mf glass ${collapsed ? "is-collapsed" : ""}`}>
      <Pane />
      <div className="ep-mf-inner">
        <div className="ep-mf-head">
        <div className="ep-mf-head-l">
          <span className="ep-section-title">Money Flow</span>
          {props.totalMs !== null ? (
            <span className="ep-state-text is-bright num">{(props.totalMs / 1000).toFixed(2)}s</span>
          ) : props.running ? (
            <span className="ep-state-text is-neutral num">Settling...</span>
          ) : (
            <span className="ep-state-text">{chain.label}</span>
          )}
        </div>

        <div className="ep-mf-head-r">
          <div className="ep-view-tabs" role="tablist" aria-label="Trace view mode">
            <button
              type="button"
              role="tab"
              aria-selected={view === "flow"}
              className={`ep-view-tab ${view === "flow" ? "active" : ""}`}
              onClick={() => setView("flow")}
            >
              Flow
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === "log"}
              className={`ep-view-tab ${view === "log" ? "active" : ""}`}
              onClick={() => setView("log")}
            >
              Raw log
            </button>
          </div>
          <button
            type="button"
            className={`ep-mf-collapse-btn ${collapsed ? "is-collapsed" : ""}`}
            aria-expanded={!collapsed}
            aria-label={collapsed ? "Expand money flow" : "Collapse money flow"}
            onClick={() => setCollapsed((v) => !v)}
          >
            <ChevronDown size={14} strokeWidth={2} />
          </button>
        </div>
      </div>

      <div className="ep-mf-content">
      {errorLine && (view === "log" || failedHopIdx < 0) && errorLine}
      {view === "log" ? (
        props.steps.length === 0 ? (
          <div className="ep-mf-log-empty">
            Execute a fill to inspect per-hop timings and on-chain receipts.
          </div>
        ) : (
          <div className="ep-wf-list">
            {props.steps.map((s, idx) => {
              const h = humanizeStep(s);
              const pct = Math.max(5, Math.min(100, Math.round((s.ms / maxStepMs) * 100)));
              return (
                <div key={`${s.step}-${idx}`} className="ep-wf-row">
                  <div className="ep-wf-top">
                    <span className="ep-wf-label">
                      <Check
                        size={13}
                        strokeWidth={2.2}
                        className="ep-ico-mono"
                        aria-hidden="true"
                      />
                      <span>{h.title}</span>
                    </span>
                    <span className="ep-wf-ms num">{s.ms}ms</span>
                  </div>
                  <div className="ep-wf-bar-track" aria-hidden="true">
                    <div
                      className={`ep-wf-bar-fill ${h.tone === "blue" ? "is-secondary" : ""}`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  {(h.subtitle || (s.txHash && s.explorerUrl)) && (
                    <div className="ep-wf-foot">
                      {h.subtitle && <span className="ep-wf-detail num">{h.subtitle}</span>}
                      {s.txHash && s.explorerUrl && (
                        <a className="ep-link-inline num" href={s.explorerUrl} target="_blank" rel="noreferrer">
                          <span>{explorerLabel(s.explorerUrl)}</span>
                          <ArrowUpRight size={11} strokeWidth={2} />
                        </a>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )
      ) : !isSell ? (
        /* FLAT ARCHITECTURAL BUY MONEY-FLOW LEDGER */
        <div className="ep-mf-ledger" aria-label="Buy money flow across chains">
          {/* Hop 01 */}
          <div className={`ep-mf-row is-${hopStates[0]}`}>
            <StepMark n={1} state={hopStates[0]} />
            <div className="ep-mf-body">
              <div className="ep-mf-top">
                <span className="ep-mf-title">Fresh Wallet Derived</span>
                <span className="ep-mf-meta num">{buyH1Ms !== null ? `${buyH1Ms}ms` : "Client memory"}</span>
              </div>
              <div className="ep-mf-transfer">
                <span className="ep-mf-node">
                  <KeyRound size={13} className="ep-ico-mono" aria-hidden="true" />
                  <span>Browser Key</span>
                </span>
                <div className="ep-mf-wire-col">
                  <span className="ep-mf-via">derives</span>
                  <div className="ep-mf-wire">
                    {hopStates[0] === "active" && (
                      <motion.span
                        className="ep-mf-pulse"
                        animate={{ x: ["-100%", "250%"] }}
                        transition={{ duration: 1.1, repeat: Number.POSITIVE_INFINITY, ease: "linear" }}
                      />
                    )}
                  </div>
                </div>
                <span className="ep-mf-node is-target">
                  <img
                    src={chain.chainIcon}
                    alt={chain.label}
                    width={14}
                    height={14}
                    className={chain.chainIcon === "/chains/sol.png" ? "ep-sol-ring" : undefined}
                  />
                  <span className="num">{walletPreview ?? "Fresh wallet"}</span>
                </span>
              </div>
              <div className="ep-mf-sub num">
                <span>0 prior txs</span>
                <span>Private key stays on device</span>
              </div>
              {failedHopIdx === 0 && errorLine}
            </div>
          </div>

          {/* Hop 02 */}
          <div className={`ep-mf-row is-${hopStates[1]}`}>
            <StepMark n={2} state={hopStates[1]} />
            <div className="ep-mf-body">
              <div className="ep-mf-top">
                <span className="ep-mf-title">Private Payment</span>
                <span className="ep-mf-meta num">
                  {buyH2Done && buyH2Ms !== null ? `${buyH2Ms}ms` : "NEAR Intents · intents.far"}
                </span>
              </div>
              <div className="ep-mf-transfer">
                <span className="ep-mf-node">
                  <img src="/chains/usdc.svg" alt="USDC" width={14} height={14} />
                  <span>Private Vault</span>
                </span>
                <div className="ep-mf-wire-col">
                  <span className="ep-mf-via">
                    <img src="/logos/near-intents.jpg" alt="" width={13} height={13} className="ep-logo-round" />
                    <span>$0 fee</span>
                  </span>
                  <div className="ep-mf-wire">
                    {hopStates[1] === "active" && (
                      <motion.span
                        className="ep-mf-pulse"
                        animate={{ x: ["-100%", "250%"] }}
                        transition={{ duration: 1.1, repeat: Number.POSITIVE_INFINITY, ease: "linear" }}
                      />
                    )}
                  </div>
                </div>
                <span className="ep-mf-node">
                  <img className="solver-face" src="/brand/pfp-header.png" alt="Solver" width={14} height={14} />
                  <span>Solver Vault</span>
                </span>
              </div>
              <div className="ep-mf-sub num">
                <span>{amountLabel}</span>
                <span>0 public deposit txs</span>
              </div>
              {failedHopIdx === 1 && errorLine}
            </div>
          </div>

          {/* Hop 03 */}
          <div className={`ep-mf-row is-${hopStates[2]}`}>
            <StepMark n={3} state={hopStates[2]} />
            <div className="ep-mf-body">
              <div className="ep-mf-top">
                <span className="ep-mf-title">Atomic DEX Swap</span>
                <span className="ep-mf-meta num">{buyH4Done && buyH3Ms !== null ? `${buyH3Ms}ms` : chain.label}</span>
              </div>
              <div className="ep-mf-transfer">
                <span className="ep-mf-node">
                  <img
                    src={chain.chainIcon}
                    alt={chain.label}
                    width={14}
                    height={14}
                    className={chain.chainIcon === "/chains/sol.png" ? "ep-sol-ring" : undefined}
                  />
                  <span>Solver Float</span>
                </span>
                <div className="ep-mf-wire-col">
                  <span className="ep-mf-via">
                    <img
                      src={chain.dexIcon}
                      alt={chain.dexName}
                      width={13}
                      height={13}
                      className={chain.dexRound ? "ep-logo-round" : undefined}
                    />
                    <span>{chain.dexName}</span>
                  </span>
                  <div className="ep-mf-wire">
                    {hopStates[2] === "active" && (
                      <motion.span
                        className="ep-mf-pulse"
                        animate={{ x: ["-100%", "250%"] }}
                        transition={{ duration: 1.1, repeat: Number.POSITIVE_INFINITY, ease: "linear" }}
                      />
                    )}
                  </div>
                </div>
                <span className="ep-mf-node is-target">
                  <img
                    src={chain.chainIcon}
                    alt={chain.label}
                    width={14}
                    height={14}
                    className={chain.chainIcon === "/chains/sol.png" ? "ep-sol-ring" : undefined}
                  />
                  <span className="num">{walletPreview ?? "Fresh wallet"}</span>
                </span>
              </div>
              <div className="ep-mf-sub num">
                <span>Filled from solver liquidity</span>
                {chain.rpcBadge ? (
                  <span className="ep-mf-rpc">
                    <img src={chain.rpcBadge.icon} alt="" width={12} height={12} className="ep-logo-round" />
                    <span>{chain.rpcBadge.name}</span>
                  </span>
                ) : (
                  <span>{chain.label} mainnet</span>
                )}
              </div>
              {failedHopIdx === 2 && errorLine}
            </div>
          </div>

          {/* Hop 04 */}
          <div className={`ep-mf-row is-${hopStates[3]}`}>
            <StepMark n={4} state={hopStates[3]} />
            <div className="ep-mf-body">
              <div className="ep-mf-top">
                <span className="ep-mf-title">Sovereign Delivery</span>
                {explorer ? (
                  <a className="ep-link-inline num" href={explorer.url} target="_blank" rel="noreferrer">
                    <span>{explorer.label}</span>
                    <ArrowUpRight size={11} strokeWidth={2} />
                  </a>
                ) : (
                  <span className="ep-mf-meta">Direct ownership</span>
                )}
              </div>
              <div className="ep-mf-delivery">
                <span className="ep-mf-node is-target">
                  <ShieldCheck size={13} className="ep-ico-mono" aria-hidden="true" />
                  <span className="num">{walletPreview ?? "Fresh wallet"}</span>
                </span>
                <span>Zero link to funding wallet</span>
              </div>
              {failedHopIdx === 3 && errorLine}
            </div>
          </div>
        </div>
      ) : (
        /* FLAT ARCHITECTURAL SELL EXIT MONEY-FLOW LEDGER */
        <div className="ep-mf-ledger" aria-label="Sell exit money flow across chains">
          <div className={`ep-mf-row is-${hopStates[0]}`}>
            <StepMark n={1} state={hopStates[0]} />
            <div className="ep-mf-body">
              <div className="ep-mf-top">
                <span className="ep-mf-title">Local Exit Signature</span>
                <span className="ep-mf-meta num">{sellH1Ms !== null ? `${sellH1Ms}ms` : "Client memory"}</span>
              </div>
              <div className="ep-mf-transfer">
                <span className="ep-mf-node is-target">
                  <Wallet size={13} className="ep-ico-mono" aria-hidden="true" />
                  <span className="num">{walletPreview ?? "Fresh wallet"}</span>
                </span>
                <div className="ep-mf-wire-col">
                  <span className="ep-mf-via">signs exit</span>
                  <div className="ep-mf-wire" />
                </div>
                <span className="ep-mf-node">
                  <img
                    src={chain.dexIcon}
                    alt={chain.dexName}
                    width={14}
                    height={14}
                    className={chain.dexRound ? "ep-logo-round" : undefined}
                  />
                  <span>{chain.dexName}</span>
                </span>
              </div>
              {failedHopIdx === 0 && errorLine}
            </div>
          </div>

          <div className={`ep-mf-row is-${hopStates[1]}`}>
            <StepMark n={2} state={hopStates[1]} />
            <div className="ep-mf-body">
              <div className="ep-mf-top">
                <span className="ep-mf-title">On-Chain Swap to Solver Float</span>
                {explorer ? (
                  <a className="ep-link-inline num" href={explorer.url} target="_blank" rel="noreferrer">
                    <span>{explorer.label}</span>
                    <ArrowUpRight size={11} strokeWidth={2} />
                  </a>
                ) : (
                  <span className="ep-mf-meta num">{sellH2Ms !== null ? `${sellH2Ms}ms` : chain.label}</span>
                )}
              </div>
              <div className="ep-mf-transfer">
                <span className="ep-mf-node">
                  <img
                    src={chain.dexIcon}
                    alt={chain.dexName}
                    width={14}
                    height={14}
                    className={chain.dexRound ? "ep-logo-round" : undefined}
                  />
                  <span>{chain.dexName}</span>
                </span>
                <div className="ep-mf-wire-col">
                  <span className="ep-mf-via">proceeds</span>
                  <div className="ep-mf-wire" />
                </div>
                <span className="ep-mf-node">
                  <img
                    src={chain.chainIcon}
                    alt={chain.label}
                    width={14}
                    height={14}
                    className={chain.chainIcon === "/chains/sol.png" ? "ep-sol-ring" : undefined}
                  />
                  <span>Solver Float</span>
                </span>
              </div>
              {failedHopIdx === 1 && errorLine}
            </div>
          </div>

          <div className={`ep-mf-row is-${hopStates[2]}`}>
            <StepMark n={3} state={hopStates[2]} />
            <div className="ep-mf-body">
              <div className="ep-mf-top">
                <span className="ep-mf-title">Private Vault Credit</span>
                <span className="ep-mf-meta num">NEAR Intents · $0 fee</span>
              </div>
              <div className="ep-mf-transfer">
                <span className="ep-mf-node">
                  <img className="solver-face" src="/brand/pfp-header.png" alt="Solver" width={14} height={14} />
                  <span>Solver Vault</span>
                </span>
                <div className="ep-mf-wire-col">
                  <span className="ep-mf-via">
                    <img src="/logos/near-intents.jpg" alt="" width={13} height={13} className="ep-logo-round" />
                    <span>disposable deposit</span>
                  </span>
                  <div className="ep-mf-wire" />
                </div>
                <span className="ep-mf-node is-target">
                  <img src="/chains/usdc.svg" alt="USDC" width={14} height={14} />
                  <span>Private Vault</span>
                </span>
              </div>
              {failedHopIdx === 2 && errorLine}
            </div>
          </div>
        </div>
      )}
      </div>
      </div>
    </div>
  );
}
