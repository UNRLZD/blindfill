import { createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ExternalPassVerifier } from "./auth/pass-verifier.js";
import { BetaAuthGuard } from "./beta-auth.js";
import { CHAIN_DEFAULTS, loadConfigFromEnv } from "./config.js";
import { DemoGuard } from "./demo-guard.js";
import { EvmExecutor } from "./executors/evm.js";
import { NearExecutor } from "./executors/near.js";
import { warmNativeUsdPrices } from "./executors/price-cache.js";
import { SolanaExecutor } from "./executors/solana.js";
import { AsyncKeyedMutex } from "./fs-atomic.js";
import { FeeLedger } from "./ledger/fee-ledger.js";
import { FloatLedger } from "./ledger/float-ledger.js";
import { AutoRebalancer } from "./rebalancer/auto-rebalancer.js";
import { createSolverServer } from "./server.js";
import { SettlementHealthMonitor } from "./settlement/health-monitor.js";
import { OneClickFarTransport } from "./settlement/oneclick-far.js";
import { DstackAttestationProvider } from "./tee/dstack.js";

function loadOptionalKeysFromCtDir() {
  const ctDir = join(homedir(), ".confidential-trenches");
  const envFile = join(ctDir, "env");
  if (existsSync(envFile)) {
    for (const line of readFileSync(envFile, "utf8").split("\n")) {
      const idx = line.indexOf("=");
      if (idx > 0) {
        const k = line.slice(0, idx).trim();
        const v = line.slice(idx + 1).trim().replace(/^"(.*)"$/, "$1");
        if (!process.env[k] && v) process.env[k] = v;
      }
    }
  }
}

function parseTrustProxyEnv(env: NodeJS.ProcessEnv): boolean {
  const raw = env.BLINDFILL_TRUST_PROXY ?? env.TRUST_PROXY;
  if (raw === undefined) return true;
  const clean = raw.trim().toLowerCase();
  return clean !== "false" && clean !== "0" && clean !== "no";
}

async function main() {
  loadOptionalKeysFromCtDir();
  const { config, secrets } = loadConfigFromEnv(process.env);
  if (!secrets.oneClickApiKey) throw new Error("ONECLICK_API_KEY is required");
  if (!secrets.solverFarSeedHex) throw new Error("SOLVER_FAR_SEED_HEX is required");
  if (!process.env.DEMO_MASTER_SECRET) throw new Error("DEMO_MASTER_SECRET is required at runtime");
  if (!process.env.BLINDFILL_INVITE_CODES) throw new Error("BLINDFILL_INVITE_CODES is required at runtime");

  const settlement = new OneClickFarTransport({
    apiKey: secrets.oneClickApiKey,
    solverSeedHex: secrets.solverFarSeedHex,
    nearRpcUrl: config.nearRpcs[0],
    journalDir: config.journalDir,
  });
  await settlement.recoverPendingOnBoot();

  const demoFaucetTransport = secrets.demoFaucetFarSeedHex
    ? new OneClickFarTransport({
        apiKey: secrets.oneClickApiKey,
        solverSeedHex: secrets.demoFaucetFarSeedHex,
        nearRpcUrl: config.nearRpcs[0],
      })
    : undefined;

  const executors = {
    ...(secrets.nearFloatKey
      ? {
          near: new NearExecutor({
            accountId: secrets.nearFloatKey.accountId,
            privateKey: secrets.nearFloatKey.privateKey,
            rpcs: config.nearRpcs,
          }),
        }
      : {}),
    ...(secrets.solFloatSecret
      ? {
          solana: new SolanaExecutor({
            floatSecret: secrets.solFloatSecret,
            rpcs: config.solRpcs,
            jupApiKey: secrets.jupiterApiKey,
          }),
        }
      : {}),
    ...(secrets.baseFloatHex
      ? {
          base: new EvmExecutor({
            chain: "base",
            chainId: 8453,
            privateKeyHex: secrets.baseFloatHex,
            rpcs: config.baseRpcs,
            dustWei: CHAIN_DEFAULTS.base.gasDustWei!,
            relayApiKey: secrets.relayApiKey,
            enableSyncReceipt: true,
          }),
        }
      : {}),
    ...(secrets.hoodFloatHex
      ? {
          robinhood: new EvmExecutor({
            chain: "robinhood",
            chainId: 4663,
            privateKeyHex: secrets.hoodFloatHex,
            rpcs: config.hoodRpcs,
            dustWei: CHAIN_DEFAULTS.robinhood.gasDustWei!,
            relayApiKey: secrets.relayApiKey,
          }),
        }
      : {}),
    ...(secrets.bnbFloatHex
      ? {
          bnb: new EvmExecutor({
            chain: "bnb",
            chainId: 56,
            privateKeyHex: secrets.bnbFloatHex,
            rpcs: config.bnbRpcs,
            dustWei: CHAIN_DEFAULTS.bnb.gasDustWei!,
            relayApiKey: secrets.relayApiKey,
            enableSyncReceipt: true,
          }),
        }
      : {}),
  };

  // Derive stable HMAC disk salt from permanent solver identity key (or explicit LEDGER_DISK_SALT),
  // NEVER from rotatable DEMO_MASTER_SECRET, so invite secret rotation never orphans open positions.
  const ledgerDiskSalt =
    process.env.LEDGER_DISK_SALT?.trim() ||
    createHmac("sha256", secrets.solverFarSeedHex).update("blindfill-float-ledger-disk-salt").digest("hex");
  const ledger = new FloatLedger({ persistDir: config.journalDir, diskSalt: ledgerDiskSalt });
  const feeLedgerSecret = createHmac("sha256", secrets.solverFarSeedHex)
    .update("blindfill-fee-ledger-hmac-salt")
    .digest("hex");
  const feeLedger = new FeeLedger({ hmacSecret: feeLedgerSecret, journalDir: config.journalDir });
  const demoGuard = new DemoGuard({
    masterSecret: secrets.demoMasterSecret,
    inviteCodes: config.inviteCodes,
    maxBudgetUsd: config.demoMaxSessionUsd,
    maxSwapUsd: config.demoMaxSwapUsd,
    maxSwapsPerHour: config.demoMaxSwapsPerHour,
    portableDemoKeys: config.demoPortableKeys,
    stateDir: config.journalDir,
  });
  const betaMasterSecret =
    process.env.BETA_MASTER_SECRET?.trim() ||
    createHmac("sha256", secrets.solverFarSeedHex).update("blindfill-beta-auth-master-salt").digest("hex");
  const betaAuth = new BetaAuthGuard({
    masterSecret: betaMasterSecret,
    inviteSpecs: config.betaInviteCodes,
    maxSwapUsd: config.betaMaxSwapUsd,
    maxSwapsPerHour: config.betaMaxSwapsPerHour,
    maxAccountsPerMultiCode: config.betaMaxAccountsPerMultiCode,
    persistDebounceMs: 250,
    journalDir: config.journalDir,
  });
  const passVerifier = process.env.OPS_AUTH_PUBKEY_HEX?.trim()
    ? new ExternalPassVerifier(process.env.OPS_AUTH_PUBKEY_HEX)
    : undefined;

  const chainMutex = new AsyncKeyedMutex();
  const autoRebalancer = new AutoRebalancer({
    config: config.rebalance,
    usdcAssetId: config.farUsdcAssetId,
    settlement,
    ledger,
    executors,
    isPaused: () => demoGuard.isPaused() || Boolean(betaAuth?.isPaused()),
    journalDir: config.journalDir,
    jupiterApiKey: secrets.jupiterApiKey,
    chainMutex,
  });

  const settlementHealthMonitor = new SettlementHealthMonitor({
    apiKey: secrets.oneClickApiKey,
    farUsdcAssetId: config.farUsdcAssetId,
    solverFarId: settlement.getSolverFarId(),
  });

  const attestationProvider = new DstackAttestationProvider();
  const { server, refreshFloats } = createSolverServer({
    config,
    oneClickApiKey: secrets.oneClickApiKey,
    jupiterApiKey: secrets.jupiterApiKey,
    relayApiKey: secrets.relayApiKey,
    founderAdminToken: process.env.FOUNDER_ADMIN_TOKEN,
    demoModeOnly: process.env.DEMO_MODE_ONLY !== "false",
    demoInitialFundUsd: Number(process.env.DEMO_INITIAL_FUND_USD ?? "5"),
    settlement,
    demoFaucetTransport,
    ledger,
    feeLedger,
    demoGuard,
    betaAuth,
    passVerifier,
    executors,
    chainMutex,
    autoRebalancer,
    attestationProvider,
    settlementHealthMonitor,
    trustProxy: parseTrustProxyEnv(process.env),
  });

  await Promise.all([refreshFloats(), warmNativeUsdPrices(secrets.jupiterApiKey).catch(() => {})]);
  settlementHealthMonitor.start();
  if (config.rebalance.enabled) {
    autoRebalancer.start();
  }

  const priceWarmTimer = setInterval(() => {
    void warmNativeUsdPrices(secrets.jupiterApiKey).catch(() => {});
  }, 20_000);
  priceWarmTimer.unref();

  const timer = setInterval(() => {
    refreshFloats().catch(() => {});
    settlement.reconcilePending(false).catch(() => {});
  }, 60_000);
  timer.unref();

  server.on("close", () => {
    clearInterval(priceWarmTimer);
    clearInterval(timer);
    betaAuth.flush();
    settlementHealthMonitor.stop();
    autoRebalancer.stop();
  });

  server.listen(config.port, config.host, () => {
    console.log(
      JSON.stringify({
        t: new Date().toISOString(),
        level: 30,
        svc: "blindfill-solver",
        msg: "listening",
        port: config.port,
        solverFarId: settlement.getSolverFarId(),
        chains: Object.keys(executors),
        rebalanceEnabled: config.rebalance.enabled,
        externalPassEnabled: Boolean(passVerifier),
        teeMode: attestationProvider.isAvailable() ? "phase2-intel-tdx" : "phase1-non-tee",
      }),
    );
  });
}

main().catch((e) => {
  console.error(
    JSON.stringify({ t: new Date().toISOString(), level: 60, svc: "blindfill-solver", msg: "fatal", err: (e as Error).message }),
  );
  process.exit(1);
});
