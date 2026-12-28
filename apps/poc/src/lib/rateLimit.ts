/**
 * Lightweight per-key HTTP 429 exponential backoff circuit breaker so idle browser tabs
 * and edge functions stop hammering rate-limited APIs.
 */

const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 5 * 60_000;

interface BackoffState {
  untilMs: number;
  strikes: number;
}

export function parseRetryAfterMs(header: string | null | undefined, nowMs = Date.now()): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(MAX_BACKOFF_MS, Math.max(1_000, Math.round(secs * 1_000)));
    }
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - nowMs;
    if (delta > 0) return Math.min(MAX_BACKOFF_MS, Math.max(1_000, delta));
  }
  return null;
}

export function createBackoffTracker(opts?: {
  readonly baseMs?: number;
  readonly maxMs?: number;
  readonly maxEntries?: number;
}) {
  const baseMs = opts?.baseMs ?? BASE_BACKOFF_MS;
  const maxMs = opts?.maxMs ?? MAX_BACKOFF_MS;
  const maxEntries = opts?.maxEntries ?? 64;
  const state = new Map<string, BackoffState>();

  function prune() {
    while (state.size > maxEntries) {
      const first = state.keys().next().value;
      if (first === undefined) break;
      state.delete(first);
    }
  }

  return {
    isBlocked(key: string, nowMs = Date.now()): boolean {
      const cur = state.get(key);
      return Boolean(cur && cur.untilMs > nowMs);
    },
    remainingMs(key: string, nowMs = Date.now()): number {
      const cur = state.get(key);
      return cur && cur.untilMs > nowMs ? cur.untilMs - nowMs : 0;
    },
    record429(key: string, retryAfterHeader?: string | null, nowMs = Date.now()): number {
      const prev = state.get(key);
      const active = prev !== undefined && nowMs < prev.untilMs;
      const strikes = active ? prev.strikes : Math.min(6, (prev?.strikes ?? 0) + 1);
      const expMs = Math.min(maxMs, baseMs * 2 ** Math.max(0, strikes - 1));
      const headerMs = parseRetryAfterMs(retryAfterHeader, nowMs);
      const waitMs = Math.min(maxMs, Math.max(expMs, headerMs ?? 0));
      const untilMs = Math.max(active ? prev.untilMs : 0, nowMs + waitMs);
      state.set(key, { untilMs, strikes });
      prune();
      return untilMs - nowMs;
    },
    recordSuccess(key: string, nowMs = Date.now()): void {
      if (!this.isBlocked(key, nowMs)) {
        state.delete(key);
      }
    },
    clear(): void {
      state.clear();
    },
  };
}
