import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AttestationReport, ChainId, TraceStep } from "@unrlzd/blindfill";
import {
  ArrowRight,
  Check,
  ChevronDown,
  Copy,
  Cpu,
  ExternalLink,
  Globe,
  KeyRound,
  Search,
  Share2,
  Split,
  Star,
  Wallet,
  X,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { toast } from "sonner";
import {
  type CandleBar,
  type CatalogToken,
  type PositionRecord,
  type SettlementHealth,
  type TickerQuote,
  type TokenInsightsResponse,
  type TokenRecentTrade,
  evaluateLiveAttestation,
  fetchTokenInsights,
} from "../api.js";
import { FooterLinks } from "../components/FooterLinks.js";
import type { ExecMode, LastExecutionBanner } from "../components/MvpTrenches.js";
import { SettlementNotice } from "../components/SettlementNotice.js";
import type { ErrorStage } from "../lib/formatError.js";
import "../styles/tokens.css";
import "../styles/mvp.css";
import { extractUserFills } from "./chartMarkers/markers.js";
import { DotPrivacyShield, DotVeilBridge, HalftoneCorner } from "./dotArt/ConfidentialDotArt.js";
import { KlineChartPanel } from "./KlineChartPanel.js";
import { TokenSymbol, TokenVenue } from "../components/TokenFeedRail.js";
import { MvpTokenAvatar, RetractableRail } from "./RetractableRail.js";
import { SharePnlModal, type SharePnlData } from "./SharePnlModal.js";
import {
  groupClosedPositionsByToken,
  groupOpenPositionsByToken,
  parseRawBigInt,
  type AggregatedClosedPosition,
  type AggregatedTokenPosition,
} from "../lib/positionGroups.js";
import {
  PositionSummarySection,
  SELL_PCT_PRESETS,
  TokenInfoSections,
  TradeOrderForm,
  TradeTicketPanel,
} from "./TradeTicketPanel.js";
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
  formatTriPct,
  shortAddr,
  xSearchUrl,
} from "./format.js";
import { isPlausibleLiveTick } from "./klineMath.js";

const TICKER_ORDER = ["NEAR", "SOL", "ETH", "BNB", "BTC"] as const;

type LowerTab = "trades" | "positions" | "privacy" | "info";

function tradeKey(tr: TokenRecentTrade): string {
  return tr.txUrl ? `${tr.txUrl}:${tr.side}` : `${tr.id}:${tr.timeMs}`;
}

function mergeTradeLists(
  existing: readonly TokenRecentTrade[],
  incoming: readonly TokenRecentTrade[],
): { merged: TokenRecentTrade[]; freshIds: Set<string> } {
  const byKey = new Map<string, TokenRecentTrade>();
  for (const t of existing) byKey.set(tradeKey(t), t);
  const freshIds = new Set<string>();
  for (const t of incoming) {
    const k = tradeKey(t);
    if (!byKey.has(k) && existing.length > 0) freshIds.add(t.id);
    byKey.set(k, t);
  }
  const merged = Array.from(byKey.values())
    .sort((a, b) => b.timeMs - a.timeMs)
    .slice(0, 80);
  return { merged, freshIds };
}

function InlineDivergingBar(props: { readonly pct: number; readonly maxAbs: number }) {
  const half = Math.min(50, Math.sqrt(Math.abs(props.pct) / Math.max(25, props.maxAbs)) * 50);
  const up = props.pct >= 0;
  return (
    <div className="mvp-divbar" aria-hidden="true">
      <div className="mvp-divbar-track" />
      <div className="mvp-divbar-mid" />
      <div
        className={`mvp-divbar-fill ${up ? "up" : "down"}`}
        style={{
          left: up ? "50%" : `${50 - half}%`,
          width: `${Math.max(1.5, half)}%`,
        }}
      />
    </div>
  );
}

export interface MvpTerminalProps {
  readonly agentDock?: React.ReactNode;
  readonly selectedSuffix?: string;
  readonly catalog: readonly CatalogToken[];
  readonly extraPrices?: Readonly<Record<string, number>>;
  readonly selectedToken: CatalogToken | null;
  readonly selectedKey: string;
  readonly tickFlash: Readonly<Record<string, "up" | "down">>;
  readonly lastUpdatedSec: number;
  readonly searchQuery: string;
  readonly onSearchQueryChange: (q: string) => void;
  readonly onSelectToken: (t: CatalogToken) => void;
  readonly onLiveTokenPrice?: (chain: ChainId, address: string, priceUsd: number) => void;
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
  readonly settlementHealth?: SettlementHealth | null;
  readonly onSettlementHealth?: (health: SettlementHealth) => void;
  readonly lastExec: LastExecutionBanner | null;
  readonly execChain?: ChainId | null;
  readonly traceSteps?: readonly TraceStep[];
  readonly positions: readonly PositionRecord[];
  readonly tickers: readonly TickerQuote[];
  readonly attestation?: AttestationReport | null;
  readonly watchlist: ReadonlySet<string>;
  readonly onToggleWatch: (key: string) => void;
  readonly onOpenTokenPicker: () => void;
  readonly onBuy: () => void;
  readonly onSellGroup: (wallets: readonly PositionRecord[], pct?: number) => void;
  readonly onInspectInPoc: () => void;
}

export function MvpTerminal(props: MvpTerminalProps) {
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [lowerTab, setLowerTab] = useState<LowerTab>("trades");
  const [tradeSideFilter, setTradeSideFilter] = useState<"all" | "buy" | "sell">("all");
  const [tradesPaused, setTradesPaused] = useState(false);
  const [frozenTrades, setFrozenTrades] = useState<readonly TokenRecentTrade[] | null>(null);
  const [copiedAddr, setCopiedAddr] = useState(false);
  const [insights, setInsights] = useState<TokenInsightsResponse | null>(null);
  const [liveTrades, setLiveTrades] = useState<TokenRecentTrade[]>([]);
  const [freshTradeIds, setFreshTradeIds] = useState<Set<string>>(() => new Set());
  const [chartHeight, setChartHeight] = useState<number>(() =>
    typeof window !== "undefined" && window.innerHeight <= 790 ? 390 : 430,
  );
  const [loadedCandles, setLoadedCandles] = useState<readonly CandleBar[]>([]);
  const [shareModalData, setShareModalData] = useState<SharePnlData | null>(null);
  const [expandedGroupKeys, setExpandedGroupKeys] = useState<Set<string>>(() => new Set());

  // Native trade sheet state (<= 959px: phone + tablet portrait)
  const [mobileTradeSheet, setMobileTradeSheet] = useState<"buy" | "sell" | null>(null);
  const [sellTimes, setSellTimes] = useState<Record<string, number>>({});

  // Close mobile/tablet-portrait overlays and leave mobile-only Info tab when expanding to >= 960px
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(min-width: 960px)");
    const onChange = () => {
      if (mq.matches) {
        setMobileTradeSheet(null);
        setLowerTab((cur) => (cur === "info" ? "trades" : cur));
      }
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const centerRef = useRef<HTMLElement | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tradeSheetCloseRef = useRef<HTMLButtonElement | null>(null);
  const onLiveTokenPriceRef = useRef(props.onLiveTokenPrice);
  onLiveTokenPriceRef.current = props.onLiveTokenPrice;
  const tokenPriceRef = useRef<number>(props.selectedToken?.priceUsd ?? 0);
  tokenPriceRef.current = props.selectedToken?.priceUsd ?? 0;

  const token = props.selectedToken;
  const busy = props.running || props.busySellId !== null;
  const openPositions = useMemo(() => props.positions.filter((p) => !p.sold), [props.positions]);

  const tokenPositions = useMemo(() => {
    if (!token) return [];
    return props.positions.filter(
      (p) => p.chain === token.chain && p.tokenAddress.toLowerCase() === token.address.toLowerCase(),
    );
  }, [props.positions, token]);

  const hasSelectedOpenPosition = useMemo(
    () => tokenPositions.some((p) => !p.sold),
    [tokenPositions],
  );

  // Record exact execution timestamp in React state for any live sell observed during this session
  useEffect(() => {
    if (props.lastExec?.kind !== "sell" || !props.lastExec.txHash) return;
    const liveHash = props.lastExec.txHash;
    if (sellTimes[liveHash] !== undefined) return;
    if (!props.positions.some((p) => p.sellTxHash === liveHash)) return;
    setSellTimes((prev) => ({ ...prev, [liveHash]: Date.now() }));
  }, [props.positions, props.lastExec, sellTimes]);

  const activeTokenFills = useMemo(
    () => extractUserFills(props.positions, token, sellTimes),
    [props.positions, token, sellTimes],
  );

  // Lock background scroll, manage focus, and handle Escape while mobile trade sheet is open
  useEffect(() => {
    if (mobileTradeSheet === null) return;

    const prevHtmlOverflow = document.documentElement.style.overflow;
    const prevBodyOverflow = document.body.style.overflow;
    document.documentElement.style.overflow = "hidden";
    document.body.style.overflow = "hidden";

    const raf = requestAnimationFrame(() => {
      tradeSheetCloseRef.current?.focus({ preventScroll: true });
    });

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMobileTradeSheet(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onKey);
      document.documentElement.style.overflow = prevHtmlOverflow;
      document.body.style.overflow = prevBodyOverflow;
    };
  }, [mobileTradeSheet]);

  const toggleGroupExpanded = useCallback((rowKey: string) => {
    setExpandedGroupKeys((prev) => {
      const next = new Set(prev);
      if (next.has(rowKey)) next.delete(rowKey);
      else next.add(rowKey);
      return next;
    });
  }, []);

  const ingestTrades = useCallback((incoming: readonly TokenRecentTrade[]) => {
    if (incoming.length === 0) return;
    setLiveTrades((prev) => {
      const { merged, freshIds } = mergeTradeLists(prev, incoming);
      if (freshIds.size > 0) {
        setFreshTradeIds(freshIds);
        if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
        flashTimerRef.current = setTimeout(() => setFreshTradeIds(new Set()), 950);
      }
      return merged;
    });
  }, []);

  // Fetch /v1/token-insights on token switch + live 20s poll.
  useEffect(() => {
    if (!token) {
      setInsights(null);
      setLiveTrades([]);
      return;
    }
    const ctrl = new AbortController();
    let active = true;
    setInsights(null);
    setLiveTrades([]);
    setFreshTradeIds(new Set());
    setTradesPaused(false);
    setFrozenTrades(null);

    const load = async () => {
      const data = await fetchTokenInsights(token.chain, token.address, ctrl.signal);
      if (!active || ctrl.signal.aborted || !data) return;
      setInsights(data);
      if (data.recentTrades.length > 0) {
        ingestTrades(data.recentTrades);
        const latestTrade = data.recentTrades[0];
        const latestPrice = latestTrade?.priceUsd ?? 0;
        const isFreshTrade = latestTrade !== undefined && Date.now() - latestTrade.timeMs <= 60_000;
        if (
          latestPrice > 0 &&
          (tokenPriceRef.current <= 0 || isFreshTrade) &&
          isPlausibleLiveTick(latestPrice, tokenPriceRef.current)
        ) {
          onLiveTokenPriceRef.current?.(token.chain, token.address, latestPrice);
        }
      }
    };

    void load();
    const poll = setInterval(() => void load(), 20_000);
    return () => {
      active = false;
      ctrl.abort();
      clearInterval(poll);
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    };
  }, [token?.chain, token?.address, ingestTrades]);

  const selectedEntryPriceUsd = useMemo(() => {
    if (!token) return null;
    const matching = openPositions.filter(
      (p) => p.chain === token.chain && p.tokenAddress.toLowerCase() === token.address.toLowerCase(),
    );
    if (matching.length === 0) return null;
    let totalCost = 0;
    let totalQty = 0;
    for (const p of matching) {
      const qty = Number(p.amountRaw) / 10 ** p.decimals;
      if (qty > 0 && p.usdSpent > 0) {
        totalCost += p.usdSpent;
        totalQty += qty;
      }
    }
    return totalQty > 0 ? totalCost / totalQty : null;
  }, [token, openPositions]);

  const openShareForGroup = useCallback(
    (group: AggregatedTokenPosition | AggregatedClosedPosition) => {
      const primary = group.wallets[0]!;
      const liveTok = props.catalog.find(
        (c) => c.chain === group.chain && c.address.toLowerCase() === group.tokenAddress.toLowerCase(),
      );
      const isSelected =
        token &&
        group.chain === token.chain &&
        group.tokenAddress.toLowerCase() === token.address.toLowerCase();
      const isOpen = "totalSpentUsd" in group;

      setShareModalData({
        symbol: group.tokenSymbol,
        tokenIcon: liveTok?.icon,
        chain: group.chain,
        status: isOpen ? "OPEN" : "CLOSED",
        pnlPct: group.pnlPct,
        pnlUsd: group.pnlUsd,
        costUsd: isOpen ? group.totalSpentUsd : group.totalCostUsd,
        valueUsd: isOpen ? group.totalValueUsd : group.totalCreditedUsd,
        entryPriceUsd: group.avgEntryUsd > 0 ? group.avgEntryUsd : null,
        markPriceUsd: isOpen ? group.markPriceUsd : group.avgExitUsd > 0 ? group.avgExitUsd : null,
        hasLivePrice: isOpen ? group.hasLivePrice : true,
        openedAtMs: group.earliestOpenedAtMs ?? primary.openedAtMs,
        walletIndex: primary.walletIndex,
        walletAddressW: primary.walletAddressW,
        candles: isSelected ? loadedCandles : undefined,
      });
    },
    [props.catalog, token, loadedCandles],
  );

  const startSplitDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const startY = e.clientY;
      const startH = chartHeight;
      const containerH = centerRef.current?.clientHeight ?? 800;
      const maxH = Math.max(320, Math.min(680, containerH - 220));
      const minH = 260;

      const onMove = (ev: PointerEvent) => {
        const next = Math.max(minH, Math.min(maxH, startH + (ev.clientY - startY)));
        setChartHeight(next);
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        document.body.style.cursor = "";
      };
      document.body.style.cursor = "row-resize";
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [chartHeight],
  );

  const copyAddress = () => {
    if (!token) return;
    navigator.clipboard
      ?.writeText(token.address)
      .then(() => {
        setCopiedAddr(true);
        toast.success(`Copied ${token.symbol} address`);
        setTimeout(() => setCopiedAddr(false), 1400);
      })
      .catch(() => {});
  };

  const rawTrades = tradesPaused && frozenTrades ? frozenTrades : liveTrades;
  const displayedTrades = useMemo(() => {
    if (tradeSideFilter === "all") return rawTrades;
    return rawTrades.filter((tr) => tr.side === tradeSideFilter);
  }, [rawTrades, tradeSideFilter]);

  const maxTradeUsd = useMemo(
    () => Math.max(100, ...displayedTrades.map((t) => t.amountUsd)),
    [displayedTrades],
  );

  const openGroups = useMemo(
    () => groupOpenPositionsByToken(props.positions, props.catalog, props.extraPrices),
    [props.positions, props.catalog, props.extraPrices],
  );

  const closedGroups = useMemo(
    () => groupClosedPositionsByToken(props.positions),
    [props.positions],
  );

  const totalGroupCount = openGroups.length + closedGroups.length;

  const maxPosAbsPct = useMemo(
    () =>
      Math.max(
        25,
        ...openGroups.filter((g) => g.hasLivePrice).map((g) => Math.abs(g.pnlPct)),
        ...closedGroups.map((g) => Math.abs(g.pnlPct)),
      ),
    [openGroups, closedGroups],
  );

  const tickerDisplay = useMemo(() => {
    const map = new Map<string, TickerQuote>();
    for (const q of props.tickers) map.set(q.symbol.toUpperCase(), q);
    for (const sym of TICKER_ORDER) {
      if (!map.has(sym)) {
        const match = props.catalog.find(
          (c) => c.symbol.toUpperCase() === sym || c.symbol.toUpperCase() === `W${sym}`,
        );
        if (match && match.priceUsd > 0) {
          map.set(sym, { symbol: sym, priceUsd: match.priceUsd, change24hPct: match.change24hPct ?? 0 });
        }
      }
    }
    return TICKER_ORDER.map((sym) => map.get(sym) ?? { symbol: sym, priceUsd: 0, change24hPct: 0 });
  }, [props.tickers, props.catalog]);

  const chg24 = formatTriPct(token?.change24hPct);
  const selectedStarred = props.selectedKey ? props.watchlist.has(props.selectedKey) : false;
  const headerExplorer =
    insights?.socials.explorerUrl ?? (token ? defaultExplorerUrl(token.chain, token.address) : null);

  const shieldPositions = tokenPositions.length > 0 ? tokenPositions : props.positions;
  const primaryShieldPos = shieldPositions[0] ?? null;
  const tdxStatus = useMemo(() => {
    const att = props.attestation;
    if (!att) {
      return {
        verified: false,
        solverLabel: "Pooled float",
        valueText: "Checking...",
        detailText: "Fetching live hardware attestation from solver.",
        verificationUrl: null as string | null,
      };
    }
    const evalRes = evaluateLiveAttestation(att);
    if (evalRes.verified) {
      const mrtdShort = att.measurementSha384 ? shortAddr(att.measurementSha384, 6, 4) : "";
      return {
        verified: true,
        solverLabel: "Sealed Enclave",
        valueText: "Sealed Enclave (Verified)",
        detailText: mrtdShort
          ? `MRTD ${mrtdShort} · Pinned sealed enclave quote & HTTPS cert verified locally.`
          : "Pinned sealed enclave quote & HTTPS cert verified locally.",
        verificationUrl: evalRes.verificationUrl,
      };
    }
    if (att.mode === "phase1-non-tee") {
      return {
        verified: false,
        solverLabel: "Non-TEE preview",
        valueText: "Phase 1 Non-TEE",
        detailText: "Non-TEE preview mode active. Solver holds bounded working float only.",
        verificationUrl: null,
      };
    }
    return {
      verified: false,
      solverLabel: "Pooled float",
      valueText: "Check failed",
      detailText: evalRes.check?.reason ?? "Attestation verification failed.",
      verificationUrl: evalRes.verificationUrl,
    };
  }, [props.attestation]);

  return (
    <div className="mvp-terminal-shell" data-testid="mvp-terminal">
      <SettlementNotice health={props.settlementHealth} variant="terminal" />
      {/* Main 3-Zone UNRLZD Grid */}
      <div className={`mvp-terminal-grid ${railCollapsed ? "rail-slim" : "rail-full"}`}>
        {/* Zone 1: Retractable Left Rail (desktop / wide tablet) */}
        <RetractableRail
          catalog={props.catalog}
          selectedKey={props.selectedKey}
          tickFlash={props.tickFlash}
          query={props.searchQuery}
          onQueryChange={props.onSearchQueryChange}
          collapsed={railCollapsed}
          onToggleCollapsed={() => setRailCollapsed((c) => !c)}
          watchlist={props.watchlist}
          onToggleWatch={props.onToggleWatch}
          onSelectToken={props.onSelectToken}
        />

        {/* Zone 2: Center Stage */}
        <section className="mvp-center-col" ref={centerRef} aria-label="Market chart and live tape">
          {/* Native-App Grade Mobile Token Switcher Header (<= 768px only) */}
          <div className="mvp-mob-header" data-testid="mobile-token-header">
            {token ? (
              <>
                <div className="mvp-mob-tokbar">
                  <button
                    type="button"
                    className="mvp-mob-picker"
                    data-testid="mobile-token-picker-btn"
                    onClick={props.onOpenTokenPicker}
                    aria-label={`Switch token, currently ${token.symbol}`}
                  >
                    <MvpTokenAvatar token={token} size={34} />
                    <div className="mvp-mob-tokid">
                      <span className="mvp-mob-tokrow">
                        <span className="mvp-mob-sym">
                          <TokenSymbol token={token} suffix={props.selectedSuffix} showProgress={false} />
                        </span>
                        <ChevronDown size={15} className="mvp-mob-chev" />
                      </span>
                      <span className="mvp-mob-sub">
                        {CHAIN_META[token.chain].label} · {token.name}
                      </span>
                    </div>
                  </button>

                  <div className="mvp-mob-pricecol num">
                    <span className="mvp-mob-price">{formatTokenPrice(token.priceUsd)}</span>
                    <span className={`mvp-mob-delta ${chg24.cls}`}>{chg24.text}</span>
                  </div>
                </div>

                <TokenVenue token={token} />

                {/* Crisp 3-Cell Monochrome Stat Strip */}
                <div className="mvp-mob-stats num" data-testid="mobile-stat-strip">
                  <div className="mvp-mob-stat">
                    <span className="mvp-mob-stat-k">Market Cap</span>
                    <span className="mvp-mob-stat-v">{formatCompactUsd(token.mcapUsd)}</span>
                  </div>
                  <div className="mvp-mob-stat">
                    <span className="mvp-mob-stat-k">24h Vol</span>
                    <span className="mvp-mob-stat-v">{formatCompactUsd(token.vol24hUsd)}</span>
                  </div>
                  <div className="mvp-mob-stat">
                    <span className="mvp-mob-stat-k">Liquidity</span>
                    <span className="mvp-mob-stat-v">{formatCompactUsd(token.liquidityUsd)}</span>
                  </div>
                </div>
              </>
            ) : (
              <div className="mvp-mob-loading">Loading market feed...</div>
            )}
          </div>

          {/* Desktop Token Header (> 768px) */}
          <div className="mvp-tok-header">
            {token ? (
              <>
                <div className="mvp-hdr-id">
                  <MvpTokenAvatar token={token} size={40} />
                  <div className="mvp-hdr-text">
                    <div className="mvp-hdr-toprow">
                      <button
                        type="button"
                        className="mvp-hdr-switcher"
                        data-testid="header-token-switcher-btn"
                        onClick={props.onOpenTokenPicker}
                        aria-label={`Switch token, currently ${token.symbol}`}
                        title="Switch token"
                      >
                        <span className="mvp-hdr-sym">
                          <TokenSymbol token={token} suffix={props.selectedSuffix} showProgress={false} />
                        </span>
                        <ChevronDown size={14} className="mvp-hdr-chev" aria-hidden="true" />
                      </button>
                      <div className="mvp-hdr-icons">
                        {insights?.socials.website && (
                          <a
                            href={insights.socials.website}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="mvp-hdr-icon-btn"
                            title="Website"
                            aria-label="Website"
                          >
                            <Globe size={12} />
                          </a>
                        )}
                        <a
                          href={insights?.socials.twitter ?? xSearchUrl(token.symbol, token.address)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="mvp-hdr-icon-btn"
                          title={insights?.socials.twitter ? "X" : "Search on X"}
                          aria-label="Search on X"
                        >
                          <Search size={12} />
                        </a>
                        {headerExplorer && (
                          <a
                            href={headerExplorer}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="mvp-hdr-icon-btn"
                            title="Explorer"
                            aria-label="Explorer"
                          >
                            <ExternalLink size={12} />
                          </a>
                        )}
                        <button
                          type="button"
                          className={`mvp-hdr-icon-btn ${selectedStarred ? "starred" : ""}`}
                          title={selectedStarred ? "Remove from watchlist" : "Add to watchlist"}
                          aria-label="Toggle watchlist"
                          aria-pressed={selectedStarred}
                          onClick={() => props.onToggleWatch(props.selectedKey)}
                        >
                          <Star size={12} fill={selectedStarred ? "currentColor" : "none"} />
                        </button>
                      </div>
                    </div>

                    <TokenVenue token={token} />
                    <div className="mvp-hdr-subrow">
                      <span className="mvp-hdr-name">{token.name}</span>
                      {insights?.createdAtMs && (
                        <>
                          <span className="mvp-hdr-bar">|</span>
                          <span className="num">{formatRelativeAge(insights.createdAtMs)}</span>
                        </>
                      )}
                      <span className="mvp-hdr-bar">|</span>
                      <button
                        type="button"
                        className="mvp-hdr-copy num"
                        onClick={copyAddress}
                        title={`Copy ${token.address}`}
                      >
                        <span>{shortAddr(token.address)}</span>
                        {copiedAddr ? <Check size={11} /> : <Copy size={11} />}
                      </button>
                    </div>
                  </div>
                </div>

                <div className="mvp-hdr-metrics num">
                  <div className="mvp-hdr-metric">
                    <span className="mvp-hdr-mlbl">Market cap</span>
                    <span className="mvp-hdr-mval mvp-hdr-mval-lg">{formatCompactUsd(token.mcapUsd)}</span>
                  </div>
                  <div className="mvp-hdr-metric">
                    <span className="mvp-hdr-mlbl">Price</span>
                    <span className="mvp-hdr-mval">{formatTokenPrice(token.priceUsd)}</span>
                  </div>
                  <div className="mvp-hdr-metric">
                    <span className="mvp-hdr-mlbl">24h change</span>
                    <span className={`mvp-hdr-mval ${chg24.cls}`}>{chg24.text}</span>
                  </div>
                  <div className="mvp-hdr-metric">
                    <span className="mvp-hdr-mlbl">24h vol</span>
                    <span className="mvp-hdr-mval">{formatCompactUsd(token.vol24hUsd)}</span>
                  </div>
                  <div className="mvp-hdr-metric">
                    <span className="mvp-hdr-mlbl">Liquidity</span>
                    <span className="mvp-hdr-mval">{formatCompactUsd(token.liquidityUsd)}</span>
                  </div>
                  <div className="mvp-hdr-metric mvp-hdr-metric-holders">
                    <span className="mvp-hdr-mlbl">Holders</span>
                    <span className="mvp-hdr-mval">
                      {insights?.holders !== null && insights?.holders !== undefined
                        ? formatCompactInt(insights.holders)
                        : EMPTY_DASH}
                    </span>
                  </div>
                </div>
              </>
            ) : (
              <div className="mvp-hdr-loading">Loading market feed...</div>
            )}
          </div>

          {/* Real-Time Streaming KLineChart Panel with Entry Pill, Circular B/S Markers & Flagship Draw Tools */}
          <KlineChartPanel
            token={token}
            entryPriceUsd={selectedEntryPriceUsd}
            fills={activeTokenFills}
            height={chartHeight}
            onCandlesLoaded={setLoadedCandles}
            onStreamTrades={ingestTrades}
            onLivePrice={props.onLiveTokenPrice}
            onSettlementHealth={props.onSettlementHealth}
          />

          <div
            className="mvp-split-handle"
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize chart height"
            onPointerDown={startSplitDrag}
          >
            <span className="mvp-split-grip" aria-hidden="true" />
          </div>

          {/* Lower Panel: Desktop (Trades | My Position | Privacy Shield) / Mobile (Trades | Position | Privacy | Info) */}
          <div className="mvp-lower-panel" data-testid="mvp-lower-panel">
            <div className="mvp-lower-head">
              <div className="mvp-lower-tabs" role="tablist" aria-label="Token tape, position, privacy and info">
                <button
                  type="button"
                  role="tab"
                  aria-selected={lowerTab === "trades"}
                  data-testid="tab-trades"
                  className={`mvp-lower-tab ${lowerTab === "trades" ? "active" : ""}`}
                  onClick={() => setLowerTab("trades")}
                >
                  Trades
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={lowerTab === "positions"}
                  data-testid="tab-positions"
                  className={`mvp-lower-tab ${lowerTab === "positions" ? "active" : ""}`}
                  onClick={() => setLowerTab("positions")}
                >
                  <span className="mvp-tab-lbl-desk">My Position</span>
                  <span className="mvp-tab-lbl-mob">Position</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={lowerTab === "privacy"}
                  data-testid="tab-privacy-shield"
                  className={`mvp-lower-tab ${lowerTab === "privacy" ? "active" : ""}`}
                  onClick={() => setLowerTab("privacy")}
                >
                  <span className="mvp-tab-lbl-desk">Privacy Shield</span>
                  <span className="mvp-tab-lbl-mob">Privacy</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={lowerTab === "info"}
                  data-testid="tab-info"
                  className={`mvp-lower-tab mvp-tab-mob-only ${lowerTab === "info" ? "active" : ""}`}
                  onClick={() => setLowerTab("info")}
                >
                  Info
                </button>
              </div>

              {lowerTab === "trades" && (
                <div className="mvp-trades-controls">
                  <div className="mvp-seg-sm" role="tablist" aria-label="Filter trade side">
                    {(["all", "buy", "sell"] as const).map((side) => (
                      <button
                        key={side}
                        type="button"
                        role="tab"
                        aria-selected={tradeSideFilter === side}
                        className={tradeSideFilter === side ? "active" : ""}
                        onClick={() => setTradeSideFilter(side)}
                      >
                        {side === "all" ? "All" : side === "buy" ? "Buy" : "Sell"}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className={`mvp-pause-btn ${tradesPaused ? "paused" : ""}`}
                    onClick={() => {
                      if (!tradesPaused) {
                        setFrozenTrades(liveTrades);
                        setTradesPaused(true);
                      } else {
                        setTradesPaused(false);
                        setFrozenTrades(null);
                      }
                    }}
                  >
                    {tradesPaused ? "Paused" : "Pause"}
                  </button>
                </div>
              )}
            </div>

            <div className="mvp-lower-scroll">
              {lowerTab === "trades" &&
                (displayedTrades.length === 0 ? (
                  <div className="mvp-table-empty">
                    {insights === null
                      ? `Loading ${token?.symbol ?? ""} swap tape...`
                      : `No recent ${tradeSideFilter === "all" ? "" : `${tradeSideFilter} `}swaps for ${token?.symbol ?? "this token"}.`}
                  </div>
                ) : (
                  <table className="mvp-table mvp-trades-table">
                    <thead>
                      <tr>
                        <th>Age</th>
                        <th>Side</th>
                        <th className="align-r">Size</th>
                        <th className="align-r">Price</th>
                        <th className="align-r mvp-col-desktop">Amount</th>
                        <th className="align-r mvp-col-desktop">Maker</th>
                        <th className="align-r mvp-col-desktop">Tx</th>
                      </tr>
                    </thead>
                    <tbody>
                      {displayedTrades.slice(0, 60).map((tr) => {
                        const isBuy = tr.side === "buy";
                        const barW = Math.min(100, Math.max(4, (tr.amountUsd / maxTradeUsd) * 100));
                        const fresh = freshTradeIds.has(tr.id);
                        return (
                          <tr key={tradeKey(tr)} className={fresh ? "mvp-row-arrive" : undefined}>
                            <td className="num td-muted">{formatRelativeAge(tr.timeMs)}</td>
                            <td>
                              <span className={`mvp-side-pill ${isBuy ? "buy" : "sell"}`}>
                                {isBuy ? "Buy" : "Sell"}
                              </span>
                            </td>
                            <td className="align-r num mvp-size-cell">
                              <span
                                className={`mvp-size-bar ${isBuy ? "buy" : "sell"}`}
                                style={{ width: `${barW}%` }}
                                aria-hidden="true"
                              />
                              <span className={isBuy ? "pos" : "neg"}>
                                $
                                {tr.amountUsd >= 1000
                                  ? formatCompactUsd(tr.amountUsd).slice(1)
                                  : tr.amountUsd.toFixed(2)}
                              </span>
                            </td>
                            <td className="align-r num">{formatTokenPrice(tr.priceUsd)}</td>
                            <td className="align-r num td-muted mvp-col-desktop">
                              {formatTokenQty(tr.tokenAmount)}
                            </td>
                            <td className="align-r num td-muted mvp-col-desktop">
                              {shortAddr(tr.maker, 5, 4)}
                            </td>
                            <td className="align-r num mvp-col-desktop">
                              {tr.txUrl ? (
                                <a href={tr.txUrl} target="_blank" rel="noopener noreferrer" className="table-link">
                                  <ExternalLink size={12} />
                                </a>
                              ) : (
                                <span className="td-muted">{EMPTY_DASH}</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                ))}

              {lowerTab === "positions" && (
                <>
                  {/* Mobile-first Active Token Position Summary Card + All Aggregated Positions Cards */}
                  <div className="mvp-mob-pos-wrap">
                    <PositionSummarySection
                      token={token}
                      catalog={props.catalog}
                      extraPrices={props.extraPrices}
                      positions={props.positions}
                      busy={busy}
                      onSellGroup={props.onSellGroup}
                      onOpenShareGroup={openShareForGroup}
                    />
                    {totalGroupCount > 0 && (
                      <div className="mvp-mob-pos-all">
                        <div className="mvp-mob-pos-all-head">All positions ({totalGroupCount})</div>
                        {openGroups.map((group) => {
                          const ch = CHAIN_META[group.chain];
                          const up = group.pnlUsd >= 0;
                          const rowKey = `mob-open:${group.key}`;
                          const multi = group.wallets.length > 1;
                          const expanded = multi && expandedGroupKeys.has(rowKey);
                          return (
                            <div key={rowKey} className="mvp-mob-pos-card" data-testid={`mvp-mob-pos-${group.key}`}>
                              <div className="mvp-mob-pos-top">
                                <span className="mvp-pos-tokcell">
                                  <img src={ch.icon} alt={ch.short} width={15} height={15} />
                                  <span className="td-sym">{group.tokenSymbol}</span>
                                  <span className="mvp-status-pill open">Open</span>
                                </span>
                                {group.hasLivePrice ? (
                                  <span className={`num mvp-mob-pos-pnl ${up ? "pos" : "neg"}`}>
                                    {formatSignedUsd(group.pnlUsd)} ({formatSignedPct(group.pnlPct)})
                                  </span>
                                ) : (
                                  <span className="num mvp-mob-pos-pnl td-muted" title="No live quote">
                                    {EMPTY_DASH}
                                  </span>
                                )}
                              </div>
                              <div className="mvp-mob-pos-mid num">
                                <span>
                                  {formatTokenQty(group.totalTokenQty)} {group.tokenSymbol}
                                  {group.avgEntryUsd > 0 ? ` · Avg ${formatTokenPrice(group.avgEntryUsd)}` : ""}
                                </span>
                                <span>
                                  {group.hasLivePrice
                                    ? `$${group.totalSpentUsd.toFixed(2)} -> $${group.totalValueUsd.toFixed(2)}`
                                    : `Cost $${group.totalSpentUsd.toFixed(2)}`}
                                </span>
                              </div>
                              <div className="mvp-mob-pos-wallets-bar">
                                {multi ? (
                                  <button
                                    type="button"
                                    className="mvp-wallet-toggle num"
                                    aria-expanded={expanded}
                                    onClick={() => toggleGroupExpanded(rowKey)}
                                  >
                                    <span>{group.wallets.length} fresh wallets</span>
                                    <ChevronDown size={11} className={expanded ? "is-open" : undefined} />
                                  </button>
                                ) : (
                                  <span className="td-muted num">
                                    W#{group.wallets[0]!.walletIndex + 1} · {shortAddr(group.wallets[0]!.walletAddressW, 5, 4)}
                                  </span>
                                )}
                              </div>
                              {expanded && (
                                <div className="mvp-wallet-list">
                                  {group.wallets.map((w) => {
                                    const qty = Number(parseRawBigInt(w.amountRaw)) / 10 ** w.decimals;
                                    return (
                                      <div key={w.id} className="mvp-wallet-row num">
                                        <span className="mvp-wallet-row-l">
                                          <span className="mvp-wallet-badge">W#{w.walletIndex + 1}</span>
                                          <span className="td-muted">{shortAddr(w.walletAddressW, 5, 4)}</span>
                                        </span>
                                        <span className="mvp-wallet-row-r">
                                          <span>
                                            $
                                            {(
                                              group.hasLivePrice && group.markPriceUsd !== null
                                                ? qty * group.markPriceUsd
                                                : w.usdSpent
                                            ).toFixed(2)}{" "}
                                            · {formatTokenQty(qty)}
                                          </span>
                                          <a
                                            href={w.buyExplorerUrl}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="mvp-wallet-tx"
                                            title="Buy tx proof"
                                          >
                                            <ExternalLink size={11} />
                                          </a>
                                        </span>
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                              <div className="mvp-mob-pos-actions">
                                <div className="mvp-mob-pos-sells">
                                  {SELL_PCT_PRESETS.map((pct) => {
                                    const est = (group.totalValueUsd * pct) / 100;
                                    const disabled = busy || (pct < 100 && est < 0.05);
                                    return (
                                      <button
                                        key={pct}
                                        type="button"
                                        className="mvp-qsell-btn num"
                                        disabled={disabled}
                                        onClick={() => props.onSellGroup(group.wallets, pct)}
                                      >
                                        {pct}%
                                      </button>
                                    );
                                  })}
                                </div>
                                <button
                                  type="button"
                                  className="mvp-pos-share-btn"
                                  onClick={() => openShareForGroup(group)}
                                >
                                  <Share2 size={12} />
                                  <span>Share</span>
                                </button>
                              </div>
                            </div>
                          );
                        })}

                        {closedGroups.map((group) => {
                          const ch = CHAIN_META[group.chain];
                          const up = group.pnlUsd >= 0;
                          const rowKey = `mob-closed:${group.key}`;
                          const multi = group.wallets.length > 1;
                          const expanded = multi && expandedGroupKeys.has(rowKey);
                          return (
                            <div key={rowKey} className="mvp-mob-pos-card">
                              <div className="mvp-mob-pos-top">
                                <span className="mvp-pos-tokcell">
                                  <img src={ch.icon} alt={ch.short} width={15} height={15} />
                                  <span className="td-sym">{group.tokenSymbol}</span>
                                  <span className="mvp-status-pill closed">Closed</span>
                                </span>
                                <span className={`num mvp-mob-pos-pnl ${up ? "pos" : "neg"}`}>
                                  {formatSignedUsd(group.pnlUsd)} ({formatSignedPct(group.pnlPct)})
                                </span>
                              </div>
                              <div className="mvp-mob-pos-mid num">
                                <span>
                                  Avg {group.avgEntryUsd > 0 ? formatTokenPrice(group.avgEntryUsd) : EMPTY_DASH}
                                </span>
                                <span>
                                  ${group.totalCostUsd.toFixed(2)} -&gt; ${group.totalCreditedUsd.toFixed(2)}
                                </span>
                              </div>
                              <div className="mvp-mob-pos-actions">
                                {multi ? (
                                  <button
                                    type="button"
                                    className="mvp-wallet-toggle num"
                                    aria-expanded={expanded}
                                    onClick={() => toggleGroupExpanded(rowKey)}
                                  >
                                    <span>{group.wallets.length} fresh wallets</span>
                                    <ChevronDown size={11} className={expanded ? "is-open" : undefined} />
                                  </button>
                                ) : (
                                  <span className="td-muted num">W#{group.wallets[0]!.walletIndex + 1}</span>
                                )}
                                <button
                                  type="button"
                                  className="mvp-pos-share-btn"
                                  onClick={() => openShareForGroup(group)}
                                >
                                  <Share2 size={12} />
                                  <span>Share</span>
                                </button>
                              </div>
                              {expanded && (
                                <div className="mvp-wallet-list">
                                  {group.wallets.map((w) => (
                                    <div key={w.id} className="mvp-wallet-row num">
                                      <span className="mvp-wallet-row-l">
                                        <span className="mvp-wallet-badge">W#{w.walletIndex + 1}</span>
                                        <span className="td-muted">{shortAddr(w.walletAddressW, 5, 4)}</span>
                                      </span>
                                      <span className="mvp-wallet-row-r">
                                        <span className="pos">+${(w.creditedUsd ?? 0).toFixed(2)}</span>
                                        <a
                                          href={w.sellExplorerUrl ?? w.buyExplorerUrl}
                                          target="_blank"
                                          rel="noopener noreferrer"
                                          className="mvp-wallet-tx"
                                          title="Tx proof"
                                        >
                                          <ExternalLink size={11} />
                                        </a>
                                      </span>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Desktop Positions Table (Unified per Token) */}
                  <div className="mvp-pos-table-desktop">
                    {totalGroupCount === 0 ? (
                      <div className="mvp-table-empty mvp-table-empty-shield">
                        <DotPrivacyShield size={44} dim={0.9} testId="positions-empty-shield" />
                        <span>
                          No positions yet. Buy any token to track live PnL across Solana, Base, Robinhood, BNB, and NEAR.
                        </span>
                      </div>
                    ) : (
                      <table className="mvp-table mvp-pos-table">
                        <thead>
                          <tr>
                            <th>Token</th>
                            <th>Status</th>
                            <th className="align-r">Cost</th>
                            <th className="align-r">Value</th>
                            <th className="align-r">Live PnL</th>
                            <th>Wallets</th>
                            <th className="align-r">Sell / Share</th>
                          </tr>
                        </thead>
                        <tbody>
                          {openGroups.map((group) => {
                            const ch = CHAIN_META[group.chain];
                            const up = group.pnlUsd >= 0;
                            const rowKey = `desk-open:${group.key}`;
                            const multi = group.wallets.length > 1;
                            const expanded = multi && expandedGroupKeys.has(rowKey);
                            const isGroupBusy =
                              props.busySellId === group.key ||
                              group.wallets.some((w) => w.id === props.busySellId);
                            const solo = group.wallets[0]!;
                            return (
                              <Fragment key={rowKey}>
                                <tr data-testid={`mvp-pos-row-${group.key}`}>
                                  <td>
                                    <span className="mvp-pos-tokcell">
                                      <img src={ch.icon} alt={ch.short} width={14} height={14} />
                                      <span className="td-sym">{group.tokenSymbol}</span>
                                    </span>
                                  </td>
                                  <td>
                                    <span className="mvp-status-pill open">Open</span>
                                  </td>
                                  <td className="align-r num">
                                    <div>${group.totalSpentUsd.toFixed(2)}</div>
                                    <div className="mvp-cell-sub td-muted">
                                      {formatTokenQty(group.totalTokenQty)} · Avg{" "}
                                      {group.avgEntryUsd > 0 ? formatTokenPrice(group.avgEntryUsd) : EMPTY_DASH}
                                    </div>
                                  </td>
                                  <td className="align-r num">
                                    {group.hasLivePrice ? (
                                      `$${group.totalValueUsd.toFixed(2)}`
                                    ) : (
                                      <span className="td-muted" title="No live quote">
                                        {EMPTY_DASH}
                                      </span>
                                    )}
                                  </td>
                                  <td className="align-r">
                                    {group.hasLivePrice ? (
                                      <div className="mvp-pnl-cell">
                                        <InlineDivergingBar pct={group.pnlPct} maxAbs={maxPosAbsPct} />
                                        <div className={`num ${up ? "pos" : "neg"}`}>
                                          <span>{formatSignedUsd(group.pnlUsd)}</span>
                                          <span className="mvp-pnl-pct-sub">{formatSignedPct(group.pnlPct)}</span>
                                        </div>
                                      </div>
                                    ) : (
                                      <div className="mvp-pnl-cell">
                                        <span className="num td-muted" title="No live quote">
                                          {EMPTY_DASH}
                                        </span>
                                      </div>
                                    )}
                                  </td>
                                  <td className="num">
                                    {multi ? (
                                      <button
                                        type="button"
                                        className="mvp-wallet-toggle num"
                                        aria-expanded={expanded}
                                        title={`${group.wallets.length} fresh wallets`}
                                        data-testid={`mvp-pos-wallets-toggle-${group.key}`}
                                        onClick={() => toggleGroupExpanded(rowKey)}
                                      >
                                        <span>{group.wallets.length} wallets</span>
                                        <ChevronDown size={11} className={expanded ? "is-open" : undefined} />
                                      </button>
                                    ) : (
                                      <span className="td-muted" title={solo.walletAddressW}>
                                        W#{solo.walletIndex + 1}
                                      </span>
                                    )}
                                  </td>
                                  <td className="align-r">
                                    <div className="mvp-row-actions">
                                      <div className="mvp-row-psell">
                                        {SELL_PCT_PRESETS.map((pct) => {
                                          const est = (group.totalValueUsd * pct) / 100;
                                          const disabled = busy || (pct < 100 && est < 0.05);
                                          return (
                                            <button
                                              key={pct}
                                              type="button"
                                              className="mvp-psell-xs num"
                                              disabled={disabled}
                                              onClick={() => props.onSellGroup(group.wallets, pct)}
                                            >
                                              {isGroupBusy && pct === 100 ? "..." : `${pct}%`}
                                            </button>
                                          );
                                        })}
                                      </div>
                                      <button
                                        type="button"
                                        className="mvp-share-xs"
                                        title="Share PnL card"
                                        aria-label={`Share ${group.tokenSymbol} PnL`}
                                        onClick={() => openShareForGroup(group)}
                                      >
                                        <Share2 size={12} />
                                      </button>
                                    </div>
                                  </td>
                                </tr>
                                {expanded && (
                                  <tr className="mvp-wallet-subrow">
                                    <td colSpan={7}>
                                      <div className="mvp-wallet-list mvp-wallet-list-inline">
                                        {group.wallets.map((w) => {
                                          const qty = Number(parseRawBigInt(w.amountRaw)) / 10 ** w.decimals;
                                          return (
                                            <div key={w.id} className="mvp-wallet-row num">
                                              <span className="mvp-wallet-row-l">
                                                <span className="mvp-wallet-badge">W#{w.walletIndex + 1}</span>
                                                <span className="td-muted">{shortAddr(w.walletAddressW, 6, 4)}</span>
                                              </span>
                                              <span className="mvp-wallet-row-r">
                                                <span>
                                                  $
                                                  {(
                                                    group.hasLivePrice && group.markPriceUsd !== null
                                                      ? qty * group.markPriceUsd
                                                      : w.usdSpent
                                                  ).toFixed(2)}{" "}
                                                  · {formatTokenQty(qty)} {w.tokenSymbol}
                                                </span>
                                                <a
                                                  href={w.buyExplorerUrl}
                                                  target="_blank"
                                                  rel="noopener noreferrer"
                                                  className="mvp-wallet-tx"
                                                >
                                                  <span>Buy proof</span>
                                                  <ExternalLink size={11} />
                                                </a>
                                              </span>
                                            </div>
                                          );
                                        })}
                                      </div>
                                    </td>
                                  </tr>
                                )}
                              </Fragment>
                            );
                          })}

                          {closedGroups.map((group) => {
                            const ch = CHAIN_META[group.chain];
                            const up = group.pnlUsd >= 0;
                            const rowKey = `desk-closed:${group.key}`;
                            const multi = group.wallets.length > 1;
                            const expanded = multi && expandedGroupKeys.has(rowKey);
                            const solo = group.wallets[0]!;
                            return (
                              <Fragment key={rowKey}>
                                <tr>
                                  <td>
                                    <span className="mvp-pos-tokcell">
                                      <img src={ch.icon} alt={ch.short} width={14} height={14} />
                                      <span className="td-sym">{group.tokenSymbol}</span>
                                    </span>
                                  </td>
                                  <td>
                                    <span className="mvp-status-pill closed">Closed</span>
                                  </td>
                                  <td className="align-r num">${group.totalCostUsd.toFixed(2)}</td>
                                  <td className="align-r num">${group.totalCreditedUsd.toFixed(2)}</td>
                                  <td className="align-r">
                                    <div className="mvp-pnl-cell">
                                      <InlineDivergingBar pct={group.pnlPct} maxAbs={maxPosAbsPct} />
                                      <div className={`num ${up ? "pos" : "neg"}`}>
                                        <span>{formatSignedUsd(group.pnlUsd)}</span>
                                        <span className="mvp-pnl-pct-sub">{formatSignedPct(group.pnlPct)}</span>
                                      </div>
                                    </div>
                                  </td>
                                  <td className="num">
                                    {multi ? (
                                      <button
                                        type="button"
                                        className="mvp-wallet-toggle num"
                                        aria-expanded={expanded}
                                        title={`${group.wallets.length} fresh wallets`}
                                        onClick={() => toggleGroupExpanded(rowKey)}
                                      >
                                        <span>{group.wallets.length} wallets</span>
                                        <ChevronDown size={11} className={expanded ? "is-open" : undefined} />
                                      </button>
                                    ) : (
                                      <span className="td-muted" title={solo.walletAddressW}>
                                        W#{solo.walletIndex + 1}
                                      </span>
                                    )}
                                  </td>
                                  <td className="align-r">
                                    <div className="mvp-row-actions">
                                      <button
                                        type="button"
                                        className="mvp-share-xs"
                                        title="Share PnL card"
                                        aria-label={`Share ${group.tokenSymbol} PnL`}
                                        onClick={() => openShareForGroup(group)}
                                      >
                                        <Share2 size={12} />
                                      </button>
                                    </div>
                                  </td>
                                </tr>
                                {expanded && (
                                  <tr className="mvp-wallet-subrow">
                                    <td colSpan={7}>
                                      <div className="mvp-wallet-list mvp-wallet-list-inline">
                                        {group.wallets.map((w) => (
                                          <div key={w.id} className="mvp-wallet-row num">
                                            <span className="mvp-wallet-row-l">
                                              <span className="mvp-wallet-badge">W#{w.walletIndex + 1}</span>
                                              <span className="td-muted">{shortAddr(w.walletAddressW, 6, 4)}</span>
                                            </span>
                                            <span className="mvp-wallet-row-r">
                                              <span className="pos">+${(w.creditedUsd ?? 0).toFixed(2)}</span>
                                              <a
                                                href={w.sellExplorerUrl ?? w.buyExplorerUrl}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                className="mvp-wallet-tx"
                                              >
                                                <span>Exit proof</span>
                                                <ExternalLink size={11} />
                                              </a>
                                            </span>
                                          </div>
                                        ))}
                                      </div>
                                    </td>
                                  </tr>
                                )}
                              </Fragment>
                            );
                          })}
                        </tbody>
                      </table>
                    )}
                  </div>
                </>
              )}

              {/* Privacy Shield Tab */}
              {lowerTab === "privacy" && (
                <div className="mvp-shield-wrap" data-testid="privacy-shield-panel">
                  <div className="mvp-shield-grid">
                    <div className="mvp-shield-col mvp-shield-tracker">
                      <HalftoneCorner className="mvp-shield-halftone" />
                      <div className="mvp-shield-head">
                        <span className="mvp-shield-title">Tracker view (Bubblemaps · Arkham · GMGN)</span>
                        <span className="mvp-shield-verdict num">0 links exposed</span>
                      </div>

                      <div className="mvp-broken-chain" aria-label="Broken funding link diagram">
                        <div className="mvp-bc-node mvp-bc-shield">
                          <span className="mvp-bc-shield-art">
                            <DotPrivacyShield size={48} testId="shield-vault-art" />
                          </span>
                          <div className="mvp-bc-copy">
                            <div className="mvp-bc-lbl">Funding vault</div>
                            <div className="mvp-bc-sub num">Shielded</div>
                          </div>
                        </div>

                        <div className="mvp-bc-break" title="No on-chain funding path">
                          <DotVeilBridge width={60} height={44} testId="shield-veil-bridge" />
                          <span className="num mvp-bc-break-lbl">No link</span>
                        </div>

                        <div className="mvp-bc-node">
                          <span className="mvp-bc-ico-badge">
                            <Cpu size={15} />
                          </span>
                          <div className="mvp-bc-copy">
                            <div className="mvp-bc-lbl">Shared Solver</div>
                            <div className="mvp-bc-sub num">{tdxStatus.solverLabel}</div>
                          </div>
                        </div>

                        <ArrowRight size={13} className="td-muted mvp-bc-arrow" />

                        <div className="mvp-bc-node active">
                          <span className="mvp-bc-ico-badge">
                            <Wallet size={15} />
                          </span>
                          <div className="mvp-bc-copy">
                            <div className="mvp-bc-lbl">
                              {primaryShieldPos ? `Fresh W_${primaryShieldPos.walletIndex}` : "Fresh Wallet W"}
                            </div>
                            <div className="mvp-bc-sub num">
                              {primaryShieldPos ? shortAddr(primaryShieldPos.walletAddressW, 4, 4) : "0 prior txs"}
                            </div>
                          </div>
                        </div>
                      </div>

                      <div className="mvp-shield-metrics num">
                        <div>
                          <span className="mvp-sm-k">Prior history</span>
                          <span className="mvp-sm-v">0 prior txs</span>
                        </div>
                        <div>
                          <span className="mvp-sm-k">Funding trace</span>
                          <span className="mvp-sm-v">0 funding link</span>
                        </div>
                        <div>
                          <span className="mvp-sm-k">Cluster overlap</span>
                          <span className="mvp-sm-v">0 wallet cluster</span>
                        </div>
                      </div>

                      {shieldPositions.length > 0 ? (
                        <div className="mvp-shield-proofs">
                          {shieldPositions.slice(0, 4).map((p) => {
                            const ch = CHAIN_META[p.chain];
                            return (
                              <div key={`sp-${p.id}`} className="mvp-shield-proof-row num">
                                <span className="mvp-pos-tokcell">
                                  <img src={ch.icon} alt={ch.short} width={13} height={13} />
                                  <span className="td-sym">{p.tokenSymbol}</span>
                                  <span className="td-muted">
                                    W_{p.walletIndex} · {shortAddr(p.walletAddressW, 5, 4)}
                                  </span>
                                </span>
                                <span className="mvp-shield-links">
                                  <a
                                    href={p.buyExplorerUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="mvp-shield-txbtn"
                                  >
                                    <span>Buy proof</span>
                                    <ExternalLink size={11} />
                                  </a>
                                  {p.sellExplorerUrl && (
                                    <a
                                      href={p.sellExplorerUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="mvp-shield-txbtn"
                                    >
                                      <span>Exit proof</span>
                                      <ExternalLink size={11} />
                                    </a>
                                  )}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="mvp-shield-empty" data-testid="privacy-shield-empty">
                          No fills on {token?.symbol ?? "this token"} yet. Each buy delivers to a fresh wallet with zero funding link back to your shielded vault.
                        </div>
                      )}
                    </div>

                    <div className="mvp-shield-col">
                      <div className="mvp-shield-head">
                        <span className="mvp-shield-title">Stealth &amp; settlement breakdown</span>
                        <span className="num td-muted">
                          {props.execMode === "split" ? "Stealth Split active" : "Direct mode active"}
                        </span>
                      </div>

                      <div className="mvp-shield-facts">
                        <div className="mvp-sf-row">
                          <Split size={14} className="mvp-sf-ico" />
                          <div className="mvp-sf-body">
                            <div className="mvp-sf-head">
                              <span>Wallet dispersion</span>
                              <span className="mvp-sf-val num">
                                {props.execMode === "split" ? "2-3 fresh wallets" : "1 fresh wallet"}
                              </span>
                            </div>
                            <div className="mvp-sf-desc">
                              Direct fills into 1 fresh wallet. Stealth Split breaks orders into 2-3 odd sizes with staggered timing.
                            </div>
                          </div>
                        </div>

                        <div className="mvp-sf-row">
                          <img
                            src="/logos/near-intents.jpg"
                            alt=""
                            width={14}
                            height={14}
                            className="mvp-sf-logo"
                          />
                          <div className="mvp-sf-body">
                            <div className="mvp-sf-head">
                              <span>Private intents.far settlement</span>
                              <span className="mvp-sf-val num">$0.000 public link</span>
                            </div>
                            <div className="mvp-sf-desc">
                              Payment settles inside shielded NEAR Intents balance while solver fills from shared float.
                            </div>
                          </div>
                        </div>

                        <div className="mvp-sf-row">
                          <KeyRound size={14} className="mvp-sf-ico" />
                          <div className="mvp-sf-body">
                            <div className="mvp-sf-head">
                              <span>Zero custody</span>
                              <span className="mvp-sf-val num">Browser-only key</span>
                            </div>
                            <div className="mvp-sf-desc">
                              Fresh wallet W keys derive in browser memory and never leave your device.
                            </div>
                          </div>
                        </div>

                        <div className="mvp-sf-row" data-testid="mvp-shield-enclave-row">
                          <Cpu size={14} className="mvp-sf-ico" />
                          <div className="mvp-sf-body">
                            <div className="mvp-sf-head">
                              <span>Hardware enclave</span>
                              <span className="mvp-sf-val num">{tdxStatus.valueText}</span>
                            </div>
                            <div className="mvp-sf-desc">
                              <span>{tdxStatus.detailText}</span>
                              {tdxStatus.verified && tdxStatus.verificationUrl && (
                                <>
                                  {" "}
                                  <a
                                    href={tdxStatus.verificationUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="mvp-sf-link"
                                  >
                                    Verify full DCAP quote on Phala Trust Center ↗
                                  </a>
                                </>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Mobile Info Tab: About <TOKEN> + Flat Monochrome Token Safety Grid */}
              {lowerTab === "info" && (
                <div className="mvp-mob-info-wrap" data-testid="mobile-info-panel">
                  <TokenInfoSections token={token} insights={insights} />
                </div>
              )}
            </div>
          </div>
        </section>

        {/* Zone 3: Desktop / Tablet-Landscape Right Sidebar (hidden on <= 959px in favor of Sticky Bottom Bar + Trade Sheet + Info Tab) */}
        <TradeTicketPanel
          token={token}
          catalog={props.catalog}
          extraPrices={props.extraPrices}
          insights={insights}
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
          onOpenShareGroup={openShareForGroup}
          onInspectInPoc={props.onInspectInPoc}
        />
      </div>

      <footer className="mvp-ticker-bar">
        <div className="mvp-ticker-left num">
          {tickerDisplay.map((t) => {
            const tri = formatTriPct(t.change24hPct);
            return (
              <span key={t.symbol} className="mvp-ticker-item">
                <span className="mvp-ticker-sym">{t.symbol}</span>
                <span className="mvp-ticker-price">{t.priceUsd > 0 ? formatTokenPrice(t.priceUsd) : EMPTY_DASH}</span>
                {t.priceUsd > 0 && <span className={tri.cls}>{tri.text}</span>}
              </span>
            );
          })}
        </div>
        <FooterLinks className="mvp-footer-links" testId="mvp-footer-links" />
        <div className="mvp-mob-actionbar" data-testid="mobile-action-bar">
          <button
            type="button"
            className={`mvp-mob-act-sell ${hasSelectedOpenPosition ? "is-held" : ""}`}
            data-testid="mobile-bar-sell-btn"
            disabled={!token}
            onClick={() => setMobileTradeSheet("sell")}
          >
            Sell
          </button>
          <button
            type="button"
            className="mvp-mob-act-buy"
            data-testid="mobile-bar-buy-btn"
            disabled={!token}
            onClick={() => setMobileTradeSheet("buy")}
          >
            Buy {token?.symbol ?? "Token"}
          </button>
        </div>
        {props.agentDock}
      </footer>

      {/* Slide-Up Mobile Trade Sheet */}
      <AnimatePresence>
        {mobileTradeSheet && (
          <motion.div
            className="mvp-sheet-backdrop"
            data-testid="mobile-trade-sheet-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            onClick={() => setMobileTradeSheet(null)}
          >
            <motion.div
              className="mvp-sheet"
              role="dialog"
              aria-modal="true"
              aria-label={`${mobileTradeSheet === "buy" ? "Buy" : "Sell"} ${token?.symbol ?? "Token"}`}
              data-testid="mobile-trade-sheet"
              initial={{ y: "100%" }}
              animate={{ y: 0 }}
              exit={{ y: "100%" }}
              transition={{ duration: 0.24, ease: [0.23, 1, 0.32, 1] }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="mvp-sheet-handle" aria-hidden="true" />
              <div className="mvp-sheet-head">
                <div className="mvp-sheet-head-l">
                  {token && <MvpTokenAvatar token={token} size={26} />}
                  <div className="mvp-sheet-titles">
                    <span className="mvp-sheet-title">
                      {mobileTradeSheet === "buy" ? "Buy" : "Sell"} {token?.symbol ?? ""}
                    </span>
                    <span className="mvp-sheet-sub num">
                      {props.farUsdc !== null ? `$${props.farUsdc.toFixed(2)} available` : "Shielded USDC"}
                    </span>
                  </div>
                </div>
                <button
                  ref={tradeSheetCloseRef}
                  type="button"
                  className="mvp-sheet-close"
                  aria-label="Close trade sheet"
                  data-testid="mobile-trade-sheet-close"
                  onClick={() => setMobileTradeSheet(null)}
                >
                  <X size={16} />
                </button>
              </div>

              <div className="mvp-sheet-body">
                <TradeOrderForm
                  token={token}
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
                  side={mobileTradeSheet}
                  onSideChange={setMobileTradeSheet}
                />
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {shareModalData && (
          <SharePnlModal data={shareModalData} onClose={() => setShareModalData(null)} />
        )}
      </AnimatePresence>
    </div>
  );
}
