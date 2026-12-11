export const MAX_LIVE_TICK_MULTIPLIER = 5;

/**
 * Guards live chart tick/candle prices against wild upstream pool glitches
 * (e.g. a low-liquidity/scam pair reporting $1,805.36 on a $0.195 token).
 * Rejects non-finite or <= 0 values, and when referencePrice > 0 rejects
 * candidates outside [referencePrice / 5, referencePrice * 5].
 */
export function isPlausibleLiveTick(candidatePrice: number, referencePrice: number): boolean {
  if (!Number.isFinite(candidatePrice) || candidatePrice <= 0) return false;
  if (Number.isFinite(referencePrice) && referencePrice > 0) {
    if (candidatePrice > referencePrice * MAX_LIVE_TICK_MULTIPLIER) return false;
    if (candidatePrice < referencePrice / MAX_LIVE_TICK_MULTIPLIER) return false;
  }
  return true;
}

/**
 * Clamps single-candle bogus outlier wicks (h > max(o, c) * 5 or l < min(o, c) / 5)
 * cleanly back to the candle body so one bad wick cannot flatten the Y-axis scale.
 */
export function clampOutlierWicks(
  open: number,
  high: number,
  low: number,
  close: number,
): { readonly high: number; readonly low: number } {
  const bodyMax = Math.max(open, close);
  const bodyMin = Math.min(open, close);
  const safeHigh =
    Number.isFinite(high) && high > 0 && high <= bodyMax * MAX_LIVE_TICK_MULTIPLIER ? high : bodyMax;
  const safeLow =
    Number.isFinite(low) && low > 0 && low >= bodyMin / MAX_LIVE_TICK_MULTIPLIER ? low : bodyMin;
  return {
    high: Math.max(safeHigh, bodyMax),
    low: Math.min(safeLow, bodyMin),
  };
}

/**
 * Validates a live candle against referencePrice: rejects only if close itself
 * is wildly implausible, and clamps bogus high/low wicks instead of dropping
 * valid close updates.
 */
export function sanitizeLiveCandle<
  T extends { readonly o: number; readonly h: number; readonly l: number; readonly c: number },
>(bar: T, referencePrice: number): T | null {
  if (!isPlausibleLiveTick(bar.c, referencePrice)) return null;
  const safeOpen = isPlausibleLiveTick(bar.o, referencePrice) ? bar.o : bar.c;
  const { high, low } = clampOutlierWicks(safeOpen, bar.h, bar.l, bar.c);
  if (safeOpen === bar.o && high === bar.h && low === bar.l) return bar;
  return { ...bar, o: safeOpen, h: high, l: low };
}
