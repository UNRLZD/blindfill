# BlindFill

BlindFill is a confidential multi-chain spot execution protocol that separates private, compliant cash clearing on NEAR Confidential Intents (`intents.far`) from public DEX execution through competitive, stateless Fast-Fill Solvers.

A trader keeps one private stablecoin balance inside `intents.far` under device-local `raw_ed25519` keys. On a buy, Layer 1 private payment finalizes with `$0.000` fee and zero public transactions on NEAR mainnet. A stateless Solver then spends its own native chain float on the target DEX and sends swap output into a fresh, zero-history wallet `W_i` derived on the user's device. Because cash clearing runs on NEAR Intents, one private balance reaches any network NEAR Intents connects (over 35 chains across SVM, EVM, NEAR, and other ecosystems as Solvers attach chain executors). Solvers hold `$0` in resting user funds and hold zero long-tail token inventory.

[Live Reference Terminal](https://confidential.unrealized.trade) | [Protocol Litepaper (PDF)](docs/BlindFill-Litepaper.pdf) | [Litepaper (Markdown)](docs/LITEPAPER.md) | [Updates (@UNRLZDtrade)](https://x.com/UNRLZDtrade) | [Contact](https://t.me/cudam321)

## Protocol Architecture

```text
  User Device (@unrlzd/blindfill)
    |  Local SLIP-0010 / BIP-32 derivation from deviceRoot
    |  Independent quote price check + payload verification before signing
    v
  Layer 1: NEAR Confidential Intents (intents.far)
    |  Private compliant clearing ($0.000 fee, 0 public mainnet trace)
    |  Pluggable PrivacyRail interface (SHIELD compliance screening)
    v
  Layer 2: Competitive Stateless Fast-Fill Solvers
    |  Native gas float + intents.far USDC only (zero long-tail inventory)
    |  Atomic FloatLedger locking, AutoRebalancer, Intel TDX enclave target
    v
  Any Supported Chain DEX (SVM / EVM / NEAR / 35+ Chains)
    |  Public swap from Solver float straight to recipient W_i
    v
  Fresh Zero-History Wallet W_i (user-owned)
       Deterministic device keys + direct public RPC self-recovery
```

Public block explorers record one event: a shared Solver address swaps native float on a public DEX and sends tokens to an address with zero prior history. No on-chain edge connects `W_i` to the trader's `intents.far` balance, deposit source, or other token wallets.

Sells run in reverse with closed-loop HMAC provenance. The Solver confirms that `W_i` received the tokens from a prior BlindFill fill and builds an unsigned exit transaction (NEP-366 `DelegateAction` on NEAR with zero gas paid by `W_i`, a fee-sponsored versioned swap on Solana that reclaims ATA and PumpSwap rent, or EIP-1559 steps on EVM chains paid by pre-funded `gasDustWei`). The user signs locally with `W_i`, and net USDC credits back to the user's `intents.far` account. For larger entries on thin pools, `planStealthSplit` breaks a buy across 2 to 5 fresh wallets with odd basis-point weights and random block delays.

## Repository and Language Strategy

| Path | Role |
| --- | --- |
| [`packages/sdk`](packages/sdk) | `@unrlzd/blindfill` ESM SDK (`7.7 KB` gzipped, `@noble/curves` and `@noble/hashes` only) |
| [`services/solver`](services/solver) | Reference Fast-Fill Solver daemon, VM executors, `FloatLedger`, `AutoRebalancer`, and `SettlementTransport` |
| [`apps/poc`](apps/poc) | Web terminal and protocol inspector running at `confidential.unrealized.trade` |
| [`deploy/`](deploy) | Docker Compose stack and reverse proxy configuration (`deploy/hetzner`) |
| [`docs/`](docs) | Protocol litepaper (`BlindFill-Litepaper.pdf`, `LITEPAPER.md`) |

`@unrlzd/blindfill` (`7.7 KB` gzipped ESM, with `@noble/curves` and `@noble/hashes` as its only runtime dependencies) and `apps/poc` are written in TypeScript so trading terminals, browser wallets, and bots can import the SDK directly without WASM wrappers or native bindings. `services/solver` runs as the TypeScript reference implementation today because end-to-end swap time is dominated by external DEX routing and RPC network I/O. A native static Rust enclave binary (`solver-rs`, using `zeroize` for secret wiping and a minimal reproducible Intel TDX build footprint) is planned alongside direct Solver Bus WebSocket activation.

## Quickstart

This workspace requires Node `>= 24` and pnpm `>= 10`. Install dependencies and run the full build, typecheck, test, and bundle-size verification from the repository root:

```bash
pnpm install
pnpm check
```

### Minimal `@unrlzd/blindfill` SDK Example

Integrators can embed private multi-chain spot execution and attach an optional Builder Code fee (`builderFeeBps`, capped at `100 bps`) with one package:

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

Full module documentation lives in [packages/sdk/README.md](packages/sdk/README.md), [ARCHITECTURE.md](ARCHITECTURE.md), and [services/solver/README.md](services/solver/README.md).

## Reference Implementation, Mainnet Telemetry, and Rollout Phases

### Live Four-Chain Reference Stack

UNRLZD runs an open-source reference stack on mainnet across four initial networks: NEAR, Solana, Base (chain ID `8453`), and Robinhood Chain (chain ID `4663`). Benchmarks below come from live mainnet execution on December 9, 2026, checked across two independent public RPC providers per chain, plus `pnpm size-check` on this repository.

| Metric | Measured Mainnet Result | Details |
| --- | --- | --- |
| `intents.far` private transfer | `2.95 s` median (`2,951 ms`) | `$0.000` fee, `0` public NEAR txs, public `intents.near` balance `["0"]` |
| Base (`8453`) round-trip (`NOICE`) | `0.56 s` buy / `1.14 s` sell | `$0.0056` chain fee, single `Multicall3.aggregate3Value` (swap + sell dust) |
| Robinhood (`4663`) round-trip (`CASHCAT`) | `1.45 s` buy / `2.70 s` sell | `$0.0193` chain fee, single `Multicall3.aggregate3Value` (swap + sell dust) |
| Solana round-trip (`Token-2022`) | `1.85 s` buy / `1.83 s` sell | `$0.0028` chain fee, Jupiter Swap v2 `<= 1,232 B` V0 tx, `0 SOL` / `0 ATAs` on full exit |
| NEAR round-trip (`nene-2250`) | `7.25 s` buy / `FINAL` sell | `$0.0410` total chain fee incl. account init, NEP-366 sell (`0` gas paid by `W_i`) |
| `@unrlzd/blindfill` bundle | `7.7 KB` gzipped | `21.5 KB` raw ESM (`pnpm size-check` enforces `< 100 KB`) |

### Rollout Phases

| Dimension | Phase 1: Reference Mainnet (Live) | Phase 2: Attested Enclave and Solver Slot | Phase 3: Open Multi-Solver Network |
| --- | --- | --- | --- |
| Settlement transport | 1Click HTTP (`OneClickFarTransport`) | Direct Solver Bus WS (`SolverBusWsTransport`) | Multi-Solver Bus RFQ and auction competition |
| Layer 1 settlement leg | `2.95 s` median (+`0.99-1.54 s` HTTP setup) | `~0.2-0.4 s` projected direct WS finality | `~0.2-0.4 s` parallel Solver quotes |
| Execution host | Hardened operator host (`phase1-non-tee`) | Reproducible Intel TDX (`dstack` + DCAP `report_data`) | Independent attested TDX Solvers |
| Chain reach | 4 reference chains (NEAR, Solana, Base, Robinhood) | Deep native float + automated rebalancing | Any chain NEAR Intents connects (35+ chains) |

### Custody Boundaries and Security Disclosure

Resting custody on every BlindFill Solver is `$0`. Idle USDC stays in the trader's `intents.far` account under device-local keys and withdraws directly through NEAR Intents without UNRLZD. Bought tokens sit in device-derived wallets `W_i`. As long as the user holds their backed-up `deviceRoot`, calling `scanDerivedWallets` re-derives `W_0 .. W_N` locally and reads public RPCs across supported chains even if every UNRLZD server stops operating (moving tokens out of `W_i` without a Solver requires native gas on `W_i` unless pre-funded EVM `gasDustWei` covers the exit).

Two-phase cross-layer settlement introduces an active in-flight window of `2-5 s` on EVM rollups and Solana, and `~7-10 s` on NEAR because of sequential implicit account setup. During that window, the Solver writes transient refund fields (`refundToFarId` and `broadcastTxHash`) to `inflight-obligations.json` and unlinks the file as soon as the fill clears. No permanent `userFarId` to `W_i` mapping log is kept. Pre-broadcast crashes refund automatically on restart. In Phase 1, crashes after `BUY_STARTED` skip blind auto-refunds so fills are never double-spent and require operator check of `broadcastTxHash`.

Current mainnet deployment and hardware isolation are separated explicitly:

- Phase 1 (live now): The reference Solver runs on an operator host disclosed as `mode: "phase1-non-tee"` on `GET /v1/attestation`, with bounded working float, configurable per-invite demo caps (`DEMO_MAX_SESSION_USD`, `DEMO_MAX_SWAP_USD`, `DEMO_MAX_SWAPS_PER_HOUR`), and background `AutoRebalancer` sweeps. Layer 1 transfers settle over `OneClickFarTransport`, so the permissioned `intents.far` shard committee, SHIELD screening, and the 1Click HTTP relay observe Layer 1 transfers, and root access on the operator host could inspect active requests in RAM.
- Phase 2 (planned): Solvers move into reproducible Intel TDX enclaves (`dstack`) that seal float keys with KMS and bind TLS public key hashes, `solverFarId`, and canonical chain float addresses inside hardware `report_data`. Clients enforce hardware verification via `BlindFillClient` (`requireTeeAttestation: true`) using `verifyTdxAttestation` paired with a DCAP `tdxQuoteVerifier`, while Layer 1 upgrades to direct `SolverBusWsTransport` once a NEAR Confidential Solver Slot is active.
- Phase 3 (target): Multiple independent attested TDX Solvers compete on the Solver Bus across any chain NEAR Intents connects, compressing spreads and distributing public fills across distinct Solver float addresses.

Vulnerability reports follow [SECURITY.md](SECURITY.md).

## License

Dual-licensed under [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE), with zero GPL-3.0 dependencies.
