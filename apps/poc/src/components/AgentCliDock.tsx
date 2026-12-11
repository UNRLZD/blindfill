import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronUp, Copy, Eye, EyeOff, Terminal, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { toast } from "sonner";

export type DockTarget = "agent" | "cli";
export type DockScope = "verify" | "trade";

export const DOCK_TITLE = "Verify and trade with AI agents or from CLI";
export const DOCK_COMPACT_TITLE = "AI / CLI";
export const DOCK_FOOTER_CAPTION = "Verifies Intel TDX quote & TLS cert on solver.unrealized.trade.";
export const DEFAULT_INVITE_PLACEHOLDER = "YOUR_INVITE_CODE";
export const DEFAULT_ROOT_PLACEHOLDER = "YOUR_DEMO_ROOT_HEX";
export const MASKED_SECRET_VALUE = "••••••••";

const SAFE_CLI_ARG_RE = /^[A-Za-z0-9._:@/][A-Za-z0-9._:@/-]*$/;

function formatCliArg(value: string): string {
  if (
    value === DEFAULT_INVITE_PLACEHOLDER ||
    value === DEFAULT_ROOT_PLACEHOLDER ||
    value === MASKED_SECRET_VALUE ||
    SAFE_CLI_ARG_RE.test(value)
  ) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export interface AgentCliSnippetOptions {
  readonly target: DockTarget;
  readonly scope: DockScope;
  readonly inviteCode?: string;
  readonly disposableRootHex?: string;
  readonly maskSecrets?: boolean;
}

export function buildAgentCliSnippet(opts: AgentCliSnippetOptions): string {
  const trimmedCode = opts.inviteCode?.trim() ?? "";
  const trimmedRoot = opts.disposableRootHex?.trim() ?? "";

  const displayCode =
    opts.maskSecrets && trimmedCode
      ? MASKED_SECRET_VALUE
      : formatCliArg(trimmedCode || DEFAULT_INVITE_PLACEHOLDER);

  const displayRoot =
    opts.maskSecrets && trimmedRoot
      ? MASKED_SECRET_VALUE
      : formatCliArg(trimmedRoot || DEFAULT_ROOT_PLACEHOLDER);

  if (opts.target === "agent" && opts.scope === "verify") {
    return [
      "Clone https://github.com/UNRLZD/blindfill, run pnpm install && pnpm build, then run:",
      `pnpm --silent try -- --code=${displayCode} --dry --json`,
      "Confirm the Intel TDX hardware quote and live HTTPS certificate match on solver.unrealized.trade, verify a real $1 mainnet quote with $0 spent, and report the output.",
    ].join("\n");
  }

  if (opts.target === "agent" && opts.scope === "trade") {
    return [
      "Clone https://github.com/UNRLZD/blindfill, run pnpm install && pnpm build, then run:",
      `BLINDFILL_DEMO_ROOT=${displayRoot} pnpm --silent try -- --code=${displayCode} --json`,
      "Verify the Intel TDX hardware quote and live HTTPS certificate match on solver.unrealized.trade, run a $1 private mainnet buy and reverse sell back to private USDC on this disposable $10 demo session, and share the explorer links.",
    ].join("\n");
  }

  if (opts.target === "cli" && opts.scope === "verify") {
    return [
      "git clone https://github.com/UNRLZD/blindfill.git && cd blindfill",
      "pnpm install && pnpm build",
      `pnpm --silent try -- --code=${displayCode} --dry --json`,
    ].join("\n");
  }

  return [
    "git clone https://github.com/UNRLZD/blindfill.git && cd blindfill",
    "pnpm install && pnpm build",
    `BLINDFILL_DEMO_ROOT=${displayRoot} pnpm --silent try -- --code=${displayCode} --json`,
  ].join("\n");
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy selection copy
    }
  }
  if (typeof document === "undefined") return false;
  try {
    const el = document.createElement("textarea");
    el.value = text;
    el.setAttribute("readonly", "");
    el.style.position = "fixed";
    el.style.opacity = "0";
    el.style.pointerEvents = "none";
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

export interface AgentCliDockProps {
  readonly inviteCode?: string;
  readonly disposableRootHex?: string;
}

export function AgentCliDock({ inviteCode, disposableRootHex }: AgentCliDockProps) {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<DockTarget>("agent");
  const [scope, setScope] = useState<DockScope>("verify");
  const [masked, setMasked] = useState(false);
  const [copied, setCopied] = useState(false);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearCopied = useCallback(() => {
    if (copiedTimerRef.current) {
      clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
    setCopied(false);
  }, []);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onPointerDown = (e: PointerEvent) => {
      const node = e.target as Node | null;
      if (node && rootRef.current && !rootRef.current.contains(node)) {
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open]);

  const handleTargetChange = (next: DockTarget) => {
    setTarget(next);
    clearCopied();
  };

  const handleScopeChange = (next: DockScope) => {
    setScope(next);
    setMasked(next === "trade");
    clearCopied();
  };

  const displaySnippet = useMemo(
    () =>
      buildAgentCliSnippet({
        target,
        scope,
        inviteCode,
        disposableRootHex,
        maskSecrets: masked,
      }),
    [target, scope, inviteCode, disposableRootHex, masked],
  );

  const rawSnippet = useMemo(
    () =>
      buildAgentCliSnippet({
        target,
        scope,
        inviteCode,
        disposableRootHex,
        maskSecrets: false,
      }),
    [target, scope, inviteCode, disposableRootHex],
  );

  const hasMaskTarget = Boolean(
    inviteCode?.trim() || (scope === "trade" && disposableRootHex?.trim()),
  );

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(rawSnippet);
    if (!ok) {
      toast.error("Copy failed. Select the text and copy manually.");
      return;
    }
    clearCopied();
    setCopied(true);
    toast.success(target === "agent" ? "AI agent prompt copied" : "CLI command copied", {
      description:
        scope === "verify"
          ? "Zero-spend hardware attestation and quote check"
          : "Includes your disposable $10 demo session key",
    });
    copiedTimerRef.current = setTimeout(() => {
      setCopied(false);
      copiedTimerRef.current = null;
    }, 1800);
  };

  const statusText =
    scope === "verify"
      ? "Zero-risk hardware & quote check"
      : "Includes disposable $10 demo key";

  const copyLabel = copied ? "Copied" : target === "agent" ? "Copy Prompt" : "Copy Command";

  return (
    <div
      ref={rootRef}
      className={`agent-dock-root ${open ? "is-open" : ""}`}
      data-testid="agent-cli-dock"
    >
      <AnimatePresence>
        {open && (
          <motion.section
            id="agent-cli-console"
            className="agent-dock-console"
            role="dialog"
            aria-label={DOCK_TITLE}
            data-testid="agent-cli-console"
            initial={{ opacity: 0, y: 10, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.985 }}
            transition={{ type: "spring", stiffness: 460, damping: 34 }}
          >
            <div className="agent-dock-dots-band" aria-hidden="true" />

            <header className="agent-dock-head">
              <div className="agent-dock-head-l">
                <span className="agent-dock-keycap agent-dock-keycap-sm" aria-hidden="true">
                  <Terminal size={12} strokeWidth={2.2} />
                </span>
                <h2 className="agent-dock-head-title">{DOCK_TITLE}</h2>
              </div>
              <button
                type="button"
                className="agent-dock-close"
                onClick={() => setOpen(false)}
                aria-label="Close AI and CLI command console"
              >
                <X size={14} strokeWidth={2.1} aria-hidden="true" />
              </button>
            </header>

            <div className="agent-dock-body">
              <div className="agent-dock-controls">
                <div
                  className="agent-dock-seg agent-dock-seg-target"
                  role="tablist"
                  aria-label="Snippet format"
                >
                  {(
                    [
                      { id: "agent", label: "AI Agent Prompt" },
                      { id: "cli", label: "CLI Command" },
                    ] as const
                  ).map((item) => {
                    const active = target === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        className={`agent-dock-seg-btn ${active ? "active" : ""}`}
                        onClick={() => handleTargetChange(item.id)}
                      >
                        {active && (
                          <motion.span
                            layoutId="unrlzd-dock-target-pill"
                            className="agent-dock-seg-pill"
                            transition={{ type: "spring", stiffness: 520, damping: 38 }}
                            aria-hidden="true"
                          />
                        )}
                        <span className="agent-dock-seg-fg">{item.label}</span>
                      </button>
                    );
                  })}
                </div>

                <div
                  className="agent-dock-seg agent-dock-seg-scope"
                  role="tablist"
                  aria-label="Execution scope"
                >
                  {(
                    [
                      { id: "verify", label: "Verify ($0)" },
                      { id: "trade", label: "Trade ($1)" },
                    ] as const
                  ).map((item) => {
                    const active = scope === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        className={`agent-dock-seg-btn num ${active ? "active" : ""}`}
                        onClick={() => handleScopeChange(item.id)}
                      >
                        {active && (
                          <motion.span
                            layoutId="unrlzd-dock-scope-pill"
                            className="agent-dock-seg-pill"
                            transition={{ type: "spring", stiffness: 520, damping: 38 }}
                            aria-hidden="true"
                          />
                        )}
                        <span className="agent-dock-seg-fg">{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="agent-dock-codebox">
                <div className="agent-dock-codebar">
                  <span
                    className={`agent-dock-status ${scope === "trade" ? "is-trade" : ""}`}
                    data-testid="agent-dock-status"
                  >
                    {statusText}
                  </span>
                  {hasMaskTarget && (
                    <button
                      type="button"
                      className="agent-dock-mask-btn num"
                      onClick={() => setMasked((m) => !m)}
                      aria-pressed={masked}
                      aria-label={masked ? "Show session credentials" : "Mask session credentials"}
                      data-testid="agent-dock-mask-toggle"
                    >
                      {masked ? (
                        <>
                          <Eye size={12} strokeWidth={2} aria-hidden="true" />
                          <span>Show</span>
                        </>
                      ) : (
                        <>
                          <EyeOff size={12} strokeWidth={2} aria-hidden="true" />
                          <span>Mask</span>
                        </>
                      )}
                    </button>
                  )}
                </div>

                <pre className="agent-dock-pre num" data-testid="agent-dock-snippet">
                  <code>{displaySnippet}</code>
                </pre>
              </div>

              <div className="agent-dock-actions">
                <p className="agent-dock-caption">{DOCK_FOOTER_CAPTION}</p>
                <button
                  type="button"
                  className={`agent-dock-copy-btn ${copied ? "is-copied" : ""}`}
                  onClick={() => void handleCopy()}
                  data-testid="agent-dock-copy"
                >
                  {copied ? (
                    <Check size={13} strokeWidth={2.4} aria-hidden="true" />
                  ) : (
                    <Copy size={13} strokeWidth={2.1} aria-hidden="true" />
                  )}
                  <span>{copyLabel}</span>
                </button>
              </div>
            </div>
          </motion.section>
        )}
      </AnimatePresence>

      <button
        type="button"
        className={`agent-dock-trigger ${open ? "is-open" : ""}`}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls="agent-cli-console"
        data-testid="agent-dock-trigger"
      >
        <span className="agent-dock-keycap" aria-hidden="true">
          <Terminal size={13} strokeWidth={2.2} />
        </span>
        <span className="agent-dock-trigger-title">{DOCK_TITLE}</span>
        <span className="agent-dock-trigger-compact num">{DOCK_COMPACT_TITLE}</span>
        <ChevronUp
          size={14}
          strokeWidth={2.1}
          className={`agent-dock-chevron ${open ? "is-open" : ""}`}
          aria-hidden="true"
        />
      </button>
    </div>
  );
}
