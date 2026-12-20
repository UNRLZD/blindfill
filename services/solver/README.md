# `@unrlzd/blindfill-solver`

Fast-Fill Solver HTTP daemon for BlindFill across BNB Smart Chain (56), Solana, Base (8453), Robinhood Chain (4663), and NEAR. The server entry point is [`src/main.ts`](src/main.ts), and environment parsing lives in [`src/config.ts`](src/config.ts).

## Local Build and Run

This service requires Node `>= 22.12` and pnpm `>= 10.26`. From the repository root, build the SDK and solver, run tests, and start the daemon:

```bash
pnpm install
pnpm --filter @unrlzd/blindfill build
pnpm --filter @unrlzd/blindfill-solver build
pnpm --filter @unrlzd/blindfill-solver test
pnpm --filter @unrlzd/blindfill-solver start
```

## Docker

The multi-stage [`Dockerfile`](Dockerfile) builds from the repository root so workspace resolution for `@unrlzd/blindfill` stays locked to `pnpm-lock.yaml`.

```bash
docker build -f services/solver/Dockerfile -t blindfill-solver .
docker run --rm -p 8080:8080 \
  --env-file /path/to/solver.env \
  -v solver_journal:/var/lib/blindfill \
  -e JOURNAL_DIR=/var/lib/blindfill \
  blindfill-solver
```

A production Compose file with Caddy TLS termination is included at [`deploy/hetzner/compose.yml`](../../deploy/hetzner/compose.yml).

## Environment Variables

Do not commit `.env` files or key material. Inject runtime variables through your host secret store or `--env-file`.

### Required at Runtime

| Variable | Role |
| --- | --- |
| `ONECLICK_API_KEY` | 1Click partner JWT (server-side only) |
| `SOLVER_FAR_SEED_HEX` | 32-byte hex Ed25519 private seed for the Solver's `intents.far` account |
| `DEMO_MASTER_SECRET` | HMAC secret for demo session tokens and invite hashing |
| `BLINDFILL_INVITE_CODES` | Comma-separated invite codes accepted by `POST /v1/demo/login` |

### Chain Float Keys

Set keys for the chains you want active. Any chain whose key is omitted stays disabled at startup.

| Variable | Chain | Format |
| --- | --- | --- |
| `NEAR_FLOAT_ACCOUNT_ID` | NEAR | Solver float NEAR account ID |
| `NEAR_FLOAT_PRIVATE_KEY` | NEAR | `ed25519:<base58>` private key |
| `SOL_FLOAT_JSON` | Solana | JSON array of 64 bytes (`[u8; 64]`) |
| `BASE_FLOAT_HEX` | Base (8453) | Hex secp256k1 private key |
| `HOOD_FLOAT_HEX` | Robinhood (4663) | Hex secp256k1 private key |
| `BNB_FLOAT_HEX` | BNB Smart Chain (56) | Hex secp256k1 private key |

### Optional Provider and Operator Secrets

| Variable | Default | Purpose |
| --- | --- | --- |
| `JUPITER_API_KEY` | unset | Jupiter Swap v2 and Tokens v2 API key |
| `RELAY_API_KEY` | unset | Relay `/quote/v3` API key sent via `x-api-key` for Base and Robinhood swaps/rebalance quotes |
| `HELIUS_API_KEY` | unset | Builds default `SOL_RPC_1` when `SOL_RPC_1` is unset |
| `CODEX_API_KEY` | unset | On-demand candle and insight fallback (skipped on boot pre-warm and 4 s SSE ticks) |
| `DEMO_FAUCET_FAR_SEED_HEX` | unset | Optional 32-byte hex Ed25519 seed for one-time per-invite funding |
| `FOUNDER_ADMIN_TOKEN` | unset | Shared secret checked in `x-admin-token` on `POST /v1/demo/pause` |
| `LEDGER_DISK_SALT` | derived from `SOLVER_FAR_SEED_HEX` | Explicit HMAC salt for on-disk `deliveredPositions` keys |

### Server, RPC, and Demo Guard Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | HTTP listen port |
| `HOST` | `0.0.0.0` | HTTP bind address |
| `CORS_ORIGINS` | `https://confidential.unrealized.trade,http://localhost:5173,http://127.0.0.1:5173` | Comma-separated allowed CORS origins |
| `FAR_USDC_ASSET` | `nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1` | `intents.far` USDC asset identifier |
| `SOLVER_SPREAD_BPS` | `25` | Solver spread in basis points |
| `JOURNAL_DIR` | unset | Directory for persistent state (`0700`, files written atomically with mode `0600`) |
| `DEMO_MODE_ONLY` | `true` | Set `"false"` to accept unauthenticated open-mode swaps |
| `DEMO_INITIAL_FUND_USD` | `4` | Initial faucet top-up per invite (bounded by `DEMO_MAX_SESSION_USD`) |
| `DEMO_MAX_SESSION_USD` | `10` | Per-invite faucet budget ceiling in USD |
| `DEMO_MAX_SWAP_USD` | `2` | Per-swap USD cap in demo mode |
| `DEMO_MAX_SWAPS_PER_HOUR` | `30` | Sliding hourly swap limit per invite |
| `CODEX_MAX_CALLS_PER_DAY` | `300` | Daily Codex API call budget |
| `NEAR_RPC_1`, `NEAR_RPC_2` | `https://free.rpc.fastnear.com`, `https://near.drpc.org` | Primary and failover NEAR RPCs |
| `SOL_RPC_1`, `SOL_RPC_2` | Helius or `https://api.mainnet-beta.solana.com`, `https://solana-rpc.publicnode.com` | Primary and failover Solana RPCs |
| `BASE_RPC_1`, `BASE_RPC_2` | `https://base-rpc.publicnode.com`, `https://mainnet.base.org` | Primary and failover Base RPCs |
| `HOOD_RPC_1`, `HOOD_RPC_2` | `https://rpc.mainnet.chain.robinhood.com`, `https://robinhood-rpc.publicnode.com` | Primary and failover Robinhood RPCs |
| `BNB_RPC_1`, `BNB_RPC_2` | `https://bsc-rpc.publicnode.com`, `https://bsc-dataseed.binance.org` | Primary and failover BNB Smart Chain RPCs |
| `BUY_FEE_BPS`, `SELL_FEE_BPS` | `150`, `50` | Private Beta headline Buy (`1.50%`) and Sell (`0.50%`) fees |
| `BETA_DISCOUNT_PCT`, `KOL_SHARE_PCT` | `20`, `30` | Founding Beta discount (`20%`) and KOL revenue share (`30%`) |
| `BETA_INVITE_CODES`, `BETA_MASTER_SECRET` | unset | Private Beta invite seeds and challenge-auth HMAC secret |

### Auto-Rebalancer Settings

When enabled, [`AutoRebalancer`](src/rebalancer/auto-rebalancer.ts) converts collected private USDC inside `intents.far` back into depleted chain floats via 1Click while keeping a USDC reserve for user sell credits.

| Variable | Default | Bounds | Behavior |
| --- | --- | --- | --- |
| `REBALANCE_ENABLED` | `false` | `"true"` or `"1"` | Turns on periodic and post-buy float sweeps |
| `REBALANCE_POLL_MS` | `45000` | `5000..3600000` | Sweep interval in milliseconds |
| `REBALANCE_LOW_WATERMARK_USD` | `14` | `1..10000` | Free chain float threshold that triggers a top-up |
| `REBALANCE_TARGET_USD` | `28` | `1..10000` | Target chain float after top-up |
| `REBALANCE_MIN_CHUNK_USD` | `10` | `1..1000` | Minimum rebalance chunk in USD |
| `REBALANCE_MAX_CHUNK_USD` | `25` | `1..2000` | Maximum rebalance chunk in USD |
| `REBALANCE_MIN_SOLVER_USDC_RESERVE_USD` | `12` | `1..10000` | Minimum private USDC kept in `intents.far` for sell credits |
| `REBALANCE_COOLDOWN_MS` | `180000` | `10000..86400000` | Per-chain cooldown after an attempt finishes |
| `REBALANCE_MAX_DAILY_USD` | `150` | `1..10000` | Persisted UTC daily rebalance spend ceiling |

## Persistent State Files (`JOURNAL_DIR`)

When `JOURNAL_DIR` is configured, the daemon persists four atomic JSON files (`write temp -> fsync -> rename`, mode `0600`).

The obligation journal (`inflight-obligations.json`) tracks active buy and sell obligations, reconciles on boot (`recoverPendingOnBoot`) and every 60 seconds, and unlinks automatically once empty. Ledger state (`ledger-state.json`) stores HMAC-salted `deliveredPositions` plus single-use `consumedQuotes`, `consumedTxHashes`, and `consumedDeposits`. Demo usage (`demo-usage.json`) records per-invite bound `farAccountId`, faucet outlay, and hourly swap timestamps. Rebalancer state (`rebalance-state.json`) persists the UTC daily spend total, per-chain cooldown timestamps, and `pendingByChain` records for timeout or restart reconciliation.

## Health Check (`/healthz`)

`GET /healthz` returns liveness, settlement mode, float balances, and a sanitized rebalancer snapshot with zero user addresses, tx hashes, upstream URLs, or internal thresholds:

```json
{
  "ok": true,
  "paused": false,
  "mode": "oneclick-far-http",
  "solverFarId": "<64-char-hex>",
  "chainAddresses": {
    "near": "<near-account-id>",
    "solana": "<solana-pubkey>",
    "base": "<0x-address>",
    "robinhood": "<0x-address>",
    "bnb": "<0x-address>"
  },
  "floats": {
    "near": { "availableRaw": "0", "reservedRaw": "0", "paused": false },
    "solana": { "availableRaw": "0", "reservedRaw": "0", "paused": false },
    "base": { "availableRaw": "0", "reservedRaw": "0", "paused": false },
    "robinhood": { "availableRaw": "0", "reservedRaw": "0", "paused": false },
    "bnb": { "availableRaw": "0", "reservedRaw": "0", "paused": false }
  },
  "rebalancer": {
    "enabled": false,
    "inFlightChain": null,
    "dailyDay": "2026-12-10",
    "dailyUsedUsd": 0,
    "dailyCapUsd": 150,
    "lastEvents": []
  }
}
```
