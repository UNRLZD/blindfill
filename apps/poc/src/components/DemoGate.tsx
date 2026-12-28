import { useEffect, useRef, useState } from "react";
import { ArrowRight, KeyRound, Lock, Upload } from "lucide-react";
import { motion } from "motion/react";
import { fetchSettlementHealth, loginInvite, type DemoAuthSession, type SettlementHealth } from "../api.js";
import { formatUserError } from "../lib/formatError.js";
import { FooterLinks } from "./FooterLinks.js";
import { SettlementNotice } from "./SettlementNotice.js";
import { HalftoneDotField } from "./UnrlzdDotArt.js";
import { GlassHost, Pane } from "../look/Glass.js";
import "../styles/poc.css";
import { Logo } from "../look/Logo.js";

const CHAIN_MARKS = [
  { label: "Solana", src: "/chains/sol.png", round: true },
  { label: "Base", src: "/chains/base.svg", round: false },
  { label: "Robinhood", src: "/chains/hood.svg", round: false },
  { label: "BNB", src: "/chains/bnb.svg", round: false },
  { label: "NEAR", src: "/chains/near.svg", round: false },
];

export function DemoGate(props: { onAuthenticated: (s: DemoAuthSession) => void }) {
  const [code, setCode] = useState("");
  const [recoveryKey, setRecoveryKey] = useState("");
  const [showImport, setShowImport] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [settlementHealth, setSettlementHealth] = useState<SettlementHealth | null>(null);
  const [pulseKey, setPulseKey] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const keyInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let active = true;
    let ctrl: AbortController | null = null;
    const poll = () => {
      ctrl?.abort();
      ctrl = new AbortController();
      void fetchSettlementHealth(ctrl.signal).then((health) => {
        if (!active) return;
        // Strictly fail-open: if /healthz fails (null), render no false banner
        setSettlementHealth(health);
      });
    };
    poll();
    const timer = setInterval(poll, 30_000);
    return () => {
      active = false;
      clearInterval(timer);
      ctrl?.abort();
    };
  }, []);

  function triggerPulse() {
    setPulseKey((k) => k + 1);
  }

  async function handleFilePick(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const content = await file.text();
      setRecoveryKey(content.trim());
      setError(null);
    } catch {
      setError("Could not read that recovery file.");
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (loading) return;
    triggerPulse();
    if (!code.trim()) {
      inputRef.current?.focus();
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const session = await loginInvite(code.trim(), showImport ? recoveryKey : undefined);
      setRecoveryKey("");
      props.onAuthenticated(session);
    } catch (err) {
      const msg = formatUserError(err).message;
      setError(msg);
      if (/already linked to a different browser/i.test(msg)) {
        setShowImport(true);
        requestAnimationFrame(() => keyInputRef.current?.focus());
      }
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="eg-shell">
      <GlassHost />
      <HalftoneDotField
        variant="gate"
        interactive
        pulseKey={pulseKey}
        opacity={2.4}
        className="eg-halftone-field"
      />

      <motion.div
        className="eg-frame glass"
        initial={{ opacity: 0, scale: 0.97, y: 8 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        transition={{ duration: 0.44, ease: [0.22, 1, 0.36, 1] }}
      >
        <Pane />
        <Logo className="eg-wordmark" />

        <h1 className="eg-headline">Confidential Trenches Mainnet MVP/POC</h1>
        <p className="eg-subhead">
          Powered by BlindFill v2.0, built on top of NEAR Confidential Intents
        </p>

        <SettlementNotice health={settlementHealth} variant="gate" />

        <form onSubmit={handleSubmit} className="eg-cmd-form">
          <div className="eg-cmd-bar" data-wrong={error !== null}>
            <Lock className="eg-cmd-ico" size={16} strokeWidth={1.8} aria-hidden="true" />

            <input
              ref={inputRef}
              className="eg-cmd-input"
              type="text"
              name="invite-code"
              placeholder="Enter invite code"
              value={code}
              onFocus={triggerPulse}
              onChange={(e) => {
                const next = e.target.value;
                if (code.length === 0 && next.length > 0) triggerPulse();
                setCode(next);
                setError(null);
              }}
              autoFocus
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              data-1p-ignore="true"
              data-lpignore="true"
              data-form-type="other"
              aria-label="Invite code"
              aria-invalid={error !== null}
              aria-describedby="gate-note"
            />

            <button
              className="eg-cmd-btn"
              type="submit"
              disabled={loading}
              data-ready={code.trim() !== ""}
            >
              <span>{loading ? "Entering..." : "Enter"}</span>
              {!loading && <ArrowRight size={14} strokeWidth={2.2} aria-hidden="true" />}
            </button>
          </div>
          {showImport && (
            <div className="eg-cmd-bar eg-key-bar">
              <KeyRound className="eg-cmd-ico" size={15} strokeWidth={1.8} aria-hidden="true" />
              <input
                ref={keyInputRef}
                className="eg-cmd-input"
                type="text"
                name="session-recovery-key"
                placeholder="Paste session key or recovery JSON"
                value={recoveryKey}
                onChange={(e) => {
                  setRecoveryKey(e.target.value);
                  setError(null);
                }}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                data-1p-ignore="true"
                data-lpignore="true"
                data-form-type="other"
                aria-label="Session key or recovery kit JSON"
                data-testid="gate-recovery-key-input"
              />
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                onChange={handleFilePick}
                hidden
              />
              <button
                type="button"
                className="eg-key-file"
                onClick={() => fileInputRef.current?.click()}
                aria-label="Load Sovereign Recovery Kit JSON file"
              >
                <Upload size={13} strokeWidth={2} aria-hidden="true" />
                <span>.json</span>
              </button>
            </div>
          )}
          {/* the error takes the note's own lines, so nothing moves */}
          <p
            id="gate-note"
            className={error ? "eg-cmd-note eg-error" : "eg-cmd-note"}
            role={error ? "alert" : undefined}
          >
            {error ?? "Pre-funded accounts for whitelisted users. No sign-up or login required."}
          </p>
          <button
            type="button"
            className="eg-key-toggle"
            data-testid="gate-import-key-toggle"
            onClick={() => {
              setShowImport((v) => {
                const next = !v;
                if (!next) setRecoveryKey("");
                else requestAnimationFrame(() => keyInputRef.current?.focus());
                return next;
              });
              setError(null);
            }}
          >
            {showImport ? "Hide session key import" : "Moving an invite from another browser? Import session key"}
          </button>
        </form>
      </motion.div>

      <footer className="eg-footer">
        <div className="eg-chains" aria-label="Early integrations">
          <span className="eg-integrations-label">Early integrations</span>
          {CHAIN_MARKS.map((c) => (
            <span key={c.label} className="eg-chain-chip">
              <img
                src={c.src}
                alt=""
                width={16}
                height={16}
                className={c.round ? "ep-sol-ring" : undefined}
              />
              <span>{c.label}</span>
            </span>
          ))}
        </div>

        <FooterLinks className="eg-footer-links" testId="gate-footer-links" />
      </footer>
    </div>
  );
}
