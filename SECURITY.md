# Security Policy

## Responsible Disclosure

Send security reports directly via Telegram at https://t.me/cudam321. Do not open public GitHub issues, pull requests, or social posts for unpatched flaws.

A useful report names the affected package, file path, or route, includes steps to reproduce or a failing test, and explains the impact on custody, privacy, float safety, or uptime. We acknowledge reports within 48 hours and coordinate public disclosure once a fix is live.

## Custody and Privacy Scope

BlindFill holds `$0` in resting custody. Idle USDC stays in the user's self-custodial `intents.far` account and withdraws directly via NEAR Intents without UNRLZD, while bought tokens land in the user's device-derived wallets `W_i`. Cross-layer settlement is two-phase: Layer 1 private payment finalizes first, and then the Layer 2 DEX fill executes. That leaves an in-flight window of 2 to 5 seconds on Base, Robinhood, and Solana, and ~7 to 10 seconds on NEAR due to sequential implicit account setup. During that window, the Solver writes transient refund fields (`refundToFarId` and `broadcastTxHash`) to `inflight-obligations.json` and unlinks the file immediately once cleared. Pre-broadcast failures refund automatically on restart, while Phase 1 skips blind auto-refunds after `BUY_STARTED` so a mid-broadcast crash requires operator reconciliation instead of risking a double-spend.

### What Is Protected

The SDK derives all keys locally on the user's device via `deriveFarAccount` and `deriveFreshWallet`. Before signing a Layer 1 transfer, `verifyTransferIntentPayload` checks the signer, `verifying_contract: "intents.far"`, deposit address, asset ID, maximum amount, and deadline.

On public chains, observers see the Solver's float swap into a zero-history wallet `W_i`. There is no public transaction linking `W_i` back to the user's deposit or to any other `W_j` wallet.

On the server side, the Solver uses `FloatLedger` to lock native float per quote, reject replayed `depositAddress`, `quoteId`, and `txHash` values, and enforce closed-loop sells via `verifyClosedLoopSell`. Before co-signing or relaying any user exit on Solana, NEAR, or EVM, the Solver checks exact transaction bytes against the prepared quote. On disk, `deliveredPositions` keys are HMAC-SHA256 salted using `LEDGER_DISK_SALT` or a salt derived from `SOLVER_FAR_SEED_HEX`, and `inflight-obligations.json` is unlinked once cleared. The `AutoRebalancer` also checks echoed `quoteRequest` fields, independent native USD pricing, and a persisted UTC daily cap before signing any rebalance intent.

### What Is Out of Scope in Phase 1

In Phase 1, the live mainnet Solver runs on a bounded operator host with disposable per-invite demo caps. The `GET /v1/attestation` route reports `mode: "phase1-non-tee"` and `teeVerified: false`. No permanent `userFarId` to `W_i` mapping is logged or stored (`inflight-obligations.json` holds transient `refundToFarId` and `broadcastTxHash` fields strictly during the active execution window and unlinks once cleared), though the host operator can inspect active requests in memory. In Phase 2, the Solver moves into reproducible Intel TDX builds (`dstack`) with hardware `report_data` pinning verified by `verifyTdxAttestation` and a hardware DCAP `tdxQuoteVerifier`.

There is also network-level metadata when a browser queries public chain RPCs directly, since public RPC operators can observe the client IP address. Clients that want to avoid IP clustering can route read-only balance checks through `/v1/rpc-proxy/:chain` or through their own RPC or VPN.

Outages or thin liquidity on external DEX routers (Intear/Rhea, Jupiter, Relay), 1Click settlement, or public chain RPCs are outside the Solver's control.

## Local Checks and Sovereign Exit

Run the test suite and secret scanner before submitting changes:

```bash
pnpm check
gitleaks detect --source . --redact
```

The user never needs a BlindFill server to inspect or recover funds. Idle `intents.far` cash withdraws directly via NEAR Intents, and `scanDerivedWallets` from `@unrlzd/blindfill` scans `W_i` balances directly against public NEAR, Solana, Base, and Robinhood RPC endpoints (moving tokens out of `W_i` without the Solver requires native chain gas on `W_i`):

```ts
import { scanDerivedWallets } from "@unrlzd/blindfill"

const report = await scanDerivedWallets(deviceRoot, {
  maxIndex: 10,
  rpcs: {
    near: "https://free.rpc.fastnear.com",
    solana: "https://solana-rpc.publicnode.com",
    base: "https://base-rpc.publicnode.com",
    robinhood: "https://rpc.mainnet.chain.robinhood.com",
  },
})

console.log(report.farAccountId, report.nonZeroWallets)
```
