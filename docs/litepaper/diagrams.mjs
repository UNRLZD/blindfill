/**
 * Publication-grade monochrome vector SVG diagrams for the BlindFill Protocol Litepaper.
 * Palette: pure UNRLZD ink-on-paper (#ffffff, #f6f6f5, #ececeb, #d4d4d2, #737373, #4a4a4a, #0a0a0a).
 * Zero drop shadows, zero neon colors, zero decorative status dots, zero em-dashes.
 */

const SANS = "'Schibsted Grotesk', 'Inter', -apple-system, BlinkMacSystemFont, sans-serif";
const MONO = "'Chivo Mono', 'SF Mono', Menlo, monospace";

/**
 * Subtle UNRLZD architectural halftone dot-matrix field for the Cover top-right corner.
 * Uniform-pitch grid with smooth diagonal/radial luminance weighting (opacity 0.08..0.24).
 */
export function renderCoverHalftonePlate() {
  const cols = 28;
  const rows = 9;
  const pitch = 7.2;
  const width = Math.ceil((cols - 1) * pitch + 10);
  const height = Math.ceil((rows - 1) * pitch + 10);
  const circles = [];

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      // Fade cleanly from top-right corner inward toward bottom-left
      const nx = c / (cols - 1); // 0 left -> 1 right
      const ny = r / (rows - 1); // 0 top -> 1 bottom
      const cornerBias = nx * 0.78 + (1 - ny) * 0.42 - 0.28;
      const wave = 0.14 * Math.sin(nx * 4.4 - ny * 2.6);
      const lum = Math.max(0, Math.min(1, cornerBias + wave));
      if (lum < 0.12) continue;

      const cx = (5 + c * pitch).toFixed(2);
      const cy = (5 + r * pitch).toFixed(2);
      const radius = (0.55 + lum * 1.35).toFixed(2);
      const opacity = (0.07 + lum * 0.17).toFixed(2);
      circles.push(`<circle cx="${cx}" cy="${cy}" r="${radius}" fill="#0a0a0a" fill-opacity="${opacity}"/>`);
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" class="cover-halftone" aria-hidden="true">${circles.join("")}</svg>`;
}

/**
 * Figure 1 (Section 2): Two-Layer Protocol Architecture Diagram.
 * Separates Private Plane (Client Device + Layer 1 intents.far) from Public On-Chain Plane
 * (Layer 2 Competitive Stateless Fast-Fill Solvers + Multi-Chain DEX Plane + Fresh Wallet W_i).
 */
export function renderFigure1Architecture() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 680 368" width="100%" role="img" aria-label="BlindFill Two-Layer Protocol Architecture">
  <defs>
    <marker id="f1-arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
      <path d="M 0.5 1.5 L 9 5 L 0.5 8.5 z" fill="#0a0a0a"/>
    </marker>
    <marker id="f1-arr-muted" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
      <path d="M 0.5 1.5 L 9 5 L 0.5 8.5 z" fill="#525250"/>
    </marker>
    <pattern id="f1-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <line x1="0" y1="0" x2="0" y2="6" stroke="#d4d4d2" stroke-width="1"/>
    </pattern>
  </defs>

  <!-- Outer Canvas Frame -->
  <rect x="0.5" y="0.5" width="679" height="367" fill="#ffffff" stroke="#d4d4d2" stroke-width="1"/>

  <!-- Left Plane Background: Private Plane -->
  <rect x="12" y="12" width="298" height="326" fill="#f9f9f8" stroke="#d4d4d2" stroke-width="0.75"/>
  <text x="24" y="30" font-family="${MONO}" font-size="8" font-weight="600" letter-spacing="0.08em" fill="#0a0a0a">PRIVATE PLANE (ZERO PUBLIC CHAIN FOOTPRINT)</text>
  <line x1="24" y1="36" x2="298" y2="36" stroke="#d4d4d2" stroke-width="0.75"/>

  <!-- Right Plane Background: Public On-Chain Plane -->
  <rect x="330" y="12" width="338" height="326" fill="#ffffff" stroke="#d4d4d2" stroke-width="0.75"/>
  <text x="342" y="30" font-family="${MONO}" font-size="8" font-weight="600" letter-spacing="0.08em" fill="#0a0a0a">PUBLIC ON-CHAIN PLANE (NO LINK TO USER CASH)</text>
  <line x1="342" y1="36" x2="656" y2="36" stroke="#d4d4d2" stroke-width="0.75"/>

  <!-- Dashed Cryptographic Separation Boundary -->
  <line x1="320" y1="10" x2="320" y2="338" stroke="#0a0a0a" stroke-width="1.25" stroke-dasharray="4 3"/>

  <!-- BOX 1: Client Device (Top Left) -->
  <rect x="24" y="48" width="274" height="108" fill="#ffffff" stroke="#0a0a0a" stroke-width="1.25"/>
  <rect x="24" y="48" width="274" height="22" fill="#0a0a0a"/>
  <text x="34" y="62.5" font-family="${SANS}" font-size="9" font-weight="700" fill="#ffffff">Client Device (@unrlzd/blindfill)</text>
  <text x="288" y="62" text-anchor="end" font-family="${MONO}" font-size="7.5" fill="#d4d4d2">7.7 KB gz</text>

  <text x="34" y="85" font-family="${SANS}" font-size="8.5" font-weight="600" fill="#0a0a0a">Local Deterministic Key Hierarchy</text>
  <text x="34" y="99" font-family="${MONO}" font-size="7.5" fill="#4a4a4a">deviceRoot -&gt; SLIP-0010 / BIP-44</text>
  <text x="34" y="112" font-family="${MONO}" font-size="7.4" fill="#4a4a4a">SHA-512 domain salts (Ed25519 + secp256k1)</text>
  <line x1="34" y1="122" x2="288" y2="122" stroke="#e5e5e3" stroke-width="0.75"/>
  <text x="34" y="135" font-family="${SANS}" font-size="8" fill="#0a0a0a">Signs locally: raw_ed25519, NEP-366, SVM, EVM</text>
  <text x="34" y="147" font-family="${MONO}" font-size="7.3" fill="#525250">Oracle check + verifyTransferIntentPayload()</text>

  <!-- Arrow: Client Device <-> Layer 1 intents.far -->
  <line x1="161" y1="156" x2="161" y2="196" stroke="#0a0a0a" stroke-width="1.15" marker-end="url(#f1-arr)" marker-start="url(#f1-arr)"/>
  <rect x="64" y="166" width="194" height="19" fill="#f9f9f8" stroke="#d4d4d2" stroke-width="0.6"/>
  <text x="161" y="178.5" text-anchor="middle" font-family="${MONO}" font-size="7.4" fill="#0a0a0a">PrivacyRail · raw_ed25519 (0 public keys)</text>

  <!-- BOX 2: Layer 1 intents.far (Bottom Left) -->
  <rect x="24" y="198" width="274" height="114" fill="#ffffff" stroke="#0a0a0a" stroke-width="1.25"/>
  <rect x="24" y="198" width="274" height="22" fill="#f2f2f0"/>
  <line x1="24" y1="220" x2="298" y2="220" stroke="#0a0a0a" stroke-width="0.9"/>
  <text x="34" y="212.5" font-family="${SANS}" font-size="8.8" font-weight="700" fill="#0a0a0a">Layer 1: NEAR Confidential Intents (intents.far)</text>

  <text x="34" y="235" font-family="${SANS}" font-size="8.1" fill="#0a0a0a">Permissioned private shard · SHIELD screening</text>
  <text x="34" y="249" font-family="${MONO}" font-size="7.2" fill="#4a4a4a">$0.000 fee · 0 public txs · Pluggable PrivacyRail</text>

  <!-- Protocol Invariant Sub-boxes inside Layer 1 -->
  <rect x="34" y="259" width="80" height="42" fill="#f6f6f5" stroke="#d4d4d2" stroke-width="0.75"/>
  <text x="74" y="274" text-anchor="middle" font-family="${MONO}" font-size="9.5" font-weight="600" fill="#0a0a0a">$0.000</text>
  <text x="74" y="286" text-anchor="middle" font-family="${SANS}" font-size="7" fill="#525250">Private</text>
  <text x="74" y="295" text-anchor="middle" font-family="${SANS}" font-size="7" fill="#525250">clearing fee</text>

  <rect x="121" y="259" width="80" height="42" fill="#f6f6f5" stroke="#d4d4d2" stroke-width="0.75"/>
  <text x="161" y="274" text-anchor="middle" font-family="${MONO}" font-size="9.5" font-weight="600" fill="#0a0a0a">0 txs</text>
  <text x="161" y="286" text-anchor="middle" font-family="${SANS}" font-size="7" fill="#525250">Public NEAR</text>
  <text x="161" y="295" text-anchor="middle" font-family="${SANS}" font-size="7" fill="#525250">mainnet trace</text>

  <rect x="208" y="259" width="80" height="42" fill="#f6f6f5" stroke="#d4d4d2" stroke-width="0.75"/>
  <text x="248" y="274" text-anchor="middle" font-family="${MONO}" font-size="9.5" font-weight="600" fill="#0a0a0a">35+</text>
  <text x="248" y="286" text-anchor="middle" font-family="${SANS}" font-size="7" fill="#525250">Intents</text>
  <text x="248" y="295" text-anchor="middle" font-family="${SANS}" font-size="7" fill="#525250">chains</text>

  <!-- BOX 3: Layer 2 Competitive Stateless Fast-Fill Solvers (Top Right) -->
  <rect x="342" y="48" width="314" height="92" fill="#ffffff" stroke="#0a0a0a" stroke-width="1.25"/>
  <rect x="342" y="48" width="314" height="22" fill="#f2f2f0"/>
  <line x1="342" y1="70" x2="656" y2="70" stroke="#0a0a0a" stroke-width="0.9"/>
  <text x="352" y="62.5" font-family="${SANS}" font-size="8.8" font-weight="700" fill="#0a0a0a">Layer 2: Competitive Stateless Fast-Fill Solvers</text>

  <text x="352" y="85" font-family="${SANS}" font-size="8.1" font-weight="600" fill="#0a0a0a">Native Working Float Only: Gas Assets + USDC</text>
  <text x="352" y="99" font-family="${SANS}" font-size="7.9" fill="#4a4a4a">Zero long-tail token inventory · $0 resting custody</text>
  <text x="352" y="113" font-family="${MONO}" font-size="7.3" fill="#4a4a4a">FloatLedger (15 s quote lock) · HMAC sell provenance</text>
  <text x="352" y="127" font-family="${MONO}" font-size="7.3" fill="#525250">Intel TDX Enclave (Phala dstack) · Attested Live</text>

  <!-- Arrow: Solver -> Multi-Chain DEX Plane -->
  <line x1="499" y1="140" x2="499" y2="165" stroke="#0a0a0a" stroke-width="1.15" marker-end="url(#f1-arr)"/>
  <rect x="394" y="144" width="210" height="16" fill="#ffffff"/>
  <text x="499" y="155" text-anchor="middle" font-family="${MONO}" font-size="7.3" fill="#0a0a0a">Destination DEX fill (recipient = W_i)</text>

  <!-- BOX 4: Multi-Chain Public DEX Plane (Mid Right) -->
  <rect x="342" y="167" width="314" height="62" fill="#f6f6f5" stroke="#0a0a0a" stroke-width="1"/>
  <text x="350" y="182" font-family="${SANS}" font-size="8.5" font-weight="700" fill="#0a0a0a">Multi-Chain Public DEX Plane (Any Intents Chain)</text>

  <rect x="350" y="190" width="74" height="30" fill="#ffffff" stroke="#b8b8b5" stroke-width="0.75"/>
  <text x="387" y="202.5" text-anchor="middle" font-family="${SANS}" font-size="7.7" font-weight="600" fill="#0a0a0a">SVM</text>
  <text x="387" y="213.5" text-anchor="middle" font-family="${SANS}" font-size="6.4" fill="#525250">Solana · Jupiter v2</text>

  <rect x="429" y="190" width="69" height="30" fill="#ffffff" stroke="#b8b8b5" stroke-width="0.75"/>
  <text x="463.5" y="202.5" text-anchor="middle" font-family="${SANS}" font-size="7.7" font-weight="600" fill="#0a0a0a">EVM Rollups</text>
  <text x="463.5" y="213.5" text-anchor="middle" font-family="${SANS}" font-size="6.4" fill="#525250">Base · RH · L2s</text>

  <rect x="503" y="190" width="65" height="30" fill="#ffffff" stroke="#b8b8b5" stroke-width="0.75"/>
  <text x="535.5" y="202.5" text-anchor="middle" font-family="${SANS}" font-size="7.7" font-weight="600" fill="#0a0a0a">NEAR</text>
  <text x="535.5" y="213.5" text-anchor="middle" font-family="${SANS}" font-size="6.4" fill="#525250">Rhea · NEP-366</text>

  <rect x="573" y="190" width="75" height="30" fill="#ffffff" stroke="#b8b8b5" stroke-width="0.75"/>
  <text x="610.5" y="202.5" text-anchor="middle" font-family="${SANS}" font-size="7.7" font-weight="600" fill="#0a0a0a">35+ Chains</text>
  <text x="610.5" y="213.5" text-anchor="middle" font-family="${SANS}" font-size="6.3" fill="#525250">Pluggable Executors</text>

  <!-- Arrow: Multi-Chain DEX Plane -> Fresh Wallet W_i -->
  <line x1="499" y1="229" x2="499" y2="251" stroke="#0a0a0a" stroke-width="1.15" marker-end="url(#f1-arr)"/>
  <text x="508" y="243" font-family="${MONO}" font-size="7.1" fill="#4a4a4a">tokens + ATA / gas dust</text>

  <!-- BOX 5: Fresh 0-History Wallet W_i (Bottom Right) -->
  <rect x="342" y="253" width="314" height="63" fill="#ffffff" stroke="#0a0a0a" stroke-width="1.25"/>
  <rect x="342" y="253" width="314" height="20" fill="url(#f1-hatch)"/>
  <line x1="342" y1="273" x2="656" y2="273" stroke="#0a0a0a" stroke-width="0.8"/>
  <text x="352" y="266.5" font-family="${SANS}" font-size="8.8" font-weight="700" fill="#0a0a0a">Fresh 0-History Wallet W_i (User-Controlled)</text>
  <text x="352" y="286" font-family="${SANS}" font-size="8" fill="#0a0a0a">Zero prior chain edges · Shared Solver -&gt; W_i</text>
  <text x="352" y="299" font-family="${MONO}" font-size="7.3" fill="#4a4a4a">Self-Recovery: scanDerivedWallets() via public RPCs</text>
  <text x="352" y="310" font-family="${MONO}" font-size="7.1" fill="#525250">Sponsored exits swap back to Solver float -&gt; private USDC</text>

  <!-- Arrow & Pill: intents.far <-> Solver (painted ON TOP so zero occlusion) -->
  <path d="M 298 228 L 320 228 L 320 112 L 341 112" fill="none" stroke="#0a0a0a" stroke-width="1.2" marker-end="url(#f1-arr)" marker-start="url(#f1-arr)"/>
  <rect x="276" y="139" width="88" height="24" fill="#ffffff" stroke="#0a0a0a" stroke-width="0.8"/>
  <text x="320" y="149.5" text-anchor="middle" font-family="${MONO}" font-size="6.9" font-weight="600" fill="#0a0a0a">Private USDC</text>
  <text x="320" y="159" text-anchor="middle" font-family="${MONO}" font-size="6.4" fill="#525250">single-use addr</text>

  <!-- Unlinkability Cut Pill (cleanly positioned above bottom recovery rail) -->
  <rect x="275" y="318" width="90" height="14" fill="#ffffff" stroke="#0a0a0a" stroke-width="0.75"/>
  <text x="320" y="327.8" text-anchor="middle" font-family="${MONO}" font-size="6.9" font-weight="600" fill="#0a0a0a">UNLINKABILITY CUT</text>

  <!-- Dashed Sovereign Recovery Link from Client Device to W_i (dedicated bottom rail y=351) -->
  <path d="M 24 102 L 16 102 L 16 351 L 499 351 L 499 318" fill="none" stroke="#525250" stroke-width="0.9" stroke-dasharray="3 2.5" marker-end="url(#f1-arr-muted)"/>
  <rect x="195" y="343" width="218" height="15" fill="#ffffff"/>
  <text x="304" y="353.5" text-anchor="middle" font-family="${MONO}" font-size="7.1" fill="#4a4a4a">Deterministic key ownership (deviceRoot -&gt; W_i)</text>
</svg>`;
}

/**
 * Figure 2 (Section 3): Cold Private Entry & Sponsored Exit Sequence Diagram.
 * 5-column swimlane sequence: Client Device | intents.far | Fast-Fill Solver | Target Chain DEX | Fresh Wallet W_i
 */
export function renderFigure2Sequence() {
  const cols = [
    { x: 68, title: "Client Device", sub: "deviceRoot / SDK" },
    { x: 204, title: "intents.far", sub: "Private Shard" },
    { x: 340, title: "Fast-Fill Solver", sub: "Stateless Float" },
    { x: 476, title: "Target Chain DEX", sub: "SVM / EVM / NEAR / Any Chain" },
    { x: 612, title: "Fresh Wallet W_i", sub: "0-History Addr" },
  ];

  const headerBoxes = cols
    .map(
      (c) => `
    <rect x="${c.x - 62}" y="12" width="124" height="32" fill="#f6f6f5" stroke="#0a0a0a" stroke-width="1"/>
    <text x="${c.x}" y="25.5" text-anchor="middle" font-family="${SANS}" font-size="8.3" font-weight="700" fill="#0a0a0a">${c.title}</text>
    <text x="${c.x}" y="37" text-anchor="middle" font-family="${MONO}" font-size="${c.sub.length > 20 ? "5.8" : "6.8"}" fill="#525250">${c.sub}</text>
    <line x1="${c.x}" y1="44" x2="${c.x}" y2="466" stroke="#c8c8c5" stroke-width="0.9" stroke-dasharray="3 3"/>
  `,
    )
    .join("");

  // Helper to draw a crisp sequence arrow with white label backdrop
  const arrow = (x1, x2, y, label, sublabel = "", dashed = false) => {
    const mid = (x1 + x2) / 2;
    const labelFont = label.length > 48 ? 6.7 : 7.1;
    const charW = label.length > 48 ? 4.2 : 4.55;
    const w = Math.max(label.length * charW + 12, sublabel ? sublabel.length * 4.0 + 12 : 60);
    const dashAttr = dashed ? ' stroke-dasharray="4 2.5"' : "";
    const strokeColor = dashed ? "#525250" : "#0a0a0a";
    const marker = dashed ? "url(#f2-arr-muted)" : "url(#f2-arr)";
    return `
      <line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${strokeColor}" stroke-width="1.15"${dashAttr} marker-end="${marker}"/>
      <rect x="${(mid - w / 2).toFixed(1)}" y="${(y - 13.5).toFixed(1)}" width="${w.toFixed(1)}" height="${sublabel ? 12 : 11.5}" fill="#ffffff"/>
      <text x="${mid}" y="${y - 4.5}" text-anchor="middle" font-family="${MONO}" font-size="${labelFont}" font-weight="500" fill="#0a0a0a">${label}</text>
      ${
        sublabel
          ? `<rect x="${(mid - w / 2).toFixed(1)}" y="${(y + 2).toFixed(1)}" width="${w.toFixed(1)}" height="10.5" fill="#ffffff"/>
      <text x="${mid}" y="${y + 10}" text-anchor="middle" font-family="${SANS}" font-size="6.8" fill="#525250">${sublabel}</text>`
          : ""
      }
    `;
  };

  // Helper for a self-action box on a single lifeline
  const selfBox = (cx, y, line1, line2, width = 120) => `
    <rect x="${cx - width / 2}" y="${y}" width="${width}" height="24" fill="#ffffff" stroke="#0a0a0a" stroke-width="0.9"/>
    <text x="${cx}" y="${y + 10.5}" text-anchor="middle" font-family="${SANS}" font-size="7.3" font-weight="600" fill="#0a0a0a">${line1}</text>
    <text x="${cx}" y="${y + 20}" text-anchor="middle" font-family="${MONO}" font-size="6.6" fill="#525250">${line2}</text>
  `;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 680 476" width="100%" role="img" aria-label="BlindFill Cold Private Entry and Sponsored Exit Sequence Diagram">
  <defs>
    <marker id="f2-arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0.5 1.5 L 9 5 L 0.5 8.5 z" fill="#0a0a0a"/>
    </marker>
    <marker id="f2-arr-muted" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0.5 1.5 L 9 5 L 0.5 8.5 z" fill="#525250"/>
    </marker>
  </defs>

  <rect x="0.5" y="0.5" width="679" height="475" fill="#ffffff" stroke="#d4d4d2" stroke-width="1"/>
  ${headerBoxes}

  <!-- PHASE A BANNER: COLD PRIVATE ENTRY -->
  <rect x="10" y="54" width="660" height="17" fill="#0a0a0a"/>
  <text x="18" y="65.5" font-family="${MONO}" font-size="7.5" font-weight="600" letter-spacing="0.06em" fill="#ffffff">A. COLD PRIVATE ENTRY (USDC ON intents.far -&gt; TOKEN IN FRESH 0-HISTORY WALLET W_i)</text>

  <!-- Step 1: Local derivation -->
  ${selfBox(68, 79, "1. Derive W_i locally", "0 ms · SLIP-0010 / BIP-44", 118)}

  <!-- Step 2: Quote & Reserve -->
  ${arrow(68, 338, 121, "2. POST /v1/quote (chain, tokenOut, amountUsdc)", "Solver locks native float in FloatLedger (15 s TTL)")}
  ${arrow(340, 70, 149, "depositAddress + quotedOut + quoteId", "", true)}

  <!-- Step 3: Client verification -->
  ${selfBox(68, 159, "3. Verify quote & payload", "Oracle + intent payload check", 122)}

  <!-- Step 4: Private settlement (Phase 1 of two-phase fill) -->
  ${arrow(68, 338, 200, "4a. POST /v1/fill (quoteId, recipientW, signedIntent)", "Client submits signed raw_ed25519 payment intent")}
  ${arrow(340, 206, 224, "4b. Settle USDC on shard", "$0.000 fee · 0 public txs")}

  <!-- Step 5: Destination DEX fill (Phase 2 of two-phase fill) -->
  ${arrow(340, 474, 249, "5a. Dest. DEX fill", "Atomic swap on target VM")}
  ${arrow(476, 610, 249, "5b. recipient = W_i", "tokens + ATA / gas dust")}

  <!-- Step 6: HMAC provenance & scrub -->
  ${selfBox(340, 267, "6. Record HMAC provenance & scrub obligation", "HMAC-SHA256(diskSalt, chain:W_i:token) -> deliveredRaw", 242)}

  <!-- PHASE B BANNER: SPONSORED & GASLESS EXIT -->
  <rect x="10" y="301" width="660" height="17" fill="#f2f2f0" stroke="#0a0a0a" stroke-width="0.9"/>
  <text x="18" y="312.5" font-family="${MONO}" font-size="7.5" font-weight="600" letter-spacing="0.06em" fill="#0a0a0a">B. SPONSORED / GASLESS EXIT (TOKEN IN W_i -&gt; PRIVATE USDC CREDIT ON intents.far)</text>

  <!-- Exit Step 1: Prepare & HMAC check -->
  ${arrow(68, 338, 336, "1. POST /v1/sell-prepare (chain, token, amountRaw, W_i)", "Closed-loop HMAC provenance check -> unsigned tx payload")}
  ${arrow(340, 70, 362, "Unsigned tx (NEP-366 / Sol v0 <=1232 B / EIP-1559)", "", true)}

  <!-- Exit Step 2: Local sign -->
  ${selfBox(68, 371, "2. Sign locally with W_i", "0 keys leave device", 118)}

  <!-- Exit Step 3: Broadcast & Swap -->
  ${arrow(68, 338, 412, "3a. POST /v1/sell-submit (signed tx)", "Solver relays / pays gas")}
  ${arrow(340, 474, 412, "3b. Swap -> Solver", "Close ATA/UVA -> 0 rent")}
  ${arrow(612, 478, 412, "W_i token out", "0 SOL / 0 tokens", true)}

  <!-- Exit Step 4: Private USDC credit -->
  ${arrow(340, 206, 441, "4a. Verify native -> USDC", "deduct chain fee + spread", false)}
  ${arrow(204, 70, 459, "4b. Credit user intents.far", "", false)}
</svg>`;
}

/**
 * Figure 3 (Section 4): Parametric Asynchronous Rebalancing & Solvency Loop.
 */
export function renderFigure3Rebalancer() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 680 302" width="100%" role="img" aria-label="Parametric Asynchronous Rebalancing and Solvency Loop">
  <defs>
    <marker id="f3-arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0.5 1.5 L 9 5 L 0.5 8.5 z" fill="#0a0a0a"/>
    </marker>
    <marker id="f3-arr-muted" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0.5 1.5 L 9 5 L 0.5 8.5 z" fill="#525250"/>
    </marker>
  </defs>

  <rect x="0.5" y="0.5" width="679" height="301" fill="#ffffff" stroke="#d4d4d2" stroke-width="1"/>

  <!-- Top Header Strip -->
  <rect x="12" y="12" width="656" height="22" fill="#f6f6f5" stroke="#d4d4d2" stroke-width="0.75"/>
  <text x="22" y="26" font-family="${MONO}" font-size="7.8" font-weight="600" letter-spacing="0.06em" fill="#0a0a0a">AUTOREBALANCER SOLVENCY LOOP (PARAMETRIC PROTOCOL INVARIANTS)</text>

  <!-- ROW 1: Float Ledger -> Watermark Gate -> Reserve & Cap Shield -> Quote Integrity -->
  <!-- Node 1 -->
  <rect x="16" y="52" width="132" height="68" fill="#ffffff" stroke="#0a0a0a" stroke-width="1.2"/>
  <rect x="16" y="52" width="132" height="18" fill="#0a0a0a"/>
  <text x="82" y="64" text-anchor="middle" font-family="${MONO}" font-size="7.2" font-weight="600" fill="#ffffff">1. FLOAT LEDGER</text>
  <text x="82" y="83" text-anchor="middle" font-family="${SANS}" font-size="7.9" font-weight="600" fill="#0a0a0a">Per-Chain Mutex</text>
  <text x="82" y="96" text-anchor="middle" font-family="${MONO}" font-size="6.8" fill="#525250">Reads live native float F_c</text>
  <text x="82" y="107" text-anchor="middle" font-family="${MONO}" font-size="6.8" fill="#525250">Blocks concurrent drift</text>

  <line x1="148" y1="86" x2="170" y2="86" stroke="#0a0a0a" stroke-width="1.15" marker-end="url(#f3-arr)"/>

  <!-- Node 2 -->
  <rect x="172" y="52" width="148" height="68" fill="#f9f9f8" stroke="#0a0a0a" stroke-width="1.2"/>
  <rect x="172" y="52" width="148" height="18" fill="#ececeb"/>
  <line x1="172" y1="70" x2="320" y2="70" stroke="#0a0a0a" stroke-width="0.8"/>
  <text x="246" y="64" text-anchor="middle" font-family="${MONO}" font-size="7.2" font-weight="600" fill="#0a0a0a">2. WATERMARK GATE</text>
  <text x="246" y="83" text-anchor="middle" font-family="${MONO}" font-size="7.3" font-weight="600" fill="#0a0a0a">Trigger: F_c &lt; W_low</text>
  <text x="246" y="96" text-anchor="middle" font-family="${SANS}" font-size="7.4" fill="#4a4a4a">Refill toward W_target</text>
  <text x="246" y="107" text-anchor="middle" font-family="${MONO}" font-size="6.7" fill="#525250">Bounded chunks [q_min, q_max]</text>

  <line x1="320" y1="86" x2="342" y2="86" stroke="#0a0a0a" stroke-width="1.15" marker-end="url(#f3-arr)"/>

  <!-- Node 3 -->
  <rect x="344" y="52" width="150" height="68" fill="#f9f9f8" stroke="#0a0a0a" stroke-width="1.2"/>
  <rect x="344" y="52" width="150" height="18" fill="#ececeb"/>
  <line x1="344" y1="70" x2="494" y2="70" stroke="#0a0a0a" stroke-width="0.8"/>
  <text x="419" y="64" text-anchor="middle" font-family="${MONO}" font-size="7.2" font-weight="600" fill="#0a0a0a">3. RESERVE &amp; CAP SHIELD</text>
  <text x="419" y="83" text-anchor="middle" font-family="${MONO}" font-size="7.1" font-weight="600" fill="#0a0a0a">Sell floor: U_far &gt;= R_sell</text>
  <text x="419" y="96" text-anchor="middle" font-family="${SANS}" font-size="7.5" fill="#4a4a4a">Protects instant exits</text>
  <text x="419" y="107" text-anchor="middle" font-family="${MONO}" font-size="6.9" fill="#525250">UTC daily cap: C_daily</text>

  <line x1="494" y1="86" x2="516" y2="86" stroke="#0a0a0a" stroke-width="1.15" marker-end="url(#f3-arr)"/>

  <!-- Node 4 -->
  <rect x="518" y="52" width="146" height="68" fill="#ffffff" stroke="#0a0a0a" stroke-width="1.2"/>
  <rect x="518" y="52" width="146" height="18" fill="#ececeb"/>
  <line x1="518" y1="70" x2="664" y2="70" stroke="#0a0a0a" stroke-width="0.8"/>
  <text x="591" y="64" text-anchor="middle" font-family="${MONO}" font-size="7.2" font-weight="600" fill="#0a0a0a">4. QUOTE INTEGRITY</text>
  <text x="591" y="83" text-anchor="middle" font-family="${SANS}" font-size="7.8" font-weight="600" fill="#0a0a0a">Live Native USD Oracle</text>
  <text x="591" y="96" text-anchor="middle" font-family="${MONO}" font-size="6.6" fill="#525250">Gate: outUsd / refUsd &gt;= r_min</text>
  <text x="591" y="107" text-anchor="middle" font-family="${MONO}" font-size="6.8" fill="#525250">Echoed quoteRequest check</text>

  <!-- Vertical turn arrow from Node 4 down to Row 2 (Node 5) -->
  <path d="M 591 120 L 591 148" fill="none" stroke="#0a0a0a" stroke-width="1.15" marker-end="url(#f3-arr)"/>
  <text x="599" y="137" font-family="${MONO}" font-size="6.9" fill="#525250">verified</text>

  <!-- ROW 2 (Right to Left): Atomic Pre-Submit -> Cross-Chain Settle -> Post-Settle Verify -->
  <!-- Node 5 (Bottom Right) -->
  <rect x="462" y="150" width="202" height="70" fill="#ffffff" stroke="#0a0a0a" stroke-width="1.2"/>
  <rect x="462" y="150" width="202" height="18" fill="#0a0a0a"/>
  <text x="563" y="162" text-anchor="middle" font-family="${MONO}" font-size="7.3" font-weight="600" fill="#ffffff">5. ATOMIC PRE-SUBMIT</text>
  <text x="563" y="182" text-anchor="middle" font-family="${MONO}" font-size="7.4" font-weight="600" fill="#0a0a0a">Persist pendingByChain[c]</text>
  <text x="563" y="195" text-anchor="middle" font-family="${SANS}" font-size="7.6" fill="#4a4a4a">Record depositAddress</text>
  <text x="563" y="208" text-anchor="middle" font-family="${MONO}" font-size="6.9" fill="#525250">Crash-safe reconcile</text>

  <line x1="462" y1="185" x2="434" y2="185" stroke="#0a0a0a" stroke-width="1.15" marker-end="url(#f3-arr)"/>

  <!-- Node 6 (Bottom Mid) -->
  <rect x="220" y="150" width="212" height="70" fill="#f6f6f5" stroke="#0a0a0a" stroke-width="1.2"/>
  <rect x="220" y="150" width="212" height="18" fill="#ececeb"/>
  <line x1="220" y1="168" x2="432" y2="168" stroke="#0a0a0a" stroke-width="0.8"/>
  <text x="326" y="162" text-anchor="middle" font-family="${MONO}" font-size="7.3" font-weight="600" fill="#0a0a0a">6. CROSS-CHAIN SETTLE</text>
  <text x="326" y="182" text-anchor="middle" font-family="${MONO}" font-size="7.5" font-weight="600" fill="#0a0a0a">intents.far USDC -&gt; Native</text>
  <text x="326" y="195" text-anchor="middle" font-family="${SANS}" font-size="7.6" fill="#4a4a4a">Intents: 7-23 s observed</text>
  <text x="326" y="208" text-anchor="middle" font-family="${MONO}" font-size="6.9" fill="#525250">L2 Relay option: ~1 s</text>

  <line x1="220" y1="185" x2="192" y2="185" stroke="#0a0a0a" stroke-width="1.15" marker-end="url(#f3-arr)"/>

  <!-- Node 7 (Bottom Left) -->
  <rect x="16" y="150" width="174" height="70" fill="#ffffff" stroke="#0a0a0a" stroke-width="1.2"/>
  <rect x="16" y="150" width="174" height="18" fill="#ececeb"/>
  <line x1="16" y1="168" x2="190" y2="168" stroke="#0a0a0a" stroke-width="0.8"/>
  <text x="103" y="162" text-anchor="middle" font-family="${MONO}" font-size="7.3" font-weight="600" fill="#0a0a0a">7. POST-SETTLE VERIFY</text>
  <text x="103" y="182" text-anchor="middle" font-family="${SANS}" font-size="7.8" font-weight="600" fill="#0a0a0a">Confirm F_c increased</text>
  <text x="103" y="195" text-anchor="middle" font-family="${MONO}" font-size="7" fill="#4a4a4a">Clear pendingByChain[c]</text>
  <text x="103" y="208" text-anchor="middle" font-family="${MONO}" font-size="6.9" fill="#525250">Cooldown if unchanged</text>

  <!-- Loopback arrow from Node 7 back to Node 1 -->
  <line x1="82" y1="150" x2="82" y2="122" stroke="#525250" stroke-width="1.05" stroke-dasharray="3.5 2.5" marker-end="url(#f3-arr-muted)"/>
  <text x="88" y="139" font-family="${MONO}" font-size="6.9" fill="#525250">async reconcile cycle</text>

  <!-- Bottom Safety Strip: Burst Protection & Multi-Solver Scale Path -->
  <rect x="16" y="234" width="648" height="54" fill="#f9f9f8" stroke="#b8b8b5" stroke-width="0.9"/>
  <text x="28" y="250" font-family="${MONO}" font-size="7.4" font-weight="600" fill="#0a0a0a">FAIL-CLOSED BURST ISOLATION &amp; MULTI-SOLVER SCALING</text>
  <text x="28" y="264" font-family="${SANS}" font-size="7.7" fill="#3a3a3a">If concurrent buys drain one chain faster than cross-chain settlement, FloatLedger rejects new quotes on that chain before user funds move.</text>
  <text x="28" y="277" font-family="${SANS}" font-size="7.7" fill="#525250">Competing Solvers scale horizontally with hedged native float cushions sized to each network's demand.</text>
</svg>`;
}

/**
 * Figure 4 (Section 7): Empirical Mainnet Buy Latency Comparison Chart.
 * Horizontal stacked bar chart: Phase 1 Measured (1Click HTTP 2.95 s + live chain confirm)
 * vs Phase 2 Projected (Solver Bus WS ~0.30 s + live chain confirm) across Base, Robinhood, Solana, NEAR.
 */
export function renderFigure4Latency() {
  const rows = [
    { chain: "Base (8453)", venue: "Relay / Uni v3", chainSec: 0.56 },
    { chain: "Robinhood (4663)", venue: "Relay / Uni v3", chainSec: 1.45 },
    { chain: "Solana", venue: "Jupiter / PumpSwap", chainSec: 1.85 },
    { chain: "NEAR", venue: "Rhea Finance", chainSec: 7.25 },
  ];

  const p1L1 = 2.95;
  const p2L1 = 0.30;

  const plotLeft = 136;
  const plotRight = 536;
  const plotWidth = plotRight - plotLeft; // 400 px for 11.0 s scale
  const maxSec = 11.0;
  const pxPerSec = plotWidth / maxSec;

  const startY = 64;
  const groupH = 52;
  const barH = 14;
  const barGap = 4;

  // Gridlines at 0, 2, 4, 6, 8, 10 s
  const ticks = [0, 2, 4, 6, 8, 10];
  const gridSvg = ticks
    .map((t) => {
      const x = (plotLeft + t * pxPerSec).toFixed(1);
      return `
        <line x1="${x}" y1="${startY - 8}" x2="${x}" y2="${startY + rows.length * groupH - 8}" stroke="${t === 0 ? "#0a0a0a" : "#e2e2e0"}" stroke-width="${t === 0 ? "1" : "0.75"}"/>
        <text x="${x}" y="${startY + rows.length * groupH + 6}" text-anchor="middle" font-family="${MONO}" font-size="7.4" fill="#525250">${t} s</text>
      `;
    })
    .join("");

  const barsSvg = rows
    .map((r, idx) => {
      const gy = startY + idx * groupH;
      const y1 = gy;
      const y2 = gy + barH + barGap;

      const p1L1W = p1L1 * pxPerSec;
      const chainW = r.chainSec * pxPerSec;
      const p1Total = p1L1 + r.chainSec;
      const p1End = plotLeft + p1L1W + chainW;

      const p2L1W = p2L1 * pxPerSec;
      const p2Total = p2L1 + r.chainSec;
      const p2End = plotLeft + p2L1W + chainW;

      return `
        <!-- Group Label -->
        <text x="${plotLeft - 10}" y="${y1 + 10}" text-anchor="end" font-family="${SANS}" font-size="8.6" font-weight="700" fill="#0a0a0a">${r.chain}</text>
        <text x="${plotLeft - 10}" y="${y2 + 10}" text-anchor="end" font-family="${MONO}" font-size="6.8" fill="#6b6b68">${r.venue}</text>

        <!-- Phase 1 Bar (Measured) -->
        <rect x="${plotLeft}" y="${y1}" width="${p1L1W.toFixed(1)}" height="${barH}" fill="#0a0a0a"/>
        <rect x="${(plotLeft + p1L1W).toFixed(1)}" y="${y1}" width="${chainW.toFixed(1)}" height="${barH}" fill="#7a7a76"/>
        <text x="${(p1End + 6).toFixed(1)}" y="${y1 + 10.2}" font-family="${MONO}" font-size="7.6" font-weight="600" fill="#0a0a0a">${p1Total.toFixed(2)} s</text>
        <text x="${(p1End + 46).toFixed(1)}" y="${y1 + 10.2}" font-family="${MONO}" font-size="6.9" fill="#6b6b68">P1 (2.95 + ${r.chainSec.toFixed(2)})</text>

        <!-- Phase 2 Bar (Projected) -->
        <rect x="${plotLeft}" y="${y2}" width="${p2L1W.toFixed(1)}" height="${barH}" fill="url(#f4-hatch)" stroke="#0a0a0a" stroke-width="0.9"/>
        <rect x="${(plotLeft + p2L1W).toFixed(1)}" y="${y2}" width="${chainW.toFixed(1)}" height="${barH}" fill="#b8b8b4" stroke="#525250" stroke-width="0.6"/>
        <text x="${(p2End + 6).toFixed(1)}" y="${y2 + 10.2}" font-family="${MONO}" font-size="7.6" font-weight="600" fill="#0a0a0a">${p2Total.toFixed(2)} s</text>
        <text x="${(p2End + 46).toFixed(1)}" y="${y2 + 10.2}" font-family="${MONO}" font-size="6.9" fill="#6b6b68">P2 (0.30 + ${r.chainSec.toFixed(2)})</text>

        ${idx < rows.length - 1 ? `<line x1="16" y1="${gy + groupH - 10}" x2="664" y2="${gy + groupH - 10}" stroke="#efefed" stroke-width="0.75"/>` : ""}
      `;
    })
    .join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 680 308" width="100%" role="img" aria-label="Empirical Mainnet Buy Latency: Phase 1 Measured vs Phase 2 Projected">
  <defs>
    <pattern id="f4-hatch" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <rect width="5" height="5" fill="#f6f6f5"/>
      <line x1="0" y1="0" x2="0" y2="5" stroke="#0a0a0a" stroke-width="1.3"/>
    </pattern>
  </defs>

  <rect x="0.5" y="0.5" width="679" height="307" fill="#ffffff" stroke="#d4d4d2" stroke-width="1"/>

  <!-- Title & Legend Header -->
  <rect x="12" y="12" width="656" height="36" fill="#f6f6f5" stroke="#d4d4d2" stroke-width="0.75"/>
  <text x="22" y="26" font-family="${MONO}" font-size="7.6" font-weight="600" letter-spacing="0.05em" fill="#0a0a0a">EMPIRICAL MAINNET BUY LATENCY (SECONDS) · FOUR-CHAIN REFERENCE (DEC 9, 2026)</text>

  <!-- Legend Row -->
  <rect x="22" y="34" width="10" height="8" fill="#0a0a0a"/>
  <text x="36" y="41" font-family="${SANS}" font-size="7.2" fill="#0a0a0a">P1: 1Click HTTP (2.95 s measured)</text>

  <rect x="186" y="34" width="10" height="8" fill="#7a7a76"/>
  <text x="200" y="41" font-family="${SANS}" font-size="7.2" fill="#0a0a0a">P1: Live chain confirm</text>

  <rect x="314" y="34" width="10" height="8" fill="url(#f4-hatch)" stroke="#0a0a0a" stroke-width="0.8"/>
  <text x="328" y="41" font-family="${SANS}" font-size="7.2" fill="#0a0a0a">P2: Solver Bus WS (~0.30 s proj.)</text>

  <rect x="488" y="34" width="10" height="8" fill="#b8b8b4" stroke="#525250" stroke-width="0.6"/>
  <text x="502" y="41" font-family="${SANS}" font-size="7.2" fill="#0a0a0a">P2: Live chain confirm</text>

  <!-- Gridlines & Bars -->
  ${gridSvg}
  ${barsSvg}

  <!-- Axis Caption -->
  <text x="${(plotLeft + plotWidth / 2).toFixed(1)}" y="296" text-anchor="middle" font-family="${SANS}" font-size="7.5" fill="#525250">Elapsed Settlement-to-Fill Time (Seconds, Lower Is Faster)</text>
</svg>`;
}
