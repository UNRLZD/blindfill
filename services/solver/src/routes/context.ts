import { mkdirSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import {
  SUPPORTED_CHAINS,
  type AttestationReport,
  type ChainId,
  type SolverQuoteResponse,
} from "@unrlzd/blindfill";
import type { ExternalPassVerifier, VerifiedExternalPass } from "../auth/pass-verifier.js";
import type { BetaAuthGuard, BetaSession } from "../beta-auth.js";
import { CHAIN_DEFAULTS, type SolverConfig } from "../config.js";
import type { DemoGuard } from "../demo-guard.js";
import type { BuyQuoteResult, ChainExecutor } from "../executors/interface.js";
import { AsyncKeyedMutex, readJsonSafe } from "../fs-atomic.js";
import { createClientIpResolver, logEvent } from "../http/json.js";
import { createRateLimiters, type SolverRateLimiters } from "../http/rate-limit.js";
import type { FeeLedger, TradeFeeBreakdown, TradeFeeMode } from "../ledger/fee-ledger.js";
import type { FloatLedger } from "../ledger/float-ledger.js";
import type { AutoRebalancerStatus, InstantLimitsSnapshot } from "../rebalancer/auto-rebalancer.js";
import {
  DEFAULT_HEALTH_SNAPSHOT,
  type SettlementHealthMonitor,
  type SettlementHealthSnapshot,
} from "../settlement/health-monitor.js";
import type { SettlementTransport } from "../settlement/interface.js";
import type {
  AdminDepositQuoteRequest,
  AdminDepositQuoteResult,
  AdminDepositStatusResult,
  JournalObligation,
  OneClickFarTransport,
} from "../settlement/oneclick-far.js";
import { DstackAttestationProvider, type AttestationRequestParams } from "../tee/dstack.js";
import { FillTracker } from "../trade/fill-tracker.js";

export interface StoredBuyQuote {
  readonly response: SolverQuoteResponse;
  readonly buyQuote: BuyQuoteResult;
  readonly reserveAmt: bigint;
  readonly expectedDepositAddress?: string;
  readonly expectedPayload?: string;
  readonly expectedUserFarId?: string;
  readonly feeMode: TradeFeeMode;
  readonly feeBreakdown: TradeFeeBreakdown;
  readonly betaInviteId?: string;
  readonly kolId?: string;
  readonly builderCode?: string;
  readonly createdAtMs: number;
}

export interface StoredSellQuote {
  readonly chain: ChainId;
  readonly tokenAddress: string;
  readonly amountIn: string;
  readonly walletAddressW: string;
  readonly userFarId: string;
  readonly feeMode: TradeFeeMode;
  readonly isDiscounted: boolean;
  readonly kolId?: string;
  readonly expiresAtMs: number;
}

export type RailDepositOwner = { readonly kind: "solver" } | { readonly kind: "beta"; readonly farAccountId: string };

export interface ResolvedSession {
  readonly betaSession: BetaSession | null;
  readonly demoSession: ReturnType<DemoGuard["getSession"]>;
  readonly externalPass: VerifiedExternalPass | null;
  readonly invalidBetaToken: boolean;
}

export interface SolverDependencies {
  readonly config: SolverConfig;
  readonly oneClickApiKey: string;
  readonly jupiterApiKey?: string;
  readonly relayApiKey?: string;
  readonly founderAdminToken?: string;
  readonly demoModeOnly?: boolean;
  readonly demoInitialFundUsd?: number;
  readonly settlement: SettlementTransport & {
    getSolverFarId(): string;
    getSolverPrivateUsdcBalance?: (assetId: string) => Promise<bigint>;
    createAdminDepositQuote?: (req: AdminDepositQuoteRequest) => Promise<AdminDepositQuoteResult>;
    getDepositStatus?: (depositAddress: string) => Promise<AdminDepositStatusResult>;
    recordObligation?: (o: JournalObligation) => void;
    transitionObligation?: (id: string, patch: Partial<JournalObligation>) => void;
    markBroadcastUncertain?: (id: string, txHash?: string) => void;
    clearObligation?: (id: string) => void;
  };
  readonly demoFaucetTransport?: Pick<
    OneClickFarTransport,
    "getSolverFarId" | "getSolverPrivateUsdcBalance" | "creditUserPrivateBalance"
  > &
    Partial<Pick<OneClickFarTransport, "createAdminDepositQuote" | "getDepositStatus">>;
  readonly ledger: FloatLedger;
  readonly feeLedger?: FeeLedger;
  readonly demoGuard: DemoGuard;
  readonly betaAuth?: BetaAuthGuard;
  readonly passVerifier?: ExternalPassVerifier;
  readonly executors: Partial<Record<ChainId, ChainExecutor>>;
  readonly chainMutex?: AsyncKeyedMutex;
  readonly autoRebalancer?: {
    triggerCheck(chain?: ChainId): Promise<void>;
    notifyFill?(chain: ChainId, side: "buy" | "sell", usd: number): void;
    computeInstantLimits?(betaPerTxCapUsd: number): Promise<InstantLimitsSnapshot>;
    getCachedInstantLimits?(betaPerTxCapUsd: number): InstantLimitsSnapshot | null;
    refreshInstantLimitsCache?(betaPerTxCapUsd: number): Promise<InstantLimitsSnapshot>;
    getStatus(): AutoRebalancerStatus;
  };
  readonly attestationProvider?: {
    getAttestation(params: AttestationRequestParams): Promise<AttestationReport>;
  };
  readonly settlementHealthMonitor?: Pick<
    SettlementHealthMonitor,
    "getSnapshot" | "recordSuccess" | "recordFailure" | "stop"
  >;
  readonly trustProxy?: boolean;
  readonly checkCodeGlobalMissLimit?: number;
  readonly maxFillStreamsPerAccount?: number;
  readonly maxFillStreamsGlobal?: number;
  readonly maxFillStreamLifetimeMs?: number;
}

const MAX_ALLOWED_RAIL_DEPOSITS = 10_000;
const MAX_FILL_STREAMS_PER_ACCOUNT_DEFAULT = 4;
const MAX_FILL_STREAMS_GLOBAL_DEFAULT = 200;
const MAX_FILL_STREAM_LIFETIME_MS_DEFAULT = 5 * 60_000;

function railDepositKey(depositAddress: string, depositMemo?: string): string {
  const addr = depositAddress.trim();
  const memo = typeof depositMemo === "string" ? depositMemo.trim() : "";
  return `${addr}:${memo}`;
}

export interface SolverContext {
  readonly deps: SolverDependencies;
  readonly config: SolverConfig;
  readonly ledger: FloatLedger;
  readonly demoGuard: DemoGuard;
  readonly settlement: SolverDependencies["settlement"];
  readonly executors: Partial<Record<ChainId, ChainExecutor>>;
  readonly chainMutex: AsyncKeyedMutex;
  readonly attestationProvider: {
    getAttestation(params: AttestationRequestParams): Promise<AttestationReport>;
  };
  readonly buyQuotes: Map<string, StoredBuyQuote>;
  readonly sellQuotes: Map<string, StoredSellQuote>;
  readonly fillTracker: FillTracker;
  readonly rateLimiters: SolverRateLimiters;
  readonly activeStreams: Set<() => void>;
  readonly activeFillStreamsByAccount: Map<string, number>;
  activeFillStreamsGlobal: number;
  readonly maxFillStreamsPerAccount: number;
  readonly maxFillStreamsGlobal: number;
  readonly maxFillStreamLifetimeMs: number;
  readonly inviteTags: Map<string, string>;
  readonly inviteTagsPath?: string;
  railTokensCache: { readonly text: string; readonly fetchedAtMs: number } | null;
  registerRailDeposit(depositAddress: string, owner: RailDepositOwner, depositMemo?: string): void;
  isRailDepositPermitted(depositAddress: string, ownerFarAccountId: string | null, depositMemo?: string): boolean;
  isGloballyPaused(): boolean;
  resolveSession(req: IncomingMessage): ResolvedSession;
  getSanitizedSettlementHealth(): SettlementHealthSnapshot;
  buildChainAddresses(): Record<ChainId, string>;
  refreshFloats(): Promise<void>;
}

export function createSolverContext(deps: SolverDependencies): SolverContext {
  const { config, ledger, demoGuard, settlement, executors } = deps;
  const buyQuotes = new Map<string, StoredBuyQuote>();
  const sellQuotes = new Map<string, StoredSellQuote>();
  const fillTracker = new FillTracker();
  const allowedRailDeposits = new Map<string, RailDepositOwner>();
  const activeStreams = new Set<() => void>();
  const activeFillStreamsByAccount = new Map<string, number>();
  const clientIpOf = createClientIpResolver(Boolean(deps.trustProxy));
  const rateLimiters = createRateLimiters(clientIpOf, deps.checkCodeGlobalMissLimit);
  const chainMutex = deps.chainMutex ?? new AsyncKeyedMutex();
  const attestationProvider = deps.attestationProvider ?? new DstackAttestationProvider();

  const inviteTags = new Map<string, string>();
  const inviteTagsPath = config.journalDir ? join(config.journalDir, "invite-tags.json") : undefined;
  if (inviteTagsPath && config.journalDir) {
    mkdirSync(config.journalDir, { recursive: true, mode: 0o700 });
    const savedTags = readJsonSafe<Record<string, unknown>>(inviteTagsPath);
    if (savedTags && typeof savedTags === "object") {
      for (const [id, rawTag] of Object.entries(savedTags)) {
        if (typeof rawTag === "string" && rawTag.trim()) {
          inviteTags.set(id, rawTag.trim().slice(0, 60));
        }
      }
    }
  }

  const ctx: SolverContext = {
    deps,
    config,
    ledger,
    demoGuard,
    settlement,
    executors,
    chainMutex,
    attestationProvider,
    buyQuotes,
    sellQuotes,
    fillTracker,
    rateLimiters,
    activeStreams,
    activeFillStreamsByAccount,
    activeFillStreamsGlobal: 0,
    maxFillStreamsPerAccount: deps.maxFillStreamsPerAccount ?? MAX_FILL_STREAMS_PER_ACCOUNT_DEFAULT,
    maxFillStreamsGlobal: deps.maxFillStreamsGlobal ?? MAX_FILL_STREAMS_GLOBAL_DEFAULT,
    maxFillStreamLifetimeMs: deps.maxFillStreamLifetimeMs ?? MAX_FILL_STREAM_LIFETIME_MS_DEFAULT,
    inviteTags,
    inviteTagsPath,
    railTokensCache: null,

    registerRailDeposit(depositAddress: string, owner: RailDepositOwner, depositMemo?: string): void {
      const key = railDepositKey(depositAddress, depositMemo);
      const existing = allowedRailDeposits.get(key);
      if (
        existing &&
        existing.kind === "beta" &&
        owner.kind === "beta" &&
        existing.farAccountId !== owner.farAccountId
      ) {
        return;
      }
      allowedRailDeposits.set(key, owner);
      while (allowedRailDeposits.size > MAX_ALLOWED_RAIL_DEPOSITS) {
        const oldest = allowedRailDeposits.keys().next().value;
        if (oldest === undefined) break;
        allowedRailDeposits.delete(oldest);
      }
    },

    isRailDepositPermitted(depositAddress: string, ownerFarAccountId: string | null, depositMemo?: string): boolean {
      const owner = allowedRailDeposits.get(railDepositKey(depositAddress, depositMemo));
      if (!owner) return false;
      if (owner.kind === "solver") return true;
      return Boolean(ownerFarAccountId && owner.farAccountId === ownerFarAccountId.toLowerCase());
    },

    isGloballyPaused(): boolean {
      return demoGuard.isPaused() || Boolean(deps.betaAuth?.isPaused());
    },

    resolveSession(req: IncomingMessage): ResolvedSession {
      const passHeader =
        typeof req.headers["x-blindfill-pass"] === "string" ? req.headers["x-blindfill-pass"].trim() : "";
      if (passHeader) {
        const externalPass = deps.passVerifier?.verify(passHeader) ?? null;
        return { betaSession: null, demoSession: null, externalPass, invalidBetaToken: !externalPass };
      }
      const betaTokenHeader =
        typeof req.headers["x-beta-token"] === "string" ? req.headers["x-beta-token"].trim() : "";
      if (betaTokenHeader) {
        const betaSession = deps.betaAuth?.getSession(betaTokenHeader) ?? null;
        return { betaSession, demoSession: null, externalPass: null, invalidBetaToken: !betaSession };
      }
      const demoToken = typeof req.headers["x-demo-token"] === "string" ? req.headers["x-demo-token"] : undefined;
      const demoSession = demoGuard.getSession(demoToken);
      return { betaSession: null, demoSession, externalPass: null, invalidBetaToken: false };
    },

    getSanitizedSettlementHealth(): SettlementHealthSnapshot {
      const snap = deps.settlementHealthMonitor?.getSnapshot();
      if (!snap) return DEFAULT_HEALTH_SNAPSHOT;
      return {
        status: snap.status === "unavailable" ? "unavailable" : "ok",
        reason: typeof snap.reason === "string" ? snap.reason : null,
        sinceMs: typeof snap.sinceMs === "number" && Number.isFinite(snap.sinceMs) ? snap.sinceMs : null,
        lastCheckedMs:
          typeof snap.lastCheckedMs === "number" && Number.isFinite(snap.lastCheckedMs) ? snap.lastCheckedMs : null,
      };
    },

    buildChainAddresses(): Record<ChainId, string> {
      const out = {} as Record<ChainId, string>;
      for (const chain of SUPPORTED_CHAINS) {
        out[chain] = executors[chain]?.getSolverAddress() ?? "";
      }
      return out;
    },

    async refreshFloats(): Promise<void> {
      for (const chain of SUPPORTED_CHAINS) {
        const ex = executors[chain];
        if (!ex) continue;
        try {
          const bal = await ex.getFloatBalance();
          ledger.setChainFloat(chain, bal, CHAIN_DEFAULTS[chain].minFloorRaw);
        } catch (e) {
          logEvent(40, "float refresh failed", { chain, err: (e as Error).message });
        }
      }
      if (deps.autoRebalancer?.refreshInstantLimitsCache) {
        void deps.autoRebalancer.refreshInstantLimitsCache(config.betaMaxSwapUsd).catch(() => {});
      }
    },
  };

  return ctx;
}
