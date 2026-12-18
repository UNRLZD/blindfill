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

export interface SovereignWalletFinding {
  readonly chain: ChainId;
  readonly index: number;
  readonly address: string;
  readonly path: string;
  readonly nativeBalanceRaw: string;
  readonly nativeSymbol: string;
  readonly wallet: DerivedFreshWallet;
}

export interface SovereignScanReport {
  readonly farAccountId: string;
  readonly scannedIndices: number;
  readonly nonZeroWallets: readonly SovereignWalletFinding[];
  readonly allDerivedCount: number;
}

async function rpcPost(url: string, method: string, params: unknown, fetchFn: typeof fetch): Promise<unknown> {
  const r = await fetchFn(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(10_000),
  });
  const j = (await r.json()) as { result?: unknown; error?: { message?: string } };
  if (j.error) throw new Error(j.error.message ?? "RPC error");
  return j.result;
}

async function readNativeBalance(chain: ChainId, address: string, rpcUrl: string, fetchFn: typeof fetch): Promise<bigint> {
  if (chain === "near") {
    try {
      const r = (await rpcPost(
        rpcUrl,
        "query",
        { request_type: "view_account", finality: "final", account_id: address },
        fetchFn,
      )) as { amount?: string };
      return BigInt(r?.amount ?? 0);
    } catch {
      return 0n;
    }
  }
  if (chain === "solana") {
    const r = (await rpcPost(rpcUrl, "getBalance", [address, { commitment: "confirmed" }], fetchFn)) as { value?: number };
    return BigInt(r?.value ?? 0);
  }
  const hex = (await rpcPost(rpcUrl, "eth_getBalance", [address, "latest"], fetchFn)) as string;
  return BigInt(hex ?? "0x0");
}

const NATIVE_SYMBOL: Record<ChainId, string> = {
  near: "NEAR",
  solana: "SOL",
  base: "ETH",
  robinhood: "ETH",
  bnb: "BNB",
};

/**
 * Pure zero-server Sovereign Exit scanner:
 * derives `intents.far` + `W_0..W_{maxIndex-1}` across all supported chains from the user's device root
 * and reads balances directly from public chain RPCs with zero dependency on UNRLZD servers.
 */
export async function scanDerivedWallets(
  deviceRoot: Uint8Array,
  options: {
    readonly maxIndex?: number;
    readonly chains?: readonly ChainId[];
    readonly rpcs?: PublicRpcConfig;
    readonly fetchFn?: typeof fetch;
  } = {},
): Promise<SovereignScanReport> {
  const maxIndex = options.maxIndex ?? 5;
  const chains = options.chains ?? SUPPORTED_CHAINS;
  const fetchFn = options.fetchFn ?? fetch.bind(globalThis);
  const far = deriveFarAccount(deviceRoot);

  const tasks: Array<Promise<SovereignWalletFinding | null>> = [];
  for (const chain of chains) {
    const rpcUrl = options.rpcs?.[chain] ?? DEFAULT_RPCS[chain];
    for (let i = 0; i < maxIndex; i++) {
      const w = deriveFreshWallet(deviceRoot, chain, i);
      tasks.push(
        readNativeBalance(chain, w.address, rpcUrl, fetchFn)
          .then((bal) =>
            bal > 0n
              ? {
                  chain,
                  index: i,
                  address: w.address,
                  path: w.path,
                  nativeBalanceRaw: bal.toString(),
                  nativeSymbol: NATIVE_SYMBOL[chain],
                  wallet: w,
                }
              : null,
          )
          .catch(() => null),
      );
    }
  }

  const hits = (await Promise.all(tasks)).filter((x): x is SovereignWalletFinding => x !== null);
  return {
    farAccountId: far.account.accountId,
    scannedIndices: maxIndex,
    nonZeroWallets: hits,
    allDerivedCount: chains.length * maxIndex,
  };
}
