import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export interface LogoProxyResult {
  readonly contentType: string;
  readonly body: Buffer;
}

export interface LogoProxyOptions {
  readonly fetchFn?: typeof fetch;
  readonly lookupFn?: (hostname: string) => Promise<readonly { readonly address: string; readonly family: number }[]>;
}

const MAX_LOGO_BYTES = 512 * 1024; // 512 KB hard cap
const LOGO_CACHE_TTL_MS = 3_600_000; // 1 hour
const LOGO_CACHE_MAX_ENTRIES = 100;
const MAX_REDIRECTS = 2;

interface CachedLogo {
  readonly contentType: string;
  readonly body: Buffer;
  readonly at: number;
}

const logoCache = new Map<string, CachedLogo>();

/** Exposed strictly for unit tests to isolate logo proxy LRU cache. */
export function resetLogoProxyCache(): void {
  logoCache.clear();
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Tailscale)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 192 && b === 0) return true; // 192.0.0.0/16 (IETF / TEST-NET-1)
  if (a >= 224) return true; // multicast / reserved
  return false;
}

export function isPrivateOrReservedIp(ipRaw: string): boolean {
  const ip = ipRaw.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const version = isIP(ip);
  if (version === 4) return isPrivateIpv4(ip);
  if (version === 6) {
    if (ip === "::" || ip === "::1") return true;
    // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
    const v4MappedDotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
    if (v4MappedDotted) return isPrivateIpv4(v4MappedDotted[1]!);
    const v4MappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
    if (v4MappedHex) {
      const hi = parseInt(v4MappedHex[1]!, 16);
      const lo = parseInt(v4MappedHex[2]!, 16);
      return isPrivateIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
    }
    const firstHextet = parseInt(ip.split(":")[0] || "0", 16);
    if ((firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((firstHextet & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((firstHextet & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  return true;
}

function isNumericIpTrick(host: string): boolean {
  // Reject integer/hex/octal IPv4 encodings (e.g. 2130706433, 0x7f000001, 0177.0.0.1)
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true;
  if (/^[\d.xXa-fA-F]+$/.test(host) && host.includes(".") && host.split(".").every((p) => /^(0x[0-9a-f]+|\d+)$/i.test(p))) {
    return true;
  }
  return false;
}

export function validateLogoUrlSyntax(rawUrl: string | null | undefined): URL {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed || trimmed.length > 2048) {
    throw new Error("Logo URL is required");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid logo URL");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Logo proxy permits https: URLs only");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Logo URL must not contain credentials");
  }
  if (parsed.port && parsed.port !== "443") {
    throw new Error("Logo proxy permits default HTTPS port 443 only");
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const unbracketed = host.replace(/^\[|\]$/g, "");
  if (
    !unbracketed ||
    unbracketed === "localhost" ||
    unbracketed.endsWith(".localhost") ||
    unbracketed.endsWith(".local") ||
    unbracketed.endsWith(".internal") ||
    unbracketed.endsWith(".home.arpa") ||
    isIP(unbracketed) !== 0 ||
    isNumericIpTrick(unbracketed)
  ) {
    throw new Error("Logo proxy blocked non-public or IP-literal host");
  }
  return parsed;
}

async function assertPublicHostDns(
  hostname: string,
  lookupFn: (host: string) => Promise<readonly { readonly address: string; readonly family: number }[]>,
): Promise<void> {
  let addrs: readonly { readonly address: string; readonly family: number }[];
  try {
    addrs = await lookupFn(hostname);
  } catch {
    throw new Error("Logo proxy rejected target URL");
  }
  if (!addrs.length) throw new Error("Logo proxy rejected target URL");
  for (const rec of addrs) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error("Logo proxy rejected target URL");
    }
  }
}

async function readBodyCapped(resp: Response, maxBytes: number): Promise<Buffer> {
  const cl = resp.headers.get("content-length");
  if (cl && /^\d+$/.test(cl.trim()) && Number(cl.trim()) > maxBytes) {
    await resp.body?.cancel().catch(() => {});
    throw new Error("Logo exceeds size limit");
  }
  if (!resp.body) {
    const ab = await resp.arrayBuffer();
    if (ab.byteLength > maxBytes) throw new Error("Logo exceeds size limit");
    return Buffer.from(ab);
  }
  const reader = resp.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error("Logo exceeds size limit");
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

function getCachedLogo(key: string): LogoProxyResult | null {
  const hit = logoCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at >= LOGO_CACHE_TTL_MS) {
    logoCache.delete(key);
    return null;
  }
  // Touch for LRU ordering
  logoCache.delete(key);
  logoCache.set(key, hit);
  return { contentType: hit.contentType, body: hit.body };
}

function putCachedLogo(key: string, result: LogoProxyResult): void {
  if (logoCache.size >= LOGO_CACHE_MAX_ENTRIES) {
    const lruKey = logoCache.keys().next().value;
    if (lruKey !== undefined) logoCache.delete(lruKey);
  }
  logoCache.set(key, { ...result, at: Date.now() });
}

export async function fetchProxiedLogo(rawUrl: string | null | undefined, opts: LogoProxyOptions = {}): Promise<LogoProxyResult> {
  let currentUrl = validateLogoUrlSyntax(rawUrl);
  const cacheKey = currentUrl.toString();
  const cached = getCachedLogo(cacheKey);
  if (cached) return cached;

  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const lookupFn = opts.lookupFn ?? ((host: string) => lookup(host, { all: true }));

  let resp: Response | null = null;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicHostDns(currentUrl.hostname, lookupFn);
    resp = await fetchFn(currentUrl.toString(), {
      method: "GET",
      redirect: "manual",
      headers: { accept: "image/*" },
      signal: AbortSignal.timeout(6_000),
    });
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get("location");
      await resp.body?.cancel().catch(() => {});
      if (!loc || hop === MAX_REDIRECTS) {
        throw new Error("Logo proxy rejected target URL");
      }
      currentUrl = validateLogoUrlSyntax(new URL(loc, currentUrl).toString());
      continue;
    }
    break;
  }

  if (!resp || !resp.ok) {
    await resp?.body?.cancel().catch(() => {});
    throw new Error("Logo fetch failed");
  }
  const ct = (resp.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (!ct.startsWith("image/")) {
    await resp.body?.cancel().catch(() => {});
    throw new Error("Logo proxy rejected non-image response");
  }

  const body = await readBodyCapped(resp, MAX_LOGO_BYTES);
  if (body.byteLength === 0) {
    throw new Error("Logo fetch failed");
  }
  const result: LogoProxyResult = { contentType: ct, body };
  putCachedLogo(cacheKey, result);
  return result;
}
