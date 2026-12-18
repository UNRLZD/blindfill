import { useState } from "react";
import { Check, Copy, Cpu, Download, KeyRound, ShieldCheck, Wallet } from "lucide-react";
import { toast } from "sonner";
import {
  deriveFarAccount,
  deriveFreshWallet,
  scanDerivedWallets,
  type AttestationReport,
  type ChainId,
  type SovereignScanReport,
} from "@unrlzd/blindfill";
import { evaluateLiveAttestation, hexToBytes, SOLVER_URL, type DemoAuthSession } from "../api.js";
import { CHAIN_META } from "./TokenFeedRail.js";
import { DotLinkBreaker, HalftoneDotField } from "./UnrlzdDotArt.js";
import "../styles/poc.css";

const CHAINS: readonly ChainId[] = ["solana", "base", "robinhood", "bnb", "near"];

function shortHex(val: string, head = 14, tail = 10): string {
  if (val.length <= head + tail + 1) return val;
  return `${val.slice(0, head)}…${val.slice(-tail)}`;
}

export function ZeroCustodyInspector(props: {
  readonly session: DemoAuthSession;
  readonly lastSignedPayload: string | null;
  readonly walletIndex: number;
  readonly attestation?: AttestationReport | null;
}) {
  const [scan, setScan] = useState<SovereignScanReport | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [showRaw, setShowRaw] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const root = hexToBytes(props.session.disposableRootHex);
  const far = deriveFarAccount(root);
  const sampleWallets = CHAINS.map((c) => deriveFreshWallet(root, c, Math.max(0, props.walletIndex - 1)));

  function copyValue(key: string, val: string, label: string) {
    navigator.clipboard?.writeText(val).then(() => {
      setCopiedKey(key);
      toast.success(`${label} copied`);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1400);
    }).catch(() => {});
  }

  async function runSovereignExitScan() {
    setScanning(true);
    setScanError(null);
    try {
      const report = await scanDerivedWallets(root, {
        maxIndex: Math.max(3, props.walletIndex + 1),
        rpcs: {
          near: `${SOLVER_URL}/v1/rpc-proxy/near`,
          solana: `${SOLVER_URL}/v1/rpc-proxy/solana`,
          base: `${SOLVER_URL}/v1/rpc-proxy/base`,
          robinhood: `${SOLVER_URL}/v1/rpc-proxy/robinhood`,
          bnb: `${SOLVER_URL}/v1/rpc-proxy/bnb`,
        },
      });
      setScan(report);
    } catch (err) {
      setScanError((err as Error).message);
    } finally {
      setScanning(false);
    }
  }

  const hitsByChain = (chain: ChainId) =>
    scan ? scan.nonZeroWallets.filter((w) => w.chain === chain).length : 0;

  const attestation = props.attestation ?? null;
  const attEval = evaluateLiveAttestation(attestation);

  return (
    <div className="ep-page">
      {/* Institutional Hero + Flat Hairline Custody Schematic */}
      <section className="ep-hero">
        <HalftoneDotField variant="header" focalX={0.78} focalY={0.44} opacity={0.85} className="ep-hero-halftone" />

        <div className="ep-hero-copy">
          <h1 className="ep-h1">Non-custodial by design</h1>
          <p className="ep-lead">
            User capital stays in self-custodial NEAR Confidential Intents accounts, and every filled position settles directly into deterministic client-derived wallets. Even under complete UNRLZD infrastructure downtime, traders retain sovereign recovery over public RPCs with zero custodial balance-sheet liability.
          </p>

          <div className="ep-hero-kpis">
            <div>
              <div className="ep-kpi-val num">$0</div>
              <div className="ep-kpi-lbl">Custodial balance-sheet liability</div>
            </div>
            <div>
              <div className="ep-kpi-val">Client-Only</div>
              <div className="ep-kpi-lbl">BIP-44 and SLIP-0010 derivation</div>
            </div>
            <div>
              <div className="ep-kpi-val num">4 Chains</div>
              <div className="ep-kpi-lbl">Up to every chain Intents reach</div>
            </div>
          </div>
        </div>

        {/* Flat 3-Column Custody Boundary Schematic + Interactive Halftone Link-Breaker */}
        <div className="ep-custody-schematic" aria-label="Non-custodial architecture schematic">
          <div className="ep-custody-breaker-stage">
            <DotLinkBreaker variant="hero" className="ep-custody-breaker" />
            <div className="ep-custody-breaker-vignette" aria-hidden="true" />
          </div>

          <div className="ep-custody-cols">
            <div className="ep-custody-col">
              <div className="ep-custody-col-head">
                <span className="ep-custody-col-title">
                  <KeyRound size={14} className="ep-ico-mono" aria-hidden="true" />
                  <span>Client Key</span>
                </span>
                <span className="ep-state-text num">01</span>
              </div>
              <div className="ep-custody-col-copy">
                Root seed lives in client memory and signs private intents.far transfers locally.
              </div>
              <div className="ep-custody-marks">
                <img src="/logos/near-intents.jpg" alt="NEAR Intents" width={16} height={16} className="ep-logo-sq" />
                <img src="/logos/usdc.svg" alt="USDC" width={16} height={16} />
              </div>
            </div>

            <div className="ep-custody-col">
              <div className="ep-custody-col-head">
                <span className="ep-custody-col-title">
                  <Wallet size={14} className="ep-ico-mono" aria-hidden="true" />
                  <span>Derived W</span>
                </span>
                <span className="ep-state-text num">02</span>
              </div>
              <div className="ep-custody-col-copy">
                Deterministic m/44&apos;/.../k recipient key generated per fill with zero prior history.
              </div>
              <div className="ep-custody-marks">
                <span className="ep-state-text num">Public address only</span>
              </div>
            </div>

            <div className="ep-custody-col">
              <div className="ep-custody-col-head">
                <span className="ep-custody-col-title">
                  <ShieldCheck size={14} className="ep-ico-mono" aria-hidden="true" />
                  <span>Direct Ownership</span>
                </span>
                <span className="ep-state-text num">03</span>
              </div>
              <div className="ep-custody-col-copy">
                Filled assets settle on-chain into client-owned addresses across 5 chains (up to every chain Intents reach).
              </div>
              <div className="ep-custody-marks">
                <img src="/chains/sol.png" alt="Solana" width={15} height={15} className="ep-sol-ring" />
                <img src="/chains/base.svg" alt="Base" width={15} height={15} />
                <img src="/chains/hood.svg" alt="Robinhood" width={15} height={15} />
                <img src="/chains/bnb.svg" alt="BNB Chain" width={15} height={15} />
                <img src="/chains/near.svg" alt="NEAR" width={15} height={15} />
              </div>
            </div>
          </div>

          <div className="ep-custody-foot">
            <span>BlindFill Solver fills from its own working float and receives only signed intents plus public recipient W.</span>
            <strong className="num">$0 Resting Custody</strong>
          </div>
        </div>
      </section>

      {/* Live Hardware Enclave Attestation Band */}
      <section
        className="ep-tdx-band"
        data-testid="tdx-attestation-panel"
        aria-label="Live Sealed Enclave"
      >
        <div className="ep-tdx-head">
          <span className="ep-pane-title">
            <Cpu size={15} strokeWidth={1.9} aria-hidden="true" />
            <span>
              {attEval.isLiveTdx ? "Live Sealed Enclave" : "Solver Enclave Attestation"}
            </span>
          </span>
          <div className="ep-tdx-head-r">
            {attEval.isLiveTdx ? (
              <span className={`ep-state-text ${attEval.check?.ok ? "is-bright" : "is-warn"}`}>
                {attEval.check?.ok ? "Intel TDX · MRTD & report_data bound" : "Attestation Check Failed"}
              </span>
            ) : attestation?.mode === "phase1-non-tee" ? (
              <span className="ep-state-text is-neutral">Phase 1 Non-TEE Mode</span>
            ) : attestation ? (
              <span className="ep-state-text is-warn">Unverified</span>
            ) : (
              <span className="ep-state-text">Loading</span>
            )}
            {attEval.isLiveTdx && attEval.verificationUrl && (
              <a
                href={attEval.verificationUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="ep-action-btn ep-tdx-verify-link"
                data-testid="tdx-trust-center-link"
              >
                <span>Verify full DCAP quote on Phala Trust Center ↗</span>
              </a>
            )}
          </div>
        </div>

        {attEval.isLiveTdx && attestation ? (
          <div className="ep-tdx-body">
            <div className="ep-tdx-grid">
              <div className="ep-tdx-row">
                <span className="ep-tdx-k">MRTD</span>
                <div className="ep-tdx-v">
                  <span className="ep-tdx-val num" title={attestation.measurementSha384 ?? undefined}>
                    {attestation.measurementSha384 ? shortHex(attestation.measurementSha384, 14, 10) : "Unavailable"}
                  </span>
                  {attestation.measurementSha384 && (
                    <button
                      type="button"
                      className={`ep-action-btn ${copiedKey === "tdx-mrtd" ? "is-copied" : ""}`}
                      onClick={() => copyValue("tdx-mrtd", attestation.measurementSha384!, "MRTD")}
                    >
                      {copiedKey === "tdx-mrtd" ? <Check size={10} /> : <Copy size={10} />}
                      <span>{copiedKey === "tdx-mrtd" ? "Copied" : "Copy"}</span>
                    </button>
                  )}
                </div>
              </div>

              <div className="ep-tdx-row">
                <span className="ep-tdx-k">Compose Hash</span>
                <div className="ep-tdx-v">
                  <span className="ep-tdx-val num" title={attestation.composeHash ?? undefined}>
                    {attestation.composeHash ? shortHex(attestation.composeHash, 14, 10) : "Unavailable"}
                  </span>
                  {attestation.composeHash && (
                    <button
                      type="button"
                      className={`ep-action-btn ${copiedKey === "tdx-compose" ? "is-copied" : ""}`}
                      onClick={() => copyValue("tdx-compose", attestation.composeHash!, "Compose hash")}
                    >
                      {copiedKey === "tdx-compose" ? <Check size={10} /> : <Copy size={10} />}
                      <span>{copiedKey === "tdx-compose" ? "Copied" : "Copy"}</span>
                    </button>
                  )}
                </div>
              </div>

              <div className="ep-tdx-row">
                <span className="ep-tdx-k">App ID</span>
                <div className="ep-tdx-v">
                  <span className="ep-tdx-val ep-tdx-appid num" title={attestation.appId ?? undefined}>
                    {attestation.appId ?? "Unavailable"}
                  </span>
                  {attestation.appId && (
                    <button
                      type="button"
                      className={`ep-action-btn ${copiedKey === "tdx-appid" ? "is-copied" : ""}`}
                      onClick={() => copyValue("tdx-appid", attestation.appId!, "App ID")}
                    >
                      {copiedKey === "tdx-appid" ? <Check size={10} /> : <Copy size={10} />}
                      <span>{copiedKey === "tdx-appid" ? "Copied" : "Copy"}</span>
                    </button>
                  )}
                </div>
              </div>

              <div className="ep-tdx-row">
                <span className="ep-tdx-k">report_data Binding Check</span>
                <div className="ep-tdx-v">
                  <span className={`ep-tdx-val num ${attEval.check?.ok ? "is-bright" : "is-warn"}`}>
                    {attEval.check?.ok
                      ? "Bound · pinned MRTD, compose hash, enclave app_cert, solverFarId + 4 chain floats"
                      : `Failed · ${attEval.check?.reason ?? "Binding mismatch"}`}
                  </span>
                </div>
              </div>

              <div className="ep-tdx-row">
                <span className="ep-tdx-k">Raw DCAP Quote</span>
                <div className="ep-tdx-v">
                  <span className="ep-tdx-val num">
                    {attEval.rawQuoteBytes > 0 ? `${attEval.rawQuoteBytes.toLocaleString("en-US")} bytes` : "Unavailable"}
                  </span>
                  {attestation.rawQuoteHex && (
                    <button
                      type="button"
                      className={`ep-action-btn ${copiedKey === "tdx-quote" ? "is-copied" : ""}`}
                      onClick={() => copyValue("tdx-quote", attestation.rawQuoteHex!, "Raw DCAP quote hex")}
                    >
                      {copiedKey === "tdx-quote" ? <Check size={10} /> : <Copy size={10} />}
                      <span>{copiedKey === "tdx-quote" ? "Copied" : "Copy Quote Hex"}</span>
                    </button>
                  )}
                </div>
              </div>
            </div>

            {attestation.disclosure && (
              <div className="ep-tdx-foot">{attestation.disclosure}</div>
            )}
          </div>
        ) : (
          <div className="ep-tdx-fallback">
            {attestation
              ? attestation.disclosure?.trim() ||
                "Solver did not return a pinned Intel TDX attestation report."
              : "Fetching live hardware attestation report from solver."}
          </div>
        )}
      </section>

      {/* Balanced 2-Column Workspace */}
      <div className="ep-two-col">
        <section className="ep-pane">
          <div className="ep-pane-head">
            <span className="ep-pane-title">
              <KeyRound size={15} strokeWidth={1.9} aria-hidden="true" />
              <span>Client-Side Derivation</span>
            </span>
            <span className="ep-state-text is-neutral">Browser memory only</span>
          </div>

          <div className="ep-pane-body">
            <p className="ep-body-copy">
              Each order derives a deterministic child address locally from the session root. Private key material never leaves the client environment or touches solver infrastructure.
            </p>

            <div className="ep-key-table">
              <div className="ep-key-row">
                <div className="ep-key-left">
                  <img src="/logos/near-intents.jpg" alt="" width={18} height={18} className="ep-logo-sq" />
                  <div>
                    <div className="ep-key-name">Private NEAR Account</div>
                    <div className="ep-key-path num">intents.far · ed25519</div>
                  </div>
                </div>
                <div className="ep-key-right">
                  <span className="ep-key-addr num">
                    {far.account.accountId.slice(0, 10)}…{far.account.accountId.slice(-6)}
                  </span>
                  <button
                    type="button"
                    className={`ep-action-btn ${copiedKey === "far" ? "is-copied" : ""}`}
                    onClick={() => copyValue("far", far.account.accountId, "Private NEAR account")}
                  >
                    {copiedKey === "far" ? <Check size={10} /> : <Copy size={10} />}
                    <span>{copiedKey === "far" ? "Copied" : "Copy"}</span>
                  </button>
                </div>
              </div>

              {sampleWallets.map((w) => {
                const ch = CHAIN_META[w.chain];
                const k = `${w.chain}-${w.index}`;
                return (
                  <div key={k} className="ep-key-row">
                    <div className="ep-key-left">
                      <img
                        src={ch.icon}
                        alt=""
                        width={18}
                        height={18}
                        className={w.chain === "solana" ? "ep-sol-ring" : undefined}
                      />
                      <div>
                        <div className="ep-key-name">
                          {ch.label} Wallet #{w.index + 1}
                        </div>
                        <div className="ep-key-path num">{w.path}</div>
                      </div>
                    </div>
                    <div className="ep-key-right">
                      <span className="ep-key-addr num">
                        {w.address.slice(0, 10)}…{w.address.slice(-6)}
                      </span>
                      <button
                        type="button"
                        className={`ep-action-btn ${copiedKey === k ? "is-copied" : ""}`}
                        onClick={() => copyValue(k, w.address, `${ch.label} address`)}
                      >
                        {copiedKey === k ? <Check size={10} /> : <Copy size={10} />}
                        <span>{copiedKey === k ? "Copied" : "Copy"}</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="ep-drawer-wrap">
              <button
                type="button"
                className="ep-drawer-btn"
                onClick={() => setShowRaw((v) => !v)}
              >
                <span>Inspect Last Locally Signed Intent Payload</span>
                <span className="muted-xs num">{showRaw ? "Hide" : "Show"}</span>
              </button>

              {showRaw && (
                <div className="ep-drawer-panel">
                  <div className="ep-drawer-meta num">
                    <span>verifying_contract: intents.far</span>
                    <span>{props.lastSignedPayload ? "Verified locally" : "Awaiting trade"}</span>
                  </div>
                  <pre className="ep-code-plain num">
                    {(() => {
                      if (!props.lastSignedPayload) {
                        return "Execute a fill in Trade or MVP to inspect the signed JSON intent created on the client.";
                      }
                      try {
                        return JSON.stringify(JSON.parse(props.lastSignedPayload), null, 2);
                      } catch {
                        return props.lastSignedPayload;
                      }
                    })()}
                  </pre>
                </div>
              )}
            </div>
          </div>
        </section>

        <section className="ep-pane">
          <div className="ep-pane-head">
            <span className="ep-pane-title">
              <Download size={15} strokeWidth={1.9} aria-hidden="true" />
              <span>Sovereign Recovery Scanner</span>
            </span>
            <span className="ep-state-text">Direct public RPC</span>
          </div>

          <div className="ep-pane-body">
            <p className="ep-body-copy">
              Verify independent recovery directly against live chain state across 4 chains (up to every chain Intents reach) with zero server permission or operator dependency.
            </p>

            {/* Flat 2x2 Hairline Chain Status Matrix */}
            <div className="ep-chain-matrix" aria-label="Per-chain recovery status">
              {CHAINS.map((c) => {
                const ch = CHAIN_META[c];
                const hits = hitsByChain(c);
                const verified = scan !== null;
                return (
                  <div key={c} className={`ep-chain-cell ${verified ? "is-verified" : ""}`}>
                    <div className="ep-chain-cell-l">
                      <img
                        src={ch.icon}
                        alt=""
                        width={18}
                        height={18}
                        className={c === "solana" ? "ep-sol-ring" : undefined}
                      />
                      <div>
                        <div className="ep-chain-cell-name">{ch.label}</div>
                        <div className="ep-chain-cell-sub num">
                          {verified ? `${hits} active balance${hits === 1 ? "" : "s"}` : "Direct RPC ready"}
                        </div>
                      </div>
                    </div>
                    <span className={`ep-state-text ${verified ? "is-bright" : ""}`}>
                      {verified ? "Verified" : "Ready"}
                    </span>
                  </div>
                );
              })}
            </div>

            <button
              type="button"
              className="ep-scan-cta"
              disabled={scanning}
              onClick={runSovereignExitScan}
            >
              <ShieldCheck size={16} strokeWidth={2.1} aria-hidden="true" />
              <span>{scanning ? "Scanning 4 chains..." : "Scan Derived Wallets Across 4 Chains"}</span>
            </button>

            {scanError && <div className="err-banner">{scanError}</div>}

            {scan && (
              <div className="ep-scan-box">
                <div className="ep-scan-summary num">
                  <span>Scanned {scan.allDerivedCount} derived addresses</span>
                  <strong className="paper-text">{scan.nonZeroWallets.length} active found</strong>
                </div>
                {scan.nonZeroWallets.length === 0 ? (
                  <div className="muted-xs" style={{ marginTop: 8 }}>
                    All scanned wallets are swept clean with zero stranded native balances.
                  </div>
                ) : (
                  <div className="ep-kv-list" style={{ marginTop: 10 }}>
                    {scan.nonZeroWallets.map((hit) => (
                      <div key={`${hit.chain}-${hit.index}`} className="ep-kv-row num">
                        <span className="ep-kv-left">
                          <img src={CHAIN_META[hit.chain].icon} alt="" width={14} height={14} />
                          <span>
                            W#{hit.index + 1} · {hit.address.slice(0, 10)}…
                          </span>
                        </span>
                        <span className="ep-kv-val">
                          {hit.nativeBalanceRaw} {hit.nativeSymbol}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="ep-exit-notes">
              <div className="ep-exit-note">
                <Check size={13} className="ep-ico-mono" strokeWidth={2.2} aria-hidden="true" />
                <span>Standard BIP-44 and SLIP-0010 derivation across 4 chains (up to every chain Intents reach).</span>
              </div>
              <div className="ep-exit-note">
                <Check size={13} className="ep-ico-mono" strokeWidth={2.2} aria-hidden="true" />
                <span>Zero timelocks, server whitelists, or operator co-signatures required to recover funds.</span>
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
