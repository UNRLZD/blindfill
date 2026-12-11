import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { INTEL_SGX_ROOT_CA_FINGERPRINT_256, verifyRawTdxQuoteV4 } from "./tdx-quote-verify.mjs";

const DEFAULT_TEST_MRTD =
  "2a674327c50218dba880066b349b8d559d749ed68dce33fd651c184a877d084b07a9e583767a7ad5da13ed91deec2b70";
const DEFAULT_TEST_RTMRS = {
  rtmr0: "11".repeat(48),
  rtmr1: "22".repeat(48),
  rtmr2: "33".repeat(48),
  rtmr3: "fe495087e07ad3a024e60f2757b9b0f3f8398c0d713a78f17453b580cd412498086a869e8ae0c9a84e0ba0459c4eac90",
};

function extractRawP256XY(publicKey) {
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  // Standard P-256 SPKI DER is 91 bytes: 26-byte prefix + 0x04 + 64-byte (x || y)
  assert.equal(spkiDer.length, 91);
  assert.equal(spkiDer[26], 0x04);
  return spkiDer.subarray(27);
}

/**
 * Generates a real P-256 X.509 3-cert chain (Root CA -> Intermediate CA -> PCK Leaf) using OpenSSL.
 */
export function createSyntheticDcapChain(dir, opts = {}) {
  const prefix = opts.prefix ?? "dcap";
  const leafIsCa = opts.leafIsCa === true;
  const interIsCa = opts.interIsCa !== false;
  const leafDays = opts.leafDays ?? 30;

  const rootKey = join(dir, `${prefix}-root.key`);
  const rootCrt = join(dir, `${prefix}-root.crt`);
  const interKey = join(dir, `${prefix}-inter.key`);
  const interCsr = join(dir, `${prefix}-inter.csr`);
  const interCrt = join(dir, `${prefix}-inter.crt`);
  const interExt = join(dir, `${prefix}-inter.ext`);
  const leafKey = join(dir, `${prefix}-leaf.key`);
  const leafCsr = join(dir, `${prefix}-leaf.csr`);
  const leafCrt = join(dir, `${prefix}-leaf.crt`);
  const leafExt = join(dir, `${prefix}-leaf.ext`);

  // Root CA (self-signed, CA:TRUE)
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-keyout",
      rootKey,
      "-out",
      rootCrt,
      "-days",
      "365",
      "-nodes",
      "-subj",
      `/CN=Test SGX Root CA ${prefix}/O=Test Org/C=US`,
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-addext",
      "keyUsage=critical,keyCertSign,cRLSign",
    ],
    { stdio: "ignore" },
  );

  // Intermediate CA
  execFileSync(
    "openssl",
    [
      "req",
      "-new",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-keyout",
      interKey,
      "-out",
      interCsr,
      "-nodes",
      "-subj",
      `/CN=Test SGX PCK Platform CA ${prefix}/O=Test Org/C=US`,
    ],
    { stdio: "ignore" },
  );
  writeFileSync(
    interExt,
    `basicConstraints=critical,CA:${interIsCa ? "TRUE" : "FALSE"}\nkeyUsage=critical,keyCertSign,cRLSign\n`,
    "utf8",
  );
  execFileSync(
    "openssl",
    [
      "x509",
      "-req",
      "-in",
      interCsr,
      "-CA",
      rootCrt,
      "-CAkey",
      rootKey,
      "-CAcreateserial",
      "-out",
      interCrt,
      "-days",
      "180",
      "-extfile",
      interExt,
    ],
    { stdio: "ignore" },
  );

  // PCK Leaf Cert
  execFileSync(
    "openssl",
    [
      "req",
      "-new",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-keyout",
      leafKey,
      "-out",
      leafCsr,
      "-nodes",
      "-subj",
      `/CN=Test SGX PCK Leaf ${prefix}/O=Test Org/C=US`,
    ],
    { stdio: "ignore" },
  );
  writeFileSync(
    leafExt,
    `basicConstraints=critical,CA:${leafIsCa ? "TRUE" : "FALSE"}\nkeyUsage=critical,${leafIsCa ? "digitalSignature,keyCertSign" : "digitalSignature"}\n`,
    "utf8",
  );
  execFileSync(
    "openssl",
    [
      "x509",
      "-req",
      "-in",
      leafCsr,
      "-CA",
      interCrt,
      "-CAkey",
      interKey,
      "-CAcreateserial",
      "-out",
      leafCrt,
      "-days",
      String(leafDays),
      "-extfile",
      leafExt,
    ],
    { stdio: "ignore" },
  );

  const rootPem = readFileSync(rootCrt, "utf8");
  const interPem = readFileSync(interCrt, "utf8");
  const leafPem = readFileSync(leafCrt, "utf8");
  const leafKeyPem = readFileSync(leafKey, "utf8");

  const rootCert = new X509Certificate(rootPem);
  const leafCert = new X509Certificate(leafPem);

  return {
    rootPem,
    interPem,
    leafPem,
    leafKeyPem,
    chainPem: `${leafPem}${interPem}${rootPem}`,
    rootFingerprint256: rootCert.fingerprint256,
    leafValidFrom: leafCert.validFrom,
    leafValidTo: leafCert.validTo,
  };
}

/**
 * Constructs a cryptographically valid binary Intel TDX DCAP Quote v4 matching the live layout.
 */
export function buildSyntheticTdxQuoteV4(chain, opts = {}) {
  const mrtdHex = (opts.mrtd ?? DEFAULT_TEST_MRTD).toLowerCase();
  const rtmrs = opts.rtmrs ?? DEFAULT_TEST_RTMRS;
  const reportDataHex = (opts.reportData ?? `${"aa".repeat(32)}${"00".repeat(32)}`).toLowerCase();
  const trailingZeroPad = opts.trailingZeroPad ?? 70;
  const version = opts.version ?? 4;
  const attKeyType = opts.attKeyType ?? 2;
  const teeType = opts.teeType ?? 0x00000081;
  const certDataType = opts.certDataType ?? 6;
  const innerCertType = opts.innerCertType ?? 5;

  // 1. Header (48 bytes) + TD10 Body (584 bytes) = 632 bytes
  const headerAndBody = Buffer.alloc(632, 0);
  headerAndBody.writeUInt16LE(version, 0);
  headerAndBody.writeUInt16LE(attKeyType, 2);
  headerAndBody.writeUInt32LE(teeType, 4);
  const tdAttributesHex = (opts.tdAttributesHex ?? "0000001000000000").toLowerCase();
  Buffer.from(tdAttributesHex, "hex").copy(headerAndBody, 168);
  if (opts.debugMode) {
    headerAndBody[168] |= 0x01;
  }
  Buffer.from(mrtdHex, "hex").copy(headerAndBody, 184);
  Buffer.from(rtmrs.rtmr0, "hex").copy(headerAndBody, 376);
  Buffer.from(rtmrs.rtmr1, "hex").copy(headerAndBody, 424);
  Buffer.from(rtmrs.rtmr2, "hex").copy(headerAndBody, 472);
  Buffer.from(rtmrs.rtmr3, "hex").copy(headerAndBody, 520);
  Buffer.from(reportDataHex, "hex").copy(headerAndBody, 568);

  // 2. Ephemeral P-256 Attestation Key + Quote ECDSA signature over headerAndBody (0..632)
  const attKeyPair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const attKeyXY = extractRawP256XY(attKeyPair.publicKey);
  const ecdsaSig = sign("sha256", headerAndBody, {
    key: attKeyPair.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  assert.equal(ecdsaSig.length, 64);

  // 3. QE Report (384 bytes) binding SHA-256(attKeyXY || qeAuthData) || 32 zero bytes at bytes 320..384
  const qeAuthData = opts.qeAuthData ?? randomBytes(32);
  const qeReport = Buffer.alloc(384, 0);
  const qeHash = createHash("sha256").update(attKeyXY).update(qeAuthData).digest();
  qeHash.copy(qeReport, 320);
  if (opts.nonZeroQeReportTail) {
    qeReport[383] = 0x01;
  }

  // 4. QE Report Signature signed by PCK Leaf private key
  const qeReportSig = sign("sha256", qeReport, {
    key: chain.leafKeyPem,
    dsaEncoding: "ieee-p1363",
  });
  assert.equal(qeReportSig.length, 64);

  // 5. Inner PCK Cert Chain (type 5)
  const pemBytes = Buffer.from(opts.chainPemOverride ?? chain.chainPem, "utf8");
  const innerHeader = Buffer.alloc(6);
  innerHeader.writeUInt16LE(innerCertType, 0);
  innerHeader.writeUInt32LE(pemBytes.length, 2);

  // 6. QE Report Cert Data (type 6)
  const qeAuthLenBuf = Buffer.alloc(2);
  qeAuthLenBuf.writeUInt16LE(qeAuthData.length, 0);
  const certDataBody = Buffer.concat([qeReport, qeReportSig, qeAuthLenBuf, qeAuthData, innerHeader, pemBytes]);

  const certDataHeader = Buffer.alloc(6);
  certDataHeader.writeUInt16LE(certDataType, 0);
  certDataHeader.writeUInt32LE(certDataBody.length, 2);

  // 7. Signature Data block + length prefix
  const sigData = Buffer.concat([ecdsaSig, attKeyXY, certDataHeader, certDataBody]);
  const sigLenBuf = Buffer.alloc(4);
  sigLenBuf.writeUInt32LE(sigData.length, 0);

  const padding = Buffer.alloc(trailingZeroPad, 0);
  if (opts.nonZeroTrailingByte) {
    padding[Math.max(0, padding.length - 1)] = 0x42;
  }

  const raw = Buffer.concat([headerAndBody, sigLenBuf, sigData, padding]);
  return {
    raw,
    rawQuoteHex: raw.toString("hex"),
    mrtd: mrtdHex,
    rtmrs,
    reportData: reportDataHex,
    sigEnd: 636 + sigData.length,
  };
}

describe("scripts/tdx-quote-verify.mjs binary Intel TDX DCAP Quote v4 verifier", () => {
  let tmpDir;
  let validChain;
  let rogueChain;
  let leafCaChain;
  let nonCaInterChain;

  before(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "blindfill-dcap-test-"));
    validChain = createSyntheticDcapChain(tmpDir, { prefix: "valid" });
    rogueChain = createSyntheticDcapChain(tmpDir, { prefix: "rogue" });
    leafCaChain = createSyntheticDcapChain(tmpDir, { prefix: "leafca", leafIsCa: true });
    nonCaInterChain = createSyntheticDcapChain(tmpDir, { prefix: "noncainter", interIsCa: false });
  });

  after(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("verifies a valid synthetic Intel TDX Quote v4 (including 70-byte zero padding)", () => {
    const q = buildSyntheticTdxQuoteV4(validChain, { trailingZeroPad: 70 });
    const res = verifyRawTdxQuoteV4(q.rawQuoteHex, {
      expectedMrtd: q.mrtd,
      expectedReportData: q.reportData,
      expectedRtmrs: q.rtmrs,
      trustedRootFingerprints: [validChain.rootFingerprint256],
    });
    assert.equal(res.verified, true);
    assert.equal(res.version, 4);
    assert.equal(res.tdAttributesHex, "0000001000000000");
    assert.equal(res.debugMode, false);
    assert.equal(res.mrtd, q.mrtd);
    assert.deepEqual(res.rtmrs, q.rtmrs);
    assert.equal(res.reportData, q.reportData);
    assert.equal(res.rootCaFingerprint256, validChain.rootFingerprint256);
    assert.equal(res.intelRootCaVerified, false, "synthetic test root must not claim official Intel Root CA");
    assert.match(res.pckLeafSubject, /Test SGX PCK Leaf valid/);
    assert.equal(res.pckLeafValidTo, validChain.leafValidTo);
  });

  it("fails closed when TD debug mode bit (TD_ATTRIBUTES bit 0) is enabled", () => {
    const debugQuote = buildSyntheticTdxQuoteV4(validChain, { debugMode: true });
    assert.throws(
      () =>
        verifyRawTdxQuoteV4(debugQuote.rawQuoteHex, {
          trustedRootFingerprints: [validChain.rootFingerprint256],
        }),
      /TD debug mode bit \(TD_ATTRIBUTES bit 0\) is enabled/,
    );
  });

  it("fails closed when quote body is tampered (flipped MRTD or reportData byte)", () => {
    const q = buildSyntheticTdxQuoteV4(validChain);

    const flippedMrtd = Buffer.from(q.raw);
    flippedMrtd[184] ^= 0x01;
    assert.throws(
      () =>
        verifyRawTdxQuoteV4(flippedMrtd.toString("hex"), {
          trustedRootFingerprints: [validChain.rootFingerprint256],
        }),
      /ECDSA quote signature over header\+body is invalid/,
    );

    const flippedReportData = Buffer.from(q.raw);
    flippedReportData[568] ^= 0x80;
    assert.throws(
      () =>
        verifyRawTdxQuoteV4(flippedReportData.toString("hex"), {
          trustedRootFingerprints: [validChain.rootFingerprint256],
        }),
      /ECDSA quote signature over header\+body is invalid/,
    );
  });

  it("fails closed on tampered QE report, mismatched qeAuthData, or non-zero qeReportData tail", () => {
    const q = buildSyntheticTdxQuoteV4(validChain);

    // Flip byte in qeAuthData (offset 770 + 384 + 64 + 2 = 1220)
    const badAuth = Buffer.from(q.raw);
    badAuth[1220] ^= 0xff;
    assert.throws(
      () =>
        verifyRawTdxQuoteV4(badAuth.toString("hex"), {
          trustedRootFingerprints: [validChain.rootFingerprint256],
        }),
      /QE reportData\[0\.\.32\] does not match SHA-256/,
    );

    // Flip byte in qeReport (offset 770) -> breaks PCK leaf signature over qeReport
    const badQeReport = Buffer.from(q.raw);
    badQeReport[770] ^= 0x01;
    assert.throws(
      () =>
        verifyRawTdxQuoteV4(badQeReport.toString("hex"), {
          trustedRootFingerprints: [validChain.rootFingerprint256],
        }),
      /QE report signature failed against PCK leaf/,
    );

    // Non-zero bytes in qeReportData[32..64]
    const badTail = buildSyntheticTdxQuoteV4(validChain, { nonZeroQeReportTail: true });
    assert.throws(
      () =>
        verifyRawTdxQuoteV4(badTail.rawQuoteHex, {
          trustedRootFingerprints: [validChain.rootFingerprint256],
        }),
      /QE reportData\[32\.\.64\] contains non-zero bytes/,
    );
  });

  it("fails closed on rogue/untrusted Root CA (both default Intel SGX Root CA pin and mismatched override)", () => {
    const q = buildSyntheticTdxQuoteV4(rogueChain);

    // Default production pin is official Intel SGX Root CA
    assert.equal(
      INTEL_SGX_ROOT_CA_FINGERPRINT_256,
      "44:A0:19:6B:2B:99:F8:89:B8:E1:49:E9:5B:80:7A:35:0E:74:24:96:43:99:E8:85:A7:CB:B8:CC:FA:B6:74:D3",
    );
    assert.throws(() => verifyRawTdxQuoteV4(q.rawQuoteHex), /untrusted Root CA fingerprint/);

    // Also fails when pinned to validChain's root
    assert.throws(
      () =>
        verifyRawTdxQuoteV4(q.rawQuoteHex, {
          trustedRootFingerprints: [validChain.rootFingerprint256],
        }),
      /untrusted Root CA fingerprint/,
    );
  });

  it("fails closed on expired or not-yet-valid certificates and invalid CA basicConstraints", () => {
    const q = buildSyntheticTdxQuoteV4(validChain);
    const expiredNow = Date.parse(validChain.leafValidTo) + 60_000;
    const tooEarlyNow = Date.parse(validChain.leafValidFrom) - 60_000;

    assert.throws(
      () =>
        verifyRawTdxQuoteV4(q.rawQuoteHex, {
          now: expiredNow,
          trustedRootFingerprints: [validChain.rootFingerprint256],
        }),
      /outside validity window/,
    );

    assert.throws(
      () =>
        verifyRawTdxQuoteV4(q.rawQuoteHex, {
          now: tooEarlyNow,
          trustedRootFingerprints: [validChain.rootFingerprint256],
        }),
      /outside validity window/,
    );

    const badLeaf = buildSyntheticTdxQuoteV4(leafCaChain);
    assert.throws(
      () =>
        verifyRawTdxQuoteV4(badLeaf.rawQuoteHex, {
          trustedRootFingerprints: [leafCaChain.rootFingerprint256],
        }),
      /PCK leaf certificate must not have CA=true/,
    );

    const badInter = buildSyntheticTdxQuoteV4(nonCaInterChain);
    assert.throws(
      () =>
        verifyRawTdxQuoteV4(badInter.rawQuoteHex, {
          trustedRootFingerprints: [nonCaInterChain.rootFingerprint256],
        }),
      /issuer certificate\[1\] must have CA=true/,
    );
  });

  it("fails closed on non-zero trailing garbage bytes, bad header fields, and expected field mismatches", () => {
    const badPad = buildSyntheticTdxQuoteV4(validChain, { trailingZeroPad: 16, nonZeroTrailingByte: true });
    assert.throws(
      () =>
        verifyRawTdxQuoteV4(badPad.rawQuoteHex, {
          trustedRootFingerprints: [validChain.rootFingerprint256],
        }),
      /non-zero byte.*trailing quote padding/,
    );

    const badVer = buildSyntheticTdxQuoteV4(validChain, { version: 3 });
    assert.throws(
      () =>
        verifyRawTdxQuoteV4(badVer.rawQuoteHex, {
          trustedRootFingerprints: [validChain.rootFingerprint256],
        }),
      /unsupported quote version 3/,
    );

    const badTee = buildSyntheticTdxQuoteV4(validChain, { teeType: 0x00000000 });
    assert.throws(
      () =>
        verifyRawTdxQuoteV4(badTee.rawQuoteHex, {
          trustedRootFingerprints: [validChain.rootFingerprint256],
        }),
      /unsupported TEE type/,
    );

    const q = buildSyntheticTdxQuoteV4(validChain);
    assert.throws(
      () =>
        verifyRawTdxQuoteV4(q.rawQuoteHex, {
          expectedMrtd: "ff".repeat(48),
          trustedRootFingerprints: [validChain.rootFingerprint256],
        }),
      /binary MRTD.*does not match expected MRTD/,
    );
    assert.throws(
      () =>
        verifyRawTdxQuoteV4(q.rawQuoteHex, {
          expectedRtmrs: { ...q.rtmrs, rtmr3: "ff".repeat(48) },
          trustedRootFingerprints: [validChain.rootFingerprint256],
        }),
      /binary rtmr3.*does not match expected rtmr3/,
    );
  });
});
