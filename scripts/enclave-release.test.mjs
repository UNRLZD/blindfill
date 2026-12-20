import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { scanRepoForDrift, syncRuntimeClients } from "./enclave-release.mjs";

const NEW_PIN = {
  appId: "61efc8efa1af05aded750b9ad0f7ca27e4601a3d",
  ghcrDigest: `sha256:${"a".repeat(64)}`,
  mrtd: "b".repeat(96),
  composeHash: "c".repeat(64),
  rtmr3: "d".repeat(96),
};

test("syncRuntimeClients updates all 4 runtime client files cleanly", () => {
  const root = mkdtempSync(join(tmpdir(), "enclave-sync-test-"));
  try {
    const repos = {
      blindfill: join(root, "blindfill"),
      bnb: join(root, "blindfill-bnb"),
      terminal: join(root, "terminal"),
    };
    mkdirSync(join(repos.blindfill, "apps/poc/src"), { recursive: true });
    mkdirSync(join(repos.blindfill, "packages/sdk/bin"), { recursive: true });
    mkdirSync(join(repos.bnb, "src/lib"), { recursive: true });
    mkdirSync(join(repos.terminal, "apps/admin/src/blindfill"), { recursive: true });

    const old64 = "1".repeat(64);
    const old96 = "2".repeat(96);

    writeFileSync(
      join(repos.blindfill, "apps/poc/src/api.ts"),
      `export const PINNED_TDX_MRTD = "${old96}";\nexport const PINNED_TDX_COMPOSE_HASH = "${old64}";\nexport const PINNED_TDX_RTMR3 = "${old96}";\n`,
    );
    writeFileSync(
      join(repos.blindfill, "packages/sdk/bin/blindfill.mjs"),
      `const PINNED_TDX_MRTD = "${old96}";\nconst PINNED_TDX_RTMR3 = "${old96}";\nconst PINNED_TDX_COMPOSE_HASH = "${old64}";\n`,
    );
    writeFileSync(
      join(repos.bnb, "src/lib/constants.ts"),
      `export const PINNED_TDX_MRTD = "${old96}";\nexport const PINNED_TDX_COMPOSE_HASH = "${old64}";\nexport const PINNED_TDX_RTMR3 = "${old96}";\n`,
    );
    writeFileSync(
      join(repos.terminal, "apps/admin/src/blindfill/api.ts"),
      `export const PINNED_ENCLAVE = {\n  mrtd: "${old96}",\n  composeHash: "${old64}",\n  rtmr3: "${old96}",\n};\n`,
    );

    const changed = syncRuntimeClients(NEW_PIN, repos);
    assert.equal(changed.length, 4);
    for (const file of changed) {
      const text = readFileSync(file, "utf8");
      assert.ok(text.includes(NEW_PIN.mrtd), `missing mrtd in ${file}`);
      assert.ok(text.includes(NEW_PIN.composeHash), `missing composeHash in ${file}`);
      assert.ok(text.includes(NEW_PIN.rtmr3), `missing rtmr3 in ${file}`);
    }
    // Idempotent second run changes 0 files
    assert.equal(syncRuntimeClients(NEW_PIN, repos).length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scanRepoForDrift catches hardcoded doc hashes and stale code hashes", () => {
  const repo = mkdtempSync(join(tmpdir(), "enclave-drift-test-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    writeFileSync(join(repo, "README.md"), `Live composeHash: \`${NEW_PIN.composeHash}\`\n`);
    writeFileSync(join(repo, "stale.ts"), `export const PINNED_TDX_COMPOSE_HASH = "${"9".repeat(64)}";\n`);
    writeFileSync(join(repo, "clean.ts"), `export const PINNED_TDX_COMPOSE_HASH = "${NEW_PIN.composeHash}";\n`);
    execFileSync("git", ["add", "README.md", "stale.ts", "clean.ts"], { cwd: repo });

    const findings = scanRepoForDrift(repo, NEW_PIN);
    assert.equal(findings.length, 2);
    assert.ok(findings.some((f) => f.includes("README.md") && f.includes("hardcoded in doc")));
    assert.ok(findings.some((f) => f.includes("stale.ts") && f.includes("stale composeHash")));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
