import { useCallback, useEffect, useRef, useState } from "react";
import { CandlestickChart, ScanSearch } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";

export type AppMode = "mvp" | "poc";

export interface ModeDescriptor {
  readonly id: AppMode;
  readonly label: string;
  readonly title: string;
  readonly badge: string;
  readonly body: string;
}

export const MODE_DESCRIPTIONS: Readonly<Record<AppMode, ModeDescriptor>> = {
  mvp: {
    id: "mvp",
    label: "MVP",
    title: "Minimum Viable Product",
    badge: "TERMINAL",
    body: "The consumer trading app. Live charts, trade tape, PnL cards, and private multi-chain execution on one screen.",
  },
  poc: {
    id: "poc",
    label: "POC",
    title: "Proof of Concept",
    badge: "INSPECTOR",
    body: "Under-the-hood technical view. Live money flow, what trackers see vs you, zero-custody exits, and live sealed enclave proof.",
  },
};

const MODE_ORDER: readonly AppMode[] = ["mvp", "poc"];
const TOOLTIP_MAX_W = 268;
const VIEWPORT_PAD = 12;

export interface ModeSwitcherProps {
  readonly mode: AppMode;
  readonly onChange: (mode: AppMode) => void;
}

interface TooltipOffset {
  readonly shiftX: number;
  readonly arrowX: number;
}

export function ModeSwitcher({ mode, onChange }: ModeSwitcherProps) {
  const [openTooltip, setOpenTooltip] = useState<AppMode | null>(null);
  const [offset, setOffset] = useState<TooltipOffset>({ shiftX: 0, arrowX: 28 });
  const btnRefs = useRef<Record<AppMode, HTMLButtonElement | null>>({ mvp: null, poc: null });

  const recomputeOffset = useCallback((target: AppMode) => {
    if (typeof window === "undefined") return;
    const btn = btnRefs.current[target];
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const vw = window.innerWidth;
    const cardW = Math.min(TOOLTIP_MAX_W, Math.max(200, vw - VIEWPORT_PAD * 2));
    const idealLeft = rect.left;
    const clampedLeft = Math.max(VIEWPORT_PAD, Math.min(idealLeft, vw - cardW - VIEWPORT_PAD));
    const shiftX = Math.round(clampedLeft - rect.left);
    const btnCenterInCard = rect.left + rect.width / 2 - clampedLeft;
    const arrowX = Math.round(Math.max(18, Math.min(cardW - 18, btnCenterInCard)));
    setOffset({ shiftX, arrowX });
  }, []);

  const showTooltip = useCallback(
    (target: AppMode) => {
      recomputeOffset(target);
      setOpenTooltip(target);
    },
    [recomputeOffset],
  );

  useEffect(() => {
    if (!openTooltip) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenTooltip(null);
    };
    const onResize = () => recomputeOffset(openTooltip);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
    };
  }, [openTooltip, recomputeOffset]);

  return (
    <div
      className="mode-switcher"
      role="tablist"
      aria-label="Interface mode"
      data-testid="mode-switcher"
      onMouseLeave={() => setOpenTooltip(null)}
    >
      {MODE_ORDER.map((id) => {
        const desc = MODE_DESCRIPTIONS[id];
        const isActive = mode === id;
        const isTipOpen = openTooltip === id;
        const tooltipId = `mode-tooltip-${id}`;

        return (
          <div key={id} className="mode-switcher-slot">
            <button
              ref={(el) => {
                btnRefs.current[id] = el;
              }}
              type="button"
              role="tab"
              aria-selected={isActive}
              aria-describedby={isTipOpen ? tooltipId : undefined}
              data-testid={`mode-tab-${id}`}
              className={`mode-switcher-btn ${isActive ? "active" : ""}`}
              onMouseEnter={() => showTooltip(id)}
              onFocus={() => showTooltip(id)}
              onBlur={() => setOpenTooltip((cur) => (cur === id ? null : cur))}
              onClick={() => {
                onChange(id);
                setOpenTooltip(null);
              }}
            >
              {isActive && (
                <motion.span
                  layoutId="unrlzd-mode-pill"
                  className="mode-switcher-pill"
                  transition={{ type: "spring", stiffness: 520, damping: 38 }}
                  aria-hidden="true"
                />
              )}
              <span className="mode-switcher-fg">
                {id === "mvp" ? (
                  <CandlestickChart size={12} strokeWidth={2.1} aria-hidden="true" />
                ) : (
                  <ScanSearch size={12} strokeWidth={2.1} aria-hidden="true" />
                )}
                <span className="mode-switcher-label num">{desc.label}</span>
              </span>
            </button>

            <AnimatePresence>
              {isTipOpen && (
                <motion.div
                  id={tooltipId}
                  role="tooltip"
                  className="mode-tooltip"
                  data-testid={tooltipId}
                  style={{
                    left: `${offset.shiftX}px`,
                    ["--tip-arrow-x" as string]: `${offset.arrowX}px`,
                  }}
                  initial={{ opacity: 0, y: -4, scale: 0.985 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: -3, scale: 0.985 }}
                  transition={{ duration: 0.14, ease: [0.23, 1, 0.32, 1] }}
                >
                  <div className="mode-tooltip-dots" aria-hidden="true" />
                  <div className="mode-tooltip-inner">
                    <div className="mode-tooltip-head">
                      <span className="mode-tooltip-title">{desc.title}</span>
                      <span className="mode-tooltip-badge num">{desc.badge}</span>
                    </div>
                    <p className="mode-tooltip-body">{desc.body}</p>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        );
      })}
    </div>
  );
}
