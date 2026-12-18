import { decodeFunctionResult, encodeFunctionData, parseAbi } from "viem";

/**
 * Verified BSC Mainnet (chainId 56) contract addresses:
 * - Four.meme TokenManager2 proxy: EIP-1967 impl 0x1f3aff43878799e004208b07b3736520b4baea8f
 * - Four.meme TokenManagerHelper3 proxy: EIP-1967 impl 0x0cc78251cfc0356b2b513a9ed97be1e33ecb43c8
 * - PancakeSwap V2 Router02 / V3 SmartRouter / QuoterV2 / WBNB / Multicall3
 */
export const FOURMEME_MANAGER_V2 = "0x5c952063c7fc8610FFDB798152D69F0B9550762b";
export const FOURMEME_HELPER_3 = "0xF251F83e40a78868FcfA3FA4599Dad6494E46034";
export const WBNB_ADDRESS = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";
export const PCS_V2_ROUTER = "0x10ED43C718714eb63d5aA57B78B54704E256024E";
export const PCS_V3_SMART_ROUTER = "0x13f4EA83D0bd40E75C8222255bc855a974568Dd4";
export const PCS_V3_QUOTER_V2 = "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997";
export const BSC_MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const PCS_ROUTER_ADDRESS_THIS = "0x0000000000000000000000000000000000000002";

const TOKEN_INFO_TTL_MS = 15_000;
const TOKEN_INFO_MAX_ENTRIES = 500;
const PCS_V3_FEE_TIERS = [2500, 500, 10000, 100] as const;

export const FOURMEME_HELPER_ABI = parseAbi([
  "function getTokenInfo(address token) view returns (uint256 version, address tokenManager, address quote, uint256 lastPrice, uint256 tradingFeeRate, uint256 minTradingFee, uint256 launchTime, uint256 offers, uint256 maxOffers, uint256 funds, uint256 maxFunds, bool liquidityAdded)",
  "function tryBuy(address token, uint256 amount, uint256 funds) view returns (address tokenManager, address quote, uint256 estimatedAmount, uint256 estimatedCost, uint256 estimatedFee, uint256 amountMsgValue, uint256 amountApproval, uint256 amountFunds)",
  "function trySell(address token, uint256 amount) view returns (address tokenManager, address quote, uint256 funds, uint256 fee)",
]);

export const FOURMEME_TM2_ABI = parseAbi([
  "function _tokenInfos(address) view returns (address base, address quote, uint256 template, uint256 totalSupply, uint256 maxOffers, uint256 maxRaising, uint256 launchTime, uint256 offers, uint256 funds, uint256 lastPrice, uint256 K, uint256 T, uint256 status)",
  "function buyTokenAMAP(address token, address to, uint256 funds, uint256 minAmount) payable",
  "function sellToken(address token, uint256 amount, uint256 minFunds)",
]);

export const PCS_V2_ROUTER_ABI = parseAbi([
  "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)",
  "function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable",
  "function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
]);

export const PCS_V3_QUOTER_ABI = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);

export const PCS_V3_ROUTER_ABI = parseAbi([
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)) payable returns (uint256 amountOut)",
  "function unwrapWETH9(uint256 amountMinimum, address recipient) payable",
  "function multicall(bytes[] data) payable returns (bytes[] results)",
]);

export const ERC20_APPROVE_ABI = parseAbi([
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);

const MC3_READ_ABI = parseAbi([
  "struct Call3 { address target; bool allowFailure; bytes callData; }",
  "function aggregate3(Call3[] calls) view returns ((bool success, bytes returnData)[] returnData)",
]);

export type EthRpcFn = <T>(method: string, params: unknown[]) => Promise<T>;

export interface FourMemeTokenState {
  readonly isFourMeme: boolean;
  readonly version: bigint;
  readonly tokenManager: string;
  readonly quote: string;
  readonly funds: bigint;
  readonly maxFunds: bigint;
  readonly liquidityAdded: boolean;
  readonly status: bigint;
  readonly isActiveCurve: boolean;
  readonly isBnbPaired: boolean;
  readonly bondingProgressPct: number;
}

const tokenInfoCache = new Map<string, { at: number; state: FourMemeTokenState }>();

/** Exposed strictly for tests to reset 15s Four.meme token info cache. */
export function resetFourMemeInfoCache(): void {
  tokenInfoCache.clear();
}

function parseTokenInfoResult(rawHex: string, status = 0n): FourMemeTokenState {
  const [
    version,
    tokenManager,
    quote,
    _lastPrice,
    _tradingFeeRate,
    _minTradingFee,
    _launchTime,
    _offers,
    _maxOffers,
    funds,
    maxFunds,
    liquidityAdded,
  ] = decodeFunctionResult({
    abi: FOURMEME_HELPER_ABI,
    functionName: "getTokenInfo",
    data: rawHex as `0x${string}`,
  });

  const isFourMeme = version > 0n && tokenManager.toLowerCase() !== ZERO_ADDRESS;
  const isBnbPaired = quote.toLowerCase() === ZERO_ADDRESS;
  const isActiveCurve = isFourMeme && version === 2n && !liquidityAdded && status === 0n;
  const bondingProgressPct =
    !isFourMeme
      ? 0
      : liquidityAdded
        ? 100
        : maxFunds > 0n
          ? Math.min(100, Number((funds * 10_000n) / maxFunds) / 100)
          : 0;

  return {
    isFourMeme,
    version,
    tokenManager,
    quote,
    funds,
    maxFunds,
    liquidityAdded,
    status,
    isActiveCurve,
    isBnbPaired,
    bondingProgressPct,
  };
}

/**
 * Queries Four.meme TokenManagerHelper3.getTokenInfo (and TM2._tokenInfos status for active curves)
 * with a 15-second per-token cache.
 */
export async function getFourMemeTokenInfo(
  tokenAddress: string,
  rpcFn: EthRpcFn,
  nowMs = Date.now(),
): Promise<FourMemeTokenState> {
  const addrLower = tokenAddress.toLowerCase();
  const cached = tokenInfoCache.get(addrLower);
  if (cached && nowMs - cached.at < TOKEN_INFO_TTL_MS) {
    return cached.state;
  }

  const infoCallData = encodeFunctionData({
    abi: FOURMEME_HELPER_ABI,
    functionName: "getTokenInfo",
    args: [addrLower as `0x${string}`],
  });
  const tmCallData = encodeFunctionData({
    abi: FOURMEME_TM2_ABI,
    functionName: "_tokenInfos",
    args: [addrLower as `0x${string}`],
  });

  const [infoHex, tmHex] = await Promise.all([
    rpcFn<string>("eth_call", [{ to: FOURMEME_HELPER_3, data: infoCallData }, "latest"]),
    rpcFn<string>("eth_call", [{ to: FOURMEME_MANAGER_V2, data: tmCallData }, "latest"]).catch(() => null),
  ]);

  let status = 0n;
  if (tmHex && tmHex !== "0x" && tmHex.length >= 66) {
    try {
      const tmDecoded = decodeFunctionResult({
        abi: FOURMEME_TM2_ABI,
        functionName: "_tokenInfos",
        data: tmHex as `0x${string}`,
      });
      status = tmDecoded[12];
    } catch {}
  }

  const state = parseTokenInfoResult(infoHex, status);
  if (tokenInfoCache.size >= TOKEN_INFO_MAX_ENTRIES) {
    const oldest = tokenInfoCache.keys().next().value;
    if (oldest !== undefined) tokenInfoCache.delete(oldest);
  }
  tokenInfoCache.set(addrLower, { at: nowMs, state });
  return state;
}

/**
 * Batch-reads TokenManagerHelper3.getTokenInfo for multiple BSC candidate tokens in one Multicall3 RPC call.
 */
export async function batchGetFourMemeInfo(
  addresses: readonly string[],
  fetchFn: typeof fetch = globalThis.fetch,
  rpcUrl = "https://bsc-rpc.publicnode.com",
): Promise<Map<string, FourMemeTokenState>> {
  const out = new Map<string, FourMemeTokenState>();
  const unique = [...new Set(addresses.map((a) => a.toLowerCase()).filter((a) => /^0x[0-9a-f]{40}$/.test(a)))];
  if (unique.length === 0) return out;

  const calls = unique.map((addr) => ({
    target: FOURMEME_HELPER_3 as `0x${string}`,
    allowFailure: true,
    callData: encodeFunctionData({
      abi: FOURMEME_HELPER_ABI,
      functionName: "getTokenInfo",
      args: [addr as `0x${string}`],
    }),
  }));

  try {
    const mcData = encodeFunctionData({
      abi: MC3_READ_ABI,
      functionName: "aggregate3",
      args: [calls],
    });
    const r = await fetchFn(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_call",
        params: [{ to: BSC_MULTICALL3, data: mcData }, "latest"],
      }),
      signal: AbortSignal.timeout(4_500),
    });
    if (!r.ok) return out;
    const j = (await r.json()) as { result?: string };
    if (!j.result || j.result === "0x") return out;
    const results = decodeFunctionResult({
      abi: MC3_READ_ABI,
      functionName: "aggregate3",
      data: j.result as `0x${string}`,
    });
    for (let i = 0; i < unique.length; i++) {
      const item = results[i];
      if (!item?.success || !item.returnData || item.returnData === "0x") continue;
      try {
        out.set(unique[i]!, parseTokenInfoResult(item.returnData));
      } catch {}
    }
  } catch {}
  return out;
}

export interface FourMemeBuyQuote {
  readonly expectedOut: bigint;
  readonly minAmountOut: bigint;
  readonly to: string;
  readonly value: bigint;
  readonly data: string;
}

/**
 * Quotes an active Four.meme bonding-curve buy via TokenManagerHelper3.tryBuy
 * and builds verified TokenManager2.buyTokenAMAP(token, to, funds, minAmount) calldata (selector 0x7f79f6df).
 */
export async function quoteFourMemeBuy(
  tokenAddress: string,
  fundsWei: bigint,
  recipientW: string,
  slippageBps: number,
  rpcFn: EthRpcFn,
): Promise<FourMemeBuyQuote> {
  if (fundsWei <= 0n) throw new Error("Four.meme buy fundsWei must be positive");
  const tryData = encodeFunctionData({
    abi: FOURMEME_HELPER_ABI,
    functionName: "tryBuy",
    args: [tokenAddress as `0x${string}`, 0n, fundsWei],
  });
  const resHex = await rpcFn<string>("eth_call", [{ to: FOURMEME_HELPER_3, data: tryData }, "latest"]);
  const [tokenManager, quote, estimatedAmount, _estimatedCost, _estimatedFee, amountMsgValue] = decodeFunctionResult({
    abi: FOURMEME_HELPER_ABI,
    functionName: "tryBuy",
    data: resHex as `0x${string}`,
  });

  if (tokenManager.toLowerCase() !== FOURMEME_MANAGER_V2.toLowerCase()) {
    throw new Error(`Unsupported Four.meme tokenManager ${tokenManager}`);
  }
  if (quote.toLowerCase() !== ZERO_ADDRESS) {
    throw new Error(`Four.meme token is paired against ERC-20 quote ${quote}, not native BNB`);
  }
  if (estimatedAmount <= 0n || amountMsgValue <= 0n) {
    throw new Error("Four.meme tryBuy returned zero output (curve may be halted or graduated)");
  }

  const rawMin = (estimatedAmount * BigInt(10_000 - slippageBps)) / 10_000n;
  const minAmountOut = rawMin > 0n ? rawMin : 1n;
  const buyData = encodeFunctionData({
    abi: FOURMEME_TM2_ABI,
    functionName: "buyTokenAMAP",
    args: [tokenAddress as `0x${string}`, recipientW as `0x${string}`, fundsWei, minAmountOut],
  });

  return {
    expectedOut: estimatedAmount,
    minAmountOut,
    to: FOURMEME_MANAGER_V2,
    value: fundsWei,
    data: buyData,
  };
}

export interface FourMemeSellQuote {
  readonly expectedOutWei: bigint;
  readonly minFundsOutWei: bigint;
  readonly to: string;
  readonly spender: string;
  readonly data: string;
}

/**
 * Quotes an active Four.meme bonding-curve sell via TokenManagerHelper3.trySell
 * and builds verified TokenManager2.sellToken(token, amount, minFunds) calldata (selector 0x3e11741f).
 */
export async function quoteFourMemeSell(
  tokenAddress: string,
  sellAmount: bigint,
  slippageBps: number,
  rpcFn: EthRpcFn,
): Promise<FourMemeSellQuote> {
  if (sellAmount <= 0n) throw new Error("Four.meme sell amount must be positive");
  const tryData = encodeFunctionData({
    abi: FOURMEME_HELPER_ABI,
    functionName: "trySell",
    args: [tokenAddress as `0x${string}`, sellAmount],
  });
  const resHex = await rpcFn<string>("eth_call", [{ to: FOURMEME_HELPER_3, data: tryData }, "latest"]);
  const [tokenManager, quote, funds] = decodeFunctionResult({
    abi: FOURMEME_HELPER_ABI,
    functionName: "trySell",
    data: resHex as `0x${string}`,
  });

  if (tokenManager.toLowerCase() !== FOURMEME_MANAGER_V2.toLowerCase()) {
    throw new Error(`Unsupported Four.meme tokenManager ${tokenManager}`);
  }
  if (quote.toLowerCase() !== ZERO_ADDRESS) {
    throw new Error(`Four.meme token is paired against ERC-20 quote ${quote}, not native BNB`);
  }
  if (funds <= 0n) {
    throw new Error("Four.meme trySell returned zero BNB proceeds");
  }

  const rawMin = (funds * BigInt(10_000 - slippageBps)) / 10_000n;
  const minFundsOutWei = rawMin > 0n ? rawMin : 1n;
  const sellData = encodeFunctionData({
    abi: FOURMEME_TM2_ABI,
    functionName: "sellToken",
    args: [tokenAddress as `0x${string}`, sellAmount, minFundsOutWei],
  });

  return {
    expectedOutWei: funds,
    minFundsOutWei,
    to: FOURMEME_MANAGER_V2,
    spender: FOURMEME_MANAGER_V2,
    data: sellData,
  };
}

export interface PancakeSwapBuyQuote {
  readonly expectedOut: bigint;
  readonly minAmountOut: bigint;
  readonly to: string;
  readonly value: bigint;
  readonly data: string;
  readonly venue: "PancakeSwap v3" | "PancakeSwap v2";
}

async function quoteBestPcsV3(
  tokenIn: string,
  tokenOut: string,
  amountIn: bigint,
  rpcFn: EthRpcFn,
): Promise<{ fee: number; amountOut: bigint } | null> {
  const results = await Promise.allSettled(
    PCS_V3_FEE_TIERS.map(async (fee) => {
      const data = encodeFunctionData({
        abi: PCS_V3_QUOTER_ABI,
        functionName: "quoteExactInputSingle",
        args: [
          {
            tokenIn: tokenIn as `0x${string}`,
            tokenOut: tokenOut as `0x${string}`,
            amountIn,
            fee,
            sqrtPriceLimitX96: 0n,
          },
        ],
      });
      const resHex = await rpcFn<string>("eth_call", [{ to: PCS_V3_QUOTER_V2, data }, "latest"]);
      const [amountOut] = decodeFunctionResult({
        abi: PCS_V3_QUOTER_ABI,
        functionName: "quoteExactInputSingle",
        data: resHex as `0x${string}`,
      });
      return { fee, amountOut };
    }),
  );

  let best: { fee: number; amountOut: bigint } | null = null;
  for (const r of results) {
    if (r.status === "fulfilled" && r.value.amountOut > 0n) {
      if (!best || r.value.amountOut > best.amountOut) best = r.value;
    }
  }
  return best;
}

async function quotePcsV2(
  path: readonly [string, string],
  amountIn: bigint,
  rpcFn: EthRpcFn,
): Promise<bigint | null> {
  try {
    const data = encodeFunctionData({
      abi: PCS_V2_ROUTER_ABI,
      functionName: "getAmountsOut",
      args: [amountIn, path as [`0x${string}`, `0x${string}`]],
    });
    const resHex = await rpcFn<string>("eth_call", [{ to: PCS_V2_ROUTER, data }, "latest"]);
    const amounts = decodeFunctionResult({
      abi: PCS_V2_ROUTER_ABI,
      functionName: "getAmountsOut",
      data: resHex as `0x${string}`,
    });
    const out = amounts.at(-1) ?? 0n;
    return out > 0n ? out : null;
  } catch {
    return null;
  }
}

/**
 * Fallback DEX router for graduated Four.meme / standard BEP-20 tokens when Relay v3 returns no route.
 * Compares PancakeSwap V3 (all 4 fee tiers) vs PancakeSwap V2 and picks highest output.
 */
export async function quotePancakeSwapBuy(
  tokenAddress: string,
  amountInWei: bigint,
  recipientW: string,
  slippageBps: number,
  rpcFn: EthRpcFn,
): Promise<PancakeSwapBuyQuote> {
  const [v3Best, v2Out] = await Promise.all([
    quoteBestPcsV3(WBNB_ADDRESS, tokenAddress, amountInWei, rpcFn),
    quotePcsV2([WBNB_ADDRESS, tokenAddress], amountInWei, rpcFn),
  ]);

  const useV3 = Boolean(v3Best && (!v2Out || v3Best.amountOut >= v2Out));
  if (useV3 && v3Best) {
    const rawMin = (v3Best.amountOut * BigInt(10_000 - slippageBps)) / 10_000n;
    const minAmountOut = rawMin > 0n ? rawMin : 1n;
    const data = encodeFunctionData({
      abi: PCS_V3_ROUTER_ABI,
      functionName: "exactInputSingle",
      args: [
        {
          tokenIn: WBNB_ADDRESS as `0x${string}`,
          tokenOut: tokenAddress as `0x${string}`,
          fee: v3Best.fee,
          recipient: recipientW as `0x${string}`,
          amountIn: amountInWei,
          amountOutMinimum: minAmountOut,
          sqrtPriceLimitX96: 0n,
        },
      ],
    });
    return {
      expectedOut: v3Best.amountOut,
      minAmountOut,
      to: PCS_V3_SMART_ROUTER,
      value: amountInWei,
      data,
      venue: "PancakeSwap v3",
    };
  }

  if (v2Out && v2Out > 0n) {
    const rawMin = (v2Out * BigInt(10_000 - slippageBps)) / 10_000n;
    const minAmountOut = rawMin > 0n ? rawMin : 1n;
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
    const data = encodeFunctionData({
      abi: PCS_V2_ROUTER_ABI,
      functionName: "swapExactETHForTokensSupportingFeeOnTransferTokens",
      args: [minAmountOut, [WBNB_ADDRESS as `0x${string}`, tokenAddress as `0x${string}`], recipientW as `0x${string}`, deadline],
    });
    return {
      expectedOut: v2Out,
      minAmountOut,
      to: PCS_V2_ROUTER,
      value: amountInWei,
      data,
      venue: "PancakeSwap v2",
    };
  }

  throw new Error(`No PancakeSwap V2 or V3 liquidity route found for BSC token ${tokenAddress}`);
}

export interface PancakeSwapSellQuote {
  readonly expectedOutWei: bigint;
  readonly minOutWei: bigint;
  readonly spender: string;
  readonly to: string;
  readonly data: string;
  readonly venue: "PancakeSwap v3" | "PancakeSwap v2";
}

export async function quotePancakeSwapSell(
  tokenAddress: string,
  sellAmount: bigint,
  solverAddress: string,
  slippageBps: number,
  rpcFn: EthRpcFn,
): Promise<PancakeSwapSellQuote> {
  const [v3Best, v2Out] = await Promise.all([
    quoteBestPcsV3(tokenAddress, WBNB_ADDRESS, sellAmount, rpcFn),
    quotePcsV2([tokenAddress, WBNB_ADDRESS], sellAmount, rpcFn),
  ]);

  const useV3 = Boolean(v3Best && (!v2Out || v3Best.amountOut >= v2Out));
  if (useV3 && v3Best) {
    const rawMin = (v3Best.amountOut * BigInt(10_000 - slippageBps)) / 10_000n;
    const minOutWei = rawMin > 0n ? rawMin : 1n;
    const swapCall = encodeFunctionData({
      abi: PCS_V3_ROUTER_ABI,
      functionName: "exactInputSingle",
      args: [
        {
          tokenIn: tokenAddress as `0x${string}`,
          tokenOut: WBNB_ADDRESS as `0x${string}`,
          fee: v3Best.fee,
          recipient: PCS_ROUTER_ADDRESS_THIS as `0x${string}`,
          amountIn: sellAmount,
          amountOutMinimum: minOutWei,
          sqrtPriceLimitX96: 0n,
        },
      ],
    });
    const unwrapCall = encodeFunctionData({
      abi: PCS_V3_ROUTER_ABI,
      functionName: "unwrapWETH9",
      args: [minOutWei, solverAddress as `0x${string}`],
    });
    const data = encodeFunctionData({
      abi: PCS_V3_ROUTER_ABI,
      functionName: "multicall",
      args: [[swapCall, unwrapCall]],
    });
    return {
      expectedOutWei: v3Best.amountOut,
      minOutWei,
      spender: PCS_V3_SMART_ROUTER,
      to: PCS_V3_SMART_ROUTER,
      data,
      venue: "PancakeSwap v3",
    };
  }

  if (v2Out && v2Out > 0n) {
    const rawMin = (v2Out * BigInt(10_000 - slippageBps)) / 10_000n;
    const minOutWei = rawMin > 0n ? rawMin : 1n;
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
    const data = encodeFunctionData({
      abi: PCS_V2_ROUTER_ABI,
      functionName: "swapExactTokensForETHSupportingFeeOnTransferTokens",
      args: [sellAmount, minOutWei, [tokenAddress as `0x${string}`, WBNB_ADDRESS as `0x${string}`], solverAddress as `0x${string}`, deadline],
    });
    return {
      expectedOutWei: v2Out,
      minOutWei,
      spender: PCS_V2_ROUTER,
      to: PCS_V2_ROUTER,
      data,
      venue: "PancakeSwap v2",
    };
  }

  throw new Error(`No PancakeSwap V2 or V3 sell liquidity route found for BSC token ${tokenAddress}`);
}

export async function readErc20Allowance(
  tokenAddress: string,
  owner: string,
  spender: string,
  rpcFn: EthRpcFn,
): Promise<bigint> {
  const data = encodeFunctionData({
    abi: ERC20_APPROVE_ABI,
    functionName: "allowance",
    args: [owner as `0x${string}`, spender as `0x${string}`],
  });
  const hex = await rpcFn<string>("eth_call", [{ to: tokenAddress, data }, "latest"]);
  return BigInt(hex && hex !== "0x" ? hex : "0x0");
}

export function encodeErc20Approve(spender: string, amount: bigint): string {
  return encodeFunctionData({
    abi: ERC20_APPROVE_ABI,
    functionName: "approve",
    args: [spender as `0x${string}`, amount],
  });
}
