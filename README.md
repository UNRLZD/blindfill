# BlindFill

BlindFill executes spot buys and sells across NEAR, Solana, Base, and Robinhood Chain without linking the buyer's funding account to the receiving wallet on public blockchains.

The protocol splits execution into two layers. Layer 1 holds private USDC inside NEAR Confidential Intents (`intents.far`) under device-local `raw_ed25519` keys. Layer 2 runs native-float Fast-Fill Solvers that receive payment inside `intents.far`, swap native inventory on the target chain's DEX, and deliver tokens into a fresh deterministic wallet `W_i` derived on the user's device. On-chain observers see a swap from the Solver's public float into an address with zero prior history and no link back to the user's deposit or other positions.

Live app: [confidential.unrealized.trade](https://confidential.unrealized.trade). Litepaper: [docs/BlindFill-Litepaper.pdf](docs/BlindFill-Litepaper.pdf). Updates: [@UNRLZDtrade](https://x.com/UNRLZDtrade).

## Execution Flow

```text
  User Device (@unrlzd/blindfill)
    |
    |  1. Derives intents.far key + fresh destination wallet W_i locally
    |  2. Signs raw_ed25519 transfer intent after local payload verification
    v
  Layer 1: NEAR Confidential Intents (intents.far)
    |
    |  3. Private USDC moves from user to Solver (0 public txs, $0.000 fee)
    v
  Layer 2: BlindFill Solver (services/solver)
    |
    |  4. Waits for intents.far finality, pins reserved native float via FloatLedger
    |  5. Executes native DEX swap (Rhea / Jupiter Swap v2 / Relay + Multicall3)
    v
  Target Chain DEX  --->  Fresh Wallet W_i (user-owned, zero prior history)
```

Sells run in reverse. The Solver builds an unsigned exit transaction (NEP-366 `DelegateAction` on NEAR, fee-sponsored `VersionedTransaction` on Solana, or EIP-1559 steps on Base and Robinhood). The user signs locally with `W_i`, and the Solver credits net USDC proceeds back into the user's `intents.far` account.

## Repository Layout

| Path | Role |
| --- | --- |
| [`packages/sdk`](packages/sdk) | `@unrlzd/blindfill` browser and Node SDK (`7.7 KB` gzipped, `@noble/curves` and `@noble/hashes` only) |
| [`services/solver`](services/solver) | Fast-Fill Solver HTTP daemon, native chain executors, `FloatLedger`, `AutoRebalancer`, and `SettlementTransport` |
| [`apps/poc`](apps/poc) | Web terminal and protocol inspector deployed at `confidential.unrealized.trade` |
| [`deploy/hetzner`](deploy/hetzner) | Docker Compose stack and Caddy reverse proxy config for the Solver host |
| `docs/` | Protocol litepaper (`BlindFill-Litepaper.pdf`) |

## Verified Mainnet Measurements

The numbers below come from live mainnet execution and `pnpm size-check` against this repository.

| Metric | Measured Result | Notes |
| --- | --- | --- |
| `intents.far` private transfer | `2.95 s` median | `$0.000` protocol fee, `0` public NEAR transactions |
| Base (8453) fill | `0.56 s` | Single `Multicall3.aggregate3Value` tx (swap + sell gas dust) |
| Robinhood Chain (4663) fill | `1.45 s` | Single `Multicall3.aggregate3Value` tx (swap + sell gas dust) |
| Solana fill | `1.85 s` | Jupiter Swap v2 + dual RPC/Jito broadcast, `<= 1232 B` V0 tx |
| NEAR fill | `7.25 s` | Implicit account init, NEP-145 `storage_deposit`, and Rhea swap |
| `@unrlzd/blindfill` bundle | `7.7 KB` gzipped | `21.5 KB` raw ESM (`pnpm size-check` enforces `< 100 KB`) |

## Quickstart

This workspace requires Node `>= 24` and pnpm `>= 10`. Run the install and full check suite from the repository root:

```bash
pnpm install
pnpm check
```

That single command builds all workspace packages, runs TypeScript typechecking, executes the Vitest suites across `packages/sdk`, `services/solver`, and `apps/poc`, and verifies the SDK gzipped bundle limit.

### Minimal SDK Example

```ts
import {
  BlindFillClient,
  deriveFarAccount,
  deriveFreshWallet,
  verifyTransferIntentPayload,
} from "@unrlzd/blindfill"

// Device-local root entropy (>= 16 bytes) that never leaves the client
const deviceRoot = crypto.getRandomValues(new Uint8Array(32))
const far = deriveFarAccount(deviceRoot)
const freshBaseWallet = deriveFreshWallet(deviceRoot, "base", 0)

const client = new BlindFillClient({
  solverUrl: "https://ct-api.unrealized.trade",
  builder: { builderCode: "my-app", builderFeeBps: 10 },
})

const quote = await client.quote({
  chain: "base",
  side: "buy",
  tokenIn: "USDC",
  tokenOut: "0x940181a94a35a4569e4529a3cdfb74e38fd98631", // AERO on Base
  amountIn: "1000000", // 1.00 USDC (6 decimals)
  slippageBps: 300,
  userFarId: far.account.accountId,
})

if (quote.unsignedPaymentPayload && quote.depositAddress) {
  verifyTransferIntentPayload(
    quote.unsignedPaymentPayload,
    far.account.accountId,
    quote.depositAddress,
    quote.payAsset,
    quote.payAmount,
  )

  const fill = await client.fill({
    quoteId: quote.quoteId,
    recipientW: freshBaseWallet.address,
    depositAddress: quote.depositAddress,
    signedPaymentIntent: far.signRawPayload(quote.unsignedPaymentPayload),
  })

  console.log(fill.status, fill.txHash, fill.explorerUrl)
}
```

Read [packages/sdk/README.md](packages/sdk/README.md) for the full SDK API, [ARCHITECTURE.md](ARCHITECTURE.md) for wire protocol and executor internals, and [services/solver/README.md](services/solver/README.md) for operator setup.

## Security and Deployment Status

BlindFill keeps `$0` in resting custody. Idle USDC stays in the user's self-custodial `intents.far` account and withdraws directly through NEAR Intents without UNRLZD. Filled tokens land in device-derived wallets `W_i` whose keys live on the user's device, and `scanDerivedWallets` scans `W_i` balances directly against public chain RPCs even if every BlindFill server goes offline (moving tokens out of `W_i` without the Solver requires native chain gas on `W_i`).

Cross-layer settlement runs in two phases: Layer 1 private payment finalizes first, and then the Layer 2 DEX fill executes. That creates an in-flight window of 2 to 5 seconds on Base, Robinhood, and Solana, and ~7 to 10 seconds on NEAR because of sequential implicit account setup. During that window, `OneClickFarTransport` writes transient refund fields (`refundToFarId` and `broadcastTxHash`) to `inflight-obligations.json` and unlinks the file immediately once cleared. Pre-broadcast failures refund automatically on restart, while Phase 1 skips blind auto-refunds after `BUY_STARTED` (requiring operator reconciliation if the host crashes mid-broadcast so fills are never double-spent).

Current mainnet status and the planned hardware upgrade are separate phases.

In Phase 1 (live now on mainnet), the Solver runs on a bounded operator host (`mode: "phase1-non-tee"` in `GET /v1/attestation`) with configurable per-invite demo caps (`DEMO_MAX_SESSION_USD`, `DEMO_MAX_SWAP_USD`, `DEMO_MAX_SWAPS_PER_HOUR`) and settles Layer 1 transfers over `OneClickFarTransport` (1Click HTTP). No permanent `userFarId` to `W_i` mapping is logged or stored; `inflight-obligations.json` keeps transient refund fields strictly while an execution is active, though the host operator can observe active requests in memory.

In Phase 2 (planned), the Solver moves to reproducible Intel TDX enclave builds (`dstack`) that bind TLS public keys, `solverFarId`, and chain float addresses into hardware `report_data`. Clients verify that report with `verifyTdxAttestation` plus a hardware DCAP `tdxQuoteVerifier`, and Layer 1 settlement upgrades from HTTP `1Click` to `SolverBusWsTransport` once a NEAR Confidential Solver Slot is granted.

Security reports follow the process in [SECURITY.md](SECURITY.md).

## License

This repository is dual-licensed under [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE), with zero GPL-3.0 dependencies.
