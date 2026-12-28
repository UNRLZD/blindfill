/** Private execution, shown rather than told: one trade as each party sees it, an order's path, and the solver's hardware report. */
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AttestationReport } from "@unrlzd/blindfill";
import { Check, ExternalLink, X } from "lucide-react";
import { evaluateLiveAttestation } from "../api.js";
import { PathArt, TRIP_MS } from "./PathArt.js";
import { PrintArt } from "./PrintArt.js";
import { ReportArt } from "./ReportArt.js";
import { BYTES, type CheckId, type Report, inspect } from "./report.js";
import { PINNED_TDX_MRTD, PINNED_TDX_RTMR3 } from "../api.js";
import { type ProofTrade, Visibility } from "./Visibility.js";
import "./proof.css";

export type ProofView = "visibility" | "execution" | "attestation";

const VIEWS: readonly { id: ProofView; label: string; line: string }[] = [
  { id: "visibility", label: "Visibility", line: "What each party can see of a trade." },
  { id: "execution", label: "Execution", line: "An order reaches the market without your name." },
  { id: "attestation", label: "Attestation", line: "The solver's hardware report, checked in this browser." },
];

const Out = ({ href, children }: { href: string; children: ReactNode }) => (
  <a href={href} target="_blank" rel="noopener noreferrer">
    {children}
    <ExternalLink size={12} strokeWidth={1.6} />
  </a>
);

const PATH: readonly (readonly [string, string])[] = [
  ["Sign", "On this device, with your key"],
  ["Pay", "NEAR Intents, no public transaction"],
  ["Buy", "Onchain, from the solver's own funds"],
  ["Deliver", "To a new address with no history"],
];

function Execution() {
  const [at, setAt] = useState(0);
  useEffect(() => {
    const tick = () =>
      setAt(Math.floor(((performance.now() % TRIP_MS) / TRIP_MS) * PATH.length) % PATH.length);
    tick();
    const id = setInterval(tick, 120);
    return () => clearInterval(id);
  }, []);
  return (
    <div className="proof-path">
      <figure>
        <PathArt />
        <figcaption>
          <span>Private</span>
          <span>Sealed enclave</span>
          <span>Public</span>
        </figcaption>
      </figure>
      <ol>
        {PATH.map(([name, how], i) => (
          <li key={name} data-on={i === at || undefined}>
            <b>{name}</b>
            <span>{how}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

const CHECKS: readonly { id: CheckId; name: string; ok: string; bad: string }[] = [
  { id: "chip", name: "Hardware signature", ok: "Signed up to Intel's root key", bad: "Invalid" },
  { id: "closed", name: "Execution mode", ok: "Production, debug off", bad: "Debug on" },
  { id: "code", name: "Running code", ok: "Matches the published release", bad: "Does not match" },
  { id: "keys", name: "Bound keys", ok: "TLS key, account, 5 addresses", bad: "Do not match" },
];
const RELEASE_PAGE = "https://github.com/UNRLZD/blindfill/blob/main/deploy/phala/enclave-pin.json";

function Attestation(props: {
  readonly attestation: AttestationReport | null;
  readonly onCheckAgain: () => Promise<void>;
}) {
  const [report, setReport] = useState<Report | null>(null);
  const [busy, setBusy] = useState(true);
  const [at, setAt] = useState<CheckId | null>(null);
  const has = Boolean(props.attestation?.rawQuoteHex);
  useEffect(() => {
    let live = true;
    if (!props.attestation?.rawQuoteHex) {
      setReport(null);
      setBusy(false);
      return;
    }
    setBusy(true);
    inspect(props.attestation)
      .then((r) => live && setReport(r))
      .catch(() => live && setReport(null))
      .finally(() => live && setBusy(false));
    return () => {
      live = false;
    };
  }, [props.attestation]);
  const phala = evaluateLiveAttestation(props.attestation).verificationUrl;
  const failed = report ? CHECKS.find((c) => !report.ok[c.id])?.id : undefined;
  const on = at ?? failed ?? null;
  const part = report && report.mrtd !== PINNED_TDX_MRTD ? "mrtd" : "rtmr3";
  const prints: Partial<Record<CheckId, readonly [string, string, string, string]>> = {
    code: ["Running", report?.[part] ?? "", "Released", part === "mrtd" ? PINNED_TDX_MRTD : PINNED_TDX_RTMR3],
    keys: ["Reported", report?.bound ?? "", "Computed", report?.worked ?? ""],
  };
  return (
    <div className="proof-report">
      <figure>
        <ReportArt
          bytes={busy ? null : (report?.bytes ?? null)}
          marks={on && report ? BYTES[on] : null}
          bad={Boolean(on && report && !report.ok[on])}
        />
        <figcaption>
          {report ? `Intel TDX report, ${report.bytes.length.toLocaleString("en-US")} bytes` : ""}
        </figcaption>
      </figure>
      <div className="proof-facts">
        <ul data-testid="proof-checks">
          {CHECKS.map((c) => {
            const mark = busy ? "now" : !report ? "none" : report.ok[c.id] ? "ok" : "bad";
            const print = prints[c.id];
            return (
              <li key={c.id} data-mark={mark}>
                <button
                  type="button"
                  aria-pressed={c.id === on}
                  disabled={!report}
                  data-testid={`proof-check-${c.id}`}
                  onClick={() => setAt(c.id)}
                  onPointerEnter={(e) => e.pointerType === "mouse" && setAt(c.id)}
                >
                  <b>{c.name}</b>
                  <span>
                    {mark === "ok" ? c.ok : mark === "bad" ? c.bad : mark === "none" ? (has ? "Not readable" : "No answer") : ""}
                  </span>
                  <i>
                    {mark === "ok" && <Check size={16} strokeWidth={2} />}
                    {mark === "bad" && <X size={15} strokeWidth={2} />}
                  </i>
                  {print && (
                    <span className="proof-print" title={print[1]}>
                      <small>{print[0]}</small>
                      <small>{print[2]}</small>
                      <PrintArt one={print[1]} two={print[3]} />
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
        <footer>
          <div>
            {phala && <Out href={phala}>Phala Trust Center</Out>}
            <Out href={RELEASE_PAGE}>Published release</Out>
          </div>
          <button
            type="button"
            disabled={busy}
            data-testid="proof-again"
            onClick={() => {
              setBusy(true);
              void props.onCheckAgain().finally(() => setBusy(false));
            }}
          >
            Check again
          </button>
        </footer>
      </div>
    </div>
  );
}

export function ProofWindow(props: {
  readonly view: ProofView;
  readonly onView: (v: ProofView) => void;
  readonly onClose: () => void;
  readonly trade: ProofTrade;
  readonly attestation: AttestationReport | null;
  readonly onCheckAgain: () => Promise<void>;
}) {
  const card = useRef<HTMLDivElement>(null);
  const close = useRef(props.onClose);
  close.current = props.onClose;
  const at = VIEWS.findIndex((v) => v.id === props.view);
  // focus moves in, stays in, and goes back to where it was
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    card.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close.current();
      if (e.key !== "Tab" || !card.current) return;
      const all = [...card.current.querySelectorAll<HTMLElement>("a[href], button:not([disabled])")].filter(
        (el) => el.offsetParent !== null && !el.closest("[inert]"),
      );
      const first = all[0];
      const last = all[all.length - 1];
      if (!first || !last) return;
      const now = document.activeElement;
      if (e.shiftKey && (now === first || now === card.current)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && now === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      before?.focus({ preventScroll: true });
    };
  }, []);
  const onBack = useCallback((e: React.MouseEvent) => {
    if (e.target === e.currentTarget) close.current();
  }, []);

  return createPortal(
    <div className="proof-back" onClick={onBack}>
      <div
        ref={card}
        className="proof-card"
        role="dialog"
        aria-modal="true"
        aria-label="Private execution"
        tabIndex={-1}
        data-testid="proof-window"
      >
        <header className="proof-words">
          <h2>Private execution</h2>
          <p>{VIEWS[at]!.line}</p>
        </header>
        <div className="proof-stage" key={props.view}>
          {props.view === "visibility" ? (
            <Visibility trade={props.trade} />
          ) : props.view === "execution" ? (
            <Execution />
          ) : (
            <Attestation attestation={props.attestation} onCheckAgain={props.onCheckAgain} />
          )}
        </div>
        <div className="proof-nav" role="tablist" aria-label="Private execution" data-at={at}>
          {VIEWS.map((v) => (
            <button
              key={v.id}
              type="button"
              role="tab"
              aria-selected={v.id === props.view}
              data-testid={`proof-view-${v.id}`}
              onClick={() => props.onView(v.id)}
            >
              {v.label}
            </button>
          ))}
        </div>
        <button type="button" className="proof-close" aria-label="Close" data-testid="proof-close" onClick={props.onClose}>
          <X size={15} />
        </button>
      </div>
    </div>,
    document.body,
  );
}
