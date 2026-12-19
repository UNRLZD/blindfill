import { useEffect, useRef, useState } from "react";
import { ArrowRight, Lock } from "lucide-react";
import { motion } from "motion/react";
import { fetchSettlementHealth, loginInvite, type DemoAuthSession, type SettlementHealth } from "../api.js";
import { formatUserError } from "../lib/formatError.js";
import { FooterLinks } from "./FooterLinks.js";
import { SettlementNotice } from "./SettlementNotice.js";
import { HalftoneDotField } from "./UnrlzdDotArt.js";
import "../styles/poc.css";

const CHAIN_MARKS = [
  { label: "Solana", src: "/chains/sol.png", round: true },
  { label: "Base", src: "/chains/base.svg", round: false },
  { label: "Robinhood", src: "/chains/hood.svg", round: false },
  { label: "BNB", src: "/chains/bnb.svg", round: false },
  { label: "NEAR", src: "/chains/near.svg", round: false },
];

export function DemoGate(props: { onAuthenticated: (s: DemoAuthSession) => void }) {
  const [code, setCode] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [settlementHealth, setSettlementHealth] = useState<SettlementHealth | null>(null);
  const [pulseKey, setPulseKey] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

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
      const session = await loginInvite(code.trim());
      props.onAuthenticated(session);
    } catch (err) {
      setError(formatUserError(err).message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="eg-shell">
      <HalftoneDotField
        variant="gate"
        interactive
        pulseKey={pulseKey}
        className="eg-halftone-field"
      />

      <motion.div
        className="eg-frame"
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.24, ease: [0.23, 1, 0.32, 1] }}
      >
        <div className="eg-wordmark-wrap">
          <img
            src="/brand/wordmark-dots.svg"
            alt="UNRLZD"
            className="eg-wordmark"
          />
        </div>

        <h1 className="eg-headline">Confidential Trenches Mainnet MVP/POC</h1>
        <p className="eg-subhead">
          Powered by BlindFill v2.0, built on top of NEAR Confidential Intents
        </p>

        <SettlementNotice health={settlementHealth} variant="gate" />

        <form onSubmit={handleSubmit} className="eg-cmd-form">
          <div className="eg-cmd-bar">
            <Lock className="eg-cmd-ico" size={15} strokeWidth={1.8} aria-hidden="true" />

            <input
              ref={inputRef}
              className="eg-cmd-input num"
              type="password"
              placeholder="Enter invite code"
              value={code}
              onFocus={triggerPulse}
              onChange={(e) => {
                const next = e.target.value;
                if (code.length === 0 && next.length > 0) triggerPulse();
                setCode(next);
              }}
              autoFocus
              autoComplete="off"
              aria-label="Invite code"
            />

            <button
              className="eg-cmd-btn"
              type="submit"
              disabled={loading}
            >
              <span>{loading ? "Entering..." : "Enter"}</span>
              {!loading && <ArrowRight size={14} strokeWidth={2.2} aria-hidden="true" />}
            </button>
          </div>
          <p className="eg-cmd-note">
            Pre-funded accounts for whitelisted users. No sign-up or login required.
          </p>
        </form>

        {error && <div className="eg-error">{error}</div>}

        <footer className="eg-footer">
          <div className="eg-integrations-block">
            <span className="eg-integrations-label">Early integrations:</span>
            <div className="eg-chains" aria-label="Early integrations">
              {CHAIN_MARKS.map((c) => (
                <span key={c.label} className="eg-chain-chip">
                  <img
                    src={c.src}
                    alt=""
                    width={15}
                    height={15}
                    className={c.round ? "ep-sol-ring" : undefined}
                  />
                  <span>{c.label}</span>
                </span>
              ))}
            </div>
          </div>

          <FooterLinks className="eg-footer-links" testId="gate-footer-links" />
        </footer>
      </motion.div>
    </div>
  );
}
