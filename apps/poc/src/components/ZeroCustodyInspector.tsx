import { useState } from "react";
import { Check, ChevronDown, Copy, Download } from "lucide-react";
import { toast } from "sonner";
import {
  deriveFarAccount,
  deriveFreshWallet,
  scanDerivedWallets,
  type AttestationReport,
  type ChainId,
  type SovereignScanReport,
} from "@unrlzd/blindfill";
import { hexToBytes, SOLVER_URL, type DemoAuthSession } from "../api.js";
import { useVerifiedAttestation } from "../proof/useVerifiedAttestation.js";
import { CHAIN_META } from "./TokenFeedRail.js";
import { Pane } from "../look/Glass.js";
import { DotLinkBreaker } from "./UnrlzdDotArt.js";
import "../styles/poc.css";

const CHAINS: readonly ChainId[] = ["solana", "base", "robinhood", "bnb", "near"];

export function extractFailedScanChains(
  report: Pick<SovereignScanReport, "errors">,
  fetchNoAnswer: ReadonlySet<ChainId> = new Set(),
): Set<ChainId> {
  const failed = new Set<ChainId>(fetchNoAnswer);
  for (const item of report.errors ?? []) {
    if (CHAINS.includes(item.chain)) failed.add(item.chain);
  }
  return failed;
}

function shortHex(val: string, head = 14, tail = 10): string {
  if (val.length <= head + tail + 1) return val;
  return `${val.slice(0, head)}…${val.slice(-tail)}`;
}

function formatNativeRaw(raw: string, symbol: string): string {
  try {
    const units = BigInt(raw);
    if (units <= 0n) return "0";
    const decimals = symbol === "NEAR" ? 24 : symbol === "SOL" ? 9 : 18;
    const base = 10n ** BigInt(decimals);
    const whole = units / base;
    const frac = (units % base).toString().padStart(decimals, "0");
    const shown = frac.slice(0, 6).replace(/0+$/, "");
    if (whole === 0n && !shown) return "< 0.000001";
    return shown ? `${whole}.${shown}` : whole.toString();
  } catch {
    return raw;
  }
}

export function ZeroCustodyInspector(props: {
  readonly session: DemoAuthSession;
  readonly lastSignedPayload: string | null;
  readonly walletIndex: number;
  readonly attestation?: AttestationReport | null;
  readonly attestationDown?: boolean;
}) {
  const [scan, setScan] = useState<SovereignScanReport | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [unread, setUnread] = useState<ReadonlySet<ChainId>>(new Set());
  const [showRaw, setShowRaw] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const root = hexToBytes(props.session.disposableRootHex);
  const far = deriveFarAccount(root);
  const sampleWallets = CHAINS.map((c) => deriveFreshWallet(root, c, Math.max(0, props.walletIndex - 1)));

  function exportRecoveryKit() {
    if (!props.session.disposableRootHex || !/^[0-9a-f]{64}$/i.test(props.session.disposableRootHex.trim())) return;
    const payload = JSON.stringify(
      {
        version: 1,
        product: "UNRLZD BlindFill",
        farAccountId: far.account.accountId,
        rootHex: props.session.disposableRootHex.trim().toLowerCase(),
        nextWalletIndex: props.walletIndex,
        exportedAt: new Date().toISOString(),
      },
      null,
      2,
    );
    const blob = new Blob([payload], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `unrlzd-blindfill-recovery-${far.account.accountId.slice(0, 8)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast.success("Recovery kit downloaded locally");
  }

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
    // the scan counts a chain that did not answer as empty: note which ones, to say so
    const noAnswer = new Set<ChainId>();
    try {
      const report = await scanDerivedWallets(root, {
        fetchFn: async (url, init) => {
          const chain = CHAINS.find((c) => String(url).endsWith(`/${c}`));
          try {
            const res = await fetch(url, init);
            // NEAR answers with an error for an address that was never used
            const failed = !res.ok || (chain !== "near" && "error" in (await res.clone().json()));
            if (failed && chain) noAnswer.add(chain);
            return res;
          } catch (err) {
            if (chain) noAnswer.add(chain);
            throw err;
          }
        },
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
      const failedChains = extractFailedScanChains(report, noAnswer);
      if (failedChains.size > 0) {
        const labels = CHAINS.filter((c) => failedChains.has(c)).map((c) => CHAIN_META[c].label).join(", ");
        setScanError(`Incomplete balance read: no answer from ${labels}. Do not assume empty; scan again.`);
      }
      setUnread(failedChains);
    } catch (err) {
      setScanError((err as Error).message);
    } finally {
      setScanning(false);
    }
  }

  const attestation = props.attestation ?? null;
  const attState = useVerifiedAttestation(attestation);
  const attEval = attState.attEval;

  const copyBtn = (key: string, val: string, label: string, text = "Copy") => (
    <button
      type="button"
      className={`ep-action-btn ${copiedKey === key ? "is-copied" : ""}`}
      aria-label={`${text} ${label}`}
      onClick={() => copyValue(key, val, label)}
    >
      {copiedKey === key ? <Check size={12} /> : <Copy size={12} />}
      <span>{copiedKey === key ? "Copied" : text}</span>
    </button>
  );

  return (
    <div className="zc-stage">
      {/* who holds what */}
      <section className="zc-hold glass" aria-label="Non-custodial architecture">
        <Pane />
        <h1 className="ep-h1">Non-custodial by design</h1>
        <p className="ep-lead">
          Cash stays in your own NEAR Confidential Intents account, and every fill settles into a wallet only your key
          opens. If UNRLZD goes offline, your key still recovers both.
        </p>

        <div className="zc-art">
          <DotLinkBreaker variant="hero" className="ep-custody-breaker" />
        </div>

        <div className="zc-parts">
          <div>
            <h2>Client Key</h2>
            <p>Made and kept in this browser. It signs every payment here.</p>
          </div>
          <div>
            <h2>Derived Wallet</h2>
            <p>A new receiving address for every fill, with no history.</p>
          </div>
          <div>
            <h2>Direct Ownership</h2>
            <p>Tokens arrive in wallets you control on 5 chains.</p>
          </div>
        </div>

        <div className="zc-foot">
          <span className="zc-zero num">$0</span>
          <p>
            <strong>Resting Custody</strong>
            The solver fills from its own float and never holds your keys.
          </p>
        </div>
      </section>

      {/* the solver's report */}
      <section
        className="zc-tdx glass"
        data-testid="tdx-attestation-panel"
        aria-label={attState.verified ? "Live Sealed Enclave" : "Solver Enclave Attestation"}
      >
        <Pane />
        <div className="zc-head">
          <h2 className="poc-col-title">{attState.verified ? "Live Sealed Enclave" : "Solver Enclave Attestation"}</h2>
          {attState.verified ? (
            <span className="ep-state-text is-bright">Intel TDX · MRTD &amp; report_data bound</span>
          ) : attState.checking ? (
            <span className="ep-state-text">Checking...</span>
          ) : attestation?.mode === "phase1-non-tee" ? (
            <span className="ep-state-text is-neutral">Phase 1 Non-TEE Mode</span>
          ) : attestation ? (
            <span className="ep-state-text is-warn">Attestation Check Failed</span>
          ) : (
            <span className="ep-state-text">{props.attestationDown ? "No answer" : "Loading"}</span>
          )}
        </div>

        <div className="zc-scroll">
          {attEval.isLiveTdx && attestation ? (
            <>
              <dl className="zc-rows">
                <div>
                  <dt>MRTD</dt>
                  <dd className="num" title={attestation.measurementSha384 ?? undefined}>
                    {attestation.measurementSha384 ? shortHex(attestation.measurementSha384, 14, 10) : "Unavailable"}
                  </dd>
                  {attestation.measurementSha384 && copyBtn("tdx-mrtd", attestation.measurementSha384, "MRTD")}
                </div>
                <div>
                  <dt>Compose Hash</dt>
                  <dd className="num" title={attestation.composeHash ?? undefined}>
                    {attestation.composeHash ? shortHex(attestation.composeHash, 14, 10) : "Unavailable"}
                  </dd>
                  {attestation.composeHash && copyBtn("tdx-compose", attestation.composeHash, "Compose hash")}
                </div>
                <div>
                  <dt>App ID</dt>
                  <dd className="num" title={attestation.appId ?? undefined}>
                    {attestation.appId ?? "Unavailable"}
                  </dd>
                  {attestation.appId && copyBtn("tdx-appid", attestation.appId, "App ID")}
                </div>
                <div className="is-long">
                  <dt>report_data Binding Check</dt>
                  <dd className={attState.verified ? undefined : attState.checking ? undefined : "is-warn"}>
                    {attState.verified
                      ? `Bound · pinned MRTD, compose hash, enclave app_cert, solverFarId + ${Object.keys(attestation.chainAddresses).length} chain floats`
                      : attState.checking
                        ? "Checking hardware quote signatures against Intel root key..."
                        : `Failed · ${attState.failedReason ?? "Binding mismatch"}`}
                  </dd>
                </div>
                <div>
                  <dt>Raw DCAP Quote</dt>
                  <dd className="num">
                    {attEval.rawQuoteBytes > 0 ? `${attEval.rawQuoteBytes.toLocaleString("en-US")} bytes` : "Unavailable"}
                  </dd>
                  {attestation.rawQuoteHex &&
                    copyBtn("tdx-quote", attestation.rawQuoteHex, "Raw DCAP quote hex", "Copy Quote Hex")}
                </div>
              </dl>
              <div className="zc-tdx-foot">
                {attState.verified && attestation.disclosure && <p>{attestation.disclosure}</p>}
                {attEval.verificationUrl && (
                  <a
                    href={attEval.verificationUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="ep-link-inline"
                    data-testid="tdx-trust-center-link"
                  >
                    Verify full DCAP quote on Phala Trust Center ↗
                  </a>
                )}
              </div>
            </>
          ) : (
            <p className="zc-note">
              {attestation
                ? (attState.verified ? attestation.disclosure?.trim() : null) ||
                  "Solver did not return a verified Intel TDX attestation report."
                : props.attestationDown
                  ? "The solver did not answer. Its report cannot be checked right now."
                  : "Fetching live hardware attestation report from solver."}
            </p>
          )}
        </div>
      </section>

      {/* the addresses, made here */}
      <section className="zc-keys glass" aria-label="Client-side derivation">
        <Pane />
        <div className="zc-head">
          <h2 className="poc-col-title">Client-Side Derivation</h2>
        </div>
        <div className="zc-scroll">
          <ul className="zc-list">
            <li>
              <img src="/logos/near-intents.jpg" alt="" width={26} height={26} className="ep-logo-round" />
              <span className="zc-name">
                Private NEAR Account
                <small className="num">intents.far · ed25519</small>
              </span>
              <span className="zc-addr num">
                {far.account.accountId.slice(0, 6)}…{far.account.accountId.slice(-4)}
              </span>
              {copyBtn("far", far.account.accountId, "Private NEAR account")}
            </li>
            {sampleWallets.map((w) => {
              const ch = CHAIN_META[w.chain];
              const k = `${w.chain}-${w.index}`;
              return (
                <li key={k}>
                  <img
                    src={ch.icon}
                    alt=""
                    width={26}
                    height={26}
                    className={w.chain === "solana" ? "ep-sol-ring" : undefined}
                  />
                  <span className="zc-name">
                    {ch.label} Wallet {w.index + 1}
                    <small className="num">{w.path}</small>
                  </span>
                  <span className="zc-addr num">
                    {w.address.slice(0, 6)}…{w.address.slice(-4)}
                  </span>
                  {copyBtn(k, w.address, `${ch.label} address`)}
                </li>
              );
            })}
          </ul>

          {props.session.disposableRootHex && /^[0-9a-f]{64}$/i.test(props.session.disposableRootHex.trim()) && (
            <div className="zc-portability">
              <div className="zc-port-head">
                <strong>Session Backup</strong>
                <span>Move to another browser</span>
              </div>
              <div className="zc-port-btns">
                <button
                  type="button"
                  className={`zc-port-btn${copiedKey === "session-key" ? " is-copied" : ""}`}
                  data-testid="inspector-copy-session-key-btn"
                  onClick={() => copyValue("session-key", props.session.disposableRootHex.trim(), "Session key (keep private)")}
                >
                  {copiedKey === "session-key" ? (
                    <Check size={13} strokeWidth={2.2} aria-hidden="true" />
                  ) : (
                    <Copy size={13} strokeWidth={2} aria-hidden="true" />
                  )}
                  <span>{copiedKey === "session-key" ? "Copied" : "Copy Key"}</span>
                </button>
                <button
                  type="button"
                  className="zc-port-btn"
                  data-testid="inspector-export-recovery-btn"
                  onClick={exportRecoveryKit}
                >
                  <Download size={13} strokeWidth={2} aria-hidden="true" />
                  <span>Backup .json</span>
                </button>
              </div>
            </div>
          )}
          <button
            type="button"
            className="zc-drawer-btn"
            aria-expanded={showRaw}
            onClick={() => setShowRaw((v) => !v)}
          >
            <span>Last signed payment</span>
            <ChevronDown size={15} strokeWidth={2} aria-hidden="true" />
          </button>
          {showRaw && (
            <pre className="zc-raw num">
              {(() => {
                if (!props.lastSignedPayload) return "Make a trade to see the payment this browser signed.";
                try {
                  return JSON.stringify(JSON.parse(props.lastSignedPayload), null, 2);
                } catch {
                  return props.lastSignedPayload;
                }
              })()}
            </pre>
          )}
        </div>
      </section>

      {/* finding them again */}
      <section className="zc-find glass" aria-label="Sovereign recovery scanner">
        <Pane />
        <div className="zc-head">
          <h2 className="poc-col-title">Sovereign Recovery Scanner</h2>
        </div>
        <div className="zc-scroll">
          <ul className="zc-list" aria-label="Per-chain recovery status">
            {CHAINS.map((c) => {
              const ch = CHAIN_META[c];
              const found = scan ? scan.nonZeroWallets.filter((w) => w.chain === c) : [];
              return (
                <li key={c}>
                  <img
                    src={ch.icon}
                    alt=""
                    width={26}
                    height={26}
                    className={c === "solana" ? "ep-sol-ring" : undefined}
                  />
                  <span className="zc-name">
                    {ch.label}
                    {found.map((hit) => (
                      <small key={hit.index} className="num">
                        Wallet {hit.index + 1} · {formatNativeRaw(hit.nativeBalanceRaw, hit.nativeSymbol)}{" "}
                        {hit.nativeSymbol}
                      </small>
                    ))}
                  </span>
                  <span className={`zc-found ${found.length > 0 ? "is-found" : ""}`} data-busy={scanning}>
                    {scanning
                      ? "Scanning"
                      : scan === null
                        ? "Not scanned"
                        : unread.has(c)
                          ? "No answer"
                          : found.length === 0
                            ? "Empty"
                            : `${found.length} with a balance`}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
        <div className="zc-scan">
          <p className={scanError ? "zc-note is-warn" : "zc-note"} role={scanError ? "alert" : undefined}>
            {scanError ??
              (scan
                ? `Checked ${scan.allDerivedCount} addresses. ${scan.nonZeroWallets.length} hold a native balance.`
                : "Reads every wallet your key made, through the solver.")}
          </p>
          <button type="button" className="ep-scan-cta" disabled={scanning} onClick={runSovereignExitScan}>
            {scanning ? "Scanning 5 chains..." : "Scan wallets across 5 chains"}
          </button>
        </div>
      </section>
    </div>
  );
}
