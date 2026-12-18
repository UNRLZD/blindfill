import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyTdxAttestation, type AttestationReport, type ChainId } from "@unrlzd/blindfill";
import { describe, expect, it } from "vitest";
import { loadConfigFromEnv } from "../config.js";
import { DemoGuard } from "../demo-guard.js";
import { FloatLedger } from "../ledger/float-ledger.js";
import { createSolverServer } from "../server.js";
import {
  DstackAttestationProvider,
  computeReportDataHex,
  extractSpkiSha256FromPem,
  parseTdxQuoteV4,
  type DstackClientLike,
} from "./dstack.js";

const SAMPLE_SOLVER_FAR_ID = "a".repeat(64);
const SAMPLE_CHAIN_ADDRESSES: Readonly<Record<ChainId, string>> = {
  near: "87ea8fb0343f98d7ef9bd08bcd4e241c8b15821b46a91788b24c5f3ea12a6b6c",
  solana: "GLWAiWU726MQPCFGwZjFFGT2qADL39Wj2LJh6sSyBt6u",
  base: "0x02151d84EF543e4EcEF117a1a17A7Eaa9b424f52",
  robinhood: "0x9D5c87e2Ea18F5F2C7Cf509FDced53DE5536AD77",
  bnb: "0x02151d84EF543e4EcEF117a1a17A7Eaa9b424f52",
};

function generateSelfSignedCertPem(dir: string, cn: string): { certPem: string; expectedSpkiSha256: string } {
  const keyPath = join(dir, `${cn}.key`);
  const certPath = join(dir, `${cn}.pem`);
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      `/CN=${cn}`,
    ],
    { stdio: "pipe" },
  );
  const certPem = readFileSync(certPath, "utf8");
  const pubPem = execFileSync("openssl", ["x509", "-in", certPath, "-pubkey", "-noout"], { stdio: "pipe" });
  const spkiDer = execFileSync("openssl", ["pkey", "-pubin", "-outform", "der"], { input: pubPem, stdio: "pipe" });
  const expectedSpkiSha256 = createHash("sha256").update(spkiDer).digest("hex");
  return { certPem, expectedSpkiSha256 };
}

function buildMockTdxQuoteV4Hex(opts: {
  readonly mrtdHex: string;
  readonly rtmrs?: readonly [string, string, string, string];
  readonly reportData: Buffer;
}): string {
  const buf = Buffer.alloc(680, 0);
  // Header: version=4, att_key_type=2 (ECDSA P-256), tee_type=0x00000081 (Intel TDX)
  buf.writeUInt16LE(4, 0);
  buf.writeUInt16LE(2, 2);
  buf.writeUInt32LE(0x00000081, 4);
  // TD Report Body offsets: mrtd=[184..232], rtmr0..3=[376..568], report_data=[568..632]
  Buffer.from(opts.mrtdHex, "hex").copy(buf, 184, 0, 48);
  const rtmrs = opts.rtmrs ?? ["11".repeat(48), "22".repeat(48), "33".repeat(48), "44".repeat(48)];
  for (let i = 0; i < 4; i++) {
    Buffer.from(rtmrs[i]!, "hex").copy(buf, 376 + i * 48, 0, 48);
  }
  opts.reportData.copy(buf, 568, 0, Math.min(64, opts.reportData.length));
  return buf.toString("hex");
}

function createTestServerWithProvider(provider: DstackAttestationProvider) {
  const { config } = loadConfigFromEnv({ BLINDFILL_INVITE_CODES: "demo-tdx" });
  return createSolverServer({
    config,
    oneClickApiKey: "fake",
    demoModeOnly: true,
    settlement: {
      mode: "oneclick-far-http",
      getSolverFarId: () => SAMPLE_SOLVER_FAR_ID,
      submitUserPayment: async () => ({ intentId: "i1", ackMs: 10 }),
      waitForFinality: async () => ({ intentId: "i1", status: "SUCCESS", settlementMs: 10, amountIn: "1", amountOut: "1" }),
      creditUserPrivateBalance: async () => ({ intentId: "c1", status: "SUCCESS", settlementMs: 10, amountIn: "1", amountOut: "1" }),
    },
    ledger: new FloatLedger(),
    demoGuard: new DemoGuard({ masterSecret: "s", inviteCodes: config.inviteCodes }),
    executors: {},
    attestationProvider: provider,
  });
}

describe("Phala dstack Intel TDX attestation provider", () => {
  it("extracts exact DER SPKI SHA-256 from single PEM and fullchain PEM certificates", () => {
    const dir = mkdtempSync(join(tmpdir(), "bf-tdx-cert-"));
    try {
      const leaf = generateSelfSignedCertPem(dir, "ct-api.unrealized.trade");
      const ca = generateSelfSignedCertPem(dir, "ca.unrealized.trade");

      expect(extractSpkiSha256FromPem(leaf.certPem)).toBe(leaf.expectedSpkiSha256);
      // Fullchain PEM (leaf followed by intermediate/root CA) must hash the LEAF public key
      expect(extractSpkiSha256FromPem(`${leaf.certPem}\n${ca.certPem}`)).toBe(leaf.expectedSpkiSha256);
      expect(leaf.expectedSpkiSha256).not.toBe(ca.expectedSpkiSha256);
      expect(() => extractSpkiSha256FromPem("   ")).toThrow(/Empty/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("produces a live TDX Quote v4 AttestationReport that passes @unrlzd/blindfill verifyTdxAttestation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bf-tdx-quote-"));
    try {
      const leaf = generateSelfSignedCertPem(dir, "ct-api.unrealized.trade");
      const certPath = join(dir, "fullchain.pem");
      writeFileSync(certPath, leaf.certPem, "utf8");

      const expectedMrtd = "ab".repeat(48);
      const expectedAppId = "f00d1234567890abcdef1234567890abcdef1234";
      const expectedComposeHash = "cd".repeat(32);
      const rtmrs: [string, string, string, string] = [
        "10".repeat(48),
        "20".repeat(48),
        "30".repeat(48),
        "40".repeat(48),
      ];

      let seenReportDataBytes: Buffer | null = null;
      const mockClient: DstackClientLike = {
        async getQuote(reportData) {
          const bytes = Buffer.isBuffer(reportData) ? reportData : Buffer.from(reportData);
          seenReportDataBytes = bytes;
          const quoteHex = buildMockTdxQuoteV4Hex({ mrtdHex: expectedMrtd, rtmrs, reportData: bytes });
          return {
            quote: `0x${quoteHex}`,
            event_log: "[]",
            report_data: `0x${bytes.toString("hex").padEnd(128, "0")}`,
          };
        },
        async info() {
          return {
            app_id: expectedAppId,
            compose_hash: expectedComposeHash,
            // Exercise JSON-string tcb_info parsing
            tcb_info: JSON.stringify({
              mrtd: expectedMrtd,
              compose_hash: expectedComposeHash,
              rtmr0: rtmrs[0],
              rtmr1: rtmrs[1],
              rtmr2: rtmrs[2],
              rtmr3: rtmrs[3],
            }),
          };
        },
      };

      const provider = new DstackAttestationProvider({
        client: mockClient,
        tlsCertPath: certPath,
        env: {},
      });

      const report = await provider.getAttestation({
        solverFarId: SAMPLE_SOLVER_FAR_ID,
        chainAddresses: SAMPLE_CHAIN_ADDRESSES,
      });

      const expectedDigest32 = computeReportDataHex(
        leaf.expectedSpkiSha256,
        SAMPLE_SOLVER_FAR_ID,
        SAMPLE_CHAIN_ADDRESSES,
      );
      expect(seenReportDataBytes).toEqual(Buffer.from(expectedDigest32, "hex"));
      expect(report.mode).toBe("phase2-intel-tdx");
      expect(report.teeVerified).toBe(true);
      expect(report.measurementSha384).toBe(expectedMrtd);
      expect(report.tlsPubkeySha256).toBe(leaf.expectedSpkiSha256);
      expect(report.reportDataHex).toBe(`${expectedDigest32}${"0".repeat(64)}`);
      expect(report.rawQuoteHex).toMatch(/^[0-9a-f]{1360}$/);
      expect(report.appId).toBe(expectedAppId);
      expect(report.composeHash).toBe(expectedComposeHash);
      expect(report.verificationUrl).toBe(`https://trust.phala.com/app/${expectedAppId}`);
      expect(report.rtmrs).toEqual({
        rtmr0: rtmrs[0],
        rtmr1: rtmrs[1],
        rtmr2: rtmrs[2],
        rtmr3: rtmrs[3],
      });

      // Must pass real SDK verifier with pinned MRTD and reject wrong MRTD
      expect(verifyTdxAttestation(report, [expectedMrtd])).toEqual({ ok: true });
      expect(verifyTdxAttestation(report, ["ff".repeat(48)]).ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("extracts MRTD and RTMR0..3 from signed Quote v4 FIRST and throws if tcb_info.mrtd disagrees", async () => {
    const signedMrtd = "9e".repeat(48);
    const signedRtmrs: [string, string, string, string] = [
      "a1".repeat(48),
      "b2".repeat(48),
      "c3".repeat(48),
      "d4".repeat(48),
    ];
    const tlsHash = "55".repeat(32);

    // 1. Even if unsigned tcb_info omits mrtd or carries different rtmr values, signed Quote v4 wins
    const quoteFirstClient: DstackClientLike = {
      async getQuote(reportData) {
        const bytes = Buffer.isBuffer(reportData) ? reportData : Buffer.from(reportData);
        return { quote: buildMockTdxQuoteV4Hex({ mrtdHex: signedMrtd, rtmrs: signedRtmrs, reportData: bytes }) };
      },
      async info() {
        return {
          app_id: "1234abcd",
          tcb_info: {
            mrtd: null,
            rtmr0: "ff".repeat(48),
            compose_hash: "ee".repeat(32),
          },
        };
      },
    };

    const provider1 = new DstackAttestationProvider({
      client: quoteFirstClient,
      tlsPubkeySha256: tlsHash,
      env: {},
    });

    const report = await provider1.getAttestation({
      solverFarId: SAMPLE_SOLVER_FAR_ID,
      chainAddresses: SAMPLE_CHAIN_ADDRESSES,
    });
    expect(report.measurementSha384).toBe(signedMrtd);
    expect(report.rtmrs).toEqual({
      rtmr0: signedRtmrs[0],
      rtmr1: signedRtmrs[1],
      rtmr2: signedRtmrs[2],
      rtmr3: signedRtmrs[3],
    });
    expect(verifyTdxAttestation(report, [signedMrtd])).toEqual({ ok: true });

    const parsed = parseTdxQuoteV4(report.rawQuoteHex!);
    expect(parsed?.mrtd).toBe(signedMrtd);
    expect(parsed?.version).toBe(4);
    expect(parsed?.teeType).toBe(0x81);

    // 2. If unsigned tcb_info.mrtd is present and disagrees with signed Quote v4 mrtd -> fail closed!
    const mismatchClient: DstackClientLike = {
      async getQuote(reportData) {
        const bytes = Buffer.isBuffer(reportData) ? reportData : Buffer.from(reportData);
        return { quote: buildMockTdxQuoteV4Hex({ mrtdHex: signedMrtd, reportData: bytes }) };
      },
      async info() {
        return {
          app_id: "1234abcd",
          tcb_info: { mrtd: "00".repeat(48) },
        };
      },
    };
    const provider2 = new DstackAttestationProvider({
      client: mismatchClient,
      tlsPubkeySha256: tlsHash,
      env: {},
    });
    await expect(
      provider2.getAttestation({
        solverFarId: SAMPLE_SOLVER_FAR_ID,
        chainAddresses: SAMPLE_CHAIN_ADDRESSES,
      }),
    ).rejects.toThrow(/disagrees with signed quote MRTD/);
  });

  it("fails closed on unparseable, truncated, or non-TDX quotes", async () => {
    const tlsHash = "55".repeat(32);
    const badQuotes = [
      "",
      "deadbeef", // truncated
      "zz".repeat(400), // invalid hex
      // Valid length but SGX tee_type (0x00) instead of Intel TDX (0x81)
      (() => {
        const b = Buffer.alloc(680, 0);
        b.writeUInt16LE(4, 0);
        b.writeUInt32LE(0x00000000, 4);
        return b.toString("hex");
      })(),
    ];

    for (const badQuote of badQuotes) {
      const provider = new DstackAttestationProvider({
        client: {
          async getQuote() {
            return { quote: badQuote };
          },
          async info() {
            return { app_id: "1234", tcb_info: { mrtd: "aa".repeat(48) } };
          },
        },
        tlsPubkeySha256: tlsHash,
        env: {},
      });
      await expect(
        provider.getAttestation({
          solverFarId: SAMPLE_SOLVER_FAR_ID,
          chainAddresses: SAMPLE_CHAIN_ADDRESSES,
        }),
      ).rejects.toThrow(/Unparseable or unsupported Intel TDX quote/);
    }
  });

  it("refuses teeVerified: true when no TLS cert, env SPKI, or valid enclave app_cert exists, and binds app_cert in Phala TEE Gateway mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bf-tdx-appcert-"));
    try {
      const expectedMrtd = "66".repeat(48);

      // 1. No TLS_CERT_PATH, no TLS_PUBKEY_SHA256, and no app_cert -> MUST fail closed (never forge synthetic hash!)
      const noCertProvider = new DstackAttestationProvider({
        client: {
          async getQuote(reportData) {
            const bytes = Buffer.isBuffer(reportData) ? reportData : Buffer.from(reportData);
            return { quote: buildMockTdxQuoteV4Hex({ mrtdHex: expectedMrtd, reportData: bytes }) };
          },
          async info() {
            return { app_id: "cafe0123", tcb_info: { mrtd: expectedMrtd } };
          },
        },
        env: {},
      });
      await expect(
        noCertProvider.getAttestation({
          solverFarId: SAMPLE_SOLVER_FAR_ID,
          chainAddresses: SAMPLE_CHAIN_ADDRESSES,
        }),
      ).rejects.toThrow(/Cannot verify TDX TLS binding/);

      // 2. With valid dstack info().app_cert PEM (Phala TEE Gateway mode) -> binds real app_cert SPKI honestly
      const enclaveCert = generateSelfSignedCertPem(dir, "enclave-app.phala.network");
      const gatewayProvider = new DstackAttestationProvider({
        client: {
          async getQuote(reportData) {
            const bytes = Buffer.isBuffer(reportData) ? reportData : Buffer.from(reportData);
            return { quote: buildMockTdxQuoteV4Hex({ mrtdHex: expectedMrtd, reportData: bytes }) };
          },
          async info() {
            return {
              app_id: "cafe0123",
              app_cert: enclaveCert.certPem,
              tcb_info: { mrtd: expectedMrtd, compose_hash: "88".repeat(32) },
            };
          },
        },
        env: {},
      });

      const report = await gatewayProvider.getAttestation({
        solverFarId: SAMPLE_SOLVER_FAR_ID,
        chainAddresses: SAMPLE_CHAIN_ADDRESSES,
      });
      expect(report.mode).toBe("phase2-intel-tdx");
      expect(report.teeVerified).toBe(true);
      expect(report.tlsPubkeySha256).toBe(enclaveCert.expectedSpkiSha256);
      expect(report.disclosure).toBe(
        "Attested Intel TDX enclave (Phala dstack); enclave app_cert bound in hardware report_data behind Phala TEE Gateway; zero mapping logs between userFarId and W.",
      );
      expect(verifyTdxAttestation(report, [expectedMrtd])).toEqual({ ok: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gracefully falls back to honest phase1-non-tee when dstack socket is absent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bf-tdx-nosock-"));
    try {
      const provider = new DstackAttestationProvider({
        socketPath: join(dir, "missing-dstack.sock"),
        env: {},
      });
      expect(provider.isAvailable()).toBe(false);

      const report = await provider.getAttestation({
        solverFarId: SAMPLE_SOLVER_FAR_ID,
        chainAddresses: SAMPLE_CHAIN_ADDRESSES,
      });
      expect(report.mode).toBe("phase1-non-tee");
      expect(report.teeVerified).toBe(false);
      expect(report.measurementSha384).toBeNull();
      expect(report.reportDataHex).toBeNull();
      expect(report.tlsPubkeySha256).toBeNull();
      expect(report.solverFarId).toBe(SAMPLE_SOLVER_FAR_ID);
      expect(report.chainAddresses).toEqual(SAMPLE_CHAIN_ADDRESSES);
      expect(verifyTdxAttestation(report, ["ab".repeat(48)]).ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("caches quotes within TTL, invalidates immediately on TLS cert mount or rotation, and re-quotes after TTL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bf-tdx-rotate-"));
    try {
      const appCert = generateSelfSignedCertPem(dir, "enclave-boot.phala.network");
      const certA = generateSelfSignedCertPem(dir, "cert-a.unrealized.trade");
      const certB = generateSelfSignedCertPem(dir, "cert-b.unrealized.trade");
      const certPath = join(dir, "fullchain.pem");
      const expectedMrtd = "77".repeat(48);

      let nowMs = 1_750_000_000_000;
      let quoteCalls = 0;

      const mockClient: DstackClientLike = {
        async getQuote(reportData) {
          quoteCalls += 1;
          const bytes = Buffer.isBuffer(reportData) ? reportData : Buffer.from(reportData);
          return { quote: buildMockTdxQuoteV4Hex({ mrtdHex: expectedMrtd, reportData: bytes }) };
        },
        async info() {
          return {
            app_id: "cafe0123456789abcdef0123456789abcdef0123",
            app_cert: appCert.certPem,
            tcb_info: { mrtd: expectedMrtd, compose_hash: "88".repeat(32) },
          };
        },
      };

      const provider = new DstackAttestationProvider({
        client: mockClient,
        tlsCertPath: certPath,
        cacheTtlMs: 300_000,
        env: {},
        now: () => nowMs,
      });

      // 1. Before dstack-ingress finishes issuing cert: binds real enclave app_cert
      const reportBoot = await provider.getAttestation({
        solverFarId: SAMPLE_SOLVER_FAR_ID,
        chainAddresses: SAMPLE_CHAIN_ADDRESSES,
      });
      expect(quoteCalls).toBe(1);
      expect(reportBoot.tlsPubkeySha256).toBe(appCert.expectedSpkiSha256);
      expect(reportBoot.disclosure).toMatch(/enclave app_cert bound/);
      expect(verifyTdxAttestation(reportBoot, [expectedMrtd])).toEqual({ ok: true });

      // 2. Cert A appears on disk -> cache invalidates immediately and binds to cert A SPKI
      writeFileSync(certPath, certA.certPem, "utf8");
      const reportA1 = await provider.getAttestation({
        solverFarId: SAMPLE_SOLVER_FAR_ID,
        chainAddresses: SAMPLE_CHAIN_ADDRESSES,
      });
      expect(quoteCalls).toBe(2);
      expect(reportA1.tlsPubkeySha256).toBe(certA.expectedSpkiSha256);
      expect(reportA1.disclosure).toMatch(/live TLS SPKI cert-bound/);
      expect(verifyTdxAttestation(reportA1, [expectedMrtd])).toEqual({ ok: true });

      // 3. Repeated call within 5-minute TTL hits cache (no extra dstack RPC)
      nowMs += 60_000;
      const reportA2 = await provider.getAttestation({
        solverFarId: SAMPLE_SOLVER_FAR_ID,
        chainAddresses: SAMPLE_CHAIN_ADDRESSES,
      });
      expect(quoteCalls).toBe(2);
      expect(reportA2).toEqual(reportA1);

      // 4. Cert rotation replaces fullchain.pem with cert B & new mtime -> immediately re-quotes
      writeFileSync(certPath, certB.certPem, "utf8");
      const futureSec = Math.floor(Date.now() / 1000) + 120;
      utimesSync(certPath, futureSec, futureSec);

      const reportB = await provider.getAttestation({
        solverFarId: SAMPLE_SOLVER_FAR_ID,
        chainAddresses: SAMPLE_CHAIN_ADDRESSES,
      });
      expect(quoteCalls).toBe(3);
      expect(reportB.tlsPubkeySha256).toBe(certB.expectedSpkiSha256);
      expect(reportB.reportDataHex).not.toBe(reportA1.reportDataHex);
      expect(verifyTdxAttestation(reportB, [expectedMrtd])).toEqual({ ok: true });

      // 5. After 5-minute TTL expires -> re-quotes cleanly
      nowMs += 300_001;
      await provider.getAttestation({
        solverFarId: SAMPLE_SOLVER_FAR_ID,
        chainAddresses: SAMPLE_CHAIN_ADDRESSES,
      });
      expect(quoteCalls).toBe(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("busts cache and follows Certbot symlinks when /etc/letsencrypt/live/<domain>/fullchain.pem transitions missing -> symlinked fullchain -> renewed symlink", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bf-tdx-certbot-"));
    try {
      const domain = "solver.unrealized.trade";
      const archiveDir = join(dir, "archive", domain);
      const liveDir = join(dir, "live", domain);
      const liveFullchain = join(liveDir, "fullchain.pem");

      const appCert = generateSelfSignedCertPem(dir, "enclave-boot.phala.network");
      const intermediateCa = generateSelfSignedCertPem(dir, "le-intermediate.example");
      const leafV1 = generateSelfSignedCertPem(dir, `${domain}-v1`);
      const leafV2 = generateSelfSignedCertPem(dir, `${domain}-v2`);
      const expectedMrtd = "91".repeat(48);

      let nowMs = 1_760_000_000_000;
      let quoteCalls = 0;

      const mockClient: DstackClientLike = {
        async getQuote(reportData) {
          quoteCalls += 1;
          const bytes = Buffer.isBuffer(reportData) ? reportData : Buffer.from(reportData);
          return { quote: buildMockTdxQuoteV4Hex({ mrtdHex: expectedMrtd, reportData: bytes }) };
        },
        async info() {
          return {
            app_id: "61efc8efa1af05aded750b9ad0f7ca27e4601a3d",
            app_cert: appCert.certPem,
            tcb_info: { mrtd: expectedMrtd, compose_hash: "aa".repeat(32) },
          };
        },
      };

      const provider = new DstackAttestationProvider({
        client: mockClient,
        tlsCertPath: liveFullchain,
        cacheTtlMs: 300_000,
        env: {},
        now: () => nowMs,
      });

      // 1. At startup, Certbot has not yet issued the cert (live path does not exist)
      const bootReport = await provider.getAttestation({
        solverFarId: SAMPLE_SOLVER_FAR_ID,
        chainAddresses: SAMPLE_CHAIN_ADDRESSES,
      });
      expect(quoteCalls).toBe(1);
      expect(bootReport.tlsPubkeySha256).toBe(appCert.expectedSpkiSha256);
      expect(bootReport.disclosure).toMatch(/enclave app_cert bound/);

      // Repeated call within TTL while still missing hits cache
      nowMs += 5_000;
      await provider.getAttestation({
        solverFarId: SAMPLE_SOLVER_FAR_ID,
        chainAddresses: SAMPLE_CHAIN_ADDRESSES,
      });
      expect(quoteCalls).toBe(1);

      // 2. Certbot completes DNS-01 and creates archive/fullchain1.pem + relative symlink live/fullchain.pem
      mkdirSync(archiveDir, { recursive: true });
      mkdirSync(liveDir, { recursive: true });
      writeFileSync(join(archiveDir, "fullchain1.pem"), `${leafV1.certPem}\n${intermediateCa.certPem}`, "utf8");
      symlinkSync(`../../archive/${domain}/fullchain1.pem`, liveFullchain);

      // Within TTL: statSync follows the symlink, cacheKey changes from "missing" -> target stat signature, re-quotes immediately
      nowMs += 5_000;
      const liveReportV1 = await provider.getAttestation({
        solverFarId: SAMPLE_SOLVER_FAR_ID,
        chainAddresses: SAMPLE_CHAIN_ADDRESSES,
      });
      expect(quoteCalls).toBe(2);
      expect(liveReportV1.tlsPubkeySha256).toBe(leafV1.expectedSpkiSha256);
      expect(liveReportV1.tlsPubkeySha256).not.toBe(intermediateCa.expectedSpkiSha256);
      expect(liveReportV1.disclosure).toMatch(/live TLS SPKI cert-bound/);
      const expectedDigestV1 = computeReportDataHex(
        leafV1.expectedSpkiSha256,
        SAMPLE_SOLVER_FAR_ID,
        SAMPLE_CHAIN_ADDRESSES,
      );
      expect(liveReportV1.reportDataHex).toBe(`${expectedDigestV1}${"0".repeat(64)}`);
      expect(verifyTdxAttestation(liveReportV1, [expectedMrtd])).toEqual({ ok: true });

      // 3. Certbot renewal writes archive/fullchain2.pem (distinct inode) and atomically retargets the symlink
      writeFileSync(join(archiveDir, "fullchain2.pem"), `${leafV2.certPem}\n${intermediateCa.certPem}`, "utf8");
      const tmpLink = join(liveDir, "fullchain.pem.tmp");
      symlinkSync(`../../archive/${domain}/fullchain2.pem`, tmpLink);
      renameSync(tmpLink, liveFullchain);

      // Even without advancing TTL or faking mtime, target inode changed -> immediately busts cache and re-quotes
      const liveReportV2 = await provider.getAttestation({
        solverFarId: SAMPLE_SOLVER_FAR_ID,
        chainAddresses: SAMPLE_CHAIN_ADDRESSES,
      });
      expect(quoteCalls).toBe(3);
      expect(liveReportV2.tlsPubkeySha256).toBe(leafV2.expectedSpkiSha256);
      expect(liveReportV2.reportDataHex).not.toBe(liveReportV1.reportDataHex);
      expect(verifyTdxAttestation(liveReportV2, [expectedMrtd])).toEqual({ ok: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses quotes whose embedded report_data does not match the computed binding digest", async () => {
    const mockClient: DstackClientLike = {
      async getQuote() {
        return {
          quote: buildMockTdxQuoteV4Hex({
            mrtdHex: "aa".repeat(48),
            reportData: Buffer.alloc(32, 0x99),
          }),
        };
      },
      async info() {
        return { app_id: "1234", tcb_info: { mrtd: "aa".repeat(48) } };
      },
    };
    const provider = new DstackAttestationProvider({
      client: mockClient,
      tlsPubkeySha256: "12".repeat(32),
      env: {},
    });
    await expect(
      provider.getAttestation({
        solverFarId: SAMPLE_SOLVER_FAR_ID,
        chainAddresses: SAMPLE_CHAIN_ADDRESSES,
      }),
    ).rejects.toThrow(/report_data does not match/);
  });

  it("enforces RPC timeout, 10s negative cache on errors, and returns sanitized HTTP 503 on /v1/attestation without leaking paths", async () => {
    let nowMs = 1_750_000_000_000;
    let infoCalls = 0;

    // 1. Hung dstack RPC times out cleanly at rpcTimeoutMs
    const hungProvider = new DstackAttestationProvider({
      client: {
        async getQuote() {
          return await new Promise<never>(() => {});
        },
        async info() {
          infoCalls += 1;
          return await new Promise<never>(() => {});
        },
      },
      tlsPubkeySha256: "34".repeat(32),
      rpcTimeoutMs: 40,
      errorCacheTtlMs: 10_000,
      env: {},
      now: () => nowMs,
    });

    await expect(
      hungProvider.getAttestation({
        solverFarId: SAMPLE_SOLVER_FAR_ID,
        chainAddresses: SAMPLE_CHAIN_ADDRESSES,
      }),
    ).rejects.toThrow(/timed out/);
    expect(infoCalls).toBe(1);

    // 2. Repeated call within 10s negative cache window fails immediately without hammering dstack
    nowMs += 5_000;
    await expect(
      hungProvider.getAttestation({
        solverFarId: SAMPLE_SOLVER_FAR_ID,
        chainAddresses: SAMPLE_CHAIN_ADDRESSES,
      }),
    ).rejects.toThrow(/timed out/);
    expect(infoCalls).toBe(1);

    // 3. After 10s negative cache expires, retries dstack cleanly
    nowMs += 5_001;
    await expect(
      hungProvider.getAttestation({
        solverFarId: SAMPLE_SOLVER_FAR_ID,
        chainAddresses: SAMPLE_CHAIN_ADDRESSES,
      }),
    ).rejects.toThrow(/timed out/);
    expect(infoCalls).toBe(2);

    // 4. HTTP GET /v1/attestation returns sanitized HTTP 503 without leaking internal paths or falling back to phase1-non-tee
    let failingCalls = 0;
    const failingProvider = new DstackAttestationProvider({
      client: {
        async getQuote() {
          failingCalls += 1;
          const err = new Error("ENOENT: connect /var/run/dstack.sock secret-internal-path") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        },
        async info() {
          return { app_id: "1234" };
        },
      },
      tlsPubkeySha256: "34".repeat(32),
      errorCacheTtlMs: 10_000,
      env: {},
      now: () => nowMs,
    });

    const { server } = createTestServerWithProvider(failingProvider);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const res1 = await fetch(`${base}/v1/attestation`);
      expect(res1.status).toBe(503);
      const bodyText = await res1.text();
      expect(JSON.parse(bodyText)).toEqual({ error: "Attestation temporarily unavailable" });
      expect(bodyText).not.toContain("/var/run/dstack.sock");
      expect(bodyText).not.toContain("secret-internal-path");
      expect(bodyText).not.toContain("phase1-non-tee");

      // Second request within negative cache TTL still returns 503 without hitting dstack again
      const res2 = await fetch(`${base}/v1/attestation`);
      expect(res2.status).toBe(503);
      expect(failingCalls).toBe(1);
    } finally {
      server.close();
    }
  });

  it("wires live DstackAttestationProvider into HTTP GET /v1/attestation", async () => {
    const expectedMrtd = "5a".repeat(48);
    const tlsHash = "bc".repeat(32);
    const mockClient: DstackClientLike = {
      async getQuote(reportData) {
        const bytes = Buffer.isBuffer(reportData) ? reportData : Buffer.from(reportData);
        return { quote: buildMockTdxQuoteV4Hex({ mrtdHex: expectedMrtd, reportData: bytes }) };
      },
      async info() {
        return {
          app_id: "deadbeef00112233",
          compose_hash: "01".repeat(32),
          tcb_info: { mrtd: expectedMrtd },
        };
      },
    };

    const { server } = createTestServerWithProvider(
      new DstackAttestationProvider({
        client: mockClient,
        tlsPubkeySha256: tlsHash,
        env: {},
      }),
    );

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const res = await fetch(`${base}/v1/attestation`);
      expect(res.status).toBe(200);
      const report = (await res.json()) as AttestationReport;
      expect(report.mode).toBe("phase2-intel-tdx");
      expect(report.teeVerified).toBe(true);
      expect(report.verificationUrl).toBe("https://trust.phala.com/app/deadbeef00112233");
      expect(verifyTdxAttestation(report, [expectedMrtd])).toEqual({ ok: true });
    } finally {
      server.close();
    }
  });
});
