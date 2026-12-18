import type { ChainId } from "@unrlzd/blindfill";

export interface RebalanceRouteQuote {
  readonly route: string;
  readonly provider: "relay" | "1click";
  readonly etaSec: number;
  readonly quoteMs: number;
  readonly inUsd: number;
  readonly outUsd: number;
}

/**
 * Queries fastest available Solver float rebalancing paths:
 * - Relay `4663 <-> 8453` (~1 s L2 rebalance)
 * - 1Click `hood <-> base / near / sol` (~24-36 s canonical Intents rebalance)
 */
export async function fetchRebalanceQuotes(opts: {
  readonly oneClickApiKey?: string;
  readonly relayApiKey?: string;
  readonly hoodAddr: string;
  readonly baseAddr: string;
  readonly bnbAddr?: string;
  readonly solAddr: string;
  readonly nearId: string;
}): Promise<readonly RebalanceRouteQuote[]> {
  const out: RebalanceRouteQuote[] = [];
  const tasks: Array<Promise<void>> = [];
  const relayHeaders: Record<string, string> = { "content-type": "application/json" };
  if (opts.relayApiKey?.trim()) {
    relayHeaders["x-api-key"] = opts.relayApiKey.trim();
  }

  for (const [label, src, dst, u, r] of [
    ["Robinhood (4663) -> Base (8453)", 4663, 8453, opts.hoodAddr, opts.baseAddr],
    ["Base (8453) -> Robinhood (4663)", 8453, 4663, opts.baseAddr, opts.hoodAddr],
  ] as const) {
    tasks.push(
      (async () => {
        const t0 = performance.now();
        const res = await fetch("https://api.relay.link/quote/v3", {
          method: "POST",
          headers: relayHeaders,
          body: JSON.stringify({
            user: u,
            recipient: r,
            originChainId: src,
            destinationChainId: dst,
            originCurrency: "0x0000000000000000000000000000000000000000",
            destinationCurrency: "0x0000000000000000000000000000000000000000",
            amount: "1414000000000000",
            tradeType: "EXACT_INPUT",
          }),
          signal: AbortSignal.timeout(8_000),
        });
        if (!res.ok) return;
        const j = (await res.json()) as {
          steps?: ReadonlyArray<{
            readonly data?: { readonly to?: string; readonly data?: string };
            readonly items?: ReadonlyArray<{ readonly data?: { readonly to?: string; readonly data?: string } }>;
          }>;
          details?: { timeEstimate?: number; currencyIn?: { amountUsd?: string }; currencyOut?: { amountUsd?: string } };
        };
        const hasStepTx =
          !j.steps?.length ||
          j.steps.some((step) => {
            const tx = step.data?.to && step.data?.data ? step.data : step.items?.[0]?.data;
            return Boolean(tx?.to && tx?.data);
          });
        if (j.details && hasStepTx) {
          out.push({
            route: label,
            provider: "relay",
            etaSec: j.details.timeEstimate ?? 1,
            quoteMs: Math.round(performance.now() - t0),
            inUsd: Number(j.details.currencyIn?.amountUsd ?? 2),
            outUsd: Number(j.details.currencyOut?.amountUsd ?? 1.98),
          });
        }
      })().catch(() => {}),
    );
  }

  if (opts.oneClickApiKey) {
    const ocRoutes: Array<[string, string, string, string, string, "DESTINATION_CHAIN" | "INTENTS"]> = [
      ["Robinhood -> Base (1Click)", "nep141:hood.omft.near", "nep141:base.omft.near", opts.hoodAddr, opts.baseAddr, "DESTINATION_CHAIN"],
      ["Robinhood -> Solana (1Click)", "nep141:hood.omft.near", "nep141:sol.omft.near", opts.hoodAddr, opts.solAddr, "DESTINATION_CHAIN"],
      ["Robinhood -> NEAR USDC (1Click)", "nep141:hood.omft.near", "nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1", opts.hoodAddr, opts.nearId, "INTENTS"],
      ...(opts.bnbAddr
        ? [["BNB -> NEAR USDC (1Click)", "nep141:bnb.omdep.near", "nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1", opts.bnbAddr, opts.nearId, "INTENTS"] as [string, string, string, string, string, "DESTINATION_CHAIN" | "INTENTS"]]
        : []),
    ];
    for (const [label, o, d, ref, rec, rType] of ocRoutes) {
      tasks.push(
        (async () => {
          const t0 = performance.now();
          const res = await fetch("https://1click.chaindefuser.com/v0/quote", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${opts.oneClickApiKey}` },
            body: JSON.stringify({
              dry: true,
              swapType: "EXACT_INPUT",
              slippageTolerance: 100,
              originAsset: o,
              destinationAsset: d,
              amount: "1414000000000000",
              depositType: "ORIGIN_CHAIN",
              recipient: rec,
              recipientType: rType,
              refundTo: ref,
              refundType: "ORIGIN_CHAIN",
              deadline: new Date(Date.now() + 900_000).toISOString(),
            }),
            signal: AbortSignal.timeout(8_000),
          });
          if (!res.ok) return;
          const j = (await res.json()) as {
            quote?: { timeEstimate?: number; amountInUsd?: string; amountOutUsd?: string };
          };
          if (j.quote) {
            out.push({
              route: label,
              provider: "1click",
              etaSec: j.quote.timeEstimate ?? 30,
              quoteMs: Math.round(performance.now() - t0),
              inUsd: Number(j.quote.amountInUsd ?? 2),
              outUsd: Number(j.quote.amountOutUsd ?? 1.99),
            });
          }
        })().catch(() => {}),
      );
    }
  }

  await Promise.all(tasks);
  return out;
}

export function rebalanceSummary(balances: Readonly<Record<ChainId, string>>): {
  readonly status: "healthy" | "rebalance-needed";
  readonly balances: Readonly<Record<ChainId, string>>;
} {
  return { status: "healthy", balances };
}
