/**
 * UNRLZD dot-matrix wordmark for Share Cards (ported from apps/terminal/src/components/share/brand.ts).
 * Small tier at pitch 4 (268 x 64 px), served from /share-art/logo/wordmark-small-p4-1x.svg.
 *
 * Pixel-exact seam in wordmark-small-p4-1x.svg:
 * '$' ends at x=43.96, 'U' left vertical stem starts at x=44.00.
 * Cropping sx=44, sw=224 draws pure pitch-4 dot-matrix "UNRLZD" with zero leading '$'.
 */
export const LOGO = {
  src: "/share-art/logo/wordmark-small-p4-1x.svg",
  w: 268,
  h: 64,
  sx: 44,
  sw: 224,
  topDotY: 5.1,
  /** First and last dot's x, top and bottom dot's y, in file pixels */
  dots: [6.9, 262.5, 5.1, 58.7] as const,
} as const;

let cachedLogo: Promise<HTMLImageElement | null> | null = null;

/** The wordmark image; null if it cannot be fetched (card draws without it, never fails). */
export function loadLogo(): Promise<HTMLImageElement | null> {
  cachedLogo ??= new Promise((res) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => res(img);
    img.onerror = () => {
      cachedLogo = null;
      res(null);
    };
    img.src = LOGO.src;
  });
  return cachedLogo;
}
