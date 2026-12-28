import { SUPPORTED_CHAINS, type ChainId } from "../types.js";
import { type DerivedFreshWallet, deriveFarAccount, deriveFreshWallet } from "./derive.js";

export interface PublicRpcConfig {
  readonly near?: string;
  readonly solana?: string;
  readonly base?: string;
  readonly robinhood?: string;
  readonly bnb?: string;
}

const DEFAULT_RPCS: Record<ChainId, string> = {
  near: "https://free.rpc.fastnear.com",
  solana: "https://solana-rpc.publicnode.com",
  base: "https://base-rpc.publicnode.com",
  robinhood: "https://rpc.mainnet.chain.robinhood.com",
  bnb: "https://bsc-rpc.publicnode.com",
};

const SPL_TOKEN_PROGRAMS = [
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
] as const;

export interface SovereignTokenBalance {
  readonly tokenAddress: string;
  readonly balanceRaw: string;
}

export interface SovereignScanError {
  readonly chain: ChainId;
  readonly index: number;
  readonly address: string;
  readonly kind: "native" | "tokens";
  readonly error: string;
}

export interface SovereignWalletFinding {
  readonly chain: ChainId;
  readonly index: number;
  readonly address: string;
  readonly path: string;
  readonly nativeBalanceRaw: string;
  readonly nativeSymbol: string;
  readonly tokenBalances?: readonly SovereignTokenBalance[];
  readonly wallet: DerivedFreshWallet;
}

export interface SovereignScanReport {
  readonly farAccountId: string;
  readonly scannedIndices: number;
  readonly nonZeroWallets: readonly SovereignWalletFinding[];
  readonly errors: readonly SovereignScanError[];
  readonly allDerivedCount: number;
}

async function rpcPost(
  url: string,
  method: string,
  params: unknown,
  fetchFn: typeof fetch,
  headers?: Readonly<Record<string, string>>,
): Promise<unknown> {
  const r = await fetchFn(url, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) {
    const snippet = await r.text().catch(() => "");
    throw new Error(`RPC HTTP ${r.status}${snippet ? `: ${snippet.slice(0, 120)}` : ""}`);
  }
  const j = (await r.json()) as {
    result?: unknown;
    error?: { message?: string; cause?: { name?: string }; data?: unknown };
  };
  if (j.error) {
    const detail = j.error.cause?.name
      ? `${j.error.cause.name}: ${j.error.message ?? "RPC error"}`
      : (j.error.message ?? "RPC error");
    throw new Error(detail);
  }
  return j.result;
}

async function readNativeBalance(
  chain: ChainId,
  address: string,
  rpcUrl: string,
  fetchFn: typeof fetch,
  headers?: Readonly<Record<string, string>>,
): Promise<bigint> {
  if (chain === "near") {
    try {
      const r = (await rpcPost(
        rpcUrl,
        "query",
        { request_type: "view_account", finality: "final", account_id: address },
        fetchFn,
        headers,
      )) as { amount?: string; error?: string };
      if (typeof r?.error === "string") {
        if (/does not exist|UNKNOWN_ACCOUNT/i.test(r.error)) return 0n;
        throw new Error(r.error);
      }
      return BigInt(r?.amount ?? 0);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/does not exist|UNKNOWN_ACCOUNT/i.test(msg)) return 0n;
      throw err;
    }
  }
  if (chain === "solana") {
    const r = (await rpcPost(
      rpcUrl,
      "getBalance",
      [address, { commitment: "confirmed" }],
      fetchFn,
      headers,
    )) as { value?: number };
    return BigInt(r?.value ?? 0);
  }
  const hex = (await rpcPost(rpcUrl, "eth_getBalance", [address, "latest"], fetchFn, headers)) as string;
  return BigInt(hex ?? "0x0");
}

function toBase64Json(obj: unknown): string {
  const raw = JSON.stringify(obj);
  return typeof Buffer !== "undefined" ? Buffer.from(raw, "utf8").toString("base64") : btoa(raw);
}

async function readTokenBalances(
  chain: ChainId,
  address: string,
  rpcUrl: string,
  knownTokens: readonly string[],
  fetchFn: typeof fetch,
  headers?: Readonly<Record<string, string>>,
  onError?: (err: unknown) => void,
): Promise<SovereignTokenBalance[]> {
  if (chain === "solana") {
    const found = new Map<string, bigint>();
    for (const programId of SPL_TOKEN_PROGRAMS) {
      try {
        const res = (await rpcPost(
          rpcUrl,
          "getTokenAccountsByOwner",
          [address, { programId }, { encoding: "jsonParsed", commitment: "confirmed" }],
          fetchFn,
          headers,
        )) as {
          value?: Array<{
            account?: {
              data?: {
                parsed?: {
                  info?: { mint?: string; tokenAmount?: { amount?: string } };
                };
              };
            };
          }>;
        };
        for (const item of res?.value ?? []) {
          const info = item.account?.data?.parsed?.info;
          const mint = info?.mint;
          const amtStr = info?.tokenAmount?.amount;
          if (!mint || !amtStr || !/^\d+$/.test(amtStr)) continue;
          const amt = BigInt(amtStr);
          if (amt > 0n) found.set(mint, (found.get(mint) ?? 0n) + amt);
        }
      } catch (err) {
        onError?.(err);
      }
    }
    return [...found.entries()].map(([tokenAddress, amt]) => ({ tokenAddress, balanceRaw: amt.toString() }));
  }

  if (knownTokens.length === 0) return [];

  if (chain === "near") {
    const out: SovereignTokenBalance[] = [];
    for (const tokenAddress of knownTokens) {
      try {
        const r = (await rpcPost(
          rpcUrl,
          "query",
          {
            request_type: "call_function",
            finality: "final",
            account_id: tokenAddress,
            method_name: "ft_balance_of",
            args_base64: toBase64Json({ account_id: address }),
          },
          fetchFn,
          headers,
        )) as { result?: number[] };
        if (!r?.result) continue;
        const parsed = JSON.parse(new TextDecoder().decode(new Uint8Array(r.result))) as string;
        if (typeof parsed === "string" && /^[1-9]\d*$/.test(parsed)) {
          out.push({ tokenAddress, balanceRaw: parsed });
        }
      } catch (err) {
        onError?.(err);
      }
    }
    return out;
  }

  // EVM chains: ERC-20 balanceOf(address) selector 0x70a08231
  const cleanAddr = address.replace(/^0x/i, "").toLowerCase().padStart(64, "0");
  const data = `0x70a08231${cleanAddr}`;
  const out: SovereignTokenBalance[] = [];
  for (const tokenAddress of knownTokens) {
    try {
      const hex = (await rpcPost(
        rpcUrl,
        "eth_call",
        [{ to: tokenAddress, data }, "latest"],
        fetchFn,
        headers,
      )) as string;
      if (typeof hex === "string" && /^0x[0-9a-f]+$/i.test(hex)) {
        const bal = BigInt(hex);
        if (bal > 0n) out.push({ tokenAddress, balanceRaw: bal.toString() });
      }
    } catch (err) {
      onError?.(err);
    }
  }
  return out;
}

const NATIVE_SYMBOL: Record<ChainId, string> = {
  near: "NEAR",
  solana: "SOL",
  base: "ETH",
  robinhood: "ETH",
  bnb: "BNB",
};

/**
 * Pure zero-server (or RPC-proxied) Sovereign Exit scanner:
 * derives `intents.far` + `W_0..W_{maxIndex-1}` across all supported chains from the user's device root
 * and reads native + token balances per wallet (never batching fresh wallets into one public RPC call).
 */
export async function scanDerivedWallets(
  deviceRoot: Uint8Array,
  options: {
    readonly maxIndex?: number;
    readonly startIndex?: number;
    readonly chains?: readonly ChainId[];
    readonly rpcs?: PublicRpcConfig;
    /** Optional privacy-preserving solver RPC proxy base URL (e.g. `https://solver.unrealized.trade/v1/rpc-proxy`). */
    readonly rpcProxyBaseUrl?: string;
    readonly headers?: Readonly<Record<string, string>>;
    /** Optional per-chain token contract addresses to check alongside native balances (Solana discovers SPL tokens automatically). */
    readonly knownTokens?: Partial<Record<ChainId, readonly string[]>>;
    readonly onProgress?: (scanned: number, total: number) => void;
    readonly fetchFn?: typeof fetch;
  } = {},
): Promise<SovereignScanReport> {
  const startIndex = options.startIndex ?? 0;
  const maxIndex = options.maxIndex ?? 5;
  const chains = options.chains ?? SUPPORTED_CHAINS;
  const fetchFn = options.fetchFn ?? fetch.bind(globalThis);
  const proxyBase = options.rpcProxyBaseUrl?.replace(/\/$/, "");
  const far = deriveFarAccount(deviceRoot);
  const totalChecks = chains.length * Math.max(0, maxIndex - startIndex);
  let completed = 0;

  const errors: SovereignScanError[] = [];
  const tasks: Array<Promise<SovereignWalletFinding | null>> = [];
  for (const chain of chains) {
    const rpcUrl = proxyBase ? `${proxyBase}/${chain}` : (options.rpcs?.[chain] ?? DEFAULT_RPCS[chain]);
    const chainTokens = options.knownTokens?.[chain] ?? [];
    for (let i = startIndex; i < maxIndex; i++) {
      const w = deriveFreshWallet(deviceRoot, chain, i);
      const recordErr = (kind: "native" | "tokens", err: unknown) => {
        errors.push({
          chain,
          index: i,
          address: w.address,
          kind,
          error: err instanceof Error ? err.message : String(err),
        });
      };
      tasks.push(
        Promise.all([
          readNativeBalance(chain, w.address, rpcUrl, fetchFn, options.headers).catch((err) => {
            recordErr("native", err);
            return 0n;
          }),
          readTokenBalances(chain, w.address, rpcUrl, chainTokens, fetchFn, options.headers, (err) =>
            recordErr("tokens", err),
          ).catch((err) => {
            recordErr("tokens", err);
            return [] as SovereignTokenBalance[];
          }),
        ]).then(([nativeBal, tokenBalances]) => {
          completed += 1;
          options.onProgress?.(completed, totalChecks);
          if (nativeBal > 0n || tokenBalances.length > 0) {
            return {
              chain,
              index: i,
              address: w.address,
              path: w.path,
              nativeBalanceRaw: nativeBal.toString(),
              nativeSymbol: NATIVE_SYMBOL[chain],
              ...(tokenBalances.length > 0 ? { tokenBalances } : {}),
              wallet: w,
            };
          }
          return null;
        }),
      );
    }
  }

  const hits = (await Promise.all(tasks)).filter((x): x is SovereignWalletFinding => x !== null);
  return {
    farAccountId: far.account.accountId,
    scannedIndices: maxIndex,
    nonZeroWallets: hits,
    errors,
    allDerivedCount: totalChecks,
  };
}
