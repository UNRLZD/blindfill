import { useEffect, useMemo, useState } from "react";
import type { ChainId, TraceStep } from "@unrlzd/blindfill";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Cpu,
  ExternalLink,
  Globe,
  Lock,
  Search,
  Share2,
  ShieldCheck,
  Wallet,
} from "lucide-react";
import { motion } from "motion/react";
import type { CatalogToken, PositionRecord, TokenInsightsResponse } from "../api.js";
import type { ExecMode, LastExecutionBanner } from "../components/MvpTrenches.js";
import { SlippageControl } from "../components/SlippageControl.js";
import { resolveExactDexName, resolveStepperDexLabel } from "../components/TokenFeedRail.js";
import {
  DEFAULT_BUY_SLIPPAGE_BPS,
  MIN_STEALTH_SPLIT_USD,
  computeEffectiveMaxBuyUsd,
  formatMaxUsd,
  validateBuyRequest,
} from "../lib/buyLimits.js";
import { formatUserError, type ErrorStage } from "../lib/formatError.js";
import {
  groupClosedPositionsByToken,
  groupOpenPositionsByToken,
  parseRawBigInt,
  planMultiWalletSell,
  tokenGroupKey,
  type AggregatedClosedPosition,
  type AggregatedTokenPosition,
} from "../lib/positionGroups.js";
import { DotPrivacyShield } from "./dotArt/ConfidentialDotArt.js";
import {
  CHAIN_META,
  EMPTY_DASH,
  defaultExplorerUrl,
  formatCompactInt,
  formatCompactUsd,
  formatRelativeAge,
  formatSignedPct,
  formatSignedUsd,
  formatTokenPrice,
  formatTokenQty,
  getBuyPresets,
  heatAlpha,
  resolveSecuritySummary,
  shortAddr,
  xSearchUrl,
} from "./format.js";

export const SELL_PCT_PRESETS = [25, 50, 75, 100] as const;

const MIN_PARTIAL_SELL_USD = 0.05;

function PnlSemiGauge(props: { readonly pct: number; readonly hasLivePrice?: boolean }) {
  const hasPrice = props.hasLivePrice ?? true;
  const up = props.pct >= 0;
  const arcLen = Math.PI * 38;
  const fillFrac = Math.min(1, Math.max(0.1, Math.sqrt(Math.abs(props.pct) / 100)));
  const dashOffset = arcLen * (1 - fillFrac);

  return (
    <div className="mvp-pnl-gauge" aria-hidden="true">
      <svg width="92" height="52" viewBox="0 0 92 52">
        <path
          d="M 8 46 A 38 38 0 0 1 84 46"
          fill="none"
          stroke="#1e1e1e"
          strokeWidth="6"
          strokeLinecap="round"
        />
        {hasPrice && (
          <path
            d="M 8 46 A 38 38 0 0 1 84 46"
            fill="none"
            stroke={up ? "#50e397" : "#f16a6a"}
            strokeWidth="6"
            strokeLinecap="round"
            strokeDasharray={arcLen}
            strokeDashoffset={dashOffset}
            style={{ transition: "stroke-dashoffset 320ms cubic-bezier(0.23, 1, 0.32, 1)" }}
          />
        )}
      </svg>
      <span className={`mvp-pnl-gauge-pct num ${hasPrice ? (up ? "pos" : "neg") : "td-muted"}`}>
        {hasPrice ? formatSignedPct(props.pct) : EMPTY_DASH}
      </span>
    </div>
  );
}

function PressureRow(props: {
  readonly leftVal: string;
  readonly leftLbl: string;
  readonly rightVal: string;
  readonly rightLbl: string;
  readonly buyShare: number;
}) {
  const pct = Math.max(4, Math.min(96, props.buyShare * 100));
  return (
    <div className="mvp-flow-row">
      <div className="mvp-flow-nums">
        <span>
          <span className="num mvp-flow-val">{props.leftVal}</span>{" "}
          <span className="mvp-flow-lbl">{props.leftLbl}</span>
        </span>
        <span>
          <span className="num mvp-flow-val">{props.rightVal}</span>{" "}
          <span className="mvp-flow-lbl">{props.rightLbl}</span>
        </span>
      </div>
      <div className="mvp-pressure-track">
        <div className="mvp-pressure-buy" style={{ width: `${pct}%` }} />
        <div className="mvp-pressure-sell" />
      </div>
    </div>
  );
}

/** Consumer-friendly 4-hop visual execution stepper shown below the CTA while filling or after completion. */
export function VisualFillStepper(props: {
  readonly running: boolean;
  readonly error: string | null;
  readonly errorStage?: ErrorStage | null;
  readonly steps: readonly TraceStep[];
  readonly lastExec: LastExecutionBanner | null;
  readonly chainMeta: { label: string; short: string; icon: string };
  readonly dexLabel: string;
  readonly onInspectInPoc: () => void;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);

  const isFailed = !props.running && Boolean(props.error) && props.lastExec === null;
  const isDone = !props.running && !isFailed && props.lastExec !== null;
  const activeHop = useMemo(() => {
    if (isDone) return 4;
    const count = props.steps.length;
    if (count === 0) return 0;
    if (count === 1) return 1;
    if (count === 2) return 2;
    return 3;
  }, [isDone, props.steps.length]);

  const resolvedStage: ErrorStage | undefined = useMemo(() => {
    if (props.errorStage) return props.errorStage;
    if (props.error) return formatUserError(props.error).stage;
    return undefined;
  }, [props.errorStage, props.error]);

  const failedHopIdx = useMemo(() => {
    if (resolvedStage === "vault") return 0;
    if (resolvedStage === "solver") return 1;
    if (resolvedStage === "dex") return 2;
    if (resolvedStage === "wallet") return 3;
    return activeHop;
  }, [resolvedStage, activeHop]);

  const effectiveHop = isFailed ? failedHopIdx : activeHop;
  const progressPct = isDone ? 100 : Math.min(92, Math.max(16, effectiveHop * 28 + 14));

  const hops = [
    { id: "vault", label: "Private Vault", kind: "vault" as const },
    { id: "solver", label: "Solver", kind: "solver" as const },
    { id: "dex", label: props.dexLabel, kind: "dex" as const },
    { id: "wallet", label: "Fresh Wallet W", kind: "wallet" as const },
  ];

  return (
    <div className={`mvp-stepper ${isFailed ? "is-failed" : ""}`} data-testid="visual-fill-stepper">
      <div className="mvp-stepper-head">
        <span className="mvp-stepper-status">
          {isFailed ? (
            <>
              <AlertTriangle size={13} className="neg" />
              <span>Execution halted</span>
            </>
          ) : isDone ? (
            <>
              <Check size={13} className="pos" />
              <span>
                {props.lastExec!.kind === "sell" ? "Sold" : "Filled"} {props.lastExec!.symbol}
              </span>
            </>
          ) : (
            <>
              <span className="mvp-spinner" aria-hidden="true" />
              <span>Routing privately...</span>
            </>
          )}
        </span>

        <span className="mvp-stepper-meta num">
          {isDone && <span>{(props.lastExec!.ms / 1000).toFixed(1)}s</span>}
          {isDone && props.lastExec!.explorerUrl && (
            <a
              href={props.lastExec!.explorerUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="mvp-stepper-tx"
            >
              <span>View tx</span>
              <ExternalLink size={11} />
            </a>
          )}
        </span>
      </div>

      <div className="mvp-stepper-track" aria-hidden="true">
        <motion.div
          className={`mvp-stepper-fill ${isFailed ? "is-failed" : ""}`}
          initial={{ width: "12%" }}
          animate={{ width: `${progressPct}%` }}
          transition={{ duration: 0.35, ease: [0.23, 1, 0.32, 1] }}
        />
      </div>

      <div className="mvp-stepper-hops">
        {hops.map((hop, idx) => {
          const completed = isDone || idx < effectiveHop;
          const failed = isFailed && idx === effectiveHop;
          const active = !isDone && !isFailed && idx === activeHop;
          return (
            <div
              key={hop.id}
              data-hop={hop.id}
              className={`mvp-hop ${completed ? "done" : ""} ${active ? "active" : ""} ${failed ? "failed" : ""}`}
            >
              <div className="mvp-hop-node">
                {hop.kind === "vault" && <Lock size={12} />}
                {hop.kind === "solver" && <Cpu size={12} />}
                {hop.kind === "dex" && (
                  <img src={props.chainMeta.icon} alt="" width={13} height={13} className="mvp-hop-chain" />
                )}
                {hop.kind === "wallet" && <Wallet size={12} />}
              </div>
              <span className="mvp-hop-lbl">{hop.label}</span>
            </div>
          );
        })}
      </div>

      {props.steps.length > 0 && (
        <div className="mvp-stepper-foot">
          <button
            type="button"
            className="mvp-stepper-detbtn"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((o) => !o)}
          >
            <span>{detailsOpen ? "Hide details" : "Details"}</span>
            <ChevronDown size={12} className={detailsOpen ? "is-open" : undefined} />
          </button>
          <button type="button" className="mvp-stepper-detbtn" onClick={props.onInspectInPoc}>
            Open POC view
          </button>
        </div>
      )}

      {detailsOpen && props.steps.length > 0 && (
        <div className="mvp-stepper-details">
          {props.steps.map((st, idx) => (
            <div key={`${st.step}-${idx}`} className="mvp-stepper-detrow">
              <div className="mvp-stepper-dettop">
                <span className="mvp-stepper-detlbl">{st.label}</span>
                <span className="num td-muted">{st.ms}ms</span>
              </div>
              {st.detail && <div className="mvp-stepper-detmsg num">{st.detail}</div>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export interface TradeTicketProps {
  readonly token: CatalogToken | null;
  readonly catalog: readonly CatalogToken[];
  readonly extraPrices?: Readonly<Record<string, number>>;
  readonly insights: TokenInsightsResponse | null;
  readonly farUsdc: number | null;
  readonly maxSwapUsd: number;
  readonly usdInput: string;
  readonly onUsdInputChange: (v: string) => void;
  readonly execMode: ExecMode;
  readonly onExecModeChange: (m: ExecMode) => void;
  readonly slippageBps?: number;
  readonly onSlippageBpsChange?: (bps: number) => void;
  readonly running: boolean;
  readonly busySellId: string | null;
  readonly error: string | null;
  readonly errorStage?: ErrorStage | null;
  readonly lastExec: LastExecutionBanner | null;
  readonly execChain?: ChainId | null;
  readonly traceSteps?: readonly TraceStep[];
  readonly positions: readonly PositionRecord[];
  readonly onBuy: () => void;
  readonly onSellGroup: (wallets: readonly PositionRecord[], pct?: number) => void;
  readonly onOpenShareGroup: (group: AggregatedTokenPosition | AggregatedClosedPosition) => void;
  readonly onInspectInPoc: () => void;
}

/** Reusable Buy / Sell execution form shared by Desktop right sidebar & Mobile Trade Sheet */
export function TradeOrderForm(
  props: Pick<
    TradeTicketProps,
    | "token"
    | "catalog"
    | "extraPrices"
    | "farUsdc"
    | "maxSwapUsd"
    | "usdInput"
    | "onUsdInputChange"
    | "execMode"
    | "onExecModeChange"
    | "slippageBps"
    | "onSlippageBpsChange"
    | "running"
    | "busySellId"
    | "error"
    | "errorStage"
    | "lastExec"
    | "execChain"
    | "traceSteps"
    | "positions"
    | "onBuy"
    | "onSellGroup"
    | "onInspectInPoc"
  > & {
    readonly side?: "buy" | "sell";
    readonly onSideChange?: (side: "buy" | "sell") => void;
  },
) {
  const [internalSide, setInternalSide] = useState<"buy" | "sell">(props.side ?? "buy");
  const [sellPct, setSellPct] = useState<number>(100);

  useEffect(() => {
    if (props.side !== undefined) setInternalSide(props.side);
  }, [props.side]);

  const ticketSide = props.side ?? internalSide;
  const setTicketSide = (s: "buy" | "sell") => {
    setInternalSide(s);
    props.onSideChange?.(s);
  };

  const token = props.token;
  const busy = props.running || props.busySellId !== null;
  const stepperChain: ChainId = props.execChain ?? token?.chain ?? "solana";
  const stepperChainMeta = CHAIN_META[stepperChain];
  const stepperDexLabel = resolveStepperDexLabel(
    stepperChain,
    token && token.chain === stepperChain ? token.venue : undefined,
  );

  const selectedOpenGroup = useMemo(() => {
    if (!token) return null;
    const targetKey = tokenGroupKey(token.chain, token.address);
    return (
      groupOpenPositionsByToken(props.positions, props.catalog, props.extraPrices).find(
        (g) => g.key === targetKey,
      ) ?? null
    );
  }, [props.positions, props.catalog, props.extraPrices, token]);

  const heldSummary = useMemo(() => {
    if (!selectedOpenGroup) return { tokenQty: 0, valueUsd: 0, walletCount: 0 };
    return {
      tokenQty: selectedOpenGroup.totalTokenQty,
      valueUsd: selectedOpenGroup.totalValueUsd,
      walletCount: selectedOpenGroup.wallets.length,
    };
  }, [selectedOpenGroup]);

  const sellSliceTokenQty = selectedOpenGroup ? (selectedOpenGroup.totalTokenQty * sellPct) / 100 : 0;
  const sellSliceUsd = selectedOpenGroup ? (selectedOpenGroup.totalValueUsd * sellPct) / 100 : 0;
  const sellTooSmall = Boolean(selectedOpenGroup && sellPct < 100 && sellSliceUsd < MIN_PARTIAL_SELL_USD);
  const sellPlanLegCount = useMemo(
    () => (selectedOpenGroup ? planMultiWalletSell(selectedOpenGroup.wallets, sellPct).length : 0),
    [selectedOpenGroup, sellPct],
  );
  const isSellingSelected = Boolean(
    selectedOpenGroup &&
      (props.busySellId === selectedOpenGroup.key ||
        selectedOpenGroup.wallets.some((w) => w.id === props.busySellId)),
  );

  const parsedUsd = Number(props.usdInput);
  const activeChain = token?.chain ?? "solana";
  const buyLimits = useMemo(
    () =>
      computeEffectiveMaxBuyUsd({
        maxSwapUsd: props.maxSwapUsd,
        farUsdc: props.farUsdc,
        chain: activeChain,
        execMode: props.execMode,
      }),
    [props.maxSwapUsd, props.farUsdc, activeChain, props.execMode],
  );
  const buyValidation = useMemo(
    () =>
      validateBuyRequest({
        usdAmount: parsedUsd,
        maxSwapUsd: props.maxSwapUsd,
        farUsdc: props.farUsdc,
        chain: activeChain,
        execMode: props.execMode,
      }),
    [parsedUsd, props.maxSwapUsd, props.farUsdc, activeChain, props.execMode],
  );
  const buyInlineWarn = useMemo(() => {
    if (props.usdInput.trim() !== "") {
      return buyValidation.ok ? null : buyValidation.reason;
    }
    if (props.farUsdc !== null) {
      if (props.execMode === "split" && buyLimits.effectiveMaxUsd < MIN_STEALTH_SPLIT_USD) {
        const probe = validateBuyRequest({
          usdAmount: MIN_STEALTH_SPLIT_USD,
          maxSwapUsd: props.maxSwapUsd,
          farUsdc: props.farUsdc,
          chain: activeChain,
          execMode: props.execMode,
        });
        return probe.ok ? null : probe.reason;
      }
      if (buyLimits.effectiveMaxUsd <= 0) {
        const probe = validateBuyRequest({
          usdAmount: 0.01,
          maxSwapUsd: props.maxSwapUsd,
          farUsdc: props.farUsdc,
          chain: activeChain,
          execMode: props.execMode,
        });
        return probe.ok ? null : probe.reason;
      }
    }
    return null;
  }, [props.usdInput, props.farUsdc, props.execMode, props.maxSwapUsd, activeChain, buyLimits, buyValidation]);

  const hasEstReceive = Boolean(token && Number.isFinite(parsedUsd) && parsedUsd > 0 && token.priceUsd > 0);
  const estReceiveNum = hasEstReceive && token ? parsedUsd / token.priceUsd : 0;
  const estReceive = hasEstReceive ? formatTokenQty(estReceiveNum) : EMPTY_DASH;
  const estReceiveUsd = hasEstReceive && token ? estReceiveNum * token.priceUsd : null;

  const steps = props.traceSteps ?? [];
  const showStepper = busy || props.lastExec !== null || steps.length > 0;

  return (
    <div className="mvp-ticket-sec" data-testid="sidebar-sec-trade">
      <div className="mvp-side-split" role="tablist" aria-label="Trade side">
        <button
          type="button"
          role="tab"
          aria-selected={ticketSide === "buy"}
          data-testid="ticket-side-buy"
          className={`mvp-side-btn buy ${ticketSide === "buy" ? "active" : ""}`}
          onClick={() => setTicketSide("buy")}
        >
          Buy
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={ticketSide === "sell"}
          data-testid="ticket-side-sell"
          className={`mvp-side-btn sell ${ticketSide === "sell" ? "active" : ""}`}
          onClick={() => setTicketSide("sell")}
        >
          Sell
        </button>
      </div>

      {ticketSide === "buy" ? (
        <>
          <div className="mvp-subtabs">
            <div className="mvp-subtab-group" role="tablist" aria-label="Execution mode">
              <button
                type="button"
                role="tab"
                aria-selected={props.execMode === "direct"}
                className={`mvp-subtab ${props.execMode === "direct" ? "active" : ""}`}
                onClick={() => props.onExecModeChange("direct")}
              >
                Direct
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={props.execMode === "split"}
                className={`mvp-subtab ${props.execMode === "split" ? "active" : ""}`}
                onClick={() => props.onExecModeChange("split")}
              >
                Stealth Split
              </button>
            </div>
            <span className="mvp-avail num">
              {props.farUsdc !== null ? `$${props.farUsdc.toFixed(2)} available` : `${EMPTY_DASH} available`}
            </span>
          </div>

          <div className="mvp-amount-box">
            <input
              className="mvp-amount-input num"
              type="text"
              inputMode="decimal"
              value={props.usdInput}
              onChange={(e) => {
                const v = e.target.value.replace(/[^0-9.]/g, "");
                if ((v.match(/\./g) ?? []).length <= 1) props.onUsdInputChange(v);
              }}
              placeholder="0.00"
              aria-label="Buy amount in USDC"
            />
            <div className="mvp-amount-right">
              <span className="mvp-amount-ccy">
                <img src="/chains/usdc.svg" alt="" width={14} height={14} />
                <span>USDC</span>
              </span>
              <button
                type="button"
                className="mvp-amount-max mvp-amount-max-btn num"
                data-testid="buy-max-btn"
                disabled={busy || buyLimits.effectiveMaxUsd <= 0}
                onClick={() => props.onUsdInputChange(buyLimits.effectiveMaxUsd.toFixed(2))}
              >
                Max {formatMaxUsd(buyLimits.effectiveMaxUsd, buyLimits.cappedByBalance)}
              </button>
            </div>
          </div>

          <div className="mvp-presets mvp-presets-4">
            {getBuyPresets(props.maxSwapUsd).map((p) => {
              const presetVal = Number(p.value);
              const presetDisabled =
                busy ||
                (props.farUsdc !== null && presetVal > buyLimits.effectiveMaxUsd + 1e-9) ||
                (props.execMode === "split" && presetVal < MIN_STEALTH_SPLIT_USD);
              const active = Number(props.usdInput) === presetVal && props.usdInput !== "" && !presetDisabled;
              return (
                <button
                  key={p.value}
                  type="button"
                  disabled={presetDisabled}
                  className={`mvp-preset-btn buy num ${active ? "active" : ""}`}
                  onClick={() => props.onUsdInputChange(p.value)}
                >
                  {p.label}
                </button>
              );
            })}
          </div>

          {buyInlineWarn && (
            <div className="mvp-inline-warn" role="alert" data-testid="buy-inline-warn">
              {buyInlineWarn}
            </div>
          )}

          <div className="mvp-summary">
            <div className="mvp-summary-row">
              <span>You receive</span>
              <span className="num mvp-summary-val" data-testid="buy-est-receive">
                {token && hasEstReceive && estReceiveUsd !== null ? (
                  <>
                    {`≈ ${estReceive} ${token.symbol} `}
                    <span className="mvp-summary-usd">{`($${estReceiveUsd.toFixed(2)})`}</span>
                  </>
                ) : (
                  EMPTY_DASH
                )}
              </span>
            </div>
            <div className="mvp-summary-row">
              <span>Route · gas</span>
              <span className="num mvp-summary-val">
                {props.execMode === "split"
                  ? "2-3 fresh wallets · Included"
                  : `${token ? resolveExactDexName(token.chain, token.venue) : "Best"} · Included`}
              </span>
            </div>
          </div>

          <button
            type="button"
            className="mvp-cta mvp-cta-buy"
            data-testid="ticket-buy-cta"
            disabled={busy || !token || !buyValidation.ok}
            onClick={props.onBuy}
          >
            {props.running
              ? `Buying ${token?.symbol ?? ""}...`
              : props.execMode === "split"
                ? `Stealth Split ${token?.symbol ?? ""}`
                : `Buy ${token?.symbol ?? ""}`}
          </button>
        </>
      ) : (
        <>
          <div className="mvp-subtabs">
            <div className="mvp-subtab-group" role="tablist" aria-label="Sell order type">
              <button type="button" role="tab" aria-selected="true" className="mvp-subtab active">
                Market
              </button>
            </div>
            <div className="mvp-avail-stack num">
              <span className="mvp-avail">
                {heldSummary.tokenQty > 0
                  ? `${formatTokenQty(heldSummary.tokenQty)} ${token?.symbol ?? ""} held`
                  : `0 ${token?.symbol ?? ""} held`}
              </span>
              {heldSummary.walletCount > 1 && (
                <span className="mvp-wallet-note" data-testid="sell-wallet-note">
                  Across {heldSummary.walletCount} fresh wallets
                </span>
              )}
            </div>
          </div>

          <div className="mvp-amount-box">
            <div className="mvp-amount-readout num" data-testid="sell-slice-amount">
              {selectedOpenGroup ? formatTokenQty(sellSliceTokenQty) : "0.00"}
            </div>
            <div className="mvp-amount-right">
              <span className="mvp-amount-ccy">{token?.symbol ?? "TOKEN"}</span>
              <span className="mvp-amount-max num" data-testid="sell-slice-usd">
                {selectedOpenGroup
                  ? selectedOpenGroup.hasLivePrice
                    ? `≈ $${sellSliceUsd.toFixed(2)}`
                    : EMPTY_DASH
                  : "$0.00"}
              </span>
            </div>
          </div>

          <div className="mvp-presets mvp-presets-4" role="group" aria-label="Sell percentage presets">
            {SELL_PCT_PRESETS.map((pct) => (
              <button
                key={pct}
                type="button"
                data-testid={`sell-pct-${pct}`}
                className={`mvp-preset-btn sell num ${sellPct === pct ? "active" : ""}`}
                onClick={() => setSellPct(pct)}
              >
                {pct}%
              </button>
            ))}
          </div>

          <div className="mvp-summary">
            <div className="mvp-summary-row">
              <span>Private credit</span>
              <span className="num mvp-summary-val">
                {selectedOpenGroup && selectedOpenGroup.hasLivePrice
                  ? `≈ $${sellSliceUsd.toFixed(2)} USDC`
                  : EMPTY_DASH}
              </span>
            </div>
            <div className="mvp-summary-row">
              <span>Route · gas</span>
              <span className="num mvp-summary-val">
                {selectedOpenGroup && sellPlanLegCount > 1
                  ? `${sellPlanLegCount} fresh wallets · Included`
                  : token
                    ? `${resolveExactDexName(token.chain, token.venue)} · Included`
                    : EMPTY_DASH}
              </span>
            </div>
          </div>

          {sellTooSmall && (
            <div className="mvp-inline-warn" role="alert">
              Partial slice is below the $0.05 minimum. Pick a larger percentage or sell 100%.
            </div>
          )}

          <button
            type="button"
            className="mvp-cta mvp-cta-sell"
            data-testid="ticket-sell-cta"
            disabled={busy || !selectedOpenGroup || sellTooSmall}
            onClick={() => {
              if (selectedOpenGroup) props.onSellGroup(selectedOpenGroup.wallets, sellPct);
            }}
          >
            {isSellingSelected
              ? `Selling ${sellPct}% ${token?.symbol ?? ""}...`
              : selectedOpenGroup
                ? `Sell ${sellPct}% ${token?.symbol ?? ""}`
                : `No ${token?.symbol ?? "token"} held`}
          </button>
        </>
      )}

      <SlippageControl
        slippageBps={props.slippageBps ?? DEFAULT_BUY_SLIPPAGE_BPS}
        onChange={(bps) => props.onSlippageBpsChange?.(bps)}
        disabled={busy}
        className="mvp-exec-foot-wrap"
        testIdPrefix="mvp-slippage"
      />

      {showStepper && (
        <VisualFillStepper
          running={busy}
          error={props.error}
          errorStage={props.errorStage}
          steps={steps}
          lastExec={props.lastExec}
          chainMeta={stepperChainMeta}
          dexLabel={stepperDexLabel}
          onInspectInPoc={props.onInspectInPoc}
        />
      )}

      {props.error && <div className="err-banner">{props.error}</div>}
    </div>
  );
}

/** Reusable Your Position summary card shared by Desktop sidebar & Mobile Position tab */
export function PositionSummarySection(props: {
  readonly token: CatalogToken | null;
  readonly catalog: readonly CatalogToken[];
  readonly extraPrices?: Readonly<Record<string, number>>;
  readonly positions: readonly PositionRecord[];
  readonly busy: boolean;
  readonly onSellGroup: (wallets: readonly PositionRecord[], pct?: number) => void;
  readonly onOpenShareGroup: (group: AggregatedTokenPosition | AggregatedClosedPosition) => void;
}) {
  const [posTab, setPosTab] = useState<"open" | "closed">("open");
  const [walletsOpen, setWalletsOpen] = useState(false);
  const token = props.token;

  const selectedOpenGroup = useMemo(() => {
    if (!token) return null;
    const key = tokenGroupKey(token.chain, token.address);
    return (
      groupOpenPositionsByToken(props.positions, props.catalog, props.extraPrices).find(
        (g) => g.key === key,
      ) ?? null
    );
  }, [props.positions, props.catalog, props.extraPrices, token]);

  const selectedClosedGroup = useMemo(() => {
    if (!token) return null;
    const key = tokenGroupKey(token.chain, token.address);
    return groupClosedPositionsByToken(props.positions).find((g) => g.key === key) ?? null;
  }, [props.positions, token]);

  const activeGroup = posTab === "open" ? selectedOpenGroup : selectedClosedGroup;
  const posSummary = useMemo(() => {
    if (!activeGroup) return null;
    if ("totalSpentUsd" in activeGroup) {
      return {
        costUsd: activeGroup.totalSpentUsd,
        valueUsd: activeGroup.totalValueUsd,
        markPriceUsd: activeGroup.markPriceUsd,
        hasLivePrice: activeGroup.hasLivePrice,
        pnlUsd: activeGroup.pnlUsd,
        pnlPct: activeGroup.pnlPct,
        tokenQty: activeGroup.totalTokenQty,
        avgEntryUsd: activeGroup.avgEntryUsd,
        wallets: activeGroup.wallets,
      };
    }
    return {
      costUsd: activeGroup.totalCostUsd,
      valueUsd: activeGroup.totalCreditedUsd,
      markPriceUsd: activeGroup.avgExitUsd > 0 ? activeGroup.avgExitUsd : null,
      hasLivePrice: true,
      pnlUsd: activeGroup.pnlUsd,
      pnlPct: activeGroup.pnlPct,
      tokenQty: 0,
      avgEntryUsd: activeGroup.avgEntryUsd,
      wallets: activeGroup.wallets,
    };
  }, [activeGroup]);

  return (
    <div className="mvp-ticket-sec" data-testid="your-position-panel">
      <div className="mvp-pos-head">
        <span className="mvp-sec-title">Your position</span>
        <div className="mvp-seg-sm" role="tablist" aria-label="Position status">
          <button
            type="button"
            role="tab"
            aria-selected={posTab === "open"}
            className={posTab === "open" ? "active" : ""}
            onClick={() => {
              setPosTab("open");
              setWalletsOpen(false);
            }}
          >
            Open
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={posTab === "closed"}
            className={posTab === "closed" ? "active" : ""}
            onClick={() => {
              setPosTab("closed");
              setWalletsOpen(false);
            }}
          >
            Closed
          </button>
        </div>
      </div>

      {posSummary && activeGroup ? (
        <div className="mvp-pos-body">
          <div className="mvp-pos-toprow">
            <PnlSemiGauge pct={posSummary.pnlPct} hasLivePrice={posSummary.hasLivePrice} />
            <div className="mvp-pos-nums">
              <div className="mvp-pos-lbl">{posTab === "open" ? "Unrealized" : "Realized"}</div>
              {posSummary.hasLivePrice ? (
                <>
                  <div className={`mvp-pos-hero num ${posSummary.pnlUsd >= 0 ? "pos" : "neg"}`}>
                    {formatSignedUsd(posSummary.pnlUsd)}
                  </div>
                  <div className="mvp-pos-sub num">
                    ${posSummary.costUsd.toFixed(2)} -&gt; ${posSummary.valueUsd.toFixed(2)}
                  </div>
                </>
              ) : (
                <>
                  <div className="mvp-pos-hero num td-muted">{EMPTY_DASH}</div>
                  <div className="mvp-pos-sub num">Cost ${posSummary.costUsd.toFixed(2)} · No live quote</div>
                </>
              )}
            </div>
            <button
              type="button"
              className="mvp-pos-share-btn"
              data-testid="ticket-share-pnl-btn"
              onClick={() => props.onOpenShareGroup(activeGroup)}
            >
              <Share2 size={13} />
              <span>Share</span>
            </button>
          </div>

          <div className="mvp-pos-meta-row num">
            <span>
              {posTab === "open" && posSummary.tokenQty > 0
                ? `${formatTokenQty(posSummary.tokenQty)} ${token?.symbol ?? ""}`
                : `${posSummary.wallets.length} ${posSummary.wallets.length === 1 ? "fill" : "fills"}`}
              {posSummary.avgEntryUsd > 0 ? ` · Avg ${formatTokenPrice(posSummary.avgEntryUsd)}` : ""}
            </span>
            {posSummary.wallets.length > 1 ? (
              <button
                type="button"
                className="mvp-wallet-toggle num"
                aria-expanded={walletsOpen}
                data-testid="your-position-wallets-toggle"
                onClick={() => setWalletsOpen((o) => !o)}
              >
                <span>{posSummary.wallets.length} fresh wallets</span>
                <ChevronDown size={11} className={walletsOpen ? "is-open" : undefined} />
              </button>
            ) : (
              <span className="td-muted">W#{posSummary.wallets[0]!.walletIndex + 1}</span>
            )}
          </div>

          {walletsOpen && posSummary.wallets.length > 1 && (
            <div className="mvp-wallet-list" data-testid="your-position-wallets-list">
              {posSummary.wallets.map((w) => {
                const qty = Number(parseRawBigInt(w.amountRaw)) / 10 ** w.decimals;
                return (
                  <div key={w.id} className="mvp-wallet-row num">
                    <span className="mvp-wallet-row-l">
                      <span className="mvp-wallet-badge">W#{w.walletIndex + 1}</span>
                      <span className="td-muted">{shortAddr(w.walletAddressW, 5, 4)}</span>
                    </span>
                    <span className="mvp-wallet-row-r">
                      <span>
                        {w.sold
                          ? `+$${(w.creditedUsd ?? 0).toFixed(2)}`
                          : `$${(
                              posSummary.hasLivePrice && posSummary.markPriceUsd !== null
                                ? qty * posSummary.markPriceUsd
                                : w.usdSpent
                            ).toFixed(2)} · ${formatTokenQty(qty)}`}
                      </span>
                      <a
                        href={w.sold && w.sellExplorerUrl ? w.sellExplorerUrl : w.buyExplorerUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="mvp-wallet-tx"
                        title="View on explorer"
                      >
                        <ExternalLink size={11} />
                      </a>
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          {posTab === "open" && selectedOpenGroup && (
            <div className="mvp-pos-quick-sells mvp-presets-4" role="group" aria-label="Quick partial sell">
              {SELL_PCT_PRESETS.map((pct) => {
                const estSlice = (posSummary.valueUsd * pct) / 100;
                const disabled = props.busy || (pct < 100 && estSlice < MIN_PARTIAL_SELL_USD);
                return (
                  <button
                    key={pct}
                    type="button"
                    className="mvp-qsell-btn num"
                    disabled={disabled}
                    title={
                      disabled && pct < 100
                        ? `Slice ≈ $${estSlice.toFixed(2)} is under $0.05 minimum`
                        : `Sell ${pct}% of ${token?.symbol ?? "position"}`
                    }
                    onClick={() => props.onSellGroup(selectedOpenGroup.wallets, pct)}
                  >
                    {pct}%
                  </button>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="mvp-pos-empty" data-testid="your-position-empty">
          <span className="mvp-pos-empty-shield">
            <DotPrivacyShield size={36} dim={0.9} testId="ticket-empty-shield" />
          </span>
          <span className="mvp-pos-empty-txt">
            {posTab === "open"
              ? `No open ${token?.symbol ?? "token"} position.`
              : `No closed ${token?.symbol ?? "token"} trades yet.`}
          </span>
        </div>
      )}
    </div>
  );
}

/** Reusable About <TOKEN> + flat monochrome Token Safety Grid shared by Desktop sidebar & Mobile Info tab */
export function TokenInfoSections(props: {
  readonly token: CatalogToken | null;
  readonly insights: TokenInsightsResponse | null;
}) {
  const token = props.token;
  const chainMeta = token ? CHAIN_META[token.chain] : CHAIN_META.solana;
  const security = useMemo(
    () => (token ? resolveSecuritySummary(token, props.insights) : null),
    [token, props.insights],
  );

  const heatTiles = useMemo(() => {
    const ch = props.insights?.changes;
    return [
      { label: "5M", value: ch?.m5 ?? token?.change5mPct ?? null },
      { label: "1H", value: ch?.h1 ?? null },
      { label: "4H", value: ch?.h4 ?? null },
      { label: "24H", value: ch?.h24 ?? token?.change24hPct ?? null },
    ];
  }, [props.insights, token]);

  const activity = props.insights?.activity24h;
  const totalTx = (activity?.buys ?? 0) + (activity?.sells ?? 0);
  const buyTxShare = totalTx > 0 ? (activity?.buys ?? 0) / totalTx : 0.5;
  const totalVol = (activity?.buyVolUsd ?? 0) + (activity?.sellVolUsd ?? 0);
  const buyVolShare = totalVol > 0 ? (activity?.buyVolUsd ?? 0) / totalVol : 0.5;
  const totalMakers = (activity?.buyers ?? 0) + (activity?.sellers ?? 0);
  const buyerShare = totalMakers > 0 ? (activity?.buyers ?? 0) / totalMakers : 0.5;

  const website = props.insights?.socials.website ?? null;
  const twitter = props.insights?.socials.twitter ?? null;
  const explorerUrl =
    props.insights?.socials.explorerUrl ?? (token ? defaultExplorerUrl(token.chain, token.address) : null);

  if (!token) return null;

  return (
    <>
      <div className="mvp-ticket-sec" data-testid="about-token-panel">
        <div className="mvp-about-head">
          <div className="mvp-sec-title">About {token.symbol}</div>
          <div className="mvp-about-sub">
            <img src={chainMeta.icon} alt="" width={12} height={12} />
            <span>{chainMeta.label}</span>
            <span className="mvp-sub-sep">·</span>
            <span>{resolveExactDexName(token.chain, token.venue)}</span>
            {props.insights?.createdAtMs && (
              <>
                <span className="mvp-sub-sep">·</span>
                <span className="num">{formatRelativeAge(props.insights.createdAtMs)}</span>
              </>
            )}
          </div>
        </div>

        <div className="mvp-heat-grid">
          {heatTiles.map((tile) => {
            const hasVal = tile.value !== null && Number.isFinite(tile.value);
            const val = tile.value ?? 0;
            const up = val >= 0;
            const alpha = hasVal ? Math.min(0.18, heatAlpha(val) * 0.34) : 0;
            const bg = hasVal
              ? `rgba(${up ? "80,227,151" : "241,106,106"}, ${alpha.toFixed(3)})`
              : "#141414";
            const fg = !hasVal ? "#6e6e6e" : up ? "#50e397" : "#f16a6a";

            return (
              <div key={tile.label} className="mvp-heat-cell" style={{ background: bg, color: fg }}>
                <span className="mvp-heat-tf" style={{ color: "#8a8a8a" }}>
                  {tile.label}
                </span>
                <span className="mvp-heat-val num">{hasVal ? formatSignedPct(val) : EMPTY_DASH}</span>
              </div>
            );
          })}
        </div>

        <div className="mvp-flows">
          <PressureRow
            leftVal={totalTx > 0 ? formatCompactInt(activity?.buys) : EMPTY_DASH}
            leftLbl="buys"
            rightVal={totalTx > 0 ? formatCompactInt(activity?.sells) : EMPTY_DASH}
            rightLbl="sells"
            buyShare={buyTxShare}
          />
          <PressureRow
            leftVal={
              totalVol > 0
                ? formatCompactUsd(activity?.buyVolUsd)
                : formatCompactUsd((token.vol24hUsd ?? 0) * 0.5)
            }
            leftLbl="buy vol"
            rightVal={
              totalVol > 0
                ? formatCompactUsd(activity?.sellVolUsd)
                : formatCompactUsd((token.vol24hUsd ?? 0) * 0.5)
            }
            rightLbl="sell vol"
            buyShare={buyVolShare}
          />
          <PressureRow
            leftVal={totalMakers > 0 ? formatCompactInt(activity?.buyers) : EMPTY_DASH}
            leftLbl="buyers"
            rightVal={totalMakers > 0 ? formatCompactInt(activity?.sellers) : EMPTY_DASH}
            rightLbl="sellers"
            buyShare={buyerShare}
          />
        </div>

        <div className="mvp-social-links">
          {explorerUrl && (
            <a href={explorerUrl} target="_blank" rel="noopener noreferrer" className="mvp-social-pill">
              <ExternalLink size={12} />
              <span>Explorer</span>
            </a>
          )}
          <a
            href={twitter ?? xSearchUrl(token.symbol, token.address)}
            target="_blank"
            rel="noopener noreferrer"
            className="mvp-social-pill"
          >
            <Search size={12} />
            <span>{twitter ? "X" : "Search X"}</span>
          </a>
          {website && (
            <a href={website} target="_blank" rel="noopener noreferrer" className="mvp-social-pill">
              <Globe size={12} />
              <span>Website</span>
            </a>
          )}
        </div>
      </div>

      {security && (
        <div className="mvp-ticket-sec" data-testid="token-safety-grid">
          <div className="mvp-safety-head">
            <span className="mvp-sec-title">Token safety</span>
            <span className="mvp-safety-summary num">
              {security.passedCount}/{security.checks.length} clear
            </span>
          </div>

          <div className="mvp-risk-grid">
            {security.checks.slice(0, 6).map((chk) => {
              const tone = chk.status === "pass" ? "good" : chk.status === "fail" ? "bad" : "warn";
              const shortVal = chk.status === "pass" ? "Clear" : chk.status === "fail" ? "Risk" : "Watch";
              return (
                <div key={chk.id} className="mvp-risk-cell" data-tone={tone} title={chk.detail ?? chk.label}>
                  <span className="mvp-risk-lbl">{chk.label}</span>
                  <span className="mvp-risk-val num">
                    {chk.status === "pass" ? <ShieldCheck size={12} /> : <AlertTriangle size={12} />}
                    <span>{shortVal}</span>
                  </span>
                  {chk.detail && <span className="mvp-risk-sub">{chk.detail}</span>}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </>
  );
}

export function TradeTicketPanel(props: TradeTicketProps) {
  const busy = props.running || props.busySellId !== null;

  return (
    <aside className="mvp-ticket" aria-label="Trade ticket" data-testid="mvp-ticket">
      <TradeOrderForm
        token={props.token}
        catalog={props.catalog}
        extraPrices={props.extraPrices}
        farUsdc={props.farUsdc}
        maxSwapUsd={props.maxSwapUsd}
        usdInput={props.usdInput}
        onUsdInputChange={props.onUsdInputChange}
        execMode={props.execMode}
        onExecModeChange={props.onExecModeChange}
        slippageBps={props.slippageBps}
        onSlippageBpsChange={props.onSlippageBpsChange}
        running={props.running}
        busySellId={props.busySellId}
        error={props.error}
        errorStage={props.errorStage}
        lastExec={props.lastExec}
        execChain={props.execChain}
        traceSteps={props.traceSteps}
        positions={props.positions}
        onBuy={props.onBuy}
        onSellGroup={props.onSellGroup}
        onInspectInPoc={props.onInspectInPoc}
      />

      <PositionSummarySection
        token={props.token}
        catalog={props.catalog}
        extraPrices={props.extraPrices}
        positions={props.positions}
        busy={busy}
        onSellGroup={props.onSellGroup}
        onOpenShareGroup={props.onOpenShareGroup}
      />

      <TokenInfoSections token={props.token} insights={props.insights} />
    </aside>
  );
}
