import { isUpstreamSettlementUnavailable, SETTLEMENT_HEALTH_REASON } from "../errors.js";

export type SettlementHealthStatus = "ok" | "unavailable";

export interface SettlementHealthSnapshot {
  readonly status: SettlementHealthStatus;
  readonly reason: string | null;
  readonly sinceMs: number | null;
  readonly lastCheckedMs: number | null;
}

export interface SettlementProbeResponse {
  readonly status: number;
  readonly bodyText?: string;
}

export interface SettlementHealthMonitorOptions {
  readonly apiKey?: string;
  readonly oneClickBaseUrl?: string;
  readonly farUsdcAssetId: string;
  readonly solverFarId: string;
  /** Poll cadence while healthy (default 60_000 ms). */
  readonly okIntervalMs?: number;
  /** Faster recovery poll cadence while unavailable (default 30_000 ms). */
  readonly unavailableIntervalMs?: number;
  /** Consecutive failure threshold before flipping to unavailable (default 2). */
  readonly failureThreshold?: number;
  /** Request timeout for default dry-quote probe (default 12_000 ms). */
  readonly timeoutMs?: number;
  readonly fetchFn?: typeof fetch;
  /** Injectable deterministic probe for unit tests (overrides default HTTP dry-quote). */
  readonly probeFn?: () => Promise<SettlementProbeResponse>;
  readonly nowFn?: () => number;
}

export const DEFAULT_HEALTH_SNAPSHOT: SettlementHealthSnapshot = Object.freeze({
  status: "ok",
  reason: null,
  sinceMs: null,
  lastCheckedMs: null,
});

/**
 * Native standalone NEAR Intents settlement availability monitor.
 *
 * Strictly advisory & fail-open:
 * - Polls a $0 dry CONFIDENTIAL_INTENTS quote every 60s when healthy, 30s when unavailable.
 * - Uses 2-strike debounce (HTTP 429 rate-limits are NEVER counted as strikes).
 * - Recovers on 1 successful dry-quote poll OR 1 live user settlement success (`recordSuccess()`).
 * - Live traffic fast-path (`recordFailure(err)`) surfaces outages faster than the poll cadence.
 */
export class SettlementHealthMonitor {
  private readonly apiKey: string;
  private readonly oneClickBaseUrl: string;
  private readonly farUsdcAssetId: string;
  private readonly solverFarId: string;
  private readonly okIntervalMs: number;
  private readonly unavailableIntervalMs: number;
  private readonly failureThreshold: number;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly probeFn?: () => Promise<SettlementProbeResponse>;
  private readonly nowFn: () => number;

  private status: SettlementHealthStatus = "ok";
  private reason: string | null = null;
  private sinceMs: number | null = null;
  private lastCheckedMs: number | null = null;
  private consecutiveFailures = 0;

  private running = false;
  private inFlight = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: SettlementHealthMonitorOptions) {
    this.apiKey = opts.apiKey ?? "";
    this.oneClickBaseUrl = (opts.oneClickBaseUrl ?? "https://1click.chaindefuser.com").replace(/\/$/, "");
    this.farUsdcAssetId = opts.farUsdcAssetId;
    this.solverFarId = opts.solverFarId;
    this.okIntervalMs = Math.max(10, opts.okIntervalMs ?? 60_000);
    this.unavailableIntervalMs = Math.max(10, opts.unavailableIntervalMs ?? 30_000);
    this.failureThreshold = Math.max(1, opts.failureThreshold ?? 2);
    this.timeoutMs = Math.max(500, opts.timeoutMs ?? 12_000);
    this.fetchFn = opts.fetchFn ?? fetch.bind(globalThis);
    this.probeFn = opts.probeFn;
    this.nowFn = opts.nowFn ?? Date.now;
  }

  /** Returns strictly sanitized status fields (zero secrets, URLs, or correlationIds). */
  getSnapshot(): SettlementHealthSnapshot {
    return {
      status: this.status,
      reason: this.reason,
      sinceMs: this.sinceMs,
      lastCheckedMs: this.lastCheckedMs,
    };
  }

  /** 1-hit recovery: immediately clears strikes and marks settlement healthy. */
  recordSuccess(): SettlementHealthSnapshot {
    const now = this.nowFn();
    this.consecutiveFailures = 0;
    this.status = "ok";
    this.reason = null;
    this.sinceMs = null;
    this.lastCheckedMs = now;
    return this.getSnapshot();
  }

  /**
   * Live traffic fast-path: increments strikes ONLY when `err` indicates upstream
   * settlement unavailability (HTTP 5xx/521, HTML error page, network/timeout error,
   * or "Quoting for this pair is not available"). NEVER counts HTTP 429 rate-limits.
   */
  recordFailure(err: unknown, httpStatus?: number): SettlementHealthSnapshot {
    const now = this.nowFn();
    if (!isUpstreamSettlementUnavailable(err, httpStatus)) {
      return this.getSnapshot();
    }
    this.lastCheckedMs = now;
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.failureThreshold) {
      if (this.status !== "unavailable") {
        this.status = "unavailable";
        this.reason = SETTLEMENT_HEALTH_REASON;
        this.sinceMs = now;
      }
    }
    return this.getSnapshot();
  }

  private async runDefaultProbe(): Promise<SettlementProbeResponse> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    // Use a distinct valid 64-char hex account for refundTo so refundTo !== recipient
    const probeRefundTo =
      this.solverFarId.toLowerCase() === "11".repeat(32) ? "22".repeat(32) : "11".repeat(32);
    const res = await this.fetchFn(`${this.oneClickBaseUrl}/v0/quote`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        dry: true,
        swapType: "EXACT_INPUT",
        slippageTolerance: 100,
        originAsset: this.farUsdcAssetId,
        depositType: "CONFIDENTIAL_INTENTS",
        destinationAsset: this.farUsdcAssetId,
        amount: "1000000",
        refundTo: probeRefundTo,
        refundType: "CONFIDENTIAL_INTENTS",
        recipient: this.solverFarId,
        recipientType: "CONFIDENTIAL_INTENTS",
        deadline: new Date(this.nowFn() + 10 * 60_000).toISOString(),
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const bodyText = res.ok ? "" : await res.text().catch(() => "");
    return { status: res.status, bodyText };
  }

  /** Runs a single $0 dry-quote probe and updates debounced health state. */
  async checkNow(): Promise<SettlementHealthSnapshot> {
    if (this.inFlight) return this.getSnapshot();
    this.inFlight = true;
    try {
      const result = this.probeFn ? await this.probeFn() : await this.runDefaultProbe();
      if (result.status >= 200 && result.status < 300) {
        return this.recordSuccess();
      }
      // HTTP 429 rate-limit is NEVER counted as a settlement outage strike
      if (result.status === 429) {
        this.lastCheckedMs = this.nowFn();
        return this.getSnapshot();
      }
      if (isUpstreamSettlementUnavailable(result.bodyText ?? "", result.status)) {
        return this.recordFailure(result.bodyText ?? `HTTP ${result.status}`, result.status);
      }
      // Fail-open on unrelated non-outage statuses (e.g. unexpected 401/403)
      this.lastCheckedMs = this.nowFn();
      return this.getSnapshot();
    } catch (err) {
      // Network/timeout/abort error thrown by fetch or probeFn (still respects 429 exclusion)
      const errMsg = err instanceof Error ? `${err.name}: ${err.message}` : String(err ?? "");
      if (/\b429\b|too many requests|rate[\s-]?limit/i.test(errMsg)) {
        this.lastCheckedMs = this.nowFn();
        return this.getSnapshot();
      }
      // Any thrown network/timeout/probe error counts as a strike
      const now = this.nowFn();
      this.lastCheckedMs = now;
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= this.failureThreshold && this.status !== "unavailable") {
        this.status = "unavailable";
        this.reason = SETTLEMENT_HEALTH_REASON;
        this.sinceMs = now;
      }
      return this.getSnapshot();
    } finally {
      this.inFlight = false;
    }
  }

  private scheduleNext(): void {
    if (!this.running) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const delayMs = this.status === "unavailable" ? this.unavailableIntervalMs : this.okIntervalMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.running) return;
      void this.checkNow().finally(() => {
        this.scheduleNext();
      });
    }, delayMs);
    this.timer.unref();
  }

  /** Starts periodic advisory polling (runs one non-blocking probe immediately, then schedules next). */
  start(): void {
    if (this.running) return;
    this.running = true;
    void this.checkNow().finally(() => {
      this.scheduleNext();
    });
  }

  /** Stops polling and cleans up any active timer. Safe to call multiple times. */
  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
