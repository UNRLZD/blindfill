import { redactRpcUrl } from "./executors/near.js";

export type SolverErrorStage = "vault" | "solver" | "dex" | "wallet" | "auth";

export type SolverErrorCode =
  | "SETTLEMENT_UNAVAILABLE"
  | "SETTLEMENT_PENDING"
  | "CREDIT_PENDING"
  | "INSUFFICIENT_BALANCE"
  | "INSUFFICIENT_TOKEN_BALANCE"
  | "INVALID_INVITE"
  | "DEMO_AUTH_REQUIRED"
  | "DEMO_PAUSED"
  | "DEMO_SWAP_CAP"
  | "DEMO_RATE_LIMIT"
  | "WITHDRAW_LOCKED"
  | "DEX_ROUTE_UNAVAILABLE"
  | "FLOAT_REBALANCING"
  | "CHAIN_TIMEOUT"
  | "QUOTE_EXPIRED"
  | "MIN_SELL_SIZE"
  | "SOLVER_ERROR";

export interface ClassifiedSolverError {
  readonly message: string;
  readonly code: SolverErrorCode;
  readonly stage: SolverErrorStage;
}

export class SolverClassifiedError extends Error {
  readonly code: SolverErrorCode;
  readonly stage: SolverErrorStage;

  constructor(message: string, code: SolverErrorCode, stage: SolverErrorStage) {
    super(message);
    this.name = "SolverClassifiedError";
    this.code = code;
    this.stage = stage;
  }
}

export const SETTLEMENT_UNAVAILABLE_MESSAGE =
  "NEAR Intents private settlement is temporarily unavailable. No funds were moved — please try again shortly.";

export const SETTLEMENT_HEALTH_REASON =
  "NEAR Intents private settlement is temporarily unavailable.";

export const DEX_PROVIDER_UNAVAILABLE_MESSAGE =
  "DEX routing or network provider is temporarily unavailable. Check your positions before retrying.";

/**
 * Redacts credentials, API keys, bearer tokens, and RPC query secrets from any error value.
 */
export function redactErrorText(err: unknown, targetUrl?: string): string {
  let msg = err instanceof Error ? err.message : String(err ?? "");
  if (targetUrl && msg.includes(targetUrl)) {
    msg = msg.split(targetUrl).join(redactRpcUrl(targetUrl));
  }
  return msg
    .replace(/(https?:\/\/)[^/@\s]+@/gi, "$1")
    .replace(/([?&](?:api[-_]?key|apikey|d?key|token|access[-_]?token|secret)=)[^&\s)'"]+/gi, "$1[REDACTED]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]");
}

const HTTP_429_RE = /\b(?:HTTP\s+|\(|status\s*=?\s*)429\b|\btoo many requests\b|\brate[\s-]?limit/i;
const UPSTREAM_5XX_RE = /\b(?:HTTP\s+|\(|status\s*=?\s*)(?:500|502|503|504|520|521|522|523|524)\b/i;
const HTML_DOC_RE = /<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>]|<\/title>/i;
const CLOUDFLARE_DOWN_RE = /\b(?:cloudflare|web server is down|origin is unreachable|bad gateway|service unavailable|gateway time-?out)\b/i;
const QUOTING_UNAVAILABLE_RE = /quoting for this pair is not available/i;
const ONECLICK_CONTEXT_RE = /1click|intents\.far|private payment|private credit|generate-intent|submit-intent|deposit quote|withdraw quote|balance query/i;
const NETWORK_ERR_RE = /\b(?:ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ECONNRESET|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)\b|fetch failed|network error|timed?\s*out|AbortError|TimeoutError/i;

/** Returns true when a response body is an HTML error page or Cloudflare outage page. */
export function isHtmlOrCloudflareBody(text: string): boolean {
  return HTML_DOC_RE.test(text) || CLOUDFLARE_DOWN_RE.test(text);
}

/**
 * Returns true strictly when an upstream NEAR Intents / 1Click call failed due to
 * settlement unavailability (HTTP 5xx/521/503, HTML error page, network/timeout error,
 * or HTTP 400 "Quoting for this pair is not available").
 *
 * When `httpStatus` is omitted (thrown Error), requires explicit `Quoting for this pair is not available`
 * OR NEAR Intents / 1Click context alongside 5xx / HTML / Cloudflare / network failure so DEX/RPC
 * outages and 400 user-input validation errors (e.g. "Amount is too low") never false-positive.
 *
 * NEVER returns true for HTTP 429 rate-limit responses.
 */
export function isUpstreamSettlementUnavailable(
  errOrText: unknown,
  httpStatus?: number,
): boolean {
  if (httpStatus === 429) return false;
  const raw = errOrText instanceof Error ? `${errOrText.name}: ${errOrText.message}` : String(errOrText ?? "");
  if (HTTP_429_RE.test(raw) && !HTML_DOC_RE.test(raw)) return false;

  if (typeof httpStatus === "number") {
    if (httpStatus >= 500 && httpStatus <= 599) return true;
    if (httpStatus === 400 && QUOTING_UNAVAILABLE_RE.test(raw)) return true;
    if (isHtmlOrCloudflareBody(raw)) return true;
    return false;
  }

  if (QUOTING_UNAVAILABLE_RE.test(raw)) return true;
  if (
    ONECLICK_CONTEXT_RE.test(raw) &&
    (UPSTREAM_5XX_RE.test(raw) || isHtmlOrCloudflareBody(raw) || NETWORK_ERR_RE.test(raw))
  ) {
    return true;
  }
  return false;
}

function stripRawMarkupAndJson(input: string): string {
  let out = input
    // Strip JS stack trace lines
    .replace(/\r?\n\s+at\s+[\s\S]*$/g, "")
    // Strip HTML documents/tags
    .replace(/<!doctype[\s\S]*?>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ");

  // Extract clean message from embedded JSON blobs if present, otherwise remove raw `{...}` JSON objects
  const firstBrace = out.indexOf("{");
  if (firstBrace !== -1) {
    const prefix = out.slice(0, firstBrace).trim();
    const tail = out.slice(firstBrace);
    let extracted = "";
    try {
      const parsed = JSON.parse(tail) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") {
        if (typeof parsed.message === "string" && parsed.message.trim()) {
          extracted = parsed.message.trim();
        } else if (typeof parsed.error === "string" && parsed.error.trim()) {
          extracted = parsed.error.trim();
        }
      }
    } catch {
      // Fallback: strip `{...}` chunks completely
    }
    if (extracted) {
      out = extracted;
    } else {
      out = `${prefix} ${tail.replace(/\{[^{}]*\}/g, " ")}`.replace(/\{[\s\S]*$/g, "").trim();
    }
  }

  return out
    .replace(/\bcorrelationId\s*[:=]\s*["']?[A-Za-z0-9_-]+["']?/gi, "")
    .replace(/\b1click\s+is\s+down\b/gi, "NEAR Intents private settlement is temporarily unavailable")
    .replace(/[:;,]\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Classifies any solver runtime or upstream error into a concise, human-readable message
 * with structured `code` and `stage` attribution (never leaks raw JSON, HTML, correlationIds,
 * stack traces, or secrets).
 */
export function classifySolverError(err: unknown, targetUrl?: string): ClassifiedSolverError {
  if (err instanceof SolverClassifiedError) {
    return {
      message: err.message,
      code: err.code,
      stage: err.stage,
    };
  }
  const raw = redactErrorText(err, targetUrl);
  const trimmed = raw.trim();

  // 1. Insufficient private USDC balance
  if (
    /(?:insufficient\s+(?:private\s+)?(?:usdc\s+)?balance|not enough\s+(?:private\s+)?(?:usdc|funds|balance)|intents\.far.*insufficient|balance\s+too\s+low)/i.test(
      trimmed,
    ) &&
    !/on-chain\s+token\s+balance|INSUFFICIENT_SOLVER_FLOAT/i.test(trimmed)
  ) {
    return {
      message: "Insufficient private USDC balance for this trade. Try a smaller amount or sell an existing position.",
      code: "INSUFFICIENT_BALANCE",
      stage: "vault",
    };
  }

  // 1b. Minimum sell size & user-input amount validation errors (check BEFORE settlement unavailability)
  if (/below minimum sell size/i.test(trimmed)) {
    return {
      message: "Sell value is below the $0.05 minimum. Choose a larger sell percentage.",
      code: "MIN_SELL_SIZE",
      stage: "dex",
    };
  }
  if (/(?:amount is too low|below minimum|minimum amount|invalid (?:positive integer )?amount)/i.test(trimmed)) {
    return {
      message: "Trade amount is too low or invalid. Enter a larger amount and try again.",
      code: "SOLVER_ERROR",
      stage: "vault",
    };
  }

  // 2. Upstream NEAR Intents / 1Click unavailability (requires Quoting-unavailable OR 1Click/intents.far context + 5xx/HTML/network)
  if (isUpstreamSettlementUnavailable(trimmed)) {
    return {
      message: SETTLEMENT_UNAVAILABLE_MESSAGE,
      code: "SETTLEMENT_UNAVAILABLE",
      stage: "vault",
    };
  }

  // 3. Insufficient on-chain token balance in fresh wallet W
  if (/insufficient\s+(?:solana|base|robinhood|bnb|near)\s+on-chain\s+token\s+balance/i.test(trimmed)) {
    return {
      message: "Insufficient token balance in your fresh wallet for this sell. Refresh and try a smaller amount.",
      code: "INSUFFICIENT_TOKEN_BALANCE",
      stage: "wallet",
    };
  }

  // 4. Demo auth, invite, swap cap, hourly rate limit, pause, withdraw lock
  if (/invalid invite/i.test(trimmed)) {
    return {
      message: "Invalid invite code. Check your code and try again.",
      code: "INVALID_INVITE",
      stage: "auth",
    };
  }
  if (/valid demo session required|unauthorized demo session|invalid demo session/i.test(trimmed)) {
    return {
      message: "Your demo session expired. Re-enter your invite code to continue.",
      code: "DEMO_AUTH_REQUIRED",
      stage: "auth",
    };
  }
  if (/solver paused|demo mode is (?:temporarily )?paused|paused by (?:operator|founder)/i.test(trimmed)) {
    return {
      message: "Trading is temporarily paused for maintenance. No funds were moved.",
      code: "DEMO_PAUSED",
      stage: "solver",
    };
  }
  if (/demo (?:per-)?swap cap/i.test(trimmed)) {
    const capMatch = trimmed.match(/\$(\d+(?:\.\d+)?)/);
    const capNote = capMatch ? ` ($${capMatch[1]} max)` : "";
    return {
      message: `Trade exceeds the demo swap limit${capNote}. Enter a smaller amount.`,
      code: "DEMO_SWAP_CAP",
      stage: "auth",
    };
  }
  if (/demo rate limit/i.test(trimmed)) {
    return {
      message: "Demo hourly swap limit reached. Please try again shortly.",
      code: "DEMO_RATE_LIMIT",
      stage: "auth",
    };
  }
  if (/external withdrawals are locked/i.test(trimmed)) {
    return {
      message: "External withdrawals are locked in Demo Mode.",
      code: "WITHDRAW_LOCKED",
      stage: "auth",
    };
  }

  // 5. Insufficient solver float on chain
  if (/INSUFFICIENT_SOLVER_FLOAT|auto-paused below float floor|float not initialized/i.test(trimmed)) {
    return {
      message: "Solver float on this chain is temporarily rebalancing. Try another chain or retry in 1 minute.",
      code: "FLOAT_REBALANCING",
      stage: "solver",
    };
  }

  // 6. Quote expired
  if (/quote expired|unknown or expired (?:sell )?quote/i.test(trimmed)) {
    return {
      message: "Quote expired before execution. No funds were moved — please try again.",
      code: "QUOTE_EXPIRED",
      stage: "solver",
    };
  }

  // 7. Non-1Click DEX / RPC upstream 5xx or Cloudflare HTML (NEVER claim "No funds were moved")
  if (UPSTREAM_5XX_RE.test(trimmed) || isHtmlOrCloudflareBody(trimmed)) {
    return {
      message: DEX_PROVIDER_UNAVAILABLE_MESSAGE,
      code: "DEX_ROUTE_UNAVAILABLE",
      stage: "dex",
    };
  }

  // 8. Thin pool / high price impact / no DEX route / slippage exceeded
  if (
    /NO_ROUTES_FOUND|no (?:liquid )?(?:dex )?route|could not find any route|price impact|insufficient liquidity|slippage|minAmountOut|minOut|proceeds mismatch|credit mismatch|simulation rejected|failed to build solana swap route|relay .* quote failed|jupiter .* (?:400|404)|exceeds max transaction size|reverted/i.test(
      trimmed,
    )
  ) {
    return {
      message: "No liquid DEX route available at this size or slippage. Try a smaller amount or higher slippage.",
      code: "DEX_ROUTE_UNAVAILABLE",
      stage: "dex",
    };
  }

  // 9. RPC timeout / network congestion / uncertain broadcast
  if (
    /confirm timeout|timed?\s*out|timeout|blockhash not found|block height exceeded|ETIMEDOUT|ECONNRESET|broadcast .* uncertain/i.test(
      trimmed,
    )
  ) {
    return {
      message: "Network confirmation timed out. Check your positions before retrying.",
      code: "CHAIN_TIMEOUT",
      stage: "dex",
    };
  }

  // 10. Clean fallback: preserve plain human-readable guard messages while stripping raw JSON/HTML/correlationId/stacks
  const sanitized = stripRawMarkupAndJson(trimmed);
  if (!sanitized || sanitized.length < 4 || /^HTTP\s+\d{3}$/i.test(sanitized)) {
    return {
      message: "Trade request could not be completed. No funds were moved — please try again.",
      code: "SOLVER_ERROR",
      stage: "solver",
    };
  }

  return {
    message: sanitized.slice(0, 240),
    code: "SOLVER_ERROR",
    stage: "solver",
  };
}
