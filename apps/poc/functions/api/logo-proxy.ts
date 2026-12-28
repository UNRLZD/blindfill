const ALLOWED_LOGO_CONTENT_TYPE_RE = /^image\/(?:png|jpeg|webp|gif|avif)(?:\s*;|$)/i;
const MAX_LOGO_BYTES = 512 * 1024;

const ALLOWED_CDN_HOSTS: ReadonlySet<string> = new Set([
  "static.four.meme",
  "images.four.meme",
  "cdn.dexscreener.com",
  "dd.dexscreener.com",
  "coin-images.coingecko.com",
  "assets.coingecko.com",
  "assets.geckoterminal.com",
  "r2.flap.sh",
  "flap.sh",
  "tokens.pancakeswap.finance",
  "assets-cdn.trustwallet.com",
  "raw.githubusercontent.com",
  "s2.coinmarketcap.com",
  "ipfs.io",
  "arweave.net",
  "wsrv.nl",
  "metadata.jup.ag",
  "static.jup.ag",
  "cdn.jsdelivr.net",
  "assets.ref.finance",
  "img.rhea.finance",
]);

function errRes(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    },
  });
}

export async function onRequest(context: { readonly request: Request }): Promise<Response> {
  if (context.request.method.toUpperCase() !== "GET") {
    return errRes(405, "Method not allowed");
  }
  const reqUrl = new URL(context.request.url);
  const rawTarget = reqUrl.searchParams.get("url")?.trim() ?? "";
  let parsed: URL;
  try {
    parsed = new URL(rawTarget);
  } catch {
    return errRes(400, "Invalid logo URL");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    (parsed.port && parsed.port !== "443") ||
    !ALLOWED_CDN_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    return errRes(403, "Logo host not allowlisted");
  }

  try {
    const imgRes = await fetch(parsed.toString(), {
      redirect: "manual",
      headers: { accept: "image/png,image/webp,image/jpeg,image/gif,*/*;q=0.5" },
      signal: AbortSignal.timeout(6_000),
    });
    if (imgRes.status >= 300 && imgRes.status < 400) return errRes(502, "Unexpected logo redirect");
    if (!imgRes.ok) return errRes(502, "Logo upstream error");
    const ct = imgRes.headers.get("content-type") ?? "";
    if (!ALLOWED_LOGO_CONTENT_TYPE_RE.test(ct)) return errRes(502, "Unsupported image content type");
    const declaredLen = imgRes.headers.get("content-length");
    if (declaredLen !== null) {
      const n = Number(declaredLen);
      if (!Number.isFinite(n) || n <= 0 || n > MAX_LOGO_BYTES) return errRes(502, "Logo size out of bounds");
    }
    const buf = await imgRes.arrayBuffer();
    if (buf.byteLength === 0 || buf.byteLength > MAX_LOGO_BYTES) return errRes(502, "Logo size out of bounds");
    return new Response(buf, {
      status: 200,
      headers: {
        "content-type": ct,
        "cache-control": "public, max-age=86400, immutable",
        "access-control-allow-origin": "*",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
      },
    });
  } catch {
    return errRes(502, "Logo CDN unreachable");
  }
}
