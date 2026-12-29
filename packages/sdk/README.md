# `@unrlzd/blindfill`

Browser and Node ESM SDK for confidential multi-chain spot execution on NEAR Confidential Intents (`intents.far`) and BlindFill Fast-Fill Solvers.

The compiled bundle is `~12.5 KB` gzipped, verified on every build by `pnpm size-check`. Its only runtime dependencies are `@noble/curves` and `@noble/hashes`, with optional `@nymproject/mix-fetch@3.1.2` support for 3-hop Nym Mixnet routing (`0 KB` added to core SDK), and execution support for `bnb`, `solana`, `base`, `robinhood`, and `near`. Full documentation lives at [docs.unrealized.trade/blindfill](https://docs.unrealized.trade/blindfill/). Dual-licensed under `MIT OR Apache-2.0`.

## Installation

```bash
pnpm add @unrlzd/blindfill
```

## CLI / AI Agent Quickstart

Run the bundled CLI directly with `npx` (Node `>= 22.12`, zero git clone required). It verifies the live Intel TDX DCAP Quote v4 chain to Intel's SGX Root CA, pins `MRTD`, `RTMR3`, and `composeHash`, binds the live TLS SPKI to hardware `report_data`, and executes or dry-runs a private mainnet fill:

```bash
# Verify enclave attestation, login, live $1 mainnet quote, and payment payload ($0 spent)
npx -y @unrlzd/blindfill@latest --code <YOUR_INVITE_CODE> --dry --json

# Same zero-spend probe routed over 3-hop Nym Mixnet (fail-closed, zero clearnet fallback)
npx -y -p @nymproject/mix-fetch@3.1.2 -p @unrlzd/blindfill@latest blindfill --chain=bnb --code <YOUR_INVITE_CODE> --nym --dry --json

# Run a live $1 private mainnet buy and reverse sell back to private USDC
npx -y @unrlzd/blindfill@latest --code <YOUR_INVITE_CODE> --json
```

Pass `--chain <bnb|solana|base|robinhood|near>` (default `solana`), `--usd <0.25-5>` (default `1`), `--nym` (plus optional `--nym-ipr <address>`) to route auth, attestation, quotes, fills, and `intents.far` calls through a fail-closed 3-hop Nym Mixnet tunnel, `--buy-only` to skip the reverse exit, or `--help` to view all options. For an already-bound browser demo session, pass `BLINDFILL_DEMO_ROOT=<64-or-128-char-hex>` in the environment alongside `--code`. Device-local keys and `walletIndex` counters persist in `~/.blindfill-cli/` (`0600` files in a `0700` directory).

## Key Derivation and Local Signers

All keys derive deterministically on-device from a `Uint8Array` root of at least 16 bytes. Private keys are never transmitted to any server.

```ts
import {
  deriveFarAccount,
  deriveFreshWallet,
  expandRootSeed,
} from "@unrlzd/blindfill"

const deviceRoot = crypto.getRandomValues(new Uint8Array(32))

// Layer 1 self-custodial intents.far account (SLIP-0010 Ed25519: m/44'/397'/2'/0'/0')
const far = deriveFarAccount(deviceRoot, 0)

// Layer 2 zero-history destination wallets W_i
const bnbW0 = deriveFreshWallet(deviceRoot, "bnb", 0)        // m/44'/60'/0'/0/0
const nearW0 = deriveFreshWallet(deviceRoot, "near", 0)      // m/44'/397'/1'/0'/0'
const solW0 = deriveFreshWallet(deviceRoot, "solana", 0)     // m/44'/501'/0'/0'
const baseW0 = deriveFreshWallet(deviceRoot, "base", 0)      // m/44'/60'/0'/0/0
const hoodW0 = deriveFreshWallet(deviceRoot, "robinhood", 0) // m/44'/60'/0'/0/0
```

The package root (`packages/sdk/src/index.ts`) exports these derivation and signing helpers:

- `expandRootSeed(deviceRoot, domain?)` expands a root with SHA-512 domain separation.
- `deriveFarAccount(deviceRoot, accountSlot?)` returns a `DerivedFarSigner` (`account`, `privateKey`, `publicKeyBytes`, `path`, `signRawPayload`).
- `deriveFreshWallet(deviceRoot, chain, index)` returns a `DerivedFreshWallet` (`chain`, `index`, `address`, `publicKey`, `privateKey`, `path`).
- `deriveSlip10Ed25519(seed, pathSegments)` and `deriveBip32Secp256k1(seed, segments)` expose the raw HD derivation primitives.
- `signSolanaVersionedTx(txBase64, signerAddress, privateKey32)` writes `W_i`'s signature into its slot without modifying the Solver's fee-payer slot.
- `signNearDelegateAction(input, privateKey32)` and `computeNearDelegateActionHash(bytes)` sign NEP-366 delegated actions using `NEAR_DELEGATE_ACTION_PREFIX`.
- `signEvmTransaction(tx, privateKey32)` serializes and signs type `0x02` EIP-1559 transactions locally.

## Solver Client (`BlindFillClient`)

`BlindFillClient` implements `BlindFillSolverTransport` over HTTP (`/v1/quote`, `/v1/fill`, `/v1/sell-prepare`, `/v1/sell-submit`, `/v1/attestation`).

```ts
import {
  BlindFillClient,
  type IndependentPriceOracle,
  verifyTransferIntentPayload,
} from "@unrlzd/blindfill"

const oracle: IndependentPriceOracle = {
  async getReferenceUsd(chain, token, amount) {
    // Query your own price feed and return USD value, or null if unavailable
    return null
  },
}

const client = new BlindFillClient({
  // Live attested Phala Cloud Intel TDX Solver (https://trust.phala.com/app/61efc8efa1af05aded750b9ad0f7ca27e4601a3d)
  solverUrl: "https://solver.unrealized.trade",
  builder: { builderCode: "my-terminal", builderFeeBps: 15 },
  priceOracle: oracle,
  maxPriceDeviationBps: 800,
  // Optional: pass a Nym mixFetch wrapper as `fetchFn` for 3-hop IP-layer privacy
})

const quote = await client.quote({
  chain: "solana",
  side: "buy",
  tokenIn: "USDC",
  tokenOut: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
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
    recipientW: solW0.address,
    depositAddress: quote.depositAddress,
    signedPaymentIntent: far.signRawPayload(quote.unsignedPaymentPayload),
  })

  console.log(fill.status, fill.txHash)
}
```

### Builder Codes

Pass `builder: { builderCode, builderFeeBps }` to `BlindFillClient` (or per-request on `quote()`) to attach integrator fee attribution. The Solver caps `builderFeeBps` between `0` and `100` and echoes it on `SolverQuoteResponse`.

### Intel TDX Hardware Attestation Checks

The live reference Solver executes at `https://solver.unrealized.trade` inside a Phala Cloud Intel TDX enclave (public TCB verification at `https://trust.phala.com/app/61efc8efa1af05aded750b9ad0f7ca27e4601a3d`), pinned by immutable GHCR digest and hardware measurements in [`deploy/phala/enclave-pin.json`](../../deploy/phala/enclave-pin.json), terminating live in-enclave Let's Encrypt ACME TLS via `dstack-ingress:2.8` (`SET_CAA=true`), and serving a live 5,010-byte Intel TDX DCAP Quote v4 (`mode: "phase2-intel-tdx"`, `teeVerified: true`) with the live peer TLS SPKI SHA-256 bound into hardware `report_data`. Local or non-TEE Solver hosts report `mode: "phase1-non-tee"` where `requireTeeAttestation` defaults to `false`.

To enforce hardware attestation on every quote and fill, pass `requireTeeAttestation: true` alongside `pinnedMeasurements` (the enclave's Intel TDX MRTD) and a hardware DCAP `tdxQuoteVerifier` callback:

```ts
import { BlindFillClient } from "@unrlzd/blindfill"

const client = new BlindFillClient({
  solverUrl: "https://solver.unrealized.trade",
  requireTeeAttestation: true,
  pinnedMeasurements: [
    "2a674327c50218dba880066b349b8d559d749ed68dce33fd651c184a877d084b07a9e583767a7ad5da13ed91deec2b70",
  ],
  tdxQuoteVerifier: async (report) => {
    // Verify report.rawQuoteHex against Intel DCAP collateral
    return false
  },
})
```

`verifyTdxAttestation(report, pinnedMeasurements)` verifies `mode === "phase2-intel-tdx"`, `teeVerified === true`, MRTD allowlist membership, and `SHA256(tlsPubkeySha256 || solverFarId || canonicalChainAddresses)` against `reportDataHex`. Note that Layer 1 settlement currently runs over 1Click HTTP (`OneClickFarTransport`) ahead of Phase 2 direct Solver Bus WebSocket (`SolverBusWsTransport`), automated post-`BUY_STARTED` reconciliation, and the static Rust enclave binary (`solver-rs`).

## Layer 1 Privacy Rail (`ConfidentialIntentsRail`)

`ConfidentialIntentsRail` implements `PrivacyRail` for direct `intents.far` calls:

- `authenticate(account, signRawPayload)` authenticates a `raw_ed25519` account and caches the session JWT for 10 minutes.
- `getPrivateBalance(account)` reads private balances from `/v0/account/balances`.
- `getDepositInstructions(req)` quotes an `ORIGIN_CHAIN` to `CONFIDENTIAL_INTENTS` deposit.
- `createPaymentIntent(req)` and `submitPaymentIntent(signedData)` generate, verify via `verifyTransferIntentPayload`, and submit private transfers.
- `waitForStatus(depositAddress, timeoutMs?)` polls `/v0/status` until `SUCCESS`, `REFUNDED`, or `FAILED`.
- `withdrawToAddress(req)` withdraws from `CONFIDENTIAL_INTENTS` to a `DESTINATION_CHAIN` address.

Key and payload helpers exported alongside the rail: `verifyTransferIntentPayload`, `formatEd25519Key`, `parseEd25519Key`, and `encodePayloadBytes`.

## Stealth Split (`planStealthSplit`)

`planStealthSplit` divides one buy across 2 to 5 fresh wallets `W_i` with odd randomized weights and staggered delays so observers see unrelated entries across separate blocks:

```ts
import { planStealthSplit } from "@unrlzd/blindfill"

const plan = planStealthSplit({
  totalAmount: 5_000_000n,
  minSplits: 2,
  maxSplits: 4,
  minStepDelayMs: 3_500,
  maxStepDelayMs: 12_000,
  startWalletIndex: 0,
})
```

## Sovereign Exit (`scanDerivedWallets`)

`scanDerivedWallets` reads native balances for `W_0..W_{maxIndex-1}` across BNB Smart Chain, NEAR, Solana, Base, and Robinhood Chain directly from public RPCs with zero BlindFill server dependency:

```ts
import { scanDerivedWallets } from "@unrlzd/blindfill"

const report = await scanDerivedWallets(deviceRoot, {
  maxIndex: 10,
  chains: ["bnb", "near", "solana", "base", "robinhood"],
})
```

## Encoding Utilities

The package also exports `b58Encode`, `b58Decode`, `buildVersionedNonce`, `checksumEvmAddress`, `toBase64`, `fromBase64`, and `BLINDFILL_PROTOCOL_VERSION`.
