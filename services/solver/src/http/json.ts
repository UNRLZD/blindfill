import type { IncomingMessage, ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { gzipSync } from "node:zlib";

const GZIP_MIN_BYTES = 1024;

export async function readBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const ch of req) {
    const buf = typeof ch === "string" ? Buffer.from(ch) : (ch as Buffer);
    total += buf.length;
    if (total > 262_144) throw new Error("Payload too large");
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return (text ? JSON.parse(text) : {}) as T;
}

export function acceptsGzip(header: string | string[] | undefined): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(",") : header;
  for (const part of raw.split(",")) {
    const [encRaw, ...params] = part.trim().toLowerCase().split(";");
    if (encRaw?.trim() !== "gzip") continue;
    let q = 1;
    for (const p of params) {
      const m = /^q\s*=\s*([0-9.]+)$/.exec(p.trim());
      if (m) q = Number(m[1]);
    }
    if (q > 0) return true;
  }
  return false;
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  corsOrigin?: string,
  acceptEncoding: string | string[] | undefined = res.req?.headers["accept-encoding"],
): void {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "cache-control": "no-store",
  };
  const varyParts: string[] = [];
  if (corsOrigin) {
    headers["access-control-allow-origin"] = corsOrigin;
    headers["access-control-allow-headers"] =
      "content-type, authorization, x-demo-token, x-beta-token, x-admin-token, x-blindfill-pass";
    headers["access-control-allow-methods"] = "GET, POST, OPTIONS";
    if (corsOrigin !== "*") {
      varyParts.push("Origin");
    }
  }
  if (status === 204) {
    if (varyParts.length > 0) headers["vary"] = varyParts.join(", ");
    res.writeHead(status, headers);
    res.end();
    return;
  }
  const raw = Buffer.from(JSON.stringify(body), "utf8");
  let payload: Buffer = raw;
  if (raw.length >= GZIP_MIN_BYTES) {
    varyParts.push("Accept-Encoding");
    if (acceptsGzip(acceptEncoding)) {
      payload = gzipSync(raw);
      headers["content-encoding"] = "gzip";
    }
  }
  if (varyParts.length > 0) {
    headers["vary"] = varyParts.join(", ");
  }
  headers["content-length"] = String(payload.length);
  res.writeHead(status, headers);
  res.end(payload);
}

export function isValidAdminToken(req: IncomingMessage, founderAdminToken: string | undefined): boolean {
  if (!founderAdminToken) return false;
  const tokenHeader = typeof req.headers["x-admin-token"] === "string" ? req.headers["x-admin-token"] : "";
  const givenBuf = Buffer.from(tokenHeader, "utf8");
  const expectedBuf = Buffer.from(founderAdminToken, "utf8");
  return givenBuf.length === expectedBuf.length && timingSafeEqual(givenBuf, expectedBuf);
}

export function logEvent(level: number, msg: string, fields: Record<string, unknown> = {}): void {
  // Never log secrets or userFarId <-> recipientW mappings
  console.log(JSON.stringify({ t: new Date().toISOString(), level, svc: "blindfill-solver", msg, ...fields }));
}

export function normalizeIp(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.toLowerCase().startsWith("::ffff:")) {
    return trimmed.slice(7);
  }
  return trimmed;
}

export function isPrivateOrLoopbackIp(raw: string): boolean {
  const ip = normalizeIp(raw).toLowerCase();
  if (!ip || ip === "::1" || ip === "localhost") return true;
  if (ip.startsWith("127.") || ip.startsWith("10.") || ip.startsWith("192.168.")) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe80:")) return true;
  return false;
}

export function createClientIpResolver(trustProxy: boolean): (req: IncomingMessage) => string {
  return (req: IncomingMessage): string => {
    const remote = normalizeIp(req.socket.remoteAddress ?? "");
    if (trustProxy) {
      const cfIp =
        typeof req.headers["cf-connecting-ip"] === "string" ? normalizeIp(req.headers["cf-connecting-ip"]) : "";
      if (cfIp) return cfIp;
      const xff = typeof req.headers["x-forwarded-for"] === "string" ? req.headers["x-forwarded-for"] : "";
      if (xff) {
        const parts = xff
          .split(",")
          .map((p) => normalizeIp(p))
          .filter(Boolean);
        for (let i = parts.length - 1; i >= 0; i--) {
          if (!isPrivateOrLoopbackIp(parts[i]!)) return parts[i]!;
        }
        if (parts.length > 0) return parts[parts.length - 1]!;
      }
    }
    return remote || "unknown";
  };
}

/**
 * Permanent non-credentialed CORS policy:
 * - If allowOrigins includes "*", return "*" so new domains & preview deployments NEVER rotate enclave composeHash.
 * - Otherwise match explicit allowlist (and localhost only outside production).
 */
export function createCorsResolver(allowOrigins: readonly string[], isProduction: boolean): (req: IncomingMessage) => string | undefined {
  const allowWildcard = allowOrigins.includes("*");
  return (req: IncomingMessage): string | undefined => {
    const origin = req.headers.origin;
    if (!origin) return undefined;
    if (allowWildcard) return "*";
    if (allowOrigins.includes(origin)) return origin;
    if (!isProduction && (origin.startsWith("http://localhost:") || origin.startsWith("http://127.0.0.1:"))) {
      return origin;
    }
    return undefined;
  };
}
