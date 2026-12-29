import { type ReactNode, useEffect, useMemo, useState } from "react";
import type { ChainId, TraceStep } from "@unrlzd/blindfill";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Cpu,
  ExternalLink,
  Globe,
  Search,
  Share2,
  ShieldCheck,
  Wallet,
} from "lucide-react";
import type { CatalogToken, PositionRecord, TokenInsightsResponse } from "../api.js";
import type { ExecMode, LastExecutionBanner } from "../components/MvpTrenches.js";
import { SlippageControl } from "../components/SlippageControl.js";
import { resolveLaunchpad } from "../lib/launchpad.js";
import { resolveStepperDexLabel, TokenVenue } from "../components/TokenFeedRail.js";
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
  tokenGroupKey,
  type AggregatedClosedPosition,
  type AggregatedTokenPosition,
} from "../lib/positionGroups.js";
import { Pane } from "../look/Glass.js";
import { nowOf } from "../look/TradeToast.js";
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

/** the field is as wide as its figures, so the amount stays centred: a point takes about a third of a figure */
function figuresWidth(v: string): string {
  const points = v.includes(".") ? 1 : 0;
  return `${((v.length - points) * 0.62 + points * 0.3 + 0.08).toFixed(2)}em`;
}

export const SELL_PCT_PRESETS = [25, 50, 75, 100] as const;

const MIN_PARTIAL_SELL_USD = 0.05;

function PressureRow(props: {
  readonly leftVal: string;
  readonly leftLbl: string;
  readonly rightVal: string;
  readonly rightLbl: string;
  readonly buyShare: number;
}) {
  const pct = props.buyShare * 100;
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
        {pct > 0 && <div className="mvp-pressure-buy" style={{ flex: pct }} />}
        {pct < 100 && <div className="mvp-pressure-sell" style={{ flex: 100 - pct }} />}
      </div>
    </div>
  );
}

/** logos drawn to their own edge; the others are marks and get room around them */
const FILLED_LOGO = /\/(?:usdc|near-intents|jupiter|aerodrome|letsbonk)\./;

/** The way a trade goes, always on the form: its four stops by name, and under them one line that says what is happening now, how it ended, or the stop it failed at and why. */
export function VisualFillStepper(props: {
  readonly running: boolean;
  readonly error: string | null;
  readonly errorStage?: ErrorStage | null;
  readonly steps: readonly TraceStep[];
  readonly lastExec: LastExecutionBanner | null;
  readonly chainMeta: { label: string; short: string; icon: string };
  readonly dexLabel: string;
  readonly dexLogo: string;
  /** a sale goes the other way: from the wallet to private cash */
  readonly selling?: boolean;
  /** no trade to tell of: the line holds `children`, an option of the next order */
  readonly idle?: boolean;
  readonly split?: boolean;
  readonly children?: ReactNode;
  readonly onInspectInPoc: () => void;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  useEffect(() => {
    if (props.running) setDetailsOpen(false);
  }, [props.running]);
  // the steps stay while they are being read
  const idle = props.idle && !detailsOpen;

  // a sale over several wallets can stop half way: it has a last fill and an error
  const isFailed = !idle && !props.running && Boolean(props.error);
  // up to the signature each step is this page's own; past it the solver pays, buys and delivers and answers once
  const [, leg, step] = /^(?:leg(\d+)-)?(.*)$/.exec(props.steps[props.steps.length - 1]?.step ?? "")!;
  const [now, , inSolver] = nowOf({ kind: props.selling ? "sell" : "buy", step, dex: props.dexLabel });
  const activeHop = step === "" ? 0 : 1;

  const failedStage: ErrorStage | undefined = useMemo(() => {
    if (props.errorStage) return props.errorStage;
    if (props.error) return formatUserError(props.error).stage;
    return undefined;
  }, [props.errorStage, props.error]);

  const path = [
    { id: "vault", label: "Private cash", logo: "/logos/near-intents.jpg" },
    { id: "solver", label: "Solver", logo: null },
    { id: "dex", label: props.dexLabel, logo: props.dexLogo },
    { id: "wallet", label: props.selling ? "Wallet" : props.split ? "New wallets" : "New wallet", logo: null },
  ];
  const hops = props.selling ? path.reverse() : path;
  const failedHop = isFailed ? hops.findIndex((h) => h.id === failedStage) : -1;
  const stateOf = (idx: number) => {
    if (failedHop >= 0) return idx === failedHop ? "failed" : idx < failedHop ? "done" : "";
    if (!props.running || idx < activeHop) return "done";
    return inSolver || idx === activeHop ? "active" : "";
  };

  return (
    <div className="mvp-stepper" data-testid="visual-fill-stepper">
      <div className="mvp-stepper-hops" data-run={(props.running && inSolver) || undefined}>
        {hops.map((hop, idx) => (
          <div key={hop.id} data-hop={hop.id} className={`mvp-hop ${stateOf(idx)}`}>
            <span className="mvp-hop-node">
              {hop.logo && <img src={hop.logo} alt="" data-filled={FILLED_LOGO.test(hop.logo) || undefined} />}
              {hop.id === "solver" && <Cpu size={16} />}
              {hop.id === "wallet" && (
                <>
                  <Wallet size={16} />
                  <img src={props.chainMeta.icon} alt="" className="mvp-hop-chain" />
                </>
              )}
            </span>
            <span className="mvp-hop-lbl">{hop.label}</span>
          </div>
        ))}
      </div>

      <div className="mvp-stage">
        {idle ? (
          props.children
        ) : (
          <div className={`mvp-stepper-end${isFailed ? " is-failed" : ""}`}>
            {isFailed ? (
              <>
                <AlertTriangle size={15} strokeWidth={2} aria-hidden="true" className="mvp-stepper-err-ico" />
                <span className="mvp-stepper-err" role="alert">
                  {props.error}
                </span>
              </>
            ) : (
              <>
                {!props.running && <Check size={16} strokeWidth={2.6} aria-hidden="true" />}
                <span className="mvp-stepper-status num" role="status">
                  {props.running
                    ? Number(leg) > 1
                      ? `${now}, wallet ${leg}`
                      : now
                    : props.lastExec
                      ? `${props.lastExec.kind === "sell" ? "Sold" : "Bought"} ${props.lastExec.symbol} in ${(props.lastExec.ms / 1000).toFixed(1)}s`
                      : "Done"}
                </span>
              </>
            )}
            {!props.running && props.steps.length > 0 && (
              <button
                type="button"
                className="mvp-stepper-detbtn"
                aria-expanded={detailsOpen}
                onClick={() => setDetailsOpen((o) => !o)}
              >
                Details
              </button>
            )}
          </div>
        )}

        {detailsOpen && props.steps.length > 0 && (
          <div className="mvp-stepper-details glass-float">
            {props.steps.map((st, idx) => (
              <div key={`${st.step}-${idx}`} className="mvp-stepper-detrow">
                <div className="mvp-stepper-dettop">
                  <span className="mvp-stepper-detlbl">{st.label}</span>
                  <span className="num td-muted">{st.ms}ms</span>
                </div>
                {st.detail && <div className="mvp-stepper-detmsg num">{st.detail}</div>}
              </div>
            ))}
            <div className="mvp-stepper-links">
              {props.lastExec?.explorerUrl && (
                <a href={props.lastExec.explorerUrl} target="_blank" rel="noopener noreferrer">
                  Explorer
                </a>
              )}
              <button type="button" onClick={props.onInspectInPoc}>
                Open in POC
              </button>
            </div>
          </div>
        )}
      </div>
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
  const venue = token ? resolveLaunchpad(token) : null;

  const selectedOpenGroup = useMemo(() => {
    if (!token) return null;
    const targetKey = tokenGroupKey(token.chain, token.address);
    return (
      groupOpenPositionsByToken(props.positions, props.catalog, props.extraPrices).find(
        (g) => g.key === targetKey,
      ) ?? null
    );
  }, [props.positions, props.catalog, props.extraPrices, token]);

  const sellSliceTokenQty = selectedOpenGroup ? (selectedOpenGroup.totalTokenQty * sellPct) / 100 : 0;
  const sellSliceUsd = selectedOpenGroup ? (selectedOpenGroup.totalValueUsd * sellPct) / 100 : 0;
  const sellTooSmall = Boolean(selectedOpenGroup && sellPct < 100 && sellSliceUsd < MIN_PARTIAL_SELL_USD);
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

  // four choices: the most this order can spend takes the last place when it is not one of them
  const presets = getBuyPresets(props.maxSwapUsd);
  const maxUsd = buyLimits.effectiveMaxUsd;
  const showMax = maxUsd > 0 && Number(presets[presets.length - 1]!.value) !== maxUsd;
  const split = props.execMode === "split";

  const steps = props.traceSteps ?? [];
  const order = `${token?.chain}:${token?.address}:${ticketSide}:${props.usdInput}:${sellPct}:${props.execMode}`;
  const [seenAt, setSeenAt] = useState<string | null>(null);
  useEffect(() => setSeenAt(null), [busy]);
  useEffect(() => {
    setSeenAt((cur) => cur ?? order);
  }, [order, busy]);
  // a finished trade says so for a moment, then the form is ready for the next one; a failed one stays
  const [wasBusy, setWasBusy] = useState(busy);
  const [justDone, setJustDone] = useState(false);
  const [soldLast, setSoldLast] = useState(false);
  if (busy !== wasBusy) {
    setWasBusy(busy);
    if (busy) setSoldLast(props.busySellId !== null);
    setJustDone(!busy && !props.error);
  }
  useEffect(() => {
    if (!justDone) return;
    const id = setTimeout(() => setJustDone(false), 8_000);
    return () => clearTimeout(id);
  }, [justDone]);
  const showStepper =
    busy ||
    ((justDone || (Boolean(props.error) && steps.length > 0)) && (seenAt === null || seenAt === order));
  const stepperChain: ChainId = (showStepper ? props.execChain : null) ?? token?.chain ?? "solana";
  const stepperChainMeta = CHAIN_META[stepperChain];
  // the name and the logo come from one place, so they can never disagree
  const stepperVenue =
    token?.chain === stepperChain && venue ? venue : resolveLaunchpad({ chain: stepperChain, address: "", venue: "" });
  const stepperDexLabel = resolveStepperDexLabel(stepperChain, stepperVenue.executionVenueLabel);
  const flow = (option: ReactNode) => (
    <VisualFillStepper
      key={`${token?.chain}:${token?.address}`}
      idle={!showStepper}
      running={busy}
      error={props.error}
      errorStage={props.errorStage}
      steps={steps}
      lastExec={props.lastExec}
      chainMeta={stepperChainMeta}
      dexLabel={stepperDexLabel}
      dexLogo={stepperVenue.executionVenueLogo}
      selling={showStepper ? soldLast : ticketSide === "sell"}
      split={split}
      onInspectInPoc={props.onInspectInPoc}
    >
      {option}
    </VisualFillStepper>
  );
  // a trade's own error stands on the form and in the notice; this is one with no trade behind it, such as a balance that did not load
  const plainError = props.error && !showStepper && steps.length === 0 ? props.error : null;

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
          <label className="mvp-amount" data-empty={props.usdInput === "" || undefined}>
            <span className="mvp-amount-row">
              <span className="mvp-amount-sign">$</span>
              <input
                className="mvp-amount-input num"
                type="text"
                inputMode="decimal"
                value={props.usdInput}
                size={Math.max(1, props.usdInput.length || 4)}
                style={{ width: figuresWidth(props.usdInput || "0.00") }}
                onChange={(e) => {
                  const v = e.target.value.replace(/[^0-9.]/g, "");
                  if ((v.match(/\./g) ?? []).length <= 1) props.onUsdInputChange(v);
                }}
                placeholder="0.00"
                aria-label="Buy amount in USDC"
              />
            </span>
            <span className="mvp-amount-sub">
              {buyInlineWarn ? (
                <span className="mvp-inline-warn" role="alert" data-testid="buy-inline-warn">
                  {buyInlineWarn}
                </span>
              ) : (
                <span className="num" data-testid="buy-est-receive">
                  {`${hasEstReceive ? "≈ " : ""}${estReceive} ${token?.symbol ?? ""}`}
                </span>
              )}
            </span>
          </label>

          <div className="mvp-presets mvp-presets-4">
            {(showMax ? presets.slice(0, -1) : presets).map((p) => {
              const presetVal = Number(p.value);
              const presetDisabled =
                busy ||
                (props.farUsdc !== null && presetVal > maxUsd + 1e-9) ||
                (split && presetVal < MIN_STEALTH_SPLIT_USD);
              const active = Number(props.usdInput) === presetVal && props.usdInput !== "" && !presetDisabled;
              return (
                <button
                  key={p.value}
                  type="button"
                  disabled={presetDisabled}
                  className={`mvp-preset-btn buy num ${active ? "active" : ""}`}
                  onClick={() => props.onUsdInputChange(p.value)}
                >
                  {p.label.replace(/\.00$/, "")}
                </button>
              );
            })}
            {showMax && (
              <button
                type="button"
                className={`mvp-preset-btn buy num ${Number(props.usdInput) === maxUsd ? "active" : ""}`}
                data-testid="buy-max-btn"
                disabled={busy}
                onClick={() => props.onUsdInputChange(maxUsd.toFixed(2))}
              >
                Max {formatMaxUsd(maxUsd, buyLimits.cappedByBalance)}
              </button>
            )}
          </div>

          {flow(
            <button
              type="button"
              role="switch"
              aria-checked={split}
              data-testid="ticket-split"
              className="mvp-opt"
              title="Splits the buy over 2 to 3 new wallets"
              onClick={() => props.onExecModeChange(split ? "direct" : "split")}
            >
              <span>Stealth Split</span>
              {split && <span className="mvp-opt-val">2-3 new wallets</span>}
              <i className="mvp-switch" aria-hidden="true" />
            </button>,
          )}

          <button
            type="button"
            className="mvp-cta mvp-cta-buy"
            data-testid="ticket-buy-cta"
            disabled={busy || !token || !buyValidation.ok}
            onClick={props.onBuy}
          >
            {props.running
              ? "Buying"
              : props.execMode === "split"
                ? `Stealth Split ${token?.symbol ?? ""}`
                : `Private Buy ${token?.symbol ?? ""}`}
          </button>
        </>
      ) : (
        <>
          <div className="mvp-amount">
            <span className="mvp-amount-row">
              <span className="mvp-amount-readout num" data-testid="sell-slice-amount">
                {selectedOpenGroup ? formatTokenQty(sellSliceTokenQty) : "0"}
              </span>
              <span className="mvp-amount-unit">{token?.symbol ?? "TOKEN"}</span>
            </span>
            <span className="mvp-amount-sub">
              {sellTooSmall ? (
                <span className="mvp-inline-warn" role="alert">
                  This part is worth less than $0.05. Pick a larger one.
                </span>
              ) : (
                <span className="num" data-testid="sell-slice-usd">
                  {selectedOpenGroup
                    ? selectedOpenGroup.hasLivePrice
                      ? `≈ $${sellSliceUsd.toFixed(2)}`
                      : EMPTY_DASH
                    : null}
                </span>
              )}
            </span>
          </div>

          <div className="mvp-presets mvp-presets-4" role="group" aria-label="Sell percentage presets">
            {SELL_PCT_PRESETS.map((pct) => (
              <button
                key={pct}
                type="button"
                data-testid={`sell-pct-${pct}`}
                className={`mvp-preset-btn sell num ${sellPct === pct ? "active" : ""}`}
                disabled={busy}
                onClick={() => setSellPct(pct)}
              >
                {pct}%
              </button>
            ))}
          </div>

          {flow(
            <div className="mvp-opt">
              <span>Paid to</span>
              <span className="mvp-opt-val">
                <img src="/logos/usdc.svg" alt="" width={16} height={16} />
                Private cash
              </span>
            </div>,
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
              ? "Selling"
              : selectedOpenGroup
                ? `Private Sell ${token?.symbol ?? ""}`
                : `No ${token?.symbol ?? "token"} held`}
          </button>
        </>
      )}

      <div className="mvp-ticket-foot">
        {venue && (
          <span className="mvp-route" title="Network fee included">
            <img src={venue.executionVenueLogo} alt="" width={16} height={16} />
            {venue.executionVenueLabel}
          </span>
        )}
        <SlippageControl
          slippageBps={props.slippageBps ?? DEFAULT_BUY_SLIPPAGE_BPS}
          onChange={(bps) => props.onSlippageBpsChange?.(bps)}
          disabled={busy}
          className="mvp-exec-foot-wrap"
          testIdPrefix="mvp-slippage"
        />
      </div>

      {plainError && <div className="err-banner">{plainError}</div>}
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
          <div className="mvp-pos-toprow num">
            <span className="mvp-pos-hero">
              {posSummary.hasLivePrice ? `$${posSummary.valueUsd.toFixed(2)}` : EMPTY_DASH}
            </span>
            {posSummary.hasLivePrice ? (
              <span className={`mvp-pos-pnl ${posSummary.pnlUsd >= 0 ? "pos" : "neg"}`}>
                <b>{formatSignedUsd(posSummary.pnlUsd)}</b>
                <span>{formatSignedPct(posSummary.pnlPct)}</span>
              </span>
            ) : (
              <span className="td-muted">No live quote</span>
            )}
          </div>

          <dl className="mvp-pos-facts num">
            <div>
              <dt>Cost</dt>
              <dd>${posSummary.costUsd.toFixed(2)}</dd>
            </div>
            <div>
              <dt>Average price</dt>
              <dd>{posSummary.avgEntryUsd > 0 ? formatTokenPrice(posSummary.avgEntryUsd) : EMPTY_DASH}</dd>
            </div>
            <div>
              {posTab === "open" ? (
                <>
                  <dt>Held</dt>
                  <dd>{formatTokenQty(posSummary.tokenQty)}</dd>
                </>
              ) : (
                <>
                  <dt>Received</dt>
                  <dd>${posSummary.valueUsd.toFixed(2)}</dd>
                </>
              )}
            </div>
          </dl>

          {walletsOpen && posSummary.wallets.length > 1 && (
            <div className="mvp-wallet-list" data-testid="your-position-wallets-list">
              {posSummary.wallets.map((w) => {
                const qty = Number(parseRawBigInt(w.amountRaw)) / 10 ** w.decimals;
                return (
                  <div key={w.id} className="mvp-wallet-row num">
                    <span className="mvp-wallet-row-l">
                      <span className="mvp-wallet-badge">Wallet {w.walletIndex + 1}</span>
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

          <div className="mvp-pos-foot">
            {posSummary.wallets.length > 1 ? (
              <button
                type="button"
                className="mvp-wallet-toggle num"
                aria-expanded={walletsOpen}
                data-testid="your-position-wallets-toggle"
                onClick={() => setWalletsOpen((o) => !o)}
              >
                <span>{posSummary.wallets.length} wallets</span>
                <ChevronDown size={13} className={walletsOpen ? "is-open" : undefined} />
              </button>
            ) : (
              <span className="num mvp-pos-wallet">
                Wallet {posSummary.wallets[0]!.walletIndex + 1}
                <a
                  href={posSummary.wallets[0]!.sellExplorerUrl ?? posSummary.wallets[0]!.buyExplorerUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {shortAddr(posSummary.wallets[0]!.walletAddressW, 5, 4)}
                </a>
              </span>
            )}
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
        </div>
      ) : (
        <div className="mvp-pos-empty" data-testid="your-position-empty">
          <span className="mvp-pos-empty-shield">
            <DotPrivacyShield size={36} dim={0.9} testId="ticket-empty-shield" />
          </span>
          <span className="mvp-pos-empty-txt">
            {posTab === "open"
              ? `You don't hold ${token?.symbol ?? "this token"} yet.`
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
            {props.insights?.createdAtMs && (
              <>
                <span className="mvp-sub-sep">·</span>
                <span className="num">{formatRelativeAge(props.insights.createdAtMs)}</span>
              </>
            )}
          </div>
          <TokenVenue token={token} />
        </div>

        <div className="mvp-heat-grid">
          {heatTiles.map((tile) => {
            const hasVal = tile.value !== null && Number.isFinite(tile.value);
            const val = tile.value ?? 0;
            const up = val >= 0;
            const alpha = hasVal ? Math.min(0.18, heatAlpha(val) * 0.34) : 0;
            const bg = hasVal
              ? `rgba(${up ? "80,227,151" : "255, 93, 77"}, ${alpha.toFixed(3)})`
              : "var(--bg-raised)";
            const fg = !hasVal ? "var(--text-3)" : up ? "#50e397" : "#ff5d4d";

            return (
              <div key={tile.label} className="mvp-heat-cell" style={{ background: bg, color: fg }}>
                <span className="mvp-heat-tf" style={{ color: "var(--text-3)" }}>
                  {tile.label}
                </span>
                <span className="mvp-heat-val num">{hasVal ? formatSignedPct(val) : EMPTY_DASH}</span>
              </div>
            );
          })}
        </div>

        {(totalTx > 0 || totalVol > 0 || totalMakers > 0) && (
          <div className="mvp-flows">
            {totalTx > 0 && (
              <PressureRow
                leftVal={formatCompactInt(activity?.buys)} leftLbl="buys"
                rightVal={formatCompactInt(activity?.sells)} rightLbl="sells"
                buyShare={buyTxShare}
              />
            )}
            {totalVol > 0 && (
              <PressureRow
                leftVal={activity?.buyVolUsd === 0 ? "$0" : formatCompactUsd(activity?.buyVolUsd)} leftLbl="buy vol"
                rightVal={activity?.sellVolUsd === 0 ? "$0" : formatCompactUsd(activity?.sellVolUsd)} rightLbl="sell vol"
                buyShare={buyVolShare}
              />
            )}
            {totalMakers > 0 && (
              <PressureRow
                leftVal={formatCompactInt(activity?.buyers)} leftLbl="buyers"
                rightVal={formatCompactInt(activity?.sellers)} rightLbl="sellers"
                buyShare={buyerShare}
              />
            )}
          </div>
        )}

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
    <aside className="mvp-ticket mvp-side" aria-label="Trade ticket" data-testid="mvp-ticket">
      <div className="glass mvp-ticket-card">
      <Pane />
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
      </div>

      <div className="glass mvp-facts-card">
      <Pane />
      <div className="mvp-facts-scroll">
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
      </div>
      </div>
    </aside>
  );
}
