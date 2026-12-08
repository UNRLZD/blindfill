import { MvpTerminal, type MvpTerminalProps } from "../mvp/MvpTerminal.js";

export type ExecMode = "direct" | "split";

export interface LastExecutionBanner {
  readonly kind: "buy" | "sell";
  readonly symbol: string;
  readonly ms: number;
  readonly explorerUrl?: string;
  readonly txHash?: string;
}

export function MvpTrenches(props: MvpTerminalProps) {
  return <MvpTerminal {...props} />;
}
