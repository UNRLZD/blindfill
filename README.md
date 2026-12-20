# BlindFill

BlindFill is a confidential multi-chain spot execution protocol that separates private, compliant cash clearing on NEAR Confidential Intents (`intents.far`) from public DEX execution through competitive, stateless Fast-Fill Solvers.

A trader keeps one private stablecoin balance inside `intents.far` under device-local `raw_ed25519` keys. On a buy, Layer 1 private payment finalizes with `$0.000` fee and zero public transactions on NEAR mainnet. A stateless Solver then spends its own native chain float on the target DEX and sends swap output into a fresh, zero-history wallet `W_i` derived on the user's device. Because cash clearing runs on NEAR Intents, one private balance reaches any network NEAR Intents connects (`39+` chains across SVM, EVM, NEAR, and other ecosystems as Solvers attach chain executors). Solvers hold `$0` in resting user funds, hold zero long-tail token inventory, and require zero BN254 shielded pools.

[Public Docs](https://docs.unrealized.trade/blindfill/) | [Multi-Chain Terminal](https://confidential.unrealized.trade) | [BNB Terminal](https://bnb.unrealized.trade) | [Intel TDX Attestation](https://trust.phala.com/app/61efc8efa1af05aded750b9ad0f7ca27e4601a3d) | [Protocol Litepaper (PDF)](docs/BlindFill-Litepaper.pdf) | [Litepaper (Markdown)](docs/LITEPAPER.md) | [Updates (@UNRLZDtrade)](https://x.com/UNRLZDtrade) | [Contact](https://t.me/cudam321)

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
    |  Atomic FloatLedger locking, AutoRebalancer, live Intel TDX enclave
    v
  Any Supported Chain DEX (SVM / EVM / NEAR / 39+ Chains)
    |  Public swap from Solver float straight to recipient W_i
    v
  Fresh Zero-History Wallet W_i (user-owned)
       Deterministic device keys + direct public RPC self-recovery
```

Public block explorers record one event: a shared Solver address swaps native float on a public DEX and sends tokens to an address with zero prior history. No on-chain edge connects `W_i` to the trader's `intents.far` balance, deposit source, or other token wallets.

Sells run in reverse with closed-loop HMAC provenance. The Solver confirms that `W_i` received the tokens from a prior BlindFill fill and builds an unsigned exit transaction (NEP-366 `DelegateAction` on NEAR with zero gas paid by `W_i`, a fee-sponsored versioned swap on Solana that reclaims ATA and PumpSwap rent, or EIP-1559 steps on EVM chains paid by pre-funded gas dust). The user signs locally with `W_i`, and net USDC credits back to the user's `intents.far` account. For larger entries on thin pools, `planStealthSplit` breaks a buy across 2 to 5 fresh wallets with odd basis-point weights and random block delays.

### Protocol Architecture vs Current Stage (Phase 1)

| Dimension | Protocol Architecture | Live Today (Phase 1 Reference Stack) |
| --- | --- | --- |
| **Chain reach** | Any network NEAR Intents connects (`39+` chains across EVM, SVM, NEAR, and beyond) | `5` live mainnets: BNB Chain (`56`), Solana, Base (`8453`), Robinhood Chain (`4663`), NEAR |
| **Solver market** | Open network of competing Intel TDX Solvers with deep hedged native float | Single attested UNRLZD reference Solver (`solver.unrealized.trade`) with bounded float and `AutoRebalancer` |
| **Layer 1 transport** | Direct WebSocket Solver Bus (`~0.2–0.4 s` projected shard finality) | 1Click HTTP polling (`~2.95 s` median finality) pending direct Solver Bus activation |
| **Custody & compliance** | `$0` resting custody, device-only keys, SHIELD screening + HMAC provenance, zero BN254 lock-in | Active on mainnet today with full client-side RPC self-recovery (`scanDerivedWallets`) |

## Repository and Language Strategy

| Path | Role |
| --- | --- |
| [`packages/sdk`](packages/sdk) | `@unrlzd/blindfill` ESM SDK (`7.8 KB` gzipped, `@noble/curves` and `@noble/hashes` only) |
| [`services/solver`](services/solver) | Reference Fast-Fill Solver daemon, VM executors, `FloatLedger`, `AutoRebalancer`, and `SettlementTransport` |
| [`apps/poc`](apps/poc) | Web terminal and protocol inspector running at `confidential.unrealized.trade` |
| [`deploy/`](deploy) | Phala Cloud Intel TDX (`dstack`) Compose stacks (pinned GHCR digest) and reverse proxy configs |
| [`docs/`](docs) | Protocol litepaper (`BlindFill-Litepaper.pdf`, `LITEPAPER.md`) |

`@unrlzd/blindfill` (`7.8 KB` gzipped ESM, with `@noble/curves` and `@noble/hashes` as its only runtime dependencies) and `apps/poc` are written in TypeScript so trading terminals, browser wallets, and bots can import the SDK directly without WASM wrappers or native bindings. `services/solver` runs live inside a reproducible Phala Cloud Intel TDX enclave today as the TypeScript reference implementation because end-to-end swap time is dominated by external DEX routing and RPC network I/O. A native static Rust enclave binary (`solver-rs`, using `zeroize` for secret wiping and a minimal reproducible Intel TDX build footprint) is planned alongside direct Solver Bus WebSocket activation.

## Quickstart

### Try Live Mainnet in 15 Seconds (Human or AI Agent)

- **Browser terminal:** Open [https://confidential.unrealized.trade](https://confidential.unrealized.trade) and enter your invite code.
- **CLI / AI agent (zero clone required):** Run directly via `npx -y @unrlzd/blindfill@latest` (requires Node `>= 22.12`). It verifies the binary Intel TDX Quote v4 chain to Intel's SGX Root CA, pins `MRTD`, `RTMR3`, and `composeHash`, and binds the live TLS SPKI to `report_data` (including via `--via-proxy` / `HTTPS_PROXY`). It then runs a live mainnet buy + sell round-trip and verifies the recipient wallet had 0 prior transactions:

```bash
# Verify enclave attestation, login, live $1 mainnet quote, and payload ($0 spent)
npx -y @unrlzd/blindfill@latest --code <YOUR_INVITE_CODE> --dry --json

# Run a live $1 private mainnet buy + reverse sell back to private USDC
npx -y @unrlzd/blindfill@latest --code <YOUR_INVITE_CODE> --json
```

Pass `--chain <bnb|solana|base|robinhood|near>` (default `solana`), `--usd <0.25-5>` (default `1`), or `--buy-only` to skip the reverse exit. When working inside a local clone of this repository, you can also run `pnpm install && pnpm build && pnpm --silent try -- --code <YOUR_INVITE_CODE> --json` (or `node scripts/try-invite.mjs --code <YOUR_INVITE_CODE> --json`). Device-local root keys and `walletIndex` counters persist in `~/.blindfill-cli/` with `0600` file permissions (`0700` directory) so funded invites are never stranded across runs.

### Workspace Build and Verification

This workspace requires Node `>= 22.12` and pnpm `>= 10.26`. Install dependencies and run the full build, typecheck, test, and bundle-size verification from the repository root:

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
  // Live attested Phala Cloud Intel TDX Solver (https://trust.phala.com/app/61efc8efa1af05aded750b9ad0f7ca27e4601a3d)
  solverUrl: "https://solver.unrealized.trade",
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

Full documentation lives at [docs.unrealized.trade/blindfill](https://docs.unrealized.trade/blindfill/), with package and service specs in [packages/sdk/README.md](packages/sdk/README.md), [ARCHITECTURE.md](ARCHITECTURE.md), and [services/solver/README.md](services/solver/README.md).

## Reference Implementation, Mainnet Telemetry, and Rollout Phases

### Live Five-Chain Reference Stack

UNRLZD runs a reference stack on mainnet inside a verifiable Phala Cloud Intel TDX enclave (`dstack`, App ID `61efc8efa1af05aded750b9ad0f7ca27e4601a3d`, public attestation at [trust.phala.com](https://trust.phala.com/app/61efc8efa1af05aded750b9ad0f7ca27e4601a3d)) across five live networks: BNB Smart Chain (chain ID `56`, Four.meme + PancakeSwap V2/V3 + Flap), Solana, Base (chain ID `8453`), Robinhood Chain (chain ID `4663`), and NEAR. The multi-chain terminal runs at [confidential.unrealized.trade](https://confidential.unrealized.trade) and the dedicated BNB Chain terminal runs at [bnb.unrealized.trade](https://bnb.unrealized.trade). Benchmarks below come from live mainnet execution (December 9 baseline across NEAR/Solana/Base/Robinhood and December 19 BNB Smart Chain receipts), verified on public RPCs alongside `pnpm size-check`.

| Metric | Measured Mainnet Result | Details |
| --- | --- | --- |
| `intents.far` private transfer | `2.95 s` median (`2,951 ms`) | `$0.000` fee, `0` public NEAR txs, public `intents.near` balance `["0"]` |
| BNB Chain (`56`) round-trip (Four.meme + PancakeSwap) | `~1–2 s` buy / sell | Refundable `0.00035 BNB` gas dust bundled on buy; verified live on `BLIQ` (Four.meme) and `CAKE` (PancakeSwap) |
| Base (`8453`) round-trip (`NOICE`) | `0.56 s` buy / `1.14 s` sell | `$0.0056` chain fee, single `Multicall3.aggregate3Value` (swap + sell dust) |
| Robinhood (`4663`) round-trip (`CASHCAT`) | `1.45 s` buy / `2.70 s` sell | `$0.0193` chain fee, single `Multicall3.aggregate3Value` (swap + sell dust) |
| Solana round-trip (`Token-2022`) | `1.85 s` buy / `1.83 s` sell | `$0.0028` chain fee, Jupiter Swap v2 `<= 1,232 B` V0 tx, `0 SOL` / `0 ATAs` on full exit |
| NEAR round-trip (`nene-2250`) | `7.25 s` buy / `FINAL` sell | `$0.0410` total chain fee incl. account init, NEP-366 sell (`0` gas paid by `W_i`) |
| `@unrlzd/blindfill` bundle | `~8 KB` gzipped | `@noble/curves` + `@noble/hashes` only (`pnpm size-check` enforces `< 100 KB`) |

### Rollout Phases

| Dimension | Phase 1: Reference Mainnet (Live TDX) | Phase 2: Solver Bus and Full Enclave | Phase 3: Open Multi-Solver Network |
| --- | --- | --- | --- |
| Settlement transport | 1Click HTTP (`OneClickFarTransport`) | Direct Solver Bus WS (`SolverBusWsTransport`) | Multi-Solver Bus RFQ and auction competition |
| Layer 1 settlement leg | `2.95 s` median (+`0.99-1.54 s` HTTP setup) | `~0.2-0.4 s` projected direct WS finality | `~0.2-0.4 s` parallel Solver quotes |
| Execution host | Live Phala Intel TDX (`dstack`, pinned GHCR digest, in-enclave Let's Encrypt ACME TLS via `dstack-ingress:2.8` with `SET_CAA=true`) | Intel TDX + static Rust enclave binary (`solver-rs`) | Independent attested TDX Solvers |
| Chain reach | 5 live chains (BNB Chain, Solana, Base, Robinhood, NEAR) | Deep native float + automated post-`BUY_STARTED` reconciler | Any chain NEAR Intents connects (35+ chains) |

### Custody Boundaries and Security Disclosure

Resting custody on every BlindFill Solver is `$0`. Idle USDC stays in the trader's `intents.far` account under device-local keys and withdraws directly through NEAR Intents without UNRLZD. Bought tokens sit in device-derived wallets `W_i`. As long as the user holds their backed-up `deviceRoot`, calling `scanDerivedWallets` re-derives `W_0 .. W_N` locally and reads public RPCs across supported chains even if every UNRLZD server stops operating (moving tokens out of `W_i` without a Solver requires native gas on `W_i` unless pre-funded EVM `gasDustWei` covers the exit).

Two-phase cross-layer settlement introduces an active in-flight window of `2-5 s` on EVM rollups and Solana, and `~7-10 s` on NEAR because of sequential implicit account setup. During that window, the Solver writes transient refund fields (`refundToFarId` and `broadcastTxHash`) to `inflight-obligations.json` and unlinks the file as soon as the fill clears. No permanent `userFarId` to `W_i` mapping log is kept. Pre-broadcast crashes refund automatically on restart. Today, crashes after `BUY_STARTED` skip blind auto-refunds so fills are never double-spent and require operator check of `broadcastTxHash` until the automated post-`BUY_STARTED` on-chain reconciler ships.

Live hardware attestation and remaining Phase 2/3 upgrades are separated explicitly:

- Live now (Attested Intel TDX Reference): The reference Solver executes at `https://solver.unrealized.trade` inside a real Phala Cloud Intel TDX enclave (`dstack`, App ID `61efc8efa1af05aded750b9ad0f7ca27e4601a3d`, no SSH, private logs, public hardware TCB verification at `https://trust.phala.com/app/61efc8efa1af05aded750b9ad0f7ca27e4601a3d`), built reproducibly via GitHub Actions and pinned by immutable digest (`ghcr.io/unrlzd/blindfill-solver@sha256:155bfdd565f8651d047d48a0b507aec53c5da92da571e0331051628e4156620e`). HTTPS terminates inside the enclave with live Let's Encrypt ACME TLS via `dstack-ingress:2.8` (`SET_CAA=true`), and `GET /v1/attestation` serves a live 5,010-byte Intel TDX DCAP Quote v4 (`mode: "phase2-intel-tdx"`, `teeVerified: true`, MRTD `2a674327c50218dba880066b349b8d559d749ed68dce33fd651c184a877d084b07a9e583767a7ad5da13ed91deec2b70`, compose hash `bce3bb41f637beced97f9f33f2e59c35f6a73205cf245ded0ff6893af4f6b4ea`, RTMR3 `3011aa5a0eb8ba476b2bc29291deac7ee1e23ad8c2e842e8a1937d4f277cbadb2566005e3b505ab5ea92098079fdeaaa`) binding the live peer TLS SPKI SHA-256, `solverFarId`, and all five chain float addresses directly into Intel TDX hardware `report_data`, with bounded working float, dual-mode Private Beta (`1.50%` Buy / `0.50%` Sell, `20%` Founding discount, `30%` KOL share) + Demo (`$10` recyclable balance, `$5` max swap) access, and background `AutoRebalancer` sweeps. Layer 1 transfers currently settle over `OneClickFarTransport`, so the permissioned `intents.far` shard committee, SHIELD screening, and the 1Click HTTP relay observe Layer 1 transfers. Non-TEE or local hosts fall back honestly to `mode: "phase1-non-tee"`.
- Phase 2 (upcoming): Direct `SolverBusWsTransport` once a NEAR Confidential Solver Slot is granted, an automated post-`BUY_STARTED` on-chain reconciler, and a static Rust enclave binary (`solver-rs`). Clients enforce hardware verification via `BlindFillClient` (`requireTeeAttestation: true`) using `verifyTdxAttestation` paired with a DCAP `tdxQuoteVerifier`.
- Phase 3 (target): Multiple independent attested TDX Solvers compete on the Solver Bus across any chain NEAR Intents connects (35+ networks), compressing spreads and distributing public fills across distinct Solver float addresses.

Vulnerability reports follow [SECURITY.md](SECURITY.md).

## License

Dual-licensed under [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE), with zero GPL-3.0 dependencies.
