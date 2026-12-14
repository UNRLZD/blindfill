import { useEffect, useRef, useState } from "react";
import { ChevronDown, SlidersHorizontal } from "lucide-react";
import {
  DEFAULT_BUY_SLIPPAGE_BPS,
  MAX_SLIPPAGE_BPS,
  MIN_SLIPPAGE_BPS,
  SLIPPAGE_PRESETS_BPS,
  clampSlippageBps,
  formatSlippagePct,
} from "../lib/buyLimits.js";

export interface SlippageControlProps {
  readonly slippageBps: number;
  readonly onChange: (bps: number) => void;
  readonly metaText?: string;
  readonly disabled?: boolean;
  readonly className?: string;
  readonly testIdPrefix?: string;
}

export function isPresetSlippageBps(bps: number): boolean {
  return (SLIPPAGE_PRESETS_BPS as readonly number[]).includes(bps);
}

export function sanitizeSlippageInput(raw: string): string | null {
  const cleaned = raw.replace(/[^0-9.]/g, "");
  if ((cleaned.match(/\./g) ?? []).length > 1) return null;
  return cleaned;
}

export function parseLivePreviewSlippageBps(cleaned: string): number | null {
  if (cleaned.trim() === "") return null;
  const pct = Number(cleaned);
  if (!Number.isFinite(pct)) return null;
  const bps = Math.round(pct * 100);
  if (bps < MIN_SLIPPAGE_BPS || bps > MAX_SLIPPAGE_BPS) return null;
  return bps;
}

export function syncSlippageCustomInput(safeBps: number, currentInput: string, isEditing: boolean): string {
  // Never clear or rewrite the user's text while the custom input is focused.
  if (isEditing) return currentInput;
  return isPresetSlippageBps(safeBps) ? "" : String(Number((safeBps / 100).toFixed(2)));
}

export type SlippageCustomCommitResult =
  | { readonly kind: "empty"; readonly nextInput: "" }
  | { readonly kind: "commit"; readonly bps: number; readonly nextInput: string };

export function commitSlippageCustomInput(rawInput: string): SlippageCustomCommitResult {
  if (rawInput.trim() === "") {
    return { kind: "empty", nextInput: "" };
  }
  const pct = Number(rawInput);
  if (!Number.isFinite(pct) || pct <= 0) {
    return { kind: "empty", nextInput: "" };
  }
  const clamped = clampSlippageBps(Math.round(pct * 100));
  const nextInput = isPresetSlippageBps(clamped) ? "" : String(Number((clamped / 100).toFixed(2)));
  return { kind: "commit", bps: clamped, nextInput };
}

export function SlippageControl(props: SlippageControlProps) {
  const safeBps = clampSlippageBps(props.slippageBps, DEFAULT_BUY_SLIPPAGE_BPS);
  const isPreset = isPresetSlippageBps(safeBps);
  const [open, setOpen] = useState(false);
  const isEditingRef = useRef(false);
  const [customInput, setCustomInput] = useState<string>(() =>
    syncSlippageCustomInput(safeBps, "", false),
  );

  useEffect(() => {
    setCustomInput((cur) => syncSlippageCustomInput(safeBps, cur, isEditingRef.current));
  }, [safeBps]);

  const prefix = props.testIdPrefix ?? "slippage";

  function handleCustomFocus() {
    isEditingRef.current = true;
  }

  function handleCustomChange(raw: string) {
    const cleaned = sanitizeSlippageInput(raw);
    if (cleaned === null) return;
    setCustomInput(cleaned);
    const liveBps = parseLivePreviewSlippageBps(cleaned);
    if (liveBps !== null) {
      props.onChange(liveBps);
    }
  }

  function commitCustom() {
    const res = commitSlippageCustomInput(customInput);
    if (res.kind === "commit") {
      props.onChange(res.bps);
    }
    setCustomInput(res.nextInput);
  }

  function handleCustomBlur() {
    isEditingRef.current = false;
    commitCustom();
  }

  function handleCustomKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") {
      e.preventDefault();
      isEditingRef.current = false;
      commitCustom();
      e.currentTarget.blur();
    } else if (e.key === "Escape") {
      e.preventDefault();
      isEditingRef.current = false;
      setCustomInput(syncSlippageCustomInput(safeBps, customInput, false));
      setOpen(false);
    }
  }

  return (
    <div className={`bf-slip-wrap ${props.className ?? ""}`}>
      <div className="bf-slip-foot num">
        <button
          type="button"
          className={`bf-slip-trigger ${open ? "is-open" : ""}`}
          data-testid={`${prefix}-trigger`}
          aria-expanded={open}
          disabled={props.disabled}
          onClick={() => setOpen((o) => !o)}
        >
          <SlidersHorizontal size={11} strokeWidth={2} aria-hidden="true" />
          <span>Slippage {formatSlippagePct(safeBps)}</span>
          <ChevronDown size={11} className={open ? "is-open" : undefined} aria-hidden="true" />
        </button>
        {props.metaText && <span className="bf-slip-meta">{props.metaText}</span>}
      </div>

      {open && (
        <div
          className="bf-slip-bar"
          data-testid={`${prefix}-panel`}
          role="group"
          aria-label="Max slippage tolerance"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              isEditingRef.current = false;
              setCustomInput(syncSlippageCustomInput(safeBps, customInput, false));
              setOpen(false);
            }
          }}
        >
          <div className="bf-slip-presets">
            {SLIPPAGE_PRESETS_BPS.map((bps) => (
              <button
                key={bps}
                type="button"
                className={`bf-slip-pill num ${safeBps === bps ? "active" : ""}`}
                data-testid={`${prefix}-preset-${bps}`}
                disabled={props.disabled}
                onClick={() => {
                  isEditingRef.current = false;
                  props.onChange(bps);
                  setCustomInput("");
                }}
              >
                {formatSlippagePct(bps)}
              </button>
            ))}
          </div>
          <label className={`bf-slip-custom ${!isPreset ? "is-active" : ""}`}>
            <input
              type="text"
              inputMode="decimal"
              className="bf-slip-input num"
              data-testid={`${prefix}-custom-input`}
              placeholder="0.5-25"
              value={customInput}
              disabled={props.disabled}
              aria-label="Custom slippage percentage"
              onFocus={handleCustomFocus}
              onChange={(e) => handleCustomChange(e.target.value)}
              onBlur={handleCustomBlur}
              onKeyDown={handleCustomKeyDown}
            />
            <span className="bf-slip-unit num">%</span>
          </label>
        </div>
      )}
    </div>
  );
}
