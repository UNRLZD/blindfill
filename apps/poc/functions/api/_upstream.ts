/**
 * Shared edge-side caching and per-host HTTP 429 exponential backoff for Cloudflare Pages Functions.
 * Leading underscore keeps Cloudflare Pages from exposing this module as a public route.
 */

const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 5 * 60_000;
const DEFAULT_MAX_CACHE_ENTRIES = 250;

interface CacheEntry {
  value: unknown;
  freshUntilMs: number;
  staleUntilMs: number;
}

interface HostBackoff {
  untilMs: number;
  strikes: number;
}

const memCache = new Map<string, CacheEntry>();
const hostBackoffs = new Map<string, HostBackoff>();

export interface UpstreamFetchOptions {
  readonly headers?: Record<string, string>;
  readonly timeoutMs?: number;
  readonly ttlMs?: number;
  readonly staleTtlMs?: number;
  readonly nowMs?: number;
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
  if (Number.isFinite(dateMs) && dateMs > nowMs) {
    return Math.min(MAX_BACKOFF_MS, Math.max(1_000, dateMs - nowMs));
  }
  return null;
}

function pruneCache() {
  while (memCache.size > DEFAULT_MAX_CACHE_ENTRIES) {
    const first = memCache.keys().next().value;
    if (first === undefined) break;
    memCache.delete(first);
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return "unknown";
  }
}

export function isHostInBackoff(url: string, nowMs = Date.now()): boolean {
  const cur = hostBackoffs.get(hostOf(url));
  return Boolean(cur && cur.untilMs > nowMs);
}

export function recordHost429(url: string, retryAfterHeader?: string | null, nowMs = Date.now()): number {
  const host = hostOf(url);
  const prev = hostBackoffs.get(host);
  const active = prev !== undefined && nowMs < prev.untilMs;
  const strikes = active ? prev.strikes : Math.min(6, (prev?.strikes ?? 0) + 1);
  const expMs = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.max(0, strikes - 1));
  const waitMs = Math.min(MAX_BACKOFF_MS, Math.max(expMs, parseRetryAfterMs(retryAfterHeader, nowMs) ?? 0));
  const untilMs = Math.max(active ? prev.untilMs : 0, nowMs + waitMs);
  hostBackoffs.set(host, { untilMs, strikes });
  return untilMs - nowMs;
}

export async function fetchUpstreamJson<T>(
  url: string,
  opts?: UpstreamFetchOptions,
): Promise<{ data: T | null; status: number; fromCache: boolean; rateLimited: boolean }> {
  const nowMs = opts?.nowMs ?? Date.now();
  const ttlMs = opts?.ttlMs ?? 30_000;
  const staleTtlMs = opts?.staleTtlMs ?? 5 * 60_000;
  const timeoutMs = opts?.timeoutMs ?? 4_500;
  const host = hostOf(url);

  const cached = memCache.get(url);
  if (cached && cached.freshUntilMs > nowMs) {
    return { data: cached.value as T, status: 200, fromCache: true, rateLimited: false };
  }

  const backoff = hostBackoffs.get(host);
  if (backoff && backoff.untilMs > nowMs) {
    const stale = cached && cached.staleUntilMs > nowMs ? (cached.value as T) : null;
    return { data: stale, status: 429, fromCache: Boolean(stale), rateLimited: true };
  }

  try {
    const r = await fetch(url, {
      headers: { accept: "application/json", ...opts?.headers },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (r.status === 429) {
      recordHost429(url, r.headers.get("retry-after"), nowMs);
      const stale = cached && cached.staleUntilMs > nowMs ? (cached.value as T) : null;
      return { data: stale, status: 429, fromCache: Boolean(stale), rateLimited: true };
    }
    if (!r.ok) {
      const stale = cached && cached.staleUntilMs > nowMs ? (cached.value as T) : null;
      return { data: stale, status: r.status, fromCache: Boolean(stale), rateLimited: false };
    }
    if (!isHostInBackoff(url, nowMs)) {
      hostBackoffs.delete(host);
    }
    const data = (await r.json()) as T;
    if (ttlMs > 0 || staleTtlMs > 0) {
      memCache.set(url, {
        value: data,
        freshUntilMs: nowMs + ttlMs,
        staleUntilMs: nowMs + Math.max(ttlMs, staleTtlMs),
      });
      pruneCache();
    }
    return { data, status: 200, fromCache: false, rateLimited: false };
  } catch {
    const stale = cached && cached.staleUntilMs > nowMs ? (cached.value as T) : null;
    return { data: stale, status: 0, fromCache: Boolean(stale), rateLimited: false };
  }
}

export async function readEdgeCache(keyUrl: string): Promise<Response | null> {
  const cacheStorage = (globalThis as { caches?: { default?: Cache } }).caches?.default;
  if (!cacheStorage) return null;
  try {
    const hit = await cacheStorage.match(new Request(keyUrl, { method: "GET" }));
    return hit ?? null;
  } catch {
    // Cache API may be unavailable in local dev or non-Cloudflare runtimes
    return null;
  }
}

export async function writeEdgeCache(keyUrl: string, res: Response): Promise<void> {
  const cacheStorage = (globalThis as { caches?: { default?: Cache } }).caches?.default;
  if (!cacheStorage) return;
  try {
    await cacheStorage.put(new Request(keyUrl, { method: "GET" }), res.clone());
  } catch {
    // Cache API may reject writes in local dev or non-Cloudflare runtimes
  }
}

export function jsonResponse(body: unknown, cacheControl: string, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": cacheControl,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    },
  });
}

export function resetUpstreamStateForTests(): void {
  memCache.clear();
  hostBackoffs.clear();
}
