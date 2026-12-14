import { useEffect, useState } from "react";
import { ArrowDown, ArrowUp, ArrowUpRight, Check, Code2, Copy, ShieldCheck, Zap } from "lucide-react";
import { toast } from "sonner";
import type { AttestationReport } from "@unrlzd/blindfill";
import { evaluateLiveAttestation, type RebalanceRoute } from "../api.js";
import { DotEnclaveRing, HalftoneDotField, InteractiveNearDots } from "./UnrlzdDotArt.js";
import "../styles/poc.css";

const RAW_SNIPPET = `import { BlindFillClient, deriveFarAccount, deriveFreshWallet } from "@unrlzd/blindfill";

const far = deriveFarAccount(deviceRoot);
const freshW = deriveFreshWallet(deviceRoot, "solana", tradeIndex);

const quote = await client.quote({
  chain: "solana", side: "buy", tokenIn: USDC, tokenOut: MINT,
  amountIn: "2000000", slippageBps: 300,
  builderCode: "my-bot", builderFeeBps: 25,
});

const fill = await client.fill({
  quoteId: quote.quoteId, recipientW: freshW.address,
  signedPaymentIntent: far.signRawPayload(quote.unsignedPaymentPayload),
  depositAddress: quote.depositAddress,
});`;

interface DestinationVenue {
  readonly chain: string;
  readonly chainIcon: string;
  readonly chainRound?: boolean;
  readonly dex: string;
  readonly dexIcon: string;
  readonly dexRound?: boolean;
  readonly rpc?: { readonly label: string; readonly icon: string };
}

const DESTINATION_VENUES: readonly DestinationVenue[] = [
  {
    chain: "Solana",
    chainIcon: "/chains/sol.png",
    chainRound: true,
    dex: "Jupiter",
    dexIcon: "/logos/jupiter.jpg",
    dexRound: true,
    rpc: { label: "Helius", icon: "/logos/helius.png" },
  },
  {
    chain: "Base",
    chainIcon: "/chains/base.svg",
    dex: "Aerodrome",
    dexIcon: "/logos/aerodrome.png",
    dexRound: true,
  },
  {
    chain: "Robinhood",
    chainIcon: "/chains/hood.svg",
    dex: "Uniswap",
    dexIcon: "/logos/uni.svg",
  },
  {
    chain: "NEAR",
    chainIcon: "/chains/near.svg",
    dex: "Rhea",
    dexIcon: "/logos/rhea-mark.svg",
  },
];

const LIVE_SPECS = [
  { label: "Enclave", value: "Attested Intel TDX Enclave (Phala dstack) live on mainnet" },
  { label: "Execution", value: "4 chains live on mainnet (SOL, BASE, HOOD, NEAR)" },
  { label: "Settlement", value: "$0.000 private shard fee · 0 public deposit links" },
  { label: "Measured Speed", value: "≈ 3.5-4.8 s end-to-end fills (1Click HTTP transport)" },
  { label: "Custody", value: "$0 resting custody · client-derived fresh W wallets" },
  { label: "Developer SDK", value: "@unrlzd/blindfill (7.7 KB gzip, MIT/Apache-2.0)" },
] as const;

const SLOT_UNLOCK_SPECS = [
  { label: "Chain Reach", value: "Every chain NEAR Intents reaches (35+ chains)" },
  { label: "Direct Clearing", value: "Direct Solver Bus WS removes the 1Click HTTP hop" },
  {
    label: "Target Speed",
    value: "Targets 0.76-2.25 s across Base, Robinhood, and Solana (≈ 0.2-0.4 s direct WS finality + measured chain fills)",
  },
  { label: "Liquidity Scale", value: "Multi-Solver Depth & shared NEAR Intents market-maker liquidity" },
  { label: "Ecosystem Flow", value: "Every NEAR Intents wallet, bot, and Builder Code partner" },
] as const;

function routeChainIcons(routeText: string): readonly string[] {
  const lower = routeText.toLowerCase();
  const icons: string[] = [];
  if (lower.includes("sol")) icons.push("/chains/sol.png");
  if (lower.includes("base")) icons.push("/chains/base.svg");
  if (lower.includes("robin") || lower.includes("hood")) icons.push("/chains/hood.svg");
  if (lower.includes("near")) icons.push("/chains/near.svg");
  if (icons.length === 0) icons.push("/logos/usdc.svg");
  return icons.slice(0, 2);
}

function useNearDotsSize(): 88 | 112 | 148 {
  const resolveSize = (): 88 | 112 | 148 => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return 148;
    if (window.matchMedia("(max-width: 768px)").matches) return 88;
    if (window.matchMedia("(max-width: 1024px)").matches) return 112;
    return 148;
  };

  const [size, setSize] = useState<88 | 112 | 148>(resolveSize);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mqPhone = window.matchMedia("(max-width: 768px)");
    const mqTablet = window.matchMedia("(max-width: 1024px)");
    const update = () => {
      setSize(mqPhone.matches ? 88 : mqTablet.matches ? 112 : 148);
    };
    update();
    mqPhone.addEventListener("change", update);
    mqTablet.addEventListener("change", update);
    return () => {
      mqPhone.removeEventListener("change", update);
      mqTablet.removeEventListener("change", update);
    };
  }, []);

  return size;
}

export function SdkPreviewTab(props: {
  readonly attestation: AttestationReport | null;
  readonly rebalanceRoutes: readonly RebalanceRoute[];
}) {
  const [copied, setCopied] = useState(false);
  const nearDotsSize = useNearDotsSize();
  const attEval = evaluateLiveAttestation(props.attestation);
  const isTdxLive = attEval.verified;
  const enclaveNodeLabel =
    props.attestation?.mode === "phase1-non-tee" ? "Phase 1: Non-TEE Preview" : "Live: Sealed Enclave";

  function copySnippet() {
    navigator.clipboard?.writeText(RAW_SNIPPET).then(() => {
      setCopied(true);
      toast.success("@unrlzd/blindfill snippet copied");
      setTimeout(() => setCopied(false), 1600);
    }).catch(() => {});
  }

  return (
    <div className="ep-page">
      {/* 1. Hero + Bespoke Technical Vector SVG Protocol Schematic */}
      <section className="ep-hero-full">
        <HalftoneDotField variant="header" focalX={0.86} focalY={0.28} opacity={0.72} className="ep-hero-halftone" />

        <div className="ep-sdk-hero-top">
          <h1 className="ep-h1 ep-sdk-hero-title">
            Private spot execution across 4 chains (up to every chain Intents reach), cleared on NEAR Intents.
          </h1>

          <div className="ep-sdk-hero-sculpture">
            <InteractiveNearDots size={nearDotsSize} />
          </div>

          <p className="ep-lead ep-sdk-hero-lead">
            UNRLZD BlindFill routes retail spot flow across Solana, Base, Robinhood, and NEAR through one self-custodial NEAR Intents balance and settles tokens into unlinkable client wallets.
          </p>
        </div>

        {/* Desktop & Tablet Technical SVG Blueprint */}
        <div className="ep-svg-blueprint" aria-label="NEAR Confidential Intents protocol architecture schematic">
          <HalftoneDotField variant="plate" focalX={0.37} focalY={0.5} opacity={0.78} className="ep-blueprint-halftone" />
          <svg
            viewBox="0 0 1120 340"
            className="ep-blueprint-svg"
            role="img"
            aria-label="Technical protocol diagram showing 35+ deposit chains and UNRLZD clients routing through NEAR Confidential Intents and BlindFill Solver to Solana, Base, Robinhood, NEAR, and any chain NEAR Intents reaches (35+ chains)"
          >
            <defs>
              <radialGradient id="hubHalo" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="#ffffff" stopOpacity="0.065" />
                <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
              </radialGradient>

              <linearGradient id="hubCardBg" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#161616" />
                <stop offset="100%" stopColor="#101010" />
              </linearGradient>

              <marker id="arrSilver" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="#d4d4d4" />
              </marker>
              <marker id="arrMono" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="#a3a3a1" />
              </marker>
              <marker id="arrDim" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="#70706e" />
              </marker>
              <marker id="arrLeftDim" viewBox="0 0 10 10" refX="2" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                <path d="M 9 1.5 L 1.5 5 L 9 8.5 z" fill="#70706e" />
              </marker>

              {/* Circular & rounded logo clip paths */}
              <clipPath id="clipUsdc"><circle cx="42" cy="73" r="8" /></clipPath>
              <clipPath id="clipEth"><circle cx="56" cy="73" r="8" /></clipPath>
              <clipPath id="clipSolIn"><circle cx="70" cy="73" r="8" /></clipPath>
              <clipPath id="clipNearIntents"><rect x="312" y="89" width="34" height="34" rx="7" /></clipPath>
              <clipPath id="clipSolOut"><circle cx="920" cy="44" r="10" /></clipPath>
              <clipPath id="clipJup"><circle cx="945" cy="55" r="6.5" /></clipPath>
              <clipPath id="clipHelius"><circle cx="1024" cy="55" r="6.5" /></clipPath>
              <clipPath id="clipAero"><circle cx="945" cy="118" r="6.5" /></clipPath>
              <clipPath id="clipAnyIntents"><rect x="910" y="286" width="20" height="20" rx="5" /></clipPath>
            </defs>

            {/* Subtle radial halo behind NEAR Confidential Intents hub */}
            <circle cx="412" cy="170" r="142" fill="url(#hubHalo)" />

            {/* LEFT INGRESS BEZIER CURVES (x=224 -> x=290) */}
            <path d="M 224 85 C 260 85, 256 149, 290 153" fill="none" stroke="#424240" strokeWidth="1.25" markerEnd="url(#arrDim)" />
            <path d="M 224 170 L 290 170" fill="none" stroke="#525250" strokeWidth="1.25" markerEnd="url(#arrSilver)" />
            <path d="M 224 255 C 260 255, 256 191, 290 187" fill="none" stroke="#424240" strokeWidth="1.25" markerEnd="url(#arrDim)" />

            <path d="M 224 85 C 260 85, 256 149, 290 153" fill="none" stroke="#d4d4d4" strokeWidth="1.2" strokeOpacity="0.45" className="ep-svg-flow" />
            <path d="M 224 170 L 290 170" fill="none" stroke="#d4d4d4" strokeWidth="1.25" strokeOpacity="0.6" className="ep-svg-flow" />
            <path d="M 224 255 C 260 255, 256 191, 290 187" fill="none" stroke="#d4d4d4" strokeWidth="1.2" strokeOpacity="0.45" className="ep-svg-flow" />

            {/* LEFT INGRESS NODE 1: 35+ Deposit Chains */}
            <rect x="20" y="51" width="204" height="68" rx="8" fill="#111111" stroke="rgba(255,255,255,0.14)" />
            <image href="/chains/usdc.svg" x="34" y="65" width="16" height="16" clipPath="url(#clipUsdc)" />
            <image href="/logos/eth.svg" x="48" y="65" width="16" height="16" clipPath="url(#clipEth)" />
            <image href="/chains/sol.png" x="62" y="65" width="16" height="16" clipPath="url(#clipSolIn)" preserveAspectRatio="xMidYMid slice" />
            <circle cx="70" cy="73" r="8" fill="none" stroke="rgba(255,255,255,0.18)" strokeWidth="0.85" />
            <text x="86" y="77" fill="#f4f4f2" fontSize="12" fontFamily="Schibsted Grotesk, sans-serif" fontWeight="600">
              35+ Deposit Chains
            </text>
            <text x="34" y="101" fill="#828280" fontSize="10" fontFamily="Chivo Mono, monospace">
              One private funding balance
            </text>

            {/* LEFT INGRESS NODE 2: UNRLZD Terminal & SDK */}
            <rect x="20" y="136" width="204" height="68" rx="8" fill="#111111" stroke="rgba(255,255,255,0.14)" />
            <image href="/brand/mark-dots-header-1.25x.svg" x="34" y="150" width="18" height="18" />
            <text x="58" y="163" fill="#f4f4f2" fontSize="12" fontFamily="Schibsted Grotesk, sans-serif" fontWeight="600">
              UNRLZD Terminal &amp; SDK
            </text>
            <text x="34" y="186" fill="#828280" fontSize="10" fontFamily="Chivo Mono, monospace">
              Client-signed · local keys
            </text>

            {/* LEFT INGRESS NODE 3: Zero Bridging at Tap */}
            <rect x="20" y="221" width="204" height="68" rx="8" fill="#111111" stroke="rgba(255,255,255,0.14)" />
            <path d="M 41 236 L 35 245 H 41 L 39 252 L 47 242 H 41 Z" fill="#f4f4f2" />
            <text x="56" y="248" fill="#f4f4f2" fontSize="12" fontFamily="Schibsted Grotesk, sans-serif" fontWeight="600">
              Zero Bridging at Tap
            </text>
            <text x="34" y="271" fill="#828280" fontSize="10" fontFamily="Chivo Mono, monospace">
              No pre-warmed wallets or gas
            </text>

            {/* CENTER HUB: NEAR Confidential Intents (Pure monochrome architectural hub) */}
            <rect x="294" y="67" width="236" height="206" rx="10" fill="url(#hubCardBg)" stroke="rgba(255,255,255,0.28)" strokeWidth="1.2" />
            <image href="/logos/near-intents.jpg" x="312" y="89" width="34" height="34" clipPath="url(#clipNearIntents)" preserveAspectRatio="xMidYMid slice" />
            <text x="356" y="103" fill="#f4f4f2" fontSize="14" fontFamily="Schibsted Grotesk, sans-serif" fontWeight="700">
              NEAR Confidential
            </text>
            <text x="356" y="120" fill="#f4f4f2" fontSize="14" fontFamily="Schibsted Grotesk, sans-serif" fontWeight="700">
              Intents
            </text>
            <text x="312" y="146" fill="#b5b5b3" fontSize="10.5" fontFamily="Chivo Mono, monospace">
              intents.far private shard
            </text>
            <line x1="312" y1="161" x2="512" y2="161" stroke="rgba(255,255,255,0.1)" />
            <text x="312" y="185" fill="#f4f4f2" fontSize="10.5" fontFamily="Chivo Mono, monospace">
              $0.000 fee · 0 public txs
            </text>
            <text x="312" y="207" fill="#a3a3a1" fontSize="10.5" fontFamily="Chivo Mono, monospace">
              SHIELD screened · PBFT
            </text>
            <text x="312" y="229" fill="#828280" fontSize="10" fontFamily="Chivo Mono, monospace">
              Unified private USDC vault
            </text>
            <text x="312" y="255" fill="#d4d4d2" fontSize="10" fontFamily="Chivo Mono, monospace">
              Self-custodial clearing layer
            </text>

            {/* BIDIRECTIONAL SETTLEMENT BUS (x=530 -> x=628) */}
            <path d="M 530 153 L 625 153" fill="none" stroke="rgba(255,255,255,0.34)" strokeWidth="1.35" markerEnd="url(#arrSilver)" />
            <path d="M 530 153 L 625 153" fill="none" stroke="#f4f4f2" strokeWidth="1.4" strokeOpacity="0.68" className="ep-svg-flow" />
            <text x="579" y="141" textAnchor="middle" fill="#d4d4d2" fontSize="9" fontFamily="Chivo Mono, monospace">
              intents.far pay
            </text>

            <path d="M 533 187 L 628 187" fill="none" stroke="#525250" strokeWidth="1.2" strokeDasharray="3 3" markerStart="url(#arrLeftDim)" />
            <text x="580" y="204" textAnchor="middle" fill="#848482" fontSize="9" fontFamily="Chivo Mono, monospace">
              sell credit
            </text>

            {/* MID-RIGHT NODE: BlindFill Fast-Fill Solver */}
            <rect x="630" y="79" width="202" height="182" rx="10" fill="#131313" stroke="rgba(255,255,255,0.16)" strokeWidth="1.1" />
            <image href="/brand/mark-dots-header-1.25x.svg" x="646" y="97" width="22" height="22" />
            <text x="676" y="108" fill="#f4f4f2" fontSize="13.5" fontFamily="Schibsted Grotesk, sans-serif" fontWeight="700">
              BlindFill Solver
            </text>
            <text x="676" y="123" fill="#8e8e8c" fontSize="9.5" fontFamily="Chivo Mono, monospace">
              Fast-Fill Router
            </text>
            <line x1="646" y1="139" x2="816" y2="139" stroke="rgba(255,255,255,0.09)" />
            <text x="646" y="161" fill="#e2e2e0" fontSize="10.5" fontFamily="Schibsted Grotesk, sans-serif">
              Working float execution
            </text>
            <text x="646" y="181" fill="#a3a3a1" fontSize="10.5" fontFamily="Schibsted Grotesk, sans-serif">
              Atomic multi-chain DEX fills
            </text>
            <text x="646" y="201" fill="#828280" fontSize="10" fontFamily="Chivo Mono, monospace">
              $0 resting user custody
            </text>
            <rect x="646" y="217" width="170" height="28" rx="6" fill="#0b0b0b" stroke="rgba(255,255,255,0.18)" />
            <text x="731" y="235" textAnchor="middle" fill="#c8c8c6" fontSize="9.5" fontFamily="Chivo Mono, monospace">
              {enclaveNodeLabel}
            </text>

            {/* RIGHT EGRESS BEZIER FAN-OUT (x=832 -> x=894) */}
            <path d="M 832 122 C 864 122, 864 44, 894 44" fill="none" stroke="#525250" strokeWidth="1.25" markerEnd="url(#arrSilver)" />
            <path d="M 832 146 C 864 146, 864 107, 894 107" fill="none" stroke="#525250" strokeWidth="1.25" markerEnd="url(#arrSilver)" />
            <path d="M 832 170 L 894 170" fill="none" stroke="#525250" strokeWidth="1.25" markerEnd="url(#arrSilver)" />
            <path d="M 832 194 C 864 194, 864 233, 894 233" fill="none" stroke="#525250" strokeWidth="1.25" markerEnd="url(#arrSilver)" />
            <path d="M 832 218 C 864 218, 864 296, 894 296" fill="none" stroke="#767674" strokeWidth="1.25" strokeDasharray="4 4" markerEnd="url(#arrMono)" />

            <path d="M 832 122 C 864 122, 864 44, 894 44" fill="none" stroke="#d4d4d4" strokeWidth="1.25" strokeOpacity="0.6" className="ep-svg-flow" />
            <path d="M 832 146 C 864 146, 864 107, 894 107" fill="none" stroke="#d4d4d4" strokeWidth="1.25" strokeOpacity="0.6" className="ep-svg-flow" />
            <path d="M 832 170 L 894 170" fill="none" stroke="#d4d4d4" strokeWidth="1.25" strokeOpacity="0.6" className="ep-svg-flow" />
            <path d="M 832 194 C 864 194, 864 233, 894 233" fill="none" stroke="#d4d4d4" strokeWidth="1.25" strokeOpacity="0.6" className="ep-svg-flow" />

            {/* RIGHT DESTINATION 1: Solana (Circular sol.png + Jupiter + Helius) */}
            <rect x="898" y="17" width="202" height="54" rx="8" fill="#111111" stroke="rgba(255,255,255,0.14)" />
            <image href="/chains/sol.png" x="910" y="34" width="20" height="20" clipPath="url(#clipSolOut)" preserveAspectRatio="xMidYMid slice" />
            <circle cx="920" cy="44" r="10" fill="none" stroke="rgba(255,255,255,0.18)" strokeWidth="0.9" />
            <text x="938" y="38" fill="#f4f4f2" fontSize="12.5" fontFamily="Schibsted Grotesk, sans-serif" fontWeight="600">
              Solana
            </text>
            <image href="/logos/jupiter.jpg" x="938.5" y="48.5" width="13" height="13" clipPath="url(#clipJup)" preserveAspectRatio="xMidYMid slice" />
            <text x="956" y="59" fill="#8f8f8d" fontSize="9.5" fontFamily="Chivo Mono, monospace">
              Jupiter
            </text>
            <image href="/logos/helius.png" x="1017.5" y="48.5" width="13" height="13" clipPath="url(#clipHelius)" preserveAspectRatio="xMidYMid slice" />
            <text x="1035" y="59" fill="#8f8f8d" fontSize="9.5" fontFamily="Chivo Mono, monospace">
              Helius
            </text>

            {/* RIGHT DESTINATION 2: Base (base.svg + Aerodrome) */}
            <rect x="898" y="80" width="202" height="54" rx="8" fill="#111111" stroke="rgba(255,255,255,0.14)" />
            <image href="/chains/base.svg" x="910" y="97" width="20" height="20" />
            <text x="938" y="101" fill="#f4f4f2" fontSize="12.5" fontFamily="Schibsted Grotesk, sans-serif" fontWeight="600">
              Base
            </text>
            <image href="/logos/aerodrome.png" x="938.5" y="111.5" width="13" height="13" clipPath="url(#clipAero)" preserveAspectRatio="xMidYMid slice" />
            <text x="956" y="122" fill="#8f8f8d" fontSize="9.5" fontFamily="Chivo Mono, monospace">
              Aerodrome · Fresh W
            </text>

            {/* RIGHT DESTINATION 3: Robinhood (hood.svg + Uniswap) */}
            <rect x="898" y="143" width="202" height="54" rx="8" fill="#111111" stroke="rgba(255,255,255,0.14)" />
            <image href="/chains/hood.svg" x="910" y="160" width="20" height="20" />
            <text x="938" y="164" fill="#f4f4f2" fontSize="12.5" fontFamily="Schibsted Grotesk, sans-serif" fontWeight="600">
              Robinhood
            </text>
            <image href="/logos/uni.svg" x="938" y="174.5" width="13" height="13" />
            <text x="956" y="185" fill="#8f8f8d" fontSize="9.5" fontFamily="Chivo Mono, monospace">
              Uniswap · Fresh W
            </text>

            {/* RIGHT DESTINATION 4: NEAR (near.svg + Rhea) */}
            <rect x="898" y="206" width="202" height="54" rx="8" fill="#111111" stroke="rgba(255,255,255,0.14)" />
            <image href="/chains/near.svg" x="910" y="223" width="20" height="20" />
            <text x="938" y="227" fill="#f4f4f2" fontSize="12.5" fontFamily="Schibsted Grotesk, sans-serif" fontWeight="600">
              NEAR
            </text>
            <image href="/logos/rhea-mark.svg" x="938" y="237.5" width="13" height="13" />
            <text x="956" y="248" fill="#8f8f8d" fontSize="9.5" fontFamily="Chivo Mono, monospace">
              Rhea · Fresh W
            </text>

            {/* RIGHT DESTINATION 5: Any Intents Chain (Expandable multi-chain rail) */}
            <rect x="898" y="269" width="202" height="54" rx="8" fill="#0d0d0d" stroke="rgba(255,255,255,0.24)" strokeDasharray="3 3" />
            <image href="/logos/near-intents.jpg" x="910" y="286" width="20" height="20" clipPath="url(#clipAnyIntents)" preserveAspectRatio="xMidYMid slice" />
            <rect x="910" y="286" width="20" height="20" rx="5" fill="none" stroke="rgba(255,255,255,0.18)" strokeWidth="0.9" />
            <text x="938" y="290" fill="#f4f4f2" fontSize="12" fontFamily="Schibsted Grotesk, sans-serif" fontWeight="600">
              Any Intents Chain
            </text>
            <text x="1088" y="289" textAnchor="end" fill="#a3a3a1" fontSize="9.5" fontFamily="Chivo Mono, monospace">
              35+
            </text>
            <text x="938" y="311" fill="#8f8f8d" fontSize="9.2" fontFamily="Chivo Mono, monospace">
              All chains Intents reach
            </text>
          </svg>
        </div>

        {/* Technical Mobile Vertical Architecture Blueprint (<= 959px) */}
        <div className="ep-hub-mobile" aria-label="NEAR Confidential Intents flow summary">
          <HalftoneDotField
            variant="plate"
            focalX={0.5}
            focalY={0.42}
            opacity={0.62}
            className="ep-blueprint-halftone"
          />

          <div className="ep-hub-mob-inner">
            {/* Stage 1: Ingress */}
            <div className="ep-hub-mob-card">
              <div className="ep-hub-mob-top">
                <span className="ep-logo-stack">
                  <img src="/chains/usdc.svg" alt="" width={16} height={16} />
                  <img src="/logos/eth.svg" alt="" width={16} height={16} />
                  <img src="/chains/sol.png" alt="" width={16} height={16} className="ep-sol-ring" />
                </span>
                <span className="ep-hub-title">35+ Deposit Chains · UNRLZD &amp; SDK</span>
              </div>
              <div className="ep-hub-sub num">One private balance · Client-signed · Zero bridging</div>
            </div>

            {/* Connector: Ingress -> Intents Hub */}
            <div className="ep-hub-mob-conn" aria-hidden="true">
              <span className="ep-hub-mob-rail" />
              <span className="ep-hub-mob-conn-lbl num">
                <ArrowDown size={11} strokeWidth={2.2} />
                <span>client-signed intent</span>
              </span>
            </div>

            {/* Stage 2: Core Hub */}
            <div className="ep-hub-mob-card is-core">
              <div className="ep-hub-mob-top">
                <img src="/logos/near-intents.jpg" alt="NEAR Intents" width={24} height={24} className="ep-logo-sq" />
                <div className="ep-hub-mob-core-meta">
                  <span className="ep-hub-core-name">NEAR Confidential Intents</span>
                  <span className="ep-hub-core-sub num">intents.far private shard</span>
                </div>
              </div>
              <div className="ep-hub-mob-specs num">
                <span>$0.000 fee · 0 public txs</span>
                <span>SHIELD screened · PBFT</span>
              </div>
            </div>

            {/* Connector: Bidirectional Settlement Bus */}
            <div className="ep-hub-mob-bus" aria-hidden="true">
              <div className="ep-hub-mob-bus-leg is-pay num">
                <span className="ep-hub-mob-rail is-bright" />
                <span className="ep-hub-mob-bus-lbl">
                  <ArrowDown size={11} strokeWidth={2.3} />
                  <span>intents.far pay</span>
                </span>
              </div>
              <div className="ep-hub-mob-bus-leg is-credit num">
                <span className="ep-hub-mob-rail is-dashed" />
                <span className="ep-hub-mob-bus-lbl">
                  <ArrowUp size={11} strokeWidth={2} />
                  <span>sell credit</span>
                </span>
              </div>
            </div>

            {/* Stage 3: BlindFill Solver */}
            <div className="ep-hub-mob-card is-solver">
              <div className="ep-hub-mob-top">
                <img src="/brand/mark-dots-header-1.25x.svg" alt="BlindFill" width={20} height={20} />
                <div className="ep-hub-mob-core-meta">
                  <span className="ep-hub-title">BlindFill Solver</span>
                  <span className="ep-hub-sub num">Working float · $0 resting custody</span>
                </div>
              </div>
              <div className="ep-hub-mob-enclave num">{enclaveNodeLabel}</div>
            </div>

            {/* Connector: Solver -> 4 Chains */}
            <div className="ep-hub-mob-conn" aria-hidden="true">
              <span className="ep-hub-mob-rail is-bright" />
              <span className="ep-hub-mob-conn-lbl num">
                <ArrowDown size={11} strokeWidth={2.2} />
                <span>atomic DEX fills → fresh W</span>
              </span>
            </div>

            {/* Stage 4: 2x2 Destination Chain Matrix + Full-Width Any Intents Chain Rail */}
            <div className="ep-hub-mob-dest-grid">
              {DESTINATION_VENUES.map((v) => (
                <div key={v.chain} className="ep-hub-dest-tile">
                  <div className="ep-hub-dest-tile-top">
                    <img
                      src={v.chainIcon}
                      alt={v.chain}
                      width={17}
                      height={17}
                      className={v.chainRound ? "ep-sol-ring" : undefined}
                    />
                    <span className="ep-hub-title">{v.chain}</span>
                  </div>
                  <div className="ep-hub-dest-tile-sub num">
                    <span className="ep-hub-dest-mark">
                      <img
                        src={v.dexIcon}
                        alt={v.dex}
                        width={12}
                        height={12}
                        className={v.dexRound ? "ep-logo-round" : undefined}
                      />
                      <span>{v.dex}</span>
                    </span>
                    {v.rpc && (
                      <span className="ep-hub-dest-mark">
                        <img src={v.rpc.icon} alt={v.rpc.label} width={12} height={12} className="ep-logo-round" />
                        <span>{v.rpc.label}</span>
                      </span>
                    )}
                  </div>
                </div>
              ))}

              <div className="ep-hub-dest-tile is-anychain">
                <div className="ep-hub-dest-tile-top">
                  <img
                    src="/logos/near-intents.jpg"
                    alt="NEAR Intents"
                    width={17}
                    height={17}
                    className="ep-logo-sq"
                  />
                  <span className="ep-hub-title">Any Intents Chain</span>
                  <span className="ep-hub-dest-tag num">35+ chains</span>
                </div>
                <div className="ep-hub-dest-tile-sub num">
                  Every chain NEAR Intents reaches · Fresh W
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 2. Live Mainnet Proof Strip */}
      <section className="ep-proof-strip" aria-label="Live mainnet metrics">
        <div className="ep-proof-metric">
          <div className="ep-proof-metric-top">
            <span className="ep-proof-num num">≈ 4.4s</span>
            <span className="ep-logo-stack">
              <img src="/chains/sol.png" alt="" width={15} height={15} className="ep-sol-ring" />
              <img src="/chains/base.svg" alt="" width={15} height={15} />
              <img src="/chains/hood.svg" alt="" width={15} height={15} />
              <img src="/chains/near.svg" alt="" width={15} height={15} />
            </span>
          </div>
          <div className="ep-proof-label">End-to-end private fill</div>
          <div className="ep-proof-sub">4 chains (up to every chain Intents reach)</div>
        </div>

        <div className="ep-proof-metric">
          <div className="ep-proof-metric-top">
            <span className="ep-proof-num num">$0.000</span>
            <img src="/logos/near-intents.jpg" alt="NEAR Intents" width={20} height={20} className="ep-logo-sq" />
          </div>
          <div className="ep-proof-label">Private settlement fee</div>
          <div className="ep-proof-sub num">intents.far shard transfer</div>
        </div>

        <div className="ep-proof-metric">
          <div className="ep-proof-metric-top">
            <span className="ep-proof-num num">0</span>
            <ShieldCheck size={19} className="ep-ico-mono" strokeWidth={1.9} aria-hidden="true" />
          </div>
          <div className="ep-proof-label">Public wallet links</div>
          <div className="ep-proof-sub">Fresh unlinkable wallet W derived per fill</div>
        </div>

        <div className="ep-proof-metric">
          <div className="ep-proof-metric-top">
            <span className="ep-proof-num num">&lt; 1s</span>
            <Zap size={19} className="ep-ico-mono" strokeWidth={1.9} aria-hidden="true" />
          </div>
          <div className="ep-proof-label">Chain execution leg</div>
          <div className="ep-proof-sub">Direct primary RPC finality on Base and Solana</div>
        </div>
      </section>

      {/* 3. Architectural 2-Panel Comparison (Live Mainnet vs Next Unlock) + 3 Pillars */}
      <section className="ep-band">
        <div className="ep-band-head">
          <h2 className="ep-band-h2">BlindFill can be much more powerful with a Confidential Solver Slot</h2>
          <span className="ep-state-text is-muted">Live today · Roadmap next</span>
        </div>

        <div className="ep-spec-compare">
          {/* Left Panel: Live Today (Attested Intel TDX Enclave + 1Click HTTP) */}
          <div className="ep-spec-panel">
            <div className="ep-spec-head">
              <div>
                <div className="ep-spec-title">Live Today</div>
                <div className="ep-spec-sub">Attested Intel TDX Enclave (Phala dstack) + 1Click HTTP (≈ 3.5-4.8 s)</div>
              </div>
              <span className="ep-spec-tag num">SHIPPED</span>
            </div>

            <div className="ep-spec-rows">
              {LIVE_SPECS.map((item) => (
                <div key={item.label} className="ep-spec-row">
                  <div className="ep-spec-k">
                    <Check size={14} className="ep-ico-light" strokeWidth={2.3} aria-hidden="true" />
                    <span>{item.label}</span>
                  </div>
                  <div className="ep-spec-v num">{item.value}</div>
                </div>
              ))}
            </div>
          </div>

          {/* Right Panel: With NEAR Confidential Solver Slot (Direct Solver Bus WS + Multi-Solver Depth) */}
          <div className="ep-spec-panel is-future">
            <div className="ep-spec-head">
              <div className="ep-spec-head-enclave">
                <DotEnclaveRing size={44} className="ep-spec-enclave-mark" />
                <div>
                  <div className="ep-spec-title">With NEAR Confidential Solver Slot</div>
                  <div className="ep-spec-sub is-light">
                    Direct Solver Bus WS (targets 0.76-2.25 s) + Multi-Solver Depth
                  </div>
                </div>
              </div>
              <span className="ep-spec-tag is-solid num">SOLVER SLOT</span>
            </div>

            <div className="ep-spec-rows">
              {SLOT_UNLOCK_SPECS.map((item) => (
                <div key={item.label} className="ep-spec-row">
                  <div className="ep-spec-k">
                    <ArrowUpRight size={14} className="pos" strokeWidth={2.3} aria-hidden="true" />
                    <span>{item.label}</span>
                  </div>
                  <div className="ep-spec-v is-bright num">{item.value}</div>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* 3 Flat Editorial Pillars */}
        <div className="ep-pillars-grid">
          <article className="ep-pillar">
            <div className="ep-pillar-mark">
              <span className="ep-logo-stack">
                <img src="/chains/sol.png" alt="Solana" width={18} height={18} className="ep-sol-ring" />
                <img src="/chains/base.svg" alt="Base" width={18} height={18} />
                <img src="/chains/hood.svg" alt="Robinhood" width={18} height={18} />
                <img src="/chains/near.svg" alt="NEAR" width={18} height={18} />
              </span>
              <span className="ep-pillar-meta num">Live Mainnet</span>
            </div>
            <div className="ep-pillar-title">Live Multi-Chain Demand</div>
            <p className="ep-pillar-copy">
              UNRLZD operates a live production terminal on NEAR and clears private swaps across 4 chains (up to every chain Intents reach) today. Spot volume from Solana, Base, and Robinhood settles directly through NEAR Intents.
            </p>
          </article>

          <article className="ep-pillar">
            <div className="ep-pillar-mark">
              <img src="/logos/near-intents.jpg" alt="NEAR Intents" width={20} height={20} className="ep-logo-sq" />
              <span className="ep-pillar-meta num">0.76-2.25 s Target</span>
            </div>
            <div className="ep-pillar-title">Deep Solver Economics</div>
            <p className="ep-pillar-copy">
              A Confidential Solver slot lets UNRLZD quote directly inside the NEAR Intents orderbook over Direct Solver Bus WS. Projected settlement targets 0.76-2.25 s across Base, Robinhood, and Solana (≈ 0.2-0.4 s direct WS finality + measured chain fills) with Multi-Solver Depth.
            </p>
          </article>

          <article className="ep-pillar">
            <div className="ep-pillar-mark">
              <span className="ep-kv-left">
                <Code2 size={17} className="ep-ico-light" strokeWidth={2} aria-hidden="true" />
                <span className="num" style={{ fontSize: 11.5, color: "#d4d4d2" }}>@unrlzd/blindfill</span>
              </span>
              <span className="ep-state-text num">7.7 KB gzip</span>
            </div>
            <div className="ep-pillar-title">Open SDK Distribution</div>
            <p className="ep-pillar-copy">
              Any wallet, trading bot, or frontend integrates private execution in five lines of TypeScript with built-in Builder Codes (feeBps). Every external app multiplies NEAR Intents volume across the ecosystem.
            </p>
          </article>
        </div>
      </section>

      {/* 4. Drop-In SDK Block + Live 1Click Rebalance Routes */}
      <div className="ep-two-col">
        <section className="ep-pane">
          <div className="ep-pane-head">
            <span className="ep-pane-title">
              <span>@unrlzd/blindfill</span>
              <span className="ep-state-text num">7.7 KB gzip · MIT / Apache-2.0</span>
            </span>
            <button
              type="button"
              className={`ep-action-btn ${copied ? "is-copied" : ""}`}
              onClick={copySnippet}
            >
              {copied ? <Check size={11} /> : <Copy size={11} />}
              <span>{copied ? "Copied" : "Copy"}</span>
            </button>
          </div>

          <div className="ep-pane-body">
            <div className="ep-code-card">
              <div className="ep-code-chrome num">
                <span>private-fill.ts</span>
                <span>TypeScript</span>
              </div>
              <pre className="ep-code-pre num">
                <code>
                  <span className="syn-kw">import</span> {"{ "}
                  <span className="syn-fn">BlindFillClient</span>, <span className="syn-fn">deriveFarAccount</span>,{" "}
                  <span className="syn-fn">deriveFreshWallet</span> {"} "}
                  <span className="syn-kw">from</span> <span className="syn-str">&quot;@unrlzd/blindfill&quot;</span>;
                  {"\n\n"}
                  <span className="syn-kw">const</span> far = <span className="syn-fn">deriveFarAccount</span>(deviceRoot);
                  {"\n"}
                  <span className="syn-kw">const</span> freshW = <span className="syn-fn">deriveFreshWallet</span>(deviceRoot,{" "}
                  <span className="syn-str">&quot;solana&quot;</span>, tradeIndex);
                  {"\n\n"}
                  <span className="syn-kw">const</span> quote = <span className="syn-kw">await</span> client.
                  <span className="syn-fn">quote</span>({"{\n"}
                  {"  "}<span className="syn-key">chain</span>: <span className="syn-str">&quot;solana&quot;</span>,{" "}
                  <span className="syn-key">side</span>: <span className="syn-str">&quot;buy&quot;</span>,{" "}
                  <span className="syn-key">tokenIn</span>: USDC, <span className="syn-key">tokenOut</span>: MINT,
                  {"\n  "}<span className="syn-key">amountIn</span>: <span className="syn-str">&quot;2000000&quot;</span>,{" "}
                  <span className="syn-key">slippageBps</span>: <span className="syn-num">300</span>,
                  {"\n  "}<span className="syn-key">builderCode</span>: <span className="syn-str">&quot;my-bot&quot;</span>,{" "}
                  <span className="syn-key">builderFeeBps</span>: <span className="syn-num">25</span>,
                  {"\n});\n\n"}
                  <span className="syn-kw">const</span> fill = <span className="syn-kw">await</span> client.
                  <span className="syn-fn">fill</span>({"{\n"}
                  {"  "}<span className="syn-key">quoteId</span>: quote.quoteId, <span className="syn-key">recipientW</span>: freshW.address,
                  {"\n  "}<span className="syn-key">signedPaymentIntent</span>: far.
                  <span className="syn-fn">signRawPayload</span>(quote.unsignedPaymentPayload),
                  {"\n  "}<span className="syn-key">depositAddress</span>: quote.depositAddress,
                  {"\n});"}
                </code>
              </pre>
            </div>

            <div className="ep-builder-note">
              <span>
                <strong>Builder Codes (feeBps)</strong> pay wallets, Telegram bots, and frontends a revenue share on every private fill routed through NEAR Intents.
              </span>
              <span className="ep-state-text is-bright num">0-100 bps</span>
            </div>
          </div>
        </section>

        <section className="ep-pane">
          <div className="ep-pane-head">
            <span className="ep-pane-title">
              <img src="/logos/near-intents.jpg" alt="" width={18} height={18} className="ep-logo-sq" />
              <span>1Click Float Rebalancing &amp; Posture</span>
            </span>
            <span
              className={
                isTdxLive
                  ? "ep-state-text is-bright"
                  : props.attestation?.mode === "phase1-non-tee"
                    ? "ep-state-text is-neutral"
                    : "ep-state-text"
              }
            >
              {isTdxLive
                ? "Sealed Enclave (Verified)"
                : props.attestation?.mode === "phase1-non-tee"
                  ? "Phase 1 Non-TEE"
                  : props.attestation
                    ? "Attestation Check Failed"
                    : "Checking..."}
            </span>
          </div>

          <div className="ep-pane-body">
            <div className="ep-kv-section">
              <div className="ep-kv-head">
                <span className="ep-kv-title">Live 1Click Solver Rebalance Quotes</span>
                <span className="muted-xs">Async · Zero user wait</span>
              </div>
              {props.rebalanceRoutes.length > 0 ? (
                <div className="ep-kv-list">
                  {props.rebalanceRoutes.map((r) => {
                    const icons = routeChainIcons(r.route);
                    return (
                      <div key={r.route} className="ep-kv-row">
                        <span className="ep-kv-left">
                          <span className="ep-logo-stack">
                            {icons.map((src, i) => (
                              <img
                                key={`${r.route}-${i}`}
                                src={src}
                                alt=""
                                width={15}
                                height={15}
                                className={src === "/chains/sol.png" ? "ep-sol-ring" : undefined}
                              />
                            ))}
                          </span>
                          <span>{r.route}</span>
                        </span>
                        <span className="ep-kv-val num">
                          {r.etaSec}s · ${r.outUsd.toFixed(3)} / ${r.inUsd.toFixed(2)} ({r.provider})
                        </span>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="muted-xs">Live rebalance quotes loading from solver...</div>
              )}
            </div>

            <div className="ep-kv-section">
              <div className="ep-kv-head">
                <span className="ep-kv-title">Measured Mainnet Execution Legs</span>
                <span className="muted-xs">Live mainnet</span>
              </div>
              <div className="ep-kv-list">
                <div className="ep-kv-row">
                  <span className="ep-kv-left">
                    <img src="/chains/near.svg" alt="" width={15} height={15} />
                    <span>NEAR Private Transfer (intents.far)</span>
                  </span>
                  <span className="ep-kv-val num">2.95s · $0.000 fee</span>
                </div>
                <div className="ep-kv-row">
                  <span className="ep-kv-left">
                    <img src="/chains/sol.png" alt="" width={15} height={15} className="ep-sol-ring" />
                    <span>Solana Fill + Gasless Exit</span>
                  </span>
                  <span className="ep-kv-val num">1.85s · $0.0028 fee</span>
                </div>
                <div className="ep-kv-row">
                  <span className="ep-kv-left">
                    <img src="/chains/base.svg" alt="" width={15} height={15} />
                    <span>Base Atomic Swap + Gas Dust</span>
                  </span>
                  <span className="ep-kv-val num">0.56s · $0.0056 fee</span>
                </div>
                <div className="ep-kv-row">
                  <span className="ep-kv-left">
                    <img src="/chains/hood.svg" alt="" width={15} height={15} />
                    <span>Robinhood Chain (4663) Swap</span>
                  </span>
                  <span className="ep-kv-val num">1.45s · $0.0193 fee</span>
                </div>
              </div>
            </div>

            <p className="ep-body-copy" style={{ marginTop: 18, marginBottom: 0 }}>
              {props.attestation?.disclosure ??
                "Solver float rebalances asynchronously through NEAR Intents 1Click while live execution runs inside a hardware-attested Intel TDX enclave (Phala dstack)."}
            </p>
          </div>
        </section>
      </div>
    </div>
  );
}
