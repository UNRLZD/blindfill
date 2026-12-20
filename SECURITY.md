# Security Policy

## Responsible Disclosure

Send security reports directly via Telegram at https://t.me/cudam321. Do not open public GitHub issues, pull requests, or social posts for unpatched flaws.

A useful report names the affected package, file path, or route, includes steps to reproduce or a failing test, and explains the impact on custody, privacy, float safety, or uptime. We acknowledge reports within 48 hours and coordinate public disclosure once a fix is live.

## Custody and Privacy Scope

BlindFill holds `$0` in resting custody. Idle USDC stays in the user's self-custodial `intents.far` account and withdraws directly via NEAR Intents without UNRLZD, while bought tokens land in the user's device-derived wallets `W_i`. Cross-layer settlement is two-phase: Layer 1 private payment finalizes first, and then the Layer 2 DEX fill executes. That leaves an in-flight window of 2 to 5 seconds on Base, Robinhood, and Solana, and ~7 to 10 seconds on NEAR due to sequential implicit account setup. During that window, the Solver writes transient refund fields (`refundToFarId` and `broadcastTxHash`) to `inflight-obligations.json` and unlinks the file immediately once cleared. Pre-broadcast failures refund automatically on restart, while crashes after `BUY_STARTED` skip blind auto-refunds so a mid-broadcast crash requires operator reconciliation instead of risking a double-spend until the automated post-`BUY_STARTED` on-chain reconciler ships.

### What Is Protected

The SDK derives all keys locally on the user's device via `deriveFarAccount` and `deriveFreshWallet`. Before signing a Layer 1 transfer, `verifyTransferIntentPayload` checks the signer, `verifying_contract: "intents.far"`, deposit address, asset ID, maximum amount, and deadline.

On public chains, observers see the Solver's float swap into a zero-history wallet `W_i`. There is no public transaction linking `W_i` back to the user's deposit or to any other `W_j` wallet.

On the server side, the Solver uses `FloatLedger` to lock native float per quote, reject replayed `depositAddress`, `quoteId`, and `txHash` values, and enforce closed-loop sells via `verifyClosedLoopSell`. Before co-signing or relaying any user exit on Solana, NEAR, or EVM, the Solver checks exact transaction bytes against the prepared quote. On disk, `deliveredPositions` keys are HMAC-SHA256 salted using `LEDGER_DISK_SALT` or a salt derived from `SOLVER_FAR_SEED_HEX`, and `inflight-obligations.json` is unlinked once cleared. The `AutoRebalancer` also checks echoed `quoteRequest` fields, independent native USD pricing, and a persisted UTC daily cap before signing any rebalance intent.

### Hardware Attestation and Current Trust Boundaries

The live mainnet Solver runs inside a Phala Cloud Intel TDX enclave (`dstack`, App ID `61efc8efa1af05aded750b9ad0f7ca27e4601a3d`, `--no-dev-os`, `--no-public-logs`). Public hardware TCB verification is live at `https://trust.phala.com/app/61efc8efa1af05aded750b9ad0f7ca27e4601a3d`. The enclave pins immutable GHCR digest `ghcr.io/unrlzd/blindfill-solver@sha256:32104f40ba038ee521e6fc29818d7e8f5a16d88b2f1c8acd1cd9a2b8d1e16cf5`, runs with bounded working float across five live networks (BNB Chain, Solana, Base, Robinhood, NEAR), and enforces per-swap caps in both Demo and Private Beta modes.

The live `GET /v1/attestation` route (`https://solver.unrealized.trade/v1/attestation`) returns a 5,010-byte Intel TDX DCAP Quote v4 (`mode: "phase2-intel-tdx"`, `teeVerified: true`, MRTD `2a674327c50218dba880066b349b8d559d749ed68dce33fd651c184a877d084b07a9e583767a7ad5da13ed91deec2b70`, compose hash `6d90ca0ceeeba9e89d5c6f7d6e657cc0c6f8732900343f1b30cf5561405ec70f`, RTMR3 `1e36e7766b91274edb7e7912de901b068c8d4d2b7708d033c3b757642301e85d38b940e91a886895fa282b8887991aa3`). HTTPS terminates inside the enclave with live Let's Encrypt ACME TLS via `dstack-ingress:2.8` (`SET_CAA=true`), and that quote binds the live peer TLS SPKI SHA-256, `solverFarId`, and all five chain float addresses directly into Intel TDX hardware `report_data`. No permanent `userFarId` to `W_i` mapping is logged or stored (`inflight-obligations.json` holds transient refund fields only during the active fill window and unlinks once cleared). Non-TEE or local hosts fall back to `mode: "phase1-non-tee"` and `teeVerified: false`.

Several upgrades are still upcoming in Phase 2 and Phase 3 and sit outside live guarantees today. Layer 1 transfers settle over `OneClickFarTransport` (1Click HTTP) rather than direct `SolverBusWsTransport` (pending NEAR Confidential Solver Slot approval), so the `intents.far` shard committee, SHIELD screening, and the 1Click relay observe Layer 1 transfers. Post-`BUY_STARTED` crashes still require manual check until the automated on-chain reconciler ships. The Solver also runs in TypeScript ahead of the static Rust enclave binary (`solver-rs`), and standard Intel TDX hardware side-channel limits apply. Clients that require hardware checks must pass `requireTeeAttestation: true`, `pinnedMeasurements`, and a hardware DCAP `tdxQuoteVerifier` to `BlindFillClient`.

There is also network-level metadata when a browser queries public chain RPCs directly, since public RPC operators can observe the client IP address. Clients that want to avoid IP clustering can route read-only balance checks through `/v1/rpc-proxy/:chain` or through their own RPC or VPN.

Outages or thin liquidity on external DEX routers (Intear/Rhea, Jupiter, Relay), 1Click settlement, or public chain RPCs are outside the Solver's control.

## Local Checks and Sovereign Exit

Run the test suite and secret scanner before submitting changes:

```bash
pnpm check
gitleaks detect --source . --redact
```

The user never needs a BlindFill server to inspect or recover funds. Idle `intents.far` cash withdraws directly via NEAR Intents, and `scanDerivedWallets` from `@unrlzd/blindfill` scans `W_i` balances directly against public BNB Smart Chain, NEAR, Solana, Base, and Robinhood RPC endpoints (moving tokens out of `W_i` without the Solver requires native chain gas on `W_i`):

```ts
import { scanDerivedWallets } from "@unrlzd/blindfill"

const report = await scanDerivedWallets(deviceRoot, {
  maxIndex: 10,
  rpcs: {
    bnb: "https://bsc-rpc.publicnode.com",
    near: "https://free.rpc.fastnear.com",
    solana: "https://solana-rpc.publicnode.com",
    base: "https://base-rpc.publicnode.com",
    robinhood: "https://rpc.mainnet.chain.robinhood.com",
  },
})

console.log(report.farAccountId, report.nonZeroWallets)
```
