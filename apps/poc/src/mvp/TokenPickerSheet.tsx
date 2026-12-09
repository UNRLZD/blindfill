import { useEffect, useRef } from "react";
import { X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import type { CatalogToken } from "../api.js";
import "../styles/mvp.css";
import { TokenFeedBody } from "./RetractableRail.js";

export interface TokenPickerSheetProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly catalog: readonly CatalogToken[];
  readonly selectedKey: string;
  readonly tickFlash: Readonly<Record<string, "up" | "down">>;
  readonly query: string;
  readonly onQueryChange: (q: string) => void;
  readonly watchlist: ReadonlySet<string>;
  readonly onToggleWatch: (key: string) => void;
  readonly onSelectToken: (t: CatalogToken) => void;
}

export function TokenPickerSheet(props: TokenPickerSheetProps) {
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const { open, onClose } = props;

  useEffect(() => {
    if (!open) return;

    const prevHtmlOverflow = document.documentElement.style.overflow;
    const prevBodyOverflow = document.body.style.overflow;
    document.documentElement.style.overflow = "hidden";
    document.body.style.overflow = "hidden";

    const raf = requestAnimationFrame(() => {
      closeBtnRef.current?.focus({ preventScroll: true });
    });

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onKey);
      document.documentElement.style.overflow = prevHtmlOverflow;
      document.body.style.overflow = prevBodyOverflow;
    };
  }, [open, onClose]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="mvp-sheet-backdrop"
          data-testid="mobile-tokens-sheet-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          onClick={onClose}
        >
          <motion.div
            className="mvp-sheet mvp-sheet-tokens"
            role="dialog"
            aria-modal="true"
            aria-label="Select token"
            data-testid="mobile-tokens-sheet"
            initial={{ y: "100%" }}
            animate={{ y: 0 }}
            exit={{ y: "100%" }}
            transition={{ duration: 0.24, ease: [0.23, 1, 0.32, 1] }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mvp-sheet-handle" aria-hidden="true" />
            <div className="mvp-sheet-head">
              <span className="mvp-sheet-title">Select token</span>
              <button
                ref={closeBtnRef}
                type="button"
                className="mvp-sheet-close"
                aria-label="Close token selector"
                data-testid="mobile-tokens-sheet-close"
                onClick={onClose}
              >
                <X size={16} />
              </button>
            </div>
            <div className="mvp-sheet-tokens-body">
              <TokenFeedBody
                catalog={props.catalog}
                selectedKey={props.selectedKey}
                tickFlash={props.tickFlash}
                query={props.query}
                onQueryChange={props.onQueryChange}
                watchlist={props.watchlist}
                onToggleWatch={props.onToggleWatch}
                onSelectToken={(t) => {
                  props.onSelectToken(t);
                  onClose();
                }}
              />
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
