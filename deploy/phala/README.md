# Deploying BlindFill Solver on Phala Cloud (`dstack` Intel TDX)

This directory contains the reproducible Phala Cloud (`dstack`) Intel TDX CVM stack for `@unrlzd/blindfill-solver` with in-enclave TLS termination (`dstack-ingress`) and live hardware DCAP attestation bound to:

```text
report_data[0..32] = SHA256(
  utf8(tlsPubkeySha256)
  || utf8(solverFarId)
  || utf8("near:<near>|solana:<sol>|base:<base>|robinhood:<hood>|bnb:<bnb>")
)
```

## Architecture

Two deployment templates are provided:

- **`deploy/phala/docker-compose.yml` (Custom-Domain In-Enclave TLS):** Runs `blindfill-solver` on an internal bridge network (`expose: 8080`, zero public host ports) behind `dstack-ingress` (port `443`, Cloudflare DNS-01 ACME). Mounts `dstack_tls:/etc/dstack-tls:ro` (`TLS_CERT_PATH=/etc/dstack-tls/live/${DOMAIN:-ct-api.unrealized.trade}/fullchain.pem`) so `DstackAttestationProvider` extracts the live leaf cert's DER SPKI SHA-256 and automatically re-quotes on cert renewal (`mtime`/`size`/`inode` cache key).
- **`deploy/phala/docker-compose.gateway.yml` (Phala TEE Gateway `--gateway`):** Single-service stack publishing `8080:8080` to Phala Cloud's built-in TEE Gateway (no `dstack-ingress` or `CF_API_TOKEN` required). `DstackAttestationProvider` binds the enclave's real `app_cert` SPKI SHA-256 from `dstack` `Info` directly into hardware `report_data` (and fails closed if no real cert/SPKI is available).

Both stacks mount `/var/run/dstack.sock:/var/run/dstack.sock` and extract `MRTD`, `RTMR0..3`, and `report_data` directly from the hardware-signed Intel TDX Quote v4 binary first (rejecting unparseable quotes or any `tcb_info.mrtd` mismatch).

## 1. Build & Pin a Reproducible GHCR Image

Push to `main` or manually trigger **Actions -> Build & Push Solver Image (GHCR)** (`.github/workflows/docker.yml`).

The workflow builds `services/solver/Dockerfile` for `linux/amd64`, publishes `ghcr.io/unrlzd/blindfill-solver:sha-<short>` and `:latest`, and prints the immutable digest:

```text
ghcr.io/unrlzd/blindfill-solver@sha256:<64-hex-digest>
```

For production verifiable deployments, replace `ghcr.io/unrlzd/blindfill-solver:latest` in `deploy/phala/docker-compose.yml` with the exact `@sha256:...` digest before deploying to Phala Cloud so anyone can independently verify the image hash and `compose_hash`.

## 2. Configure Encrypted Environment Variables in Phala Cloud

Provision all secrets via Phala Cloud's encrypted CVM env-var mechanism (never commit secrets to `docker-compose.yml`):

| Variable | Required | Purpose |
| --- | --- | --- |
| `ONECLICK_API_KEY` | Yes | 1Click Confidential Intents API key |
| `SOLVER_FAR_SEED_HEX` | Yes | Solver `intents.far` 32-byte seed hex |
| `DEMO_MASTER_SECRET` | Yes | Per-invite HMAC root derivation secret |
| `BLINDFILL_INVITE_CODES` | Yes | Comma-separated invite codes |
| `FOUNDER_ADMIN_TOKEN` | Recommended | Token for `POST /v1/demo/pause` |
| `NEAR_FLOAT_ACCOUNT_ID` / `NEAR_FLOAT_PRIVATE_KEY` | Per-chain | NEAR float account & ed25519 key |
| `SOL_FLOAT_JSON` | Per-chain | Solana float keypair JSON array |
| `BASE_FLOAT_HEX` | Per-chain | Base float EVM private key hex |
| `HOOD_FLOAT_HEX` | Per-chain | Robinhood Chain float EVM private key hex |
| `BNB_FLOAT_HEX` | Per-chain | BNB Smart Chain (BSC) float EVM private key hex |
| `DOMAIN` | For `dstack-ingress` | Custom domain (default `ct-api.unrealized.trade`) |
| `CF_API_TOKEN` | For `dstack-ingress` | Cloudflare API token (`Zone -> DNS -> Edit`) |
| `CF_ZONE_ID` | For `dstack-ingress` | Cloudflare Zone ID for DNS-01 challenge |
| `CERTBOT_EMAIL` | For `dstack-ingress` | Let's Encrypt registration email |
| `TLS_CERT_PATH` | Defaulted | Path to live leaf PEM (`/etc/dstack-tls/live/ct-api.unrealized.trade/fullchain.pem`) |
| `TLS_PUBKEY_SHA256` | Fallback | Optional manual SPKI SHA-256 hex if omitting `dstack-ingress` |

## 3. Deploy & Verify Live Hardware Attestation

1. Create a Phala Cloud CVM using `deploy/phala/docker-compose.yml` with encrypted env vars above.
2. Point DNS `CNAME` / `A` for `ct-api.unrealized.trade` to the Phala CVM gateway per Phala Cloud's custom-domain instructions (`dstack-ingress` automatically solves DNS-01 via Cloudflare).
3. Query the live attestation endpoint:

```bash
curl -sS https://ct-api.unrealized.trade/v1/attestation | jq '{
  mode,
  teeVerified,
  measurementSha384,
  reportDataHex,
  tlsPubkeySha256,
  appId,
  composeHash,
  verificationUrl,
  rtmrs
}'
```

4. Confirm the live TLS certificate served by `ct-api.unrealized.trade` matches `tlsPubkeySha256`:

```bash
openssl s_client -connect ct-api.unrealized.trade:443 -servername ct-api.unrealized.trade </dev/null 2>/dev/null \
  | openssl x509 -pubkey -noout \
  | openssl pkey -pubin -outform der \
  | shasum -a 256
```

5. Inspect `verificationUrl` (`https://trust.phala.com/app/<appId>`) and pass the pinned `measurementSha384` (`MRTD`) plus a DCAP `tdxQuoteVerifier` into `BlindFillClient({ requireTeeAttestation: true, pinnedMeasurements: [<MRTD>], tdxQuoteVerifier })`.

## Local / Non-TEE Behavior

Outside a Phala TDX CVM (when `/var/run/dstack.sock` and `DSTACK_SIMULATOR_ENDPOINT` are absent), `DstackAttestationProvider` gracefully serves `mode: "phase1-non-tee"` (`teeVerified: false`) with zero configuration changes on Hetzner or local developer machines.
