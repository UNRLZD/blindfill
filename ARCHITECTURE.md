# BlindFill Architecture

This document covers the key derivation paths, HTTP wire protocol, chain executors, float ledger, automated rebalancer, and settlement transport implemented in this codebase.

## 1. Key Derivation and Local Signing

All user private keys stay on the client device. The implementation lives in [`packages/sdk/src/wallet/derive.ts`](packages/sdk/src/wallet/derive.ts).

`expandRootSeed(deviceRoot, domain)` hashes a device root of at least 16 bytes with a domain prefix using SHA-512 (`SHA512(utf8(domain) || deviceRoot)`). Two domain salts keep Layer 1 private cash isolated from Layer 2 per-trade wallets:

| Purpose | Domain Salt | Curve / Standard | Derivation Path | Address Format |
| --- | --- | --- | --- | --- |
| `intents.far` account (`deriveFarAccount`) | `blindfill-v2-far-account` | SLIP-0010 Ed25519 | `m/44'/397'/2'/0'/0'` (slot `accountSlot`) | 64-char hex pubkey (`ed25519:<b58>`) |
| NEAR fresh wallet `W_i` | `blindfill-v2-fresh-wallets` | SLIP-0010 Ed25519 | `m/44'/397'/1'/0'/i'` | 64-char implicit hex account ID |
| Solana fresh wallet `W_i` | `blindfill-v2-fresh-wallets` | SLIP-0010 Ed25519 | `m/44'/501'/i'/0'` | Base58 Ed25519 public key |
| BNB Chain, Base & Robinhood `W_i` | `blindfill-v2-fresh-wallets` | BIP-32 secp256k1 | `m/44'/60'/0'/0/i` | EIP-55 checksummed `0x` address |

Local transaction signers in `derive.ts` avoid pulling chain-specific SDKs into the browser bundle.

- `deriveFarAccount(...).signRawPayload(payload)` signs `raw_ed25519` payloads checked against `intents.far`, or `intents.near` during `/v0/auth/authenticate`.
- `signSolanaVersionedTx(txBase64, signerAddress, privateKey32)` writes `W_i`'s signature into its required signer slot while leaving the Solver's fee-payer slot untouched.
- `signNearDelegateAction(input, privateKey32)` Borsh-encodes a NEP-366 `DelegateAction`, hashes it with `NEAR_DELEGATE_ACTION_PREFIX` (`(1 << 30) + 366`), and signs locally.
- `signEvmTransaction(tx, privateKey32)` RLP-encodes and signs type `0x02` EIP-1559 transactions using `@noble/curves/secp256k1`.

Because every `W_i` derives deterministically from `deviceRoot`, `scanDerivedWallets` in [`packages/sdk/src/wallet/exit.ts`](packages/sdk/src/wallet/exit.ts) reads balances directly from public RPCs with no BlindFill server involved.

## 2. Wire Protocol

Wire types are defined in [`packages/sdk/src/solver/protocol.ts`](packages/sdk/src/solver/protocol.ts) and [`packages/sdk/src/types.ts`](packages/sdk/src/types.ts). HTTP routes live in [`services/solver/src/server.ts`](services/solver/src/server.ts), and the client lives in [`packages/sdk/src/solver/client.ts`](packages/sdk/src/solver/client.ts). The exported protocol version constant is `BLINDFILL_PROTOCOL_VERSION = "v1"`.

### Core Execution Endpoints

| Method & Path | Purpose | Key Checks |
| --- | --- | --- |
| `GET /healthz` | Solver liveness, settlement mode, float snapshot, and sanitized `AutoRebalancerStatus` | Exposes zero user addresses, tx hashes, URLs, or rebalancer watermarks |
| `GET /v1/attestation` | Returns `AttestationReport` (`mode`, `teeVerified`, `measurementSha384`, `reportDataHex`, `tlsPubkeySha256`, `appId`, `composeHash`, `verificationUrl`, `rtmrs`, `rawQuoteHex`, `solverFarId`, `chainAddresses`, `disclosure`) | Live Phala Intel TDX enclave (`DstackAttestationProvider` in `services/solver/src/tee/dstack.ts`) returns `mode: "phase2-intel-tdx"` (`teeVerified: true`, 5,010-byte DCAP Quote v4) binding `SHA256(tlsPubkeySha256 \|\| solverFarId \|\| canonicalChainAddrs)` for the live in-enclave Let's Encrypt ACME TLS certificate (`dstack-ingress:2.8`) into hardware `report_data`; non-TEE hosts fall back to `phase1-non-tee` (`teeVerified: false`) |
| `POST /v1/quote` | Quotes a buy on a catalog-verified token, reserves native float for 15 s, and mints a payment-bound `intents.far` transfer payload | Enforces verified catalog allowlist, demo swap cap, float reservation, and builder fee (`<= 100 bps`) |
| `POST /v1/fill` | Accepts `quoteId`, `recipientW`, `depositAddress`, and `signedPaymentIntent`, settles payment on `intents.far`, and executes the destination-chain buy | Pins float reservation, verifies Ed25519 signature and exact quoted amount, claims single-use `depositAddress`, waits for strict `intents.far` finality, runs inside `chainMutex` |
| `POST /v1/sell-prepare` | Builds unsigned exit transaction(s) from `W_i` to the Solver's float address for a closed-loop position | Checks on-chain token balance, calls `FloatLedger.verifyClosedLoopSell`, rejects sells under `$0.05` (`MIN_SELL_USD`), caches quote for 25 s |
| `POST /v1/sell-submit` | Checks user-signed exit payload against the prepared quote, executes the on-chain sell, and credits net USDC to `userFarId` in `intents.far` | Runs provenance check, broadcast, receipt claim, and position decrement atomically inside `chainMutex`, then journals `SELL_CREDIT_PENDING` before crediting |

Supporting routes in `server.ts` serve the web terminal: `GET /v1/tokens`, `GET /v1/candles`, `GET /v1/tickers`, `GET /v1/token-insights`, `GET /v1/stream` (4 s SSE), `GET /v1/logo-proxy` (catalog-allowlisted), `GET /v1/rebalance-quotes`, `POST /v1/demo/login`, `POST /v1/demo/pause`, `/v1/rail/*` (server-side 1Click proxy keeping `ONECLICK_API_KEY` off clients), and `POST /v1/rpc-proxy/:chain` (read-only RPC methods).

### Live Intel TDX Enclave Deployment

The reference mainnet Solver runs inside a verifiable Phala Cloud Intel TDX enclave (`dstack`, `--no-dev-os`, `--no-public-logs`, App ID `61efc8efa1af05aded750b9ad0f7ca27e4601a3d`) at `https://solver.unrealized.trade`, built reproducibly via `.github/workflows/docker.yml` and pinned in [`deploy/phala/docker-compose.yml`](deploy/phala/docker-compose.yml) by immutable GHCR digest (`ghcr.io/unrlzd/blindfill-solver@sha256:8a9472c411f5c0c98714571b75c9b4e3e45ff480d5f5979d9dc3c75d83010cc2`). Public hardware TCB attestation is inspectable at `https://trust.phala.com/app/61efc8efa1af05aded750b9ad0f7ca27e4601a3d` (Quote v4 MRTD `2a674327c50218dba880066b349b8d559d749ed68dce33fd651c184a877d084b07a9e583767a7ad5da13ed91deec2b70`, compose hash `1379f55a28a24ee8cc1c1346c9edf0a89ad978ec05e2ffd46a923305319319f1`, RTMR3 `aa5d54421835d9cb67c43ecc85df2dbcd9189a590b0d4578b9ad4b66a0c6be04ed0af80239c4f94b35ca7bcbfaf6b7ad`). Public HTTPS terminates directly inside the enclave using live Let's Encrypt ACME TLS via `dstack-ingress:2.8` (`SET_CAA=true`), with `DstackAttestationProvider` binding the live peer TLS SPKI SHA-256, `solverFarId`, and all five chain float addresses directly into Intel TDX hardware `report_data`. Automated post-`BUY_STARTED` on-chain reconciliation, a static Rust enclave binary (`solver-rs`), and direct Solver Bus WebSocket activation remain Phase 2 upgrades. Public user and integrator docs live at [docs.unrealized.trade/blindfill](https://docs.unrealized.trade/blindfill/).

### Client-Side Checks

Before signing or returning a quote, `BlindFillClient` checks that `chain`, `side`, `tokenIn`, and `tokenOut` match the request, that amounts are valid integers, and that `minAmountOut <= expectedOut`. If an `IndependentPriceOracle` is supplied, `quote()` subtracts bounded chain overhead (`solana: $0.25`, `near: $0.12`, `base: $0.05`, `robinhood: $0.08`) and rejects quotes whose net price deviates past `maxPriceDeviationBps` (default `800` bps). When `requireTeeAttestation` is true, the client refuses to quote or fill unless both `verifyTdxAttestation` and a caller-provided hardware DCAP `tdxQuoteVerifier` return true.

## 3. Per-Chain Execution

Each executor implements `ChainExecutor` ([`services/solver/src/executors/interface.ts`](services/solver/src/executors/interface.ts)). During finality verification, executors poll primary RPC `rpcs[0]` first and fail over to backup RPC `rpcs[1]` on transport or timeout errors.

### NEAR (`services/solver/src/executors/near.ts`)

Buys quote Rhea routes through `router.intear.tech` (`dexes=Rhea`, `v2.ref-finance.near`). Setup transactions run sequentially rather than pipelined with `wait_until: "NONE"`. NEAR only enforces `tx.nonce > access_key.nonce`, so an out-of-order higher nonce would drop `storage_deposit` and strand bought tokens inside Ref's `lostfound`. The buy path wraps native NEAR on `wrap.near` if float wNEAR is short, creates implicit account `W_i` via a `0.002 NEAR` transfer if needed, registers NEP-145 `storage_deposit` on `tokenOut` (rejecting tokens whose `storage_balance_bounds.min` exceeds `10x` the default `0.00125 NEAR`), confirms `storage_balance_of`, and then calls `ft_transfer_call` on `wrap.near` with `swap_out_recipient: recipientW`.

Sells use NEP-366 delegated execution so `W_i` spends `0 NEAR` in gas. `prepareSell` builds a `DelegateAction` calling `ft_transfer_call` on `tokenAddress` with `swap_out_recipient: floatId`. Once signed locally by `W_i`, `submitSell` reconstructs the exact Borsh bytes server-side, verifies byte equality and the Ed25519 signature, relays via `signedDelegate`, and measures the `wrap.near` balance delta. After a 1Click rebalance into NEAR, `unwrapAllWnear()` unwraps delivered `wrap.near` back to native NEAR.

### Solana (`services/solver/src/executors/solana.ts`)

Solana caps raw transactions at `1232` bytes (`SOLANA_MAX_TX_BYTES`). Both buys and sells query Jupiter Swap v2 (`/swap/v2/quote` and `/swap/v2/build`) and compile full V0 transactions with `ComputeBudgetProgram`, setup, swap, cleanup, and optional post instructions. When the serialized packet exceeds `1232` bytes, `selectFittingSolanaRoute` steps down through `SOLANA_ROUTE_TIERS`:

1. `maxAccounts=40`
2. `maxAccounts=30`
3. `maxAccounts=24&onlyDirectRoutes=true`
4. `maxAccounts=18&onlyDirectRoutes=true`

If a 100% sell still exceeds `1232` bytes with post-swap rent-close instructions attached, the selector compiles without optional post instructions so user exits never fail over rent-close byte overhead.

On buys, the executor prepends `createAssociatedTokenAccountIdempotentInstruction` for `W_i`'s ATA, simulates before broadcast, signs with the float keypair, broadcasts to primary RPC and Jito block engine (`mainnet.block-engine.jito.wtf`) in parallel, and checks the post-buy ATA delta against `minAmountOut`.

On sells, the Solver pays network fees (`payer: floatKp`, `nativeDestinationAccount: floatKp`). On 100% sells, post instructions close `W_i`'s ATA (`createCloseAccountInstruction`) and, for `Pump.fun` routes, close the Pump User Volume Accumulator (`closeUva`) and sweep reclaimed rent. `prepareSell` simulates the unsigned transaction and requires a strictly positive lamport inflow to `floatKp`. `submitSell` checks exact message-byte equality against `expectedMessageBytes` before co-signing and credits reclaimed ATA rent back to the user in `intents.far`.

### EVM: BNB Smart Chain (56), Base (8453), and Robinhood Chain (4663) (`services/solver/src/executors/evm.ts`)

One parameterized `EvmExecutor` handles BNB Smart Chain, Base, and Robinhood Chain. On Base and Robinhood it routes via Relay (`/quote/v2`), packing the swap and native ETH `gasDustWei` (`0.000022 ETH` on Base, `0.000036 ETH` on Robinhood) into one `Multicall3.aggregate3Value` (`0xcA11bde05977b3631167028862bE2a173976CA11`) transaction. On BNB Smart Chain (`56`), it routes pre-graduation bonding curves directly through Four.meme `TokenManager2` (`0x5c952063c7fc8610FFDB798152D69F0B9550762b`) + `TokenManagerHelper3`, graduated and open BEP-20 tokens through PancakeSwap V2/V3 SmartRouter, and Flap launches, bundling refundable `0.00035 BNB` gas dust so fresh `W_i` wallets can exit without pre-funding gas. Nonce reads, signing, and broadcast run inside `floatMutex`.

On sells, `prepareSell` fetches Relay steps (`approve` plus swap routed to `floatAddress`) and computes gas needed without sending ETH yet. In `submitSell`, the Solver parses every signed EIP-1559 transaction and checks recovered signer, `chainId`, `nonce`, `to`, `value`, and exact `data` against `expectedSteps`. If `W_i` is short on ETH after prior partial sells, the Solver sends a gas top-up capped at `MAX_GAS_TOPUP_WEI` (`0.00025 ETH`) and strictly below `minOutWei`, executes the signed steps in order, measures net ETH delta, deducts any top-up, and credits the rest to `intents.far`.

## 4. FloatLedger and Concurrency

Implementation: [`services/solver/src/ledger/float-ledger.ts`](services/solver/src/ledger/float-ledger.ts) and [`services/solver/src/fs-atomic.ts`](services/solver/src/fs-atomic.ts).

`POST /v1/quote` reserves native float via `ledger.reserve(quoteId, chain, reserveAmt, 15_000)` against `availableRaw - reservedRaw`. Any quote that would push free float under `minFloorRaw` (`0.20 NEAR`, `0.01 SOL`, `0.0005 ETH` on Base and Robinhood, `0.025 BNB` on BNB Smart Chain) is rejected. `POST /v1/fill` pins that reservation via `ledger.pin(quoteId)` so slow RPC confirmations cannot expire an active lock. `consume()` deducts float on success and `release()` frees it on pre-fill error.

`AsyncKeyedMutex` (`chainMutex`) serializes destination-chain buys, sells, and rebalance float refreshes per chain so concurrent traffic cannot collide on nonces or overwrite fresher balances.

Every filled buy writes `(chain, walletW, token) -> amountRaw` into `deliveredPositions`. When `JOURNAL_DIR` is set, keys on disk are stored as `HMAC-SHA256(diskSalt, "${chain}:${walletW}:${token}")`. The `diskSalt` comes from `LEDGER_DISK_SALT` or a permanent HMAC derived from `SOLVER_FAR_SEED_HEX` rather than rotatable `DEMO_MASTER_SECRET`. Plaintext legacy keys migrate automatically on boot with a `0600` backup. `verifyClosedLoopSell` blocks sells of external tokens that did not come from a BlindFill fill. Single-use `consumedDeposits`, `consumedQuotes`, and `consumedTxHashes` persist via atomic JSON writes (`write temp -> fsync -> rename`, mode `0600`) in `ledger-state.json`.

## 5. AutoRebalancer

Implementation: [`services/solver/src/rebalancer/auto-rebalancer.ts`](services/solver/src/rebalancer/auto-rebalancer.ts) and `rebalanceToChain` in [`services/solver/src/settlement/oneclick-far.ts`](services/solver/src/settlement/oneclick-far.ts).

When `REBALANCE_ENABLED=true`, `AutoRebalancer` sweeps on `REBALANCE_POLL_MS` (default 45 s) and triggers after buys whenever free USD float on a chain drops below `lowWatermarkUsd` (default `$14`). It tops up toward `targetUsd` (default `$28`) in bounded chunks (`minChunkUsd` to `maxChunkUsd`) using the Solver's private USDC inside `intents.far`.

Five checks guard every rebalance before a byte is signed:

1. Chains drain one at a time in a single-flight queue, leaving at least `minSolverUsdcReserveUsd` (default `$12`) untouched in `intents.far` to pay user sell credits.
2. `rebalanceToChain` checks that 1Click's echoed `quoteRequest` matches the requested `originAsset`, `destinationAsset`, `recipient`, `recipientType: "DESTINATION_CHAIN"`, and `refundTo: solverAccountId`.
3. Outbound native units are valued against an independent live USD price (`getLiveNativeUsdPrice`). Quotes under `minOutRatio` (`0.95`, 5% max spread) or with `minAmountOut` outside `slippageToleranceBps` (`150` bps) throw `RebalancePreSubmitError` before signing.
4. `dailyUsedUsd` is written to `rebalance-state.json` before intent submission and restored only on `RebalancePreSubmitError`. On `onBeforeSubmit`, `pendingByChain[chain]` records `depositAddress`, `amountUsd`, `startedAtMs`, and `preBalRaw`. If the call times out or the process restarts, the next sweep reconciles that `depositAddress` via `checkRebalanceStatus` instead of sending a duplicate rebalance.
5. On `SUCCESS`, NEAR unwraps `wrap.near` and all chains refresh `FloatLedger` inside `chainMutex`. If `postBalRaw <= preBalRaw`, the rebalancer logs `rebalance_float_unchanged` and enforces an extended 15-minute cooldown.

## 6. SettlementTransport

Implementation: [`services/solver/src/settlement/`](services/solver/src/settlement).

`SettlementTransport` (`interface.ts`) separates the Solver core from the Layer 1 rail.

Gear 1 (`OneClickFarTransport` in `oneclick-far.ts`) is live today under `mode: "oneclick-far-http"`. It settles internal `CONFIDENTIAL_INTENTS` transfers through 1Click HTTP (`$0.000` fee, `0` public NEAR txs, ~`2.95 s` median) with strict finality (`allowOptimisticDemoAck: false`). Active obligations persist in `inflight-obligations.json` across states `INTENT_SUBMITTED`, `PAID`, `BUY_STARTED`, `BUY_BROADCAST`, `REFUND_SUBMITTED`, and `SELL_CREDIT_PENDING`, and the file is unlinked as soon as the map empties. On boot or the 60 s runtime sweep, rows in `BUY_STARTED` or `BUY_BROADCAST` are never blind-refunded to avoid double-spend. Proven pre-broadcast failures and `SELL_CREDIT_PENDING` rows refund or credit idempotently.

Gear 2 (`SolverBusWsTransport` in `solver-bus-ws.ts`) is the upcoming Phase 2 WebSocket transport (`mode: "solver-bus-ws"`, `wss://solver-relay-v2.chaindefuser.com/ws`). It activates via config swap once a NEAR Confidential Solver Slot is granted, alongside an automated post-`BUY_STARTED` on-chain reconciler and static Rust enclave binary (`solver-rs`).
