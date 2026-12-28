/** The brand kit's lockup: the portrait beside the UNRLZD wordmark, each file at its own pixel size. */
export function Logo({ className = "" }: { readonly className?: string }) {
  return (
    <span className={`logo ${className}`} role="img" aria-label="UNRLZD">
      <img src="/brand/pfp-header.png" alt="" className="logo-face" />
      <picture>
        <source media="(min-resolution: 1.5dppx)" srcSet="/brand/wordmark-dots-header-2x.svg" />
        <img src="/brand/wordmark-dots-header-1x.svg" alt="" className="logo-word" />
      </picture>
    </span>
  );
}
