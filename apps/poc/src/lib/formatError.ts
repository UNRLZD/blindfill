export type ErrorStage = "vault" | "solver" | "dex" | "wallet" | "auth";

export interface FormattedUserError {
  readonly message: string;
  readonly code?: string;
  readonly stage?: ErrorStage;
}

export const SETTLEMENT_UNAVAILABLE_COPY =
  "NEAR Intents private settlement is temporarily unavailable. No funds were moved — please try again shortly.";

export const DEX_PROVIDER_UNAVAILABLE_COPY =
  "DEX routing or network provider is temporarily unavailable. Check your positions before retrying.";

const VALID_STAGES = new Set<ErrorStage>(["vault", "solver", "dex", "wallet", "auth"]);

function asErrorStage(value: unknown): ErrorStage | undefined {
  if (typeof value === "string" && VALID_STAGES.has(value as ErrorStage)) {
    return value as ErrorStage;
  }
  return undefined;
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
      // Fall through to bracket stripping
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

const HTTP_429_RE = /\b(?:HTTP\s+|\(|status\s*=?\s*)429\b|\btoo many requests\b|\brate[\s-]?limit/i;
const UPSTREAM_5XX_RE = /\b(?:HTTP\s+|\(|status\s*=?\s*)(?:500|502|503|504|520|521|522|523|524)\b/i;
const HTML_DOC_RE = /<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>]|<\/title>/i;
const CLOUDFLARE_DOWN_RE = /\b(?:cloudflare|web server is down|origin is unreachable|bad gateway|service unavailable|gateway time-?out)\b/i;
const QUOTING_UNAVAILABLE_RE = /quoting for this pair is not available/i;
const ONECLICK_CONTEXT_RE = /1click|intents\.far|private payment|private credit|generate-intent|submit-intent|deposit quote|withdraw quote|balance query/i;
const DEX_OR_RPC_CONTEXT_RE = /\b(?:jupiter|relay|solana|base|robinhood|bnb|bsc|near|rhea|aerodrome|uniswap|pancakeswap|four\.?meme|rpc|dex|eth_|getBalance|getAccountInfo)\b/i;

/**
 * Formats any client, SDK (`SolverApiError`), fetch, or legacy upstream error into
 * a clean human-readable message with accurate hop `stage` attribution.
 * Never exposes raw JSON blobs, HTML documents, correlationIds, stack traces, or secrets.
 */
export function formatUserError(err: unknown): FormattedUserError {
  const errObj = err && typeof err === "object" ? (err as Record<string, unknown>) : null;
  const incomingCode = typeof errObj?.code === "string" && errObj.code.trim() ? errObj.code.trim() : undefined;
  const incomingStage = asErrorStage(errObj?.stage);
  const incomingStatus = typeof errObj?.status === "number" ? errObj.status : undefined;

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

  // If solver already classified with a known code & clean message, preserve code/stage while still guaranteeing zero raw markup
  if (
    incomingCode &&
    incomingStage &&
    rawText &&
    !HTML_DOC_RE.test(rawText) &&
    !rawText.includes("{") &&
    !/correlationId/i.test(rawText) &&
    !/\b1click\s+is\s+down\b/i.test(rawText)
  ) {
    return {
      message: rawText.slice(0, 240),
      code: incomingCode,
      stage: incomingStage,
    };
  }

  // Preserve post-move recovery / settlement notice messages with strict stage="vault" even when passed as plain strings
  if (incomingCode === "CREDIT_PENDING" || /journaled for automatic recovery/i.test(rawText)) {
    return {
      message:
        rawText ||
        "On-chain sell succeeded, but private USDC credit is delayed while NEAR Intents recovers. Your credit is journaled for automatic recovery — do not retry.",
      code: "CREDIT_PENDING",
      stage: "vault",
    };
  }
  if (incomingCode === "SETTLEMENT_PENDING" || /tracked for automatic recovery/i.test(rawText)) {
    return {
      message:
        rawText ||
        "Settlement confirmation is delayed while NEAR Intents recovers. Your transaction is tracked for automatic recovery — do not retry.",
      code: "SETTLEMENT_PENDING",
      stage: "vault",
    };
  }
  if (/NEAR Intents private settlement is temporarily unavailable/i.test(rawText)) {
    return {
      message: rawText.slice(0, 240),
      code: incomingCode ?? "SETTLEMENT_UNAVAILABLE",
      stage: "vault",
    };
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

  // 2. Upstream NEAR Intents / 1Click unavailable — strictly requires explicit code, Quoting-unavailable,
  //    or 1Click/intents.far context alongside 5xx / HTML / Cloudflare outage (never misclassifies DEX/RPC 5xx!)
  const isGatewayOutageStatus =
    typeof incomingStatus === "number" &&
    (incomingStatus === 502 ||
      incomingStatus === 503 ||
      incomingStatus === 504 ||
      (incomingStatus >= 520 && incomingStatus <= 529));
  const hasUpstreamOutageSignal =
    isGatewayOutageStatus ||
    HTML_DOC_RE.test(rawText) ||
    CLOUDFLARE_DOWN_RE.test(rawText) ||
    (UPSTREAM_5XX_RE.test(rawText) && !HTTP_429_RE.test(rawText));

  if (
    incomingCode === "SETTLEMENT_UNAVAILABLE" ||
    QUOTING_UNAVAILABLE_RE.test(rawText) ||
    (ONECLICK_CONTEXT_RE.test(rawText) && hasUpstreamOutageSignal)
  ) {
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
    return {
      message: "Could not reach the BlindFill solver. Check your connection and try again — no funds were moved.",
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
  if (/valid demo session required|unauthorized demo session|invalid demo session/i.test(rawText)) {
    return {
      message: "Your demo session expired. Re-enter your invite code to continue.",
      code: incomingCode ?? "DEMO_AUTH_REQUIRED",
      stage: incomingStage ?? "auth",
    };
  }
  if (/solver paused|demo mode is (?:temporarily )?paused|paused by (?:operator|founder)/i.test(rawText)) {
    return {
      message: "Trading is temporarily paused for maintenance. No funds were moved.",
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
      message: "Quote expired before execution. No funds were moved — please try again.",
      code: incomingCode ?? "QUOTE_EXPIRED",
      stage: incomingStage ?? "solver",
    };
  }

  // 8. Non-1Click DEX / RPC or solver gateway 5xx / Cloudflare HTML (NEVER claim "No funds were moved")
  if (hasUpstreamOutageSignal) {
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
      message: "No liquid DEX route available at this size or slippage. Try a smaller amount or higher slippage.",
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
      message: "Network confirmation timed out. Check your positions before retrying.",
      code: incomingCode ?? "CHAIN_TIMEOUT",
      stage: incomingStage ?? "dex",
    };
  }

  // 11. Clean fallback stripping any raw JSON, HTML, correlationId, or stack traces
  const cleaned = stripRawMarkupAndJson(rawText);
  if (!cleaned || cleaned.length < 4 || /^HTTP\s+\d{3}$/i.test(cleaned) || /^Unexpected token/i.test(cleaned)) {
    return {
      message: "Trade request could not be completed. No funds were moved — please try again.",
      code: incomingCode ?? "SOLVER_ERROR",
      stage: incomingStage ?? "solver",
    };
  }

  return {
    message: cleaned.slice(0, 240),
    code: incomingCode,
    stage: incomingStage,
  };
}
