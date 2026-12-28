export type ErrorStage = "vault" | "solver" | "dex" | "wallet" | "auth";

export interface FormattedUserError {
  readonly message: string;
  readonly code?: string;
  readonly stage?: ErrorStage;
}

export interface FormatUserErrorOptions {
  /** True once a signed payment or signed sell transaction has already been transmitted to the solver. */
  readonly postSend?: boolean;
}

export const SETTLEMENT_UNAVAILABLE_COPY =
  "NEAR Intents private settlement is temporarily unavailable. No funds were moved. Please try again shortly.";

export const DEX_PROVIDER_UNAVAILABLE_COPY =
  "DEX routing or network provider is temporarily unavailable. Check your positions before retrying.";

export const POST_SEND_NETWORK_COPY =
  "Connection dropped after your signed payment was sent. The trade may still have completed. Check your balance, positions, and wallet scan before retrying.";

export const POST_SEND_TIMEOUT_COPY =
  "Connection timed out after your signed payment was sent. The trade may still have completed. Check your balance, positions, and wallet scan before retrying.";

export const POST_SEND_UNKNOWN_COPY =
  "The trade result could not be confirmed after your signed payment was sent. Check your balance, positions, and wallet scan before retrying.";

const VALID_STAGES = new Set<ErrorStage>(["vault", "solver", "dex", "wallet", "auth"]);

function asErrorStage(value: unknown): ErrorStage | undefined {
  if (typeof value === "string" && VALID_STAGES.has(value as ErrorStage)) {
    return value as ErrorStage;
  }
  return undefined;
}

export function isPostSendError(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as { postSend?: unknown }).postSend === true);
}

/**
 * Wraps an error raised after a signed payment/transaction has already been sent over the network
 * so downstream formatters never falsely reassure the user that "No funds were moved".
 */
export function markPostSendError(err: unknown, side: "buy" | "sell"): Error {
  if (isPostSendError(err) && err instanceof Error) return err;
  const src = err && typeof err === "object" ? (err as Record<string, unknown>) : null;
  const message =
    err instanceof Error ? err.message : typeof err === "string" ? err : String(err ?? "Unknown post-send error");
  const wrapped = new Error(message, { cause: err }) as Error & {
    code?: string;
    stage?: string;
    status?: number;
    postSend: true;
    side: "buy" | "sell";
  };
  wrapped.name = err instanceof Error ? err.name : "PostSendError";
  if (typeof src?.code === "string") wrapped.code = src.code;
  if (typeof src?.stage === "string") wrapped.stage = src.stage;
  if (typeof src?.status === "number") wrapped.status = src.status;
  wrapped.postSend = true;
  wrapped.side = side;
  return wrapped;
}

function redactClientSecrets(text: string): string {
  return text
    .replace(/(https?:\/\/)[^/@\s]+@/gi, "$1")
    .replace(/([?&](?:api[-_]?key|apikey|d?key|token|access[-_]?token|secret)=)[^&\s)'"]+/gi, "$1[REDACTED]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]");
}

function stripRawMarkupAndJson(input: string): string {
  let out = redactClientSecrets(input)
    .replace(/\r?\n\s+at\s+[\s\S]*$/g, "")
    .replace(/<!doctype[\s\S]*?>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ");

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
      // Fall through to bracket stripping when tail is partial/non-JSON
    }
    if (extracted) {
      out = extracted;
    } else {
      out = `${prefix} ${tail.replace(/\{[^{}]*\}/g, " ")}`.replace(/\{[\s\S]*$/g, "").trim();
    }
  }

  return out
    .replace(/\bcorrelationId\s*[:=]\s*["']?[A-Za-z0-9_-]+["']?/gi, "")
    .replace(/\bimt:[A-Za-z0-9_:-]{20,}\b/g, "[private-asset]")
    .replace(/\b0x[0-9a-f]{24,}\b/gi, (m) => `${m.slice(0, 8)}…${m.slice(-4)}`)
    .replace(/\b[0-9a-f]{40,}\b/gi, (m) => `${m.slice(0, 8)}…${m.slice(-4)}`)
    .replace(/\b1click\s+is\s+down\b/gi, "NEAR Intents private settlement is temporarily unavailable")
    .replace(/[:;,]\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

const HTTP_429_RE = /\b(?:HTTP\s+|\(|status\s*=?\s*)429\b|\btoo many requests\b|\brate[\s-]?limit/i;
const UPSTREAM_5XX_RE = /\b(?:HTTP\s+|\(|status\s*=?\s*)(?:500|502|503|504|520|521|522|523|524)\b/i;
const HTML_DOC_RE = /<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>]|<\/title>/i;
const CLOUDFLARE_DOWN_RE = /\b(?:cloudflare|web server is down|origin is unreachable|bad gateway|service unavailable|gateway time-?out)\b/i;
const QUOTING_UNAVAILABLE_RE = /quoting for this pair is not available/i;
const ONECLICK_CONTEXT_RE = /1click|intents\.far|private payment|private credit|generate-intent|submit-intent|deposit quote|withdraw quote|balance query/i;
const DEX_OR_RPC_CONTEXT_RE = /\b(?:jupiter|relay|solana|base|robinhood|bnb|bsc|near|rhea|aerodrome|uniswap|pancakeswap|four\.?meme|rpc|dex|eth_|getBalance|getAccountInfo)\b/i;
const EXPLICIT_REFUND_RE = /\brefunded\b|\brefund\s+(?:issued|sent|completed|confirmed|processed)\b/i;
const REFUND_NEGATION_RE = /\b(?:not|never|un|no|failed\s+to|could\s+not|unable\s+to|cannot)\s+(?:be\s+|been\s+)?refunded\b|\brefund\s+(?:failed|pending|delayed|error|unavailable)\b|\bnon[- ]?refund/i;
const JSON_REFUND_TRUE_RE = /"refunded"\s*:\s*true\b/i;
const JSON_REFUND_FALSE_RE = /"refunded"\s*:\s*false\b/i;
const GUARANTEED_PRE_SEND_CODES = new Set([
  "DEMO_PAUSED",
  "SOLVER_PAUSED",
  "QUOTE_EXPIRED",
  "INVALID_INVITE",
  "DEMO_AUTH_REQUIRED",
  "AUTH_REQUIRED",
  "DEMO_SWAP_CAP",
  "SWAP_CAP",
  "DEMO_RATE_LIMIT",
  "RATE_LIMIT",
  "INSUFFICIENT_BALANCE",
  "INSUFFICIENT_SOLVER_FLOAT",
]);

function isExplicitRefund(cleanedText: string, rawText: string): boolean {
  if (JSON_REFUND_FALSE_RE.test(rawText) || REFUND_NEGATION_RE.test(cleanedText)) return false;
  return JSON_REFUND_TRUE_RE.test(rawText) || EXPLICIT_REFUND_RE.test(cleanedText);
}

/**
 * Formats any client, SDK (`SolverApiError`), fetch, or legacy upstream error into
 * a clean human-readable message with accurate hop `stage` attribution.
 * Never exposes raw JSON blobs, HTML documents, correlationIds, stack traces, or secrets.
 */
export function formatUserError(err: unknown, options?: FormatUserErrorOptions): FormattedUserError {
  const errObj = err && typeof err === "object" ? (err as Record<string, unknown>) : null;
  const incomingCode = typeof errObj?.code === "string" && errObj.code.trim() ? errObj.code.trim() : undefined;
  const incomingStage = asErrorStage(errObj?.stage);
  const incomingStatus = typeof errObj?.status === "number" ? errObj.status : undefined;
  const postSend = Boolean(options?.postSend || isPostSendError(err));

  const rawText = redactClientSecrets(
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : typeof errObj?.message === "string"
          ? errObj.message
          : typeof errObj?.error === "string"
            ? errObj.error
            : String(err ?? ""),
  ).trim();

  const cleanedForRefund = stripRawMarkupAndJson(rawText);
  const explicitRefundFalse = JSON_REFUND_FALSE_RE.test(rawText) || REFUND_NEGATION_RE.test(cleanedForRefund);
  const explicitRefund = !explicitRefundFalse && (incomingCode === "REFUNDED" || isExplicitRefund(cleanedForRefund, rawText));
  const isGuaranteedPreSendCode = incomingCode ? GUARANTEED_PRE_SEND_CODES.has(incomingCode) : false;
  const finalize = (res: FormattedUserError): FormattedUserError => {
    if (
      postSend &&
      !isGuaranteedPreSendCode &&
      /no funds were moved/i.test(res.message) &&
      !EXPLICIT_REFUND_RE.test(res.message)
    ) {
      return { ...res, message: POST_SEND_UNKNOWN_COPY, code: res.code ?? "POST_SEND_UNKNOWN" };
    }
    return res;
  };
  const isGatewayHtmlOutage =
    HTML_DOC_RE.test(rawText) ||
    CLOUDFLARE_DOWN_RE.test(rawText) ||
    (typeof incomingStatus === "number" &&
      (incomingStatus === 502 ||
        incomingStatus === 503 ||
        incomingStatus === 504 ||
        (incomingStatus >= 520 && incomingStatus <= 529)));

  // Preserve explicit solver-confirmed refunds before generic DEX/network/fallback rules drop "refunded"
  if (explicitRefund && !HTML_DOC_RE.test(rawText)) {
    return {
      message: (EXPLICIT_REFUND_RE.test(cleanedForRefund)
        ? cleanedForRefund
        : "Trade failed — your payment was refunded. Check your balance before retrying."
      ).slice(0, 240),
      code: incomingCode ?? "REFUNDED",
      stage: incomingStage ?? "solver",
    };
  }

  // If solver already classified with a known code & clean message, preserve code/stage while still guaranteeing zero raw markup.
  // Never trust any post-send error claiming "No funds were moved" unless the code is explicitly pre-send.
  if (
    incomingCode &&
    incomingStage &&
    rawText &&
    !HTML_DOC_RE.test(rawText) &&
    !rawText.includes("{") &&
    !/correlationId/i.test(rawText) &&
    !/\b1click\s+is\s+down\b/i.test(rawText)
  ) {
    return finalize({
      message: rawText.slice(0, 240),
      code: incomingCode,
      stage: incomingStage,
    });
  }

  // Preserve post-move recovery / settlement notice messages with strict stage="vault" even when passed as plain strings
  if (incomingCode === "CREDIT_PENDING" || /journaled for automatic recovery/i.test(rawText)) {
    return {
      message:
        rawText ||
        "On-chain sell succeeded, but private USDC credit is delayed while NEAR Intents recovers. Your credit is journaled for automatic recovery. Do not retry.",
      code: "CREDIT_PENDING",
      stage: "vault",
    };
  }
  if (incomingCode === "SETTLEMENT_PENDING" || /tracked for automatic recovery/i.test(rawText)) {
    return {
      message:
        rawText ||
        "Settlement confirmation is delayed while NEAR Intents recovers. Your transaction is tracked for automatic recovery. Do not retry.",
      code: "SETTLEMENT_PENDING",
      stage: "vault",
    };
  }
  if (/NEAR Intents private settlement is temporarily unavailable/i.test(rawText)) {
    if (postSend && !explicitRefund) {
      return {
        message: POST_SEND_UNKNOWN_COPY,
        code: incomingCode ?? "POST_SEND_UNKNOWN",
        stage: incomingStage ?? "vault",
      };
    }
    return finalize({
      message: rawText.slice(0, 240),
      code: incomingCode ?? "SETTLEMENT_UNAVAILABLE",
      stage: "vault",
    });
  }

  // 1. Insufficient private USDC balance
  if (
    /(?:insufficient\s+(?:private\s+)?(?:usdc\s+)?balance|not enough\s+(?:private\s+)?(?:usdc|funds|balance)|intents\.far.*insufficient|balance\s+too\s+low)/i.test(
      rawText,
    ) &&
    !/on-chain\s+token\s+balance|INSUFFICIENT_SOLVER_FLOAT/i.test(rawText)
  ) {
    return {
      message: "Insufficient private USDC balance for this trade. Try a smaller amount or sell an existing position.",
      code: incomingCode ?? "INSUFFICIENT_BALANCE",
      stage: incomingStage ?? "vault",
    };
  }

  // 1b. Minimum sell size & user-input amount validation errors (BEFORE settlement unavailability)
  if (/below minimum sell size/i.test(rawText)) {
    return {
      message: "Sell value is below the $0.05 minimum. Choose a larger sell percentage.",
      code: incomingCode ?? "MIN_SELL_SIZE",
      stage: incomingStage ?? "dex",
    };
  }
  if (/(?:amount is too low|below minimum|minimum amount|invalid (?:positive integer )?amount)/i.test(rawText)) {
    return {
      message: "Trade amount is too low or invalid. Enter a larger amount and try again.",
      code: incomingCode ?? "SOLVER_ERROR",
      stage: incomingStage ?? "vault",
    };
  }

  // 1c. Local pre-sign payment safety check (before signing/sending — never leak raw imt/hex tokens)
  if (
    /^(?:Local check refused|Intent attempts to move unexpected asset|Intent signer_id mismatch|Unexpected verifying_contract|Refusing non-transfer)/i.test(
      rawText,
    )
  ) {
    return {
      message: "Local payment safety check blocked an unexpected quote payload. No funds were moved. Please try again.",
      code: incomingCode ?? "LOCAL_SAFETY_CHECK",
      stage: "vault",
    };
  }

  // 2. Upstream NEAR Intents / 1Click unavailable.
  //    Once payment has been sent, an outage/502/HTML response MUST report uncertain settlement instead of "No funds were moved".
  const hasUpstreamOutageSignal =
    isGatewayHtmlOutage || (UPSTREAM_5XX_RE.test(rawText) && !HTTP_429_RE.test(rawText));

  if (
    incomingCode === "SETTLEMENT_UNAVAILABLE" ||
    QUOTING_UNAVAILABLE_RE.test(rawText) ||
    (ONECLICK_CONTEXT_RE.test(rawText) && hasUpstreamOutageSignal)
  ) {
    if (postSend) {
      return {
        message: POST_SEND_UNKNOWN_COPY,
        code: incomingCode ?? "POST_SEND_UNKNOWN",
        stage: incomingStage ?? "vault",
      };
    }
    return {
      message: SETTLEMENT_UNAVAILABLE_COPY,
      code: "SETTLEMENT_UNAVAILABLE",
      stage: "vault",
    };
  }

  // 3. Browser network / offline / fetch failure
  if (
    /failed to fetch|networkerror|load failed|network request failed|err_connection|econnrefused/i.test(rawText)
  ) {
    if (postSend) {
      return {
        message: POST_SEND_NETWORK_COPY,
        code: incomingCode ?? "POST_SEND_NETWORK_ERROR",
        stage: incomingStage ?? "solver",
      };
    }
    return {
      message: "Could not reach the BlindFill solver. Check your connection and try again. No funds were moved.",
      code: incomingCode ?? "NETWORK_ERROR",
      stage: incomingStage ?? "solver",
    };
  }

  // 4. Insufficient on-chain token balance in fresh wallet W
  if (/insufficient\s+(?:solana|base|robinhood|bnb|near)\s+on-chain\s+token\s+balance/i.test(rawText)) {
    return {
      message: "Insufficient token balance in your fresh wallet for this sell. Refresh and try a smaller amount.",
      code: incomingCode ?? "INSUFFICIENT_TOKEN_BALANCE",
      stage: incomingStage ?? "wallet",
    };
  }

  // 5. Auth, invite, swap cap, hourly rate limit, pause, withdraw lock
  if (/invalid invite/i.test(rawText)) {
    return {
      message: "Invalid invite code. Check your code and try again.",
      code: incomingCode ?? "INVALID_INVITE",
      stage: incomingStage ?? "auth",
    };
  }
  if (/valid demo session required|unauthorized demo session|invalid demo session|intents\.far auth failed/i.test(rawText)) {
    return {
      message: "Your demo session expired. Re-enter your invite code to continue.",
      code: incomingCode ?? "DEMO_AUTH_REQUIRED",
      stage: incomingStage ?? "auth",
    };
  }
  if (/solver paused|demo mode is (?:temporarily )?paused|paused by (?:operator|founder)/i.test(rawText)) {
    return {
      message: postSend
        ? POST_SEND_UNKNOWN_COPY
        : "Trading is temporarily paused for maintenance. No funds were moved.",
      code: incomingCode ?? "DEMO_PAUSED",
      stage: incomingStage ?? "solver",
    };
  }
  if (/demo (?:per-)?swap cap/i.test(rawText)) {
    const capMatch = rawText.match(/\$(\d+(?:\.\d+)?)/);
    const capNote = capMatch ? ` ($${capMatch[1]} max)` : "";
    return {
      message: `Trade exceeds the demo swap limit${capNote}. Enter a smaller amount.`,
      code: incomingCode ?? "DEMO_SWAP_CAP",
      stage: incomingStage ?? "auth",
    };
  }
  if (/demo rate limit/i.test(rawText)) {
    return {
      message: "Demo hourly swap limit reached. Please try again shortly.",
      code: incomingCode ?? "DEMO_RATE_LIMIT",
      stage: incomingStage ?? "auth",
    };
  }
  if (/external withdrawals are locked/i.test(rawText)) {
    return {
      message: "External withdrawals are locked in Demo Mode.",
      code: incomingCode ?? "WITHDRAW_LOCKED",
      stage: incomingStage ?? "auth",
    };
  }

  // 6. Solver float rebalancing
  if (/INSUFFICIENT_SOLVER_FLOAT|auto-paused below float floor|float not initialized/i.test(rawText)) {
    return {
      message: "Solver float on this chain is temporarily rebalancing. Try another chain or retry in 1 minute.",
      code: incomingCode ?? "FLOAT_REBALANCING",
      stage: incomingStage ?? "solver",
    };
  }

  // 7. Quote expired
  if (/quote expired|unknown or expired (?:sell )?quote/i.test(rawText)) {
    return {
      message: postSend
        ? POST_SEND_UNKNOWN_COPY
        : "Quote expired before execution. No funds were moved. Please try again.",
      code: incomingCode ?? "QUOTE_EXPIRED",
      stage: incomingStage ?? "solver",
    };
  }

  // 8. Non-1Click DEX / RPC or solver gateway 5xx / Cloudflare HTML (NEVER claim "No funds were moved")
  if (hasUpstreamOutageSignal) {
    if (postSend) {
      return {
        message: POST_SEND_UNKNOWN_COPY,
        code: incomingCode ?? (DEX_OR_RPC_CONTEXT_RE.test(rawText) ? "DEX_ROUTE_UNAVAILABLE" : "POST_SEND_UNKNOWN"),
        stage: incomingStage ?? (DEX_OR_RPC_CONTEXT_RE.test(rawText) ? "dex" : "solver"),
      };
    }
    if (DEX_OR_RPC_CONTEXT_RE.test(rawText)) {
      return {
        message: DEX_PROVIDER_UNAVAILABLE_COPY,
        code: incomingCode ?? "DEX_ROUTE_UNAVAILABLE",
        stage: incomingStage ?? "dex",
      };
    }
    return {
      message: "Service is temporarily unavailable. Check your positions before retrying.",
      code: incomingCode ?? "SOLVER_ERROR",
      stage: incomingStage ?? "solver",
    };
  }

  // 9. Thin pool / high price impact / no DEX route / slippage exceeded
  if (
    /NO_ROUTES_FOUND|no (?:liquid )?(?:dex )?route|could not find any route|price impact|insufficient liquidity|slippage|minAmountOut|minOut|proceeds mismatch|credit mismatch|simulation rejected|failed to build solana swap route|relay .* quote failed|jupiter .* (?:400|404)|exceeds max transaction size|reverted/i.test(
      rawText,
    )
  ) {
    return {
      message: postSend
        ? "No liquid DEX route completed after your signed payment was sent. Check your balance, positions, and wallet scan before retrying."
        : "No liquid DEX route available at this size or slippage. Try a smaller amount or higher slippage.",
      code: incomingCode ?? "DEX_ROUTE_UNAVAILABLE",
      stage: incomingStage ?? "dex",
    };
  }

  // 10. RPC timeout / confirmation timeout
  if (
    /confirm timeout|timed?\s*out|timeout|aborterror|timeouterror|blockhash not found|block height exceeded|ETIMEDOUT|ECONNRESET|broadcast .* uncertain/i.test(
      rawText,
    )
  ) {
    return {
      message: postSend
        ? POST_SEND_TIMEOUT_COPY
        : "Network confirmation timed out. Check your positions before retrying.",
      code: incomingCode ?? "CHAIN_TIMEOUT",
      stage: incomingStage ?? (postSend ? "solver" : "dex"),
    };
  }

  // 11. Clean fallback stripping any raw JSON, HTML, correlationId, or stack traces
  const cleaned = cleanedForRefund;
  if (!cleaned || cleaned.length < 4 || /^HTTP\s+\d{3}$/i.test(cleaned) || /^Unexpected token/i.test(cleaned)) {
    return {
      message: postSend
        ? POST_SEND_UNKNOWN_COPY
        : "Trade request could not be completed. No funds were moved. Please try again.",
      code: incomingCode ?? (postSend ? "POST_SEND_UNKNOWN" : "SOLVER_ERROR"),
      stage: incomingStage ?? "solver",
    };
  }

  if (postSend && /No funds were moved/i.test(cleaned)) {
    return {
      message: POST_SEND_UNKNOWN_COPY,
      code: incomingCode ?? "POST_SEND_UNKNOWN",
      stage: incomingStage ?? "solver",
    };
  }

  return {
    message: cleaned.slice(0, 240),
    code: incomingCode,
    stage: incomingStage,
  };
}
