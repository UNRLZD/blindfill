export interface StealthSplitSlice {
  readonly sliceIndex: number;
  readonly walletIndex: number;
  readonly weightBps: number;
  readonly amount: string;
  readonly delayMs: number;
}

export interface StealthSplitPlan {
  readonly totalAmount: string;
  readonly sliceCount: number;
  readonly slices: readonly StealthSplitSlice[];
  readonly totalWindowMs: number;
}

export interface StealthSplitOptions {
  readonly totalAmount: bigint | string;
  readonly minSplits?: number;
  readonly maxSplits?: number;
  readonly minStepDelayMs?: number;
  readonly maxStepDelayMs?: number;
  readonly startWalletIndex?: number;
  readonly randFn?: () => number;
}

function randomIntInclusive(min: number, max: number, randFn: () => number): number {
  return Math.floor(randFn() * (max - min + 1)) + min;
}

/**
 * Generates a Stealth Split execution plan dividing one order across 2-5 fresh wallets
 * with randomized odd weights (e.g. 27% / 41% / 32%) and jittered block-staggered delays
 * so Bubblemaps and copy-bots see unrelated fresh holders entering across different blocks.
 */
export function planStealthSplit(opts: StealthSplitOptions): StealthSplitPlan {
  const total = BigInt(opts.totalAmount);
  if (total <= 0n) throw new Error("Stealth Split totalAmount must be > 0");

  const minSplits = Math.max(2, opts.minSplits ?? 2);
  const maxSplits = Math.min(5, Math.max(minSplits, opts.maxSplits ?? 4));
  const minDelay = opts.minStepDelayMs ?? 3_500;
  const maxDelay = opts.maxStepDelayMs ?? 12_000;
  const startIdx = opts.startWalletIndex ?? 0;
  const randFn = opts.randFn ?? (() => {
    const arr = new Uint32Array(1);
    crypto.getRandomValues(arr);
    return arr[0]! / 0x100000000;
  });

  const k = randomIntInclusive(minSplits, maxSplits, randFn);
  // Pick odd raw weights between 15 and 49 so allocations never look uniform (50/50 or 33/33/33)
  const raw = Array.from({ length: k }, () => randomIntInclusive(15, 49, randFn) | 1);
  const rawSum = raw.reduce((a, b) => a + b, 0);

  const bps = raw.map((w) => Math.floor((w * 10_000) / rawSum));
  const bpsSum = bps.reduce((a, b) => a + b, 0);
  bps[k - 1]! += 10_000 - bpsSum;

  let allocated = 0n;
  let cumulativeDelay = 0;
  const slices: StealthSplitSlice[] = [];

  for (let i = 0; i < k; i++) {
    const isLast = i === k - 1;
    const amt = isLast ? total - allocated : (total * BigInt(bps[i]!)) / 10_000n;
    allocated += amt;
    if (i > 0) cumulativeDelay += randomIntInclusive(minDelay, maxDelay, randFn);
    slices.push({
      sliceIndex: i,
      walletIndex: startIdx + i,
      weightBps: bps[i]!,
      amount: amt.toString(),
      delayMs: cumulativeDelay,
    });
  }

  return {
    totalAmount: total.toString(),
    sliceCount: k,
    slices,
    totalWindowMs: cumulativeDelay,
  };
}
