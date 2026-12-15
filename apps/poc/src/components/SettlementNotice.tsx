import { AlertCircle } from "lucide-react";
import type { SettlementHealth } from "../api.js";

export const SETTLEMENT_NOTICE_TEXT =
  "NEAR Intents private settlement is temporarily unavailable. Charts stay live; swaps resume automatically.";

/**
 * Strictly advisory, fail-open monochrome UNRLZD status bar.
 * Renders null unless `health?.status === "unavailable"`.
 * Never blocks or disables any interactive controls.
 */
export function SettlementNotice(props: {
  readonly health?: SettlementHealth | null;
  readonly variant?: "gate" | "terminal";
  readonly className?: string;
}) {
  if (!props.health || props.health.status !== "unavailable") {
    return null;
  }

  const variant = props.variant ?? "terminal";
  return (
    <div
      className={`settlement-notice settlement-notice-${variant}${props.className ? ` ${props.className}` : ""}`}
      role="status"
      aria-live="polite"
      data-testid="settlement-notice"
    >
      <AlertCircle size={14} strokeWidth={1.8} className="settlement-notice-ico" aria-hidden="true" />
      <span className="settlement-notice-text">{SETTLEMENT_NOTICE_TEXT}</span>
    </div>
  );
}
