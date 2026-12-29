import type { FillEvent, FillStatusSnapshot, SolverFillResponse } from "@unrlzd/blindfill";

const FILL_TRACKER_TTL_MS = 15 * 60_000;
const FILL_TRACKER_MAX_ENTRIES = 2_000;

export const TERMINAL_FILL_STATES = new Set<FillEvent["state"]>(["CREDIT_SETTLED", "REFUNDED", "UNCERTAIN", "FAILED"]);

export function isFillEventTerminal(ev: FillEvent): boolean {
  if (TERMINAL_FILL_STATES.has(ev.state)) return true;
  if (ev.state === "FILLED" && ev.fill.creditStatus !== "settling") return true;
  return false;
}

export interface TrackedFillRecord {
  readonly quoteId: string;
  readonly farAccountId: string;
  readonly events: FillEvent[];
  fill?: SolverFillResponse;
  updatedAtMs: number;
  readonly subscribers: Set<(ev: FillEvent) => void>;
}

export class FillTracker {
  private readonly records = new Map<string, TrackedFillRecord>();

  get(quoteId: string): TrackedFillRecord | undefined {
    return this.records.get(quoteId);
  }

  isTerminal(rec: TrackedFillRecord): boolean {
    return rec.events.some((ev) => isFillEventTerminal(ev));
  }

  /** Returns true if this account currently has a non-terminal in-flight buy/sell or settling credit. */
  hasActiveFillForAccount(farAccountId: string): boolean {
    const norm = farAccountId.trim().toLowerCase();
    for (const rec of this.records.values()) {
      if (rec.farAccountId === norm && rec.events.length > 0 && !this.isTerminal(rec)) {
        return true;
      }
    }
    return false;
  }

  prune(nowMs = Date.now()): void {
    for (const [qid, rec] of this.records.entries()) {
      if (rec.subscribers.size === 0 && nowMs - rec.updatedAtMs > FILL_TRACKER_TTL_MS) {
        this.records.delete(qid);
      }
    }
    if (this.records.size > FILL_TRACKER_MAX_ENTRIES) {
      // First evict idle/unused quote registrations with zero events & no subscribers (defeats quote-spam DoS).
      for (const [qid, rec] of this.records.entries()) {
        if (this.records.size <= FILL_TRACKER_MAX_ENTRIES) break;
        if (rec.subscribers.size === 0 && rec.events.length === 0) {
          this.records.delete(qid);
        }
      }
      // Next evict oldest completed records with no active subscribers.
      for (const [qid, rec] of this.records.entries()) {
        if (this.records.size <= FILL_TRACKER_MAX_ENTRIES) break;
        if (rec.subscribers.size === 0 && (this.isTerminal(rec) || nowMs - rec.updatedAtMs > FILL_TRACKER_TTL_MS)) {
          this.records.delete(qid);
        }
      }
    }
  }

  register(quoteId: string, farAccountId?: string): void {
    if (!farAccountId) return;
    const nowMs = Date.now();
    this.prune(nowMs);
    if (!this.records.has(quoteId)) {
      this.records.set(quoteId, {
        quoteId,
        farAccountId: farAccountId.trim().toLowerCase(),
        events: [],
        updatedAtMs: nowMs,
        subscribers: new Set(),
      });
    }
  }

  emit(quoteId: string, ev: FillEvent, farAccountId?: string): void {
    let rec = this.records.get(quoteId);
    if (!rec) {
      if (!farAccountId) return;
      rec = {
        quoteId,
        farAccountId: farAccountId.trim().toLowerCase(),
        events: [],
        updatedAtMs: Date.now(),
        subscribers: new Set(),
      };
      this.records.set(quoteId, rec);
    }
    rec.events.push(ev);
    if (ev.state === "FILLED") {
      rec.fill = ev.fill;
    } else if (ev.state === "CREDIT_SETTLED" && rec.fill) {
      rec.fill = {
        ...rec.fill,
        creditStatus: "settled",
        creditedIntentHash: ev.creditedIntentHash,
        creditedUsd: ev.creditedUsd,
      };
    }
    rec.updatedAtMs = Date.now();
    for (const fn of [...rec.subscribers]) {
      try {
        fn(ev);
      } catch {
        // Ignore individual listener write failures
      }
    }
  }

  emitTerminalIfMissing(quoteId: string, ev: FillEvent, farAccountId?: string): void {
    const rec = this.records.get(quoteId);
    if (rec && this.isTerminal(rec)) return;
    this.emit(quoteId, ev, farAccountId);
  }

  toSnapshot(rec: TrackedFillRecord): FillStatusSnapshot {
    const last = rec.events[rec.events.length - 1];
    return {
      quoteId: rec.quoteId,
      state: last?.state ?? "INTENT_SUBMITTED",
      events: rec.events,
      ...(rec.fill ? { fill: rec.fill } : {}),
      updatedAtMs: rec.updatedAtMs,
    };
  }
}
