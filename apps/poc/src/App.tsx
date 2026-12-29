import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AttestationReport, ChainId, SolverFillResponse, TraceStep } from "@unrlzd/blindfill";
import { ChevronDown, Search, X } from "lucide-react";
import { Toaster, toast } from "sonner";
import {
  executePrivateBuy,
  executePrivateSell,
  executeStealthSplitBuy,
  fetchAttestation,
  fetchCatalog,
  fetchOffCatalogSpotPrices,
  fetchRebalanceQuotes,
  fetchSettlementHealth,
  fetchTickers,
  prewarmSolverConnection,
  readFarUsdcBalance,
  waitForSellCreditSettled,
  type CatalogToken,
  type DemoAuthSession,
  type PositionRecord,
  type RebalanceRoute,
  type SettlementHealth,
  type TickerQuote,
} from "./api.js";
import {
  DEFAULT_BUY_SLIPPAGE_BPS,
  DEFAULT_SELL_SLIPPAGE_BPS,
  MIN_STEALTH_SPLIT_USD,
  clampSlippageBps,
  computeEffectiveMaxBuyUsd,
  formatMaxUsd,
  validateBuyRequest,
} from "./lib/buyLimits.js";
import { formatUserError, type ErrorStage } from "./lib/formatError.js";
import {
  applyExactSellFillToPosition,
  groupOpenPositionsByToken,
  planMultiWalletSell,
  tokenGroupKey,
} from "./lib/positionGroups.js";
import { contractSuffixes } from "./lib/launchpad.js";
import { AgentCliDock } from "./components/AgentCliDock.js";
import { DemoGate } from "./components/DemoGate.js";
import { FlowVisualizer } from "./components/FlowVisualizer.js";
import { FooterLinks } from "./components/FooterLinks.js";
import { ModeSwitcher, type AppMode } from "./components/ModeSwitcher.js";
import { Logo } from "./look/Logo.js";
import { GlassHost, Pane } from "./look/Glass.js";
import { closeTrade, showTrade, type TradeNotice } from "./look/TradeToast.js";
import { ProofWindow, type ProofView } from "./proof/ProofWindow.js";
import { resolveLaunchpad } from "./lib/launchpad.js";
import { MvpTrenches, type ExecMode, type LastExecutionBanner } from "./components/MvpTrenches.js";
import { SdkPreviewTab } from "./components/SdkPreviewTab.js";
import { SettlementNotice } from "./components/SettlementNotice.js";
import { SlippageControl } from "./components/SlippageControl.js";
import {
  CHAIN_META,
  TokenAvatar,
  resolveStepperDexLabel,
  TokenFeedRail,
  formatCompactUsd,
  formatTokenPrice,
  formatTriPct,
  TokenSymbol,
  TokenVenue,
} from "./components/TokenFeedRail.js";
import { TrackerComparison } from "./components/TrackerComparison.js";
import { ZeroCustodyInspector } from "./components/ZeroCustodyInspector.js";
import { TokenPickerSheet } from "./mvp/TokenPickerSheet.js";
import { formatTokenQty, getBuyPresets } from "./mvp/format.js";
import "./styles/tokens.css";

type PocTabId = "trade" | "inspector" | "sdk";
type PocMobileView = "swap" | "portfolio";

const WATCHLIST_KEY = "unrlzd_mvp_watchlist_v1";
const SLIPPAGE_KEY = "blindfill_slippage_bps";

function loadSlippageBps(): number {
  try {
    const raw = localStorage.getItem(SLIPPAGE_KEY);
    if (!raw) return DEFAULT_BUY_SLIPPAGE_BPS;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampSlippageBps(parsed, DEFAULT_BUY_SLIPPAGE_BPS) : DEFAULT_BUY_SLIPPAGE_BPS;
  } catch {
    return DEFAULT_BUY_SLIPPAGE_BPS;
  }
}

function loadWatchlist(): Set<string> {
  try {
    const raw = localStorage.getItem(WATCHLIST_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw) as unknown;
    return Array.isArray(arr) ? new Set(arr.filter((x): x is string => typeof x === "string")) : new Set();
  } catch {
    return new Set();
  }
}

const FEED_ERROR = "The token list did not load. Trying again in a few seconds.";

export function App() {
  const [session, setSession] = useState<DemoAuthSession | null>(null);
  const [appMode, setAppMode] = useState<AppMode>("mvp");
  const [pocTab, setPocTab] = useState<PocTabId>("trade");
  const [pocMobileView, setPocMobileView] = useState<PocMobileView>("swap");
  const [mobileSearchOpen, setMobileSearchOpen] = useState<boolean>(false);
  const [tokenPickerOpen, setTokenPickerOpen] = useState<boolean>(false);
  const [watchlist, setWatchlist] = useState<Set<string>>(() => loadWatchlist());

  const [catalog, setCatalog] = useState<CatalogToken[]>([]);
  const [catalogLoaded, setCatalogLoaded] = useState<boolean>(false);
  const [feedPollSeq, setFeedPollSeq] = useState<number>(0);
  const [extraPrices, setExtraPrices] = useState<Record<string, number>>({});
  const [tickers, setTickers] = useState<TickerQuote[]>([]);
  const [selectedToken, setSelectedToken] = useState<CatalogToken | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [searchFocused, setSearchFocused] = useState<boolean>(false);

  const [execMode, setExecMode] = useState<ExecMode>("direct");
  const [slippageBps, setSlippageBpsState] = useState<number>(() => loadSlippageBps());
  const [usdInput, setUsdInput] = useState<string>("1.00");
  const [farUsdc, setFarUsdc] = useState<number | null>(null);
  const balanceEpochRef = useRef(0);
  const settlingWatchAbortRef = useRef<AbortController | null>(null);
  const settlingActiveRef = useRef(false);
  const [positions, setPositions] = useState<PositionRecord[]>([]);
  const [walletIndex, setWalletIndex] = useState<number>(0);

  const [traceSteps, setTraceSteps] = useState<TraceStep[]>([]);
  const [totalMs, setTotalMs] = useState<number | null>(null);
  const [lastExec, setLastExec] = useState<LastExecutionBanner | null>(null);
  const [execution, setExecution] = useState<{ chain: ChainId; token?: CatalogToken } | null>(null);
  const execChain = execution?.chain ?? null;
  const [running, setRunning] = useState<boolean>(false);
  const [busySellId, setBusySellId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorStage, setErrorStage] = useState<ErrorStage | null>(null);
  const [settlementHealth, setSettlementHealth] = useState<SettlementHealth | null>(null);
  const [lastPayload, setLastPayload] = useState<string | null>(null);

  const [attestation, setAttestation] = useState<AttestationReport | null>(null);
  const [attestationDown, setAttestationDown] = useState(false);
  const [proofView, setProofView] = useState<ProofView | null>(null);
  const [rebalRoutes, setRebalRoutes] = useState<RebalanceRoute[]>([]);
  const [tickFlash, setTickFlash] = useState<Record<string, "up" | "down">>({});
  const [lastPollAt, setLastPollAt] = useState<number>(Date.now());
  const [nowSec, setNowSec] = useState<number>(0);

  const prevPricesRef = useRef<Map<string, number>>(new Map());
  const liveCatalogKeysRef = useRef<Set<string>>(new Set());
  const topSearchRef = useRef<HTMLInputElement | null>(null);
  const mobileSearchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (appMode !== "mvp") setMobileSearchOpen(false);
    setTokenPickerOpen(false);
  }, [appMode, pocTab]);

  const toggleWatch = useCallback((key: string) => {
    setWatchlist((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      try {
        localStorage.setItem(WATCHLIST_KEY, JSON.stringify([...next]));
      } catch {}
      return next;
    });
  }, []);

  const closeTokenPicker = useCallback(() => setTokenPickerOpen(false), []);
  const openTokenPicker = useCallback(() => setTokenPickerOpen(true), []);
  const handleSlippageBpsChange = useCallback((nextBps: number) => {
    const clamped = clampSlippageBps(nextBps, DEFAULT_BUY_SLIPPAGE_BPS);
    setSlippageBpsState(clamped);
    try {
      localStorage.setItem(SLIPPAGE_KEY, String(clamped));
    } catch {}
  }, []);

  useEffect(() => {
    if (!mobileSearchOpen) return;
    const frameId = requestAnimationFrame(() => mobileSearchInputRef.current?.focus());
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMobileSearchOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      cancelAnimationFrame(frameId);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [mobileSearchOpen]);

  useEffect(() => {
    if (!session || appMode !== "mvp") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      e.preventDefault();
      topSearchRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [session, appMode]);

  useEffect(() => {
    prewarmSolverConnection();
  }, []);

  useEffect(() => {
    if (!session) return;
    setCatalogLoaded(false);
    setExtraPrices({});
    try {
      const saved = localStorage.getItem(`blindfill_poc_v1:${session.farAccountId}`);
      if (saved) {
        const parsed = JSON.parse(saved) as { positions?: PositionRecord[]; walletIndex?: number };
        if (Array.isArray(parsed.positions)) setPositions(parsed.positions);
        if (typeof parsed.walletIndex === "number" && parsed.walletIndex >= 0) setWalletIndex(parsed.walletIndex);
      }
    } catch {}

    let active = true;
    let pollBusy = false;
    const loadFeed = async () => {
      if (pollBusy) return;
      pollBusy = true;
      try {
        // a token without a live price goes last, so the screen never opens on an empty one
        const rows = (await fetchCatalog()).sort((a, b) => Number(b.priceUsd > 0) - Number(a.priceUsd > 0));
        if (!active) return;
        const flashes: Record<string, "up" | "down"> = {};
        const liveCatalogKeys = new Set<string>();
        for (const t of rows) {
          const k = tokenGroupKey(t.chain, t.address);
          if (Number.isFinite(t.priceUsd) && t.priceUsd > 0) {
            liveCatalogKeys.add(k);
          }
          const prev = prevPricesRef.current.get(k);
          if (prev !== undefined && prev > 0 && t.priceUsd > 0 && Math.abs(t.priceUsd - prev) / prev > 0.0001) {
            flashes[k] = t.priceUsd > prev ? "up" : "down";
          }
          prevPricesRef.current.set(k, t.priceUsd);
        }
        setCatalog(rows);
        setError((cur) => (cur === FEED_ERROR ? null : cur));
        liveCatalogKeysRef.current = liveCatalogKeys;
        setExtraPrices((prev) => {
          let changed = false;
          const next: Record<string, number> = {};
          for (const [k, price] of Object.entries(prev)) {
            if (liveCatalogKeys.has(k)) {
              changed = true;
            } else {
              next[k] = price;
            }
          }
          return changed ? next : prev;
        });
        setSelectedToken((cur) => {
          if (!cur) return rows[0] ?? null;
          const k = tokenGroupKey(cur.chain, cur.address);
          const refreshed = rows.find((r) => tokenGroupKey(r.chain, r.address) === k);
          return refreshed ?? cur;
        });
        setLastPollAt(Date.now());
        if (Object.keys(flashes).length > 0) {
          setTickFlash(flashes);
          setTimeout(() => {
            if (active) setTickFlash({});
          }, 900);
        }
      } catch {
        if (active && prevPricesRef.current.size === 0) {
          setError(FEED_ERROR);
          setErrorStage(null);
        }
      } finally {
        pollBusy = false;
        if (active) {
          setCatalogLoaded(true);
          setFeedPollSeq((n) => n + 1);
        }
      }
    };

    const loadTickers = () => {
      fetchTickers()
        .then((list) => {
          if (active && list.length > 0) setTickers(list);
        })
        .catch(() => {});
    };

    let healthCtrl: AbortController | null = null;
    const loadSettlementHealth = () => {
      healthCtrl?.abort();
      healthCtrl = new AbortController();
      void fetchSettlementHealth(healthCtrl.signal).then((health) => {
        if (!active) return;
        // Strictly fail-open: only apply valid health payloads; never render a false banner on fetch error
        if (health) setSettlementHealth(health);
      });
    };

    const isTabHidden = () =>
      typeof document !== "undefined" && document.visibilityState === "hidden";

    void loadFeed();
    loadTickers();
    loadSettlementHealth();
    const pollId = setInterval(() => {
      if (!isTabHidden()) void loadFeed();
    }, 20_000);
    const tickerId = setInterval(() => {
      if (!isTabHidden()) loadTickers();
    }, 30_000);
    const healthId = setInterval(() => {
      if (!isTabHidden()) loadSettlementHealth();
    }, 30_000);
    const onVisibility = () => {
      if (!isTabHidden()) {
        void loadFeed();
        loadTickers();
        loadSettlementHealth();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }

    fetchAttestation()
      .then((a) => active && setAttestation(a))
      .catch(() => active && setAttestationDown(true));
    fetchRebalanceQuotes().then((r) => active && setRebalRoutes(r)).catch(() => {});
    readFarUsdcBalance(session)
      .then((b) => active && setFarUsdc(b))
      .catch((e) => {
        if (!active) return;
        const formatted = formatUserError(e);
        setError(formatted.message);
        setErrorStage(formatted.stage ?? null);
      });

    return () => {
      active = false;
      clearInterval(pollId);
      clearInterval(tickerId);
      clearInterval(healthId);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      healthCtrl?.abort();
      settlingWatchAbortRef.current?.abort();
      settlingWatchAbortRef.current = null;
      settlingActiveRef.current = false;
    };
  }, [session]);

  useEffect(() => {
    const id = setInterval(() => {
      setNowSec(Math.max(0, Math.floor((Date.now() - lastPollAt) / 1000)));
    }, 1000);
    return () => clearInterval(id);
  }, [lastPollAt]);

  useEffect(() => {
    prewarmSolverConnection();
  }, []);

  useEffect(() => {
    if (!session) return;
    try {
      localStorage.setItem(
        `blindfill_poc_v1:${session.farAccountId}`,
        JSON.stringify({ positions, walletIndex }),
      );
    } catch {}
  }, [session, positions, walletIndex]);

  const suffixes = useMemo(() => contractSuffixes(catalog), [catalog]);
  const searchHits = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    return catalog
      .filter(
        (t) =>
          t.symbol.toLowerCase().includes(q) ||
          t.name.toLowerCase().includes(q) ||
          t.address.toLowerCase().includes(q) ||
          t.chain.toLowerCase().includes(q),
      )
      .slice(0, 7);
  }, [catalog, searchQuery]);

  const mobileSearchHits = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return catalog.slice(0, 10);
    return catalog
      .filter(
        (t) =>
          t.symbol.toLowerCase().includes(q) ||
          t.name.toLowerCase().includes(q) ||
          t.address.toLowerCase().includes(q) ||
          t.chain.toLowerCase().includes(q),
      )
      .slice(0, 12);
  }, [catalog, searchQuery]);

  const offCatalogSig = useMemo(() => {
    if (!catalogLoaded) return "";
    const liveCatalogKeys = new Set<string>();
    for (const c of catalog) {
      if (Number.isFinite(c.priceUsd) && c.priceUsd > 0) {
        liveCatalogKeys.add(tokenGroupKey(c.chain, c.address));
      }
    }
    const seen = new Set<string>();
    const entries: string[] = [];
    for (const p of positions) {
      if (p.sold) continue;
      const k = tokenGroupKey(p.chain, p.tokenAddress);
      if (liveCatalogKeys.has(k) || seen.has(k)) continue;
      seen.add(k);
      entries.push(`${p.chain}|${p.tokenAddress}`);
    }
    entries.sort();
    return entries.join("\n");
  }, [catalogLoaded, catalog, positions]);

  useEffect(() => {
    if (!session || !offCatalogSig) return;
    const targets = offCatalogSig.split("\n").map((row) => {
      const sep = row.indexOf("|");
      return { chain: row.slice(0, sep) as ChainId, address: row.slice(sep + 1) };
    });
    const ctrl = new AbortController();
    let active = true;
    void fetchOffCatalogSpotPrices(targets, ctrl.signal).then((fetched) => {
      if (!active || ctrl.signal.aborted || Object.keys(fetched).length === 0) return;
      setExtraPrices((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const [k, price] of Object.entries(fetched)) {
          if (next[k] !== price) {
            next[k] = price;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      setSelectedToken((cur) => {
        if (!cur) return cur;
        const k = tokenGroupKey(cur.chain, cur.address);
        const livePrice = fetched[k];
        if (livePrice === undefined || livePrice === cur.priceUsd) return cur;
        return { ...cur, priceUsd: livePrice };
      });
    });
    return () => {
      active = false;
      ctrl.abort();
    };
  }, [session, offCatalogSig, feedPollSeq]);

  const handleLiveTokenPrice = useCallback((chain: ChainId, address: string, priceUsd: number) => {
    if (!Number.isFinite(priceUsd) || priceUsd <= 0) return;
    const k = tokenGroupKey(chain, address);
    if (!liveCatalogKeysRef.current.has(k)) {
      setExtraPrices((prev) => {
        const existing = prev[k];
        if (existing !== undefined && existing > 0 && Math.abs(existing - priceUsd) / existing <= 0.0001) {
          return prev;
        }
        return { ...prev, [k]: priceUsd };
      });
    }
    setSelectedToken((cur) => {
      if (!cur || tokenGroupKey(cur.chain, cur.address) !== k) return cur;
      if (cur.priceUsd > 0 && Math.abs(cur.priceUsd - priceUsd) / cur.priceUsd <= 0.0001) {
        return cur;
      }
      return { ...cur, priceUsd };
    });
  }, []);

  const openPositionsCount = useMemo(
    () => groupOpenPositionsByToken(positions, catalog, extraPrices).length,
    [positions, catalog, extraPrices],
  );

  const activeSelectedKey = selectedToken ? `${selectedToken.chain}:${selectedToken.address.toLowerCase()}` : "";

  if (!session) {
    return <DemoGate onAuthenticated={setSession} />;
  }

  const busy = running || busySellId !== null;

  function selectToken(t: CatalogToken) {
    setSelectedToken(t);
    setError(null);
    setErrorStage(null);
    if (!busy && traceSteps.length === 0) setExecution(null);
  }

  function openProof(view: ProofView) {
    if (!busy) closeTrade();
    setProofView(view);
  }

  async function checkAttestation() {
    try {
      setAttestation(await fetchAttestation());
      setAttestationDown(false);
    } catch {
      setAttestation(null);
      setAttestationDown(true);
    }
  }

  async function handleBuy() {
    if (!session || !selectedToken || busy) return;
    const amt = Number(usdInput);
    const guard = validateBuyRequest({
      usdAmount: amt,
      maxSwapUsd: session.maxSwapUsd,
      farUsdc,
      chain: selectedToken.chain,
      execMode,
    });
    if (!guard.ok) {
      setError(guard.reason);
      setErrorStage(null);
      return;
    }
    setRunning(true);
    setExecution({ chain: selectedToken.chain, token: selectedToken });
    setError(null);
    setErrorStage(null);
    setTotalMs(null);
    setLastExec(null);
    setTraceSteps([]);
    const t0 = performance.now();
    let latestPos: PositionRecord | null = null;
    let filled = 0;
    let notice: TradeNotice = {
      kind: "buy",
      phase: "run",
      symbol: selectedToken.symbol,
      chain: selectedToken.chain,
      token: selectedToken,
      dex: resolveStepperDexLabel(selectedToken.chain, resolveLaunchpad(selectedToken).executionVenueLabel),
      startedAt: t0,
    };
    const say = (next: Partial<TradeNotice>) => {
      notice = { ...notice, ...next };
      showTrade(notice);
    };
    say({});
    try {
      if (execMode === "split") {
        const res = await executeStealthSplitBuy({
          session,
          token: selectedToken,
          totalUsd: amt,
          startWalletIndex: walletIndex,
          availableUsdc: farUsdc,
          slippageBps,
          cb: {
            onTraceUpdate: (steps, raw) => {
              // named by wallet, as a sale over several is
              setTraceSteps(filled > 0 ? steps.map((st) => ({ ...st, step: `leg${filled + 1}-${st.step}` })) : steps);
              say({ step: steps[steps.length - 1]?.step, wallet: filled + 1 });
              if (raw) setLastPayload(raw);
            },
            onWalletAttempted: (usedIdx) => setWalletIndex((prev) => Math.max(prev, usedIdx + 1)),
            onPosition: (pos) => {
              latestPos = pos;
              filled += 1;
              setPositions((p) => [pos, ...p]);
              void readFarUsdcBalance(session).then(setFarUsdc).catch(() => {});
            },
          },
        });
        latestPos = res.positions[res.positions.length - 1] ?? latestPos;
      } else {
        const res = await executePrivateBuy({
          session,
          token: selectedToken,
          usdAmount: amt,
          walletIndex,
          slippageBps,
          cb: {
            onTraceUpdate: (steps, raw) => {
              setTraceSteps(steps);
              say({ step: steps[steps.length - 1]?.step, wallet: filled + 1 });
              if (raw) setLastPayload(raw);
            },
            onWalletAttempted: (usedIdx) => setWalletIndex((prev) => Math.max(prev, usedIdx + 1)),
            onPosition: (pos) => {
              latestPos = pos;
              filled += 1;
              setPositions((p) => [pos, ...p]);
              void readFarUsdcBalance(session).then(setFarUsdc).catch(() => {});
            },
          },
        });
        latestPos = res.position;
      }
      const elapsed = Math.round(performance.now() - t0);
      setTotalMs(elapsed);
      setLastExec({
        kind: "buy",
        symbol: selectedToken.symbol,
        ms: elapsed,
        explorerUrl: latestPos?.buyExplorerUrl,
        txHash: latestPos?.buyTxHash,
      });
      say({
        phase: "done",
        title: `Bought $${amt.toFixed(2)} of ${selectedToken.symbol}`,
        detail:
          filled > 1
            ? `Into ${filled} new wallets in ${(elapsed / 1000).toFixed(1)}s`
            : `Into a new wallet in ${(elapsed / 1000).toFixed(1)}s`,
        txUrl: latestPos?.buyExplorerUrl,
        receipt: latestPos
          ? { address: latestPos.walletAddressW, trader: session.farAccountId, url: latestPos.buyExplorerUrl }
          : undefined,
        onProof: () => {
          closeTrade();
          setProofView("visibility");
        },
      });
    } catch (err) {
      const formatted = formatUserError(err);
      setError(formatted.message);
      setErrorStage(formatted.stage ?? null);
      say({ phase: "failed", title: `${filled > 0 ? "Bought only a part of" : "Could not buy"} ${selectedToken.symbol}`, detail: formatted.message });
    } finally {
      setRunning(false);
      void readFarUsdcBalance(session).then(setFarUsdc).catch(() => {});
    }
  }

  async function handleSellGroup(wallets: readonly PositionRecord[], pct = 100) {
    if (!session || busy) return;
    const plan = planMultiWalletSell(wallets, pct);
    if (plan.length === 0) {
      const msg = "Position balance is too small to sell that slice.";
      setError(msg);
      setErrorStage("wallet");
      toast.error(msg);
      return;
    }

    const first = plan[0]!.position;
    const groupKey = tokenGroupKey(first.chain, first.tokenAddress);
    const effectivePct = Math.max(1, Math.min(100, Math.round(pct)));
    const isMulti = plan.length > 1;

    setBusySellId(groupKey);
    setExecution({
      chain: first.chain,
      token: catalog.find((t) => tokenGroupKey(t.chain, t.address) === groupKey),
    });
    setError(null);
    setErrorStage(null);
    setTotalMs(null);
    setLastExec(null);
    setTraceSteps([]);

    const t0 = performance.now();
    const sold = catalog.find((t) => tokenGroupKey(t.chain, t.address) === groupKey);
    let notice: TradeNotice = {
      kind: "sell",
      phase: "run",
      symbol: first.tokenSymbol,
      chain: first.chain,
      token: sold,
      dex: resolveStepperDexLabel(first.chain, sold ? resolveLaunchpad(sold).executionVenueLabel : undefined),
      startedAt: t0,
    };
    const say = (next: Partial<TradeNotice>) => {
      notice = { ...notice, ...next };
      showTrade(notice);
    };
    say({});
    const completedSteps: TraceStep[] = [];
    let totalCreditedUsd = 0;
    let hasCreditedUsd = false;
    let lastFill: (SolverFillResponse & { readonly sellQuoteId?: string }) | null = null;
    const settlingQuoteIds: string[] = [];
    let completedLegs = 0;
    const preSellBal = farUsdc;
    let startedSettlingWatch = false;
    const sellStartEpoch = balanceEpochRef.current;

    try {
      for (let i = 0; i < plan.length; i++) {
        const leg = plan[i]!;
        const legPrefix = isMulti
          ? `Wallet ${i + 1}/${plan.length} (W#${leg.position.walletIndex + 1}): `
          : "";
        let lastLegSteps: TraceStep[] = [];

        const fill = await executePrivateSell({
          session,
          position: leg.position,
          sellAmountRaw: leg.sellRaw.toString(),
          slippageBps: Math.max(slippageBps, DEFAULT_SELL_SLIPPAGE_BPS),
          cb: {
            onTraceUpdate: (steps) => {
              const labeled = isMulti
                ? steps.map((st) => ({
                    ...st,
                    step: `leg${i + 1}-${st.step}`,
                    label: `${legPrefix}${st.label}`,
                  }))
                : steps;
              lastLegSteps = labeled;
              setTraceSteps([...completedSteps, ...labeled]);
              say({ step: steps[steps.length - 1]?.step, wallet: i + 1 });
            },
          },
        });

        completedSteps.push(...lastLegSteps);
        lastFill = fill;
        if ((fill as { creditStatus?: string }).creditStatus === "settling" && fill.sellQuoteId) {
          settlingQuoteIds.push(fill.sellQuoteId);
        }
        completedLegs += 1;

        if (fill.creditedUsd !== undefined && Number.isFinite(fill.creditedUsd)) {
          totalCreditedUsd += fill.creditedUsd;
          hasCreditedUsd = true;
        }

        const updated = applyExactSellFillToPosition(leg.position, leg.sellRaw, leg.fullExit, {
          txHash: fill.txHash,
          explorerUrl: fill.explorerUrl,
          settlementMs: fill.settlementMs,
          creditedUsd: fill.creditedUsd,
        });
        setPositions((prev) => prev.map((x) => (x.id === leg.position.id ? updated : x)));
        if (isMulti && i < plan.length - 1) {
          void readFarUsdcBalance(session).then(setFarUsdc).catch(() => {});
        }
      }

      const elapsed = Math.round(performance.now() - t0);
      setTotalMs(elapsed);
      setLastExec({
        kind: "sell",
        symbol: first.tokenSymbol,
        ms: elapsed,
        explorerUrl: lastFill?.explorerUrl,
        txHash: lastFill?.txHash,
      });

      const isSettlingCredit =
        settlingQuoteIds.length > 0 ||
        (lastFill as { creditStatus?: string } | null)?.creditStatus === "settling";
      const creditLabel = isSettlingCredit
        ? "Sold — crediting private balance (~2–3 s)"
        : hasCreditedUsd
          ? `$${totalCreditedUsd.toFixed(2)} to private cash in ${(elapsed / 1000).toFixed(1)}s`
          : `Settled in ${(elapsed / 1000).toFixed(1)}s`;
      const title = isMulti
        ? `Sold ${effectivePct}% of ${first.tokenSymbol} from ${plan.length} wallets`
        : `Sold ${effectivePct}% of ${first.tokenSymbol}`;
      say({ phase: "done", title, detail: creditLabel, txUrl: lastFill?.explorerUrl });
      if (isSettlingCredit || hasCreditedUsd) {
        startedSettlingWatch = true;
        settlingActiveRef.current = true;
        balanceEpochRef.current += 1;
        settlingWatchAbortRef.current?.abort();
        const watchCtrl = new AbortController();
        settlingWatchAbortRef.current = watchCtrl;
        const targetBal =
          preSellBal !== null && hasCreditedUsd && totalCreditedUsd > 0.01
            ? preSellBal + Math.max(0.005, totalCreditedUsd * 0.85)
            : null;
        const trackedQuoteIds = [...settlingQuoteIds];

        void (async () => {
          let creditedConfirmed = false;
          const tryRefresh = async (confirmToastOnRead: boolean): Promise<boolean> => {
            if (watchCtrl.signal.aborted) return true;
            const epoch = ++balanceEpochRef.current;
            try {
              const bal = await readFarUsdcBalance(session);
              if (watchCtrl.signal.aborted || balanceEpochRef.current !== epoch) return false;
              setFarUsdc(bal);
              const moved = targetBal === null ? confirmToastOnRead : bal >= targetBal;
              if (moved && !creditedConfirmed) {
                creditedConfirmed = true;
                settlingActiveRef.current = false;
                if (isSettlingCredit) {
                  say({
                    phase: "done",
                    title,
                    detail: hasCreditedUsd
                      ? `Credited +$${totalCreditedUsd.toFixed(2)} to private balance`
                      : "Credited to private balance",
                    txUrl: lastFill?.explorerUrl,
                  });
                }
                watchCtrl.abort();
                return true;
              }
            } catch {
              // retry on next tick
            }
            return false;
          };

          const sleepAbortable = (ms: number) =>
            new Promise<void>((resolve) => {
              if (watchCtrl.signal.aborted) return resolve();
              const t = setTimeout(resolve, ms);
              watchCtrl.signal.addEventListener(
                "abort",
                () => {
                  clearTimeout(t);
                  resolve();
                },
                { once: true },
              );
            });

          // Track 1: Live SSE CREDIT_SETTLED across ALL settling legs + immediate post-settlement read retries
          const sseTrack = (async () => {
            if (!isSettlingCredit || trackedQuoteIds.length === 0) return;
            const results = await Promise.all(
              trackedQuoteIds.map((qid) => waitForSellCreditSettled(session, qid, watchCtrl.signal, 16_000)),
            );
            if (!results.every(Boolean) || watchCtrl.signal.aborted || creditedConfirmed) return;
            for (const waitMs of [0, 700, 1_500, 2_800, 4_500]) {
              if (waitMs > 0) await sleepAbortable(waitMs);
              if (watchCtrl.signal.aborted || creditedConfirmed) return;
              if (await tryRefresh(waitMs >= 1_500)) return;
            }
          })();

          // Track 2: Resilient fallback poll in case SSE is buffered or closes early
          const pollTrack = (async () => {
            for (const waitMs of [2_200, 2_000, 2_500, 3_500, 5_000, 7_000]) {
              await sleepAbortable(waitMs);
              if (watchCtrl.signal.aborted || creditedConfirmed) return;
              if (await tryRefresh(false)) return;
            }
            if (!watchCtrl.signal.aborted && !creditedConfirmed) {
              await tryRefresh(true);
              settlingActiveRef.current = false;
            }
          })();

          await Promise.allSettled([sseTrack, pollTrack]);
          if (settlingWatchAbortRef.current === watchCtrl) {
            settlingActiveRef.current = false;
          }
        })();
      }
    } catch (err) {
      const formatted = formatUserError(err);
      if (completedLegs > 0) {
        const elapsed = Math.round(performance.now() - t0);
        setTotalMs(elapsed);
        setLastExec({
          kind: "sell",
          symbol: first.tokenSymbol,
          ms: elapsed,
          explorerUrl: lastFill?.explorerUrl,
          txHash: lastFill?.txHash,
        });
        const creditPart = hasCreditedUsd ? ` (+$${totalCreditedUsd.toFixed(2)} credited)` : "";
        const msg = `Sold ${completedLegs}/${plan.length} wallets${creditPart}; next wallet failed: ${formatted.message}`;
        setError(msg);
        setErrorStage(formatted.stage ?? null);
        say({ phase: "failed", title: `Sold only a part of ${first.tokenSymbol}`, detail: msg, txUrl: lastFill?.explorerUrl });
      } else {
        setError(formatted.message);
        setErrorStage(formatted.stage ?? null);
        say({ phase: "failed", title: `Could not sell ${first.tokenSymbol}`, detail: formatted.message });
      }
    } finally {
      setBusySellId(null);
      void readFarUsdcBalance(session)
        .then((bal) => {
          if (!startedSettlingWatch && !settlingActiveRef.current && balanceEpochRef.current === sellStartEpoch) {
            setFarUsdc(bal);
          }
        })
        .catch(() => {});
    }
  }

  const selChainMeta = selectedToken ? CHAIN_META[selectedToken.chain] : CHAIN_META.solana;
  const selTri = formatTriPct(selectedToken?.change24hPct);
  const pocChain = selectedToken?.chain ?? "solana";
  const pocParsedUsd = Number(usdInput);
  const pocBuyLimits = computeEffectiveMaxBuyUsd({
    maxSwapUsd: session.maxSwapUsd,
    farUsdc,
    chain: pocChain,
    execMode,
  });
  const pocBuyValidation = validateBuyRequest({
    usdAmount: pocParsedUsd,
    maxSwapUsd: session.maxSwapUsd,
    farUsdc,
    chain: pocChain,
    execMode,
  });
  const pocBuyInlineWarn = (() => {
    if (usdInput.trim() !== "") {
      return pocBuyValidation.ok ? null : pocBuyValidation.reason;
    }
    if (farUsdc !== null) {
      if (execMode === "split" && pocBuyLimits.effectiveMaxUsd < MIN_STEALTH_SPLIT_USD) {
        const probe = validateBuyRequest({
          usdAmount: MIN_STEALTH_SPLIT_USD,
          maxSwapUsd: session.maxSwapUsd,
          farUsdc,
          chain: pocChain,
          execMode,
        });
        return probe.ok ? null : probe.reason;
      }
      if (pocBuyLimits.effectiveMaxUsd <= 0) {
        const probe = validateBuyRequest({
          usdAmount: 0.01,
          maxSwapUsd: session.maxSwapUsd,
          farUsdc,
          chain: pocChain,
          execMode,
        });
        return probe.ok ? null : probe.reason;
      }
    }
    return null;
  })();
  const pocHasEstReceive = Boolean(
    selectedToken && Number.isFinite(pocParsedUsd) && pocParsedUsd > 0 && selectedToken.priceUsd > 0,
  );
  const pocEstReceiveNum = pocHasEstReceive && selectedToken ? pocParsedUsd / selectedToken.priceUsd : 0;
  const pocEstReceive = pocHasEstReceive ? formatTokenQty(pocEstReceiveNum) : "--";
  const pocEstReceiveUsd = pocHasEstReceive && selectedToken ? pocEstReceiveNum * selectedToken.priceUsd : null;
  const pocMaxLabel = formatMaxUsd(pocBuyLimits.effectiveMaxUsd, pocBuyLimits.cappedByBalance);

  const selectedSuffix = selectedToken ? suffixes.get(`${selectedToken.chain}:${selectedToken.address}`) : undefined;
  const agentDock = (
    <AgentCliDock inviteCode={session.inviteCode} disposableRootHex={session.disposableRootHex} />
  );

  return (
    <div className="app-shell" data-mode={appMode}>
      <GlassHost />
      <Toaster
        theme="dark"
        position="top-center"
        className="unrlzd-toaster"
        gap={10}
        offset={{ top: "calc(var(--topbar-h, 56px) + 10px)" }}
        mobileOffset={{ top: "calc(env(safe-area-inset-top, 0px) + 8px)", left: 12, right: 12 }}
        swipeDirections={["top"]}
        toastOptions={{
          classNames: {
            toast: "unrlzd-toast",
            title: "unrlzd-toast-title",
            description: "unrlzd-toast-desc",
            icon: "unrlzd-toast-icon",
          },
        }}
      />

      {proofView && (
        <ProofWindow
          view={proofView}
          onView={setProofView}
          onClose={() => setProofView(null)}
          trade={{ farAccountId: session.farAccountId, farUsdc, positions }}
          attestation={attestation}
          onCheckAgain={checkAttestation}
        />
      )}

      {/* Persistent 56px UNRLZD Top Bar */}
      <header className="topbar">
        <div className="topbar-left">
          <Logo className="topbar-logo" />
          <ModeSwitcher mode={appMode} onChange={setAppMode} />
          <button
            type="button"
            className="topbar-proof"
            data-testid="topbar-proof"
            onClick={() => openProof("visibility")}
          >
            Privacy proof
          </button>
        </div>

        <div className="topbar-center">
          {appMode === "mvp" ? (
            <div className="top-search-wrap">
              <div className="top-search glass">
                <Pane />
                <Search className="top-search-ico" size={14} strokeWidth={2} />
                <input
                  ref={topSearchRef}
                  className="top-search-input"
                  type="text"
                  placeholder="Search tokens or contracts"
                  value={searchQuery}
                  onFocus={() => setSearchFocused(true)}
                  onBlur={() => setTimeout(() => setSearchFocused(false), 140)}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && searchHits[0]) {
                      selectToken(searchHits[0]);
                      setSearchFocused(false);
                      topSearchRef.current?.blur();
                    } else if (e.key === "Escape") {
                      setSearchFocused(false);
                      topSearchRef.current?.blur();
                    }
                  }}
                  aria-label="Search tokens or contracts"
                />
                {searchQuery ? (
                  <button
                    type="button"
                    className="top-search-clear"
                    onClick={() => setSearchQuery("")}
                    aria-label="Clear search"
                  >
                    ×
                  </button>
                ) : (
                  <kbd className="top-search-kbd num">/</kbd>
                )}
              </div>

              {searchFocused && searchQuery.trim() !== "" && (
                <div className="top-search-drop" role="listbox" aria-label="Search results">
                  {searchHits.length === 0 ? (
                    <div className="top-search-empty">No matching tokens</div>
                  ) : (
                    searchHits.map((t) => {
                      const ch = CHAIN_META[t.chain];
                      const tri = formatTriPct(t.change24hPct);
                      return (
                        <button
                          key={`hit-${t.chain}-${t.address}`}
                          type="button"
                          className="top-search-item"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            selectToken(t);
                            setSearchFocused(false);
                          }}
                        >
                          <div className="top-search-item-l">
                            <TokenAvatar token={t} size={24} />
                            <span className="td-sym">
                              <TokenSymbol token={t} suffix={suffixes.get(`${t.chain}:${t.address}`)} />
                            </span>
                            <span className="td-muted">{ch.label}</span>
                          </div>
                          <div className="top-search-item-r num">
                            <span>{formatTokenPrice(t.priceUsd)}</span>
                            <span className={tri.cls}>{tri.text}</span>
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              )}
            </div>
          ) : (
            <nav className="poc-nav" aria-label="POC views">
              <button
                type="button"
                className={`poc-nav-btn ${pocTab === "trade" ? "active" : ""}`}
                onClick={() => setPocTab("trade")}
              >
                Trade
              </button>
              <button
                type="button"
                className={`poc-nav-btn ${pocTab === "inspector" ? "active" : ""}`}
                onClick={() => setPocTab("inspector")}
              >
                Zero-Custody
              </button>
              <button
                type="button"
                className={`poc-nav-btn ${pocTab === "sdk" ? "active" : ""}`}
                onClick={() => setPocTab("sdk")}
              >
                SDK &amp; Solver Slot
              </button>
            </nav>
          )}
        </div>

        <div className="topbar-right">
          {appMode === "mvp" && (
            <button
              type="button"
              className="mobile-search-trigger"
              aria-label="Search tokens"
              onClick={() => setMobileSearchOpen(true)}
            >
              <Search size={15} strokeWidth={2} aria-hidden="true" />
            </button>
          )}
          <div className="bal-readout glass num" title="Private cash" data-testid="topbar-usdc-bal">
            <Pane />
            <img src="/chains/usdc.svg" alt="" width={16} height={16} className="bal-ico" />
            <span className="bal-val">{farUsdc !== null ? `$${farUsdc.toFixed(2)}` : "--"}</span>
            <span className="bal-unit">private</span>
          </div>
        </div>
      </header>

      {/* Mobile MVP Search Top Sheet (<= 768px) */}
      {appMode === "mvp" && mobileSearchOpen && (
        <div
          className="mobile-search-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Search tokens"
          onClick={(e) => {
            if (e.target === e.currentTarget) setMobileSearchOpen(false);
          }}
        >
          <div className="mobile-search-sheet">
            <div className="mobile-search-bar">
              <div className="mobile-search-field">
                <Search className="top-search-ico" size={15} strokeWidth={2} aria-hidden="true" />
                <input
                  ref={mobileSearchInputRef}
                  className="mobile-search-input"
                  type="text"
                  placeholder="Search tokens or contracts"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && mobileSearchHits[0]) {
                      selectToken(mobileSearchHits[0]);
                      setMobileSearchOpen(false);
                    }
                  }}
                  aria-label="Search tokens or contracts"
                />
                {searchQuery && (
                  <button
                    type="button"
                    className="mobile-search-clear"
                    onClick={() => setSearchQuery("")}
                    aria-label="Clear search"
                  >
                    <X size={14} strokeWidth={2} />
                  </button>
                )}
              </div>
              <button
                type="button"
                className="mobile-search-cancel"
                onClick={() => setMobileSearchOpen(false)}
              >
                Done
              </button>
            </div>

            <div className="mobile-search-results" role="listbox" aria-label="Token search results">
              {mobileSearchHits.length === 0 ? (
                <div className="top-search-empty">No matching tokens</div>
              ) : (
                mobileSearchHits.map((t) => {
                  const ch = CHAIN_META[t.chain];
                  const tri = formatTriPct(t.change24hPct);
                  return (
                    <button
                      key={`mob-hit-${t.chain}-${t.address}`}
                      type="button"
                      className="mobile-search-item"
                      onClick={() => {
                        selectToken(t);
                        setMobileSearchOpen(false);
                      }}
                    >
                      <div className="top-search-item-l">
                        <TokenAvatar token={t} size={28} />
                        <div className="mobile-search-item-meta">
                          <span className="td-sym">
                            <TokenSymbol token={t} suffix={suffixes.get(`${t.chain}:${t.address}`)} />
                          </span>
                          <span className="td-muted">{ch.label}</span>
                        </div>
                      </div>
                      <div className="mobile-search-item-r num">
                        <span className="paper-text">{formatTokenPrice(t.priceUsd)}</span>
                        <span className={tri.cls}>{tri.text}</span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}

      {/* Mobile Sticky POC Sub-Nav Bar (<= 768px) */}
      {appMode === "poc" && (
        <nav className="poc-mobile-subnav" aria-label="POC views">
          <button
            type="button"
            className={`poc-mob-subnav-btn ${pocTab === "trade" ? "active" : ""}`}
            onClick={() => setPocTab("trade")}
          >
            Trade
          </button>
          <button
            type="button"
            className={`poc-mob-subnav-btn ${pocTab === "inspector" ? "active" : ""}`}
            onClick={() => setPocTab("inspector")}
          >
            Zero-Custody
          </button>
          <button
            type="button"
            className={`poc-mob-subnav-btn ${pocTab === "sdk" ? "active" : ""}`}
            onClick={() => setPocTab("sdk")}
          >
            SDK &amp; Solver Slot
          </button>
        </nav>
      )}

      {/* Main Content Area */}
      <main className="app-main">
        {appMode === "mvp" ? (
          <MvpTrenches
            selectedSuffix={selectedSuffix}
            agentDock={agentDock}
            catalog={catalog}
            extraPrices={extraPrices}
            selectedToken={selectedToken}
            selectedKey={activeSelectedKey}
            tickFlash={tickFlash}
            lastUpdatedSec={nowSec}
            searchQuery={searchQuery}
            onSearchQueryChange={setSearchQuery}
            onSelectToken={selectToken}
            onLiveTokenPrice={handleLiveTokenPrice}
            farUsdc={farUsdc}
            maxSwapUsd={session.maxSwapUsd}
            usdInput={usdInput}
            onUsdInputChange={setUsdInput}
            execMode={execMode}
            onExecModeChange={setExecMode}
            slippageBps={slippageBps}
            onSlippageBpsChange={handleSlippageBpsChange}
            running={running}
            busySellId={busySellId}
            error={error}
            errorStage={errorStage}
            settlementHealth={settlementHealth}
            onSettlementHealth={setSettlementHealth}
            lastExec={lastExec}
            execChain={execChain}
            traceSteps={traceSteps}
            positions={positions}
            tickers={tickers}
            attestation={attestation}
            watchlist={watchlist}
            onToggleWatch={toggleWatch}
            onOpenTokenPicker={openTokenPicker}
            attestationDown={attestationDown}
            onOpenProof={openProof}
            onBuy={handleBuy}
            onSellGroup={(wallets, pct = 100) => void handleSellGroup(wallets, pct)}
            onInspectInPoc={() => {
              setAppMode("poc");
              setPocTab("trade");
              setPocMobileView("swap");
            }}
          />
        ) : (
          <div className="poc-stage">
            <SettlementNotice health={settlementHealth} variant="terminal" />
            {pocTab === "trade" && (
              <>
                {/* Mobile & Tablet Portrait 2-way POC Trade switcher (<= 959px) */}
                <div className="poc-trade-mob-bar">
                  <div className="poc-trade-mob-seg" role="tablist" aria-label="POC trade view">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={pocMobileView === "swap"}
                      className={`poc-trade-mob-btn ${pocMobileView === "swap" ? "active" : ""}`}
                      onClick={() => setPocMobileView("swap")}
                    >
                      Swap
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={pocMobileView === "portfolio"}
                      className={`poc-trade-mob-btn ${pocMobileView === "portfolio" ? "active" : ""}`}
                      onClick={() => setPocMobileView("portfolio")}
                    >
                      Portfolio
                    </button>
                  </div>
                </div>

                <div className={`poc-three-col mob-view-${pocMobileView}`}>
                  <TokenFeedRail
                    catalog={catalog}
                    selectedKey={activeSelectedKey}
                    tickFlash={tickFlash}
                    lastUpdatedSec={nowSec}
                    onSelectToken={(t) => {
                      selectToken(t);
                      setPocMobileView("swap");
                      window.scrollTo(0, 0);
                    }}
                  />

                  <section className="poc-col poc-col-mid" aria-label="Swap and execution trace">
                    <div className="glass poc-ticket-card">
                      <Pane />
                      {selectedToken ? (
                        <>
                          <div className="poc-token-bar">
                            <div className="poc-token-id">
                              <TokenAvatar token={selectedToken} size={40} />
                              <div>
                                <div className="poc-token-name-row">
                                  <span className="poc-token-sym">
                                    <TokenSymbol token={selectedToken} suffix={selectedSuffix} showProgress={false} />
                                  </span>
                                  <span className="td-muted">{selChainMeta.label}</span>
                                </div>
                                <TokenVenue token={selectedToken} />
                                <div className="muted-xs">
                                  Liq {formatCompactUsd(selectedToken.liquidityUsd)} · Vol {formatCompactUsd(selectedToken.vol24hUsd)}
                                </div>
                              </div>
                            </div>
                            <div className="align-r num">
                              <div className="paper-text">{formatTokenPrice(selectedToken.priceUsd)}</div>
                              <div className={`muted-xs ${selTri.cls}`}>{selTri.text}</div>
                            </div>
                          </div>

                          <button
                            type="button"
                            className="poc-mobile-token-bar"
                            data-testid="poc-mobile-token-switch"
                            onClick={openTokenPicker}
                            aria-label={`Switch token, currently ${selectedToken.symbol} on ${selChainMeta.label}`}
                          >
                            <div className="poc-mob-tok-left">
                              <TokenAvatar token={selectedToken} size={40} />
                              <div className="poc-mob-tok-info">
                                <div className="poc-mob-tok-line1">
                                  <span className="poc-token-sym">
                                    <TokenSymbol token={selectedToken} suffix={selectedSuffix} showProgress={false} />
                                  </span>
                                  <span className="poc-mob-tok-dot">·</span>
                                  <span className="td-muted">{selChainMeta.label}</span>
                                </div>
                                <div className="poc-mob-tok-line2 num">
                                  <span className="paper-text">{formatTokenPrice(selectedToken.priceUsd)}</span>
                                  <span className="poc-mob-tok-dot">·</span>
                                  <span className={selTri.cls}>{selTri.text}</span>
                                </div>
                              </div>
                            </div>
                            <TokenVenue token={selectedToken} />
                            <span className="poc-mob-switch-pill">
                              <span>Switch</span>
                              <ChevronDown size={13} strokeWidth={2.2} aria-hidden="true" />
                            </span>
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="poc-empty-note poc-empty-note-btn"
                          onClick={openTokenPicker}
                        >
                          Select a token to execute.
                        </button>
                      )}

                    <div className="poc-ticket-body">
                      <div className="ticket-subtabs">
                        <div className="ticket-subtab-group" role="tablist" aria-label="POC execution mode">
                          <button
                            type="button"
                            role="tab"
                            aria-selected={execMode === "direct"}
                            className={`ticket-subtab ${execMode === "direct" ? "active" : ""}`}
                            onClick={() => setExecMode("direct")}
                          >
                            Direct
                          </button>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={execMode === "split"}
                            className={`ticket-subtab ${execMode === "split" ? "active" : ""}`}
                            onClick={() => setExecMode("split")}
                          >
                            Stealth Split
                          </button>
                        </div>
                        <span className="ticket-avail num">
                          {farUsdc !== null ? `$${farUsdc.toFixed(2)} available` : "-- available"}
                        </span>
                      </div>

                      <div className="ticket-amount-box">
                        <input
                          className="ticket-amount-input num"
                          type="text"
                          inputMode="decimal"
                          value={usdInput}
                          onChange={(e) => {
                            const v = e.target.value.replace(/[^0-9.]/g, "");
                            if ((v.match(/\./g) ?? []).length <= 1) setUsdInput(v);
                          }}
                          placeholder="0.00"
                          aria-label="Amount in USDC"
                        />
                        <div className="ticket-amount-unit">
                          <span className="ticket-currency">USDC</span>
                          <button
                            type="button"
                            className="ticket-max ticket-max-btn num"
                            data-testid="poc-buy-max-btn"
                            disabled={busy || pocBuyLimits.effectiveMaxUsd <= 0}
                            onClick={() => setUsdInput(pocBuyLimits.effectiveMaxUsd.toFixed(2))}
                          >
                            Max {pocMaxLabel}
                          </button>
                        </div>
                      </div>

                      <div className="ticket-presets">
                        {getBuyPresets(session.maxSwapUsd).map((p) => {
                          const presetVal = Number(p.value);
                          const presetDisabled =
                            busy ||
                            (farUsdc !== null && presetVal > pocBuyLimits.effectiveMaxUsd + 1e-9) ||
                            (execMode === "split" && presetVal < MIN_STEALTH_SPLIT_USD);
                          const active = Number(usdInput) === presetVal && usdInput !== "" && !presetDisabled;
                          return (
                            <button
                              key={p.value}
                              type="button"
                              disabled={presetDisabled}
                              className={`preset-btn num ${active ? "active" : ""}`}
                              onClick={() => setUsdInput(p.value)}
                            >
                              {p.label}
                            </button>
                          );
                        })}
                      </div>

                      {/* one place, one height: the estimate, or why it cannot be bought */}
                      <div className="poc-ticket-note">
                      {pocBuyInlineWarn ? (
                        <div className="ticket-inline-warn" role="alert" data-testid="poc-buy-inline-warn">
                          {pocBuyInlineWarn}
                        </div>
                      ) : (
                      <div className="ticket-preview">
                        <div className="ticket-preview-row">
                          <span>You receive</span>
                          <span className="num ticket-preview-val" data-testid="poc-buy-est-receive">
                            {selectedToken && pocHasEstReceive && pocEstReceiveUsd !== null ? (
                              <>
                                {`≈ ${pocEstReceive} ${selectedToken.symbol} `}
                                <span className="mvp-summary-usd">{`($${pocEstReceiveUsd.toFixed(2)})`}</span>
                              </>
                            ) : (
                              "--"
                            )}
                          </span>
                        </div>
                      </div>
                      )}
                      </div>

                      <button
                        type="button"
                        className="ticket-cta ticket-cta-buy"
                        data-testid="poc-buy-cta"
                        disabled={busy || !selectedToken || !pocBuyValidation.ok}
                        onClick={handleBuy}
                      >
                        {running
                          ? execMode === "split"
                            ? "Splitting across fresh wallets..."
                            : `Filling ${selectedToken?.symbol ?? ""}...`
                          : execMode === "split"
                            ? `Stealth Split ${selectedToken?.symbol ?? ""}`
                            : `Buy ${selectedToken?.symbol ?? ""}`}
                      </button>

                      <SlippageControl
                        slippageBps={slippageBps}
                        onChange={handleSlippageBpsChange}
                        disabled={busy}
                        className="poc-slip-foot"
                        testIdPrefix="poc-slippage"
                      />
                    </div>
                    </div>

                    <FlowVisualizer
                      steps={traceSteps}
                      running={busy}
                      totalMs={totalMs}
                      token={execution ? execution.token : selectedToken}
                      activeChainLabel={CHAIN_META[execChain ?? selectedToken?.chain ?? "solana"].label}
                      error={error}
                      errorStage={errorStage}
                    />
                </section>

                <TrackerComparison
                  farAccountId={session.farAccountId}
                  positions={positions}
                  catalog={catalog}
                  extraPrices={extraPrices}
                  busy={busy}
                  busyPositionId={busySellId}
                  onSellGroup={(wallets, pct = 100) => handleSellGroup(wallets, pct)}
                />
                </div>
              </>
            )}

            {pocTab === "inspector" && (
              <ZeroCustodyInspector
                session={session}
                lastSignedPayload={lastPayload}
                walletIndex={walletIndex}
                attestation={attestation}
                attestationDown={attestationDown}
              />
            )}

            {pocTab === "sdk" && <SdkPreviewTab attestation={attestation} attestationDown={attestationDown} rebalanceRoutes={rebalRoutes} />}

            <footer className="poc-footer-bar" data-testid="poc-footer-bar">
              <FooterLinks className="poc-footer-links" testId="poc-footer-links" />
              {agentDock}
            </footer>
          </div>
        )}
      </main>

      {/* Shared Select Token Slide-Up Sheet (unified across MVP & POC) */}
      <TokenPickerSheet
        open={tokenPickerOpen}
        onClose={closeTokenPicker}
        catalog={catalog}
        selectedKey={activeSelectedKey}
        tickFlash={tickFlash}
        query={searchQuery}
        onQueryChange={setSearchQuery}
        watchlist={watchlist}
        onToggleWatch={toggleWatch}
        onSelectToken={(t) => {
          selectToken(t);
          if (appMode === "poc") {
            setPocMobileView("swap");
            window.scrollTo(0, 0);
          }
        }}
      />
    </div>
  );
}
