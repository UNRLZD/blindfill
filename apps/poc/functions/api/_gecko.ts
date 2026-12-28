import { fetchUpstreamJson } from "./_upstream";

export interface GeckoEnv {
  readonly COINGECKO_PRO_API_KEY?: string;
}

const EVM_ADDR_RE = /^0x[0-9a-f]{40}$/i;

export function geckoBaseUrl(env?: GeckoEnv): { base: string; headers: Record<string, string> } {
  const proKey = env?.COINGECKO_PRO_API_KEY?.trim();
  if (proKey) {
    return {
      base: "https://pro-api.coingecko.com/api/v3/onchain",
      headers: {
        accept: "application/json",
        "x-cg-pro-api-key": proKey,
      },
    };
  }
  return {
    base: "https://api.geckoterminal.com/api/v2",
    headers: { accept: "application/json" },
  };
}

export async function fetchGeckoJson<T>(
  path: string,
  env?: GeckoEnv,
  timeoutMs = 4_500,
  ttlMs = 30_000,
): Promise<T | null> {
  const { base, headers } = geckoBaseUrl(env);
  const res = await fetchUpstreamJson<T>(`${base}${path}`, {
    headers,
    timeoutMs,
    ttlMs,
    staleTtlMs: 10 * 60_000,
  });
  return res.data;
}

export async function resolveTopPoolAddress(
  network: string,
  tokenAddress: string,
  env?: GeckoEnv,
): Promise<string | null> {
  const clean = tokenAddress.trim();
  if (!clean) return null;
  const normalized = EVM_ADDR_RE.test(clean) ? clean.toLowerCase() : clean;
  const poolsJson = await fetchGeckoJson<{ data?: Array<{ attributes?: { address?: string } }> }>(
    `/networks/${encodeURIComponent(network)}/tokens/${encodeURIComponent(normalized)}/pools?page=1`,
    env,
    4_000,
    10 * 60_000,
  );
  const poolAddr = poolsJson?.data?.[0]?.attributes?.address?.trim();
  return poolAddr || null;
}

const GECKO_TF_MAP: Readonly<Record<string, { path: string; aggregate: number }>> = {
  "1m": { path: "minute", aggregate: 1 },
  "5m": { path: "minute", aggregate: 5 },
  "15m": { path: "minute", aggregate: 15 },
  "1H": { path: "hour", aggregate: 1 },
  "4H": { path: "hour", aggregate: 4 },
  "1D": { path: "day", aggregate: 1 },
};

export async function fetchGeckoCandles(
  network: string,
  tokenAddress: string,
  tf: string,
  env?: GeckoEnv,
): Promise<Array<{ t: number; o: number; h: number; l: number; c: number; v: number }>> {
  const poolAddr = await resolveTopPoolAddress(network, tokenAddress, env);
  if (!poolAddr) return [];
  const spec = GECKO_TF_MAP[tf] ?? GECKO_TF_MAP["15m"]!;
  const ohlcvJson = await fetchGeckoJson<{ data?: { attributes?: { ohlcv_list?: number[][] } } }>(
    `/networks/${encodeURIComponent(network)}/pools/${encodeURIComponent(poolAddr)}/ohlcv/${spec.path}?aggregate=${spec.aggregate}&limit=150`,
    env,
    4_500,
    30_000,
  );
  const list = ohlcvJson?.data?.attributes?.ohlcv_list ?? [];
  const out: Array<{ t: number; o: number; h: number; l: number; c: number; v: number }> = [];
  for (const row of list) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const [t, o, h, l, c, v] = row;
    if (
      typeof t === "number" && typeof o === "number" && typeof h === "number" &&
      typeof l === "number" && typeof c === "number" && o > 0 && h > 0 && l > 0 && c > 0
    ) {
      out.push({ t, o, h, l, c, v: typeof v === "number" && v >= 0 ? v : 0 });
    }
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

export interface NormalizedGeckoTrade {
  readonly id: string;
  readonly side: "buy" | "sell";
  readonly priceUsd: number;
  readonly amountUsd: number;
  readonly tokenAmount: number;
  readonly maker: string;
  readonly txHash: string;
  readonly txUrl?: string;
  readonly timeMs: number;
}

function explorerTxUrl(network: string, txHash: string): string | undefined {
  if (!txHash) return undefined;
  switch (network) {
    case "bsc": return `https://bscscan.com/tx/${txHash}`;
    case "base": return `https://basescan.org/tx/${txHash}`;
    case "solana": return `https://solscan.io/tx/${txHash}`;
    case "robinhood": return `https://explorer.testnet.chain.robinhood.com/tx/${txHash}`;
    default: return undefined;
  }
}

export async function fetchGeckoTrades(
  network: string,
  tokenAddress: string,
  env?: GeckoEnv,
  limit = 40,
): Promise<NormalizedGeckoTrade[]> {
  const poolAddr = await resolveTopPoolAddress(network, tokenAddress, env);
  if (!poolAddr) return [];
  const j = await fetchGeckoJson<{
    data?: Array<{
      id?: string;
      attributes?: {
        kind?: string;
        volume_in_usd?: string;
        from_token_amount?: string;
        to_token_amount?: string;
        price_from_in_usd?: string;
        price_to_in_usd?: string;
        tx_hash?: string;
        tx_from_address?: string;
        block_timestamp?: string;
      };
    }>;
  }>(
    `/networks/${encodeURIComponent(network)}/pools/${encodeURIComponent(poolAddr)}/trades?trade_volume_in_usd_greater_than=0`,
    env,
    4_500,
    20_000,
  );
  const out: NormalizedGeckoTrade[] = [];
  for (const item of (j?.data ?? []).slice(0, limit)) {
    const a = item.attributes;
    if (!a) continue;
    const side: "buy" | "sell" = a.kind === "sell" ? "sell" : "buy";
    const amountUsd = Number(a.volume_in_usd ?? 0);
    const priceUsd = Number(side === "buy" ? (a.price_to_in_usd ?? a.price_from_in_usd ?? 0) : (a.price_from_in_usd ?? a.price_to_in_usd ?? 0));
    const rawTokenAmt = Number(side === "buy" ? (a.to_token_amount ?? 0) : (a.from_token_amount ?? 0));
    const tokenAmount = rawTokenAmt > 0 ? rawTokenAmt : (priceUsd > 0 ? amountUsd / priceUsd : 0);
    const tsMs = a.block_timestamp ? Date.parse(a.block_timestamp) : Date.now();
    if (!Number.isFinite(amountUsd) || amountUsd <= 0 || !Number.isFinite(priceUsd) || priceUsd <= 0) continue;
    const txHash = a.tx_hash?.trim() ?? "";
    out.push({
      id: item.id ?? `${txHash}:${out.length}`,
      side,
      priceUsd,
      amountUsd,
      tokenAmount: Number.isFinite(tokenAmount) && tokenAmount > 0 ? tokenAmount : 0,
      maker: a.tx_from_address?.trim() ?? "",
      txHash,
      txUrl: explorerTxUrl(network, txHash),
      timeMs: Number.isFinite(tsMs) ? tsMs : Date.now(),
    });
  }
  return out;
}
