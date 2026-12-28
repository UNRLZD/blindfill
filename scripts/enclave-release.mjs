#!/usr/bin/env node
/**
 * Canonical BlindFill Phala Intel TDX Enclave Release, Sync & Zero-Miss Audit Tool.
 *
 * Single source of truth: `deploy/phala/enclave-pin.json`.
 * Narrative docs (README, ARCHITECTURE, SECURITY, LITEPAPER, THREAT_MODEL, docs.unrealized.trade)
 * MUST NOT hardcode rotating composeHash / RTMR3 / GHCR digests — they reference the permanent
 * App ID, Trust Center URL, and `deploy/phala/enclave-pin.json`.
 *
 * Usage:
 *   node scripts/enclave-release.mjs --check [--skip-live]
 *   node scripts/enclave-release.mjs --sync
 *   node scripts/enclave-release.mjs --deploy sha256:<64-hex>
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const BLINDFILL_ROOT = resolve(__dirname, "..");
const PIN_PATH = join(BLINDFILL_ROOT, "deploy/phala/enclave-pin.json");
const PROD_COMPOSE_PATH = join(BLINDFILL_ROOT, "deploy/phala/docker-compose.yml");
const GW_COMPOSE_PATH = join(BLINDFILL_ROOT, "deploy/phala/docker-compose.gateway.yml");

const SIBLING_REPOS = {
  blindfill: BLINDFILL_ROOT,
  bnb: resolve(BLINDFILL_ROOT, "..", "blindfill-bnb"),
  terminal: resolve(BLINDFILL_ROOT, "..", "NEAR trading terminal"),
  beta: resolve(BLINDFILL_ROOT, "..", "blindfill-beta"),
};

const HEX_64_RE = /^[0-9a-f]{64}$/;
const HEX_96_RE = /^[0-9a-f]{96}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

const LIVE_WEB_APPS = [
  { name: "confidential", url: "https://confidential.unrealized.trade" },
  { name: "bnb", url: "https://bnb.unrealized.trade" },
  { name: "admin", url: "https://admin.unrealized.trade/blindfill" },
];

export function readPin(pinPath = PIN_PATH) {
  return JSON.parse(readFileSync(pinPath, "utf8"));
}

export function writePin(pin, pinPath = PIN_PATH) {
  writeFileSync(pinPath, `${JSON.stringify(pin, null, 2)}\n`, "utf8");
}

function replaceConstant(content, pattern, replacement, label) {
  if (!pattern.test(content)) {
    throw new Error(`Pattern not found while syncing ${label}`);
  }
  return content.replace(pattern, replacement);
}

/**
 * Syncs all 5 runtime client files from the canonical pin object.
 * Returns the list of modified file paths.
 */
export function syncRuntimeClients(pin, repos = SIBLING_REPOS) {
  const updated = [];

  // 1. UNRLZD/blindfill — apps/poc/src/api.ts
  const pocApiPath = join(repos.blindfill, "apps/poc/src/api.ts");
  if (existsSync(pocApiPath)) {
    const orig = readFileSync(pocApiPath, "utf8");
    let next = replaceConstant(
      orig,
      /(export const PINNED_TDX_MRTD =\s*")[0-9a-f]{96}(")/,
      `$1${pin.mrtd}$2`,
      "apps/poc/src/api.ts MRTD",
    );
    next = replaceConstant(
      next,
      /(export const PINNED_TDX_COMPOSE_HASH =\s*")[0-9a-f]{64}(")/,
      `$1${pin.composeHash}$2`,
      "apps/poc/src/api.ts composeHash",
    );
    next = replaceConstant(
      next,
      /(export const PINNED_TDX_RTMR3 =\s*")[0-9a-f]{96}(")/,
      `$1${pin.rtmr3}$2`,
      "apps/poc/src/api.ts RTMR3",
    );
    if (next !== orig) {
      writeFileSync(pocApiPath, next, "utf8");
      updated.push(pocApiPath);
    }
  }

  // 2. UNRLZD/blindfill — packages/sdk/bin/blindfill.mjs (CLI)
  const cliPath = join(repos.blindfill, "packages/sdk/bin/blindfill.mjs");
  if (existsSync(cliPath)) {
    const orig = readFileSync(cliPath, "utf8");
    let next = replaceConstant(
      orig,
      /(const PINNED_TDX_MRTD =\s*")[0-9a-f]{96}(")/,
      `$1${pin.mrtd}$2`,
      "packages/sdk/bin/blindfill.mjs MRTD",
    );
    next = replaceConstant(
      next,
      /(const PINNED_TDX_RTMR3 =\s*")[0-9a-f]{96}(")/,
      `$1${pin.rtmr3}$2`,
      "packages/sdk/bin/blindfill.mjs RTMR3",
    );
    next = replaceConstant(
      next,
      /(const PINNED_TDX_COMPOSE_HASH =\s*")[0-9a-f]{64}(")/,
      `$1${pin.composeHash}$2`,
      "packages/sdk/bin/blindfill.mjs composeHash",
    );
    if (next !== orig) {
      writeFileSync(cliPath, next, "utf8");
      updated.push(cliPath);
    }
  }

  // 3. UNRLZD/blindfill-bnb — src/lib/constants.ts (single pin source; src/api.ts re-exports)
  const bnbConstPath = join(repos.bnb, "src/lib/constants.ts");
  if (existsSync(bnbConstPath)) {
    const orig = readFileSync(bnbConstPath, "utf8");
    let next = replaceConstant(
      orig,
      /(export const PINNED_TDX_MRTD =\s*")[0-9a-f]{96}(")/,
      `$1${pin.mrtd}$2`,
      "blindfill-bnb/src/lib/constants.ts MRTD",
    );
    next = replaceConstant(
      next,
      /(export const PINNED_TDX_COMPOSE_HASH =\s*")[0-9a-f]{64}(")/,
      `$1${pin.composeHash}$2`,
      "blindfill-bnb/src/lib/constants.ts composeHash",
    );
    next = replaceConstant(
      next,
      /(export const PINNED_TDX_RTMR3 =\s*")[0-9a-f]{96}(")/,
      `$1${pin.rtmr3}$2`,
      "blindfill-bnb/src/lib/constants.ts RTMR3",
    );
    if (next !== orig) {
      writeFileSync(bnbConstPath, next, "utf8");
      updated.push(bnbConstPath);
    }
  }

  // 4. UNRLZD/terminal — apps/admin/src/blindfill/api.ts
  const adminApiPath = repos.terminal ? join(repos.terminal, "apps/admin/src/blindfill/api.ts") : null;
  if (adminApiPath && existsSync(adminApiPath)) {
    const orig = readFileSync(adminApiPath, "utf8");
    let next = replaceConstant(
      orig,
      /(mrtd:\s*")[0-9a-f]{96}(")/,
      `$1${pin.mrtd}$2`,
      "apps/admin/src/blindfill/api.ts mrtd",
    );
    next = replaceConstant(
      next,
      /(composeHash:\s*")[0-9a-f]{64}(")/,
      `$1${pin.composeHash}$2`,
      "apps/admin/src/blindfill/api.ts composeHash",
    );
    next = replaceConstant(
      next,
      /(rtmr3:\s*")[0-9a-f]{96}(")/,
      `$1${pin.rtmr3}$2`,
      "apps/admin/src/blindfill/api.ts rtmr3",
    );
    if (next !== orig) {
      writeFileSync(adminApiPath, next, "utf8");
      updated.push(adminApiPath);
    }
  }

  // 5. UNRLZD/blindfill-beta — apps/terminal/src/private/report.ts (RELEASE: mrtd, composeHash, rtmr3, updatedAt)
  const betaReportPath = repos.beta ? join(repos.beta, "apps/terminal/src/private/report.ts") : null;
  if (betaReportPath && existsSync(betaReportPath)) {
    const orig = readFileSync(betaReportPath, "utf8");
    let next = replaceConstant(
      orig,
      /(mrtd:\s*")[0-9a-f]{96}(")/,
      `$1${pin.mrtd}$2`,
      "blindfill-beta/apps/terminal/src/private/report.ts mrtd",
    );
    if (/composeHash:\s*"[0-9a-f]{64}"/.test(next)) {
      next = replaceConstant(
        next,
        /(composeHash:\s*")[0-9a-f]{64}(")/,
        `$1${pin.composeHash}$2`,
        "blindfill-beta/apps/terminal/src/private/report.ts composeHash",
      );
    }
    next = replaceConstant(
      next,
      /(rtmr3:\s*")[0-9a-f]{96}(")/,
      `$1${pin.rtmr3}$2`,
      "blindfill-beta/apps/terminal/src/private/report.ts rtmr3",
    );
    if (typeof pin.updatedAt === "string" && pin.updatedAt.trim()) {
      next = replaceConstant(
        next,
        /(updatedAt:\s*")[^"]+(")/,
        `$1${pin.updatedAt.trim()}$2`,
        "blindfill-beta/apps/terminal/src/private/report.ts updatedAt",
      );
    }
    if (next !== orig) {
      writeFileSync(betaReportPath, next, "utf8");
      updated.push(betaReportPath);
    }
  }

  return updated;
}

/**
 * Scans every tracked text file in a git repo for:
 *  - any `blindfill-solver@sha256:<hex>` that doesn't match `pin.ghcrDigest`
 *  - any `composeHash` or `rtmr3` literal in non-test files that doesn't match `pin`
 *  - any hardcoded rotating composeHash/RTMR3/digest inside narrative `.md` / `.mdx` docs
 */
export function scanRepoForDrift(repoPath, pin) {
  if (!existsSync(join(repoPath, ".git"))) return [];
  const findings = [];
  const files = execFileSync("git", ["-C", repoPath, "ls-files"], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean)
    .filter(
      (f) =>
        !/(\.pdf|\.png|\.jpg|\.jpeg|\.webp|\.woff2?|\.ico|\.lock|pnpm-lock\.yaml|package-lock\.json)$/i.test(f) &&
        !/(^|\/)(dist|node_modules)\//.test(f) &&
        !/\.test\.(ts|tsx|js|mjs)$/.test(f) &&
        f !== "scripts/enclave-release.mjs",
    );

  const solverDigestRe = /blindfill-solver@(sha256:[0-9a-f]{64})/g;
  const composeLitRe = /(?:PINNED_TDX_COMPOSE_HASH|composeHash|compose_hash)(?:[^\n]{0,40}?|:\s*["'])([0-9a-f]{64})/gi;
  const rtmr3LitRe = /(?:PINNED_TDX_RTMR3|rtmr3|RTMR3)(?:[^\n]{0,40}?|:\s*["'])([0-9a-f]{96})/gi;

  for (const rel of files) {
    const abs = join(repoPath, rel);
    if (!existsSync(abs)) continue;
    const text = readFileSync(abs, "utf8");
    const isDoc = /\.(md|mdx)$/i.test(rel);

    for (const m of text.matchAll(solverDigestRe)) {
      if (isDoc) {
        findings.push(`${repoPath}/${rel}: rotating GHCR digest hardcoded in doc (${m[1].slice(0, 19)}...) — point to deploy/phala/enclave-pin.json instead`);
      } else if (m[1] !== pin.ghcrDigest) {
        findings.push(`${repoPath}/${rel}: stale GHCR digest ${m[1]} (expected ${pin.ghcrDigest})`);
      }
    }

    for (const m of text.matchAll(composeLitRe)) {
      const hex = m[1].toLowerCase();
      if (isDoc) {
        findings.push(`${repoPath}/${rel}: rotating composeHash hardcoded in doc (${hex.slice(0, 12)}...) — point to deploy/phala/enclave-pin.json instead`);
      } else if (hex !== pin.composeHash.toLowerCase()) {
        findings.push(`${repoPath}/${rel}: stale composeHash ${hex} (expected ${pin.composeHash})`);
      }
    }

    for (const m of text.matchAll(rtmr3LitRe)) {
      const hex = m[1].toLowerCase();
      if (isDoc) {
        findings.push(`${repoPath}/${rel}: rotating RTMR3 hardcoded in doc (${hex.slice(0, 12)}...) — point to deploy/phala/enclave-pin.json instead`);
      } else if (hex !== pin.rtmr3.toLowerCase()) {
        findings.push(`${repoPath}/${rel}: stale RTMR3 ${hex} (expected ${pin.rtmr3})`);
      }
    }
  }
  return findings;
}

async function fetchLiveAttestation(solverUrl) {
  const res = await fetch(`${solverUrl.replace(/\/$/, "")}/v1/attestation`, {
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`GET /v1/attestation failed (${res.status})`);
  return await res.json();
}

function readComposeDigest(composePath) {
  const text = readFileSync(composePath, "utf8");
  const m = text.match(/ghcr\.io\/unrlzd\/blindfill-solver@(sha256:[0-9a-f]{64})/);
  return m ? m[1] : null;
}

async function checkLiveWebApps(pin) {
  const issues = [];
  const prefix = pin.composeHash.slice(0, 12);
  for (const app of LIVE_WEB_APPS) {
    try {
      const htmlRes = await fetch(app.url, { signal: AbortSignal.timeout(12_000) });
      if (!htmlRes.ok) {
        issues.push(`LIVE ${app.name} (${app.url}): HTTP ${htmlRes.status}`);
        continue;
      }
      const html = await htmlRes.text();
      const m = html.match(/assets\/[^"']+\.js/);
      if (!m) {
        issues.push(`LIVE ${app.name}: could not locate JS bundle in HTML`);
        continue;
      }
      const origin = new URL(app.url).origin;
      const jsRes = await fetch(`${origin}/${m[0]}`, { signal: AbortSignal.timeout(15_000) });
      const js = await jsRes.text();
      if (!js.includes(prefix)) {
        issues.push(`LIVE ${app.name} (${origin}/${m[0]}): deployed bundle missing composeHash ${prefix}...`);
      } else {
        console.log(`  OK  live ${app.name.padEnd(13)} bundle contains ${prefix}...`);
      }
    } catch (e) {
      issues.push(`LIVE ${app.name}: ${e.message}`);
    }
  }
  return issues;
}

async function runCheck({ skipLive = false } = {}) {
  const pin = readPin();
  const failures = [];
  const warnings = [];

  if (!HEX_96_RE.test(pin.mrtd)) failures.push(`enclave-pin.json: invalid mrtd`);
  if (!HEX_64_RE.test(pin.composeHash)) failures.push(`enclave-pin.json: invalid composeHash`);
  if (!HEX_96_RE.test(pin.rtmr3)) failures.push(`enclave-pin.json: invalid rtmr3`);
  if (!DIGEST_RE.test(pin.ghcrDigest)) failures.push(`enclave-pin.json: invalid ghcrDigest`);

  // Check docker-compose files match enclave-pin.json
  for (const cp of [PROD_COMPOSE_PATH, GW_COMPOSE_PATH]) {
    const d = readComposeDigest(cp);
    if (d !== pin.ghcrDigest) {
      failures.push(`${cp}: digest ${d} != enclave-pin.json ${pin.ghcrDigest}`);
    }
  }

  // Verify all 5 runtime clients match enclave-pin.json
  const clientChecks = [
    { path: join(SIBLING_REPOS.blindfill, "apps/poc/src/api.ts"), keys: [pin.mrtd, pin.composeHash, pin.rtmr3] },
    { path: join(SIBLING_REPOS.blindfill, "packages/sdk/bin/blindfill.mjs"), keys: [pin.mrtd, pin.composeHash, pin.rtmr3] },
    { path: join(SIBLING_REPOS.bnb, "src/lib/constants.ts"), keys: [pin.mrtd, pin.composeHash, pin.rtmr3] },
    { path: join(SIBLING_REPOS.terminal, "apps/admin/src/blindfill/api.ts"), keys: [pin.mrtd, pin.composeHash, pin.rtmr3] },
    {
      path: join(SIBLING_REPOS.beta, "apps/terminal/src/private/report.ts"),
      keys: [pin.mrtd, pin.rtmr3, ...(typeof pin.updatedAt === "string" && pin.updatedAt.trim() ? [pin.updatedAt.trim()] : [])],
    },
  ];
  for (const c of clientChecks) {
    if (!existsSync(c.path)) {
      warnings.push(`Skipped missing sibling file: ${c.path}`);
      continue;
    }
    const text = readFileSync(c.path, "utf8");
    for (const k of c.keys) {
      if (!text.includes(k)) {
        failures.push(`${c.path}: missing pinned value ${k.slice(0, 12)}...`);
      }
    }
  }

  // Whole-repo drift scan across all checked-out sibling repos
  for (const [name, repoPath] of Object.entries(SIBLING_REPOS)) {
    if (!existsSync(repoPath)) {
      warnings.push(`Sibling repo not found: ${name} (${repoPath})`);
      continue;
    }
    const drift = scanRepoForDrift(repoPath, pin);
    failures.push(...drift);
    if (drift.length === 0) {
      console.log(`  OK  repo ${name.padEnd(13)} zero stale hashes or hardcoded doc pins`);
    }
  }

  if (!skipLive) {
    try {
      const att = await fetchLiveAttestation(pin.solverUrl);
      if (att.mode !== "phase2-intel-tdx" || att.teeVerified !== true) {
        failures.push(`LIVE solver attestation not verified (mode=${att.mode}, teeVerified=${att.teeVerified})`);
      }
      if (att.appId !== pin.appId) failures.push(`LIVE appId ${att.appId} != pin ${pin.appId}`);
      if (att.measurementSha384 !== pin.mrtd) failures.push(`LIVE MRTD mismatch`);
      if (att.composeHash !== pin.composeHash) {
        failures.push(`LIVE composeHash ${att.composeHash} != pin ${pin.composeHash}`);
      }
      if (att.rtmrs?.rtmr3 !== pin.rtmr3) {
        failures.push(`LIVE RTMR3 ${att.rtmrs?.rtmr3} != pin ${pin.rtmr3}`);
      }
      if (
        att.teeVerified === true &&
        att.composeHash === pin.composeHash &&
        att.rtmrs?.rtmr3 === pin.rtmr3
      ) {
        console.log(`  OK  live solver        TDX verified (${pin.composeHash.slice(0, 12)}...)`);
      }
    } catch (e) {
      failures.push(`LIVE solver check failed: ${e.message}`);
    }

    const webIssues = await checkLiveWebApps(pin);
    failures.push(...webIssues);

    // Check npm CLI publish status
    try {
      const localPkg = JSON.parse(readFileSync(join(BLINDFILL_ROOT, "packages/sdk/package.json"), "utf8"));
      const liveNpm = execFileSync("npm", ["view", "@unrlzd/blindfill", "version"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      if (liveNpm !== localPkg.version) {
        warnings.push(
          `npm @unrlzd/blindfill is v${liveNpm}, local packages/sdk is v${localPkg.version} — run: cd packages/sdk && npm publish`,
        );
      } else {
        console.log(`  OK  npm  @unrlzd/blindfill@${liveNpm} matches local SDK`);
      }
    } catch {
      warnings.push("Could not query npm registry for @unrlzd/blindfill version");
    }
  }

  for (const w of warnings) console.warn(`  WARN ${w}`);
  if (failures.length > 0) {
    console.error("\nENCLAVE PIN CHECK FAILED:");
    for (const f of failures) console.error(`  FAIL ${f}`);
    process.exit(1);
  }
  console.log("\nENCLAVE_PIN_CHECK_OK (zero drift across all checked surfaces)");
}

async function runSync() {
  const cur = readPin();
  const att = await fetchLiveAttestation(cur.solverUrl);
  if (att.mode !== "phase2-intel-tdx" || att.teeVerified !== true) {
    throw new Error(`Refusing to sync from unverified enclave (mode=${att.mode}, teeVerified=${att.teeVerified})`);
  }
  const ghcrDigest = readComposeDigest(PROD_COMPOSE_PATH);
  if (!ghcrDigest || !DIGEST_RE.test(ghcrDigest)) {
    throw new Error(`Could not read valid GHCR digest from ${PROD_COMPOSE_PATH}`);
  }
  const nextPin = {
    appId: att.appId,
    solverUrl: cur.solverUrl,
    trustCenterUrl: `https://trust.phala.com/app/${att.appId}`,
    ghcrDigest,
    mrtd: att.measurementSha384,
    composeHash: att.composeHash,
    rtmr3: att.rtmrs?.rtmr3,
    updatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
  if (!HEX_64_RE.test(nextPin.composeHash) || !HEX_96_RE.test(nextPin.rtmr3)) {
    throw new Error("Live attestation missing valid composeHash or rtmr3");
  }
  writePin(nextPin);
  console.log(`Updated ${PIN_PATH}`);
  const changed = syncRuntimeClients(nextPin);
  for (const f of changed) console.log(`Synced ${f}`);
  if (changed.length === 0) console.log("All 5 runtime clients already match live enclave.");
}

async function runDeploy(digest) {
  if (!DIGEST_RE.test(digest)) {
    throw new Error(`Expected immutable GHCR digest sha256:<64-hex>, got: ${digest}`);
  }
  const cur = readPin();
  const fullImage = `ghcr.io/unrlzd/blindfill-solver@${digest}`;
  for (const cp of [PROD_COMPOSE_PATH, GW_COMPOSE_PATH]) {
    const orig = readFileSync(cp, "utf8");
    const next = orig.replace(/ghcr\.io\/unrlzd\/blindfill-solver@sha256:[0-9a-f]{64}/g, fullImage);
    if (next === orig && !orig.includes(fullImage)) {
      throw new Error(`Failed to pin digest in ${cp}`);
    }
    writeFileSync(cp, next, "utf8");
    console.log(`Pinned ${fullImage} in ${cp}`);
  }

  // Strictly compose-only production custom-domain deploy (`docker-compose.yml`, NEVER `-e`)
  execFileSync(
    "npx",
    ["phala", "deploy", "--cvm-id", `app_${cur.appId}`, "-c", PROD_COMPOSE_PATH, "--wait"],
    { cwd: BLINDFILL_ROOT, stdio: "inherit" },
  );

  // Wait for live TLS + new v3 attestation (ensure composeHash actually rotated!)
  for (let i = 0; i < 60; i++) {
    try {
      const att = await fetchLiveAttestation(cur.solverUrl);
      if (att.teeVerified === true && att.composeHash && att.composeHash !== cur.composeHash) {
        await runSync();
        console.log("\nEnclave deployed and synced. Now commit, push, and deploy confidential, bnb, admin, beta, and publish CLI if pin changed.");
        return;
      }
    } catch {
      // Wait for dstack-ingress TLS to come up
    }
    await new Promise((r) => setTimeout(r, 4_000));
  }
  throw new Error("Timed out waiting for live attested solver after Phala deploy");
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const skipLive = args.includes("--skip-live");
  if (args.includes("--check")) {
    await runCheck({ skipLive });
  } else if (args.includes("--sync")) {
    await runSync();
  } else if (args.includes("--deploy")) {
    const idx = args.indexOf("--deploy");
    await runDeploy(args[idx + 1] ?? "");
  } else {
    console.log("Usage:");
    console.log("  node scripts/enclave-release.mjs --check [--skip-live]");
    console.log("  node scripts/enclave-release.mjs --sync");
    console.log("  node scripts/enclave-release.mjs --deploy sha256:<64-hex>");
    process.exit(2);
  }
}
