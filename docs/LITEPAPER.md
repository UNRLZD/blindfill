# BlindFill Protocol

Confidential Multi-Chain Spot Execution Without Resting Custody

Version 2.2 | December 2026 | UNRLZD (`unrealized.trade`)

## Abstract

Public blockchains broadcast every spot trade in real time. Moving funds from an exchange, bridge, or main wallet onto a trading address writes a permanent link to every token bought afterward. Copy-trading bots watch mempools and fresh wallets in milliseconds, front-running follow-on entries, clustering wallets on Bubblemaps, and draining execution edge before a position is filled. Standalone privacy pools fail active spot trading because they trap funds inside small single-chain pools, cannot reach long-tail DEX pools across different blockchains, and force traders to manage gas and bridges by hand on every chain.

BlindFill separates private cash clearing from public DEX execution across two layers. Layer 1 holds user stablecoins inside NEAR Confidential Intents (`intents.far`), NEAR's permissioned private settlement shard operating under SHIELD compliance screening. Layer 1 transfers stay private from public block explorers and chain trackers while remaining observable to the shard committee and, in HTTP transport mode, the 1Click relay. Layer 2 routes spot orders to stateless Fast-Fill Solvers that hold only native chain gas assets and USDC, never long-tail token inventory. Settlement runs in two phases. Layer 1 private payment finalizes first with zero public mainnet trace, then a competing Solver fills the target DEX swap straight into a brand-new, zero-history wallet derived on the user's device.

Because cash clearing sits on NEAR Intents, one private balance reaches any chain NEAR Intents connects (39+ networks across SVM, EVM, NEAR, and other ecosystems as Solvers add chain executors). Resting custody on Solvers is `$0`. Idle cash stays in the user's `intents.far` account (withdrawable directly through NEAR Intents without UNRLZD), and filled tokens settle in device-derived wallets recoverable over public RPCs from a backed-up root seed. A live reference stack runs on mainnet across five networks (BNB Smart Chain `56` covering Four.meme, PancakeSwap V2/V3, and Flap; Solana; Base `8453`; Robinhood Chain `4663`; and NEAR) inside an attested Intel TDX enclave with in-enclave Let's Encrypt ACME TLS (`solver.unrealized.trade`), `$0.000` private clearing fees, `2.95 s` median receiver-visible `intents.far` finality (`2,951 ms`), zero public NEAR transactions, zero BN254 shielded pools, and `@unrlzd/blindfill@0.2.0` (`7.8 KB` gzipped ESM). Public docs live at `https://docs.unrealized.trade/blindfill/`.

## 1. The On-Chain Execution Leakage Problem

Spot trading on public chains carries an information tax that traditional markets never impose. Every funding hop and swap writes a permanent link on-chain.

Moving USDC from an exchange or main wallet onto Solana, Base, Arbitrum, or NEAR creates a public parent-child edge. Analytics tools (Arkham, Nansen, Bubblemaps, Cielo, GMGN) trace those edges automatically and tie fresh wallets back to the funding wallet within seconds. On thin memecoin and long-tail pools, copy-bots watch profitable wallets over RPC websockets and mirror buys inside the same block or the next slot. The trader who found the token pays worse fills on follow-on entries and gets sold into first on exit.

Trading across multiple chains makes the leak worse. Active traders rotate daily across Solana, EVM rollups, and NEAR. Keeping separate gas balances, running bridges by hand, and funding fresh wallets on each chain adds friction and leaks a new link every time a wallet receives gas.

Standalone zero-knowledge mixers and shielded pools fail this workflow for three reasons. First, every isolated privacy contract starts at zero TVL. An empty pool hides nothing until tens of millions of dollars sit idle inside it. Second, zero-knowledge circuits cannot hold or route arbitrary long-tail AMM tokens across different VMs (SVM, EVM, NEAR, Move) without wrapping every token or forcing slow multi-step bridge exits. Third, unscreened pools pull in illicit deposits that taint the entire set, keeping compliant liquidity providers and mainstream wallets away.

| Approach | Liquidity & Privacy Base | Long-Tail DEX Reach | Multi-Chain UX | Resting Custody | Compliance Model |
|---|---|---|---|---|---|
| Public Wallets + DEX Aggregators | None (public graph) | Full | Manual bridging and gas | $0 | Public chain |
| Chain-Specific ZK Pools | Isolated single-chain TVL | Major assets only | Single chain | $0 | Unscreened or ASP-gated |
| Centralized Exchanges | Exchange omnibus ledger | Delayed listings | Single account | 100% custodial | Full KYC |
| BlindFill Protocol | Shared `intents.far` shard + multi-Solver float | Any DEX pool on any supported chain | One private balance across Intents chains | $0 at rest (two-phase in-flight window) | SHIELD + closed-loop HMAC provenance |

BlindFill cuts the public link between a trader's identity, capital base, and cross-chain spot entries. Solvers hold no resting user funds, hold no memecoin inventory, and never ask users to fund an empty privacy pool from scratch.

## 2. Two-Layer Protocol Architecture

BlindFill splits private clearing from public DEX execution across two independent layers joined by a typed transport boundary.

### Layer 1: Compliant Private Settlement (`intents.far` and `PrivacyRail`)

User cash stays inside NEAR Confidential Intents (`intents.far`), NEAR's permissioned private settlement shard operating under SHIELD compliance screening. Accounts sign with `raw_ed25519` keys and write zero public on-chain `add_public_key` transactions. Internal same-asset transfers between two `intents.far` accounts settle with `$0.000` fee and zero public transactions on NEAR mainnet, keeping balances hidden from public block explorers while visible to the shard committee and active transport relay. Public `intents.near` balance reads (`mt_batch_balance_of`) return `["0"]` for both accounts before and after each transfer.

Instead of launching an empty custom privacy contract, BlindFill plugs into `intents.far` through a modular `PrivacyRail` interface. Applications settle inside NEAR Intents' existing private liquidity today, while future chain-native privacy rails can be plugged in without changing client wallets or Solver contracts. One private stablecoin balance reaches every network NEAR Intents connects (39+ chains across EVM, SVM, NEAR, and other ecosystems as Solvers attach chain executors).

### Layer 2: Competitive Stateless Fast-Fill Solvers

Institutional market makers on NEAR Intents quote liquid majors (USDC, ETH, SOL, BNB, NEAR, BTC) that can be hedged on centralized exchanges. They do not connect to long-tail launchpads or thin AMMs (Four.meme, PancakeSwap, Flap, Pump.fun, PumpSwap, Jupiter, Aerodrome, Uniswap v3, Rhea Finance), and they do not take balance-sheet risk on volatile micro-cap tokens.

BlindFill adds a network of stateless Fast-Fill Solvers built specifically for long-tail multi-chain spot fills. Each Solver holds only native working float on its active chains (such as `BNB`, `SOL`, `ETH`, `NEAR`, or another chain gas token) plus `USDC` inside `intents.far`. No long-tail token inventory is held by the Solver. On a buy, the Solver swaps its native float on the target chain's public DEX and sends swap output directly to the trader's fresh wallet `W_i`. On a sell, `W_i` swaps the token back into native gas currency sent to the Solver's float address, and net USDC is credited to the trader's private `intents.far` account.

### Client-Side Deterministic Key Hierarchy

All user private keys are derived locally on the client device from a root secret (`deviceRoot`, 32 bytes recommended, minimum 16 bytes checked by `expandRootSeed`). Domain-separated SHA-512 salts (`SHA512(utf8(domain) || deviceRoot)`) keep Layer 1 private cash accounts separate from Layer 2 per-trade wallets across every VM.

| Key Purpose | Curve & Standard | Domain Salt | Derivation Path |
|---|---|---|---|
| Private `intents.far` Cash Account | Ed25519 (SLIP-0010 hardened) | `blindfill-v2-far-account` | `m/44'/397'/2'/0'/0'` |
| Fresh NEAR Spot Wallet `W_i` | Ed25519 (SLIP-0010 hardened) | `blindfill-v2-fresh-wallets` | `m/44'/397'/1'/0'/i'` |
| Fresh SVM Spot Wallet `W_i` (Solana) | Ed25519 (SLIP-0010 hardened) | `blindfill-v2-fresh-wallets` | `m/44'/501'/i'/0'` |
| Fresh EVM Spot Wallet `W_i` (BNB Chain, Base, Robinhood, L2s) | secp256k1 (BIP-32 / BIP-44) | `blindfill-v2-fresh-wallets` | `m/44'/60'/0'/0/i` |

New chains plug into the same deterministic root by adding their coin-type path. Because every wallet `W_i` derives deterministically from `deviceRoot`, backing up a single root seed (via user mnemonic export or passkey/hardware-backed root storage) recovers every cross-chain position directly from public RPCs without depending on any BlindFill server or database.

## 3. Execution Lifecycle and Cross-VM Mechanics

### 3.1 Cold Private Entry (Two-Phase Protocol)

A cold buy turns private `intents.far` USDC into any token on any supported chain inside a brand-new wallet `W_i` with zero prior on-chain history.

1. Local wallet derivation (`0 ms`). The SDK derives the next unused zero-history wallet `W_i` on the target chain locally on the client device.
2. Quote and float lock (`POST /v1/quote`). The client asks for a quote on `(chain, tokenOut, amountUsdc)` without sending `W_i` yet. The Solver checks target DEX pools (pre-simulating EVM swap routes before payment to reduce post-payment reverts; if a paid fill fails before broadcast, the Solver refunds automatically on `intents.far`), locks native float atomically inside `FloatLedger` for 15 seconds, and returns a single-use `intents.far` deposit address, quoted token output, native cost, and quote ID.
3. Independent client check. Before signing, `BlindFillClient` checks the Solver's quote against a separate price oracle (`maxPriceDeviationBps`) and verifies that the unsigned payment payload matches the exact `depositAddress`, `assetId`, and `amount` (`verifyTransferIntentPayload`). A broken or hostile Solver cannot swap out a destination address or inflate slippage past client bounds.
4. Layer 1 private finality (`POST /v1/fill`). The client signs a `raw_ed25519` transfer intent paying the Solver's single-use `intents.far` deposit address and sends `(quoteId, recipientW, depositAddress, signedPaymentIntent)`. The Solver pins its float lock, waits for strict `intents.far` finality (blocking optimistic double-spend attacks), and writes a transient in-flight obligation (`INTENT_SUBMITTED -> PAID -> BUY_STARTED -> BUY_BROADCAST`).
5. Destination VM fill (`recipient = W_i`). Once Layer 1 payment is final, the Solver runs the public swap from its native float directly into `W_i`. On BNB Smart Chain (`56`), the Solver routes active bonding curves directly through Four.meme `TokenManager2` / `TokenManagerHelper3` and graduated or open-market BEP-20 tokens through PancakeSwap V2/V3 SmartRouter (plus Flap support), bundling refundable `0.00035 BNB` gas dust alongside token delivery so `W_i` can sign local exits with ABI-decoded calldata checks. On SVM chains (Solana), Jupiter Swap v2 (`/swap/v2/quote` + `/swap/v2/build`) creates `W_i`'s Associated Token Account and sends tokens atomically in one versioned transaction, stepping down `maxAccounts` (`40 -> 30 -> 24 direct -> 18 direct`) so serialized packets fit inside Solana's `1,232`-byte MTU. On EVM rollups (Base, Robinhood Chain, and any EVM L1/L2), one `Multicall3.aggregate3Value` call bundles the Relay v3-routed DEX swap (`recipient = W_i`) with native ETH gas dust (`gasDustWei`) so `W_i` can later sign 2 to 3 partial or full sells without another gas transfer. On NEAR, the Solver quotes Rhea V2 DCL and Rhea V1 smartrouter pools in parallel (with Intear fallback, preferring 1-tx Rhea V1 within 50 bps), confirms parallel NEP-145 storage deposits before executing the swap (deferring implicit account initialization where not needed pre-swap), broadcasts with `INCLUDED` wait-until semantics over FastNEAR RPC to avoid RPC timeouts, polls `tx_status` (`NONE`) until final receipt execution succeeds, and delivers tokens directly to `W_i` with hardened ambiguous-broadcast recovery.
6. Provenance write and scrub. Once confirmed on-chain, `HMAC-SHA256(diskSalt, chain:W_i:token) -> deliveredRaw` is written into `FloatLedger` and the transient obligation file is deleted.

Public explorers show one event: a shared BlindFill Solver address swapped native float on a public DEX and delivered tokens to a zero-history wallet `W_i`. No public edge links `W_i` back to the trader's `intents.far` account, deposit wallet, or other positions.

### 3.2 Sponsored Exits and Closed-Loop Provenance

Selling from `W_i` returns private USDC to `intents.far` without forcing users to send gas from a linkable wallet, leaving stranded rent, or writing a public bridge transfer from `W_i` back to their account.

First, the client calls `POST /v1/sell-prepare` with `(chain, tokenIn, amountRaw, walletW, recipientFarId)`. The Solver enforces closed-loop provenance (`FloatLedger.verifyClosedLoopSell`), confirming that `W_i` holds at least `amountRaw` originally delivered by a BlindFill fill, and builds chain-specific unsigned exit transactions.

- On NEAR, `W_i` signs one NEP-366 `DelegateAction` locally (`signNearDelegateAction`). The Solver wraps and relays it, paying 100% of gas (`0 NEAR` spent by `W_i`).
- On Solana, the Solver builds a fee-sponsored versioned swap via Jupiter Swap v2 (`/swap/v2/build`, `taker = W_i`, `payer = Solver`, `nativeDestination = Solver`) fitted inside `1,232` bytes. On full exits, post-swap instructions close `W_i`'s ATA (`CloseAccount`) and sweep Pump.fun or PumpSwap User Volume Accumulators (`close_user_volume_accumulator`). Reclaimed rent returns to the Solver float, leaving `W_i` at `0 SOL` and `0 ATAs`.
- On EVM chains, `W_i` signs EIP-1559 `approve` (when allowance is short) and `swap` transactions straight to the Solver float using its pre-funded `gasDustWei`, with a capped Solver top-up fallback if repeated partial exits burn through dust.

Next, `W_i` signs locally on the client device and sends `POST /v1/sell-submit`. Signed transaction bytes are verified against the prepared quote, broadcast on-chain, and checked for exact native inflow to the Solver float. After deducting actual chain fees plus spread, net USDC is credited to the trader's `intents.far` account via a single-use internal transfer.

When a trader builds one position across multiple buys or Stealth Split tranches (`W_a, W_b, ...`), client-side position grouping (`planMultiWalletSell`) runs partial (`25%`, `50%`, `75%`) or full (`100%`) exits sequentially across wallets with dust-safe rounding.

### 3.3 Stealth Split Anti-Clustering

Cutting the funding link stops direct wallet tracking, yet a large single-block buy on a thin pool still leaves a size signature. `planStealthSplit` splits one buy across `k` fresh wallets (`k` from 2 to 5) using basis-point weights normalized from random odd integers in `[15, 49]` (avoiding flat `50/50` or `33/33/33` splits) and random block-staggered delays (`3.5 s` to `12.0 s` per slice by default).

Stealth Split breaks single-wallet size spikes on Bubblemaps and copy-bot feeds. Because slices routed to one operator still share a Solver funder and a short time window, Stealth Split reaches full strength as multi-user flow and multi-Solver routing scale across competing market makers.

## 4. Solver Economics, Liquidity Scaling, and Automated Rebalancing

A Solver holding memecoins would blow up on the first rug pull. BlindFill Solvers hold zero long-tail token inventory. Every buy turns `intents.far` USDC into native chain gas currency spent on a public DEX. Every sell turns native gas currency received on-chain back into `intents.far` USDC.

The Solver's only inventory exposure is directional float drift. Heavy net buying on one chain drains that chain's native float while private USDC piles up inside `intents.far`.

### Parametric Asynchronous Rebalancing

To keep fills running without artificial session caps or manual treasury refills, each Solver runs an asynchronous `AutoRebalancer` loop governed by five solvency rules.

- Low-watermark refill (`F_c < W_low -> W_target`). Whenever free native float `F_c` on chain `c` drops below watermark `W_low`, private USDC is pulled from `intents.far` and converted to chain `c`'s native asset in bounded chunks `[q_min, q_max]` toward target `W_target` via canonical Intents settlement (`CONFIDENTIAL_INTENTS -> DESTINATION_CHAIN`) or fast L2-to-L2 rebalancing (such as Relay between EVM rollups).
- Sell-side reserve floor (`U_far >= R_sell`). Rebalancing never drains Solver private USDC below reserve `R_sell`, so incoming user sells credit immediately without waiting for cross-chain liquidity.
- Pre-submit price and integrity checks. Before signing a rebalance intent, the quote is checked against an independent live native USD price feed (`outUsd / refUsd >= r_min`) and the echoed `quoteRequest` is verified against the exact destination asset, recipient float address, and amount.
- Crash-safe single-flight state and daily cap (`C_daily`). Before submission, `pendingByChain[c]` (holding `depositAddress`, amount, and pre-balance) is written atomically and the persisted UTC daily cap `C_daily` is incremented. If a process restarts or times out mid-flight, the next sweep checks the existing `depositAddress` before sending any new transfer and applies an extended cooldown if balances fail to rise.
- Fail-closed burst isolation. If simultaneous buy bursts drain one chain faster than cross-chain settlement, `FloatLedger` rejects quotes on that chain before any user funds move (`insufficient solver float`) while every other chain keeps filling.

### Target Multi-Solver Scaling

The protocol is designed to scale horizontally from a single reference operator to an open network of competing market makers without changing client or wallet contracts. At target multi-Solver volume (`$100K` to `$10M+` daily flow), independent Solvers can hold larger native float cushions (`$50K` to `$500K+` per chain) sized to each network's demand, hedge net native delta (`SOL`, `ETH`, `NEAR`) continuously on perpetuals or centralized exchanges, and rebalance asynchronously in larger batches. Competition on the NEAR Intents Solver Bus compresses spreads while distributing public fills across many independent Solver float addresses.

## 5. Security Model, Custody Boundaries, and Threat Analysis

BlindFill separates protocol invariants from hardware rollout phases so integrators can check exact trust boundaries at every stage.

### 5.1 Custody Guarantees and Self-Recovery

Resting custody on any BlindFill Solver is `$0`. Idle USDC stays inside the user's `intents.far` account controlled by the user's local Ed25519 key. Users can withdraw directly through NEAR Intents without UNRLZD. Bought tokens sit in fresh wallets `W_i` controlled only by keys derived on the client device. No BlindFill server holds or generates user private keys.

Self-recovery works with zero BlindFill server dependency as long as the user retains their backed-up `deviceRoot`. Calling `scanDerivedWallets` re-derives `W_0 .. W_N` locally and reads public RPCs across every supported chain. If every UNRLZD server goes offline permanently, users recover 100% of token balances directly on-chain (moving tokens out of `W_i` without a Solver requires supplying chain gas on `W_i` unless pre-funded EVM `gasDustWei` already covers the exit).

Two-phase cross-layer settlement creates a real in-flight execution window (`2-5 s` on EVM rollups and Solana, `~7-10 s` on NEAR due to sequential implicit account setup). On a buy, Layer 1 payment finalizes before the target DEX transaction lands in `W_i`. On a sell, `W_i`'s DEX swap sends native proceeds to the Solver before `intents.far` USDC credits. Active swaps are tracked in an ephemeral crash-safe obligation file (`inflight-obligations.json`) holding transient refund fields (`refundToFarId`, `broadcastTxHash`) strictly during the fill window, and the file is unlinked as soon as the swap clears. No permanent `userFarId <-> W_i` log is ever kept. In the current reference deployment, a crash after `BUY_STARTED` skips blind auto-refund to prevent double-spend and requires operator check of `broadcastTxHash` until an automated post-`BUY_STARTED` on-chain reconciler and bonded Solver Bus settlement ship in Phase 2.

### 5.2 Hardware Isolation and Remote Attestation (Intel TDX)

In full production, BlindFill Solvers run inside reproducible open-source Intel TDX enclaves (`dstack`) with KMS-sealed float keys and zero mapping logs. At startup, the enclave pins its TLS public key hash, `solverFarId`, and canonical chain float addresses inside hardware-signed `report_data = SHA256(tlsPubkeySha256 || solverFarId || canonicalChainAddrs)`.

Clients enforce hardware checks through `BlindFillClient` (`requireTeeAttestation: true`), calling `verifyTdxAttestation` against pinned open-source build measurements (`MRTD`, `RTMR3`, `composeHash`, with optional `RTMR0-2` pinning and full OS event-log and TCB verification published on Phala Trust Center) plus a hardware DCAP `tdxQuoteVerifier`. Neither the hosting provider nor the Solver operator can read live `farAccountId <-> W_i` pairs in RAM or extract Solver float keys without breaking Intel TDX hardware isolation.

### 5.3 Threat Matrix

| Adversary / Vector | Protocol Target (Intel TDX + Multi-Solver Bus) | Reference Deployment (Live Mainnet) | Residual Boundary |
|---|---|---|---|
| Public Chain Trackers (Arkham, GMGN, Cielo, Bubblemaps) | Mitigated. Multiple competing Solver float addresses deliver into fresh 0-history `W_i` with zero public link to deposit history or other tokens. | Mitigated mechanically (`Shared Solver -> Fresh W_i`). Initial single-operator reference float has a small crowd until multi-user and multi-Solver volume scales. | Trackers can tag Solver float addresses as BlindFill Solvers (showing BlindFill was used, not who traded). |
| Timing & Exact-Size Correlation | Pre-funded `intents.far` balance + Stealth Split (2-5 odd-weighted wallets, staggered delays) + concurrent multi-user flow across Solvers. | Pre-funded `intents.far` balance + Stealth Split active on mainnet. | Depositing `$50,000` publicly and buying `$50,000` on a thin pool 4 s later remains correlatable. Traders must pre-fund ahead of execution. |
| Single-Wallet Entry -> Exit Link | Isolated per token (`W_i` buy/sell unlinked from user treasury and other tokens). Stealth Split spreads exits across separate wallets. | Same. | On-chain AMM trades remain public. BlindFill breaks wallet-to-identity linkage rather than running a dark pool. |
| NEAR Private Shard Committee & Transport | Direct Solver Bus WS removes HTTP intermediaries. NEAR's permissioned `intents.far` shard committee + SHIELD remain Layer 1 clearing layer. | Permissioned `intents.far` shard committee + SHIELD and 1Click HTTP relay observe Layer 1 transfers. | Compliant confidentiality relies on NEAR's permissioned shard committee rather than trustless L1 zero-knowledge proofs. |
| Solver Operator / Host Root | Hardware-isolated in reproducible Intel TDX (`dstack`) with KMS key binding, zero mapping logs, and DCAP-verified `report_data`. | Live Phala Cloud Intel TDX enclave (`dstack`, `--no-dev-os`, `--no-public-logs`, pinned GHCR digest). `/v1/attestation` serves live 5,010-byte DCAP Quote v4 (`mode: "phase2-intel-tdx"`, `teeVerified: true`) binding live in-enclave Let's Encrypt TLS SPKI, `solverFarId`, and chain float addresses in `report_data` (full `RTMR0-3`, event log, and TCB status published on Phala Trust Center). Disk `deliveredPositions` keys are HMAC-SHA256 salted. | Hardware-vendor Intel TDX side-channel risks remain standard TEE assumptions. |
| Solver Compromise (Funds) | Enclave-sealed keys. Host root cannot extract float keys without breaking Intel TDX isolation. | Hardware-isolated Intel TDX enclave with bounded working float and active `2-5 s` fill window on EVM/Solana (`~7-10 s` on NEAR). Cannot steal resting user `intents.far` cash or tokens in `W_i`. Static Rust `solver-rs` remains Phase 2. | Destination DEX router bugs remain external smart-contract risk. |
| Compliance & Illicit Co-Mingling | Two-layer enforcement: SHIELD screening at `intents.far` shard boundaries + closed-loop HMAC sell provenance + KYT across bonded Solvers. | SHIELD screening at `intents.far` + closed-loop HMAC sell provenance active. | Compliant confidentiality aligned with Privacy Pools' separating equilibrium, not an unscreened mixer. |
| Network Metadata (IP / RPC) | In-enclave Let's Encrypt ACME TLS (`dstack-ingress:2.8`, `SET_CAA=true`) with SPKI bound in TDX `report_data` (plus hybrid PQ TLS planned), and optional VPN/Tor or RPC proxy routing. | Live custom-domain in-enclave HTTPS at `solver.unrealized.trade` (`dstack-ingress:2.8`, `SET_CAA=true`) with peer TLS SPKI pinned in hardware `report_data` for verifying CLI and native SDK clients (browser `fetch` cannot inspect peer SPKI), zero mapping logs, `/v1/rpc-proxy/:chain` for read-only RPCs, and CLI `--via-proxy` / `HTTPS_PROXY` support. | DNS/CA issuance control remains an operator boundary for browser clients; client IP and SNI reach the hosting/enclave edge unless routed through a VPN or privacy proxy. |

### 5.4 Cryptographic Agility: Zero BN254 and PQAI Security Boundary

Recent pairing-curve cryptanalysis highlights why Groth16 shielded pools built on BN254 (such as Railgun, Hinkal, and Solana Privacy Rings) carry a weaker classical security margin (~100-bit effective security versus 128-bit baselines), Groth16 trusted-setup exposure, and permanent on-chain ciphertext and nullifier archives that cannot be re-encrypted if curve assumptions weaken.

BlindFill's two-layer architecture avoids pairing-based ZK pool lock-in by construction while keeping its residual post-quantum boundaries explicit:

- Zero BN254 and zero shielded-pool archive. Layer 1 confidentiality runs inside NEAR Confidential Intents' private shard and Layer 2 execution runs inside an Intel TDX enclave. No user funds are locked inside a BN254 shielded contract and no permanent encrypted pool state is written to public chains.
- Minimal public key exposure. Layer 1 `intents.far` accounts sign privately without writing a public `add_public_key` transaction on NEAR mainnet. On EVM chains, receiving tokens into a fresh deterministic address (`m/44'/60'/0'/0/i`) exposes only its `keccak256` hash on-chain, keeping the `secp256k1` public key unexposed until first outbound spend (whereas Solana and NEAR implicit addresses encode Ed25519 public keys directly).
- Honest residual post-quantum boundaries today. A cryptographically relevant quantum computer (Shor's algorithm) breaks classical `Ed25519`, `secp256k1`, and Intel TDX DCAP `ECDSA P-256` attestation signatures as well as BN254. In addition, recorded `/v1/fill` TLS traffic carries `recipientW` and the signed payment intent, creating a harvest-now-decrypt-later (HNDL) deanonymization risk under classical TLS key exchange until hybrid post-quantum key exchange (`X25519MLKEM768`) is enforced at the enclave TLS edge. Because Layer 1 sits behind a typed `PrivacyRail` boundary with zero stranded shielded-pool TVL, BlindFill can migrate to post-quantum clearing signatures (such as `ML-DSA-65`) and hybrid PQ TLS as `intents.far`, destination L1s, and `dstack-ingress` enable them.

## 6. Ecosystem Architecture: Confidential Solver Slot and Open SDK

### 6.1 Direct Solver Bus Settlement and Latency Horizon

BlindFill separates Layer 1 clearing behind a typed `SettlementTransport` abstraction. The initial HTTP transport (`OneClickFarTransport`) polls public 1Click endpoints for quotes, intent generation, and settlement finality.

Swapping that module to direct WebSocket Solver Bus transport (`SolverBusWsTransport` over `wss://solver-relay-v2.chaindefuser.com/ws` with `TEE_ENABLED=true` once a NEAR Confidential Solver Slot is granted) leaves `@unrlzd/blindfill`, wallet derivation, and every chain executor unchanged. Direct WebSocket quoting removes multi-roundtrip HTTP quote overhead and drops the Layer 1 settlement leg from HTTP polling (~3 s) toward direct shard finality (`~0.2-0.4 s`). Paired with the destination fills measured in Section 7, projected settlement-to-fill time falls into the `0.76-2.25 s` band (`0.76-0.96 s` Base, `1.65-1.85 s` Robinhood, `2.05-2.25 s` Solana).

### 6.2 NEAR Intents as the Cross-Chain Private Settlement Hub

Every private spot trade routed through BlindFill clears its stablecoin leg on `intents.far`, whether the trader buys on Solana, Base, Robinhood Chain, Arbitrum, or any other network NEAR Intents connects. External retail spot volume turns directly into native NEAR Intents clearing volume without asking traders to leave their preferred chain or hold NEAR for gas.

The protocol, SDK, and reproducible Solver build stay open source under dual MIT / Apache-2.0 licensing. Public code is required for verifiable Intel TDX builds, third-party security audits, and permissionless multi-Solver competition. Long-term value sits in consumer trading distribution (`unrealized.trade` and Confidential Trenches), specialized long-tail VM execution across volatile pools institutional desks avoid, and SDK integration volume.

### 6.3 `@unrlzd/blindfill` Open SDK, Verifier CLI, and Builder Codes

Any trading terminal, mobile wallet, Telegram bot, AI agent, or DEX aggregator can embed private multi-chain execution with one minimal ESM package (`@unrlzd/blindfill@0.2.0`, `7.8 KB` gzipped, `@noble/curves` and `@noble/hashes` as its only runtime dependencies, zero GPL code). The package also bundles a standalone CLI (`npx @unrlzd/blindfill`) that independently verifies the live binary 5,010-byte Intel TDX Quote v4 signature chain to Intel's SGX Root CA and QE report binding, checks pinned `MRTD`, `RTMR3`, `composeHash` (with optional `RTMR0-2` pinning), and live peer TLS SPKI binding in `report_data`, and executes dry-run or live mainnet round-trips. Integrators pay a flat `0.25%` protocol floor and attach an optional Builder Code fee (`builderFeeBps`, capped at `100 bps`) inside signed quotes to earn on private flow while holding zero resting user funds across competing Solvers. Every integration inherits `scanDerivedWallets` directly so downstream apps ship self-recovery by default.

## 7. Reference Implementation, Mainnet Telemetry, and Rollout Status

### 7.1 Live Mainnet Reference Stack and Methodology

To test every protocol assumption against real liquidity instead of simulations, UNRLZD operates a live reference stack (`UNRLZD/blindfill`, multi-chain terminal at `confidential.unrealized.trade`, dedicated BNB Chain terminal at `bnb.unrealized.trade`, public docs at `docs.unrealized.trade/blindfill`) across five mainnets: BNB Smart Chain (chain ID `56`), Solana, Base (chain ID `8453`), Robinhood Chain (chain ID `4663`), and NEAR. The reference SDK (`@unrlzd/blindfill@0.2.0` in `packages/sdk`) compiles to `~8 KB` gzipped and bundles the `npx @unrlzd/blindfill` verifier CLI. The reference Solver (`services/solver`) runs live inside an attested Phala Cloud Intel TDX enclave (`dstack`, App ID `61efc8efa1af05aded750b9ad0f7ca27e4601a3d`, `--no-dev-os`, `--no-public-logs`, public TCB info, pinned GHCR digest) with custom-domain in-enclave Let's Encrypt ACME TLS (`dstack-ingress:2.8`, `SET_CAA=true`) at `https://solver.unrealized.trade`. Its `GET /v1/attestation` route serves a live 5,010-byte Intel TDX DCAP Quote v4 (`mode: "phase2-intel-tdx"`, `teeVerified: true`) binding the live peer TLS SPKI SHA-256, `solverFarId`, and all five chain float addresses into hardware `report_data`, with bounded working float, dual-mode Private Beta + recyclable Demo access, automated rebalancing, and Layer 1 settlement over 1Click HTTP pending direct Solver Bus WebSocket / fast-path activation.

All benchmarks below were collected on live production mainnets on December 9, 2026, using two freshly authenticated `raw_ed25519` `intents.far` accounts and newly derived zero-history wallets `W`. Every on-chain buy and sell transaction was verified independently across two separate public RPC providers per chain (`fastnear` + `drpc` on NEAR, `helius` + `publicnode` on Solana, `publicnode` + `mainnet.base.org` on Base, `rpc.mainnet.chain.robinhood.com` + `publicnode` on Robinhood).

### 7.2 Measured Layer 1 Private Settlement (`intents.far`)

Five live `$1.00 USDC` same-asset internal private transfers (`verifying_contract: "intents.far"`, zero public `add_public_key` transaction):

| Run | Direction | Quote | Payload Gen | Submit Ack | Status `SUCCESS` | Receiver Visible | Fee | Public Mainnet Txs |
|---|---|---|---|---|---|---|---|---|
| 1 | `user -> solver` | 541 ms | 422 ms | 506 ms | 2,859 ms | 2,951 ms | `$0.000` | `0` |
| 2 | `solver -> user` | 608 ms | 398 ms | 582 ms | 2,996 ms | 2,887 ms | `$0.000` | `0` |
| 3 | `user -> solver` | 570 ms | 460 ms | 552 ms | 3,009 ms | 3,039 ms | `$0.000` | `0` |
| 4 | `solver -> user` | 561 ms | 593 ms | 518 ms | 2,873 ms | 2,991 ms | `$0.000` | `0` |
| 5 | `user -> solver` | 550 ms | 430 ms | 553 ms | 2,959 ms | 2,594 ms | `$0.000` | `0` |
| Median | `all` | 561 ms | 430 ms | 552 ms | 2,959 ms | 2,951 ms | `$0.000` | `0` |

Public `intents.near` `mt_batch_balance_of` for both accounts stayed `["0"]` before and after all five transfers. Adding the `2,951 ms` receiver-visible Layer 1 median (`2,959 ms` status `SUCCESS`) to measured EVM and Solana fills gives `3.51 s` (Base), `4.40 s` (Robinhood), and `4.80 s` (Solana) settlement-to-fill time (`+0.99-1.54 s` for HTTP quote, payload generation, and submit ack).

### 7.3 Measured Five-Chain Round-Trips and VM Calibrations

Live small-ticket round-trip fills (cold buy into fresh zero-history `W`, followed by full `100%` exit back to Solver float; December 9, 2026 baseline across Base, Robinhood, Solana, and NEAR, plus December 19, 2026 live mainnet BNB Chain receipts across both Four.meme bonding curves and graduated PancakeSwap pools):

| Chain | Venue & Token | Buy Confirm | Sell Confirm | Round-Trip Chain Fee | Total Net Delta (incl. Spread/Dust) | Ending State of `W` |
|---|---|---|---|---|---|---|
| BNB Chain (`56`) | Four.meme Curve (`BLIQ`) / PancakeSwap (`CAKE`) | `4.62-5.63 s` (end-to-end incl. L1) | `7.73-8.04 s` (end-to-end incl. L1) | `0.00035 BNB` dust (swept on exit) | Curve / DEX spread + BSC gas | `0` tokens, unused dust swept |
| Base (`8453`) | Relay / Uniswap v3 (`NOICE`) | 563 ms | 1,139 ms | `$0.0056` | `$0.0414` | `0` tokens, `$0.013` dust |
| Robinhood (`4663`) | Relay / Uniswap v3 (`CASHCAT`) | 1,450 ms | 2,703 ms | `$0.0193` | `$0.0384` | `0` tokens, `$0.014` dust |
| Solana | Jupiter + PumpSwap (`Token-2022`, Phase 0 Ultra, live Swap v2) | 1,849 ms | 1,828 ms | `$0.0028` (47,226 lamports) | `$0.1250` (incl. DEX spread) | `0` SOL, `0` ATAs |
| NEAR | Rhea Finance (`nene-2250`, pool `8943`) | 7,246 ms | `FINAL` (NEP-366, dRPC 10 s HTTP timeout) | `$0.0410` (0.0144 N incl. init) | `$0.0480` | `0` tokens, `~0.002 NEAR` min balance (`0` gas spent by `W`) |

Live mainnet fills exposed four chain-level limits now built directly into the reference Solver:

- BNB Smart Chain (`56`) curve and router safety: active Four.meme bonding-curve tokens (`TokenManager2` `0x5c952063c7fc8610FFDB798152D69F0B9550762b`) require distinct calldata paths from graduated PancakeSwap V2/V3 pools. The Solver bundles refundable `0.00035 BNB` gas dust on buy and the client locally ABI-decodes every `approve`, `sellToken`, and PancakeSwap router step before signing exits.
- Solana MTU ceiling (`1,232` raw / `1,644` base64 bytes): unconstrained Token-2022 PumpSwap routes reached `1,812` base64 bytes and failed simulation. Automatic `maxAccounts` step-down (`40 -> 30 -> 24 direct -> 18 direct`) with pre-sign byte checks removed oversized failures while keeping ATA and PumpSwap UVA rent reclaim intact (`+1,334,140` lamports returned to float).
- NEAR implicit account creation overhead: creating a fresh implicit wallet requires `0.007115 NEAR` (`account_creation_charge`) + `0.002 NEAR` implicit deposit + `0.00125 NEAR` `storage_deposit` + `~0.0040 NEAR` wrap/swap/NEP-366/unwrap gas = `~0.0144 NEAR` total (`0.01113 NEAR` gas + `0.00325 NEAR` init/storage). Solvers price `~0.015 NEAR` explicitly in NEAR quotes instead of absorbing creation gas.
- EVM multi-tranche gas dust: single-sell gas measured `$0.0028` on Base and `$0.0113` on Robinhood. Bundling calibrated ETH dust (`0.000022 ETH` on Base, `0.000036 ETH` on Robinhood) inside `Multicall3.aggregate3Value` covers 2 to 3 partial sells (`25% / 50% / 75% / 100%`) without a separate funding transaction.

Live rebalancing telemetry also measured `1 s` L2-to-L2 float transfers between Robinhood (`4663`) and Base (`8453`) via Relay (`406-788 ms` quote) and `7-23 s` cross-chain `intents.far USDC -> native` refills via 1Click (`728-970 ms` quote). Subsequent December 11-20 reference Solver upgrades (current live GHCR digest `sha256:155bfdd5...`, `composeHash bce3bb41...`) added full BNB Smart Chain (`56`) Four.meme / PancakeSwap / Flap execution, pre-payment EVM quote simulation, Relay v3 routing, confirmed parallel NEAR storage with deferred implicit init, Rhea V2 DCL + V1 smartrouter with Intear fallback, `INCLUDED` broadcast with `tx_status NONE` receipt polling, dual-mode Private Beta + recyclable Demo access, and hardened ambiguous-broadcast recovery across EVM and NEAR. Figure 4 reflects the December 9, 2026 four-chain latency baseline; December 19 BNB Smart Chain receipts are reported in the table above and Section 8.

### 7.4 Protocol Rollout Phases

| Dimension | Phase 1: Reference Mainnet (Live TDX) | Phase 2: Solver Bus & Full Enclave | Phase 3: Open Multi-Solver Network |
|---|---|---|---|
| Settlement Transport | `1Click` HTTP (`oneclick-far-http`) | Direct Solver Bus WS (`solver-bus-ws`) | Multi-Solver Bus RFQ & auction competition |
| Layer 1 Settlement Leg | 2.95 s median (measured, +0.99-1.54 s HTTP setup) | ~0.2-0.4 s (projected direct WS finality) | ~0.2-0.4 s (parallel Solver quotes) |
| Settlement + Fill (EVM / Sol) | 3.51-4.80 s (sum of measured legs) | 0.76-2.25 s (projected WS + measured chain legs) | Sub-2 s EVM / ~2 s Solana with spread competition |
| Execution Environment | Live Phala Intel TDX (`dstack`, DCAP Quote v4, pinned GHCR digest, in-enclave `dstack-ingress:2.8` ACME TLS) | Static Rust `solver-rs` enclave binary + automated post-`BUY_STARTED` reconciler | Competing attested TDX Solvers (independent operators) |
| Liquidity & Chain Reach | 5 live reference chains (BNB Chain, Solana, Base, Robinhood, NEAR) | Deep native float (`$100K+` target) + PQAI `ML-DSA-65` clearing support as enabled by `intents.far` | Any network NEAR Intents reaches (39+ chains) |

## 8. Verification Artifacts and References

All source code, hardware attestations, tests, and mainnet proofs referenced in this paper are publicly inspectable.

- Live Multi-Chain Terminal & Reference POC: `https://confidential.unrealized.trade` | Dedicated BNB Chain Terminal: `https://bnb.unrealized.trade` | Public Protocol Docs: `https://docs.unrealized.trade/blindfill/`
- Live Attested Intel TDX Enclave (Phala `dstack`): `https://trust.phala.com/app/61efc8efa1af05aded750b9ad0f7ca27e4601a3d`
- Live TDX Attestation Endpoint (`/v1/attestation`): `https://solver.unrealized.trade/v1/attestation`
- Intel TDX Quote v4 `MRTD`: `2a674327c50218dba880066b349b8d559d749ed68dce33fd651c184a877d084b07a9e583767a7ad5da13ed91deec2b70` | `RTMR3`: `3011aa5a0eb8ba476b2bc29291deac7ee1e23ad8c2e842e8a1937d4f277cbadb2566005e3b505ab5ea92098079fdeaaa`
- Live `composeHash`: `bce3bb41f637beced97f9f33f2e59c35f6a73205cf245ded0ff6893af4f6b4ea` | Pinned Reproducible Solver Image (GHCR): `ghcr.io/unrlzd/blindfill-solver@sha256:155bfdd565f8651d047d48a0b507aec53c5da92da571e0331051628e4156620e`
- Independent Binary TDX Verifier & SDK (`@unrlzd/blindfill@0.2.0`): `npx -y @unrlzd/blindfill --code <INVITE_CODE> --dry --json` | Open-Source Repositories (MIT / Apache-2.0): `https://github.com/UNRLZD/blindfill` and `https://github.com/UNRLZD/blindfill-bnb` | Production Terminal: `https://unrealized.trade`
- BNB Chain Four.meme Buy (`BLIQ`, `block 140262889`): `0xe570401af2326cbe92b33851eb21d8fa684d8b0b23d5ffa10c8bfb58aaf5d2ca` | Four.meme 100% Sell (`block 140263055`): `0x925919bd5f5a9317719fd6dfcec639e97dba9f84cec999bedba2e47cbc2d5690`
- BNB Chain PancakeSwap Buy (`CAKE`, `block 140262703`): `0x45c0e8fa637017e4964d568143e3e004d179c50f6dacc1a45d962c5c58b97fc6` | PancakeSwap 100% Sell (`block 140263127`): `0xa35948039d6c57aa2d4cd27c5a58ec8c715657f96e92582dd587b59a9ca8a7d5`
- Solana Buy (`slot 479304613`): `idu7nUoenKQFzTRwZooHJkVvQYZNv3oQdswRbohheQ1JjfwpTw5Tueiox3iMmY9oDc6EGvANb4t66WaZ1GdCxXc`
- Solana Sell + ATA Close (`slot 479304805`): `2xqeRWt1hpdcEu2d8oPNN3ZRXTGTCRDcqwZxzZTSQXEK9dzVXeWe36hCUV3fmPPe399gqDuYsc8Q1dgCjEhvNjFa`
- Base Atomic Multicall3 Buy (`block 68046938`): `0x0b4ff720f5abdb70359dd01e11f34209ea9f9920ebffba9b32a709af836e2d16`
- Robinhood Chain 4663 Buy (`block 133706243`): `0x4e3b05c2932e245715cbd4aa3b0fbdde112100c9abc7a0e32b5b488146409c2f`
- NEAR Buy Swap: `EtaNwMXT6sogtZbcMhbHW8c1jqTTFxXfvYqTRUY5Da2n` | NEAR NEP-366 Gasless Sell: `5Tx1TmmdmcgNbP2w3gk6rb62FK5nCFZjgiZd1fUZ3UFJ`
- Contact: `@UNRLZDtrade` on X | `https://t.me/cudam321`
